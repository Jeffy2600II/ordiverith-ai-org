// Guardrails — ด่านคุณภาพก่อนสร้างช่อง/event
// ป้องกัน: สร้างช่องซ้ำ / ตั้งชื่อกำกวม ("อีเวนต์ใหม่") / สร้างถี่เกินไป / กิจกรรมไม่มีแผน
// v8 (22 ธ.ค.): คำสั่งตรงจาก owner (opts.direct) ข้ามด่าน "ชื่อกำกวม/โควตาถี่" —
//   owner สั่งสร้าง "staff" ได้เลยโดยไม่ถูกปฏิเสธ (บัคเดิม: ชื่อสั้นกว่า 8 ตัวถูกบล็อกทั้งคำสั่งจริง)
//   ด่าน "ชื่อซ้ำ" ยังตรวจเสมอ (กันสร้างช่องเดิมซ้ำสอง) — แต่โดนซ้ำจะแนะนำใช้ช่องเดิม ไม่ใช่ห้ามเฉยๆ
// v6 (20 ธ.ค. เย็น): กิจกรรมที่ AI ริเริ่มเองต้องมี "แผน" จดไว้ก่อนเสมอ (owner กำหนด: ทุกอย่างต้องมีแผน)
import { dc } from "./dc.js";
import { getConfig, setConfig, audit } from "./db.js";
import { execTool, toolsFor, schemaToolsFor, describeTools, postStaff } from "./tools.js";
import { recall } from "./memory.js";

// v8.3 จุดฝังสกิลคุณภาพงาน #2 (รายงานรอบ 3 บท 7 — "อย่าถือการเกิดขึ้นว่าเป็นบทพิสูจน์"):
//   ด่านตรวจผลงาน delegate แบบ deterministic ก่อนปิดงาน — งานที่ถูกมอบ (source=delegate)
//   ต้องมี "ร่องรอยการลงมือจริง" อย่างน้อยหนึ่งอย่าง คือ (ก) เคยเรียกเครื่องมืออย่างน้อย 1 ครั้ง
//   หรือ (ข) คำตอบมีตัวเลข/ไอดี/ผลลัพธ์จับต้องได้จากเครื่องมือ หรือ (ค) รายงานว่าทำไม่ได้พร้อมเหตุผล
//   ไม่ผ่านเกณฑ์ = ไม่ปิดเป็น done ในรอบนี้ ตีกลับให้ทำต่อ 1 รอบ (มีที่นับใน history กันวนไม่รู้จบ)
//   ด่านนี้เป็นโค้ดล้วน ไม่เผาโควตาโมเดลเพิ่ม
//   หมายเหตุ: ตาราง agent_tasks ไม่มีคอลัมน์ bounce — นับจาก marker ใน history แทน
const DELEGATE_EVIDENCE_RE = /#|id\s*=|\d{2,}|https?:\/\/|ผล|ดำเนินการ|สำเร็จ|ไม่สำเร็จ|ล้มเหลว|ทำไม่ได้|เหตุผล|error|โมดูล|ช่อง|ข้อความ|ส่งแล้ว|สร้างแล้ว|แก้ไขแล้ว|บันทึกแล้ว|พบ|ไม่พบ|ได้แก่|ผลลัพธ์/i;
const DELEGATE_MAX_BOUNCE = 2; // ตีกลับได้สูงสุด 2 ครั้ง (กันโมเดลขี้แพ้วนลูป)
export const BOUNCE_MARKER = "[ระบบตรวจ:ตีกลับ";
export function delegateResultGate(task, result, toolCallCount) {
  if (task.source !== "delegate") return { pass: true };
  const text = String(result?.text ?? "");
  const hasToolEvidence = (toolCallCount ?? result?.actions?.length ?? 0) > 0;
  const hasConcreteEvidence = DELEGATE_EVIDENCE_RE.test(text);
  const hasFailureReason = /ทำไม่ได้|ล้มเหลว|ไม่สำเร็จ|ไม่มีสิทธิ์|ข้อผิดพลาด|ผิดพลาด|error/i.test(text);
  if (hasToolEvidence || hasConcreteEvidence || hasFailureReason) return { pass: true };
  // ไม่มีร่องรอยการลงมือเลย (ตอบหลอกๆ/ว่างเปล่า/NOOP) → ตีกลับให้ทำจริง
  const hist = Array.isArray(task.history) ? task.history : [];
  const bounces = hist.filter((h) => String(h.content ?? "").includes(BOUNCE_MARKER)).length;
  if (bounces >= DELEGATE_MAX_BOUNCE) return { pass: true, warned: true }; // หมดสิทธิ์ตีกลับ → ผ่านแต่กำกับใน result
  return { pass: false, bounce: bounces + 1 };
}

// v8.4 จุดฝังสกิล #3 (จากบั๊กจริงงาน #240, 25 ธ.ค.): ด่านตรวจ "อ้างความสำเร็จโดยไม่ได้ลงมือ"
//   เหตุการณ์: Groq 403 ทั้งคู่ → งานตกไป fallback ไม่มี tool-calling → โมเดลแต่งคำตอบว่า
//   "เสนอโครงการแล้ว + สรุปสถิติเซิร์ฟเวอร์" ทั้งที่ initiative ไม่ถูกสร้างใน DB เลย
//   ด่านนี้ (โค้ดล้วน) จับเคสที่ชัดเจน: งานสนทนาของ owner/member ที่ "ขอให้ลงมือ" (match action verbs)
//   แต่จบโดยไม่มี tool call เลย และคำตอบอ้างว่าสำเร็จ → ไม่ปิด ตีกลับให้เส้นทางหลักทำจริงในรอบถัดไป
//   (เมื่อ Groq กลับมา) — กันผู้ใช้เชื่อคำโกหกของ fallback ต้องเลือก: งานค้างสักครู่ดีกว่าได้คำตอบปลอม
// v8.4b (จากงานจริง #241+#243): โมเดล fallback ปลอมผลได้หลายรูปแบบ — "อนุมัติแล้ว",
//   เลขอ้างอิงปลอม (#1234 หรือแม้แต่ #1), หรือ "การ์ดโครงการเสมือน" ทั้งที่ DB ว่างเปล่า
//   หลักการที่แม่นกว่าการไล่จับวลี: โจทย์เป็น action request + ไม่มี tool call เลย
//   → คำตอบเดียวที่ยอมรับคือ "ยังไม่ได้ลงมือ + เหตุผล" (honest defer) ที่เหลือคือคำอ้าง ตีกลับ
const ACTION_REQUEST_RE = /(เสนอโครงการ|สร้างช่อง|สร้างกิจกรรม|สร้างโรล|สร้าง role|มอบงาน|ส่งข้อความ|ประกาศ|แจ้งทีม|จด|บันทึก|สรุปประจำสัปดาห์|รายงานสรุป|ดำเนินการ|ตั้งค่า|เปิดช่อง|ลบช่อง|propose_initiative|delegate|initiative_update|note_write|call_meeting)/i;
const HONEST_DEFER_RE = /(ยังไม่ได้|ไม่ได้ลงมือ|ยังไม่ได้ลงมือ|ยังไม่ได้ทำ|ยังไม่ได้ปฏิบัติ|รอบถัดไป|ยังใช้ไม่ได้|ไม่สามารถ|ชั่วคราว|ยังไม่สำเร็จ|ขออภัย|ต้องขออนุญาต)/i;
export function actionResultGate(task, result, toolCallCount) {
  // ใช้กับงานสนทนาของคนจริงเท่านั้น (delegate มีด่านของตัวเองแล้ว)
  if (task.source !== "owner" && task.source !== "member") return { pass: true };
  const text = String(result?.text ?? "");
  if (!ACTION_REQUEST_RE.test(String(task.goal ?? ""))) return { pass: true };
  const hasToolEvidence = (toolCallCount ?? result?.actions?.length ?? 0) > 0;
  if (hasToolEvidence) return { pass: true };
  // ลงมือจริงแล้ว (มี tool call) หรือบอกตรงๆ ว่ายังไม่ได้ลงมือ = ยอมรับได้
  if (HONEST_DEFER_RE.test(text)) return { pass: true };
  // action request แต่ไม่มี tool call และไม่บอกว่าทำไม่ได้ = คำตอบไม่ตรงโจทย์ (อ้างผลลัพธ์ที่ไม่มีอยู่)
  // → ตีกลับ 1 รอบให้เส้นทางหลักทำจริง (งานสนทนาห้ามค้างนาน — สูงสุด 1 ครั้ง)
  const hist = Array.isArray(task.history) ? task.history : [];
  const bounces = hist.filter((h) => String(h.content ?? "").includes(BOUNCE_MARKER)).length;
  if (bounces >= 1) return { pass: true, warned: true };
  return { pass: false, bounce: bounces + 1 };
}

const CREATE_COOLDOWN_MS = 45 * 60 * 1000; // สร้างช่อง/event ได้ทุก 45 นาทีต่อตำแหน่ง
const MIN_EVENT_NAME_LEN = 8;
const LAZY_NAME = /อีเวนต์ใหม่|อีเว้นท์ใหม่|event\s*(ใหม่|new)|new\s*event|กิจกรรมใหม่|ช่องใหม่|ทดสอบ|test|ชั่วคราว|temp|draft/i;

// ทำชื่อให้เทียบกันได้: ตัด emoji/ของตกแต่ง, ยูนิฟาย hyphen, เหลือไทย+อังกฤษ+ตัวเลข+- เท่านั้น
function normalizeName(name) {
  let t = String(name).toLowerCase();
  t = t.replace(/[\u2010-\u2015\u2043\u2212]/g, "-"); // hyphen หลากพันธุ์ → -
  t = t.replace(/[^0-9a-z\u0e00-\u0e7f-]/g, ""); // ตัด emoji/decoration/ช่องว่าง
  t = t.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  return t;
}

function similar(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // ชื่อสั้นที่ฝังอยู่ในชื่อยาว (เช่น "referral-challenge" ใน "referral-challenge-2")
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  return shorter.length >= 8 && longer.includes(shorter);
}

async function cooldownLeft(env, role) {
  const key = `create_cooldown_${role}`;
  const cfg = await getConfig(env).catch(() => ({}));
  const last = cfg[key] ? Date.parse(cfg[key]) : 0;
  if (!last) return 0;
  return Math.max(0, CREATE_COOLDOWN_MS - (Date.now() - last));
}

async function markCooldown(env, role) {
  await setConfig(env, `create_cooldown_${role}`, new Date().toISOString()).catch(() => {});
}

async function listGuildChannels(env) {
  const cfg = await getConfig(env).catch(() => ({}));
  if (!cfg.guild_id) return [];
  const chs = await dc(env, "GET", `/guilds/${cfg.guild_id}/channels`);
  return chs.filter((c) => c.type === 0 || c.type === 5); // text + announcement
}

async function listScheduledEvents(env) {
  const cfg = await getConfig(env).catch(() => ({}));
  if (!cfg.guild_id) return [];
  return await dc(env, "GET", `/guilds/${cfg.guild_id}/scheduled-events`);
}

async function block(env, role, reason, extra = "") {
  await audit(env, role, "guard_block", { reason }, false, reason).catch(() => {});
  return `🚫 ระบบกันซ้ำ (guardrails) ปฏิเสธการทำรายการนี้: ${reason}${extra ? `\n${extra}` : ""}\nหลักคิด: คุณภาพมาก่อนปริมาณ — ตรวจสอบสิ่งที่มีอยู่ก่อนสร้างใหม่เสมอ ถ้าจำเป็นจริงให้ปรับชื่อ/แนวคิดให้ชัดเจนและแตกต่างอย่างมีเหตุผล แล้วลองอีกครั้ง`;
}

// ───────── ปิดช่องโหว่: discord_api เลี่ยง guard ได้ (v9, ปัญหา 5 จากการสแกนโครงสร้าง) ─────────
//   เดิม: guard ตรวจเฉพาะ discord_create_channel/discord_create_event ที่เรียกตรง —
//   โมเดลเรียก POST /guilds/{id}/channels ผ่าน discord_api แทน = ข้ามด่านตรวจซ้ำ/ชื่อกำกวม/แผนทั้งหมด
//   หลักการ: กฎความปลอดภัย/คุณภาพอยู่ที่ "action" ไม่ใช่ที่ "ชื่อเครื่องมือ" (mechanism รวมศูนย์)
async function guardDiscordApi(env, role, args, opts) {
  const method = String(args?.method ?? "").toUpperCase();
  const path = String(args?.path ?? "");
  // สร้างช่องผ่าน discord_api → ใช้ด่านเดียวกับ discord_create_channel
  if (method === "POST" && /\/guilds\/[^/]+\/channels\/?$/.test(path.split("?")[0])) {
    const refusal = await guardCreateChannel(env, role, { name: args?.body?.name, topic: args?.body?.topic }, { direct: opts.direct });
    if (refusal) return refusal;
  }
  // สร้างกิจกรรมผ่าน discord_api → ใช้ด่านเดียวกับ discord_create_event
  if (method === "POST" && /\/guilds\/[^/]+\/scheduled-events\/?$/.test(path.split("?")[0])) {
    const b = args?.body ?? {};
    const refusal = await guardCreateEvent(env, role, { name: b.name, description: b.description, start_time: b.scheduled_start_time }, opts);
    if (refusal) return refusal;
  }
  return null;
}

// ตรวจก่อนสร้างช่อง: ซ้ำ? ถี่เกิน? ชื่อกำกวม?
async function guardCreateChannel(env, role, args, { direct = false } = {}) {
  const name = String(args?.name ?? "").trim();
  if (!name) return null; // ให้ tools.js จัดการ error เอง

  // v8: คำสั่งตรงจาก owner ข้ามโควตาถี่ + ด่านชื่อกำกวม (แต่ยังตรวจชื่อซ้ำเสมอ)
  if (!direct) {
  const wait = await cooldownLeft(env, role);
  if (wait > 0) {
    return block(
      env, role,
      `คุณเพิ่งสร้างช่อง/กิจกรรมไปไม่นานมานี้ (กติกา: ห่างกันอย่างน้อย 45 นาทีต่อตำแหน่ง)`,
      `เหลืออีก ~${Math.ceil(wait / 60000)} นาที — ระหว่างนี้ให้ใช้ช่องที่มีอยู่ วางแผนใน note_write หรือตรวจสอบผลของสิ่งที่เพิ่งสร้างไปก่อน`
    );
  }

  // ป้องกันชื่อกำกวมสองกรณี: ชื่อสั้นเกิน หรือชื่อตรงกับแบบแผนที่ขัดเกลาแล้ว (LAZY_NAME)
  // ใช้ || — กำกวมแบบใดแบบหนึ่งก็บล็อก (เดิมใช้ && ทำให้ชื่อไทยยาว ๆ ที่ตรงแบบกำกวมลอดได้)
  if (LAZY_NAME.test(name) || normalizeName(name).length < MIN_EVENT_NAME_LEN) {
    return block(
      env, role,
      `ชื่อ "${name}" กำกวมเกินไป ไม่บอกว่าช่องนี้ไว้ทำอะไร`,
      `ตั้งชื่อให้เฉพาะเจาะจงและสื่อความ เช่น "📣│ประกาศกิจกรรมรายสัปดาห์" ไม่ใช่ "ช่องใหม่"`
    );
  }
  } // จบ !direct

  const existing = await listGuildChannels(env);
  const dup = existing.find((c) => similar(name, c.name));
  if (dup) {
    const list = existing.map((c) => `• ${c.name} (id: ${c.id})`).join("\n");
    return block(
      env, role,
      `มีช่องที่ทำหน้าที่เดียวกันอยู่แล้ว: "${dup.name}" (id: ${dup.id})`,
      `ช่องทั้งหมดที่มีอยู่:\n${list}\n\nให้ใช้ช่องเดิมด้วย discord_send_message ถ้าต้องการประกาศอะไร ห้ามสร้างซ้ำ`
    );
  }
  return null;
}

// ตรวจก่อนสร้าง event: ซ้ำ? ชื่อกำกวม? มีรายละเอียด? เวลาอนาคต? มีแผนรองรับ?
async function guardCreateEvent(env, role, args, opts = {}) {
  const name = String(args?.name ?? "").trim();
  if (!name) return null;

  const wait = await cooldownLeft(env, role);
  if (wait > 0) {
    return block(
      env, role,
      `คุณเพิ่งสร้างช่อง/กิจกรรมไปไม่นานมานี้ (กติกา: ห่างกันอย่างน้อย 45 นาทีต่อตำแหน่ง)`,
      `เหลืออีก ~${Math.ceil(wait / 60000)} นาที — ระหว่างนี้ให้วางแผนกิจกรรมใน note_write ก่อน`
    );
  }

  if (LAZY_NAME.test(name) || normalizeName(name).length < MIN_EVENT_NAME_LEN) {
    return block(
      env, role,
      `ชื่อกิจกรรม "${name}" กำกวมและไม่น่าสนใจ สมาชิกจะไม่เข้าใจว่ากิจกรรมคืออะไร`,
      `ตั้งชื่อที่เฉพาะเจาะจงและน่าสนใจ เช่น "🏆 Referral Challenge สัปดาห์นี้ — ชิงรางวัลยศพิเศษ" พร้อมใส่ description อธิบายกติกา เวลา และรางวัล`
    );
  }

  if (!args?.description || String(args.description).trim().length < 20) {
    return block(
      env, role,
      `กิจกรรมต้องมีคำอธิบาย (description) อย่างน้อย 1-2 ประโยค: กติกาคืออะไร ทำอะไร ได้รางวัลอะไร`,
      `กิจกรรมที่ไม่มีรายละเอียดคือกิจกรรมที่ไม่มีใครเข้าร่วม — อย่าสร้างกิจกรรมครึ่ง ๆ กลาง ๆ`
    );
  }

  const start = Date.parse(args?.start_time ?? "");
  if (!start || start <= Date.now()) {
    return block(
      env, role,
      `เวลาเริ่มกิจกรรม (start_time) ต้องเป็นอนาคตในรูปแบบ ISO เช่น 2026-12-27T13:00:00+07:00`,
      `ก่อนเลือกเวลา ให้คิดด้วยว่าช่วงไหนสมาชิกออนไลน์เยอะ (เย็น-ค่ำ เวลาไทย)`
    );
  }

  const events = await listScheduledEvents(env);
  const dup = events.find((e) => similar(name, e.name));
  if (dup) {
    const list = events.map((e) => `• ${e.name} [สถานะ ${e.status}] เริ่ม ${String(e.scheduled_start_time).slice(0, 16)}`).join("\n");
    return block(
      env, role,
      `มีกิจกรรมคล้ายกันอยู่แล้ว: "${dup.name}" — ห้ามสร้างกิจกรรมซ้ำชื่อเดิม`,
      `กิจกรรมทั้งหมดที่มีอยู่:\n${list || "• (ไม่มี)"}\n\nถ้าต้องการส่งเสริมกิจกรรมเดิม ให้ประกาศในช่องที่มีอยู่แทน`
    );
  }

  // v6: กิจกรรมที่ AI ริเริ่มเอง (ไม่ใช่คำสั่งตรงจาก owner) ต้องมี "แผน" รองรับก่อน
  // แผน = โน้ต (note_write) หรือญัตติที่ประชุมที่พูดถึงกิจกรรมนี้ — ตามหลัก "ทุกอย่างต้องมีแผน"
  if (!opts.direct && !opts.fromQueue) {
    const core = normalizeName(name);
    let planNote = null;
    if (core.length >= 8) {
      const rows = await recall(env, { q: name, role, user: null, trusted: true, k: 10 }).catch(() => []);
      planNote = rows.find((r) => {
        const t = String(r.mtext ?? r.text ?? "").toLowerCase();
        return /\u0e41\u0e1c\u0e19|\u0e21\u0e15\u0e34|\u0e08\u0e32\u0e01\u0e17\u0e35\u0e48\u0e1b\u0e23\u0e30\u0e0a\u0e38\u0e21|plan/i.test(t) && t.includes(core.slice(0, Math.min(12, core.length)));
      });
    }
    if (!planNote) {
      return block(
        env, role,
        `กิจกรรม "${name}" ยังไม่มีแผนรองรับ — ทุกกิจกรรมต้องมีแผนก่อนลงมือ (กติกาองค์กร)`,
        `ขั้นตอน: (1) จดแผนด้วย note_write — ชื่อกิจกรรม เป้าหมาย กติกา เวลา รางวัล (2) หรือเสนอเข้าที่ประชุมด้วย call_meeting แล้วรอมติ\nเมื่อมีแผนจดไว้แล้วจึงสร้างกิจกรรมได้ — แผนช่วยให้ทีมตรวจสอบและต่อยอดกิจกรรมได้ต่อเนื่อง`
      );
    }
  }
  return null;
}

// ตัวครอบ execTool — ทุกการเรียกเครื่องมือจาก agent ผ่านด่านนี้ก่อน
export async function guardedExec(env, role, tool, args, opts = {}) {
  try {
    // v8: คำสั่งตรงจาก owner → ข้ามด่านชื่อกำกวม/โควตา (ยังตรวจชื่อซ้ำเสมอ ด้านล่าง)
    if (tool === "discord_create_channel" && !opts.fromQueue) {
      const refusal = await guardCreateChannel(env, role, args, { direct: opts.direct });
      if (refusal) return refusal;
    }
    if (tool === "discord_create_event" && !opts.fromQueue) {
      const refusal = await guardCreateEvent(env, role, args, opts);
      if (refusal) return refusal;
    }
    // v9: discord_api ที่แอบทำ action ควบคุม → ด่านเดียวกับเครื่องมือจำเพาะ (กันเลี่ยง guard)
    if (tool === "discord_api" && !opts.fromQueue) {
      const refusal = await guardDiscordApi(env, role, args, opts);
      if (refusal) return refusal;
    }

    const result = await execTool(env, role, tool, args, opts);

    // สร้างสำเร็จ → จับเวลา cooldown
    if (
      (tool === "discord_create_channel" || tool === "discord_create_event") &&
      typeof result === "string" &&
      (result.includes("สร้างแล้ว") || result.includes("สร้างกิจกรรมแล้ว"))
    ) {
      await markCooldown(env, role);
    }
    return result;
  } catch (err) {
    return `ผิดพลาด: ${err.message}`;
  }
}

export { execTool, toolsFor, schemaToolsFor, describeTools, postStaff };
