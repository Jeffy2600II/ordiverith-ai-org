import { sb as d, getConfig as _, setConfig as s } from "./db.js";
import { dc as u } from "./dc.js";
import { COMMANDS as g, COMMANDS_VERSION as p } from "./commands.js";
import { processTask as w } from "./agent.js";
import { execTool as h, postStaff as f } from "./tools.js";
import { pingSupabase as S } from "./supabase.js";

async function tick(env, now = Date.now()) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  const time = new Date(now);
  const cfg = await _(env, true).catch((err) => (console.error("config failed:", err.message), null));
  if (!cfg) return;

  // setup ครั้งแรก
  if (env.DISCORD_BOT_TOKEN && !cfg.setup_done) {
    if (!cfg.setup_error || time.getUTCMinutes() % 5 === 0) {
      await setup(env, cfg).catch((err) => console.error("setup failed:", err.message));
    }
  }

  await processPending(env).catch((err) => console.error("pending failed:", err.message));
  await heartbeat(env, time).catch((err) => console.error("heartbeat failed:", err.message));

  // ประมวลผลงาน open (สูงสุด 2 งานต่อรอบ)
  const nowIso = new Date().toISOString();
  const open = await d(env, "GET", `agent_tasks?status=eq.open&or=(locked_until.is.null,locked_until.lt.${encodeURIComponent(nowIso)})&select=id&order=id.asc&limit=2`).catch(() => []);
  for (const task of open ?? []) await w(env, task.id, { budgetMs: 2e4 });
}

async function setup(env, cfg) {
  try {
    const [app, me, guilds] = await Promise.all([
      u(env, "GET", "/oauth2/applications/@me"),
      u(env, "GET", "/users/@me"),
      u(env, "GET", "/users/@me/guilds"),
    ]);
    const owner = app.team?.owner_user_id ?? app.owner?.id;

    if (cfg.commands_version !== p) {
      await u(env, "PUT", `/applications/${env.DISCORD_APP_ID}/commands`, g);
      await s(env, "commands_version", p);
    }

    if (!guilds?.length) {
      await s(env, "setup_error", `บอทยังไม่ได้อยู่ในเซิร์ฟเวอร์ใด — เชิญด้วยลิงก์: https://discord.com/oauth2/authorize?client_id=${env.DISCORD_APP_ID}&scope=bot%20applications.commands&permissions=8`);
      await s(env, "owner_id", owner);
      await s(env, "bot_id", me.id);
      return;
    }

    const guildId = guilds[0].id;
    let staffChannel = cfg.staff_channel_id;
    if (!staffChannel) {
      staffChannel = (await u(env, "GET", `/guilds/${guildId}/channels`)).find((c) => c.name === "ai-staff")?.id;
      if (!staffChannel) {
        staffChannel = (
          await u(env, "POST", `/guilds/${guildId}/channels`, {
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

    await s(env, "guild_id", guildId);
    await s(env, "owner_id", owner);
    await s(env, "bot_id", me.id);
    await s(env, "staff_channel_id", staffChannel);
    await s(env, "setup_error", null);
    await s(env, "setup_done", true);

    await f(env, `✅ **ORDIVERITH AI C-Suite พร้อมทำงานอัตโนมัติ**
เซิร์ฟเวอร์: ${guilds[0].name}
ทุกตำแหน่งคิดเอง ตัดสินใจเอง ริเริ่มงานเองตามบทบาท และจดแผน/ไอเดียไว้ในความจำของระบบ
งานเสี่ยงสูง (ลบ/แบน/แก้ระบบ) จะเข้าคิว 20 นาทีแล้วทำเอง — owner ยกเลิกได้ด้วย \`/veto\``);
  } catch (err) {
    await s(env, "setup_error", String(err.message).slice(0, 300));
    throw err;
  }
}

async function processPending(env) {
  const nowIso = new Date().toISOString();
  const pending = await d(env, "GET", `agent_pending?status=eq.pending&execute_after=lte.${encodeURIComponent(nowIso)}&order=id.asc&limit=3`);
  for (const item of pending ?? []) {
    const claimed = await d(env, "PATCH", `agent_pending?id=eq.${item.id}&status=eq.pending`, { status: "running" });
    if (!claimed?.length) continue;
    const result = await h(env, item.role, item.tool, item.args, { trusted: true, fromQueue: true });
    const failed = result.startsWith("ผิดพลาด");
    await d(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: failed ? "failed" : "done", result: result.slice(0, 500) }, "return=minimal");
    await f(env, `${failed ? "❌" : "✅"} ดำเนินการ #${item.id} \`${item.tool}\` (${item.role.toUpperCase()}): ${result.slice(0, 300)}`);
  }
}

async function heartbeat(env, time) {
  const hour = time.getUTCHours();
  const jobs = [];

  // CEO: สรุปประจำวัน 13:00 ไทย
  if (hour === 6) {
    jobs.push([
      "ceo",
      "สรุปประจำวัน (13:00 ไทย): ดูภาพรวมเซิร์ฟเวอร์ด้วย discord_overview และความคืบหน้าจากความจำของคุณ (note_write ที่จดไว้) แล้วรายงานสั้นๆ เป็นภาษาไทย พร้อมแผนวันนี้ ถ้ายังไม่มีแผนบันทึกไว้ ให้สร้างแผนของคุณเองจากข้อมูลจริงที่เห็น จดลง note_write แล้วมอบหมายงานที่จำเป็นด้วย delegate — รายงานด้วย final และจบงาน",
      "daily",
    ]);
  }

  // CEO: รอบตรวจทุก 3 ชั่วโมง — เน้นความคิดริเริ่ม
  if (hour % 3 === 0 && hour !== 6) {
    jobs.push([
      "ceo",
      "รอบตรวจประจำและคิดริเริ่ม: ดูภาพรวมเซิร์ฟเวอร์และความคืบหน้าของแผนที่จดไว้ ถ้ามีสิ่งที่ควรทำตอนนี้ให้ลงมือเองหรือ delegate ให้ฝ่ายที่เห็นว่าเหมาะ ถ้าไม่มีสิ่งเร่งด่วน ให้ใช้เวลานี้คิดพัฒนาเซิร์ฟเวอร์: เสนอไอเดียหรือปรับแผนใหม่ที่อิงข้อมูลจริง แล้วจดลง note_write เพื่อให้ทีมทำต่อ — ตอบ NOOP ได้เฉพาะเมื่อจริงๆ ไม่มีอะไรจะเสนอหรือทำเลย",
      "heartbeat",
    ]);
  }

  // CTO: สุขภาพระบบทุก 6 ชม. (+1)
  if (hour % 6 === 1) {
    jobs.push([
      "cto",
      "รอบตรวจสุขภาพระบบ: ใช้ cf_get ตรวจ Worker ชื่อ ordiverith-ai-csuite (settings/schedules), ใช้ db_select ตรวจ agent_audit ล่าสุดที่ ok=false และ agent_tasks ที่ค้าง ถ้าพบปัญหาหรือเห็นโอกาสพัฒนา ให้ propose_improvement และ report_to_ceo ถ้าปกติตอบ NOOP",
      "heartbeat",
    ]);
  }

  // CMO: คิดไอเดียเติบโตทุก 12 ชม. (+4)
  if (hour % 12 === 4) {
    jobs.push([
      "cmo",
      "รอบคิดหาไอเดียเติบโต: ดูสถิติจริงด้วย discord_overview แล้วเสนอไอเดียดึงสมาชิกใหม่/กิจกรรม 1-2 ข้อที่ทำได้ฟรีและทำเองได้ จดลง note_write (key=growth-ideas, ถ้ามีเดิมให้ทบทวนและปรับปรุง ไม่ซ้ำเดิม) และลงมือทำข้อที่คุณทำเองได้ทันทีถ้าคุ้ม (เช่น สร้างช่อง/กิจกรรม/ลิงก์เชิญ) รายงาน CEO ด้วย report_to_ceo สั้นๆ แล้วจบด้วย final",
      "heartbeat",
    ]);
  }

  // CHRO: ดูแลชุมชนทุก 12 ชม. (+10)
  if (hour % 12 === 10) {
    jobs.push([
      "chro",
      "รอบดูแลชุมชน: ตรวจภาพรวมเซิร์ฟเวอร์ด้วย discord_overview หาสัญญาณที่ควรดูแล (สมาชิกใหม่ บรรยากาศ ช่องที่เงียบ) จดข้อสังเกตลง note_write ถ้ามีสิ่งที่ควรทำทันทีและอยู่ในอำนาจคุณ (เช่น ปรับ onboarding) ให้ลงมือเอง ถ้าเป็นเรื่องใหญ่ให้ report_to_ceo แล้วจบด้วย final",
      "heartbeat",
    ]);
  }

  for (const [role, goal, source] of jobs) {
    const existing = await d(env, "GET", `agent_tasks?role=eq.${role}&source=eq.${source}&status=eq.open&select=id&limit=1`);
    if (existing?.length) continue;
    await d(env, "POST", "agent_tasks", { role, goal, source }, "return=minimal");
  }

  // keep-alive Supabase ทุกชั่วโมงที่ :03
  if (hour === 3 || time.getUTCMinutes() === 3) await S(env);
}

export { tick };
