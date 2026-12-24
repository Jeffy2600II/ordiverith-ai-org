// worker/src/outguard.js — ด่านตรวจขาออก (Output Gate / Final Gate)
// หลักการ: "ทุกข้อความก่อนออกจากระบบ ต้องผ่านด่านนี้ก่อน" — ไม่มีข้อยกเว้น
//   ดักจับ: JSON ดิบ · {"final":...} ที่โมเดลห่อค้าง · secret/token หลุดออก
//           · ตาราง markdown (Discord แสดงไม่ได้) · @everyone/@here · code fence ค้าง
//           · ความยาวเกิน 1,900 ตัวอักษร
//   เมื่อมีการแก้ไข จะคืน notes ให้ผู้เรียกนำไป audit ได้ (เห็นว่าด่านทำงานบ่อยแค่ไหน)

const MAX_LEN = 1900;

// ───────── แปลงชื่อเครื่องมือ/argument เป็นภาษาคนอ่าน ─────────
const TOOL_TH = {
  discord_delete_channel: "ลบช่อง",
  discord_delete_role: "ลบ role",
  discord_kick_member: "เตะสมาชิก",
  discord_ban_member: "แบนสมาชิก",
  discord_timeout_member: "พักสมาชิกชั่วคราว",
  discord_create_channel: "สร้างช่อง",
  discord_edit_channel: "แก้ไขช่อง",
  discord_create_role: "สร้าง role",
  discord_assign_role: "มอบ role ให้สมาชิก",
  discord_create_event: "สร้างกิจกรรม",
  discord_create_invite: "สร้างลิงก์เชิญ",
  discord_send_message: "ส่งข้อความเข้าช่อง",
  cf_write: "แก้ไขระบบ Cloudflare",
  cf_get: "อ่านข้อมูล Cloudflare",
  db_select: "อ่านฐานข้อมูล",
  notify_staff: "โพสต์ข้อความช่อง staff",
  send_owner_card: "ส่งหน้าต่างยืนยันถึง owner",
  dm_user: "ส่งข้อความส่วนตัว (DM)",
  discord_api: "เรียก Discord API โดยตรง",
  delegate: "มอบงานให้เพื่อนร่วมทีม",
};
const ARG_TH = {
  channel: "ช่อง", reason: "เหตุผล", user_id: "รหัสสมาชิก", role_id: "รหัส role",
  name: "ชื่อ", minutes: "จำนวนนาที", method: "วิธี", path: "เส้นทาง", content: "เนื้อหา",
  goal: "งาน", question: "คำถาม", message: "ข้อความ", description: "รายละเอียด",
  start_time: "เวลาเริ่ม", end_time: "เวลาจบ", location: "สถานที่", body: "เนื้อหา", type: "ประเภท",
  title: "หัวข้อ", request: "คำขอ",
};

// อธิบายการกระทำแบบคนอ่าน: "ลบช่อง — ช่อง: referral-challenge · เหตุผล: สมาชิกขอให้ลบ"
function describeAction(tool, args = {}) {
  const verb = TOOL_TH[tool] ?? String(tool ?? "");
  const parts = [];
  for (const [k, v] of Object.entries(args ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    const label = ARG_TH[k] ?? k;
    parts.push(`${label}: ${String(v).slice(0, 90)}`);
  }
  return parts.length ? `${verb} — ${parts.join(" · ")}` : verb;
}

// ───────── แบบแผน secret ที่ต้องเซ็นเซอร์เสมอ ─────────
const SECRET_PATTERNS = [
  // Discord bot token (base64.id.signature)
  /[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g,
  // JWT (eyJ...)
  /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // API key สไตล์ OpenAI/Groq
  /\bgsk_[A-Za-z0-9]{20,}\b|\bsk-[A-Za-z0-9]{20,}\b/g,
  // Bearer/Basic + ของยาว
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._-]{16,}/gi,
  // hex ยาวผิดปกติ (40+ ตัว)
  /\b[0-9a-fA-F]{40,}\b/g,
];

// ───────── JSON blob → ข้อความอ่านง่าย ─────────
function jsonBlockToReadable(s) {
  try {
    const obj = JSON.parse(s);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const lines = [];
    for (const [k, v] of Object.entries(obj)) {
      if (v !== null && typeof v === "object") return null; // ซ้อนลึกเกิน ไม่แปลง
      lines.push(`${ARG_TH[k] ?? k}: ${String(v).slice(0, 120)}`);
    }
    return lines.join(" · ");
  } catch {
    return null;
  }
}

// ───────── ตาราง markdown → bullet (Discord แสดงตารางไม่ได้) ─────────
function tableToBullets(text) {
  return text.replace(/(^\|.+\|\s*$\n?)+/gm, (block) => {
    const rows = block.trim().split("\n").filter((r) => r.trim());
    if (!rows.some((r) => /^\|[\s:|-]+\|$/.test(r.trim()))) return block; // ไม่มีแตรวคั่น = ไม่ใช่ตาราง
    const out = [];
    for (const r of rows) {
      if (/^\|[\s:|-]+\|$/.test(r.trim())) continue;
      const cells = r.split("|").slice(1, -1).map((c) => c.trim()).filter(Boolean);
      if (cells.length) out.push(`• ${cells.join(" — ")}`);
    }
    return out.join("\n");
  });
}

// ───────── ด่านหลัก ─────────
function guardOut(text, { maxLen = MAX_LEN } = {}) {
  const notes = [];
  let out = String(text ?? "");

  // 0) ว่าง → คืนเลย
  if (!out.trim()) return { text: out, changed: false, notes };

  // 1) แกะ {"final":"..."} ที่โมเดลห่อค้าง
  const fm = out.match(/\{\s*"final"\s*:\s*"([\s\S]*)"\s*\}\s*$/);
  if (fm) {
    out = fm[1].replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    notes.push("unwrap-final");
  }

  // 2) JSON object ทั้งก้อน/ฝังในข้อความ → แปลงเป็น "key: value · key: value"
  out = out.replace(/\{[^{}]{2,400}\}/g, (blob) => {
    const readable = jsonBlockToReadable(blob);
    if (readable === null) return blob;
    notes.push("json-readable");
    return readable;
  });

  // 3) code fence ```json ... ``` ค้าง → เอาเฉพาะเนื้อ
  out = out.replace(/```(?:json|javascript|js)?\s*\n?([\s\S]*?)\n?```/g, (_, inner) => {
    notes.push("strip-fence");
    return inner.trim();
  });

  // 4) ตาราง markdown → bullet
  const withTable = tableToBullets(out);
  if (withTable !== out) {
    out = withTable;
    notes.push("table-to-bullet");
  }

  // 5) เซ็นเซอร์ secret — ทำก่อนตัดความยาว
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(out)) {
      re.lastIndex = 0;
      out = out.replace(re, "[ถูกซ่อน]");
      notes.push("secret-masked");
    }
  }

  // 6) @everyone/@here → แทรก zero-width กันพิง (กันแม้ allowed_mentions พลาด)
  if (/@(everyone|here)/i.test(out)) {
    out = out.replace(/@(everyone|here)/gi, "\u200b$1");
    notes.push("de-ping");
  }

  // 7) ความยาว
  if (out.length > maxLen) {
    out = out.slice(0, maxLen - 1) + "\u2026";
    notes.push("trim");
  }

  return { text: out, changed: notes.length > 0, notes };
}

// ใช้งานง่าย: คืนข้อความที่ผ่านด่านแล้ว (+audit เมื่อมีการแก้)
async function safeText(env, text, { maxLen, where = "out" } = {}) {
  const r = guardOut(text, { maxLen });
  if (r.changed && env) {
    const { audit } = await import("./db.js");
    audit(env, "system", `outguard:${where}`, { notes: r.notes }, true, r.notes.join(",")).catch(() => {});
  }
  return r.text;
}

export { guardOut, safeText, describeAction, TOOL_TH, ARG_TH };
