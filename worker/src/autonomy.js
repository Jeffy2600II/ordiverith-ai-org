// worker/src/autonomy.js — หัวใจการทำงานอัตโนมัติ (ปรับใหม่ 20 ธ.ค. 2026 บ่าย)
//
// การปลุก (ออกแบบใหม่อีกครั้ง — ให้ทีมทำงานได้ "ทั้งวัน" แต่ไม่ถี่จนเปลืองโควตา):
//   cron ทุก 5 นาที = ประมวลผลงานค้าง/คิวอนุมัติ เท่านั้น (ไม่เรียกโมเดลถ้าไม่มีงาน)
//   รอบตรวจหมุนเวียน "ทุก 2 ชั่วโมง" 08:00–24:00 ไทย (9 รอบ/วัน — เว้นห่างไม่เกิน 2 ชม.):
//     01:00 UTC (08:00 ไทย) CEO   ·  11:00 UTC (18:00 ไทย) CEO
//     03:00 UTC (10:00 ไทย) COO   ·  13:00 UTC (20:00 ไทย) COO
//     05:00 UTC (12:00 ไทย) CTO   ·  15:00 UTC (22:00 ไทย) CTO
//     07:00 UTC (14:00 ไทย) CMO   ·  17:00 UTC (24:00 ไทย) CMO
//     09:00 UTC (16:00 ไทย) CHRO
//   06:00 UTC (13:00 ไทย) CEO สรุปประจำวัน — รอบเดียวที่รันทุกวันเสมอ
//   ถ้า 2 ชม. ที่ผ่านมาไม่มีกิจกรรมเลย (ไม่มีงาน/คิว/บทสนทนา) → ข้ามรอบนั้นได้ (กันเปลืองโควตา)
//   00:00–08:00 ไทย: ทีมพัก (งานบ้านกลั่นความจำ+สำรองสมอง 03:00 ไทย 20:00 UTC เหมือนเดิม)
//   + รอบวิจัย 09:00 UTC (16:00 ไทย) จ-ศ หมุนเวียนตำแหน่ง (ดู research.js)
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

  // ประมวลผลงาน open (เรียง owner ก่อน — ตอบคนจริงให้เร็วที่สุด)
  // v6: งาน source='meeting' = ที่ประชุมลงมติ (ถามความเห็น 5 ตำแหน่ง) — แยกเส้นทางจากงานสนทนา
  const nowIso = new Date().toISOString();
  const open = await sb(env, "GET",
    `agent_tasks?status=eq.open&and=(or(locked_until.is.null,locked_until.lt.${encodeURIComponent(nowIso)}),or(not_before.is.null,not_before.lt.${encodeURIComponent(nowIso)}))&select=id,source&order=source.desc,id.asc&limit=3`
  ).catch(() => []);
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
ทุกตำแหน่งคิดเอง ตัดสินใจเอง ริเริ่มงานเองตามบทบาท และจดแผน/ไอเดียไว้ในความจำของระบบ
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

// ───────── รอบตรวจหมุนเวียนทุก 2 ชั่วโมง (กลางวันไทย) ─────────
const CHECK_GOAL = "รอบตรวจประจำตำแหน่ง: ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และทบทวนแผน/เรื่องที่ค้างจากความจำของคุณ (memory_search) แล้วเลือกทำสิ่งที่เป็นหน้าที่ของคุณให้เดินหน้า: ลงมือเองด้วยเครื่องมือของคุณ ประสานเพื่อนร่วมทีมด้วย message_colleague/ask_colleague หรือมอบงานด้วย delegate จดสิ่งที่ตกลงกันลง note_write — ถ้าจริงๆ ไม่มีอะไรจะทำหรือเสนอ ตอบสั้นๆ ว่า NOOP";
const HEARTBEATS = [
  {
    role: "ceo", source: "daily", hours: [6], minIntervalMs: 20 * 36e5,
    goal: "สรุปประจำวัน (13:00 ไทย): ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และความคืบหน้าจากความจำของคุณ แล้วรายงานสั้นๆ พร้อมแผนวันนี้ ถ้ายังไม่มีแผนบันทึกไว้ ให้สร้างแผนของคุณเองจากข้อมูลจริงที่เห็น จดลง note_write (shared=true) แล้วมอบหมายงานที่จำเป็นด้วย delegate — จบด้วยการตอบผู้อ่านรายงาน",
  },
  { role: "ceo", source: "hb", hours: [1, 11], minIntervalMs: 1.5 * 36e5, activityAware: true, goal: CHECK_GOAL },
  { role: "coo", source: "hb", hours: [3, 13], minIntervalMs: 1.5 * 36e5, activityAware: true, goal: CHECK_GOAL },
  { role: "cto", source: "hb", hours: [5, 15], minIntervalMs: 1.5 * 36e5, activityAware: true, goal: `รอบตรวจสุขภาพระบบ (12:00/22:00 ไทย): ใช้ cf_get ตรวจ Worker ชื่อ ordiverith-ai-csuite (settings/schedules), ใช้ db_select ตรวจ agent_audit ล่าสุดที่ ok=false และ agent_tasks ที่ค้าง ถ้าพบปัญหาจริงให้เสนอแนวทางแก้ด้วย propose_improvement และ report_to_ceo เฉพาะเรื่องสำคัญ ถ้าปกติตอบสั้นๆ ว่า NOOP` },
  { role: "cmo", source: "hb", hours: [7, 17], minIntervalMs: 1.5 * 36e5, activityAware: true, goal: `รอบคิดหาไอเดียเติบโต (14:00/24:00 ไทย): ดูสถิติจริงด้วย discord_overview แล้วทบทวนไอเดียเดิมจากความจำ (ใช้ memory_search ว่า 'growth') ว่าอันไหนทำแล้วได้ผล ก่อนเสนอของใหม่ 1-2 ข้อที่ทำได้ฟรี จดลง note_write (shared=true, key=growth-ideas) แล้วรายงาน CEO ด้วย report_to_ceo สั้นๆ — อย่าสร้างช่อง/กิจกรรมใหม่ในรอบนี้ จะลงมือเฉพาะเมื่อมีเหตุผลแข็งแรงจากข้อมูลจริง` },
  { role: "chro", source: "hb", hours: [9], minIntervalMs: 1.5 * 36e5, activityAware: true, goal: `รอบดูแลชุมชน (16:00 ไทย): ตรวจภาพรวมเซิร์ฟเวอร์ด้วย discord_overview หาสัญญาณที่ควรดูแล (สมาชิกใหม่ บรรยากาศ ช่องที่เงียบ) จดข้อสังเกตลง note_write เฉพาะเรื่องใหม่ ถ้ามีสิ่งที่ควรทำทันทีและอยู่ในอำนาจคุณ ให้ลงมือเอง ถ้าเป็นเรื่องใหญ่ให้ report_to_ceo — ถ้าไม่มีอะไรตอบสั้นๆ ว่า NOOP` },
];

async function heartbeat(env, time) {
  const hour = time.getUTCHours();
  const minute = time.getUTCMinutes();
  for (const hb of HEARTBEATS) {
    if (!hb.hours.includes(hour) || minute >= 5) continue; // รอบตรวจสร้างเฉพาะช่วง 5 นาทีแรกของชั่วโมงนั้น

    // กันซ้ำ: งานเปิดอยู่แล้ว / ยังไม่ถึงช่วงห่างขั้นต่ำ
    const existing = await sb(env, "GET", `agent_tasks?role=eq.${hb.role}&source=eq.${hb.source}&status=eq.open&select=id&limit=1`);
    if (existing?.length) continue;
    const hbKey = `hb_last_${hb.role}_${hb.source}`;
    const cfgNow = await getConfig(env, true).catch(() => ({}));
    const last = cfgNow[hbKey] ? Date.parse(cfgNow[hbKey]) : 0;
    if (last && Date.now() - last < hb.minIntervalMs) continue;

    // activityAware: 2 ชม. ที่ผ่านมาไม่มีกิจกรรมเลย (ไม่มีงานผู้ใช้/คิว/บทสนทนา) → ข้ามรอบ กันปลุกทีมเปล่าๆ
    if (hb.activityAware) {
      try {
        const since = new Date(Date.now() - 2 * 36e5).toISOString();
        const recent = await sb(env, "GET", `agent_tasks?source=in.(owner,member,delegate,colleague)&created_at=gte.${encodeURIComponent(since)}&select=id&limit=1`);
        const pending = await sb(env, "GET", `agent_pending?status=eq.pending&select=id&limit=1`);
        if (!recent?.length && !pending?.length) continue;
      } catch {}
    }

    await setConfig(env, hbKey, new Date().toISOString());
    await sb(env, "POST", "agent_tasks", { role: hb.role, goal: hb.goal, source: hb.source }, "return=minimal");
  }

  // keep-alive Supabase ชั่วโมงละครั้ง
  if (minute === 3) await pingSupabase(env);
}

export { tick };
