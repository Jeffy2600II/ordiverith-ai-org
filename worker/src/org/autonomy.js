// worker/src/autonomy.js — หัวใจการทำงานอัตโนมัติ (ปรับใหม่ v7, 21 ธ.ค. 2026)
//
// v7 "บริษัทขับเคลื่อนตัวเอง" ตามปรัชญา owner:
//   "บริษัทไม่ควรรอให้มีงานถึงทำงาน — ระบบต้องขับเคลื่อนตัวเองจริง"
//   · ยกเลิกการ "ข้ามรอบเมื่อไม่มีกิจกรรม" (activityAware) — เวลาว่างคือเวลาทำงานของบริษัท
//     รอบตรวจทุกรอบบอกให้ทีมไปเช็กโครงการของตัวเอง (initiative_list) แล้วขับเคลื่อนต่อ
//   · ประชุมวางแผนรายสัปดาห์: จันทร์ 09:00 ไทย CEO ทบทวนโครงการ proposed + ผลสัปดาห์ก่อน
//     → อนุมัติโครงการเป็น active (kick-off งานเข้าคิวอัตโนมัติ)
//   · สรุปผลรายสัปดาห์: ศุกร์ 17:00 ไทย CEO ปิดโครงการที่จบ/ควรเลิก พร้อมสรุปผลให้ owner
//   · โครงการค้าง (ไม่ขยับ 3 วัน) → ระบบสร้างงานเตือนเจ้าของโครงการเอง (deterministic)
//
// การปลุก:
//   cron ทุก 5 นาที = ประมวลผลงานค้าง/คิวอนุมัติ/เตือนโครงการค้าง (ไม่เรียกโมเดลถ้าไม่มีงาน)
//   รอบตรวจหมุนเวียน "ทุก 2 ชั่วโมง" 08:00–24:00 ไทย (9 รอบ/วัน):
//     01:00 UTC (08:00 ไทย) CEO   ·  11:00 UTC (18:00 ไทย) CEO
//     03:00 UTC (10:00 ไทย) COO   ·  13:00 UTC (20:00 ไทย) COO
//     05:00 UTC (12:00 ไทย) CTO   ·  15:00 UTC (22:00 ไทย) CTO
//     07:00 UTC (14:00 ไทย) CMO   ·  17:00 UTC (24:00 ไทย) CMO
//     09:00 UTC (16:00 ไทย) CHRO
//   06:00 UTC (13:00 ไทย) CEO สรุปประจำวัน — รวมความคืบหน้าโครงการทุกชิ้น
//   จันทร์ 02:00 UTC (09:00 ไทย) CEO ประชุมวางแผนรายสัปดาห์
//   ศุกร์  10:00 UTC (17:00 ไทย) CEO สรุปผลรายสัปดาห์
//   00:00–08:00 ไทย: ทีมพัก (งานบ้านกลั่นความจำ+สำรองสมอง 03:00 ไทย 20:00 UTC เหมือนเดิม)
//   + รอบวิจัย 09:00 UTC (16:00 ไทย) จ-ศ หมุนตำแหน่ง (ดู research.js)
import { sb, getConfig, setConfig, audit } from "../data/store.ts";
import { dc } from "../platform/dc.js";
import { COMMANDS, COMMANDS_VERSION } from "../platform/commands.js";
import { processTask } from "../conversation/loop.js";
import { flushDigest } from "../tools/tools.js"; // v16: digest แจ้งเตือนรวมก้อน
import { processMeetingTask } from "./meetings.js";
import { postStaff } from "../safety/gate-action.js";
import { pingSupabase } from "../data/store.ts";
import { refreshGroqModels } from "../mesh/mesh.js";
import { nightlyMaintenance, backupMemory } from "../memory/memory.js";
import { researchTick } from "../memory/research.js";
import { describeAction } from "../safety/gate-output.js";
import { pushStaleInitiatives } from "./initiatives.js";
import { REMIND_AFTER_HOURS } from "../safety/approvals.js";

// ───────── v20.1c: dispatch งาน open เข้าคิว (แยกเป็นฟังก์ชันแรกของ tick) ─────────
// หลักการ: ขั้นตอนนี้เบา (query ไม่กี่รอบ + queue send) แต่เป็น "หัวใจ" ของระบบ —
// งานทุกชิ้นต้องผ่านที่นี่ก่อนถึงมือ consumer · เดิมอยู่ท้าย tick ทำให้ถูกอดเมื่อ
// งานหนักก่อนหน้า (planner/heartbeat) กินงบ waitUntil จนหมด (เคสจริง 2 ม.ค. #445)
async function dispatchOpenTasks(env) {
  // ประมวลผลงาน open (เรียง owner ก่อน — ตอบคนจริงให้เร็วที่สุด)
  // v6: งาน source='meeting' = ที่ประชุมลงมติ (ถามความเห็น 5 ตำแหน่ง) — แยกเส้นทางจากงานสนทนา
  // v7: งาน source='initiative' = งานย่อยจากโครงการที่ kick-off แล้ว (ไหลผ่านเส้นทางเดิม)
  // v8.3 (แผน P0-4 + P1 รายงานรอบ 3):
  //   · หยิบ 3 → 6 งาน/รอบ — คิวสะสม (เช่น kick-off โครงการหลายงานย่อย) ไม่ต้องรอหลายรอบ cron
  //     งบต่องานยัง 60s → สูงสุด 360s จริงๆ มักเร็วกว่านั้น (งานเปล่า/NOOP จบในไม่กี่วินาที)
  //   · ลำดับคิวใหม่: owner > member > delegate > ack > meeting > initiative > อื่นๆ (hb/daily/colleague)
  //     เดิม order=source.desc เรียงตามตัวอักษร ทำให้ ack ตกท้ายสุด — งานรับทราบผลของผู้มอบค้าง
  //     เป็นชั่วโมงทั้งที่ต่อสายงานสำคัญกว่ารอบตรวจ วิธี: ดึงรายกลุ่มตามลำดับ (PostgREST ของ
  //     โปรเจกต์นี้ไม่รองรับ expression order — ทดสอบจริงแล้ว PGRST100) แล้วต่อคิวเองในโค้ด
  const nowIso = new Date().toISOString();
  const openCond = `status=eq.open&and=(or(locked_until.is.null,locked_until.lt.${encodeURIComponent(nowIso)}),or(not_before.is.null,not_before.lt.${encodeURIComponent(nowIso)}))`;
  const QUEUE_GROUPS = [
    ["owner", "member"],   // คนจริงก่อนเสมอ
    ["delegate", "ack"],   // งานมอบ + รับทราบผล (ต่อสายงานองค์กร)
    ["meeting", "initiative"],
  ];
  const open = [];
  for (const group of QUEUE_GROUPS) {
    if (open.length >= 6) break;
    const rows = (await sb(env, "GET",
      `agent_tasks?${openCond}&source=in.(${group.join(",")})&select=id,source&order=id.asc&limit=${6 - open.length}`
    ).catch(() => [])) ?? [];
    open.push(...rows);
  }
  if (open.length < 6) {
    // กลุ่มท้าย: งานอัตโนมัติ (hb/daily/colleague ฯลฯ) — เติมเท่าที่เหลือ
    // v12: งานเลน Autonomous (source='v12') ห้ามเข้าเลนเดิมเด็ดขาด — คิวสองเลนแยกกันสนิท
    //   (dual-lane ชนกันจริง: cron เคยคว้างาน v12 ไปปิดเองระหว่างรอ VERIFY)
    const rest = (await sb(env, "GET",
      `agent_tasks?${openCond}&source=not.in.(owner,member,delegate,ack,meeting,initiative,v12)&select=id,source&order=id.asc&limit=${6 - open.length}`
    ).catch(() => [])) ?? [];
    open.push(...rest);
  }

  // v19: ถ้างบงานอัตโนมัติวันนี้หมด ไม่ต้องคว้างานอัตโนมัติมาลองทีละงาน (ประหยัด DB/เวลา)
  //   งานผู้ใช้ (owner/member) ยังผ่านเสมอเพราะเป็นลำดับแรก
  try {
    const { autoBudgetLeft } = await import("../ops/quota.ts");
    const budget = await autoBudgetLeft(env);
    if (!budget.ok) {
      const before = open.length;
      for (let i = open.length - 1; i >= 0; i--) {
        if (!["owner", "member"].includes(String(open[i].source ?? ""))) open.splice(i, 1);
      }
      if (before !== open.length) {
        await audit(env, "system", "v19:auto_budget_skip", { used: budget.used, cap: budget.cap }, true,
          `ข้ามงานอัตโนมัติ ${before - open.length} งานเพราะงบ ${budget.used}/${budget.cap}`).catch(() => {});
      }
    }
  } catch { /* quota พัง = ประมวลผลตามเดิม */ }

  // v19.4: เก็บกวาดงานอัตโนมัติที่เก่าเกิน 48 ชม. และไม่เคยเริ่ม (steps=0) — กันคิวค้างของเก่า
  //   กินงบโควตาของวันนี้ (เคสจริง 31 ธ.ค.: งาน plan/hb จาก 29 ธ.ค. ค้าง 20 งาน ทำให้ /status แสดง "งานค้าง: 20"
  //   ทั้งที่แผนของวันนั้นผ่านไปแล้ว ปิดแล้วงบวันนี้จะได้ไปที่แผนปัจจุบันแทน)
  await sweepStaleAutoTasks(env).catch((err) => console.error("stale auto sweep failed:", err.message));

  // v10b: งานสนทนาคนจริงที่ค้างนานผิดปกติ — เตือน/ปิดให้ กันผู้ใช้เห็น "กำลังคิด" ตลอดไป
  //   (เคสจริงงาน #282: gate พังทำให้ค้าง open ผู้ใช้รอไม่รู้จบ — แม้จะแก้ gate แล้ว ก็ต้องมีสายตัดสำรอง)
  //   · ค้าง > 20 นาที และยังไม่เคยแจ้ง → โพสต์ที่ช่องผู้ใช้ว่า "ยังทำอยู่ ห้ามรอหน้าจอ"
  //   · ค้าง > 60 นาที → ปิดเป็น failed พร้อมคำอธิบาย (งานสนทนาไม่ควรค้างข้ามคืน)
  await relieveStuckChats(env).catch((err) => console.error("relieve stuck chats failed:", err.message));

  // v20.2 Phase 2: งานที่ workflow กำลังขับ (marker อายุ < 2 ชม.) ไม่ส่งเข้าคิวซ้ำ —
  //   กัน "สองคนขับงานเดียว" แย่ง lock กันไปมา (marker หมดอายุ = ล้างให้เอง คิวรับต่อได้)
  try {
    const { filterWorkflowDriven } = await import("../ops/acceptance.ts");
    const removed = await filterWorkflowDriven(env, open);
    if (removed > 0) {
      await audit(env, "system", "v20:wf_skip_dispatch", { removed }, true,
        `ข้าม ${removed} งานที่ workflow กำลังขับอยู่`).catch(() => {});
    }
  } catch { /* พัง = ส่งตามเดิม (lock อะตอมมิกยังกันซ้ำอยู่แล้ว) */ }

  // v20.2 Phase 2: เก็บกวาดคำตอบที่ถูก claim แล้วแต่คนส่งตายกลางทาง (bounded — ปกติ 0 งาน)
  try {
    const { sweepReplyOutbox } = await import("../ops/outbox.ts");
    await sweepReplyOutbox(env, { limit: 2 });
  } catch { /* outbox พัง = ไม่กระทบ dispatch */ }

  // v19.2 (แก้ root cause งานค้างข้ามวัน): ctx.waitUntil ของ tick ถูกฆ่าที่ ~30 วิ หลังตอบ response
  //   → งานที่ประมวล >30 วิ (ทุกงาน tool-loop) ตายกลางทางและรีสตาร์ตใหม่เรื่อย ๆ
  //   วิธีแก้: ส่งงานเข้า Cloudflare Queue แทน — consumer มีเวลาถึง 15 นาทีต่อ batch
  //   (fallback: ไม่มี binding TASK_EVENTS = รัน inline แบบเดิม เผื่อ deploy เก่า)
  for (const task of open ?? []) {
    if (task.source === "meeting") {
      // ที่ประชุม: ล็อกงานกันซ้ำ แล้วถามความเห็นครบ 5 ตำแหน่ง + ลงมติ + การ์ดผล
      const claimed = (await sb(env, "PATCH", `agent_tasks?id=eq.${task.id}&status=eq.open`, { locked_until: new Date(Date.now() + 120e3).toISOString() }, "return=representation"))?.[0];
      if (claimed) {
        const r = await processMeetingTask(env, claimed).catch((e) => ({ done: true, text: `ที่ประชุมล้มเหลว: ${e.message}` }));
        await sb(env, "PATCH", `agent_tasks?id=eq.${task.id}`, { status: "done", result: String(r.text ?? "").slice(0, 500), locked_until: null, history: [] }, "return=minimal").catch(() => {});
      }
    } else if (env.TASK_EVENTS?.send) {
      await env.TASK_EVENTS.send({ type: "task.run", id: task.id }).catch((e) => console.error("queue send failed:", e.message));
    } else {
      await processTask(env, task.id, { budgetMs: 6e4 });
    }
  }
}

async function tick(env, now = Date.now()) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  const time = new Date(now);
  const cfg = await getConfig(env, true).catch((err) => (console.error("config failed:", err.message), null));
  if (!cfg) return;

  // v20.1c (แก้ root cause งานค้างทั้งระบบ): ส่งงานเข้าคิว "เป็นอย่างแรก" ของ tick
  //   เดิมขั้น dispatch อยู่ท้ายสุด หลัง planner/heartbeat/research ที่กินงบ ~30 วิ
  //   ของ ctx.waitUntil จนถูกฆ่าก่อนถึง dispatch (หลักฐานจริง 2 ม.ค.: DO tick 09:46 และ
  //   cron 10:00 สร้างแผนได้แต่ไม่มีงานถูก dispatch เลย — งาน owner #445 ค้าง 30+ นาที
  //   และคิวสะสม 20 งาน) dispatch เป็นงาน I/O เบา (query + queue send ~2-3 วิ) จึงต้องมาก่อน
  await dispatchOpenTasks(env).catch((err) => console.error("dispatch failed:", err.message));

  // v16 (P1-1): ส่ง digest แจ้งเตือนที่ค้างคิว — v18: cron เหลือรายชั่วโมง (นาทีที่ 0) จึงเปิดหน้าต่างต้นชั่วโมง
  //   ใส่ต้นรอบแบบไม่ block งานอื่น — digest ค้างเกิน 30 นาทีถึงส่งจริง (คุมใน flushDigest อีกชั้น)
  if (time.getUTCMinutes() <= 1) {
    await flushDigest(env).catch((err) => console.error("flushDigest failed:", err.message));
  }

  // รีเฟรชรายชื่อโมเดล Groq วันละครั้ง
  if (!cfg.groq_models_at || Date.now() - Date.parse(cfg.groq_models_at) > 24 * 36e5) {
    await setConfig(env, "groq_models_at", new Date().toISOString());
    await refreshGroqModels(env).catch((err) => console.error("refresh groq models failed:", err.message));
  }

  // ปลุกเซิร์ฟเวอร์ gateway บน Render ทุก tick (free tier หลับเมื่อไม่มี traffic 15 นาที)
  if (env.GATEWAY_URL) {
    await fetch(env.GATEWAY_URL + "/healthz", { signal: AbortSignal.timeout(4000) }).catch(() => {});
  }

  // setup ครั้งแรก
  if (env.DISCORD_BOT_TOKEN && !cfg.setup_done) {
    if (!cfg.setup_error || time.getUTCMinutes() % 5 === 0) {
      await setup(env, cfg).catch((err) => console.error("setup failed:", err.message));
    }
  }

  await remindPending(env).catch((err) => console.error("pending reminder failed:", err.message));
  await heartbeat(env, time).catch((err) => console.error("heartbeat failed:", err.message));
  await researchTick(env, time).catch((err) => console.error("research failed:", err.message));
  // v7: บริษัทไม่รองาน — โครงการ active ที่หยุดนิ่งเกิน 3 วัน ระบบเตือนเจ้าของเอง
  await pushStaleInitiatives(env).catch((err) => console.error("stale initiative push failed:", err.message));

  // v18/v19.2 Self-Planning: สร้างแผนวันนี้เมื่อยังไม่มี (เดิมเฉพาะต้นชั่วโมง 01:00 UTC —
  //   เปิดระบบกลางวัน = ไม่มีแผนทั้งวัน) · ensureDailyPlan กันซ้ำเอง + มีด่าน grounding
  //   (v20.1c: อยู่หลัง dispatch แล้ว — แผนที่สร้างรอบนี้จะถูกเลือกรอบปลุกถัดไป)
  try {
    const { ensureDailyPlan } = await import("./planner.js");
    await ensureDailyPlan(env, time).catch((err) => console.error("plan create failed:", err.message));
  } catch { /* planner โหลดไม่ได้ = ข้าม */ }

  // v18: ทำงานตามแผนวันนี้ (โหมด plan เท่านั้น — WIP=1 ต่อรอบ)
  try {
    const { runDuePlanSessions } = await import("./planner.js");
    await runDuePlanSessions(env, time);
  } catch (err) {
    console.error("plan session failed:", err.message);
  }

  await nightlyJob(env, time).catch((err) => console.error("nightly failed:", err.message));
}

// ───────── v19.4: เก็บกวาดงานอัตโนมัติเก่า ─────────
// หลักการ: งานอัตโนมัติ (แผน/รอบตรวจ/สรุป) มีอายุของมัน — แผนของ 2 วันก่อนไม่ควรมาแย่ง
//   งบโควตาของวันนี้ และไม่ควรค้างในคิวให้ผู้ใช้เห็น "งานค้าง: 20" ตลอดไป
//   เกณฑ์: เปิดอยู่ + steps=0 (ไม่เคยเริ่ม) + สร้างเกิน 48 ชม. → ปิดเป็น failed พร้อมเหตุผล
//   (ไม่แตะงานผู้ใช้/delegate/ack/initiative — งานเหล่านั้นมีเจ้าของและเส้นทางติดตามของตัวเอง)
const STALE_AUTO_SOURCES = ["plan", "hb", "daily", "weekly_plan"];
async function sweepStaleAutoTasks(env) {
  const cutoff = new Date(Date.now() - 48 * 3600e3).toISOString();
  const rows = (await sb(env, "GET",
    `agent_tasks?status=eq.open&source=in.(${STALE_AUTO_SOURCES.join(",")})&steps=eq.0` +
    `&created_at=lt.${encodeURIComponent(cutoff)}&select=id,source,role,created_at&order=id.asc&limit=30`
  ).catch(() => [])) ?? [];
  if (!rows.length) return 0;
  for (const t of rows) {
    await sb(env, "PATCH", `agent_tasks?id=eq.${t.id}`, {
      status: "failed",
      result: `[ระบบ v19.4] ปิดงานอัตโนมัติเก่า (สร้าง ${String(t.created_at).slice(0, 16)}Z) — เกิน 48 ชม. และไม่เคยเริ่มทำงาน ปิดเพื่อไม่ให้คิวและงบโควตาค้างของเก่า`,
      locked_until: null,
    }, "return=minimal").catch(() => {});
  }
  await audit(env, "system", "v19:stale_auto_sweep", { closed: rows.length }, true, `ปิดงานอัตโนมัติเก่า ${rows.length} งาน (เกิน 48 ชม.)`).catch(() => {});
  return rows.length;
}

// ───────── v10b: เก็บงานสนทนาคนจริงที่ค้างผิดปกติ ─────────
// หลักการ: งาน owner/member ควรจบใน 1-2 รอบ cron (5-10 นาที) ถ้าเกินนั้นแปลว่ามีอะไรผิดปกติ
//   ผู้ใช้ไม่ควรต้องเดาว่าบอทตายหรือกำลังทำ — ระบบต้องพูดเอง
//   (ไม่เพิ่มคอลัมน์ DB — ระบบเดิมใช้ legacy service key รัน DDL ไม่ได้
//    รายการ "แจ้งแล้ว" เก็บใน agent_config คีย์ stuck_notified แทน: "282,285,...")
async function relieveStuckChats(env) {
  const now = Date.now();
  const stuck = (await sb(env, "GET",
    `agent_tasks?status=eq.open&source=in.(owner,member)&or=(locked_until.is.null,locked_until.lt.${encodeURIComponent(new Date().toISOString())})` +
    `&created_at=lt.${encodeURIComponent(new Date(now - 20 * 6e4).toISOString())}&order=id.asc&limit=5&select=id,role,goal,created_at,reply_channel_id,reply_message_id`
  ).catch(() => [])) ?? [];
  if (!stuck.length) return;
  const cfg = await getConfig(env, true).catch(() => ({}));
  const notified = new Set(String(cfg?.stuck_notified ?? "").split(",").filter(Boolean).map(Number));
  for (const t of stuck) {
    const ageMin = Math.round((now - Date.parse(t.created_at)) / 6e4);
    if (ageMin >= 60) {
      // ปิดงาน + แจ้งผู้ใช้ตามจริง (งานสนทนาไม่ควรค้างข้ามชั่วโมง)
      await sb(env, "PATCH", `agent_tasks?id=eq.${t.id}`, {
        status: "failed",
        result: `[ระบบ] งานค้างเกิน ${ageMin} นาที — ปิดอัตโนมัติ`,
        locked_until: null,
      }, "return=minimal").catch(() => {});
      if (t.reply_channel_id) {
        await dc(env, "POST", `/channels/${t.reply_channel_id}/messages`, {
          content: `⚠️ ขออภัยครับ/ค่ะ — คำสั่งนี้ ("${String(t.goal ?? "").slice(0, 80)}") ยังไม่สำเร็จภายใน ${ageMin} นาที ระบบได้พักงานไว้แล้ว ลองสั่งใหม่อีกครั้งได้เลย (ถ้าซ้ำอีก ระบบจะรายงานทีมพัฒนาให้ตรวจสอบ)`,
          allowed_mentions: { parse: [] },
          ...(t.reply_message_id ? { message_reference: { message_id: String(t.reply_message_id), fail_if_not_exists: false } } : {}),
        }).catch(() => {});
      }
    } else if (!notified.has(t.id) && t.reply_channel_id) {
      // แจ้งครั้งแรกครบ 20 นาที: "ยังทำอยู่" — ผู้ใช้ไม่ต้องเฝ้าหน้าจอ
      const sent = await dc(env, "POST", `/channels/${t.reply_channel_id}/messages`, {
        content: `🛠️ คำสั่งนี้ยังอยู่ในคิวดำเนินการ (${ageMin} นาทีแล้ว — ช่วงนี้โมเดล/โควตาหนาแน่น) ระบบจะทำต่อเองและโพสต์ผลที่ช่องนี้ครับ/ค่ะ ไม่ต้องรอเฝ้าหน้าจอ`,
        allowed_mentions: { parse: [] },
      }).catch(() => null);
      if (sent) {
        notified.add(t.id);
        await setConfig(env, "stuck_notified", [...notified].slice(-50).join(",")).catch(() => {});
      }
    }
  }
}

// ───────── งานบ้านกลางคืน: รวมโน้ตเก่าเป็นสรุป + ล้างความจำหมดอายุ + สำรองสมอง ─────────
// v6: ไม่มีการกลั่น episode อีกต่อไป (เราไม่เก็บบทสนทนาของผู้ใช้แล้ว — ดูได้ใน Discord)
async function nightlyJob(env, time) {
  if (time.getUTCHours() !== 20) return; // 03:00 ไทย
  const cfg = await getConfig(env, true).catch(() => ({}));
  const last = cfg.mem_last_nightly ? Date.parse(cfg.mem_last_nightly) : 0;
  if (last && Date.now() - last < 20 * 36e5) return;
  await setConfig(env, "mem_last_nightly", new Date().toISOString());
  // v19: ถ้ามี Workflows binding ให้ยกงานบ้านทั้งก้อนไปรันแบบ resume ได้ (ตายกลางทาง = ทำต่อ)
  if (env.MAINT_FLOW?.create) {
    try {
      const today = new Date().toISOString().slice(0, 10);
      await env.MAINT_FLOW.create({ id: `nightly-${today}` });
      return; // workflow ทำงานเบื้องหลัง — ไม่รันซ้ำใน cron
    } catch (e) {
      console.error("workflow create failed (fallback to direct):", e.message);
    }
  }
  await nightlyMaintenance(env);
  // สำรอง "สมอง" (config + สถานะงาน + ความจำทั้งหมด) ไป KV/R2 ทุกคืน — เก็บย้อนหลัง 7 วัน
  await backupMemory(env).catch((err) => console.error("backup failed:", err.message));
}

// ───────── setup ครั้งแรก (เดิม) ─────────
async function setup(env, cfg) {
  try {
    const [app, me, guilds] = await Promise.all([
      dc(env, "GET", "/oauth2/applications/@me"),
      dc(env, "GET", "/users/@me"),
      dc(env, "GET", "/users/@me/guilds"),
    ]);
    const owner = app.team?.owner_user_id ?? app.owner?.id;

    if (cfg.commands_version !== COMMANDS_VERSION) {
      await dc(env, "PUT", `/applications/${env.DISCORD_APP_ID}/commands`, COMMANDS);
      await setConfig(env, "commands_version", COMMANDS_VERSION);
    }

    if (!guilds?.length) {
      await setConfig(env, "setup_error", `บอทยังไม่ได้อยู่ในเซิร์ฟเวอร์ใด — เชิญด้วยลิงก์: https://discord.com/oauth2/authorize?client_id=${env.DISCORD_APP_ID}&scope=bot%20applications.commands&permissions=8`);
      await setConfig(env, "owner_id", owner);
      await setConfig(env, "bot_id", me.id);
      return;
    }

    const guildId = guilds[0].id;
    let staffChannel = cfg.staff_channel_id;
    if (!staffChannel) {
      staffChannel = (await dc(env, "GET", `/guilds/${guildId}/channels`)).find((c) => c.name === "ai-staff")?.id;
      if (!staffChannel) {
        staffChannel = (
          await dc(env, "POST", `/guilds/${guildId}/channels`, {
            name: "ai-staff",
            type: 0,
            topic: "ช่องทีมงาน AI C-Suite — รายงานการริเริ่มงานและการตัดสินใจของระบบ (ส่วนตัว)",
            permission_overwrites: [
              { id: guildId, type: 0, deny: "1024" },
              ...[owner, me.id].filter(Boolean).map((id) => ({ id, type: 1, allow: "68608" })),
            ],
          }, "AI C-Suite: สร้างช่องทีมงาน")
        ).id;
      }
    }

    await setConfig(env, "guild_id", guildId);
    await setConfig(env, "owner_id", owner);
    await setConfig(env, "bot_id", me.id);
    await setConfig(env, "staff_channel_id", staffChannel);
    await setConfig(env, "setup_error", null);
    await setConfig(env, "setup_done", true);

    await postStaff(env, `✅ **ORDIVERITH AI C-Suite พร้อมทำงานอัตโนมัติ**
เซิร์ฟเวอร์: ${guilds[0].name}
บริษัทนี้ขับเคลื่อนตัวเอง: ทุกตำแหน่งคิดเอง ริเริ่มโครงการเอง (propose_initiative) ประชุมวางแผนทุกจันทร์ 09:00 สรุปผลทุกศุกร์ 17:00 — ไม่รอให้มีคำถามถึงทำงาน
งานเสี่ยงสูงที่ AI ริเริ่มเอง (ลบ/แบน/แก้ระบบ) จะขออนุมัติผ่านการ์ดปุ่มกดในช่องนี้ — ระบบจะรอจนกว่า owner จะกดอนุมัติเท่านั้น (ไม่มีการทำอัตโนมัติ) ส่วนคำสั่งตรงจาก owner จะทำทันทีพร้อมแจ้งยืนยันผล`);
  } catch (err) {
    await setConfig(env, "setup_error", String(err.message).slice(0, 300));
    throw err;
  }
}

// ───────── คิวอนุมัติงานเสี่ยงสูง — เตือนอย่างเดียว ไม่มีการทำอัตโนมัติ ─────────
// (owner กำหนด 21 ธ.ค. 2026: ห้าม execute เอง — รอจนกว่า owner จะกดปุ่มอนุมัติผ่าน GUI เท่านั้น)
// execute_after ในตาราง agent_pending = เวลานัดเตือน (สร้างคำขอ + 6 ชม.) ไม่ใช่เวลา execute
async function remindPending(env) {
  const nowIso = new Date().toISOString();
  const due = await sb(env, "GET", `agent_pending?status=eq.pending&execute_after=lte.${encodeURIComponent(nowIso)}&order=id.asc&limit=3`).catch(() => []);
  for (const item of due ?? []) {
    // เตือนคำขอหนึ่งงานครั้งเดียว — ใช้ config key กันเตือนซ้ำ
    const key = `pend_rem_${item.id}`;
    const cfg = await getConfig(env, true).catch(() => ({}));
    if (cfg[key]) continue;
    await setConfig(env, key, new Date().toISOString());
    await postStaff(env, `⏰ **เตือนคำขออนุมัติ #${item.id}** (ค้างมาแล้ว ${REMIND_AFTER_HOURS} ชม.): ${describeAction(item.tool, item.args)}\nยังไม่ได้ทำอะไรทั้งสิ้น — ระบบจะรอการกดปุ่มจาก owner เท่านั้น (\`/approve\` หรือ \`/veto\`)`);
  }
}

// ───────── ตารางปลุก v7 — รอบตรวจ + วงจรรายสัปดาห์ ─────────
// v7 ยกเลิก activityAware (ข้ามรอบเมื่อเงียบ) — เวลาเงียบคือเวลาที่บริษัทต้องสร้างงานเอง
//   ทุกรอบเช็กโครงการของตัวเองก่อน (initiative_list) → มีงานค้างให้ทำต่อทันที
// v8.2 (งานวิจัยรอบ 2, 24 ธ.ค.): ฝังสรุปสถานะโครงการลง goal ล่วงหน้าแทนการสั่งให้โมเดลเรียก initiative_list
//   เอง — เดิมเผาโควตาโมเดล 43 ครั้งเพื่อคำตอบ "ไม่มีโครงการ" ที่ระบบรู้อยู่แล้วจาก DB (deterministic)
async function initiativesSnapshot(env) {
  const rows = (await sb(env, "GET", `agent_initiatives?order=updated_at.desc&limit=15&select=id,title,status,owner_role,tasks,updated_at`).catch(() => [])) ?? [];
  if (!rows.length) return "ปัจจุบันไม่มีโครงการในระบบเลย (ตรวจตอนสร้างงานนี้) — ข้ามขั้นดูโครงการไปทำขั้นถัดไปได้เลย";
  const st = { proposed: "รอพิจารณา", active: "เดินหน้า", paused: "พัก", done: "เสร็จ", dropped: "ยกเลิก" };
  return "สถานะโครงการล่าสุด (ตรวจตอนสร้างงานนี้ — ต้องการรายละเอียดค่อยเรียก initiative_list):\n" + rows.map((r) => {
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    const doneN = tasks.filter((t) => t?.status === "done").length;
    return `#${r.id} [${st[r.status] ?? r.status}][เจ้าของ ${String(r.owner_role).toUpperCase()}] ${r.title}${tasks.length ? ` — งาน ${doneN}/${tasks.length} เสร็จ` : ""}`;
  }).join("\n");
}
// v9 (ปัญหา 1 ของ owner): รอบตรวจเป็น "ภารกิจ+เกณฑ์" ไม่ใช่ขั้นตอนที่ 1-2-3-4-5 บังคับ
//   — ปล่อยให้แต่ละตำแหน่งวางแผนเองว่าจะทำอะไรก่อนหลัง (Anthropic: ห้ามยัด edge-case list,
//   กำหนดแค่ objective + boundaries; งานวิจัย over-prompting: กฎเยอะ = ชะงัก)
const CHECK_GOAL = `รอบตรวจประจำตำแหน่ง (บริษัทขับเคลื่อนตัวเอง — ไม่รอให้มีคำถาม)\n[สถานะโครงการ]\nภารกิจ: ดูแลทุกอย่างที่ค้างอยู่ในความรับผิดชอบของคุณ — งานย่อยโครงการของคุณ งานที่คุณมอบให้ทีม (ยังไม่ตอบ/เงียบนาน = ไล่ตาม) และสัญญาณใหม่จากเซิร์ฟเวอร์ที่เห็นว่าองค์กรควรลงมือ\nเกณฑ์: ทุกอย่างที่ค้างได้รับการขับเคลื่อนหรือมีเหตุผลชัดเจนว่าทำไม่ได้ สิ่งใหม่ที่คุ้มค่า (อิงข้อมูลจริง) ถูกเสนอเป็นโครงการ ตอบ NOOP เฉพาะเมื่อพิจารณาครบแล้วจริงๆ`;

const WEEKLY_PLAN_GOAL = `ประชุมวางแผนรายสัปดาห์ (จันทร์ 09:00 ไทย — หน้าที่สำคัญที่สุดของสัปดาห์)\nภารกิจ: ตัดสินใจเรื่องโครงการทั้งหมด — proposed ไหนคุ้ม → active (ระบบ kick-off งานเข้าคิวอัตโนมัติ) ไหนไม่คุ้ม → dropped พร้อมเหตุผล ค้างเกินเหตุ → ไล่ตามเจ้าของงาน และถ้ายังไม่มีอะไรเดินหน้า ออกแบบโครงการที่ทำได้จริงจากข้อมูลจริง\nเกณฑ์: ไม่มีโครงการค้างโดยไม่มีข้อสรุป แผนสัปดาห์นี้ถูกจดไว้ (note_write shared=true) และรายงานสรุปออกไปแล้ว`;

const WEEKLY_REVIEW_GOAL = `สรุปผลรายสัปดาห์ (ศุกร์ 17:00 ไทย)\nภารกิจ: ปิดจบโครงการ — งานครบ → done พร้อม result สรุปว่าได้อะไร เดินไม่ไหว → dropped พร้อมเหตุผลตรงๆ (การยกเลิกที่มีเหตุผลดีกว่าปล่อยค้าง) และสรุปภาพรวมสัปดาห์: อะไรได้ผล อะไรไม่ได้ บทเรียนอะไร จดเป็นความจำกลาง\nเกณฑ์: ทุกโครงการมีสถานะที่สะท้อนความจริง และ owner ได้รับสรุปที่อ่านแล้วรู้สึนทั้งภาพ`;

const HEARTBEATS = [
  {
    role: "ceo", source: "daily", hours: [6], minIntervalMs: 20 * 36e5,
    goal: `สรุปประจำวัน (13:00 ไทย): ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และความคืบหน้าโครงการด้วย initiative_list แล้วรายงานสั้นๆ: วันนี้ทีมทำอะไร โครงการไหนเดินหน้า/ติดขัด พร้อมแผนที่เหลือของวัน — ถ้ายังไม่มีแผนบันทึกไว้ ให้สร้างแผนของคุณเองจากข้อมูลจริงที่เห็น จดลง note_write (shared=true) แล้วมอบหมายงานที่จำเป็นด้วย delegate`,
  },
  { role: "ceo", source: "hb", hours: [1, 11], minIntervalMs: 1.5 * 36e5, goal: CHECK_GOAL },
  { role: "coo", source: "hb", hours: [3, 13], minIntervalMs: 1.5 * 36e5, goal: CHECK_GOAL },
  { role: "cto", source: "hb", hours: [5, 15], minIntervalMs: 1.5 * 36e5, goal: `รอบตรวจสุขภาพระบบ (12:00/22:00 ไทย)\n[สถานะโครงการ]\nภารกิจ: ดูแลความเป็นอยู่ของระบบ — งานโครงการของคุณ ผิดปกติจาก audit/คิวงาน และสถิติเครื่องมือ (tool_stats ช่วยเห็นตัวที่ error สูงหรือไม่มีใครใช้)\nเกณฑ์: ปัญหาจริงถูกระบุและเสนอแนวทางแก้ ระบบปกติ = รายงานสั้น หมายเหตุ: ถ้า cf_get แจ้งว่า CF_ACCOUNT_ID ยังเป็น placeholder ไม่ต้องเรียกซ้ำ — บันทึกเป็นข้อจำกัดแล้วรายงาน owner ผ่าน contact_owner ครั้งเดียวพอ` },
  { role: "cmo", source: "hb", hours: [7, 17], minIntervalMs: 1.5 * 36e5, goal: `รอบคิดหาไอเดียเติบโต (14:00/24:00 ไทย)\n[สถานะโครงการ]\nภารกิจ: ขับเคลื่อนการเติบโตของเซิร์ฟเวอร์ — โครงการการตลาดที่เดินอยู่ต้องคืบหน้า ไอเดียใหม่ต้องอิงสถิติจริงและบทเรียนจากไอเดียเดิม (อันไหนได้ผล อันไหนไม่)\nเกณฑ์: ไอเดียที่คุ้มถูกยกระดับเป็นโครงการ หรือมีเหตุผลชัดว่ารออะไรอยู่` },
  { role: "chro", source: "hb", hours: [9], minIntervalMs: 1.5 * 36e5, goal: `รอบดูแลชุมชน (16:00 ไทย)\n[สถานะโครงการ]\nภารกิจ: ดูแลบรรยากาศและคนในเซิร์ฟเวอร์ — สมาชิกใหม่ สัญญาณ conflict ช่องที่เงียบผิดปกติ และโอกาสชม/มอบรางวัลสมาชิกที่มีส่วนร่วม\nเกณฑ์: สัญญาณที่ต้องดูแลถูกจับไว้ (จด note_write) สิ่งที่อยู่ในอำนาจคุณได้รับการลงมือ ที่เกินอำนาจถูกเสนอต่อ` },
  // ── วงจรรายสัปดาห์ (v7): บริษัทวางแผนเองทุกจันทร์ สรุปผลเองทุกศุกร์ ──
  { role: "ceo", source: "weekly_plan", hours: [2], days: [1], minIntervalMs: 6 * 24 * 36e5, goal: WEEKLY_PLAN_GOAL },   // จันทร์ 09:00 ไทย
  { role: "ceo", source: "weekly_review", hours: [10], days: [5], minIntervalMs: 6 * 24 * 36e5, goal: WEEKLY_REVIEW_GOAL }, // ศุกร์ 17:00 ไทย
  // ── v17 3B การเรียนรู้ต่อเนื่อง: เสาร์ 09:00 ไทย — วิเคราะห์ audit 7 วัน (โค้ดล้วน 0 token)
  //    สร้างงานปรับปรุงให้ทีมเอง (เช่น 429 สูง → งาน CTO ตรวจชั้นสำรอง) — ครั้งเดียว/สัปดาห์ กันซ้ำใน learning.js
  { role: "ceo", source: "weekly_learning", hours: [2], days: [6], minIntervalMs: 6 * 24 * 36e5, goal: `รอบเรียนรู้ต่อเนื่อง (เสาร์ 09:00 ไทย)\nภารกิจ: ระบบวิเคราะห์ข้อมูล 7 วันแล้วสร้างงานปรับปรุงให้ทีมไว้แล้ว — หน้าที่คุณคืออ่านรายงานสุขภาพล่าสุด (note ทีมหรือ /status) แล้วยืนยัน/ปรับสิ่งที่ระบบเสนอให้ตรงภาพจริง พร้อมเลือก 1 เรื่องที่สำคัญสุดของสัปดาห์หน้ามาเป็นโฟกัส\nเกณฑ์: มีข้อสรุปว่าสัปดาห์หน้าโฟกัสอะไร และงานปรับปรุงที่ระบบสร้างไว้ถูกยืนยันหรือปรับแล้ว (จด note_write shared=true)` },
];

async function heartbeat(env, time) {
  const hour = time.getUTCHours();
  const minute = time.getUTCMinutes();
  const dow = time.getUTCDay(); // 0=อาทิตย์ ... 1=จันทร์ ... 5=ศุกร์
  // v17 hotfix (28 ธ.ค. — บั๊ก "พักโมเดลทุกชั้น" ทั้งวัน): ทุกชั้นโมเดลพัก = ไม่สร้างงานตรวจรอบนี้
  //   เหตุผล 2 ข้อ: (1) งานที่สร้างไปก็ตายกลางทางแล้วจัดคิวใหม่ — เปลืองพอ ๆ กับยิงเปล่า
  //   (2) รอบตรวจ 5 ตำแหน่ง×ทุกชั่วโมงคือแหล่งกินโควตาใหญ่สุด พอหยุดตอนโควตาหมด = โควตาที่เหลือ
  //   (และหลังรีเซ็ต) ถูกเก็บไว้ให้ "คำถามของผู้ใช้" ก่อนเสมอ
  //   ยกเว้น: รอบรายสัปดาห์ (จันทร์ 02:00 = weekly_plan, เสาร์ 02:00 = weekly_learning) ยังสร้างตามปกติ
  //   — งานสำคัญกับธุรกิจ รอในคิวจนโควตารีเซ็ตเองได้
  try {
    const { meshCoolingSnapshot } = await import("../mesh/mesh.js");
    const snap = meshCoolingSnapshot(env);
    if (snap.allCooling) {
      const isWeeklyRound = hour === 2 && (dow === 1 || dow === 6);
      if (!isWeeklyRound) {
        await audit(env, "system", "heartbeat_skipped", { reason: "all model layers cooling", next_open: snap.nextOpenAt }, true, `v17: ข้ามรอบตรวจ ${hour}:${minute} UTC — ทุกชั้นพัก เก็บโควตาให้คำถามผู้ใช้`).catch(() => {});
        return;
      }
    }
  } catch { /* snapshot พัง = ตัดสินใจแบบเดิม (สร้างงานตามปกติ) */ }
  const cfgNow = await getConfig(env, true).catch(() => ({}));
  const planMode = cfgNow.autonomy_mode === "plan"; // v18: โหมด plan ลดรอบตรวจเดิมเหลือรายสัปดาห์
  for (const hb of HEARTBEATS) {
    // v18: งานอัตโนมัติเดิมเหลือเฉพาะรายสัปดาห์ + สรุปรายวัน (รอบตรวจรายชั่วโมงย้ายไปแผนงาน)
    if (planMode && !["weekly_plan", "weekly_review", "weekly_learning", "daily"].includes(hb.source)) continue;
    if (!hb.hours.includes(hour) || minute >= 5) continue; // รอบตรวจสร้างเฉพาะช่วง 5 นาทีแรกของชั่วโมงนั้น
    if (hb.days && !hb.days.includes(dow)) continue;      // รอบรายสัปดาห์: เฉพาะวันที่กำหนด

    // กันซ้ำ: งานเปิดอยู่แล้ว / ยังไม่ถึงช่วงห่างขั้นต่ำ
    const existing = await sb(env, "GET", `agent_tasks?role=eq.${hb.role}&source=eq.${hb.source}&status=eq.open&select=id&limit=1`);
    if (existing?.length) continue;
    const hbKey = `hb_last_${hb.role}_${hb.source}`;
    const last = cfgNow[hbKey] ? Date.parse(cfgNow[hbKey]) : 0;
    if (last && Date.now() - last < hb.minIntervalMs) continue;

    // v7: ไม่มีการข้ามรอบเมื่อเงียบอีกต่อไป — เงียบ = เวลาทำงานของบริษัท (รอบตรวจจะพาไปเช็กโครงการเอง)

    await setConfig(env, hbKey, new Date().toISOString());
    // v8.2: ฝังสถานะโครงการจริง (จาก DB ตรง ๆ) ลง goal — โมเดลไม่ต้องเผาโควตาเรียก initiative_list เอง
    const goal = hb.goal.includes("[สถานะโครงการ]")
      ? hb.goal.replace("[สถานะโครงการ]", await initiativesSnapshot(env))
      : hb.goal;
    await sb(env, "POST", "agent_tasks", { role: hb.role, goal, source: hb.source }, "return=minimal");

    // v17 3B: พร้อมรอบ weekly_learning — วิเคราะห์ audit แบบโค้ดล้วน + สร้างงานปรับปรุงให้ทีม
    //   (0 token โมเดล — ตัวเลขมาจาก DB ตรง ๆ; ครั้งเดียว/สัปดาห์ กันซ้ำภายใน learning.js เอง)
    if (hb.source === "weekly_learning") {
      try {
        const { weeklyLearning } = await import("./learning.js");
        await weeklyLearning(env);
      } catch (e) { console.error("weeklyLearning failed:", e.message); }
    }
  }

  // keep-alive Supabase ชั่วโมงละครั้ง
  if (minute === 3) await pingSupabase(env);
}

export { tick, relieveStuckChats };
