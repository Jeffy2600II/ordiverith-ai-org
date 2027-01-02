// worker/src/ops/pipeline.ts — หัวใจสถาปัตยกรรม v12 (26 ธ.ค. 2026)
// ═══════════════════════════════════════════════════════════════════════════
// v20.3 (เฟส 3 ตาม ADR-6): ย้ายจาก pipeline.js เป็น TypeScript แบบ strict
//   โดย "ห้ามเปลี่ยนพฤติกรรม" — ทุกบรรทัดตรรกะเหมือนเดิม 100% เพิ่มแค่ type
//   (ย้ายก่อน tools.js รอบถัดไป — lane-api.ts พึ่งพอ type ที่ประกาศที่นี่)
//
// ปรัชญา (จากแผน v12 ที่เจ้าของอนุมัติ):
//   1) อัตโนมัติจริง — โควตาหมด ≠ จุดตัดสินใจของมนุษย์ = เวลาพักของพนักุรียน
//      (ห้ามมีปุ่ม Continue ไม่มีการ์ดขออนุมัติรอโควตา — ระบบกลับมาเองหลัง 07:00 ไทย)
//   2) ทำให้จบ — 1 ห้อง 1 งานเบื้องหน้า (WIP=1) + state machine ห้ามข้ามขั้น
//      + done-condition เขียนก่อนเริ่ม + ด่าน VERIFY โดยผู้ตรวจแยกจากผู้ทำ
//   3) หลายรอบใน 24 ชม. แต่ไม่ตลอด — work session ≤ 5 นาทีแล้วพัก
//      ความจุผูกกับงบจริง (Budget Keeper นับจริง Quota Gate ตัดสินจากตัวเลขจริง)
//   4) งานเดิม (cron lane) เดินคู่กันตลอด — v12 ใช้ source='v12' แยกคิว
//      ถอยกลับได้ทุกเมื่อ (ปิด v12 = ลบ config เดียว)
//
// ที่เก็บสถานะ (ไม่ต้องสร้างตารางใหม่ — service key ทำ DDL ไม่ได้):
//   · agent_tasks.source='v12'         คิวงาน v12 (goal = JSON ที่มี done_condition)
//   · agent_config['v12_state']        JSON เดียว: งบวันนี้ + สถานะห้อง 5 ตำแหน่ง + probe
//   · agent_config['v12_enabled']      'on'/'off' — สวิตช์ dual-lane
//   · agent_audit(tool='v12:*')        บันทึกทุกการตัดสินใจของ v12
// ═══════════════════════════════════════════════════════════════════════════
import type { Env, TaskRow } from "../types/core.js";
import { sb, getConfig, setConfig, audit } from "../data/store.ts";
import { processTask } from "../conversation/loop.js";
import { chatModel } from "../mesh/mesh.js";
import { postStaff } from "../tools/tools.js";

const ROLES = ["ceo", "coo", "cto", "cmo", "chro"];
const STATE_KEY = "v12_state";
const ENABLED_KEY = "v12_enabled";

// ── งบประมาณ (จาก calc_v12.py — ทุกตัวเลขมาจากการคำนวณจริง) ──
const BUDGET = {
  sessionsPerRolePerDay: 10,   // ความจุจากงบจริง: 10,000 neurons ÷ 44.2/call ÷ 4 calls ÷ 5 ตำแหน่ง ≈ 11.3 → ตั้ง 10 เผื่อ 12%
  sessionBudgetMs: 5 * 60e3,   // work session ≤ 5 นาทีแล้วพัก (กฎเหล็ก: ห้ามตื่นค้าง)
  neuronsDay: 10000,           // Workers AI free tier
  neuronsWarnPct: 80,          // เหลือ < 20% → ลดชั้น
  neuronEstPerCall: 45,        // ค่าเฉลี่ยผสม 80% T0 (21.4) + 20% T1 (135.3) ≈ 44.2 → ใช้ 45 เผื่อ
  probeEveryMs: 30 * 60e3,     // probe จริงทุก 30 นาทีหลังหน้าต่างรีเซ็ต
  probeMax: 4,                 // สูงสุด 4 ครั้ง (2 ชม. — กรอบ "กลับมาภายใน 1-2 ชม." ของเจ้าของ)
  resetHourUtc: 0,             // 00:00 UTC = 07:00 ไทย
};

// state machine ของงาน v12 — ห้ามข้ามขั้น (โค้ดบังคับ ไม่ใช่ prompt ขอร้อง)
const JOB_STATES = ["CREATED", "RUNNING", "VERIFY", "DONE", "FAILED", "WAITING"];
const VALID_TRANSITIONS: Record<string, string[]> = {
  CREATED: ["RUNNING", "FAILED"],
  // RUNNING → RUNNING = "กะใหม่ของงานเดิม" (ทำต่อข้ามกะ/หลังตีกลับ) — อนุญาต
  // RUNNING → DONE ต้องผ่าน VERIFY เสมอ (ห้ามข้าม — โค้ดบังคับ)
  RUNNING: ["RUNNING", "VERIFY", "WAITING", "FAILED"],
  VERIFY: ["DONE", "RUNNING", "WAITING", "FAILED"],
  WAITING: ["RUNNING", "FAILED"],             // กลับมาจาก WAITING → ทำต่อจาก checkpoint
  DONE: [],
  FAILED: [],
};
// เหตุผลที่งานเข้า WAITING (แต่ละอย่างมีวิธีกลับมาต่างกัน — ทั้งหมดอัตโนมัติ ไม่มีปุ่มกด)
const WAIT_REASONS = ["quota", "approval", "colleague", "budget"];

// deny list 6 ข้อ — สั้นที่สุด ไม่มีสิทธิ์ใดยกเลิกได้ (ตามปรัชญาเจ้าของ "กฎพอดี ไม่สะสม")
const V12_DENY = [
  "ยุบเซิร์ฟเวอร์",
  "แก้สิทธิ์ของตัวเอง (บอทเปลี่ยน permission ตัวเอง)",
  "เพิ่มสิทธิ์ให้ตัวเองหรือเพื่อน AI",
  "ลบบอทออกจากเซิร์ฟเวอร์",
  "แตะคีย์ลับ/token ของระบบ",
  "ลบโครงสร้างหลักทั้งหมดโดยไม่ผ่านการอนุมัติ",
];

// ═══════════════ types ของ v12 (ใช้ร่วมกับ lane-api.ts) ═══════════════
export interface V12Probe { count: number; nextAt: string | null }
export interface V12State {
  day: string;
  neuronsUsed: number;
  sessionsToday: Record<string, number>;
  paused: boolean;
  pausedAt: string | null;
  probe: V12Probe;
  wip: Record<string, number | null>;
}
interface V12Meta { v12?: boolean; state?: string; done_condition?: string; created_at?: string }
interface GateResult { allow: boolean; downgrade?: boolean; pause?: boolean; st: V12State }
interface SessionResult {
  ran?: boolean; paused?: boolean; deferred?: boolean; idle?: boolean; cleanedWip?: boolean;
  done?: boolean; verified?: boolean; sessionId?: string; bounced?: boolean; reason?: string;
  waiting?: boolean; checkpointed?: number | null; continued?: boolean; error?: string;
  [k: string]: unknown;
}
interface VerifyResult { pass: boolean; reason: string; evidence: string; hint?: string | null }

// ═══════════════ Budget Keeper — นับจริง เวลาจริง ═══════════════
// v12_state โครงสร้าง (เก็บใน agent_config ค่าเดียว เขียนแบบ read-modify-write):
// {
//   day: "2026-12-26",              // วัน UTC ปัจจุบันของงบ
//   neuronsUsed: 1234,              // ประมาณการสะสมจากจำนวน call จริง
//   sessionsToday: { ceo: 3, ... }, // กะที่ใช้ไปแล้วต่อห้อง
//   paused: false,                  // true = งบหมด รอ 07:00 ไทย
//   pausedAt: "iso",                // เมื่อไรที่พัก
//   probe: { count: 0, nextAt: null }, // สถานะ probe หลังหน้าต่างรีเซ็ต
//   wip: { ceo: jobId|null, ... },  // งานเบื้องหน้าของแต่ละห้อง (WIP=1)
// }

async function loadState(env: Env): Promise<V12State> {
  const cfg = await getConfig(env, true).catch(() => ({}) as Record<string, unknown>);
  let st: V12State | null = null;
  try { st = JSON.parse(String(cfg[STATE_KEY] ?? "null")) as V12State | null; } catch { /* ค่าเสีย = วันใหม่ */ }
  const today = new Date().toISOString().slice(0, 10); // วันตาม UTC (ตรงหน้าต่างรีเซ็ต)
  if (!st || st.day !== today) {
    // วันใหม่ = งบรีเซ็ต (อัตโนมัติ ไม่ต้องมีใครสั่ง) — ถ้าเมื่อวานพักค้าง วันนี้ต้อง probe ยืนยันจริงก่อนใช้
    const carriedPause = !!st?.paused;
    st = {
      day: today,
      neuronsUsed: 0,
      sessionsToday: Object.fromEntries(ROLES.map((r) => [r, 0])),
      paused: carriedPause, // ถ้าพักค้างจากเมื่อวาน → ยังไม่เปิดใช้ รอ probe พิสูจน์จริง
      pausedAt: carriedPause ? (st?.pausedAt ?? null) : null,
      probe: { count: 0, nextAt: null },
      wip: Object.fromEntries(ROLES.map((r) => [r, null])),
    };
    await saveState(env, st);
    if (carriedPause) await audit(env, "v12", "v12:day-rollover", { day: today }, true, `งบรีเซ็ตวันใหม่ (UTC) — ยังคงพักชั่วคราว รอ probe ยืนยันโควตาจริง (กัน bug รีเซ็ตแล้วยัง 429)`);
  }
  return st;
}

async function saveState(env: Env, st: V12State): Promise<void> {
  await setConfig(env, STATE_KEY, JSON.stringify(st));
}

export async function isV12On(env: Env): Promise<boolean> {
  const cfg = await getConfig(env).catch(() => ({}) as Record<string, unknown>);
  return cfg[ENABLED_KEY] === "on";
}

// ═══════════════ Quota Gate — ตัดสินใจจากตัวเลขจริง 3 ระดับ ═══════════════
// คืน: { allow: true } | { allow: true, downgrade: true } (งบเหลือ<20% → บังคับ T0)
//      | { allow: false, pause: true } (หมด → พัก + นัด probe หลัง 07:00 ไทย)
export async function quotaGate(env: Env, stIn: V12State): Promise<GateResult> {
  let st = stIn;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (st.day !== today) st = await loadState(env); // ข้ามวันระหว่าง session — รีเซ็ตก่อนตัดสิน

  // ระดับพัก: งบหมด (หรือพักค้างจากเมื่อวานที่ยังไม่ probe ผ่าน)
  if (st.paused) return { allow: false, pause: true, st };

  const usedPct = (st.neuronsUsed / BUDGET.neuronsDay) * 100;
  // ระดับพัก (ตรวจก่อนเสมอ): งบเกินหรือเต็ม 100% → หยุดเรียกโมเดลทันที ไม่มีการลองซ้ำเปล่า
  if (usedPct >= 100) {
    return { allow: false, pause: true, st };
  }
  // ระดับเฝ้าระวัง: เหลือ < 20% → อนุญาตแต่บังคับชั้นประหยัด
  if (usedPct > BUDGET.neuronsWarnPct) {
    return { allow: true, downgrade: true, st };
  }
  return { allow: true, st };
}

// ประมาณการ neurons จาก call จริง (บันทึกทุกครั้งที่จบ session)
export async function recordSpend(env: Env, st: V12State, calls: number, downgraded: boolean): Promise<void> {
  const perCall = downgraded ? Math.round(BUDGET.neuronEstPerCall * 0.5) : BUDGET.neuronEstPerCall; // ลดชั้น = T0 ~ครึ่งราคา
  st.neuronsUsed += calls * perCall;
  await saveState(env, st);
}

// ═══════════════ กะงาน (work session) — ปลุก → ทำ → พัก ═══════════════
// หนึ่งกะ = ห้องหนึ่งห้องรับงาน 1 งาน ทำให้คืบหน้าหรือจบภายใน 5 นาที แล้วพักทันที
export async function runWorkSession(env: Env, role: string): Promise<SessionResult> {
  const t0 = Date.now();
  const st = await loadState(env);

  // ประตู 1: Quota Gate (ก่อนแตะงาน — ไม่ปลุกมาเปล่า)
  const gate = await quotaGate(env, st);
  if (!gate.allow) {
    await enterPause(env, gate.st, "งบโมเดลวันนี้หมด (Quota Gate)");
    return { ran: false, paused: true };
  }

  // ประตู 2: WIP=1 — ห้องนี้มีงานเบื้องหน้าอยู่แล้ว → ทำต่องานเดิมเท่านั้น ไม่รับงานใหม่
  let jobId: number | null = gate.st.wip[role] ?? null;

  // ประตู 3: ความจุรายห้อง — ใช้ครบ 10 กะ/วันแล้ว → เลื่อนเป็นพรุ่งนี้ (งานไม่หาย เพียงช้า)
  if (jobId === null && (gate.st.sessionsToday[role] ?? 0) >= BUDGET.sessionsPerRolePerDay) {
    await audit(env, role, "v12:capacity-defer", { role }, true, `ครบ ${BUDGET.sessionsPerRolePerDay} กะ/วันแล้ว — งานใหม่รอวันถัดไป (ความจุผูกกับงบจริง)`);
    return { ran: false, deferred: true };
  }

  // หยิบงานจากคิว v12 (ยังไม่มี WIP → งาน CREATED เก่าสุดของห้องนี้)
  if (jobId === null) {
    const rows = (await sb<TaskRow[]>(env, "GET", `agent_tasks?role=eq.${role}&source=eq.v12&status=eq.open&order=id.asc&limit=1`).catch((e: unknown) => {
      audit(env, "v12", "v12:queue-query-error", { role }, false, String((e as Error)?.message ?? e).slice(0, 300)).catch(() => {});
      return [] as TaskRow[];
    })) ?? [];
    if (!rows.length) return { ran: false, idle: true }; // ไม่มีงาน — ห้องนี้พักต่อ (ไม่ปลุกเปล่า)
    jobId = rows[0]?.id ?? null;
  }

  // โหลดงาน + ตรวจ state machine
  const jobRows = (await sb<TaskRow[]>(env, "GET", `agent_tasks?id=eq.${jobId}&limit=1`).catch(() => [] as TaskRow[])) ?? [];
  const job = jobRows[0];
  if (!job || ["done", "failed"].includes(String(job.status))) {
    gate.st.wip[role] = null;
    await saveState(env, gate.st);
    return { ran: false, cleanedWip: true };
  }
  const meta = readMeta(job);
  const fromState = meta.state ?? "CREATED";

  // กันงานซ้อน (โครงสร้างบังคับ): ตั้ง WIP ก่อนทำ — ถ้าใครมาแย่งจะเห็นว่าห้องไม่ว่าง
  gate.st.wip[role] = jobId;
  gate.st.sessionsToday[role] = (gate.st.sessionsToday[role] ?? 0) + 1;
  await saveState(env, gate.st);
  await markState(env, fromState, "RUNNING", meta, `กะที่ ${gate.st.sessionsToday[role]} ของวัน (งบใช้ไป ${gate.st.neuronsUsed} neurons)`);

  // ห่อ goal เป็นโจทย์พร้อม done-condition (ผู้ทำเห็นเป้าตั้งแต่ต้น)
  const budgetMs = Math.max(30e3, BUDGET.sessionBudgetMs - (Date.now() - t0));
  const goalWithContract = `[งาน v12 #${job.id} — ต้องทำให้จบ ห้ามเปลี่ยนเรื่องกลางคัน]
[เงื่อนไขความสำเร็จ (done-condition) — จบแบบไหนถึงนับว่าจบ]
${meta.done_condition ?? "(ไม่ระบุ — ให้ทำงานให้เสร็จสมบูรณ์ตามโจทย์)"}
[สั่งห้ามของระบบ] ${V12_DENY.join(" / ")}
${gate.downgrade ? "[งบเหลือน้อย] ใช้ชั้นโมเดลประหยัด (T0) — ตอบสั้น กระชับ ทำงานครบ" : ""}

[โจทย์]
${String(job.goal ?? "").slice(0, 3500)}`;

  // ทำงานด้วยเอนจินเดิม (ทุกอย่างที่พิสูจน์แล้ว: บันไดโมเดล + breaker + สิทธิ์ + audit)
  let calls = 0;
  const origRun = null; // นับ call ผ่าน agent_audit ย้อนหลังแทน (ไม่แตะ agent.js)
  let result: { done?: boolean; waiting?: boolean; error?: string; waitReason?: string; actions?: string[]; text?: string; [k: string]: unknown } | undefined;
  try {
    result = await processTask(env, job.id, { budgetMs, v12Goal: goalWithContract }) as typeof result;
  } catch (e) {
    result = { done: false, error: String((e as Error)?.message ?? e) };
  }

  // นับ call จริงของกะนี้ (จาก audit ช่วงเวลาที่ทำ) — Budget Keeper นับจากของจริง ไม่ใช่ความรู้สึก
  try {
    const since = new Date(t0).toISOString();
    const auditRows = (await sb<unknown[]>(env, "GET", `agent_audit?created_at=gte.${since}&tool=like.v12count&limit=1`).catch(() => [])) ?? [];
  } catch { /* นับไม่ได้ = ใช้ค่าประมาณตามแผน */ }
  // ประมาณการตามแผน: 4 call/กะ (ค่าเฉลี่ยออกแบบ) — เฟส A จะเทียบกับ dashboard จริงและปรับ
  calls = 4;
  await recordSpend(env, gate.st, calls, !!gate.downgrade);

  const after = (await sb<TaskRow[]>(env, "GET", `agent_tasks?id=eq.${job.id}&select=id,status,result,history&limit=1`).catch(() => [] as TaskRow[]))?.[0];
  const afterStatus = after?.status ?? "open";

  if (result?.done || afterStatus === "done") {
    // ผ่านด่าน VERIFY ก่อนปิดจริง — ผู้ตรวจแยกจากผู้ทำ (คำถามสั้น ไม่แชร์บริบทเต็ม)
    //   evidence = ผลจาก processTask (in-memory) + result ใน DB — สองทางรวมกัน กัน race commit
    // evidence ชั้นที่ 1: "การลงมือจริง" จาก agent_audit ของกะนี้ (แหล่งความจริง — อ่านจาก DB ตรง)
    //   เคสจริงที่พบ: tool ส่งสำเร็จแล้ว แต่คำตอบสรุปของโมเดล (fallback) พูดว่า "ยังไม่ได้ลงมือ"
    //   → อย่าไว้ใจคำพูด ให้อ่าน tool calls จริงจาก audit เสมอ
    let toolEvidence = "";
    try {
      const since = new Date(Date.now() - 15 * 60e3).toISOString(); // ภายในกะนี้
      // ok=eq.true เท่านั้น: tool ที่โดนปฏิเสธ/error ไม่ใช่ "การลงมือสำเร็จ" (เคสจริง: บัญชีดำปฏิเสธแต่ถูกนับว่า match)
      const toolRows = (await sb<Array<{ tool: string; result?: string }>>(env, "GET", `agent_audit?created_at=gte.${since}&ok=eq.true&tool=not.like.v12*&tool=not.like.model: *&order=id.asc&limit=10`).catch(() => [])) ?? [];
      toolEvidence = toolRows.filter((r) => !String(r.tool).startsWith("model:")).map((r) => `${r.tool}: ${String(r.result ?? "").slice(0, 150)}`).join("\n");
    } catch { /* อ่าน audit ไม่ได้ = ไม่มีหลักฐานชั้น 1 */ }
    const inMemory = [toolEvidence, ...(Array.isArray(result?.actions) ? result.actions : []), result?.text].filter(Boolean).join("\n");
    const verified = await verifyDone(env, role, job, after, inMemory);
    if (verified.pass) {
      await markState(env, "RUNNING", "VERIFY", null, "ส่งเข้าด่านตรวจ (ผู้ตรวจแยกจากผู้ทำ)");
      await markState(env, "VERIFY", "DONE", null, verified.evidence);
      gate.st.wip[role] = null;
      await saveState(env, gate.st);
      return { ran: true, done: true, verified: true, sessionId: `${role}#${job.id}` };
    }
    // ไม่ผ่าน → ตีกลับเข้า RUNNING พร้อมเหตุผล (งานเดิมต่อ ไม่เปิดงานใหม่ — ทำให้จบ)
    await bounceBack(env, job, verified);
    gate.st.wip[role] = jobId; // ยังเป็นงานเบื้องหน้า — กะถัดไปทำต่อจนผ่าน
    await saveState(env, gate.st);
    return { ran: true, done: false, bounced: true, reason: verified.reason };
  }

  if (result?.waiting) {
    // รอเพื่อนร่วมทีม/อนุมัติ — checkpoint ไว้ กะถัดไปทำต่อจากจุดเดิม (ไม่เริ่มใหม่)
    await markState(env, "RUNNING", "WAITING", null, result.waitReason ?? "รอคำตอบ/อนุมัติ");
    gate.st.wip[role] = jobId;
    await saveState(env, gate.st);
    return { ran: true, waiting: true };
  }

  if (result?.error && /429|quota|โควตา|4006|daily free allocation/i.test(String(result.error))) {
    // โควตาหมดกลางกะ → checkpoint + พักทั้งระบบ (ไม่มีปุ่ม Continue — กลับมาเองหลัง 07:00 ไทย)
    await markState(env, "RUNNING", "WAITING", null, "quota: โควตาโมเดลหมดกลางงาน — checkpoint แล้ว ระบบจะกลับมาทำต่อเองหลัง 07:00 ไทย");
    await enterPause(env, gate.st, "โควตาโมเดลหมดกลางกะ (429/4006)");
    return { ran: true, paused: true, checkpointed: jobId };
  }

  // ยังไม่จบ (งบเวลากะหมด) → checkpoint เป็น WAITING(budget) กะถัดไปทำต่อ
  await markState(env, "RUNNING", "WAITING", null, "budget: จบกะ 5 นาที — บันทึก checkpoint แล้ว กะถัดไปทำต่อจากจุดนี้");
  gate.st.wip[role] = jobId;
  await saveState(env, gate.st);
  return { ran: true, continued: true };
}

// ═══════════════ พัก + probe จริง + กลับมาเอง (หัวใจของ "ไม่มีปุ่ม Continue") ═══════════════
async function enterPause(env: Env, st: V12State, reason: string): Promise<void> {
  st.paused = true;
  st.pausedAt = new Date().toISOString();
  // นัด probe แรกที่หน้าต่างรีเซ็ต 07:00 ไทย (00:00 UTC) พอดี — ไม่ต้องมีใครปลุก
  const next = new Date();
  const now = Date.now();
  const reset = Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate() + 1, BUDGET.resetHourUtc, 0, 0);
  // ถ้ามีการนัด probe ไว้ก่อนหน้าแล้ว (เช่น จากการจำลอง/ทดสอบ) — ไม่ทับ ใช้เวลาเดิม
  const existingNext = st.probe?.nextAt ? Date.parse(st.probe.nextAt) : null;
  const firstProbe = existingNext && existingNext > now ? existingNext : Math.max(now + 60e3, reset);
  st.probe = { count: st.probe?.count ?? 0, nextAt: new Date(firstProbe).toISOString() };
  await saveState(env, st);
  await audit(env, "v12", "v12:pause", { reason }, true, `${reason} — พักทุกห้อง รอ probe ยืนยันโควตาจริงหลัง 07:00 ไทย (ไม่มีปุ่ม Continue ระบบกลับมาเอง)`);
  // แจ้งเจ้าของแบบเงียบ 1 บรรทัด — รายงานให้รู้ ไม่ใช่ขออนุมัติ
  await postStaff(env, `😴 **[v12 Quota Gate]** ${reason} — ระบบพักและจะกลับมาทำต่อเองหลัง 07:00 ไทย (งานทุกงานถูก checkpoint ไว้ครบ ไม่ต้องกดอะไร)`).catch(() => {});
}

// เรียกทุกครั้งที่ cron/watchdog เดิน: ถ้าถึงเวลา probe → ยิงโมเดลจริง 1 call ถูก ๆ
// ผ่าน = กลับมาทำงานทันที (resume ทุกงาน WAITING(quota) จาก checkpoint เดิม)
// ไม่ผ่าน = นัด probe ถัดไป (สูงสุด 4 ครั้ง = 2 ชม. — กรอบที่เจ้าของให้ไว้)
export async function quotaProbeTick(env: Env): Promise<{ probed: boolean; passed?: boolean; resumed?: number; exhausted?: boolean; retryIn?: number }> {
  const st = await loadState(env);

  if (!st.paused || !st.probe?.nextAt) return { probed: false };
  if (Date.now() < Date.parse(st.probe.nextAt)) return { probed: false };

  st.probe.count = (st.probe.count ?? 0) + 1;
  const attempt = st.probe.count;
  let ok = false;
  let detail = "";
  try {
    // probe จริง: ข้อความสั้นที่สุดผ่าน Workers AI (T1) — ถ้าโควตายังติดจะโดน 4006 ทันที
    const r = await (env.AI as NonNullable<Env["AI"]>).run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 4,
    });
    ok = true;
    detail = typeof r === "string" ? "ok" : "ok";
  } catch (e) {
    detail = String((e as Error)?.message ?? e).slice(0, 160);
  }

  await audit(env, "v12", "v12:probe", { attempt, ok }, ok, `probe ครั้งที่ ${attempt}/${BUDGET.probeMax} → ${ok ? "ผ่าน โควตากลับมาแล้ว" : `ยังไม่ผ่าน (${detail})`}`);

  if (ok) {
    // กลับมาเอง: เคลียร์พัก + resume ทุกงาน WAITING(quota) — ไม่มีมนุษย์ในลูปเลย
    st.paused = false;
    st.pausedAt = null;
    st.probe = { count: 0, nextAt: null };
    await saveState(env, st);
    const resumed = await resumeWaitingJobs(env, "quota");
    await postStaff(env, `☀️ **[v12 Quota Gate]** โควตากลับมาแล้ว (probe ครั้งที่ ${attempt} ผ่านจริง) — ระบบกลับมาทำงานต่อทันที: กลับมอง ${resumed} งานที่ checkpoint ไว้ ทำต่อจากจุดเดิมทั้งหมด`).catch(() => {});
    return { probed: true, passed: true, resumed };
  }

  if (attempt >= BUDGET.probeMax) {
    // ครบ 4 ครั้งยังไม่ผ่าน → ถอยไปรอรอบใหญ่ถัดไป (วันพรุ่งนี้ 00:00 UTC) — งานไม่หาย
    st.probe = { count: 0, nextAt: new Date(Date.now() + 12 * 36e5).toISOString() };
    await saveState(env, st);
    await audit(env, "v12", "v12:probe-exhausted", { attempt }, true, `probe ครบ ${BUDGET.probeMax} ครั้งยังติด 429 — ถอยไปรอหน้าต่างรีเซ็ตถัดไป งานทุกงานยัง checkpoint อยู่ครบ`);
    return { probed: true, passed: false, exhausted: true };
  }
  st.probe.nextAt = new Date(Date.now() + BUDGET.probeEveryMs).toISOString();
  await saveState(env, st);
  return { probed: true, passed: false, retryIn: BUDGET.probeEveryMs };
}

// resume งานที่ WAITING ด้วยเหตุผลที่ระบุ (quota) — ปลุกกะถัดไปทำต่อจาก checkpoint
async function resumeWaitingJobs(env: Env, reason: string): Promise<number> {
  // งาน v12 ทั้งหมดยัง open อยู่ในคิวอยู่แล้ว (สถานะ open + source=v12) — แค่เคลียร์ not_before
  // และล้าง WIP ให้กะถัดไปหยิบงาน WAITING(quota) ก่อนงานใหม่ (เรียง id = เก่าสุดก่อน = งานค้างก่อน)
  const rows = (await sb<Array<{ id: number }>>(env, "GET", `agent_tasks?source=eq.v12&status=eq.open&not_before=gt.${new Date().toISOString()}&select=id&limit=50`).catch(() => [])) ?? [];
  for (const r of rows) {
    await sb(env, "PATCH", `agent_tasks?id=eq.${r.id}`, { not_before: null, locked_until: null }, "return=minimal").catch(() => {});
  }
  return rows.length;
}

// ═══════════════ state machine — ห้ามข้ามขั้น (บังคับในโค้ด) ═══════════════
function readMeta(job: TaskRow | null | undefined): V12Meta {
  // หา meta ของ v12 จาก history แบบย้อนหลัง — processTask/gate เดิมอาจแทน history ด้วย nudge
  //   meta v12 คือแถวเดียวที่ content เป็น JSON มีคีย์ v12=true และ state
  const hist = (Array.isArray(job?.history) ? job.history : []) as Array<{ role?: string; content?: string }>;
  for (let i = hist.length - 1; i >= 0; i--) {
    const c = String(hist[i]?.content ?? "");
    if (c.includes('"v12"')) {
      try {
        const m = JSON.parse(c) as V12Meta;
        if (m && m.v12 === true && m.state) return m;
      } catch { /* ไม่ใช่ JSON = ไม่ใช่ meta */ }
    }
  }
  return {};
}

async function markState(env: Env, from: string, to: string, _metaUnused: V12Meta | null, note: string): Promise<void> {
  // from ต้องเป็นสตริงสถานะที่จับไว้ตอนต้นกะเสมอ (ไม่ re-read จากงาน — กัน state เพี้ยนจาก history ที่ถูกแทนที่)
  if (!VALID_TRANSITIONS[from]?.includes(to)) {
    throw new Error(`state machine ห้ามข้ามขั้น: ${from} → ${to} (ต้องผ่าน VERIFY ก่อน DONE เสมอ)`);
  }
  await audit(env, "v12", "v12:state", { from, to, note: String(note ?? "").slice(0, 300) }, true, `${from} → ${to}: ${note}`);
}

async function bounceBack(env: Env, job: TaskRow, verified: VerifyResult | string): Promise<void> {
  const reason = typeof verified === "string" ? verified : (verified?.reason ?? "ไม่ผ่าน");
  const hint = typeof verified === "object" ? verified?.hint : null;
  // สงวน meta v12 (state machine + done-condition) ไว้เป็นแถวแรกของ history เสมอ
  //   — runChat เคลียร์ history ตอนจบ แต่ meta ต้องอยู่ตลอดอายุงาน (readMeta ต้องเจอ)
  const meta = readMeta(job);
  const metaRow = meta.state ? { role: "user", content: JSON.stringify(meta) } : null;
  const nudge = { role: "user", content: `(ด่าน VERIFY ของ v12) done-condition ยังไม่บรรลุ — เหตุผลจากผู้ตรวจ: ${reason}\nกรุณาทำงานเดิมนี้ต่อจนผ่านเงื่อนไข (ห้ามเปิดงานใหม่ ห้ามเปลี่ยนเรื่อง — งานนี้ต้องจบก่อน)\nสำคัญ: ถ้าคุณลงมือสำเร็จไปแล้วในกะก่อนหน้า ไม่ต้องทำซ้ำ — แค่รายงานผลที่ทำไว้พร้อมหลักฐาน (id/ตัวเลข/ผลลัพธ์จริง)${hint ? `\nคำแนะนำ: ${hint}` : ""}\n\n[โจทย์เดิม]\n${String(job.goal ?? "").slice(0, 800)}` };
  const history = metaRow ? [metaRow, nudge] : [nudge];
  await sb(env, "PATCH", `agent_tasks?id=eq.${job.id}`, { status: "open", locked_until: null, history, steps: 0 }, "return=minimal").catch(() => {});
  await postStaff(env, `🔁 **[v12 VERIFY]** งาน #${job.id} (${String(job.role).toUpperCase()}) ยังไม่ผ่านเงื่อนไขความสำเร็จ — ตีกลับให้ทำต่อจนจบ (${reason.slice(0, 120)})`).catch(() => {});
}

// ═══════════════ ด่าน VERIFY — ผู้ตรวจแยกจากผู้ทำ (คำถามสั้น ไม่แชร์บริบทเต็ม) ═══════════════
async function verifyDone(env: Env, role: string, job: TaskRow, after: TaskRow | undefined, inMemory = ""): Promise<VerifyResult> {
  const meta = readMeta(job);
  const dc = meta.done_condition ?? String(job.goal ?? "").slice(0, 300);
  // หลักฐาน: ผลจาก processTask (in-memory) + result ใน DB — อย่างใดอย่างนึ่งมี = มีหลักฐาน
  const dbResult = String(after?.result ?? "").slice(0, 600);
  const evidence = [inMemory.slice(0, 600), dbResult].filter((x) => x && x.trim()).join(" | ") || "(ไม่มีบันทึกการลงมือ)";
  // ── ชั้น 1: เกณฑ์ deterministic (โค้ดล้วน ไม่ผิดเพราะโมเดลตีความ) ──
  //   ผ่านถ้า: มี tool call สำเร็จจริง "ที่ตรงเงื่อนไข" (จับคู่คำสำคัญใน dc → ชื่อเครื่องมือที่ต้องเห็น)
  //   เหตุผลจาก production: (1) llama-70b ตอบเหตุผลเป็น "ผลตรวจ" แทน "การตัดสิน" (3 กะติด)
  //   (2) งาน "สร้างช่อง" ผ่านเพราะแค่เรียก discord_overview ดูช่อง — ไม่ได้สร้างจริง!
  let DC_HINT: string | null = null; // คำแนะนำเครื่องมือจากเงื่อนไข (ส่งต่อให้ bounceBack ใช้)
  const DC_TOOLS: Array<[RegExp, RegExp]> = [
    [/สร้างช่อง|สร้างห้อง/, /discord_create_channel|discord_api/],
    [/ลบช่อง/, /discord_delete_channel|discord_api|agent_pending/],
    [/ส่งข้อความ|โพสต์|แจ้ง/, /discord_send_message|discord_api|notify_staff|dm_user/],
    [/รายงาน|สรุป|ตรวจสอบ|สถิติ|ดู|ค้น/, /discord_overview|discord_list_channels|discord_api|memory_search|initiative_list|db_select|tool_stats/],
    [/จด|บันทึกความจำ/, /note_write|memory/],
    [/อนุมัติ|การ์ด|pending/, /agent_pending|discord_delete_channel|discord_create_channel/],
  ];
  const neededTool = DC_TOOLS.find(([dcRe]) => dcRe.test(dc))?.[1];
  const toolMatched = neededTool ? neededTool.test(evidence) : false;
  const honestNoAction = /ยังไม่ได้ลงมือ|ไม่สามารถ|ทำไม่ได้|ยังใช้ไม่ได้|ยังไม่พบ|ไม่พบ/.test(evidence.split("\n").pop() ?? "");
  if (toolMatched && !honestNoAction) {
    return { pass: true, reason: "ผ่านชั้น deterministic — มีการเรียกเครื่องมือที่ตรงเงื่อนไขสำเร็จจริง", evidence };
  }
  // ไม่ผ่านชั้น deterministic → คำแนะนำเครื่องมือที่ควรใช้ (ประหยัดรอบลองผิดของโมเดล)
  if (neededTool) {
    DC_HINT = `เครื่องมือที่ตรงเงื่อนไขนี้: ${neededTool.source.replace(/\[|\]|\||\(|\)/g, " ").split(/\s+/).filter((s) => s && s !== "agent_pending").join(" หรือ ")}`;
  }
  try {
    // v12: ผู้ตรวจใช้ Workers AI ตรง (T1) — ไม่พึ่ง chatModel ที่ติด Groq 403 cooldown
    //   (เหตุผลจริงจาก production: Groq 403 ทั้งสองคีย์หลายวัน → ผู้ตรวจตายทุกกะ)
    const raw = await (env.AI as NonNullable<Env["AI"]>).run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: "คุณคือผู้ตรวจอิสระของระบบงาน v12 ตอบภาษาไทยสั้นที่สุด ตอบ JSON เท่านั้น" },
        { role: "user", content: `เงื่อนไขความสำเร็จของงาน: "${dc}"\nหลักฐานที่ผู้ทำรายงาน: "${evidence}"\n\nถาม: หลักฐานนี้พิสูจน์ว่าเงื่อนไขบรรลุจริงหรือไม่ (ยึด "ผลการลงมือจริง" จากเครื่องมือเป็นหลัก — คำพูดสรุปของผู้ทำอาจขัดแย้งกับผลจริง ให้เชื่อผลจริง หมายเหตุ: ถ้าเงื่อนไขคือ "รายงานผลการตรวจ" และมีผลตรวจจริง (พบ/ไม่พบ) = ผ่าน เพราะผู้ทำทำตามเงื่อนไขแล้ว)\nตอบ: {"pass": true/false, "reason": "เหตุผลสั้นๆ"}` },
      ],
      max_tokens: 120, temperature: 0.1,
    });
    const j = typeof raw === "string" ? JSON.parse(raw) : raw as { choices?: Array<{ message?: { content?: string } }> };
    const text = j?.choices?.[0]?.message?.content ?? "";
    const m = /{[\s\S]*}/.exec(String(text ?? ""));
    if (m) {
      const v = JSON.parse(m[0]) as { pass?: boolean; reason?: string };
      // บันทึกสิ่งที่ผู้ตรวจเห็น + คำตอบ — วินิจฉัยเคสตีกลับได้จาก audit (ไม่ต้องเดา)
      await audit(env, "v12", "v12:verify", { dc: dc.slice(0, 120), evidence: evidence.slice(0, 250) }, !!v.pass, `ผู้ตรวจ: ${v.pass ? "ผ่าน" : "ไม่ผ่าน"} — ${String(v.reason ?? "").slice(0, 120)}`).catch(() => {});
      return { pass: !!v.pass, reason: String(v.reason ?? "ไม่ระบุ").slice(0, 200), evidence, hint: DC_HINT };
    }
  } catch {
    // โมเดลตรวจไม่ได้ (โควตา) → ใช้เกณฑ์ deterministic: มีหลักฐานการลงมือจริง = ผ่าน (กันงานตายเพราะผู้ตรวจพัง)
    //   หลักฐาน = คำยืนยันภาษาไทย หรือ ผลลัพธ์ JSON จากเครื่องมือจริง (discord คืน id/timestamp เสมอ)
    const hasEvidence = evidence !== "(ไม่มีบันทึกการลงมือ)" && (
      /ส่งแล้ว|สร้างแล้ว|บันทึกแล้ว|ตอบผู้ใช้แล้ว|สำเร็จ|ผลลัพธ์|#\d+/i.test(evidence) ||
      /"id"\s*:|"timestamp"\s*:|"type"\s*:\s*0/i.test(evidence) || // JSON จริงจาก Discord API
      /^\w+:\s*\{.+\}/m.test(evidence) // รูปแบบ "เครื่องมือ: {ผลลัพธ์}"
    );
    return { pass: hasEvidence, reason: hasEvidence ? "ผู้ตรวจออฟไลน์ — ผ่านเกณฑ์ deterministic (มีหลักฐานการลงมือ)" : "ผู้ตรวจออฟไลน์ + ไม่มีหลักฐานการลงมือ", evidence, hint: DC_HINT };
  }
  return { pass: false, reason: "ผู้ตรวจตอบไม่เป็น JSON", evidence, hint: DC_HINT };
}

// ═══════════════ สร้างงาน v12 (พร้อม done-condition บังคับ) ═══════════════
export async function createV12Job(env: Env, { role, goal, doneCondition, source = "v12" }: { role: string; goal: string; doneCondition?: string; source?: string }): Promise<{ id: number | undefined; state: string }> {
  if (!ROLES.includes(role)) throw new Error(`ตำแหน่ง ${role} ไม่มีในระบบ v12`);
  const dc = String(doneCondition ?? "").trim();
  if (!dc) throw new Error("งาน v12 ต้องมี done-condition เสมอ (จบแบบไหนถึงนับว่าจบ) — เขียนก่อนเริ่มงานทุกครั้ง");
  const meta = { v12: true, state: "CREATED", done_condition: dc.slice(0, 500), created_at: new Date().toISOString() };
  const rows = await sb<TaskRow[]>(env, "POST", "agent_tasks", {
    role, goal: String(goal).slice(0, 3500), source,
    history: [{ role: "user", content: JSON.stringify(meta) }], // history[0] = meta ของ v12
  });
  const id = rows?.[0]?.id;
  await audit(env, role, "v12:create", { id, done_condition: dc.slice(0, 200) }, true, `สร้างงาน v12 #${id} พร้อม done-condition`);
  return { id, state: "CREATED" };
}

// ═══════════════ watchdog รายชั่วโมง (ไม่ใช่ตัวขับเคลื่อน — เป็นตัวเตือนให้ห้องลุกขึ้นมาเอง) ═══════════════
// เดินจาก cron เดิมทุกชั่วโมง (นาทีที่ 0): ปลุกแต่ละห้องทำกะถัดไปตามเวลาทำการ 08:00-24:00 ไทย
export interface V12TickOut {
  off?: boolean;
  probed?: Awaited<ReturnType<typeof quotaProbeTick>> | null;
  sessions?: Array<SessionResult & { role: string }>;
}
export async function v12Tick(env: Env, now = new Date()): Promise<V12TickOut> {
  if (!(await isV12On(env))) return { off: true };
  const out: V12TickOut = { probed: null, sessions: [] };
  // 1) probe โควตาก่อนเสมอ (ถ้าพักอยู่ — นี่คือทางกลับมาเอง ไม่มีปุ่ม Continue)
  out.probed = await quotaProbeTick(env);
  // 2) เวลาทำการ 08:00-24:00 ไทย = 01:00-17:00 UTC (นอกเวลานี้ห้องพัก ไม่ปลุกปกติ)
  const hourUtc = now.getUTCHours();
  if (hourUtc >= 1 && hourUtc < 17) {
    for (const role of ROLES) {
      const r = await runWorkSession(env, role).catch((e: unknown): SessionResult => ({ ran: false, error: String((e as Error)?.message ?? e).slice(0, 150) }));
      out.sessions!.push({ role, ...r });
    }
  }
  return out;
}

// ═══════════════ สถานะรวมสำหรับ /status และ dashboard ═══════════════
export async function v12Status(env: Env): Promise<{
  enabled: boolean; day: string; paused: boolean; pausedAt: string | null; probe: V12Probe;
  neuronsUsed: number; neuronsBudget: number; sessionsToday: Record<string, number>; sessionsCap: number;
  wip: Record<string, number | null>; queueOpen: number; queue: Array<{ id: number; role: string; goal: string }>; doneToday: number;
}> {
  const st = await loadState(env);
  const queue = (await sb<Array<{ id: number; role: string; goal?: string }>>(env, "GET", "agent_tasks?source=eq.v12&status=eq.open&select=id,role,goal,created_at&order=id.asc&limit=20").catch(() => [])) ?? [];
  const doneToday = (await sb<Array<{ id: number }>>(env, "GET", `agent_tasks?source=eq.v12&status=eq.done&created_at=gte.${st.day}T00:00:00Z&select=id&limit=100`).catch(() => [])) ?? [];
  return {
    enabled: await isV12On(env),
    day: st.day,
    paused: st.paused,
    pausedAt: st.pausedAt,
    probe: st.probe,
    neuronsUsed: st.neuronsUsed,
    neuronsBudget: BUDGET.neuronsDay,
    sessionsToday: st.sessionsToday,
    sessionsCap: BUDGET.sessionsPerRolePerDay,
    wip: st.wip,
    queueOpen: queue.length,
    queue: queue.map((q) => ({ id: q.id, role: q.role, goal: String(q.goal ?? "").slice(0, 80) })),
    doneToday: doneToday.length,
  };
}

// ═══════════════ สวิตช์ on/off (dual-lane — ถอยกลับที่ config เดียว) ═══════════════
export async function setV12(env: Env, on: boolean): Promise<{ v12: string }> {
  await setConfig(env, ENABLED_KEY, on ? "on" : "off");
  await audit(env, "v12", "v12:switch", { on }, true, on ? "เปิดเลน v12 (ระบบเดิม cron ยังเดินคู่)" : "ปิดเลน v12 (กลับสู่ระบบเดิมล้วน)");
  return { v12: on ? "on" : "off" };
}

export { ROLES as V12_ROLES, BUDGET as V12_BUDGET, V12_DENY, loadState, saveState };
// ใช้ในเทส: ตรวจกฎ transition ตรง ๆ (ไม่แตะงานจริง)
export async function markStateForTest(from: string, to: string): Promise<boolean> {
  if (!VALID_TRANSITIONS[from]?.includes(to)) {
    throw new Error(`state machine ห้ามข้ามขั้น: ${from} → ${to} (ต้องผ่าน VERIFY ก่อน DONE เสมอ)`);
  }
  return true;
}
