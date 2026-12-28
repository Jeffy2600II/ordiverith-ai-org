// worker/src/a2a.js — สารข้ามฝ่ายแบบมีโครงสร้าง (A2A envelope) ระยะ 2 (v10.2, 26 ธ.ค. 2026)
// ═══════════════════════════════════════════════════════════════════════════
// จากรายงาน v10 หัวข้อ 5.3 "การสื่อสาร AI-to-AI: สารมีโครงสร้าง + Outbox":
//   ทุกการส่งต่อระหว่างฝ่ายเป็นสาร self-contained ที่บรรจุบริบทผู้ใช้ครบชุด
//   (user_id, ชื่อ, ช่องที่คุย, บทสนทนาต้นทาง) — ผู้รับไม่ต้องไปขุดหาเอง และไม่มีทางพลาด
//
// ปัญหาที่วินิจฉัยจากโค้ดจริง (ตรงกับรายงาน 3.2):
//   · message_colleague ทิ้งบริบททั้งหมด — ผู้รับไม่รู้เลยว่าคุยกับใคร ในช่องไหน
//   · ask_colleague ส่ง parent_id แต่ทิ้ง user_id + ช่องตอบกลับ
//   · delegate ส่ง user_id/ช่อง แต่ไม่ส่งชื่อผู้ใช้ + บทสนทนาต้นทาง
//   ผล: งานถูกส่งต่อแล้ว "บริบทหลุด" — AI ปลายทางเดาเอง/ถามกลับ/ทำผิดคน
//
// แบบแผน v10 (บท 5.3): envelope บรรจุ
//   { message_id (UUID = idempotency key), ผู้ส่ง/ผู้รับ, task_id ต้นทาง,
//     ชนิดสาร (message|ask|delegate), payload เนื้อความ,
//     user_ctx: { user_id, display_name, channel_id, channel_name, source } }
//   + walk-to-root: ปีน parent chain ไปหาบริบทผู้ใช้ตั้งต้นเมื่องานกลางไม่มีเอง
//     (A มอบให้ B มอบต่อ C — C ต้องยังรู้ว่าผู้ใช้ตัวจริงคือใคร)
import { sb } from "../data/store.js";

// ───────── ดึงบริบทผู้ใช้จากงานต้นทาง (พร้อมเดินขึ้น parent chain) ─────────
// คืน null ถ้าไม่มีบริบทผู้ใช้จริงเลย (งานภายใน เช่น heartbeat/ประชุม)
// กันวน: เดินได้สูงสุด 4 ชั้น (เท่ากับโควตา depth 3 + ตัวงานเอง)
const MAX_WALK = 4;
export async function userContextOf(env, taskId, seenDepth = 0) {
  if (!taskId || seenDepth >= MAX_WALK) return null;
  const t = (await sb(env, "GET", `agent_tasks?id=eq.${taskId}&select=id,parent_id,source,user_id,goal,history,reply_channel_id,reply_message_id&limit=1`).catch(() => null))?.[0];
  if (!t) return null;
  const userCtx = extractUserCtx(t);
  if (userCtx) return userCtx;
  // งานนี้ไม่มีบริบทผู้ใช้เอง → ปีนขึ้นหางานต้นกำเนิด (walk-to-root)
  if (t.parent_id) return userContextOf(env, t.parent_id, seenDepth + 1);
  return null;
}

// ถอดบริบทผู้ใช้จาก task แถวเดียว (ไม่ปีน) — ใช้ได้กับทุก source
export function extractUserCtx(t) {
  if (!t) return null;
  const goal = String(t.goal ?? "");
  const hist = Array.isArray(t.history) ? t.history : [];
  // user_id อาจอยู่ที่คอลัมน์ หรือฝังใน history แรก (งานที่แนบ ctxMsgs มา)
  let user_id = t.user_id ?? null;
  let display_name = null;
  let channel_id = t.reply_channel_id ?? null;
  // ข้อความผู้ใช้จริงล่าสุด (บทสนทนาต้นทาง) — สำหรับแนบไปให้ผู้รับเห็นภาพเต็ม
  let origin_text = null;
  if (t.source === "owner" || t.source === "member") {
    origin_text = goal;
    // รูปแบบ: [สมาชิก XXX (ชื่อ) ถาม ในช่อง #yyy] ... / [เจ้าของเซิร์ฟเวอร์ (ชื่อ) ถาม] ...
    // v17 1A: รองรับ owner มี (ชื่อ) + ไม่มีชื่อ + กันจับคำ "ถาม" เป็นชื่อ
    const m = goal.match(/^\[(สมาชิก|เจ้าของเซิร์ฟเวอร์)(?:\s+((?:(?!ถาม)[^(])+?))?\s*(?:\(([^)]+)\))?\s*(?:\[ID\s+(\d+)\])?\s*(?:ถาม)?\s*(?:ในช่อง\s+#([^\]]+?))?\s*\]/);
    if (m) {
      display_name = ((m[3] ?? m[2] ?? m[1]) ?? "").trim() || null; // ชื่อในวงเล็บ > ชื่อหลัง role > ชื่อ role
      if (m[4]) user_id = user_id ?? m[4];
    }
  }
  // สารจากเพื่อนร่วมทีมที่แนบ envelope มาก่อนแล้ว → ส่งต่อต่อได้ (chain)
  const envMsg = hist.find((h) => String(h.content ?? "").startsWith("[บริบทผู้ใช้ต้นทาง]"));
  if (envMsg) {
    const c = String(envMsg.content);
    const uid = c.match(/ผู้ใช้: .*?\[ID (\d+)\]/)?.[1];
    const nm = c.match(/ผู้ใช้: (.+?) ?\(/)?.[1];
    const ch = c.match(/ช่องที่คุย: #?([^\s(n]+)/)?.[1];
    if (uid) user_id = user_id ?? uid;
    if (nm) display_name = display_name ?? nm.trim();
    if (ch && !channel_id) channel_id = null; // ชื่อช่องจาก envelope เดิมใช้ส่งต่อเป็นอ้างอิงใน goal ได้ แต่ channel_id จริงต้องมาจากคอลัมน์
    origin_text = origin_text ?? c.split("\n").find((l) => l.startsWith("ข้อความต้นทาง:"))?.replace(/^ข้อความต้นทาง: ?/, "") ?? null;
  }
  if (!user_id && !display_name && !channel_id) return null;
  return { user_id, display_name, channel_id, origin_text, source: t.source ?? null };
}

// ───────── สร้าง envelope สารข้ามฝ่าย (แนบใน goal ของงานผู้รับ) ─────────
// หลัก: self-contained — ผู้รับอ่าน goal อย่างเดียวก็รู้ครบ ไม่ต้อง query ไหนเพิ่ม
export function a2aEnvelope({ from, kind, payload, userCtx, originChannelName }) {
  const parts = [];
  if (kind === "delegate") parts.push(`[มอบงานจาก ${String(from).toUpperCase()}] ${payload}`);
  else if (kind === "ask") parts.push(`[คำถามจาก ${String(from).toUpperCase()}] ${payload}`);
  else parts.push(`[ข้อความจาก ${String(from).toUpperCase()}] ${payload}`);
  if (userCtx) {
    const who = userCtx.display_name
      ? `${userCtx.display_name}${userCtx.user_id ? ` [ID ${userCtx.user_id}]` : ""}`
      : userCtx.user_id ? `ผู้ใช้ [ID ${userCtx.user_id}]` : "ไม่ทราบชื่อ";
    const chan = originChannelName ? `#${originChannelName}` : userCtx.channel_id ? `ช่อง ID ${userCtx.channel_id}` : "ไม่ทราบช่อง";
    parts.push(
      `[บริบทผู้ใช้ต้นทาง — งานนี้เกี่ยวกับผู้ใช้จริง ใช้ข้อมูลนี้แทนการเดา]\n` +
      `ผู้ใช้: ${who}\n` +
      `ช่องที่คุย: ${chan}\n` +
      (userCtx.origin_text ? `ข้อความต้นทาง: ${String(userCtx.origin_text).slice(0, 500)}\n` : "") +
      `(ถ้าต้องติดต่อผู้ใช้รายนี้ ใช้ user_id ข้างต้นกับ dm_user ได้เลย — ไม่ต้อง resolve_user ใหม่)`
    );
  }
  return parts.join("\n");
}

// ───────── แนบบริบทเป็น history แรกของงานผู้รับ (โมเดลเห็นเป็นบทสนทนา ไม่ใช่ภาระใน goal) ─────────
export function a2aHistory(userCtx, senderText) {
  const h = [];
  if (userCtx?.origin_text) {
    h.push({ role: "user", content: `[บริบทผู้ใช้ต้นทาง] ผู้ใช้พูดไว้ก่อนหน้านี้ว่า: ${String(userCtx.origin_text).slice(0, 700)}` });
  }
  if (senderText) h.push({ role: "user", content: senderText });
  return h;
}
