// worker/src/autonomy.js — หัวใจการทำงานอัตโนมัติ (ปรับใหม่ 20 ธ.ค. 2026)
//
// การปลุก (ออกแบบใหม่ — เดิมคือทุก 3 ชม. รอบละหลายตำแหน่ง = เปลืองโควตาและรกช่อง staff):
//   cron ทุก 5 นาที = ประมวลผลงานค้าง/คิวเสี่ยงสูง เท่านั้น (ไม่เรียกโมเดลถ้าไม่มีงาน)
//   ตาราง "รอบตรวจ" (เรียกโมเดล 1 งาน/รอบ) จัดเป็นกลางวันตามเวลาไทย:
//     06:00 UTC (13:00 ไทย)  CEO  สรุปประจำวัน — รอบเดียวที่รันทุกวันเสมอ
//     01:00 UTC (08:00 ไทย)  CEO  รอบตรวจเช้า (ข้ามได้ถ้าไม่มีกิจกรรม)
//     13:00 UTC (20:00 ไทย)  CEO  รอบตรวจเย็น (ข้ามได้ถ้าไม่มีกิจกรรม)
//     07:00 UTC (14:00 ไทย)  CTO  ตรวจสุขภาพระบบ
//     04:00 UTC (11:00 ไทย)  CMO  คิดไอเดียเติบโต
//     10:00 UTC (17:00 ไทย)  CHRO ดูแลชุมชน
//   กลางคืนไทย (19:00-05:00 ไทย) ไม่มีรอบตรวจเลย — ให้ทีมพัก
//   + รอบวิจัย 09:00 UTC (16:00 ไทย) จ-ศ หมุนเวียนตำแหน่ง (ดู research.js)
//
// 20:00 UTC (03:00 ไทย) = งานบ้าน: กลั่น episode เก่าเป็นข้อเท็จจริง + รวมโน้ตเก่า + สำรอง "สมอง" + mem_maintain
import { sb, getConfig, setConfig } from "./db.js";
import { dc } from "./dc.js";
import { COMMANDS, COMMANDS_VERSION } from "./commands.js";
import { processTask } from "./agent.js";
import { guardedExec, postStaff } from "./guard.js";
import { pingSupabase } from "./supabase.js";
import { refreshGroqModels } from "./models.js";
import { nightlyMaintenance, backupMemory } from "./memory.js";
import { researchTick } from "./research.js";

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

  await processPending(env).catch((err) => console.error("pending failed:", err.message));
  await heartbeat(env, time).catch((err) => console.error("heartbeat failed:", err.message));
  await researchTick(env, time).catch((err) => console.error("research failed:", err.message));

  // ประมวลผลงาน open (เรียง owner ก่อน — ตอบคนจริงให้เร็วที่สุด)
  const nowIso = new Date().toISOString();
  const open = await sb(env, "GET",
    `agent_tasks?status=eq.open&and=(or(locked_until.is.null,locked_until.lt.${encodeURIComponent(nowIso)}),or(not_before.is.null,not_before.lt.${encodeURIComponent(nowIso)}))&select=id&order=source.desc,id.asc&limit=3`
  ).catch(() => []);
  for (const task of open ?? []) await processTask(env, task.id, { budgetMs: 6e4 });

  await nightlyJob(env, time).catch((err) => console.error("nightly failed:", err.message));
}

// ───────── งานบ้านกลางคืน: กลั่นความจำ (บีบอัด episode → ข้อเท็จจริง) ─────────
async function nightlyJob(env, time) {
  if (time.getUTCHours() !== 20) return; // 03:00 ไทย
  const cfg = await getConfig(env, true).catch(() => ({}));
  const last = cfg.mem_last_nightly ? Date.parse(cfg.mem_last_nightly) : 0;
  if (last && Date.now() - last < 20 * 36e5) return;
  await setConfig(env, "mem_last_nightly", new Date().toISOString());
  const out = await nightlyMaintenance(env);
  // สำรอง "สมอง" (config + งาน + audit + ความจำทั้งหมด) ไป KV/R2 ทุกคืน — เก็บย้อนหลัง 7 วัน
  await backupMemory(env).catch((err) => console.error("backup failed:", err.message));
  // บีบประวัติบทสนทนาของงานเก่า (เก็บ result ไว้ใช้ทำ reply chain)
  const iso = encodeURIComponent(new Date(Date.now() - 7 * 864e5).toISOString());
  await sb(env, "PATCH", `agent_tasks?status=in.(done,failed)&created_at=lt.${iso}&steps=gt.0`, { history: [] }, "return=minimal").catch(() => {});
  if (out?.distill?.distilled) {
    await postStaff(env, `🧠 ระบบความจำ: กลั่นบทสนทนาเก่าเป็น ${out.distill.distilled} ข้อเท็จจริง (ลบ episode ต้นฉบับ ${out.distill.removed ?? 0} รายการ) เพื่อประหยัดพื้นที่`).catch(() => {});
  }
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
งานเสี่ยงสูง (ลบ/แบน/แก้ระบบ) จะเข้าคิว 20 นาทีแล้วทำเอง — owner ยกเลิกได้ด้วย \`/veto\``);
  } catch (err) {
    await setConfig(env, "setup_error", String(err.message).slice(0, 300));
    throw err;
  }
}

// ───────── คิวงานเสี่ยงสูง (เดิม) ─────────
async function processPending(env) {
  const nowIso = new Date().toISOString();
  const pending = await sb(env, "GET", `agent_pending?status=eq.pending&execute_after=lte.${encodeURIComponent(nowIso)}&order=id.asc&limit=3`);
  for (const item of pending ?? []) {
    const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${item.id}&status=eq.pending`, { status: "running" });
    if (!claimed?.length) continue;
    const result = await guardedExec(env, item.role, item.tool, item.args, { trusted: true, fromQueue: true });
    const failed = result.startsWith("ผิดพลาด");
    await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: failed ? "failed" : "done", result: result.slice(0, 500) }, "return=minimal");
    await postStaff(env, `${failed ? "❌" : "✅"} ดำเนินการ #${item.id} \`${item.tool}\` (${item.role.toUpperCase()}): ${result.slice(0, 300)}`);
  }
}

// ───────── รอบตรวจตามตารางใหม่ ─────────
const HEARTBEATS = [
  {
    role: "ceo", source: "daily", hours: [6], minIntervalMs: 20 * 36e5,
    goal: "สรุปประจำวัน (13:00 ไทย): ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และความคืบหน้าจากความจำของคุณ แล้วรายงานสั้นๆ พร้อมแผนวันนี้ ถ้ายังไม่มีแผนบันทึกไว้ ให้สร้างแผนของคุณเองจากข้อมูลจริงที่เห็น จดลง note_write (shared=true) แล้วมอบหมายงานที่จำเป็นด้วย delegate — จบด้วยการตอบผู้อ่านรายงาน",
  },
  {
    role: "ceo", source: "heartbeat", hours: [1, 13], minIntervalMs: 5.5 * 36e5, activityAware: true,
    goal: "รอบตรวจประจำ: ดูภาพรวมเซิร์ฟเวอร์และความคืบหน้าของแผนที่จดไว้ ถ้ามีสิ่งที่ควรทำตอนนี้ให้ลงมือเองหรือ delegate ให้ฝ่ายที่เห็นว่าเหมาะ ถ้าไม่มีสิ่งเร่งด่วน ให้ทบทวนแผนเดิมจากความจำแล้วปรับปรุงหรือเสนอสิ่งใหม่ที่อิงข้อมูลจริง จด note_write เฉพาะของใหม่จริงๆ — ถ้าจริงๆ ไม่มีอะไรจะเสนอหรือทำเลย ตอบสั้นๆ ว่า NOOP",
  },
  {
    role: "cto", source: "heartbeat", hours: [7], minIntervalMs: 20 * 36e5,
    goal: "รอบตรวจสุขภาพระบบ (14:00 ไทย): ใช้ cf_get ตรวจ Worker ชื่อ ordiverith-ai-csuite (settings/schedules), ใช้ db_select ตรวจ agent_audit ล่าสุดที่ ok=false และ agent_tasks ที่ค้าง ถ้าพบปัญหาจริงให้เสนอแนวทางแก้ด้วย propose_improvement และ report_to_ceo เฉพาะเรื่องสำคัญ ถ้าปกติตอบสั้นๆ ว่า NOOP",
  },
  {
    role: "cmo", source: "heartbeat", hours: [4], minIntervalMs: 20 * 36e5,
    goal: "รอบคิดหาไอเดียเติบโต (11:00 ไทย): ดูสถิติจริงด้วย discord_overview แล้วทบทวนไอเดียเดิมจากความจำ (ใช้ memory_search ว่า 'growth') ว่าอันไหนทำแล้วได้ผล ก่อนเสนอของใหม่ 1-2 ข้อที่ทำได้ฟรี จดลง note_write (shared=true, key=growth-ideas) แล้วรายงาน CEO ด้วย report_to_ceo สั้นๆ — อย่าสร้างช่อง/กิจกรรมใหม่ในรอบนี้ จะลงมือเฉพาะเมื่อมีเหตุผลแข็งแรงจากข้อมูลจริง",
  },
  {
    role: "chro", source: "heartbeat", hours: [10], minIntervalMs: 20 * 36e5,
    goal: "รอบดูแลชุมชน (17:00 ไทย): ตรวจภาพรวมเซิร์ฟเวอร์ด้วย discord_overview หาสัญญาณที่ควรดูแล (สมาชิกใหม่ บรรยากาศ ช่องที่เงียบ) จดข้อสังเกตลง note_write เฉพาะเรื่องใหม่ ถ้ามีสิ่งที่ควรทำทันทีและอยู่ในอำนาจคุณ ให้ลงมือเอง ถ้าเป็นเรื่องใหญ่ให้ report_to_ceo — ถ้าไม่มีอะไรตอบสั้นๆ ว่า NOOP",
  },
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

    // activityAware: ถ้าไม่มีกิจกรรมใหม่เลย (ไม่มีงานผู้ใช้/คิว) ให้ข้ามรอบนี้ไปเลย — ไม่ปลุกทีมเปล่าๆ
    if (hb.activityAware) {
      try {
        const since = new Date(Date.now() - 6 * 36e5).toISOString();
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
