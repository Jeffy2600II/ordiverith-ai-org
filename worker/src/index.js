import { verifyDiscordSignature } from "./verify.js";
import { selfTest } from "./models.js";
import { resolveRole } from "./prompts.js";
import { logInteraction, fetchRecentActivity } from "./supabase.js";
import { editOriginal } from "./discord.js";
import { sb, getConfig } from "./db.js";
import { processTask } from "./agent.js";
import { tick } from "./autonomy.js";
import { GATEWAY_CODE } from "./gateway_code.js";

// ─── Endpoint ภายใน (เรียกจากเซิร์ฟเวอร์ Render เท่านั้น — ต้องมี INTERNAL_SECRET) ───
async function handleInternal(request, env, ctx, url) {
  const secret = request.headers.get("x-internal-secret");
  if (!env.INTERNAL_SECRET || secret !== env.INTERNAL_SECRET) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  // bootstrap: ส่งค่าที่ gateway ต้องใช้ (ครั้งแรกที่ Render สตาร์ต)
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

  // gateway.js: เสิร์ฟโค้ด gateway ให้ Render ดาวน์โหลดไปรัน (ไม่ต้องมี repo แยก)
  if (url.pathname === "/gateway.js") {
    return new Response(GATEWAY_CODE, {
      headers: { "Content-Type": "application/javascript; charset=utf-8" },
    });
  }

  // task: ประมวลผลงานทันที (gateway รับ mention จาก Discord แล้วส่งต่อมาที่นี่)
  if (url.pathname === "/internal/task") {
    const body = await request.json().catch(() => ({}));
    const role = resolveRole(body.role ?? "ceo");
    const cfg = await getConfig(env).catch(() => ({}));
    const isOwner = !!cfg.owner_id && body.user_id === cfg.owner_id;
    const created = await sb(env, "POST", "agent_tasks", {
      role,
      goal: isOwner
        ? String(body.question ?? "").slice(0, 1500)
        : `[สมาชิก <@${body.user_id}> ถาม] ${String(body.question ?? "").slice(0, 1400)}`,
      source: isOwner ? "owner" : "member",
      // ไม่มี interaction token — gateway จะเป็นคนส่งคำตอบกลับช่องที่ถามเอง
    }).catch((err) => (console.error("create task failed:", err.message), null));
    const taskId = created?.[0]?.id;
    if (!taskId) return Response.json({ error: "supabase บันทึกไม่สำเร็จ" }, { status: 502 });

    const result = (await processTask(env, taskId, { budgetMs: 25e3 })) ?? { done: false };
    if (!result.done && body.channel_id) {
      await sb(env, "PATCH", `agent_tasks?id=eq.${taskId}`, { reply_channel_id: String(body.channel_id), reply_message_id: body.message_id ? String(body.message_id) : null }, "return=minimal").catch(() => {});
    }
    return Response.json({
      ok: true,
      task_id: taskId,
      status: result.done ? "done" : "pending",
      text: result.done ? String(result.text ?? "").slice(0, 1800) : null,
    });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

async function handleInteraction(request, env, ctx, rawBody) {
  const sig = request.headers.get("x-signature-ed25519");
  const ts = request.headers.get("x-signature-timestamp");
  if (!(await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY, sig, ts, rawBody))) {
    return new Response("Bad signature", { status: 401 });
  }
  const interaction = JSON.parse(rawBody);
  if (interaction.type === 1) return Response.json({ type: 1 });
  if (interaction.type !== 2) return new Response("Unhandled interaction type", { status: 400 });
  ctx.waitUntil(logInteraction(env, interaction));
  return handleCommand(interaction, env, ctx);
}

async function handleCommand(interaction, env, ctx) {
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
        interaction_token: interaction.token,
        interaction_expires: new Date(Date.now() + 14 * 6e4).toISOString(),
      }).catch((err) => (console.error("create task failed:", err.message), null));
      const taskId = created?.[0]?.id;
      if (!taskId) return ephemeral("บันทึกงานไม่สำเร็จ (Supabase) ลองใหม่อีกครั้ง");
      // พยายามตอบในรอบเดียวถ้าทัน (งบ 22 วิ) — ถ้าไม่ทัน cron จะเก็บต่อแล้ว edit ข้อความ original
      ctx.waitUntil(processTask(env, taskId, { budgetMs: 22e3 }));
      return Response.json({ type: 5 });
    }
    case "briefing": {
      const rows = await fetchRecentActivity(env, 20);
      const list = rows.length
        ? rows.map((r, i) => `${i + 1}. [${r.role}] ${r.question.slice(0, 80)}`).join("\n")
        : "ยังไม่มีคำถามที่บันทึกไว้ใน 7 วันล่าสุด";
      return visible(`**📋 ORDIVERITH Daily Briefing**\nคำถามล่าสุดที่ทีม C-Suite รับงาน:\n` + list);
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
            `งานค้าง: ${openTasks?.length ?? "?"} · คิวเสี่ยงสูง: ${pending?.length ?? "?"} · ข้อผิดพลาดล่าสุด: ${errors?.length ?? "?"}`
        );
      })());
      return Response.json({ type: 5 });
    case "actions": {
      const cfg = await getConfig(env).catch(() => ({}));
      if (userId !== cfg.owner_id) return ephemeral("เฉพาะ owner เท่านั้น");
      const rows = (await sb(env, "GET", "agent_pending?status=eq.pending&select=id,role,tool,args,execute_after&order=id.asc&limit=15").catch(() => [])) ?? [];
      return visible(
        rows.length
          ? `**⏳ คิวงานเสี่ยงสูง**\n` +
            rows.map((r) => `#${r.id} ${r.role.toUpperCase()} \`${r.tool}\` ${JSON.stringify(r.args).slice(0, 120)} — <t:${Math.floor(new Date(r.execute_after).getTime() / 1e3)}:R>`).join("\n")
          : "ไม่มีรายการในคิว"
      );
    }
    case "veto": {
      const cfg = await getConfig(env).catch(() => ({}));
      if (userId !== cfg.owner_id) return ephemeral("เฉพาะ owner เท่านั้น");
      const updated = await sb(env, "PATCH", `agent_pending?id=eq.${Number(options.id)}&status=eq.pending`, { status: "vetoed", result: "vetoed by owner" }).catch(() => null);
      return visible(updated?.length ? `🛑 ยกเลิกรายการ #${options.id} แล้ว` : `ไม่พบรายการ #${options.id} ที่รอดำเนินการ`);
    }
    default:
      return ephemeral(`ไม่รู้จักคำสั่ง: ${name}`);
  }
}

function visible(content) {
  return Response.json({ type: 4, data: { content, allowed_mentions: { parse: [] } } });
}
function ephemeral(content) {
  return Response.json({ type: 4, data: { content: `⚠️ ${content}`, flags: 64 } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // เส้นทางภายในสำหรับ gateway บน Render — ไม่ต้องผ่าน Discord signature
    if (url.pathname.startsWith("/internal/") || url.pathname === "/gateway.js") {
      return handleInternal(request, env, ctx, url);
    }

    if (request.method !== "POST") return new Response("ORDIVERITH AI C-Suite is running.", { status: 200 });
    const rawBody = await request.text();
    return handleInteraction(request, env, ctx, rawBody);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, event.scheduledTime));
  },
};


