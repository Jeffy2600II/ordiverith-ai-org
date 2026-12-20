// worker/src/index.js — จุดเข้า Worker (v5: ปุ่มอนุมัติ GUI + /approve + /actions อ่านง่าย + Output Gate)
import { verifyDiscordSignature } from "./verify.js";
import { selfTest } from "./models.js";
import { resolveRole } from "./prompts.js";
import { editOriginal } from "./discord.js";
import { sb, getConfig } from "./db.js";
import { processTask } from "./agent.js";
import { tick } from "./autonomy.js";
import { GATEWAY_CODE } from "./gateway_code.js";
import { guardedExec } from "./guard.js";
import { describePendingRow } from "./approval.js";
import { describeAction, safeText } from "./outguard.js";

// ───────── สร้างโซ่บทสนทนาจากข้อความที่ผู้ใช้ reply ถึงข้อความบอท ─────────
async function buildReplyChain(env, rt) {
  const sel = "select=id,goal,result,role,reply_to_task_id&limit=1";
  let row = (await sb(env, "GET", `agent_tasks?bot_message_id=eq.${encodeURIComponent(String(rt.message_id))}&${sel}`))?.[0];
  if (!row) {
    const text = String(rt.content ?? "").trim();
    if (!text) return { msgs: [], role: null, replyTaskId: null };
    return {
      msgs: [{ role: rt.is_bot ? "assistant" : "user", content: (rt.is_bot ? "" : "[ข้อความที่ผู้ใช้กำลังตอบกลับถึง] ") + text.slice(0, 1500) }],
      role: null,
      replyTaskId: null,
    };
  }
  const first = row.id;
  const role = row.role;
  const pairs = [];
  for (let n = 0; row && n < 4; n++) {
    pairs.unshift({ role: "assistant", content: String(row.result ?? "").slice(0, 1500) });
    pairs.unshift({ role: "user", content: String(row.goal ?? "").slice(0, 1000) });
    row = row.reply_to_task_id ? (await sb(env, "GET", `agent_tasks?id=eq.${row.reply_to_task_id}&${sel}`))?.[0] : null;
  }
  return { msgs: pairs, role, replyTaskId: first };
}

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

  if (url.pathname === "/internal/task") {
    const body = await request.json().catch(() => ({}));
    let chain = { msgs: [], role: null, replyTaskId: null };
    if (body.reply_to?.message_id) chain = await buildReplyChain(env, body.reply_to).catch(() => chain);
    const role = resolveRole(body.role ?? chain.role ?? "ceo");
    const cfg = await getConfig(env).catch(() => ({}));
    const isOwner = !!cfg.owner_id && body.user_id === cfg.owner_id;
    const created = await sb(env, "POST", "agent_tasks", {
      role,
      goal: isOwner
        ? String(body.question ?? "").slice(0, 1500)
        : `[สมาชิก <@${body.user_id}>${body.username ? ` (${String(body.username).slice(0, 32)})` : ""} ถาม] ${String(body.question ?? "").slice(0, 1400)}`,
      source: isOwner ? "owner" : "member",
      // ไม่มี interaction token — gateway จะเป็นคนส่งคำตอบกลับช่องที่ถามเอง
    }).catch((err) => (console.error("create task failed:", err.message), null));
    const taskId = created?.[0]?.id;
    if (!taskId) return Response.json({ error: "supabase บันทึกไม่สำเร็จ" }, { status: 502 });
    if (chain.msgs.length) {
      await sb(env, "PATCH", `agent_tasks?id=eq.${taskId}`, { history: [...chain.msgs, { role: "user", content: String(created[0].goal) }], reply_to_task_id: chain.replyTaskId }, "return=minimal").catch(() => {});
    }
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

  // ผูก id ข้อความบอทกับงาน — เพื่อให้ผู้ใช้ reply ข้อความนั้นแล้วคุยต่อได้
  if (url.pathname === "/internal/bind") {
    const b = await request.json().catch(() => ({}));
    if (b.task_id && b.bot_message_id) {
      await sb(env, "PATCH", `agent_tasks?id=eq.${Number(b.task_id)}`, { bot_message_id: String(b.bot_message_id) }, "return=minimal").catch(() => {});
    }
    return Response.json({ ok: true });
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
  if (interaction.type === 3) return handleButton(interaction, env, ctx); // ปุ่มอนุมัติ GUI
  if (interaction.type !== 2) return new Response("Unhandled interaction type", { status: 400 });
  return handleCommand(interaction, env, ctx);
}

// ───────── ปุ่มอนุมัติ (custom_id = "ap:<id>" อนุมัติ | "vt:<id>" ยกเลิก) ─────────
// ระบบใหม่ 21 ธ.ค. 2026: ไม่มีการทำอัตโนมัติ — รอจนกว่า owner จะกดปุ่มเท่านั้น (ปุ่ม dl: เดิมถูกยกเลิก)
async function handleButton(interaction, env, ctx) {
  const [op, idStr] = String(interaction.data?.custom_id ?? "").split(":");
  const id = Number(idStr);
  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  if (!Number.isFinite(id) || !Number(idStr)) {
    return Response.json({ type: 4, data: { content: "⚠️ ปุ่มนี้ไม่ทำงานแล้ว (ดูคิวล่าสุดด้วย /actions)", flags: 64 } });
  }
  if (op === "dl") {
    return Response.json({ type: 4, data: { content: "⚠️ ระบบใหม่ไม่มีการทำอัตโนมัติ — กด **อนุมัติทันที** เพื่อให้ระบบลงมือ หรือ **ยกเลิก** เพื่อยกเลิกคำขอ", flags: 64 } });
  }
  if (![["ap", "vt"]].includes(op)) {
    return Response.json({ type: 4, data: { content: "⚠️ ปุ่มนี้ไม่ทำงานแล้ว (ดูคิวล่าสุดด้วย /actions)", flags: 64 } });
  }
  const cfg = await getConfig(env).catch(() => ({}));
  if (userId !== cfg.owner_id) {
    return Response.json({ type: 4, data: { content: "⚠️ ปุ่มนี้สำหรับ owner เท่านั้น", flags: 64 } });
  }
  const row = (await sb(env, "GET", `agent_pending?id=eq.${id}&select=id,role,tool,args,execute_after,status&limit=1`).catch(() => null))?.[0];
  if (!row || row.status !== "pending") {
    return Response.json({ type: 7, data: { content: `การ์ด #${id} นี้จบสถานะไปแล้ว${row ? ` (${row.status})` : " (ไม่พบ)"} — ดูคิวล่าสุดด้วย /actions`, components: [] } });
  }
  const actionText = describeAction(row.tool, row.args);

  if (op === "vt") {
    const updated = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "vetoed", result: "vetoed by owner (ปุ่ม)" }).catch(() => null);
    return Response.json({ type: 7, data: { content: updated?.length ? `🛑 **ยกเลิกแล้ว** — ${actionText}\nยกเลิกโดย owner ผ่านปุ่ม` : `ไม่พบรายการ #${id} ที่รออนุมัติอยู่`, components: [] } });
  }

  // ap = อนุมัติทันที: ตอบรับก่อน (กัน timeout 3 วินาที) แล้วทำงานเบื้องหลัง แล้วอัปเดตข้อความเดิม
  ctx.waitUntil((async () => {
    const r = await runPendingNow(env, id);
    await editOriginal(env, interaction.token, r.text).catch(() => {});
  })());
  return Response.json({ type: 6 }); // DEFERRED_UPDATE_MESSAGE
}

// อนุมัติและทำทันที (ใช้ร่วมกันทั้งปุ่ม ap: และคำสั่ง /approve) → คืนข้อความผลลัพธ์
async function runPendingNow(env, id) {
  const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${Number(id)}&status=eq.pending`, { status: "running" }).catch(() => null);
  if (!claimed?.length) return { ok: false, text: `ไม่พบรายการ #${id} ที่รออนุมัติอยู่` };
  const item = claimed[0];
  const result = await guardedExec(env, item.role, item.tool, item.args, { trusted: true, fromQueue: true });
  const failed = String(result).startsWith("ผิดพลาด");
  await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: failed ? "failed" : "done", result: String(result).slice(0, 500) }, "return=minimal").catch(() => {});
  return {
    ok: !failed,
    text: `${failed ? "❌" : "✅"} **${failed ? "อนุมัติแล้วแต่ทำไม่สำเร็จ" : "อนุมัติและทำเรียบร้อย"}** — ${describeAction(item.tool, item.args)}\nผลลัพธ์: ${String(result).slice(0, 300)}`,
  };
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
      ctx.waitUntil(processTask(env, taskId, { budgetMs: 22e3 }));
      return Response.json({ type: 5 });
    }
    case "briefing": {
      // ใช้งานจริงล่าสุดแทน ai_logs (ระบบความจำใหม่เก็บใน agent_tasks + agent_memory)
      const rows = (await sb(env, "GET", "agent_tasks?source=in.(owner,member)&status=eq.done&order=id.desc&limit=15").catch(() => [])) ?? [];
      const list = rows.length
        ? rows.map((r, i) => `${i + 1}. [${r.role}] ${String(r.goal).replace(/^\[สมาชิก[^\]]*\]\s*/, "").slice(0, 80)}`).join("\n")
        : "ยังไม่มีบทสนทนาล่าสุดให้สรุป";
      return visible(`**📋 ORDIVERITH Daily Briefing**\nบทสนทนาล่าสุดที่ทีม C-Suite ตอบ:\n` + list);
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
      const rows = (await sb(env, "GET", "agent_pending?status=eq.pending&select=id,role,tool,args,execute_after,created_at&order=id.asc&limit=15").catch(() => [])) ?? [];
      return visible(
        rows.length
          ? `**⏳ รายการรออนุมัติ** — ระบบจะไม่ทำอัตโนมัติ ต้องกดปุ่มในการ์ด หรือ /approve · /veto เท่านั้น\n` + rows.map((r) => describePendingRow(r)).join("\n")
          : "ไม่มีรายการรออนุมัติ"
      );
    }
    case "approve": {
      const cfg = await getConfig(env).catch(() => ({}));
      if (userId !== cfg.owner_id) return ephemeral("เฉพาะ owner เท่านั้น");
      ctx.waitUntil((async () => {
        const r = await runPendingNow(env, Number(options.id));
        await editOriginal(env, interaction.token, r.text).catch(() => {});
      })());
      return Response.json({ type: 5 });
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
