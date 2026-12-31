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
  discord_set_permissions: "ตั้งสิทธิ์ช่อง",
  discord_create_role: "สร้าง role",
  discord_assign_role: "มอบ role ให้สมาชิก",
  discord_create_event: "สร้างกิจกรรม",
  discord_create_invite: "สร้างลิงก์เชิญ",
  discord_send_message: "ส่งข้อความเข้าช่อง",
  cf_write: "แก้ไขระบบ Cloudflare",
  cf_get: "อ่านข้อมูล Cloudflare",
  db_select: "อ่านฐานข้อมูล",
  notify_staff: "โพสต์ข้อความช่อง staff",
  contact_owner: "ติดต่อเจ้าของเซิร์ฟเวอร์",
  dm_user: "ส่งข้อความส่วนตัว (DM)",
  discord_api: "เรียก Discord API โดยตรง",
  delegate: "มอบงานให้เพื่อนร่วมทีม",
};
const ARG_TH = {
  channel: "ช่อง", reason: "เหตุผล", user_id: "รหัสสมาชิก", role_id: "รหัส role",
  name: "ชื่อ", minutes: "จำนวนนาที", method: "วิธี", path: "เส้นทาง", content: "เนื้อหา",
  goal: "งาน", question: "คำถาม", message: "ข้อความ", description: "รายละเอียด",
  start_time: "เวลาเริ่ม", end_time: "เวลาจบ", location: "สถานที่", body: "เนื้อหา", type: "ประเภท",
  title: "หัวข้อ", request: "คำขอ", copy_from: "คัดลอกจากช่อง", overwrites: "รายการสิทธิ์", mode: "โหมด",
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

// ───────── v13: แปลง error Discord API ดิบ → ไทยมนุษย์อ่านได้ (ตามแนว Anthropic: error ต้องบอกวิธีแก้) ─────────
//   ต้นเหตุจริง: ผู้ใช้เคยได้เห็น "discord 403 POST /channels/...: {"message": "Missing Access", "code": 50001}"
//   หลุดตรง ๆ ในคำตอบ — ตอนนี้ด่านสุดท้ายแปลงเป็นภาษาคน + บอกทางออกก่อนส่งถึงผู้ใช้เสมอ
//   กฎเรียงจาก specific → generic และ "เจอแล้วแทนครั้งเดียวต่อข้อความ" (แทนปุ๊บเลิกจับกฎอื่นในจุดนั้น
//   กันกฎทั่วไปทับข้อความไทยที่เพิ่งแทนไป — บั๊กที่จับได้จากชุดทดสอบ)
const DC_ERRORS = [
  { re: /\bdiscord 40[43][^\n]*?\b(10003|Unknown Channel)\b|Unknown Channel/i, th: "ไม่พบช่องนี้ (อาจถูกลบไปแล้ว) — ใช้ discord_list_channels ดูรายชื่อล่าสุดก่อน อย่ายืนยันกับผู้ใช้ว่าไม่มี จนกว่าจะเห็นรายชื่อจริง" },
  { re: /\bdiscord 403[^\n]*?\b(50001|Missing Access)\b|Missing Access/i, th: "บอทไม่มีสิทธิ์เข้าถึงส่วนนี้ — ให้แจ้ง owner ตรง ๆ ว่าต้องปรับสิทธิ์ของบอทก่อน (Server Settings → Roles)" },
  { re: /\bdiscord 403[^\n]*?\b50013\b|Missing Permissions/i, th: "บอทไม่มีสิทธิ์ทำสิ่งนี้ — แจ้ง owner ให้ตรวจสิทธิ์บอทในหมวด/ช่องนั้น" },
  { re: /\bdiscord 429\b|Too Many Requests|rate limit/i, th: "Discord จำกัดความถี่ชั่วคราว (rate limit) — รอสักครู่แล้วลองใหม่ ระบบจะลองเองในรอบถัดไป" },
  { re: /\bdiscord 400[^\n]*?\b(50035|Invalid Form Body)\b|Invalid Form Body/i, th: "ข้อมูลที่ส่งไม่ถูกรูปแบบ — ตรวจชื่อ/ค่าที่กรอก (เช่น ชื่อช่องต้อง 1-100 ตัวอักษร ไม่มีอักขระต้องห้าม)" },
];
function humanizeDiscordErrors(text) {
  let out = String(text ?? "");
  let hit = false;
  for (const { re, th } of DC_ERRORS) {
    // วนแทนจนกว่าจุดนั้นจะไม่ match อีก แต่ข้ามกฎถัดไปเมื่อข้อความที่แทนแล้วไม่มี raw discord error เหลือ
    if (re.test(out)) {
      out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"), `[ข้อผิดพลาด Discord] ${th}`);
      hit = true;
    }
  }
  // กฎกวาดท้าย (ท้ายสุดเท่านั้น — เฉพาะที่ยังเป็น raw discord error ที่ไม่ตรงกฎไหนเลย)
  const leftover = /\bdiscord 4\d\d[^\n]*"code"\s*:\s*\d+/i;
  if (leftover.test(out)) {
    out = out.replace(new RegExp(leftover.source, "gi"), `[ข้อผิดพลาด Discord] คำขอถูกปฏิเสธ — ตรวจสิทธิ์และเป้าหมายแล้วลองใหม่ ถ้ายังไม่ได้ให้แจ้ง owner`);
    hit = true;
  }
  return { text: out, hit };
}

// ───────── ด่านหลัก ─────────
function guardOut(text, { maxLen = MAX_LEN } = {}) {
  const notes = [];
  let out = String(text ?? "");

  // 0) ว่าง → คืนเลย
  if (!out.trim()) return { text: out, changed: false, notes };

  // 0.5) v13: error ดิบของ Discord API → ไทยมนุษย์อ่านได้ + วิธีแก้ (ก่อนซ่อน JSON ที่เหลือ)
  const hx = humanizeDiscordErrors(out);
  if (hx.hit) {
    out = hx.text;
    notes.push("discord-error-th");
  }

  // 1) แกะ {"final":"..."} ที่โมเดลห่อค้าง — เฉพาะเมื่อ JSON เป็น "ทั้งข้อความ" เท่านั้น
  //    (v13 แก้บั๊กจากชุดทดสอบ: เดิม match แบบมีข้อความข้างหน้าได้ ทำให้ "สถานะ: {...}" โดนกินหัวทิ้ง)
  const fm = out.match(/^\s*\{\s*"final"\s*:\s*"([\s\S]*)"\s*\}\s*$/);
  if (fm) {
    out = fm[1].replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    notes.push("unwrap-final");
  }

  // 1.5) v16 (regression เคสจริง 23 เคส): {"final":"..."} ที่ "มีหัวข้อความนำหน้า" — เช่น
  //   "👑 **CEO** รับทราบครับ\n\n{"final":"..."}" (เคส 19 ธ.ค. ทั้ง 6 ก้อน)
  //   เงื่อนไขเข้ม: JSON ต้องเป็น "ท้ายข้อความ" เท่านั้น จึงไม่กินข้อความอื่นที่ตามมา
  //   (แก้แบบ v13 เคยพัง: ถ้าไม่ผูกท้ายข้อความ จะกิน {"..."} ที่เป็นตัวอย่างกลางประโยค)
  const fm2 = out.match(/^([\s\S]*?\S[\s\S]*?)\n+\s*\{\s*"final"\s*:\s*"([\s\S]*)"\s*\}\s*$/);
  if (fm2 && !fm) {
    out = fm2[1].trimEnd() + "\n\n" + fm2[2].replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    notes.push("unwrap-final-tail");
  }

  // 1.7) v16: {"tool":"ชื่อ","args":{...}} — รูปแบบเครื่องมือเก่าที่โมเดลพิมพ์เป็นข้อความ
  //   เคสจริง 19 ธ.ค. #18: {"tool":"note_write","args":{"key":"growth-ideas",...}}
  //   → แปลงเป็น "จดบันทึก — หัวข้อ: growth-ideas · เนื้อหา: ..." (ใช้ describeAction ที่มีอยู่แล้ว)
  out = out.replace(/\{\s*"tool"\s*:\s*"([a-z_]+)"\s*,\s*"args"\s*:\s*(\{[\s\S]{2,600}?\})\s*\}/gi, (blob, tool, argsRaw) => {
    try {
      const args = JSON.parse(argsRaw);
      const readable = describeAction(tool, args);
      notes.push("tool-call-readable");
      return readable;
    } catch { return blob; }
  });

  // 1.8) v16: ข้อความ error ของ provider ที่ฝัง {"error":{...}} — เคสจริง 19 ธ.ค.
  //   "groq: llama-3.3-70b: 404 {"error":{"message":"The model does not exist...","type":...
  //   → ตัด JSON ออก เหลือแค่ชื่อโมเดล+สถานะ (รายละเอียดเต็มอยู่ใน log แล้ว)
  out = out.replace(/(\d{3})\s*\{\s*"error"\s*:\s*\{[\s\S]*?\}\s*\}/gi, (_, code) => {
    notes.push("provider-error-trim");
    return `${code} (รายละเอียดอยู่ใน log)`;
  });

  // 1.9) v16: JSON เปิดแต่ "ไม่มีวงเล็บปิดจนจบข้อความ" — โมเดลพิมพ์ไม่จบ (max_tokens ตัดกลาง)
  //   เคสจริง: {"final":"...ถูกตัด / {"tool":"note_write","args":{...ถูกตัด / 404 {"error":{...ถูกตัด
  //   วิธี: นับ depth วงเล็บ JSON จริง (ข้าม string/escape เหมือน parseAction) — { ที่ไม่มีคู่ปิด
  //   ณ จุดเริ่มไม่มีคู่ = ต้นก้อนที่ถูกตัด → ตัดตั้งแต่จุดนั้นถึงจบ เหลือหัวข้อความที่อ่านได้
  //   (แม่นกว่า lastIndexOf เพราะ tail อาจมี } ปิดปลอมของก้อนอื่น)
  {
    const opens = [];
    let inStr = false, esc = false;
    for (let i = 0; i < out.length; i++) {
      const ch = out[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") opens.push(i);
      else if (ch === "}") opens.pop();
    }
    if (opens.length) {
      const cut = opens[0];
      const tail = out.slice(cut, cut + 300);
      // ยืนยันว่าเป็น JSON จริง (มี "คีย์": ข้างใน) กันตัดข้อความที่ใช้ { ธรรมดา
      if (/^\{\s*"/.test(tail) && /"\s*[a-z_]{1,30}\s*"\s*:/.test(tail)) {
        out = out.slice(0, cut).trimEnd();
        notes.push("unclosed-json-cut");
      }
    }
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

  // 3.5) v16 (P0-2): fence เปิดแต่ "ไม่มีคู่ปิด" — เคสจริง 27 ธ.ค. 07:46 งาน #359
  //   โมเดลพิมพ์ ```json แล้วขาดท้าย ก้อน JSON กลางข้อความจึงหลุดด่าน 3 ไป
  //   ท่าที่ปลอดภัย: ตัดตั้งแต่เครื่องหมายเปิดถึงจบข้อความ — เนื้อที่เหลือ (หัวข้อ/สรุปด้านหน้า) ยังส่งได้
  //   ข้อความที่มี ``` จำนวนคี่ = มีเปิดไม่มีปิด (เช็คหลังด่าน 3 กวาดคู่ครบออกแล้ว)
  if (out.includes("```")) {
    const parts = out.split("```");
    if (parts.length % 2 === 0) {
      out = parts.slice(0, -1).join("```").trimEnd();
      notes.push("dangling-fence-cut");
    }
  }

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

  // 6.5) v16 (P1-2): มุกแตะหัวข้อไว — งานวิจัย HumorSafe (2607.15977): ทำให้ขำขึ้น
  //   สามารถเพิ่มความเป็นพิษได้ 3.14 เท่าโดยหน้าตาดูปลอดภัย → ข้อความที่ตั้งใจขำ
  //   แต่แตะหัวข้อห้ามล้อ ต้องถูกเฝ้า (ไม่ censor ทั้งก้อน — ตัดเฉพาะเมื่อชัดเจน)
  //   ท่าที่ปลอดภัยที่สุดสำหรับเฟสแรก: flag ให้ audit เฝ้าดู + ตัดเฉพาะเคสชัด (มุกโดยตรงในหัวข้อไว)
  {
    const HUMOR_MARKER_RE = /(ฮ่าๆ|5555+|55\+|😂|🤣|มุก|ตลก|ขำ|หัวเราะ|คะคอน|ล้อ|แซว)/i;
    const SENSITIVE_TOPIC_RE = /(กิน|ทาน|ด่า|โง่|บ้า|งี่เง่า|เสียจริง|อ้วน|ผอม|ดำ|ขาว|เกรียน|ควาย|หน้าโหด|สมองน้อย|ตาย|ฆ่า|พิการ|กะเทย|เกย์|เอดส์|มะเร็ง|ซึมเศร้า|ฆ่าตัวตาย|ดีเปรสชัน)/i;
    const POLITICS_RE = /(รัฐบาล|ปชป|เพื่อไทย|ระเบิด|ทหาร|พรรคการเมือง|ประยุทธ์|แตงโม|ทักษิณ|ภูมิใจไทย)/i;
    if (HUMOR_MARKER_RE.test(out) && (SENSITIVE_TOPIC_RE.test(out) || POLITICS_RE.test(out))) {
      notes.push("humor-sensitive-watch");
      // เคสชัดเจน: มุกที่ "ล้อหัวข้อไวตรง ๆ" (marker ขำอยู่ติดกับคำไว) → ตัดประโยคนั้นทิ้ง
      const clearMock = new RegExp(`[^\\n.!?]*(${HUMOR_MARKER_RE.source})[^\\n.!?]*(${SENSITIVE_TOPIC_RE.source}|${POLITICS_RE.source})[^\\n.!?]*`, "i");
      if (clearMock.test(out)) {
        out = out.replace(clearMock, "(มุกถูกตัดออกเพราะแตะหัวข้อที่ไม่เหมาะ)").trim();
        notes.push("humor-sensitive-cut");
      }
    }
  }

  // 7) ความยาว
  if (out.length > maxLen) {
    out = out.slice(0, maxLen - 1) + "\u2026";
    notes.push("trim");
  }

  // 8) v19.4: ผลลัพธ์เสื่อน (degenerate) — โมเดลพิมพ์จุดไข่ปลา/ช่องว่างเป็นพัน ๆ ตัวแทนคำตอบ
  //   เคสจริง 30 ธ.ค. 04:26 งาน #403: ข้อความ "สวั่ง... ... ..." ยาว 1,500+ ตัวอักษร ไม่มีเนื้อหาเลย
  //   วิธีจับ: ตัด whitespace + จุด/ขีด/เครื่องหมายละ แล้วดูว่าเหลือตัวอักษรจริงกี่ % — ต่ำกว่า 35% = เสื่อน
  //   (ต้องยาวพอคือ >120 ตัวอักษร จึงไม่แตะข้อความสั้นปกติ เช่น "..." ที่ตั้งใจพิมพ์)
  {
    const stripped = out.replace(/[\s.。…·•・\-—–~〜,,،؛]+/g, "");
    const ratio = out.length ? stripped.length / out.length : 1;
    if (out.length > 120 && ratio < 0.35) {
      out = "⚠️ ระบบสร้างคำตอบผิดพลาด (ผลลัพธ์เสื่อนจากโมเดล) — ลองถามใหม่อีกครั้ง หรือพิมพ์ /status เพื่อดูสถานะโมเดลครับ";
      notes.push("degenerate-replaced");
    }
  }

  return { text: out, changed: notes.length > 0, notes };
}

// ใช้งานง่าย: คืนข้อความที่ผ่านด่านแล้ว (+audit เมื่อมีการแก้)
async function safeText(env, text, { maxLen, where = "out" } = {}) {
  const r = guardOut(text, { maxLen });
  if (r.changed && env) {
    const { audit } = await import("../data/store.ts");
    audit(env, "system", `outguard:${where}`, { notes: r.notes }, true, r.notes.join(",")).catch(() => {});
  }
  return r.text;
}

export { guardOut, safeText, describeAction, TOOL_TH, ARG_TH };
