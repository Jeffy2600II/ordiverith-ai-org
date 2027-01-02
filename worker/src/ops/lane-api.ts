// worker/src/ops/lane-api.ts — ปากประตู v12: endpoints ภายใน + คำสั่ง /v12 + watchdog รายชั่วโมง
//   ทุก endpoint ใช้ x-internal-secret เหมือนเส้นอื่น (เรียกจากเทส/แดชบอร์ด/gateway ได้)
//   คำสั่ง Discord /v12 สำหรับเจ้าของ: ดูสถานะ เปิด/ปิดเลน v12 สร้างงานทดสอบ จำลองโควตาหมด
// v20.3 (เฟส 3): ย้ายจาก lane-api.js เป็น TypeScript แบบ strict — ตรรกะเดิม 100% เพิ่มแค่ type
import type { Env } from "../types/core.js";
import { sb, getConfig, audit } from "../data/store.ts";
import { createV12Job, v12Tick, v12Status, setV12, runWorkSession, quotaProbeTick, isV12On, V12_ROLES, V12_BUDGET, V12_DENY, loadState, saveState } from "./pipeline.ts";
import { postStaff } from "../tools/tools.js";

// รูปร่าง interaction ของ Discord ที่คำสั่ง /v12 ใช้จริง (subset — ไม่ต้องเก็บทั้ง payload)
interface InteractionLike {
  member?: { user?: { id?: string } };
  user?: { id?: string };
  data?: { options?: Array<{ name?: string; value?: string; options?: Array<{ name?: string; value?: string }> }> };
  [k: string]: unknown;
}
type CommandReply = { content: string; flags?: number };

// ── endpoints ภายใน (POST /internal/v12/...) ──
export async function handleV12Internal(request: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;

  if (p === "/internal/v12/status" && request.method === "GET") {
    return Response.json(await v12Status(env));
  }

  if (p === "/internal/v12/switch" && request.method === "POST") {
    const body = await request.json().catch(() => ({})) as { on?: string };
    if (!["on", "off"].includes(String(body.on))) return Response.json({ error: "on ต้องเป็น 'on'|'off'" }, { status: 400 });
    return Response.json(await setV12(env, body.on === "on"));
  }

  if (p === "/internal/v12/job" && request.method === "POST") {
    const body = await request.json().catch(() => ({})) as { role?: string; goal?: string; done_condition?: string; run_now?: boolean };
    try {
      const job = await createV12Job(env, { role: body.role ?? "ceo", goal: body.goal ?? "", doneCondition: body.done_condition ?? "" });
      // ปลุกกะทันที 1 ห้อง (ทดสอบแบบไม่รอ watchdog)
      // หมายเหตุ v20.3: ต้นฉบับอ่าน job.role ซึ่งไม่มีในผลลัพธ์ของ createV12Job (= undefined)
      //   เพื่อ "ห้ามเปลี่ยนพฤติกรรม" ในรอบย้าย TS จึงคง undefined นี้ไว้เหมือนเดิม (ไม่ถือว่าเป็นการแก้บั๊กที่นี่)
      const jobRole = (job as { role?: string }).role as string | undefined;
      const ran = body.run_now === false ? null : await runWorkSession(env, jobRole as string).catch((e: unknown): Record<string, unknown> => ({ ran: false, error: String((e as Error)?.message ?? e).slice(0, 200) }));
      return Response.json({ ok: true, job, session: ran });
    } catch (e) {
      return Response.json({ error: String((e as Error)?.message ?? e).slice(0, 300) }, { status: 400 });
    }
  }

  // จำลองโควตาหมด — ทดสอบ Quota Gate วงจรเต็ม: pause → probe → resume อัตโนมัติ
  if (p === "/internal/v12/simulate-quota-out" && request.method === "POST") {
    const st = await loadState(env);
    st.neuronsUsed = V12_BUDGET.neuronsDay; // ตั้งให้เต็มงบ = สถานะ "หมด"
    st.paused = true;
    st.pausedAt = new Date().toISOString();
    st.probe = { count: 0, nextAt: new Date(Date.now() + 3e3).toISOString() }; // probe ใน 3 วิ (ทดสอบเร็ว)
    await saveState(env, st);
    await audit(env, "v12", "v12:simulate-quota-out", {}, true, "จำลองโควตาหมด — ระบบควรพักและกลับมาเองหลัง probe ผ่าน");
    return Response.json({ ok: true, paused: true, probeInMs: 3000, note: "เรียก /internal/v12/tick หลัง 3 วิ เพื่อดูระบบ probe และ resume เอง" });
  }

  // บังคับ probe ทันที (ทดสอบ) — ยิงโมเดลจริง 1 call
  if (p === "/internal/v12/probe" && request.method === "POST") {
    return Response.json(await quotaProbeTick(env));
  }

  // watchdog tick (cron รายชั่วโมงเรียก — ปลุกห้องตามเวลาทำการ + probe)
  if (p === "/internal/v12/tick" && request.method === "POST") {
    return Response.json(await v12Tick(env));
  }

  // กะเดี่ยว (ทดสอบห้องเดียวแบบไม่รอเวลาทำการ)
  if (p === "/internal/v12/session" && request.method === "POST") {
    const body = await request.json().catch(() => ({})) as { role?: string };
    const role = V12_ROLES.includes(String(body.role)) ? String(body.role) : "ceo";
    return Response.json(await runWorkSession(env, role).catch((e: unknown): Record<string, unknown> => ({ ran: false, error: String((e as Error)?.message ?? e).slice(0, 300) })));
  }

  return Response.json({ error: "ไม่มี endpoint นี้ใน v12" }, { status: 404 });
}

// ── คำสั่ง Discord /v12 — หน้าต่างควบคุมของเจ้าของ (ผู้ตัดสินใจเท่านั้น ไม่ใช่ผู้เฝ้า) ──
export async function v12Command(interaction: InteractionLike, env: Env): Promise<CommandReply> {
  const cfg = await getConfig(env).catch(() => ({}) as Record<string, unknown>);
  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  if (userId !== cfg.owner_id) {
    return { content: "เฉพาะเจ้าของเซิร์ฟเวอร์เท่านั้นที่ใช้คำสั่ง /v12", flags: 64 };
  }
  const sub = interaction.data?.options?.[0];
  const subName = sub?.name ?? "status";

  if (subName === "status") {
    const s = await v12Status(env);
    const lines = [
      `**สถานะเลน v12:** ${s.enabled ? "🟢 เปิดใช้งาน (ระบบเดิม cron เดินคู่)" : "⚪ ปิด (ระบบเดิมล้วน)"}`,
      `**งบวันนี้:** ${s.neuronsUsed.toLocaleString()} / ${s.neuronsBudget.toLocaleString()} neurons (${((s.neuronsUsed / s.neuronsBudget) * 100).toFixed(1)}%)`,
      `**สถานะ Quota Gate:** ${s.paused ? `😴 พัก (หมดเวลา ${String(s.pausedAt ?? "").slice(11, 16)} UTC — จะกลับมาเองหลัง 07:00 ไทย ไม่ต้องกดอะไร)` : "🟢 ทำงานปกติ"}`,
      `**กะวันนี้:** ${Object.entries(s.sessionsToday).map(([r, n]) => `${r.toUpperCase()} ${n}/${s.sessionsCap}`).join(" · ")}`,
      `**งานเบื้องหน้า (WIP=1):** ${Object.entries(s.wip).map(([r, j]) => `${r.toUpperCase()} ${j ? "#" + j : "—"}`).join(" · ")}`,
      `**คิว v12:** เปิด ${s.queueOpen} งาน · จบแล้ววันนี้ ${s.doneToday} งาน`,
    ];
    if (s.queue.length) lines.push(`**งานในคิว:**\n${s.queue.slice(0, 8).map((q) => `#${q.id} [${q.role.toUpperCase()}] ${q.goal}`).join("\n")}`);
    return { content: lines.join("\n").slice(0, 3900) };
  }

  if (subName === "on" || subName === "off") {
    const r = await setV12(env, subName === "on");
    return { content: r.v12 === "on" ? "🟢 เปิดเลน v12 แล้ว — watchdog รายชั่วโมงจะปลุกห้องทำงานตามเวลาทำการ 08:00-24:00 ไทย (ระบบเดิมยังเดินคู่)" : "⚪ ปิดเลน v12 แล้ว — กลับสู่ระบบเดิมล้วน (งาน v12 ที่ค้างยังอยู่ในคิว ไม่หาย)" };
  }

  if (subName === "job") {
    const role = sub?.options?.find((o) => o.name === "role")?.value ?? "ceo";
    const goal = sub?.options?.find((o) => o.name === "goal")?.value ?? "";
    const done = sub?.options?.find((o) => o.name === "done")?.value ?? "";
    if (!goal || !done) return { content: "ต้องระบุทั้ง goal และ done (เงื่อนไขความสำเร็จ) — งาน v12 ห้ามไม่มี done-condition", flags: 64 };
    const job = await createV12Job(env, { role, goal, doneCondition: done });
    const ran = await runWorkSession(env, role).catch((e: unknown): Record<string, unknown> => ({ ran: false, error: String((e as Error)?.message ?? e).slice(0, 200) }));
    return { content: `สร้างงาน v12 **#${job.id}** ให้ **${role.toUpperCase()}** แล้ว (done-condition: ${done.slice(0, 150)})\nกะแรก: ${JSON.stringify(ran).slice(0, 300)}` };
  }

  if (subName === "simulate") {
    const what = sub?.options?.find((o) => o.name === "what")?.value ?? "quota-out";
    if (what === "quota-out") {
      const st = await loadState(env);
      st.neuronsUsed = V12_BUDGET.neuronsDay;
      st.paused = true;
      st.pausedAt = new Date().toISOString();
      st.probe = { count: 0, nextAt: new Date(Date.now() + 3e3).toISOString() };
      await saveState(env, st);
      await audit(env, "v12", "v12:simulate-quota-out", { by: "owner-command" }, true, "เจ้าของสั่งจำลองโควตาหมดผ่าน /v12 simulate");
      return { content: "🧪 จำลองโควตาหมดแล้ว — ระบบควรเข้าสถานะพักทันที และกลับมาเองภายในไม่กี่วินาทีผ่าน probe (ด้วย /v12 status หรือรอ watchdog)" };
    }
  }

  if (subName === "rules") {
    return { content: `**กฎเหล็กของ v12**\n**Deny list 6 ข้อ (ถาวร ไม่มีสิทธิ์ใดยกเลิก):**\n${V12_DENY.map((d, i) => `${i + 1}. ${d}`).join("\n")}\n\n**State machine:** CREATED → RUNNING → VERIFY → DONE (ห้ามข้ามขั้น โค้ดบังคับ)\n**WIP:** ห้องละ 1 งานเบื้องหน้า — งานใหม่เข้าคิว ไม่แทรกกลางคัน\n**กะงาน:** ≤ 5 นาทีแล้วพัก · สูงสุด ${V12_BUDGET.sessionsPerRolePerDay} กะ/ตำแหน่ง/วัน (ความจุจากงบจริง)\n**Quota Gate:** งบเหลือ <20% ลดชั้นโมเดลอัตโนมัติ · หมด = พัก + probe จริงทุก 30 นาทีหลัง 07:00 ไทย (สูงสุด 4 ครั้ง) · **ไม่มีปุ่ม Continue — กลับมาเองเสมอ**` };
  }

  return { content: "คำสั่งย่อย: status · on · off · job · simulate · rules", flags: 64 };
}

// ตรวจสอบว่า tick ปกติของระบบควรเรียก v12Tick ด้วยไหม — เรียกเมื่อนาทีเป็น 0 (รายชั่วโมง)
//   (cron เดิมยังเดินทุก 5 นาทีให้เลนเดิม — v12 watchdog แยกเป็นรายชั่วโมง ไม่ใช่ตัวขับเคลื่อน)
export async function maybeV12Tick(env: Env, now = new Date()): Promise<unknown> {
  if (!(await isV12On(env))) return null;
  if (now.getUTCMinutes() !== 0) return null; // รายชั่วโมงพอ (10 กะ/วันกระจายเองตามคิว)
  return v12Tick(env, now);
}
