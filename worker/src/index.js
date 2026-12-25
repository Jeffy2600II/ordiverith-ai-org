// worker/src/index.js — จุดเข้า Worker (v6, 20 ธ.ค. 2026 เย็น + v7 /initiatives)
// ใหม่ใน v6:
//   · หน้าต่างอินเทอร์แอคทีฟ: ปุ่มถูก "ล็อคทันที" หลังกด (type 7 UPDATE_MESSAGE + disabled)
//     รองรับ 2 เส้นทาง: Discord ยิงตรงมาที่ Worker (Interactions Endpoint URL)
//     หรือ Gateway รับ INTERACTION_CREATE แล้วส่งต่อมาที่ /internal/interaction — ครอบคลุมทุกการตั้งค่า
//   · บริบทบทสนทนา = ข้อความจริงล่าสุดในช่อง Discord (gateway ส่งมา) — เลิกดึงจาก DB
//   · แดชบอร์ดเว็บพื้นฐาน (GET /) — ดูสถานะ AI ทำงานไหม ทำอะไร ตามที่ owner สั่ง
//   · คำสั่ง /meetings — ดูผลที่ประชุมล่าสุด · v7: /initiatives — ดูโครงการบริษัทขับเคลื่อนตัวเอง
import { verifyDiscordSignature } from "./verify.js";
import { selfTest, groqProbe } from "./models.js";
import { resolveRole } from "./prompts.js";
import { editOriginal } from "./discord.js";
import { sb, getConfig } from "./db.js";
import { processTask } from "./agent.js";
import { tick } from "./autonomy.js";
import { GATEWAY_CODE } from "./gateway_code.js";
import { guardedExec } from "./guard.js";
import { describePendingRow, lockPendingCard } from "./approval.js";
import { describeAction, safeText } from "./outguard.js";
import { workingApprovalCard, decidedApprovalCard } from "./components.js";
import { recentMeetings, describeMeetingRow } from "./meetings.js";
import { recentInitiatives, describeInitiativeRow } from "./initiatives.js";
import { handleDashboard } from "./dashboard.js";

// ─── Endpoint ภายใน (เรียกจาก gateway บน Render — ต้องมี INTERNAL_SECRET) ───
async function handleInternal(request, env, ctx, url) {
  const secret = request.headers.get("x-internal-secret");
  if (!env.INTERNAL_SECRET || secret !== env.INTERNAL_SECRET) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  if (url.pathname === "/internal/bootstrap") {
    return Response.json({
      ok: true,
      worker_base: "https://ordiverith-ai-csuite.nontakorn2600.workers.dev",
      bot_token: env.DISCORD_BOT_TOKEN ?? null,
      app_id: env.DISCORD_APP_ID ?? null,
      supabase_url: env.SUPABASE_URL ?? null,
      supabase_key: env.SUPABASE_SERVICE_KEY ?? null,
    });
  }

  if (url.pathname === "/gateway.js") {
    return new Response(GATEWAY_CODE, { headers: { "Content-Type": "application/javascript; charset=utf-8" } });
  }

  // v8.4 (แผนรอบ 5): probe พิสูจน์แคช Groq แบบแยกตัวแปร — ดู models.js groqProbe
  //   ปลอดภัยเพราะผูก x-internal-secret เหมือน endpoint อื่น + ไม่แตะ Discord/DB อะไรนอกจาก audit
  if (url.pathname === "/internal/cache-probe") {
    const out = await groqProbe(env).catch((e) => ({ error: String(e.message).slice(0, 300) }));
    return Response.json(out);
  }

  if (url.pathname === "/internal/task") {
    const body = await request.json().catch(() => ({}));
    const role = resolveRole(body.role ?? "ceo");
    const cfg = await getConfig(env).catch(() => ({}));
    const isOwner = !!cfg.owner_id && body.user_id === cfg.owner_id;

    // v6: บริบทบทสนทนา = ข้อความจริงล่าสุดในช่อง (gateway ดึงจาก Discord มาให้)
    //   แทนการเก็บ/ดึงประวัติจากฐานข้อมูล — Discord เก็บอยู่แล้ว เราไม่เก็บซ้ำ
    const ctxMsgs = Array.isArray(body.channel_context)
      ? body.channel_context
          .filter((m) => m && String(m.t ?? "").trim())
          .slice(-12)
          .map((m) => ({
            role: m.b ? "assistant" : "user",
            content: `${m.b ? `[ข้อความก่อนหน้าของทีม AI${m.u ? ` (${String(m.u).slice(0, 32)})` : ""}]` : `[ข้อความก่อนหน้าจาก ${String(m.u ?? "ผู้ใช้").slice(0, 32)}]`} ${String(m.t).slice(0, 400)}`,
          }))
      : [];
    // v9.1 (ปัญหา 1 ของ owner): ส่งตัวตนผู้ถามครบถ้วน — ชื่อแสดงผล + ชื่อช่อง ไม่ใช่แค่ ID ตัวเลข
    //   โมเดลจึงรู้ว่ากำลังคุยกับใคร (เรียกชื่อได้ จำสมาชิกได้) และอยู่ช่องบริบทอะไร
    const displayName = String(body.username ?? "").slice(0, 48).trim();
    const channelName = String(body.channel_name ?? "").slice(0, 64).trim();
    const who = isOwner
      ? `เจ้าของเซิร์ฟเวอร์${displayName ? ` (${displayName})` : ""}`
      : `สมาชิก ${displayName || `<@${body.user_id}>`}${body.user_id ? ` [ID ${body.user_id}]` : ""}`;
    const where = channelName ? ` ในช่อง #${channelName}` : "";
    const goalText = isOwner
      ? String(body.question ?? "").slice(0, 1500)
      : `[${who} ถาม${where}] ${String(body.question ?? "").slice(0, 1400)}`;

    const created = await sb(env, "POST", "agent_tasks", {
      role,
      goal: goalText,
      source: isOwner ? "owner" : "member",
      user_id: body.user_id ? String(body.user_id) : null,
      history: [...ctxMsgs, { role: "user", content: goalText }],
      // v7.2: แนบช่องตอบกลับตั้งแต่สร้างงานเสมอ (เดิมแนบเฉพาะงานที่ค้าง)
      //   เพื่อให้งานที่ถูกมอบต่อ (delegate/report_to_ceo) ส่งผลไปช่องที่ผู้ใช้รออยู่ได้
      reply_channel_id: body.channel_id ? String(body.channel_id) : null,
      reply_message_id: body.message_id ? String(body.message_id) : null,
    }).catch((err) => (console.error("create task failed:", err.message), null));
    const taskId = created?.[0]?.id;
    if (!taskId) return Response.json({ error: "supabase บันทึกไม่สำเร็จ" }, { status: 502 });

    // v7.2: suppressChannelReply — เสร็จแบบ synchronous แล้ว gateway เป็นคนส่งคำตอบเอง
    //   (กันส่งซ้ำสองรอบ) ส่วนงานที่พักไว้รอคำตอบเพื่อนร่วมทีม รอบถัดไป cron จะส่งเองปกติ
    // v8.1: งบ 25s → 45s ตามดีไซน์ v8 (gateway รอ 90s) — รองรับ delegate inline (ลูก 12s) + สรุปในรอบเดียว
    const result = (await processTask(env, taskId, { budgetMs: 45e3, suppressChannelReply: true })) ?? { done: false };
    return Response.json({
      ok: true,
      task_id: taskId,
      status: result.done ? "done" : "pending",
      text: result.done ? String(result.text ?? "").slice(0, 1800) : null,
    });
  }

  // ผูก id ข้อความบอทกับงาน — เพื่อให้ผู้ใช้ reply ข้อความนั้นแล้วคุยต่อได้
  if (url.pathname === "/internal/bind") {
    const b = await request.json().catch(() => ({}));
    if (b.task_id && b.bot_message_id) {
      await sb(env, "PATCH", `agent_tasks?id=eq.${Number(b.task_id)}`, { bot_message_id: String(b.bot_message_id) }, "return=minimal").catch(() => {});
    }
    return Response.json({ ok: true });
  }

  // Interaction ที่ gateway ส่งต่อมา (กรณีแอป Discord ไม่ได้ตั้ง Interactions Endpoint URL)
  // ตอบกลับ Discord ผ่าน REST callback แทน response ตรง — เส้นทางนี้ทำให้ปุ่มกดได้แน่นอนทั้ง 2 วิธีตั้งค่า
  if (url.pathname === "/internal/interaction") {
    const interaction = await request.json().catch(() => null);
    if (!interaction || typeof interaction !== "object") return Response.json({ error: "bad payload" }, { status: 400 });
    if (interaction.type === 1) return Response.json({ ok: true }); // PING จาก validation ของแอป
    const payload = await routeInteraction(interaction, env, ctx).catch((e) => {
      console.error("internal interaction failed:", e.message);
      return { type: 4, data: { content: "⚠️ ระบบขัดข้องชั่วคราว ลองใหม่อีกครั้ง", flags: 64 } };
    });
    // ส่งคำตอบกลับ Discord ผ่าน callback endpoint (interaction token ใช้ได้ 15 นาที)
    if (payload && payload.type !== 5) {
      ctx.waitUntil(fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      }).catch((e) => console.error("interaction callback failed:", e.message)));
    }
    return Response.json({ ok: true });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

// ───────── กระจาย interaction (ใช้ร่วมกันทั้งเส้นทางตรงจาก Discord และผ่าน gateway) ─────────
async function routeInteraction(interaction, env, ctx) {
  if (interaction.type === 1) return { type: 1 }; // PING
  if (interaction.type === 3) return handleButtonCore(interaction, env, ctx); // ปุ่มกด
  if (interaction.type === 2) return handleCommandCore(interaction, env, ctx); // slash command
  return { type: 4, data: { content: "ยังไม่รองรับการใช้งานแบบนี้", flags: 64 } };
}

// ───────── ปุ่มอนุมัติ (custom_id = "ap:<id>" อนุมัติ | "vt:<id>" ยกเลิก) ─────────
// หลัก v6: กดปุ่มปั๊บ → "ล็อคปุ่มทันที" (disabled ทุกปุ่ม + สถานะเปลี่ยน) กันกดซ้ำ/กดแข่งกัน
// ไม่มีการทำอัตโนมัติ — รอจนกว่า owner จะกดปุ่มเท่านั้น
async function handleButtonCore(interaction, env, ctx) {
  const [op, idStr] = String(interaction.data?.custom_id ?? "").split(":");
  const id = Number(idStr);
  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  const userName = interaction.member?.user?.global_name ?? interaction.member?.user?.username ?? interaction.user?.global_name ?? interaction.user?.username ?? "เจ้าของเซิร์ฟเวอร์";
  if (!Number.isFinite(id) || !Number(idStr)) {
    return { type: 7, data: { content: "⚠️ ปุ่มนี้ไม่ทำงานแล้ว (ดูคิวล่าสุดด้วย /actions)", components: [] } };
  }
  const cfg = await getConfig(env).catch(() => ({}));
  if (userId !== cfg.owner_id) {
    return { type: 4, data: { content: "⚠️ ปุ่มนี้สำหรับเจ้าของเซิร์ฟเวอร์เท่านั้น", flags: 64 } };
  }
  const row = (await sb(env, "GET", `agent_pending?id=eq.${id}&select=id,role,tool,args,execute_after,status,requester_name,created_at&limit=1`).catch(() => null))?.[0];
  if (!row || row.status !== "pending") {
    return { type: 7, data: { content: `การ์ด #${id} นี้จบสถานะไปแล้ว${row ? ` (${row.status})` : " (ไม่พบ)"} — ดูคิวล่าสุดด้วย /actions`, components: [] } };
  }
  const actionText = describeAction(row.tool, row.args);

  // ยกเลิก: ล็อคปุ่ม + การ์ดแดง ทันที
  if (op === "vt") {
    const updated = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "vetoed", result: "ยกเลิกโดย owner ผ่านปุ่ม" }, "return=representation").catch(() => null);
    if (!updated?.length) return { type: 7, data: { content: `ไม่พบรายการ #${id} ที่รออนุมัติอยู่`, components: [] } };
    const card = decidedApprovalCard({ id, role: row.role, actionText, decision: "vetoed", byName: userName });
    return { type: 7, data: { content: "", embeds: card.embeds, components: card.components } };
  }
  if (op !== "ap") {
    return { type: 7, data: { content: "⚠️ ปุ่มนี้ไม่ทำงานแล้ว (ดูคิวล่าสุดด้วย /actions)", components: [] } };
  }

  // อนุมัติ: ตอบ "กำลังลงมือ + ปุ่มล็อค" ทันที (กัน timeout 3 วินาที + กันกดซ้ำ)
  // แล้วทำงานเบื้องหลัง แล้วอัปเดตการ์ดเป็นผลลัพธ์จริง
  const working = workingApprovalCard({ id, role: row.role, actionText });
  ctx.waitUntil((async () => {
    const r = await runPendingNow(env, id);
    const card = decidedApprovalCard({ id, role: row.role, actionText, decision: r.ok ? "approved" : "failed", byName: userName, detail: r.detail });
    await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
  })());
  return { type: 7, data: { content: "", embeds: working.embeds, components: working.components } };
}

// อนุมัติและทำทันที (ใช้ร่วมกันทั้งปุ่ม ap: และคำสั่ง /approve) → คืนข้อความผลลัพธ์
async function runPendingNow(env, id) {
  const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${Number(id)}&status=eq.pending`, { status: "running" }, "return=representation").catch(() => null);
  if (!claimed?.length) return { ok: false, detail: `ไม่พบรายการ #${id} ที่รออนุมัติอยู่ (อาจถูกอนุมัติไปแล้ว)` };
  const item = claimed[0];
  const result = await guardedExec(env, item.role, item.tool, item.args, { trusted: true, fromQueue: true });
  const failed = String(result).startsWith("ผิดพลาด");
  await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: failed ? "failed" : "done", result: String(result).slice(0, 500) }, "return=minimal").catch(() => {});
  return {
    ok: !failed,
    detail: `${failed ? "❌ อนุมัติแล้วแต่ทำไม่สำเร็จ" : "✅ อนุมัติและทำเรียบร้อย"} — ${describeAction(item.tool, item.args)}\nผลลัพธ์: ${String(result).slice(0, 300)}`,
  };
}

// ───────── slash commands ─────────
async function handleCommandCore(interaction, env, ctx) {
  const name = interaction.data?.name;
  const options = Object.fromEntries((interaction.data?.options ?? []).map((o) => [o.name, o.value]));
  const userId = interaction.member?.user?.id ?? interaction.user?.id;

  switch (name) {
    case "ask": {
      const role = resolveRole(options.role ?? "ceo");
      const cfg = await getConfig(env).catch(() => ({}));
      const isOwner = !!cfg.owner_id && userId === cfg.owner_id;
      const created = await sb(env, "POST", "agent_tasks", {
        role,
        goal: isOwner ? options.question : `[สมาชิก <@${userId}> ถาม] ${options.question}`,
        source: isOwner ? "owner" : "member",
        user_id: String(userId),
        interaction_token: interaction.token,
        interaction_expires: new Date(Date.now() + 14 * 6e4).toISOString(),
        // v7.2: แนบช่องที่ใช้คำสั่ง — ให้งานที่ถูกมอบต่อส่งผลมาช่องเดิมได้
        reply_channel_id: interaction.channel_id ? String(interaction.channel_id) : null,
        // v8: แนบ user_id ของผู้ถาม + message id — ให้ dm_user และการอ้างอิงข้อความทำงานครบ
        user_id: String(userId),
      }).catch((err) => (console.error("create task failed:", err.message), null));
      const taskId = created?.[0]?.id;
      if (!taskId) return ephemeral("บันทึกงานไม่สำเร็จ (Supabase) ลองใหม่อีกครั้ง");
      ctx.waitUntil(processTask(env, taskId, { budgetMs: 22e3 }));
      return { type: 5 };
    }
    case "briefing": {
      // v8: ดึง result มาแสดงด้วย — แก้บัค "เสร็จแล้วแต่ไม่เจออะไรเลย" (เดิม SELECT ไม่มี result ช่องเลย)
      const rows = (await sb(env, "GET", "agent_tasks?source=in.(owner,member)&status=eq.done&order=id.desc&limit=15&select=id,role,goal,result,created_at").catch(() => [])) ?? [];
      const list = rows.length
        ? rows.map((r, i) => {
            const q = String(r.goal).replace(/^\[สมาชิก[^\]]*\]\s*/, "").slice(0, 60);
            const res = String(r.result ?? "").replace(/\s+/g, " ").slice(0, 100);
            return `${i + 1}. [${r.role}] ${q}${res && res !== "[ตอบผู้ใช้แล้ว]" ? `\n   → ${res}` : ""}`;
          }).join("\n")
        : "ยังไม่มีบทสนทนาล่าสุดให้สรุป (ดูบทสนทนาเต็มได้ใน Discord ตามปกติ)";
      return visible(`**📋 สรุปคำถาม/กิจกรรมล่าสุดของทีม AI**\n${list}`);
    }
    case "status":
      ctx.waitUntil((async () => {
        const [tests, cfg, counts] = await Promise.all([
          selfTest(env),
          getConfig(env, true).catch(() => ({})),
          Promise.all([
            sb(env, "GET", "agent_tasks?status=eq.open&select=id").catch(() => null),
            sb(env, "GET", "agent_pending?status=eq.pending&select=id").catch(() => null),
            sb(env, "GET", "agent_audit?ok=eq.false&select=id&order=id.desc&limit=20").catch(() => null),
          ]),
        ]);
        const [openTasks, pending, errors] = counts;
        const setup = cfg.setup_done
          ? `✅ ผูกเซิร์ฟเวอร์แล้ว (staff channel <#${cfg.staff_channel_id}>)`
          : `⚠️ ยังไม่พร้อม: ${cfg.setup_error ?? (env.DISCORD_BOT_TOKEN ? "กำลัง setup" : "ยังไม่ได้ตั้ง DISCORD_BOT_TOKEN")}`;
        await editOriginal(
          env, interaction.token,
          `**🟢 สถานะระบบ ORDIVERITH AI C-Suite**\nลำดับโมเดล: groq → gemini → workers-ai (พักอัตโนมัติเมื่อโควตาหมด)\n` +
            tests.join("\n") +
            `\n${env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY ? openTasks ? "✅ Supabase ตอบได้" : "⚠️ Supabase เข้าถึงไม่ได้" : "⬜ Supabase ไม่ได้ตั้งค่า"}\n${setup}\n` +
            `งานค้าง: ${openTasks?.length ?? "?"} · รออนุมัติ: ${pending?.length ?? "?"} · ข้อผิดพลาดล่าสุด: ${errors?.length ?? "?"}\nดูภาพรวมทั้งหมดได้ที่หน้าเว็บแดชบอร์ดของระบบ`
        );
      })());
      return { type: 5 };
    case "actions": {
      const cfg = await getConfig(env).catch(() => ({}));
      if (userId !== cfg.owner_id) return ephemeral("เฉพาะเจ้าของเซิร์ฟเวอร์เท่านั้น");
      const rows = (await sb(env, "GET", "agent_pending?status=eq.pending&select=id,role,tool,args,execute_after,created_at,requester_name&order=id.asc&limit=15").catch(() => [])) ?? [];
      return visible(
        rows.length
          ? `**⏳ รายการรออนุมัติ** — ระบบจะไม่ทำอัตโนมัติ ต้องกดปุ่มในการ์ด หรือ /approve · /veto เท่านั้น\n` + rows.map((r) => describePendingRow(r)).join("\n")
          : "ไม่มีรายการรออนุมัติ"
      );
    }
    case "meetings": {
      const rows = await recentMeetings(env, 8).catch(() => []);
      return visible(
        rows.length
          ? `**📋 ที่ประชุมล่าสุดของทีม AI** — ทุกเรื่องสำคัญตัดสินด้วยเสียงข้างมาก (เห็นด้วย ≥ 3 จาก 5 ตำแหน่ง)\n` + rows.map((r) => describeMeetingRow(r)).join("\n")
          : "ยังไม่มีการประชุม — ทีม AI เปิดวาระได้ด้วย call_meeting เมื่อมีเรื่องสำคัญ"
      );
    }
    case "initiatives": {
      const rows = await recentInitiatives(env, 10).catch(() => []);
      return visible(
        rows.length
          ? `**🗂️ โครงการของบริษัท AI** — บริษัทขับเคลื่อนตัวเอง: เสนอ → อนุมัติ → kick-off → เสร็จ\n` + rows.map((r) => describeInitiativeRow(r)).join("\n")
          : "ยังไม่มีโครงการ — ทีม AI เสนอได้ด้วย propose_initiative และ CEO จะทบทวนในประชุมวางแผนทุกจันทร์ 09:00"
      );
    }
    case "approve": {
      const cfg = await getConfig(env).catch(() => ({}));
      if (userId !== cfg.owner_id) return ephemeral("เฉพาะเจ้าของเซิร์ฟเวอร์เท่านั้น");
      const row = (await sb(env, "GET", `agent_pending?id=eq.${Number(options.id)}&select=id,role,tool,args,status&limit=1`).catch(() => null))?.[0];
      ctx.waitUntil((async () => {
        const r = await runPendingNow(env, Number(options.id));
        await editOriginal(env, interaction.token, r.detail ?? "เสร็จแล้ว").catch(() => {});
        if (row) await lockPendingCard(env, row, { decision: r.ok ? "approved" : "failed", byName: "เจ้าของเซิร์ฟเวอร์ (ผ่าน /approve)", detail: r.detail }).catch(() => {});
      })());
      return { type: 5 };
    }
    case "veto": {
      const cfg = await getConfig(env).catch(() => ({}));
      if (userId !== cfg.owner_id) return ephemeral("เฉพาะเจ้าของเซิร์ฟเวอร์เท่านั้น");
      const row = (await sb(env, "GET", `agent_pending?id=eq.${Number(options.id)}&select=id,role,tool,args,status&limit=1`).catch(() => null))?.[0];
      const updated = await sb(env, "PATCH", `agent_pending?id=eq.${Number(options.id)}&status=eq.pending`, { status: "vetoed", result: "ยกเลิกโดย owner ผ่านคำสั่ง /veto" }, "return=representation").catch(() => null);
      if (updated?.length && row) await lockPendingCard(env, row, { decision: "vetoed", byName: "เจ้าของเซิร์ฟเวอร์ (ผ่าน /veto)" }).catch(() => {});
      return visible(updated?.length ? `🛑 ยกเลิกรายการ #${options.id} แล้ว` : `ไม่พบรายการ #${options.id} ที่รอดำเนินการ`);
    }
    default:
      return ephemeral(`ไม่รู้จักคำสั่ง: ${name}`);
  }
}

function visible(content) {
  return { type: 4, data: { content, allowed_mentions: { parse: [] } } };
}
function ephemeral(content) {
  return { type: 4, data: { content: `⚠️ ${content}`, flags: 64 } };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/internal/") || url.pathname === "/gateway.js") {
      return handleInternal(request, env, ctx, url);
    }
    // แดชบอร์ดพื้นฐาน (ภาษาไทย รีเฟรชอัตโนมัติ) — ตั้ง secret DASH_KEY เพื่อล็อคด้วย ?key=
    if (request.method === "GET" && url.pathname === "/") {
      return handleDashboard(request, env);
    }
    if (request.method !== "POST") return new Response("ORDIVERITH AI C-Suite กำลังทำงานอยู่ (แดชบอร์ด: เปิดหน้านี้ด้วยเบราว์เซอร์)", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    // Interaction ที่ Discord ยิงตรงมา (เมื่อตั้ง Interactions Endpoint URL ชี้ที่ Worker)
    const rawBody = await request.text();
    const sig = request.headers.get("x-signature-ed25519");
    const ts = request.headers.get("x-signature-timestamp");
    if (!(await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY, sig, ts, rawBody))) {
      return new Response("Bad signature", { status: 401 });
    }
    const interaction = JSON.parse(rawBody);
    return Response.json(await routeInteraction(interaction, env, ctx));
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, event.scheduledTime));
  },
};
