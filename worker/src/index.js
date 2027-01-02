// worker/src/index.js — จุดเข้า Worker (v6, 20 ธ.ค. 2026 เย็น + v7 /initiatives)
// ใหม่ใน v6:
//   · หน้าต่างอินเทอร์แอคทีฟ: ปุ่มถูก "ล็อคทันที" หลังกด (type 7 UPDATE_MESSAGE + disabled)
//     รองรับ 2 เส้นทาง: Discord ยิงตรงมาที่ Worker (Interactions Endpoint URL)
//     หรือ Gateway รับ INTERACTION_CREATE แล้วส่งต่อมาที่ /internal/interaction — ครอบคลุมทุกการตั้งค่า
//   · บริบทบทสนทนา = ข้อความจริงล่าสุดในช่อง Discord (gateway ส่งมา) — เลิกดึงจาก DB
//   · แดชบอร์ดเว็บพื้นฐาน (GET /) — ดูสถานะ AI ทำงานไหม ทำอะไร ตามที่ owner สั่ง
//   · คำสั่ง /meetings — ดูผลที่ประชุมล่าสุด · v7: /initiatives — ดูโครงการบริษัทขับเคลื่อนตัวเอง
import { verifyDiscordSignature } from "./data/signature.ts";
import { selfTest, groqProbe, providersProbe, meshCoolingSnapshot } from "./mesh/mesh.js";
import { resolveRole } from "./conversation/persona.js";
import { editOriginal } from "./platform/cards.js";
import { dc, triggerTyping, postStatus, editStatus } from "./platform/dc.js";
import { sb, getConfig, nudgeScheduler } from "./data/store.ts";
import { processTask } from "./conversation/loop.js";
import { tick } from "./org/autonomy.js";
import { GATEWAY_CODE } from "./platform/gateway.js";
import { guardedExec } from "./safety/gate-action.js";
import { describePendingRow, lockPendingCard } from "./safety/approvals.js";
import { describeAction, safeText } from "./safety/gate-output.js";
import { whoIs, denyMessage } from "./safety/people.js"; // v17 3D: สิทธิ์ทีมมนุษย์ owner/staff/member
import { workingApprovalCard, decidedApprovalCard } from "./platform/ui.js";
import { commitModal, commitMatches, snapshotOf, archiveInstead, IRREVERSIBLE } from "./safety/gate-intent.js";
import { addGrant, addDenial, maybeProposePermissionMeeting, permissionsSummary } from "./org/permissions.js";
import { recentMeetings, describeMeetingRow } from "./org/meetings.js";
import { recentInitiatives, describeInitiativeRow } from "./org/initiatives.js";
import { handleDashboard } from "./ops/panel.js";
import { handleV12Internal, v12Command, maybeV12Tick } from "./ops/lane-api.js";
import { proactiveTick } from "./org/signals.js"; // v14 ระยะ 7: Signal Watcher
import { SchedulerDO } from "./ops/clock.ts";
import { MaintenanceFlow } from "./ops/flows.ts"; // v19: งานหลายขั้น resume ได้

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

  // ระยะ 3 (v11): probe ความสามารถ native tool-calling ของ Workers AI / Gemini ผ่าน binding จริง
  //   ใช้ตัดสินว่าเลื่อน provider ใดขึ้นเป็นชั้นแรกของ toolChat ได้ (ลดพายุ 429 ของ Groq)
  if (url.pathname === "/internal/providers-probe") {
    const out = await providersProbe(env).catch((e) => ({ error: String(e.message).slice(0, 300) }));
    return Response.json(out);
  }


  // ─── v15/v18 Self-Scheduling Core: DO ถาม "ตื่นครั้งถัดไปเมื่อไหร่" ───
  //   v18 (รายงานข้อ 5.2): เลิกจำกัด nextTaskAt ที่ now+60s — เดิมทำให้ DO ตื่นราว 1,440 ครั้ง/วัน
  //   · งานผู้ใช้ที่ถึงเวลา → ปลุกทันที · งานอัตโนมัติ → ห่างกันอย่างน้อย 30 นาที
  //   · งานที่ยังไม่ถึงเวลา → ปลุกเมื่อถึงเวลานั้นจริง ๆ · แผนงาน → ปลุกตาม slot
  if (url.pathname === "/internal/scheduler-peek") {
    try {
      const { computeNextWake } = await import("./ops/wake.ts");
      const { pendingPlans } = await import("./org/planner.js");
      const now = new Date();
      const [tasks, plans] = await Promise.all([
        sb(env, "GET", "agent_tasks?status=eq.open&order=not_before.asc&limit=30&select=not_before,locked_until,source").catch(() => []),
        pendingPlans(env, now).catch(() => []),
      ]);
      const nextTaskAt = computeNextWake({ tasks: tasks ?? [], plans: plans ?? [], nowMs: now.getTime() });
      return Response.json({ nextTaskAt, regularAt: null });
    } catch (e) {
      return Response.json({ nextTaskAt: null, regularAt: null, error: String(e.message).slice(0, 120) });
    }
  }

  // DO alarm ตื่น → สั่งประมวลงาน (เส้นทางเดียวกับ cron เดิม แต่มาจาก DO แทน)
  if (url.pathname === "/internal/tick") {
    ctx.waitUntil(tick(env, Date.now()).catch((e) => console.error("DO tick failed:", e.message)));
    ctx.waitUntil(maybeV12Tick(env, new Date()).catch(() => {}));
    ctx.waitUntil(proactiveTick(env).catch(() => {}));
    return Response.json({ ok: true, from: "scheduler-do" });
  }

  // v20 Phase 0: SLO + สุขภาพข้อมูล (ไม่ต้องมี DDL) — ให้ owner/CI เห็น baseline ได้ทุกเมื่อ
  if (url.pathname === "/internal/slo") {
    try {
      const { computeSlo } = await import("./ops/slo.ts");
      return Response.json(await computeSlo(env, { force: url.searchParams.get("force") === "1" }));
    } catch (e) {
      return Response.json({ error: String(e.message).slice(0, 200) }, { status: 500 });
    }
  }

  // v20.2 Phase 2: ส่งงานเข้า AgentTaskFlow ด้วยมือ (E2E/ops) — เคารพ flag เหมือนเส้นทางจริง
  //   ใช้ตรวจว่า binding ใช้ได้จริง + วัดพฤติกรรม give-up/finalize โดยไม่ต้องรอ slot ของแผน
  if (url.pathname === "/internal/wf-dispatch") {
    const body = await request.json().catch(() => ({}));
    const taskId = Number(body.taskId ?? body.task_id);
    if (!Number.isFinite(taskId) || taskId <= 0) return Response.json({ error: "ต้องใส่ taskId" }, { status: 400 });
    try {
      const { dispatchAgentTask, workflowStats } = await import("./ops/workflow-registry.ts");
      const r = await dispatchAgentTask(env, {
        taskId,
        ...(body.plan?.date && body.plan?.slotTime ? { plan: { date: String(body.plan.date), slotTime: String(body.plan.slotTime) } } : {}),
      });
      return Response.json({ ...r, stats: await workflowStats(env) });
    } catch (e) {
      return Response.json({ error: String(e.message).slice(0, 300) }, { status: 500 });
    }
  }

  if (url.pathname === "/internal/task") {
    const body = await request.json().catch(() => ({}));
    const role = resolveRole(body.role ?? "ceo");
    const cfg = await getConfig(env).catch(() => ({}));
    const isOwner = !!cfg.owner_id && body.user_id === cfg.owner_id;

    // v6: บริบทบทสนทนา = ข้อความจริงล่าสุดในช่อง (gateway ดึงจาก Discord มาให้)
    //   แทนการเก็บ/ดึงประวัติจากฐานข้อมูล — Discord เก็บอยู่แล้ว เราไม่เก็บซ้ำ
    // v19.4 (แก้ "บอทจับข้อความตอบกลับของตัวเอง"): ข้อความสถานะ/แจ้งเตือนของบอทเอง
    //   ("กำลังทำอยู่", "ยังอยู่ในคิว", "ยังไม่สำเร็จภายใน 60 นาที", ไดเจสต์รออนุมัติ/สรุป, /status)
    //   ห้ามเข้าบริบทของงานถัดไป — เคสจริง 30 ธ.ค. งาน #407: โมเดลเห็นข้อความล้มเหลวของตัวเอง
    //   ใน history แล้วตอบซ้ำ/วนไปเรื่องเดิม แทนที่จะทำงานใหม่ที่ผู้ใช้สั่ง
    const { filterChannelContext } = await import("./data/context-filter.ts");
    const ctxMsgs = Array.isArray(body.channel_context)
      ? filterChannelContext(body.channel_context)
          .slice(-10)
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
    // v17 1A Speaker Grounding: งานของ owner ก็มี prefix ระบุผู้ถามเหมือนสมาชิกเสมอ
    //   (เคสจริง #366: owner ถาม "ฉันเป็นใคร" โมเดลไม่มีสัญญาณว่ามีคนอื่นในประโยค → แนะนำตัวเองแทน)
    const goalText = `[${who} ถาม${where}] ${String(body.question ?? "").slice(0, 1400)}`;

    // v20 idempotency: ข้อความ Discord หนึ่งฉบับ = งานเดียว (กัน retry ของ gateway สร้างซ้ำ)
    //   ใช้ reply_message_id เป็น natural key (ไม่ต้องเพิ่มคอลัมน์) — ถ้ามีงานเปิดอยู่แล้วให้งานเดิม
    if (body.message_id) {
      const dupSince = new Date(Date.now() - 10 * 60e3).toISOString();
      const dup = (await sb(env, "GET",
        `agent_tasks?reply_message_id=eq.${encodeURIComponent(String(body.message_id))}&created_at=gte.${encodeURIComponent(dupSince)}&select=id,status&limit=1`
      ).catch(() => null))?.[0];
      if (dup?.id) {
        // v20 idempotency: ข้อความเดียวกันใน 10 นาที = งานเดิม (แม้งานแรกจะจบแล้ว)
        return Response.json({ ok: true, task_id: dup.id, status: dup.status ?? "done", text: null, duplicate: true });
      }
    }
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
    nudgeScheduler(env).catch(() => {}); // v15: งานใหม่จากผู้ใช้ → ปลุก DO ทันที (ไม่รอรอบ cron)

    // v17 2A ความเร็วรับรู้: ผู้ใช้ mention ถามในช่อง = เห็นสัญญาณทันทีว่าทีมกำลังทำ
    //   · typing ยิงเลย (< 1 วิ หลังข้อความถึง) — TTL 10 วิ ดับเอง ไม่มีปัญหาไฟค้าง
    //   · งานยังไม่จบใน 3 วิแรก → ข้อความสถานะสั้น (แล้ว gateway จะ edit เป็นคำตอบจริงผ่าน /internal/edit-status)
    //   เฉพาะเส้นทางช่อง (มี reply_message_id = ผู้ใช้รออยู่ที่ข้อความนั้น) ไม่แตะ interaction (มี defer ทางการแล้ว)
    const statusCh = body.channel_id ? String(body.channel_id) : null;
    const isUserChat = body.source_type !== "background"; // gateway ส่งมาเอง = ผู้ใช้คุยจริง
    if (statusCh && isUserChat) {
      triggerTyping(env, statusCh).catch(() => {});
    }
    let statusMsgId = null; // v17 2A: id ข้อความสถานะ — คืนให้ gateway เพื่อ edit เป็นคำตอบ
    const statusTimer = setTimeout(() => {
      if (statusCh && isUserChat) {
        postStatus(env, statusCh, "🔎 กำลังตรวจข้อมูลจริงก่อนตอบ — เดี๋ยวอัปเดตข้อความนี้เป็นคำตอบครับ")
          .then((id) => { statusMsgId = id; })
          .catch(() => {});
      }
    }, 3000);

    let result;
    try {
      // v7.2: suppressChannelReply — เสร็จแบบ synchronous แล้ว gateway เป็นคนส่งคำตอบเอง
      //   (กันส่งซ้ำสองรอบ) ส่วนงานที่พักไว้รอคำตอบเพื่อนร่วมทีม รอบถัดไป cron จะส่งเองปกติ
      // v8.1: งบ 25s → 45s ตามดีไซน์ v8 (gateway รอ 90s) — รองรับ delegate inline (ลูก 12s) + สรุปในรอบเดียว
      result = (await processTask(env, taskId, { budgetMs: 45e3, suppressChannelReply: true })) ?? { done: false };
    } finally {
      clearTimeout(statusTimer); // เสร็จก่อน 3 วิ → ไม่โพสต์สถานะเลย (คำตอบมาเองเร็วอยู่แล้ว)
    }
    if (statusTimer && statusMsgId) { /* สถานะโพสต์ไปแล้ว — คืน id ให้ gateway edit */ }
    // v17 2A: งานยังไม่จบ (pending) + สถานะโพสต์ไปแล้ว → จด id ไว้ในงาน รอบ cron ที่มาเก็บงานต่อ
    //   จะ edit ข้อความสถานะเป็นคำตอบแทนการโพสต์ซ้อน (อ่านค่าผ่าน history[0] — ไม่ต้องเพิ่มคอลัมน์)
    if (!result.done && statusMsgId) {
      // v19.4 แก้บั๊กทับ history: เดิม PATCH history = [system marker] ก้อนเดียว ทำให้บทสนทนาเดิมหายทั้งก้อน
      //   (โมเดลรอบถัดไปเห็นแค่ "status_message_id=..." ไม่เห็นคำถาม/บริบท) — ต้องเติมหน้า history เดิม
      const prevHist = Array.isArray(created?.[0]?.history) ? created[0].history : [];
      await sb(env, "PATCH", `agent_tasks?id=eq.${taskId}`, { history: [{ role: "system", content: `status_message_id=${statusMsgId}` }, ...prevHist] }, "return=minimal").catch(() => {});
    }
    // v16 (P0-1): ปิดช่องโหว่เส้นทางข้อมูล — เคสจริง 27 ธ.ค. 07:46 งาน #359 JSON หลุดถึงผู้ใช้
    //   เพราะเส้นทางนี้ตอบ gateway ด้วย text ดิบ ไม่ผ่านด่านตรวจขาออก แล้ว gateway โพสต์ลง Discord ตรง ๆ
    //   ทุกเส้นทางที่ข้อความถึงผู้ใช้ต้องผ่าน safeText เสมอ (sendReply/postStaff ทำแล้ว เหลือจุดนี้จุดเดียว)
    const replyText = result.done ? await safeText(env, String(result.text ?? ""), { where: `internal#task${taskId}` }) : null;
    // v17 hotfix: งานถูกจัดคิวรอโควตารีเซ็ต → ส่งข้อความบอกเวลาจริงกลับให้ gateway แสดงทันที
    //   (เดิม status=pending เงียบ ๆ → gateway โพสต์ "รอ 1-2 นาที" ที่ไม่ตรงความจริงเลย)
    const queueText = result.queued_for_reset ? await safeText(env, String(result.queue_text ?? ""), { where: `internal#queue${taskId}` }) : null;
    return Response.json({
      ok: true,
      task_id: taskId,
      status: result.done ? "done" : result.queued_for_reset ? "queued" : "pending",
      text: replyText ? replyText.slice(0, 1800) : null,
      queue_text: queueText ? queueText.slice(0, 1800) : null, // gateway แสดงข้อความนี้เมื่อโควตาหมด (บอกเวลารีเซ็ตจริง)
      retry_in_ms: result.retry_in_ms ?? null,
      status_message_id: statusMsgId, // v17 2A: มีค่าเมื่อโพสต์ข้อความสถานะไปแล้ว — gateway edit ข้อความนี้เป็นคำตอบ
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

  // v17 2A: gateway ขอ edit ข้อความสถานะ ("🔎 กำลังตรวจ...") เป็นคำตอบจริง
  //   ผ่านด่าน safeText เสมอ (ทุกเส้นทางที่ข้อความถึงผู้ใช้ต้องผ่านด่าน — กติกา v16 P0-1)
  //   แก้ไม่ได้ (ข้อความหาย) → ok=false ให้ gateway โพสต์คำตอบใหม่แทน คำตอบไม่หาย
  if (url.pathname === "/internal/edit-status") {
    const b = await request.json().catch(() => ({}));
    if (!b.channel_id || !b.message_id || !b.text) return Response.json({ ok: false, error: "missing fields" }, { status: 400 });
    const safe = await safeText(env, String(b.text), { where: `edit-status#${b.message_id}` });
    const edited = await editStatus(env, String(b.channel_id), String(b.message_id), safe.slice(0, 1900));
    return Response.json({ ok: edited });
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
  if (interaction.type === 5) return handleModalCore(interaction, env, ctx); // v10.1: โมดัลแก้คำขอ/ปฏิเสธพร้อมเหตุผล
  if (interaction.type === 2) return handleCommandCore(interaction, env, ctx); // slash command
  return { type: 4, data: { content: "ยังไม่รองรับการใช้งานแบบนี้", flags: 64 } };
}

// ───────── ปุ่มอนุมัติ (v10.1 ระยะ 1: ap อนุมัติ | vt ยกเลิก | g24 อนุญาต 24 ชม. | ed แก้คำขอ | dn ปฏิเสธพร้อมเหตุผล) ─────────
// หลัก v6: กดปุ่มปั๊บ → "ล็อคปุ่มทันที" (disabled ทุกปุ่ม + สถานะเปลี่ยน) กันกดซ้ำ/กดแข่งกัน
// ไม่มีการทำอัตโนมัติ — รอจนกว่า owner จะกดปุ่มเท่านั้น
// v10.1: ด่านสิทธิ์ไม่ใช่ด่านตาย — owner ตอบกลับได้ 4 วิธีไม่ใช่แค่ ✅/🛑 (งานวิจัย v10 บท 5)
async function handleButtonCore(interaction, env, ctx) {
  const [op, idStr] = String(interaction.data?.custom_id ?? "").split(":");
  const id = Number(idStr);
  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  const userName = interaction.member?.user?.global_name ?? interaction.member?.user?.username ?? interaction.user?.global_name ?? interaction.user?.username ?? "เจ้าของเซิร์ฟเวอร์";
  if (!Number.isFinite(id) || !Number(idStr)) {
    return { type: 7, data: { content: "⚠️ ปุ่มนี้ไม่ทำงานแล้ว (ดูคิวล่าสุดด้วย /actions)", components: [] } };
  }
  const cfg = await getConfig(env).catch(() => ({}));
  const who = await whoIs(env, userId, cfg); // v17 3D: ปุ่มอนุมัติ — staff กดได้เช่นกัน
  if (!who.canApprove) {
    return { type: 4, data: { content: denyMessage(who, "approve"), flags: 64 } };
  }
  const row = (await sb(env, "GET", `agent_pending?id=eq.${id}&select=id,role,tool,args,execute_after,status,requester_name,created_at&limit=1`).catch(() => null))?.[0];
  if (!row || row.status !== "pending") {
    return { type: 7, data: { content: `การ์ด #${id} นี้จบสถานะไปแล้ว${row ? ` (${row.status})` : " (ไม่พบ)"} — ดูคิวล่าสุดด้วย /actions`, components: [] } };
  }
  const actionText = describeAction(row.tool, row.args);

  // ✏️ แก้คำขอ: เปิดโมดัลให้ owner แก้ args (JSON) ตรงจากการ์ด — ชั้น 2 ของระบบสิทธิ์
  //   โมดัลรับข้อความเดียว = args ใหม่ในรูป JSON (owner เห็น args เดิมอยู่ในช่องกรอกแล้ว)
  if (op === "ed") {
    return {
      type: 9, // MODAL
      data: {
        custom_id: `edm:${id}`,
        title: `แก้คำขอ #${id}`.slice(0, 45),
        components: [{
          type: 1,
          components: [{
            type: 4, // TEXT_INPUT
            custom_id: "args_json",
            label: `args ใหม่ของ ${row.tool} (รูปแบบ JSON)`,
            style: 2, // paragraph
            value: JSON.stringify(row.args ?? {}, null, 0).slice(0, 4000),
            required: true,
          }],
        }],
      },
    };
  }

  // 💬 ปฏิเสธพร้อมเหตุผล: เปิดโมดัลให้ owner พิมพ์เหตุผล — เหตุผลวิ่งกลับไปให้ AI คิดใหม่
  if (op === "dn") {
    return {
      type: 9, // MODAL
      data: {
        custom_id: `dnm:${id}`,
        title: `ปฏิเสธคำขอ #${id} พร้อมเหตุผล`.slice(0, 45),
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: "reason",
            label: "เหตุผลที่ AI จะได้รับกลับไป (สำคัญ — ใช้เขียนแนวทางใหม่)",
            style: 2,
            placeholder: "เช่น: ช่องนี้ไม่เหมาะกับเกม เอาไปทำห้องรายงานสรุปแทน แล้วปรับชื่อให้ชัดเจนกว่านี้",
            required: true,
            max_length: 800,
          }],
        }],
      },
    };
  }

  // ⏱️ อนุญาต 24 ชม.: ทำงานนี้ทันที + จำสิทธิ์ไว้ 24 ชม. (งานรูปเดียวกันไม่ต้องขออีก) — ชั้น 1
  if (op === "g24") {
    const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "running" }, "return=representation").catch(() => null);
    if (!claimed?.length) return { type: 7, data: { content: `ไม่พบรายการ #${id} ที่รออนุมัติอยู่`, components: [] } };
    const { expires_at } = await addGrant(env, { role: row.role, tool: row.tool, args: row.args, duration: "24h", scope: "args", note: `จากการ์ด #${id}` });
    const working = workingApprovalCard({ id, role: row.role, actionText });
    // v10.3: ห่อด้วย try/catch — กันการ์ดค้าง "กำลังลงมือ..." เมื่อ runPendingNow พังกลางทาง
    ctx.waitUntil((async () => {
      try {
        const r = await runPendingNow(env, id);
        const card = decidedApprovalCard({
          id, role: row.role, actionText,
          decision: r.ok ? "granted" : "failed", byName: userName,
          detail: `${r.detail}\n\n⏱️ อนุญาตแบบเดิมไว้ถึง <t:${Math.floor(Date.parse(expires_at) / 1e3)}:f> — งานรูปนี้ไม่ต้องขอใหม่`,
        });
        await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
      } catch (e) {
        console.error("g24: followup failed:", e.message);
        const card = decidedApprovalCard({ id, role: row.role, actionText, decision: "failed", byName: userName, detail: `พังกลางทาง: ${String(e.message ?? e).slice(0, 300)}` });
        await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
      }
    })());
    return { type: 7, data: { content: "", embeds: working.embeds, components: working.components } };
  }

  // ───────── v13 Safety Layer: ปุ่มของการ์ด preview ─────────
  // alt: = ซ่อน/ปิดช่องแทนการลบ (ทางเลือกอ่อนโยน ย้อนได้)
  if (op === "alt") {
    const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "running" }, "return=representation").catch(() => null);
    if (!claimed?.length) return { type: 7, data: { content: `ไม่พบรายการ #${id} ที่รออนุมัติอยู่`, components: [] } };
    ctx.waitUntil((async () => {
      let detail;
      try {
        const out = await archiveInstead(env, claimed[0]);
        await sb(env, "PATCH", `agent_pending?id=eq.${id}`, { status: "done", result: out.slice(0, 500) }, "return=minimal").catch(() => {});
        detail = `✅ ${out}`;
      } catch (e) {
        await sb(env, "PATCH", `agent_pending?id=eq.${id}`, { status: "failed", result: String(e.message).slice(0, 400) }, "return=minimal").catch(() => {});
        detail = `❌ ซ่อนช่องไม่สำเร็จ: ${String(e.message ?? e).slice(0, 300)}`;
      }
      const card = decidedApprovalCard({ id, role: row.role, actionText, decision: "done", byName: userName, detail });
      await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
    })());
    return { type: 7, data: { content: "", embeds: workingApprovalCard({ id, role: row.role, actionText }).embeds, components: workingApprovalCard({ id, role: row.role, actionText }).components } };
  }

  // cm: = ถัดไป: เปิดโมดัลพิมพ์ชื่อเป้าหมายยืนยัน (ชั้นที่ 3 — commit gate)
  if (op === "cm") {
    const snap = snapshotOf(row);
    if (!snap) return { type: 4, data: { content: "⚠️ การ์ดนี้ไม่มีข้อมูลเป้าหมาย (snapshot) — ไม่สามารถยืนยันได้ กรุณาสั่งใหม่", flags: 64 } };
    return commitModal(id, snap);
  }

  // 🛑 ยกเลิก: ล็อคปุ่ม + การ์ดแดง ทันที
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
  // v10.3: ห่อด้วย try/catch — เดิมพังกลางทาง = การ์ดค้าง "กำลังลงมือ..." ตลอดไป
  const working = workingApprovalCard({ id, role: row.role, actionText });
  ctx.waitUntil((async () => {
    try {
      const r = await runPendingNow(env, id);
      const card = decidedApprovalCard({ id, role: row.role, actionText, decision: r.ok ? "approved" : "failed", byName: userName, detail: r.detail });
      await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
    } catch (e) {
      console.error("ap: followup failed:", e.message);
      const card = decidedApprovalCard({ id, role: row.role, actionText, decision: "failed", byName: userName, detail: `พังกลางทาง: ${String(e.message ?? e).slice(0, 300)}` });
      await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
    }
  })());
  return { type: 7, data: { content: "", embeds: working.embeds, components: working.components } };
}

// ───────── โมดัล (v10.1 ระยะ 1): ผลจาก ed:/dn: — type 5 = MODAL_SUBMIT ─────────
//   edm:<id> = แก้ args แล้วทำตามที่แก้ · dnm:<id> = ปฏิเสธพร้อมเหตุผล ส่งเหตุผลกลับให้ AI
async function handleModalCore(interaction, env, ctx) {
  const [op, idStr] = String(interaction.data?.custom_id ?? "").split(":");
  const id = Number(idStr);
  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  const userName = interaction.member?.user?.global_name ?? interaction.member?.user?.username ?? interaction.user?.global_name ?? interaction.user?.username ?? "เจ้าของเซิร์ฟเวอร์";
  const field = (cid) => String(interaction.data?.components?.[0]?.components?.find?.((c) => c.custom_id === cid)?.value ?? "");
  if (!Number.isFinite(id)) return { type: 4, data: { content: "⚠️ โมดัลนี้ไม่ทำงานแล้ว", flags: 64 } };
  const cfg = await getConfig(env).catch(() => ({}));
  const who = await whoIs(env, userId, cfg); // v17 3D: โมดัลยืนยัน — staff ได้เช่นกัน
  if (!who.canApprove) return { type: 4, data: { content: denyMessage(who, "approve"), flags: 64 } };
  const row = (await sb(env, "GET", `agent_pending?id=eq.${id}&select=id,role,tool,args,status,requester_name&limit=1`).catch(() => null))?.[0];
  if (!row || row.status !== "pending") {
    return { type: 4, data: { content: `การ์ด #${id} นี้จบสถานะไปแล้ว${row ? ` (${row.status})` : " (ไม่พบ)"} — ดูคิวล่าสุดด้วย /actions`, flags: 64 } };
  }

  // ───────── v13: โมดัลพิมพ์ชื่อยืนยันการลบถาวร (commit gate ชั้นที่ 3) ─────────
  //   ต้องพิมพ์ชื่อเป้าหมายตรงกับที่แสดงในการ์ด — ผิด = ไม่ลบ บอกชื่อที่คาดหวัง
  if (op === "cfm") {
    const typed = field("confirm_name").trim();
    const snap = snapshotOf(row);
    if (!snap) return { type: 4, data: { content: "⚠️ การ์ดนี้ไม่มีข้อมูลเป้าหมาย (snapshot หาย) — ยกเลิกแล้ว กรุณาสั่งใหม่", flags: 64 } };
    if (!commitMatches(typed, snap)) {
      const target = snap.channel?.name ?? snap.role?.name ?? snap.member?.name ?? "?";
      await audit(env, "system", "safety_commit_mismatch", { typed: typed.slice(0, 60), target }, false, "พิมพ์ยืนยันไม่ตรง — ไม่ลงมือ").catch(() => {});
      return {
        type: 4,
        data: { content: `⚠️ ชื่อที่พิมพ์ไม่ตรงกับเป้าหมาย — ระบบยังไม่ลบอะไร\nต้องพิมพ์: **${target}**\nกดปุ่ม "ถัดไป: ยืนยันการลบ" อีกครั้งเพื่อลองใหม่`, flags: 64 },
      };
    }
    // พิมพ์ตรง → ประทับตรา _committed แล้วลงมือจริง (runPendingNow เห็น flag จึงยอมลบ)
    const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "running", args: { ...(row.args ?? {}), _committed: true } }, "return=representation").catch(() => null);
    if (!claimed?.length) return { type: 7, data: { content: `ไม่พบรายการ #${id} ที่รออยู่`, components: [] } };
    const working = workingApprovalCard({ id, role: row.role, actionText });
    ctx.waitUntil((async () => {
      try {
        const r = await runPendingNow(env, id);
        const card = decidedApprovalCard({ id, role: row.role, actionText, decision: r.ok ? "approved" : "failed", byName: `${userName} (พิมพ์ยืนยัน "${typed.slice(0, 40)}")`, detail: r.detail });
        await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
      } catch (e) {
        console.error("cfm: followup failed:", e.message);
        const card = decidedApprovalCard({ id, role: row.role, actionText, decision: "failed", byName: userName, detail: `พังกลางทาง: ${String(e.message ?? e).slice(0, 300)}` });
        await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
      }
    })());
    return { type: 7, data: { content: "", embeds: working.embeds, components: working.components } };
  }

  // ✏️ แก้คำขอ: อ่าน JSON ใหม่ → เขียนทับ args ในคิว → ลงมือทันทีตามที่ owner แก้
  if (op === "edm") {
    let newArgs;
    try {
      newArgs = JSON.parse(field("args_json"));
      if (!newArgs || typeof newArgs !== "object" || Array.isArray(newArgs)) throw new Error("ต้องเป็น JSON object");
    } catch (e) {
      return { type: 4, data: { content: `⚠️ JSON ไม่ถูกต้อง: ${e.message} — กดปุ่ม "แก้คำขอ" อีกครั้งเพื่อแก้ไหม่`, flags: 64 } };
    }
    const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "running", args: newArgs, result: `owner แก้คำขอก่อนอนุมัติ (แก้จาก ${JSON.stringify(row.args ?? {}).slice(0, 100)})` }, "return=representation").catch(() => null);
    if (!claimed?.length) return { type: 4, data: { content: `ไม่พบรายการ #${id} ที่รออยู่`, flags: 64 } };
    const newActionText = describeAction(row.tool, newArgs);
    const working = workingApprovalCard({ id, role: row.role, actionText: newActionText });
    // v10.3: ห่อด้วย try/catch — กันการ์ดค้าง "กำลังลงมือ..." เมื่อพังกลางทาง
    ctx.waitUntil((async () => {
      try {
        const r = await runPendingNow(env, id);
        const card = decidedApprovalCard({
          id, role: row.role, actionText: newActionText,
          decision: r.ok ? "approved" : "failed", byName: `${userName} (แก้คำขอก่อน)`,
          detail: r.detail,
        });
        await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
      } catch (e) {
        console.error("edm: followup failed:", e.message);
        const card = decidedApprovalCard({ id, role: row.role, actionText: newActionText, decision: "failed", byName: `${userName} (แก้คำขอก่อน)`, detail: `พังกลางทาง: ${String(e.message ?? e).slice(0, 300)}` });
        await editOriginal(env, interaction.token, "", { embeds: card.embeds, components: card.components }).catch(() => {});
      }
    })());
    return { type: 7, data: { content: "", embeds: working.embeds, components: working.components } };
  }

  // 💬 ปฏิเสธพร้อมเหตุผล: จำเหตุผล + ปิดคำขอ + ส่งเหตุผลกลับให้ AI ที่รออยู่ (task ค้างรอผล)
  if (op === "dnm") {
    const reason = field("reason").trim();
    if (!reason) return { type: 4, data: { content: "⚠️ ต้องใส่เหตุผล — กดปุ่มปฏิเสธอีกครั้งเพื่อพิมพ์ใหม่", flags: 64 } };
    const updated = await sb(env, "PATCH", `agent_pending?id=eq.${id}&status=eq.pending`, { status: "denied", result: `ปฏิเสธโดย owner: ${reason.slice(0, 400)}` }, "return=representation").catch(() => null);
    if (!updated?.length) return { type: 4, data: { content: `ไม่พบรายการ #${id} ที่รออยู่`, flags: 64 } };
    // จำเหตุผลเข้าระบบสิทธิ์ (ชั้น 2) — คำขอรูปเดิมครั้งถัดไป AI จะเห็นเหตุผลนี้ทันที
    await addDenial(env, { role: row.role, tool: row.tool, args: row.args, reason });
    // ถ้ามีงาน AI ที่กำลังรอผลคำขอนี้อยู่ → อัปเดตคำตอบเป็นเหตุผล ให้ AI กลับไปคิดแนวใหม่
    //   จับคู่: งานเปิดของตำแหน่งเดียวกัน + goal มีค่าหลักจาก args (เช่น ชื่อช่อง) หรือชื่อเครื่องมือ
    //   (v10.1: เดิมใช้ describeAction ตัด 20 ตัว — เปราะเกินไป คำขอจริงมักพิมพ์ต่างจาก template)
    const argValues = Object.entries(row.args ?? {}).filter(([k]) => k !== "reason").map(([, v]) => String(v)).filter((v) => v.length >= 3);
    const waiting = (await sb(env, "GET", `agent_tasks?status=eq.open&source=in.(owner,member,delegate,colleague)&order=id.desc&limit=5&select=id,role,goal,history,reply_channel_id`).catch(() => [])) ?? [];
    const related = waiting.find(
      (t) => t.role === row.role && (argValues.some((v) => String(t.goal ?? "").includes(v)) || String(t.goal ?? "").includes(row.tool))
    );
    if (related) {
      const hist = Array.isArray(related.history) ? related.history : [];
      hist.push({ role: "user", content: `(ผลจาก owner เรื่องที่คุณขออนุมัติ #${id} — ${describeAction(row.tool, row.args)})\n**ถูกปฏิเสธพร้อมเหตุผล:** ${reason.slice(0, 600)}\nคำขอนี้ถูกปฏิเสธแล้ว ห้ามทำซ้ำแนวเดิม — นำเหตุผลของ owner ไปคิดแนวทางใหม่แล้วตอบผู้ใช้ตามจริง (บอกว่าถูกปฏิเสธเพราะอะไร และเสนอทางเลือกถ้ามี)` });
      await sb(env, "PATCH", `agent_tasks?id=eq.${related.id}`, { history: hist.slice(-24), not_before: new Date(Date.now() + 30e3).toISOString(), locked_until: null }, "return=minimal").catch(() => {});
    }
    // ชั้น 3: ถ้าคำขอรูปนี้ถูกปฏิเสธพร้อมเหตุผลครบ 2 ครั้งแล้ว → เสนอเข้าที่ประชุมเอง
    await maybeProposePermissionMeeting(env, { role: row.role, tool: row.tool, args: row.args, goal: related?.goal ?? describeAction(row.tool, row.args) }).catch(() => {});
    const card = decidedApprovalCard({
      id, role: row.role, actionText: describeAction(row.tool, row.args),
      decision: "denied", byName: userName,
      detail: `เหตุผล: ${reason.slice(0, 500)}${related ? `\n\n→ ส่งเหตุผลกลับให้ ${String(row.role).toUpperCase()} ที่งาน #${related.id} เพื่อคิดแนวใหม่แล้ว` : ""}`,
    });
    return { type: 7, data: { content: "", embeds: card.embeds, components: card.components } };
  }

  return { type: 4, data: { content: "⚠️ โมดัลนี้ไม่ทำงานแล้ว", flags: 64 } };
}

// อนุมัติและทำทันที (ใช้ร่วมกันทั้งปุ่ม ap: /approve/โมดัล cfm:) → คืนข้อความผลลัพธ์
// v13: การกระทำถาวร (IRREVERSIBLE) ต้องมี _committed=true ใน args (ตั้งตอนผ่าน commit gate
//   พิมพ์ชื่อยืนยันแล้วเท่านั้น) — ปุ่ม ap: ปกติกับการ์ด IRREVERSIBLE ไม่ควรมีอยู่ แต่กันไว้:
//   ถ้ามาโดยไม่มี flag = ปฏิเสธและบอกให้ไปกด "ถัดไป: ยืนยันการลบ" ผ่านการ์ด preview
async function runPendingNow(env, id) {
  const claimed = await sb(env, "PATCH", `agent_pending?id=eq.${Number(id)}&status=eq.pending`, { status: "running" }, "return=representation").catch(() => null);
  if (!claimed?.length) return { ok: false, detail: `ไม่พบรายการ #${id} ที่รออนุมัติอยู่ (อาจถูกอนุมัติไปแล้ว)` };
  const item = claimed[0];
  // v13: ด่านตรวจก่อนลงมือถาวร — ต้องผ่านการพิมพ์ยืนยันมาก่อน
  if (IRREVERSIBLE.has(item.tool) && !item.args?._committed) {
    await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: "pending", result: null }, "return=minimal").catch(() => {});
    return {
      ok: false,
      detail: `🛡️ การกระทำถาวรต้องยืนยันด้วยการพิมพ์ชื่อเป้าหมาย — กดปุ่ม "ถัดไป: ยืนยันการลบ" บนการ์ด #${item.id} แล้วพิมพ์ชื่อให้ตรง ระบบจึงจะลงมือ (ไม่มีทางลบผ่านปุ่มเดียว)`,
    };
  }
  // v13: snapshot สุดท้ายก่อนลบจริง — ถ้าเป้าหมายเปลี่ยนไปจากตอนสร้างการ์ด (ชื่อ/หมวดถูกแก้)
  //   ให้ยกเลิกและแจ้ง owner กลับไปดูการ์ดใหม่ (กันอนุมัติของเก่าแต่โลกเปลี่ยนแล้ว)
  if (IRREVERSIBLE.has(item.tool) && item.tool === "discord_delete_channel") {
    const snap = item.args?._snapshot;
    const snapId = String(item.args?.channel ?? "").replace(/[<#>]/g, "");
    try {
      const fresh = await dc(env, "GET", `/channels/${snapId}`);
      if (snap?.channel && (String(fresh?.name) !== String(snap.channel.name))) {
        await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: "pending", result: `เป้าหมายเปลี่ยน: การ์ดสร้างตอนชื่อ "${snap.channel.name}" ตอนนี้ชื่อ "${fresh.name}" — ให้ owner ดูการ์ดใหม่` }, "return=minimal").catch(() => {});
        return { ok: false, detail: `⚠️ ชื่อช่องเปลี่ยนไปจากตอนสร้างการ์ด ("${snap.channel.name}" → "${fresh.name}") — ยังไม่ลบ โปรดตรวจสอบการ์ดแล้วยืนยันใหม่` };
      }
    } catch (e) {
      // ช่องหายไปแล้ว (ถูกลบจริง) — ไม่ต้องลบซ้ำ
      await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: "failed", result: `ช่อง id ${snapId} ไม่มีอยู่แล้วตอนตรวจสุดท้าย (${String(e.message ?? "").slice(0, 150)})` }, "return=minimal").catch(() => {});
      return { ok: false, detail: `❌ ช่อง id ${snapId} ไม่มีอยู่แล้วตอนตรวจสุดท้าย — ไม่ได้ลบซ้ำ` };
    }
  }
  // ตัด _snapshot/_committed ออกก่อนส่งให้เครื่องมือจริง (เป็น metadata ของ safety ไม่ใช่ args)
  const cleanArgs = { ...(item.args ?? {}) };
  delete cleanArgs._snapshot;
  delete cleanArgs._committed;
  const result = await guardedExec(env, item.role, item.tool, cleanArgs, { trusted: true, fromQueue: true });
  const failed = String(result).startsWith("ผิดพลาด");
  await sb(env, "PATCH", `agent_pending?id=eq.${item.id}`, { status: failed ? "failed" : "done", result: String(result).slice(0, 500) }, "return=minimal").catch(() => {});
  return {
    ok: !failed,
    detail: `${failed ? "❌ อนุมัติแล้วแต่ทำไม่สำเร็จ" : "✅ อนุมัติและทำเรียบร้อย"} — ${describeAction(item.tool, cleanArgs)}\nผลลัพธ์: ${String(result).slice(0, 300)}`,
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
      // v17 1A Speaker Grounding: prefix ระบุผู้ถามทุกงาน — owner ด้วย (ไม่ใช่แค่สมาชิก)
      const askerTag = isOwner ? "เจ้าของเซิร์ฟเวอร์" : `สมาชิก <@${userId}>`;
      const created = await sb(env, "POST", "agent_tasks", {
        role,
        goal: `[${askerTag} ถาม] ${options.question}`,
        source: isOwner ? "owner" : "member",
        user_id: String(userId),
        interaction_token: interaction.token,
        interaction_expires: new Date(Date.now() + 14 * 6e4).toISOString(),
        // v7.2: แนบช่องที่ใช้คำสั่ง — ให้งานที่ถูกมอบต่อส่งผลมาช่องเดิมได้
        reply_channel_id: interaction.channel_id ? String(interaction.channel_id) : null,
        // v8: user_id ของผู้ถามถูกแนบไว้แล้วด้านบน (interaction_token/expires อยู่บรรทัดก่อน)
      }).catch((err) => (console.error("create task failed:", err.message), null));
      const taskId = created?.[0]?.id;
      if (!taskId) return ephemeral("บันทึกงานไม่สำเร็จ (Supabase) ลองใหม่อีกครั้ง");
      nudgeScheduler(env).catch(() => {}); // v15: ปลุก DO (เผื่อ processTask ตกคิวรอ)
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
      // v10.3: ห่อด้วย try/catch — เดิม selfTest พัง = editOriginal ไม่ถูกเรียก การ์ดค้าง "กำลังคิด..." ตลอดไป
      ctx.waitUntil((async () => {
        try {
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
        // v14 ระยะ 1 (Latency Tracer): p50/p95 จาก ms= จริงใน audit ย้อนหลัง 24 ชม.
        //   แยก 2 มิติ: ต่อ model call (model:*) และต่องาน (trace:v14:task)
        let latencyLine = "⏱️ เวลาตอบ: ยังไม่มีข้อมูล (ระบบเพิ่งเริ่มเก็บ)";
        try {
          const since = new Date(Date.now() - 24 * 3600e3).toISOString();
          const [modelRows, taskRows] = await Promise.all([
            sb(env, "GET", `agent_audit?tool=like.model:*&ok=eq.true&created_at=gte.${since}&select=result&limit=500`).catch(() => []),
            sb(env, "GET", `agent_audit?tool=eq.trace:v14:task&created_at=gte.${since}&select=result&limit=300`).catch(() => []),
          ]);
          const msOf = (rows) => rows.map((r) => Number((String(r.result ?? "").match(/ms=(\d+)/) || [])[1])).filter((n) => n > 0);
          const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
          const fmt = (v) => (v == null ? "?" : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v}ms`);
          const mMs = msOf(modelRows), tMs = msOf(taskRows);
          if (mMs.length || tMs.length) {
            latencyLine = `⏱️ เวลาตอบ (24 ชม. ล่าสุด): โมเดล/คอลล์ p50 ${fmt(pct(mMs, 0.5))} · p95 ${fmt(pct(mMs, 0.95))} (${mMs.length} call)` +
              (tMs.length ? `\n📋 ต่องาน p50 ${fmt(pct(tMs, 0.5))} · p95 ${fmt(pct(tMs, 0.95))} (${tMs.length} งาน)` : "");
          }
        } catch { /* p50/p95 พังไม่กระทบส่วนอื่น */ }
        const setup = cfg.setup_done
          ? `✅ ผูกเซิร์ฟเวอร์แล้ว (staff channel <#${cfg.staff_channel_id}>)`
          : `⚠️ ยังไม่พร้อม: ${cfg.setup_error ?? (env.DISCORD_BOT_TOKEN ? "กำลัง setup" : "ยังไม่ได้ตั้ง DISCORD_BOT_TOKEN")}`;
        // v17 2D: สถานะชั้นสำรอง T5/T6 — owner เห็นว่าต้องใส่ key ตรงไหน (ไม่มี key = ผ่านเงียบ)
        const zaiKey = env.ZAI_API_KEY || cfg.zai_api_key;
        const orKey = env.OPENROUTER_API_KEY || cfg.openrouter_api_key;
        const backupLine = `🛡️ ชั้นสำรอง: ${zaiKey ? "✅ Z.ai GLM Flash พร้อม (ชั้นหลัก v18)" : "⬜ Z.ai (ใส่ key: /setconfig zai_api_key <key> หรือ secret ZAI_API_KEY)"} · ${orKey ? "✅ OpenRouter :free พร้อม" : "⬜ OpenRouter (:free — /setconfig openrouter_api_key <key>)"}`;
        // v18: สรุปงบโควตาวันนี้ (บัญชีจาก quota ledger / config fallback)
        let quotaLine = "📊 งบโควตาวันนี้: ยังไม่มีข้อมูล";
        try {
          const { quotaSummary } = await import("./ops/quota.ts");
          const q = await quotaSummary(env);
          const parts = Object.entries(q.byProvider).map(([p, s]) => `${p} ${s.requests}/${q.budgets[p] ?? "?"}`);
          quotaLine = `📊 งบโควตาวันนี้: ${parts.length ? parts.join(" · ") : "ยังไม่มีการเรียก"} · งานอัตโนมัติ ${q.totalRequests}/${q.autoBudget}`;
        } catch { /* ไม่แสดงก็ไม่กระทบ /status */ }
        // v19: แสดงเส้นทาง Model Router ตามนโยบายจริง (ผู้ใช้/อัตโนมัติ + ความเป็นส่วนตัว)
        let routerLine = "🧭 Model Router: ยังไม่ทราบเส้นทาง";
        try {
          const { providerChain } = await import("./ops/router.ts");
          const u = providerChain(env, cfg, { kind: "user" });
          const a = providerChain(env, cfg, { kind: "auto" });
          routerLine = `🧭 Model Router — ผู้ใช้: ${u.order.join(" → ") || "ไม่มี provider"} · อัตโนมัติ: ${a.order.join(" → ") || "ไม่มี provider"}` +
            (u.skipped.length ? `\n⬜ ยังไม่เปิด: ${u.skipped.join(", ")}` : "");
        } catch { /* ไม่แสดงก็ไม่กระทบ /status */ }
        // v20: บรรทัด SLO — วัดจากข้อมูลจริง 24 ชม. (งานสำเร็จ/โมเดลล้ม/งานค้าง/สิทธิ์ข้อมูล)
        let sloText = "";
        try {
          const { computeSlo, sloLine } = await import("./ops/slo.ts");
          sloText = sloLine(await computeSlo(env)) + "\n";
        } catch { /* SLO พังไม่กระทบ /status */ }
        // v17 hotfix: สถานะ "ชั้นไหนพัก ตื่นกี่โมง" แบบเห็นเวลาไทยจริง — owner วินิจฉัยเองได้ว่าทำไมช้า
        let coolingLine = "🟢 ทุกชั้นโมเดลพร้อมใช้งาน";
        try {
          const snap = meshCoolingSnapshot(env);
          const cooling = snap.layers.filter((l) => l.cooling);
          if (cooling.length) {
            const fmtTh = (t) => new Date(t).toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit" });
            coolingLine = `🔴 ชั้นที่พักอยู่: ${cooling.map((l) => `${l.name} (ตื่น ~${fmtTh(l.until)} น.)`).join(" · ")}` +
              (zaiKey || orKey ? "" : `\n💡 ทุกชั้นหลักพักพร้อมกัน — ใส่ key Z.ai แล้วระบบจะมีชั้นรองใช้ทันที`);
          }
        } catch { /* snapshot พัง = ไม่แสดง ไม่กระทบ /status */ }
        await editOriginal(
          env, interaction.token,
          `**🟢 สถานะระบบ ORDIVERITH AI C-Suite**\nลำดับโมเดล (v18): zai → workers-ai → groq → openrouter (พักอัตโนมัติเมื่อโควตาหมด)\n` +
            tests.join("\n") +
            `\n${latencyLine}\n` +
            `${coolingLine}\n` +
            `${quotaLine}\n` +
            `${sloText}` +
            `${routerLine}\n` +
            `${backupLine}\n` +
            `${env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY ? openTasks ? "✅ Supabase ตอบได้" : "⚠️ Supabase เข้าถึงไม่ได้" : "⬜ Supabase ไม่ได้ตั้งค่า"}\n${setup}\n` +
            `งานค้าง: ${openTasks?.length ?? "?"} · รออนุมัติ: ${pending?.length ?? "?"} · ข้อผิดพลาดล่าสุด: ${errors?.length ?? "?"}\nดูภาพรวมทั้งหมดได้ที่หน้าเว็บแดชบอร์ดของระบบ`
        );
        } catch (e) {
          console.error("/status followup failed:", e.message);
          await editOriginal(env, interaction.token, `⚠️ ตรวจสถานะไม่สำเร็จ: ${String(e.message ?? e).slice(0, 300)}`).catch(() => {});
        }
      })());
      return { type: 5 };
    case "actions": {
      const cfg = await getConfig(env).catch(() => ({}));
      const who = await whoIs(env, userId, cfg); // v17 3D: staff ดูคิวได้
      if (!who.canView) return ephemeral(denyMessage(who, "view"));
      const rows = (await sb(env, "GET", "agent_pending?status=eq.pending&select=id,role,tool,args,execute_after,created_at,requester_name&order=id.asc&limit=15").catch(() => [])) ?? [];
      // v10.1 ระยะ 1: แสดงสิทธิ์ชั่วคราวที่ยังมีผล — owner เห็นว่า AI ทำอะไรได้เองบ้างแล้ว
      const perms = await permissionsSummary(env).catch(() => null);
      const grantLines = perms?.grants?.length
        ? `\n\n**⏱️ สิทธิ์ชั่วคราวที่ยังมีผล** (AI ทำงานพวกนี้ได้เอง ไม่ต้องขอทุกครั้ง)\n` + perms.grants.map((g) => `• **${String(g.role).toUpperCase()}** → \`${g.tool}\` (${g.scope}) ถึง <t:${Math.floor(Date.parse(g.expires) / 1e3)}:R>`).join("\n")
        : "";
      return visible(
        (rows.length
          ? `**⏳ รายการรออนุมัติ** — ระบบจะไม่ทำอัตโนมัติ ต้องกดปุ่มในการ์ด หรือ /approve · /veto เท่านั้น\n` + rows.map((r) => describePendingRow(r)).join("\n")
          : "ไม่มีรายการรออนุมัติ") + grantLines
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
      const who = await whoIs(env, userId, cfg); // v17 3D: staff อนุมัติได้เช่นกัน
      if (!who.canApprove) return ephemeral(denyMessage(who, "approve"));
      const row = (await sb(env, "GET", `agent_pending?id=eq.${Number(options.id)}&select=id,role,tool,args,status&limit=1`).catch(() => null))?.[0];
      // v10.3: ห่อด้วย try/catch — เดิม runPendingNow พัง = การ์ดค้าง "กำลังคิด..." ตลอดไป
      ctx.waitUntil((async () => {
        try {
          const r = await runPendingNow(env, Number(options.id));
          await editOriginal(env, interaction.token, r.detail ?? "เสร็จแล้ว").catch(() => {});
          if (row) await lockPendingCard(env, row, { decision: r.ok ? "approved" : "failed", byName: `${who.label} (ผ่าน /approve)`, detail: r.detail }).catch(() => {}); // v17 3D: audit ตามผู้อนุมัติจริง
        } catch (e) {
          console.error("/approve followup failed:", e.message);
          await editOriginal(env, interaction.token, `⚠️ อนุมัติแล้วแต่ทำงานพังกลางทาง: ${String(e.message ?? e).slice(0, 300)}`).catch(() => {});
        }
      })());
      return { type: 5 };
    }
    case "v12":
      return v12Command(interaction, env);
    case "veto": {
      const cfg = await getConfig(env).catch(() => ({}));
      const who = await whoIs(env, userId, cfg); // v17 3D: staff ยกเลิกได้เช่นกัน
      if (!who.canApprove) return ephemeral(denyMessage(who, "veto"));
      const row = (await sb(env, "GET", `agent_pending?id=eq.${Number(options.id)}&select=id,role,tool,args,status&limit=1`).catch(() => null))?.[0];
      const updated = await sb(env, "PATCH", `agent_pending?id=eq.${Number(options.id)}&status=eq.pending`, { status: "vetoed", result: "ยกเลิกโดย owner ผ่านคำสั่ง /veto" }, "return=representation").catch(() => null);
      if (updated?.length && row) await lockPendingCard(env, row, { decision: "vetoed", byName: `${who.label} (ผ่าน /veto)` }).catch(() => {}); // v17 3D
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

// v10.1: export ตัวจัดการ interaction ให้เทสใช้ได้ (ไม่กระทบ default export ของ Worker)
export { handleButtonCore, handleModalCore, handleCommandCore, routeInteraction };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/internal/v12/")) {
      return handleV12Internal(request, env, url);
    }
    if (url.pathname.startsWith("/internal/") || url.pathname === "/gateway.js") {
      return handleInternal(request, env, ctx, url);
    }

    // แดชบอร์ดพื้นฐาน (ภาษาไทย รีเฟรชอัตโนมัติ) — ตั้ง secret DASH_KEY เพื่อล็อคด้วย ?key=
    if (request.method === "GET" && url.pathname === "/") {
      try {
        return await handleDashboard(request, env);
      } catch (e) {
        console.error("dashboard failed:", e.message);
        return new Response("dashboard error: " + String(e.message).slice(0, 200), { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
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
  // v19: consumer ของคิวงานเลื่อน — ประมวลงานที่ถึงเวลาแบบ durable (กัน DO หลับ/หลุด alarm)
  async queue(batch, env, ctx) {
    // v19.2: queue consumer มีเวลาถึง 15 นาที/batch — จุดที่ถูกต้องของงาน tool-loop ยาว
    //   (tick เดิมใช้ waitUntil ซึ่งถูกฆ่าที่ ~30 วิ = ต้นเหตุงานอัตโนมัติค้างข้ามวัน)
    // v20.1e (แก้ด้วยหลักฐานจาก wrangler tail จริง): Cloudflare Queues ส่ง body
    //   มาเป็น object ที่ deserialize แล้ว ไม่ใช่ string — JSON.parse(m.body) เดิมโดน
    //   "[object Object]" is not valid JSON ทุกข้อความ = งานที่ส่งเข้าคิวทั้งเส้น v19.2
    //   ตายหมดตั้งแต่แรก (เหตุผลที่งานอัตโนมัติ 0/18 สำเร็จและคิวสะสม 20 งาน)
    const bodyOf = (m) => {
      if (typeof m.body === "string") { try { return JSON.parse(m.body); } catch { return null; } }
      return m.body && typeof m.body === "object" ? m.body : null;
    };
    for (const m of batch.messages) {
      try {
        const b = bodyOf(m);
        if ((b?.type === "task.deferred" || b?.type === "task.run") && b.id) {
          const r = await processTask(env, Number(b.id), { budgetMs: 9e4 });
          // งานแผน: ปิด session + ตรวจ acceptance ที่จุดเดียว (v20.2 — ทุกเส้นทางใช้ร่วมกัน)
          if (b?.plan?.date && b?.plan?.slotTime) {
            try {
              const { finalizePlanTask } = await import("./ops/acceptance.ts");
              await finalizePlanTask(env, { taskId: Number(b.id), plan: { date: b.plan.date, slotTime: b.plan.slotTime } });
            } catch { /* อัปเดตแผนไม่ได้ = ไม่กระทบงานหลัก */ }
          }
          // v19.4 แก้ "งานค้าง 60 นาที": เดิมถ้างบ 90 วิหมดกลางทาง (โมเดลช้า/tool-loop ยาว)
          //   ข้อความในคิวถูก ack แล้วไม่มีใครจัดคิวใหม่อีก ต้องรอ cron รายชั่วโมงถัดไป — ถ้ารอบนั้น
          //   ไม่ได้ดึงงาน (หรืองานถูกล็อก) ก็ค้างจนถูกปิดที่ 60 นาที (เคสจริง #406/#407)
          //   แก้: ถ้ายังไม่เสร็จจริง → ส่งกลับคิวเองแบบถอยหลัง 1→3→10 นาที (สูงสุด 3 ครั้ง)
          //   ไม่ซ้ำกรณีที่มีตัวจัดคิวของตัวเองอยู่แล้ว: queued_for_reset (รอโควตารีเซ็ต) และ waiting (รอเพื่อนร่วมทีม)
          if (r && !r.done && !r.queued_for_reset && !r.waiting) {
            const tries = Number(b.tries ?? 0);
            if (tries < 3) {
              const delaySec = [60, 180, 600][tries] ?? 600;
              await env.TASK_EVENTS?.send({ type: "task.run", id: b.id, tries: tries + 1 }, { delaySeconds: delaySec }).catch(() => {});
            }
          }
        }
      } catch (e) {
        console.error("queue task failed:", e.message);
      }
      m.ack();
    }
  },

  async scheduled(event, env, ctx) {
    // v15 Self-Scheduling Core: cron กลายเป็น safety net (*/30) — หน้าที่จริงคือ "ปลุก DO"
    //   ให้ DO คำนวณเวลาตื่นถัดไปจากงานจริง (งาน pending ใกล้สุด) แล้ว setAlarm เฉพาะจุดนั้น
    //   bootstrap ทุกรอบ: ถ้า DO ยังไม่เคยตื่น (deploy ใหม่/หลับ) ตรงนี้จะปลุกให้เสมอ
    ctx.waitUntil(nudgeScheduler(env).catch((e) => console.error("DO wake failed:", e.message)));
    // เลนเดิม: ประมวลงานตามรอบ safety net (เผื่อ DO พัง — งานไม่ตกหล่นเด็ดขาด)
    ctx.waitUntil(tick(env, event.scheduledTime));
    // เลน v12: watchdog รายชั่วโมง (ปลุกห้องตามเวลาทำการ + probe โควตา — ไม่ใช่ตัวขับเคลื่อน)
    ctx.waitUntil(maybeV12Tick(env, new Date(event.scheduledTime)).catch((e) => console.error("v12 tick failed:", e.message)));
    // v14 ระยะ 7: Proactive Engine — Signal Watcher (มี daily guard ภายใน ไม่กินโควตาโมเดล)
    ctx.waitUntil(proactiveTick(env).catch((e) => console.error("proactive tick failed:", e.message)));
  },
};

// v15: Durable Object ตัวจับเวลาหลัก (bindings ชื่อ SCHEDULER ใน wrangler/metadata)
export { SchedulerDO };
// v19: Workflow งานบ้านกลางคืน (bindings ชื่อ MAINT_FLOW)
export { MaintenanceFlow };
// v20.2 Phase 2: Workflow งาน agent แบบ durable slice (bindings ชื่อ AGENT_FLOW)
export { AgentTaskFlow } from "./ops/task-flow.ts";
