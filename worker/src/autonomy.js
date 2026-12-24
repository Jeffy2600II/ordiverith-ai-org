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
import { sb, getConfig, setConfig } from "./db.js";
import { dc } from "./dc.js";
import { COMMANDS, COMMANDS_VERSION } from "./commands.js";
import { processTask } from "./agent.js";
import { processMeetingTask } from "./meetings.js";
import { postStaff } from "./guard.js";
import { pingSupabase } from "./supabase.js";
import { refreshGroqModels } from "./models.js";
import { nightlyMaintenance, backupMemory } from "./memory.js";
import { researchTick } from "./research.js";
import { describeAction } from "./outguard.js";
import { pushStaleInitiatives } from "./initiatives.js";
import { REMIND_AFTER_HOURS } from "./approval.js";

async function tick(env, now = Date.now()) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  const time = new Date(now);
  const cfg = await getConfig(env, true).catch((err) => (console.error("config failed:", err.message), null));
  if (!cfg) return;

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
    const rest = (await sb(env, "GET",
      `agent_tasks?${openCond}&source=not.in.(owner,member,delegate,ack,meeting,initiative)&select=id,source&order=id.asc&limit=${6 - open.length}`
    ).catch(() => [])) ?? [];
    open.push(...rest);
  }
  for (const task of open ?? []) {
    if (task.source === "meeting") {
      // ที่ประชุม: ล็อกงานกันซ้ำ แล้วถามความเห็นครบ 5 ตำแหน่ง + ลงมติ + การ์ดผล
      const claimed = (await sb(env, "PATCH", `agent_tasks?id=eq.${task.id}&status=eq.open`, { locked_until: new Date(Date.now() + 120e3).toISOString() }, "return=representation"))?.[0];
      if (claimed) {
        const r = await processMeetingTask(env, claimed).catch((e) => ({ done: true, text: `ที่ประชุมล้มเหลว: ${e.message}` }));
        await sb(env, "PATCH", `agent_tasks?id=eq.${task.id}`, { status: "done", result: String(r.text ?? "").slice(0, 500), locked_until: null, history: [] }, "return=minimal").catch(() => {});
      }
    } else {
      await processTask(env, task.id, { budgetMs: 6e4 });
    }
  }

  await nightlyJob(env, time).catch((err) => console.error("nightly failed:", err.message));
}

// ───────── งานบ้านกลางคืน: รวมโน้ตเก่าเป็นสรุป + ล้างความจำหมดอายุ + สำรองสมอง ─────────
// v6: ไม่มีการกลั่น episode อีกต่อไป (เราไม่เก็บบทสนทนาของผู้ใช้แล้ว — ดูได้ใน Discord)
async function nightlyJob(env, time) {
  if (time.getUTCHours() !== 20) return; // 03:00 ไทย
  const cfg = await getConfig(env, true).catch(() => ({}));
  const last = cfg.mem_last_nightly ? Date.parse(cfg.mem_last_nightly) : 0;
  if (last && Date.now() - last < 20 * 36e5) return;
  await setConfig(env, "mem_last_nightly", new Date().toISOString());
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
const CHECK_GOAL = `รอบตรวจประจำตำแหน่ง (บริษัทขับเคลื่อนตัวเอง — ไม่รอให้มีคำถาม):\n[สถานะโครงการ]\n(1) ถ้ามีงานย่อยของคุณค้างอยู่ในโครงการที่เดินหน้า ให้ลงมือทำต่อทันทีแล้วรายงานด้วย initiative_update (2) ตรวจงานที่คุณเคยมอบหมายให้เพื่อนร่วมทีมด้วย my_delegations — งานไหนเงียบนานให้ไล่ตาม อย่ามอบซ้ำ (3) ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และเรื่องค้างจากความจำ (memory_search) (4) ถ้าไม่มีอะไรค้างเลย ให้ประเมินว่ามีสิ่งใดที่องค์กรควรทำต่อแบบเป็นโครงการ — ถ้ามีข้อมูลจริงสนับสนุน เสนอด้วย propose_initiative (อย่าเสนอถ้าไม่มีเหตุผลจากข้อมูลจริง) (5) ตอบสั้นๆ ว่า NOOP เฉพาะเมื่อพิจารณาครบแล้วจริงๆ ไม่มีอะไรคุ้มค่าจะทำ`;

const WEEKLY_PLAN_GOAL = `ประชุมวางแผนรายสัปดาห์ (จันทร์ 09:00 ไทย — หน้าที่สำคัญที่สุดของสัปดาห์): (1) ดูโครงการทั้งหมดด้วย initiative_list (ครั้งเดียวเห็นทุกสถานะ) (2) ทบทวนผลสัปดาห์ที่แล้วจากความจำ (memory_search คำว่า 'แผน') และสรุปผลโครงการที่จบแล้ว (3) ตัดสินใจ: โครงการ proposed ไหนคุ้มค่า → อนุมัติเป็น active ด้วย initiative_update (ระบบจะ kick-off งานเข้าคิวทุกตำแหน่งอัตโนมัติ) — โครงการไหนไม่คุ้ม → dropped พร้อมเหตุผล (4) ถ้ายังไม่มีโครงการเดินหน้าเลย ให้ออกแบบ 1-2 โครงการที่ทำได้จริงจากข้อมูล discord_overview แล้วเสนอ (propose_initiative) และอนุมัติทันทีถ้าเห็นคุ้ม (5) จดแผนสัปดาห์นี้ด้วย note_write (shared=true) ให้ทีมใช้ร่วมกัน แล้วรายงานสรุปแผนสัปดาห์เป็นการ์ดที่ช่องที่เหมาะสม`;

const WEEKLY_REVIEW_GOAL = `สรุปผลรายสัปดาห์ (ศุกร์ 17:00 ไทย): (1) ดูโครงการด้วย initiative_list — โครงการที่งานครบแล้วให้ปิดเป็น done พร้อม result สรุปว่าได้อะไร (2) โครงการที่เดินไม่ไหว/ไม่คุ้มแล้ว ให้ dropped พร้อมเหตุผลตรงๆ — การยกเลิกที่มีเหตุผลคือการตัดสินใจที่ดี อย่าปล่อยค้าง (3) โครงการที่ค้าง ให้ถามเจ้าของงานด้วย message_colleague หรือปรับแผน (4) สรุปภาพรวมสัปดาห์: อะไรได้ผล อะไรไม่ได้ผล บทเรียนอะไร จดเป็นความจำกลาง (note_write shared=true) แล้วรายงาน owner เป็นข้อความชัดเจน`;

const HEARTBEATS = [
  {
    role: "ceo", source: "daily", hours: [6], minIntervalMs: 20 * 36e5,
    goal: `สรุปประจำวัน (13:00 ไทย): ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และความคืบหน้าโครงการด้วย initiative_list แล้วรายงานสั้นๆ: วันนี้ทีมทำอะไร โครงการไหนเดินหน้า/ติดขัด พร้อมแผนที่เหลือของวัน — ถ้ายังไม่มีแผนบันทึกไว้ ให้สร้างแผนของคุณเองจากข้อมูลจริงที่เห็น จดลง note_write (shared=true) แล้วมอบหมายงานที่จำเป็นด้วย delegate`,
  },
  { role: "ceo", source: "hb", hours: [1, 11], minIntervalMs: 1.5 * 36e5, goal: CHECK_GOAL },
  { role: "coo", source: "hb", hours: [3, 13], minIntervalMs: 1.5 * 36e5, goal: CHECK_GOAL },
  { role: "cto", source: "hb", hours: [5, 15], minIntervalMs: 1.5 * 36e5, goal: `รอบตรวจสุขภาพระบบ (12:00/22:00 ไทย): เริ่มจาก initiative_list — ถ้ามีงานโครงการของคุณค้างให้ทำต่อก่อน แล้วใช้ cf_get ตรวจ Worker ชื่อ ordiverith-ai-csuite (settings/schedules), db_select ตรวจ agent_audit ล่าสุดที่ ok=false และ agent_tasks ที่ค้าง ถ้าพบปัญหาจริงให้เสนอแนวทางแก้ด้วย propose_improvement และ report_to_ceo เฉพาะเรื่องสำคัญ ถ้าปกติและไม่มีงานค้าง ตอบสั้นๆ ว่า NOOP` },
  { role: "cmo", source: "hb", hours: [7, 17], minIntervalMs: 1.5 * 36e5, goal: `รอบคิดหาไอเดียเติบโต (14:00/24:00 ไทย): เริ่มจาก initiative_list — โครงการการตลาดที่เดินอยู่ให้ขับเคลื่อนต่อก่อนเสมอ แล้วดูสถิติจริงด้วย discord_overview ทบทวนไอเดียเดิมจากความจำ (memory_search ว่า 'growth') ว่าอันไหนได้ผล ก่อนเสนอของใหม่ที่ทำได้ฟรี — ไอเดียที่คุ้มจริงให้ยกระดับเป็นโครงการด้วย propose_initiative จดลง note_write (shared=true, key=growth-ideas) แล้วรายงาน CEO ด้วย report_to_ceo สั้นๆ` },
  { role: "chro", source: "hb", hours: [9], minIntervalMs: 1.5 * 36e5, goal: `รอบดูแลชุมชน (16:00 ไทย): เริ่มจาก initiative_list — ถ้ามีโครงการชุมชนของคุณค้างให้ทำต่อก่อน แล้วตรวจภาพรวมเซิร์ฟเวอร์ด้วย discord_overview หาสัญญาณที่ควรดูแล (สมาชิกใหม่ บรรยากาศ ช่องที่เงียบ) จดข้อสังเกตลง note_write เฉพาะเรื่องใหม่ ถ้ามีสิ่งที่ควรทำทันทีและอยู่ในอำนาจคุณ ให้ลงมือเอง ถ้าเป็นเรื่องใหญ่ให้ report_to_ceo — ถ้าไม่มีอะไรและไม่มีโครงการค้าง ตอบสั้นๆ ว่า NOOP` },
  // ── วงจรรายสัปดาห์ (v7): บริษัทวางแผนเองทุกจันทร์ สรุปผลเองทุกศุกร์ ──
  { role: "ceo", source: "weekly_plan", hours: [2], days: [1], minIntervalMs: 6 * 24 * 36e5, goal: WEEKLY_PLAN_GOAL },   // จันทร์ 09:00 ไทย
  { role: "ceo", source: "weekly_review", hours: [10], days: [5], minIntervalMs: 6 * 24 * 36e5, goal: WEEKLY_REVIEW_GOAL }, // ศุกร์ 17:00 ไทย
];

async function heartbeat(env, time) {
  const hour = time.getUTCHours();
  const minute = time.getUTCMinutes();
  const dow = time.getUTCDay(); // 0=อาทิตย์ ... 1=จันทร์ ... 5=ศุกร์
  for (const hb of HEARTBEATS) {
    if (!hb.hours.includes(hour) || minute >= 5) continue; // รอบตรวจสร้างเฉพาะช่วง 5 นาทีแรกของชั่วโมงนั้น
    if (hb.days && !hb.days.includes(dow)) continue;      // รอบรายสัปดาห์: เฉพาะวันที่กำหนด

    // กันซ้ำ: งานเปิดอยู่แล้ว / ยังไม่ถึงช่วงห่างขั้นต่ำ
    const existing = await sb(env, "GET", `agent_tasks?role=eq.${hb.role}&source=eq.${hb.source}&status=eq.open&select=id&limit=1`);
    if (existing?.length) continue;
    const hbKey = `hb_last_${hb.role}_${hb.source}`;
    const cfgNow = await getConfig(env, true).catch(() => ({}));
    const last = cfgNow[hbKey] ? Date.parse(cfgNow[hbKey]) : 0;
    if (last && Date.now() - last < hb.minIntervalMs) continue;

    // v7: ไม่มีการข้ามรอบเมื่อเงียบอีกต่อไป — เงียบ = เวลาทำงานของบริษัท (รอบตรวจจะพาไปเช็กโครงการเอง)

    await setConfig(env, hbKey, new Date().toISOString());
    // v8.2: ฝังสถานะโครงการจริง (จาก DB ตรง ๆ) ลง goal — โมเดลไม่ต้องเผาโควตาเรียก initiative_list เอง
    const goal = hb.goal.includes("[สถานะโครงการ]")
      ? hb.goal.replace("[สถานะโครงการ]", await initiativesSnapshot(env))
      : hb.goal;
    await sb(env, "POST", "agent_tasks", { role: hb.role, goal, source: hb.source }, "return=minimal");
  }

  // keep-alive Supabase ชั่วโมงละครั้ง
  if (minute === 3) await pingSupabase(env);
}

export { tick };
