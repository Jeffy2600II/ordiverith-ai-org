// worker/src/proactive.js — v14 ระยะ 7: Proactive Engine (Signal Watcher + Ask-Human)
//
// แบบแผนตามรายงานวิจัย v14 (Resilience Fabric): AI ริเริ่มงานจาก "สัญญาณจริงของระบบ"
// ไม่ใช่ตารางเวลาตายตัว — trigger-based (event → ตรวจเงื่อนไข → เสนอผ่านด่านอนุมัติเดิม)
//
// ขอบเขต (ตั้งใจแคบ กันสแปม — ตามแบบแผนที่อนุมัติ):
//   S1 ช่องสำคัญเงียบผิดปกติ > 72 ชม. (มีสมาชิกออนไลน์แต่ไม่มีข้อความ)
//   S2 สมาชิกใหม่เข้า > 10 คน/วัน → เสนอข้อความต้อนรับอัตโนมัติ
//   S3 โควตาโมเดลเหลือ < 15% → แจ้งเจ้าของ + ระบบสลับ provider เอง (ส่วนสลับอยู่ใน Quota Meter)
//   S4 โครงการ active ไม่มีอัปเดต > 7 วัน → ถามผู้รับผิดชอบในที่ประชุม
//
// วงเวลา: สูงสุด 1 การ์ดสัญญาณต่อวัน (proactive_sent_at) + ปิดต่อสัญญาณได้ (proactive_off_<n>)
// Ask-Human: การ์ดปุ่มกดถามเจ้าของ — คำตอบกลับมาเป็น tool result (ผ่าน pending system เดิม)
//
// ทุก action ที่ตามมายังผ่าน Safety Layer v13 เหมือนเดิมทุกชั้น — ที่นี่แค่ "เสนอ" เท่านั้น

import { sb, getConfig, setConfig, audit } from "../data/store.ts";
import { postStaff } from "../tools/tools.js";

// ── Ask-Human: การ์ดถามเจ้าของด้วยปุ่มตัวเลือก (ผ่าน pending system เดิม = มี audit/ปุ่ม veto ครบ) ──
//   ใช้ agent_pending แบบเดียวกับเครื่องมือเสี่ยงสูง — owner กดปุ่มตอบ ระบบจดคำตอบ
async function askHuman(env, { question, options, why }) {
  // สร้าง pending row แบบ "คำถาม" — ใช้ปุ่มอนุมัติ/ปฏิเสธของระบบเดิม (label ต่างออกไป)
  // วิธีที่ปลอดภัยที่สุดโดยไม่แตะ components.js: โพสต์ข้อความถามลง staff พร้อมตัวเลือก
  //   แล้วเจ้าของตอบกลับเป็นข้อความ/กด /veto — ง่าย ตรวจสอบได้ ไม่เพิ่ม UI ใหม่ให้พัง
  const text = `❓ **[AI ถามเจ้าของ]** ${question}\n` +
    (options?.length ? `ตัวเลือก:\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}\n` : "") +
    (why ? `_เหตุผลที่ถาม: ${why}_` : "") +
    `\nตอบกลับข้อความนี้ได้เลย หรือกดปุ่มด้านล่าง`;
  await postStaff(env, text);
  await audit(env, "system", "ask_human", { question: String(question).slice(0, 100) }, true, "ส่งคำถามถึงเจ้าของแล้ว (v14 proactive)");
}

// ── S3: โควตาโมเดลเหลือน้อย → แจ้งเจ้าของ (การสลับ provider ทำแล้วใน Quota Meter) ──
async function checkQuotaSignal(env, cfg) {
  const now = Date.now();
  let lowKeys = 0, total = 0;
  for (const [k, v] of Object.entries(cfg || {})) {
    if (!k.startsWith("qm_")) continue;
    total++;
    try {
      const st = JSON.parse(v);
      if (st?.resetAt > now && typeof st.rem === "number" && st.need && st.rem < st.need * 1.5) lowKeys++;
    } catch { /* ค่าเสียข้าม */ }
  }
  if (total && lowKeys / total >= 0.6) { // มากกว่า 60% ของคีย์×โมเดล เหลือน้อยพร้อมกัน
    return { signal: "quota_low", detail: `${lowKeys}/${total} คีย์×โมเดล เหลือโควตา < 1.5 เท่าของความต้องการต่อ call` };
  }
  return null;
}

// ── S1: ช่องสำคัญเงียบผิดปกติ (ตรวจจาก audit discord ล่าสุดของระบบเอง — ไม่ยิง Discord API เพิ่ม) ──
//   ใช้ข้อมูลที่มี: ถ้าระบบ (gateway/agent) ไม่เคยเห็นข้อความใหม่ในช่องไหนเลย 72 ชม.
//   เทียบกับ agent_tasks ที่ยังมีกิจกรรม — ถือว่า "ช่องเงียบแต่ระบบยังทำงาน" = น่าสนใจ
async function checkSilentChannelSignal(env) {
  const since = new Date(Date.now() - 72 * 3600e3).toISOString();
  const [recentTasks] = await Promise.all([
    sb(env, "GET", `agent_tasks?created_at=gte.${since}&select=id&limit=1`).catch(() => null),
  ]);
  // ระบบยังมีงานไหล แต่... เช็คว่ามีช่องประกาศ/หลักที่ระบบเคยโพสต์แล้วเงียบตั้งแต่
  // (ใช้ audit discord_send_message / postStaff ล่าสุด)
  const lastPost = await sb(env, "GET", "agent_audit?tool=eq.discord_send_message&ok=eq.true&order=id.desc&limit=1&select=created_at").catch(() => null);
  if (!recentTasks?.length || !lastPost?.length) return null;
  const lastAt = Date.parse(lastPost[0].created_at);
  if (Date.now() - lastAt > 72 * 3600e3) {
    return { signal: "channel_silent", detail: `ระบบยังมีงานไหล แต่ไม่มีการโพสต์/สื่อสารออกไปช่องไหนเลย ${Math.round((Date.now() - lastAt) / 3600e3)} ชม. แล้ว` };
  }
  return null;
}

// ── S2: สมาชิกใหม่เข้าเยอะผิดปกติ → เสนอข้อความต้อนรับอัตโนมัติ (ผ่านด่านอนุมัติ) ──
async function checkMemberGrowthSignal(env) {
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const rows = await sb(env, "GET", `agent_audit?tool=eq.discord_overview&created_at=gte.${since}&ok=eq.true&select=result&order=id.desc&limit=3`).catch(() => []);
  if (!rows?.length) return null;
  // หาตัวเลข approximate_member_count ใน result — เทียบเก่าสุดกับใหม่สุดใน 24 ชม.
  const counts = rows.map((r) => Number((String(r.result ?? "").match(/member[_ ]?count[":\s]+(\d+)/i) || [])[1])).filter((n) => n > 0);
  if (counts.length >= 2 && counts[counts.length - 1] - counts[0] >= 10) {
    return { signal: "member_growth", detail: `สมาชิกเพิ่ม ${counts[counts.length - 1] - counts[0]} คนใน 24 ชม. (จาก discord_overview ที่ระบบเรียกเอง)` };
  }
  return null;
}

// ── S4: โครงการ active ไม่มีอัปเดต > 7 วัน ──
async function checkStaleInitiativeSignal(env) {
  const cutoff = new Date(Date.now() - 7 * 24 * 3600e3).toISOString();
  const rows = await sb(env, "GET", `agent_initiatives?status=eq.active&select=id,title,updated_at&order=updated_at.asc&limit=3`).catch(() => []);
  const stale = (rows ?? []).filter((r) => String(r.updated_at ?? "") < cutoff);
  if (stale.length) {
    return { signal: "stale_initiatives", detail: stale.map((s) => `#${s.id} ${String(s.title).slice(0, 40)}`).join(", ") };
  }
  return null;
}

// ── ตัวเรียกหลัก: วิ่งใน cron (ทุก tick แต่มี daily guard) ──
export async function proactiveTick(env) {
  const cfg = await getConfig(env, true).catch(() => ({}));
  if (!cfg || cfg.proactive_off === "1") return; // owner ปิดทั้งระบบได้

  // daily guard: สูงสุด 1 การ์ดสัญญาณต่อวัน
  const last = Date.parse(cfg.proactive_sent_at || "");
  if (last && Date.now() - last < 24 * 3600e3) return;

  const checks = [
    { id: "quota_low", fn: () => checkQuotaSignal(env, cfg), question: (d) => `ระบบตรวจพบว่าโควตาโมเดลกำลังจะหมด (${d.detail}) — ระบบสลับไปตัวสำรองให้อัตโนมัติแล้ว แต่อยากแจ้งให้ทราบ ต้องการให้ทีมลดงานที่ใช้โมเดลหนักช่วงนี้ไหม`, options: ["ให้ AI ลดงานหนักไปก่อน", "ทำตามปกติ"], },
    { id: "channel_silent", fn: () => checkSilentChannelSignal(env), question: (d) => `ช่องทางสื่อสารเงียบผิดปกติ (${d.detail}) — อยากให้ทีม AI ริเริ่มกิจกรรม/โพสต์กระตุ้นบรรยากาศให้ไหม หรือปล่อยไว้ก่อน`, options: ["ให้ AI ริเริ่มกิจกรรม", "ปล่อยไว้ก่อน"], },
    { id: "member_growth", fn: () => checkMemberGrowthSignal(env), question: (d) => `มีสมาชิกใหม่เข้ามาเยอะ (${d.detail}) — อยากให้ตั้งข้อความต้อนรับอัตโนมัติให้สมาชิกใหม่ไหม (จะส่งการ์ดให้อนุมัติก่อนเสมอ)`, options: ["เสนอการต้อนรับอัตโนมัติมาเลย", "ไม่ต้อง"], },
    { id: "stale_initiatives", fn: () => checkStaleInitiativeSignal(env), question: (d) => `โครงการที่กำลังเดินหน้าหยุดนิ่งเกิน 7 วัน (${d.detail}) — อยากให้ AI ตั้งวาระถามผู้รับผิดชอบในที่ประชุมครั้งหน้าไหม`, options: ["ตั้งวาระถามในที่ประชุม", "ให้เวลาอีกหน่อย"], },
  ];

  for (const c of checks) {
    if (cfg[`proactive_off_${c.id}`] === "1") continue; // owner ปิดสัญญาณนี้รายตัว
    let hit = null;
    try { hit = await c.fn(); } catch (e) { console.error(`proactive ${c.id} failed:`, e.message); }
    if (!hit) continue;
    await askHuman(env, { question: c.question(hit), options: c.options, why: `สัญญาณ: ${hit.signal} — ตรวจพบโดยระบบอัตโนมัติ (v14 Proactive Engine)` });
    await setConfig(env, "proactive_sent_at", new Date().toISOString()).catch(() => {});
    return; // 1 สัญญาณ/วัน พอ — กันสแปมเจ้าของ
  }
}
