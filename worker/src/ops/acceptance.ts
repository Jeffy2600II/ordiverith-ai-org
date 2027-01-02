// worker/src/ops/acceptance.ts — v20.2 Phase 2: ปิดงานแผนแบบตรวจ acceptance ได้
// ═══════════════════════════════════════════════════════════════════════════
// เกณฑ์ผ่านของเฟส 2 (รายงาน v20 บท 8): "งานแผนมีผลงานและตรวจ acceptance ได้"
// เดิม: ปิด session ตามสถานะ task อย่างเดียว (done/failed) ไม่มีการตรวจว่า "ผลงาน
//   ตรงเงื่อนไขความสำเร็จของแผนหรือไม่" — งาน NOOP/ตอบเปล่าก็นับเป็น done
// ใหม่: finalizePlanTask = จุดรวมศูนย์ปิดงานแผน (เรียกจากทุกเส้นทาง: คิว / inline /
//   workflow finalize) ทำ 4 อย่างเสมอ:
//   1) อัปเดตสถานะ session ในแผน (เดิม) + 2) ประเมิน acceptance แบบ deterministic
//   (มีหลักฐานการลงมือจริง: สถานะ done + ผลงานไม่ว่าง + ไม่ใช่ NOOP) จด audit
//   v20:acceptance + 3) progress note ให้ session ถัดไป + ความจำ procedural (เดิม
//   กระจายอยู่ใน planner.js) + 4) ล้าง marker ของ workflow
// หมายเหตุ: การประเมินเชิงภาษาของ done_condition (LLM-judge) คือเฟส 3 — ที่นี่
//   วางรางข้อมูลให้พร้อมตรวจก่อน (evidence บันทึกครบทุกครั้ง)
// ═══════════════════════════════════════════════════════════════════════════
import { sb, getConfig, setConfig, audit } from "../data/store.ts";
import type { Env, TaskRow } from "../types/core.js";

export interface PlanRef { date: string; slotTime: string }
export interface AcceptanceVerdict {
  passed: boolean;
  evidence: { steps: number; result_head: string; noop: boolean; has_result: boolean };
}

// ── workflow marker: ป้องกัน "สองคนขับงานเดียว" (คิว + workflow พร้อมกัน) ──
// อายุ marker เกิน 2 ชม. = workflow ตาย/หมด slice แล้ว → คิวเดิมรับไปต่อได้
const WF_MARKER_TTL_MS = 2 * 3600e3;

export function wfMarkerKey(taskId: number | string): string {
  return `wf:task:${taskId}`;
}

export async function setWfMarker(env: Env, taskId: number | string, instanceId: string): Promise<void> {
  await setConfig(env, wfMarkerKey(taskId), { iid: instanceId, at: new Date().toISOString() }).catch(() => {});
}

export async function clearWfMarker(env: Env, taskId: number | string): Promise<void> {
  try {
    await sb(env, "DELETE", `agent_config?key=eq.${encodeURIComponent(wfMarkerKey(taskId))}`, undefined, "return=minimal");
  } catch { /* ล้างไม่ได้ = TTL จะจัดการเอง */ }
}

export function wfMarkerActive(cfg: Record<string, unknown>, taskId: number | string): boolean {
  const m = cfg[wfMarkerKey(taskId)] as { at?: string } | undefined;
  if (!m || typeof m !== "object" || !m.at) return false;
  const age = Date.now() - Date.parse(m.at);
  return Number.isFinite(age) && age < WF_MARKER_TTL_MS;
}

/** ตัดงานที่ workflow กำลังขับทิ้งจากรายการ dispatch (mutate array) + เก็บกวาด marker หมดอายุ */
export async function filterWorkflowDriven(env: Env, open: Array<{ id: number | string }>): Promise<number> {
  const cfg = (await getConfig(env).catch(() => ({}))) as Record<string, unknown>;
  let removed = 0;
  for (let i = open.length - 1; i >= 0; i--) {
    const id = open[i]?.id;
    if (id == null) continue;
    const m = cfg[wfMarkerKey(id)] as { at?: string } | undefined;
    if (!m || typeof m !== "object" || !m.at) continue;
    const age = Date.now() - Date.parse(m.at);
    if (age < WF_MARKER_TTL_MS) {
      open.splice(i, 1);
      removed++;
    } else {
      await clearWfMarker(env, id).catch(() => {}); // หมดอายุ → ล้าง ให้คิวรับต่อได้
    }
  }
  return removed;
}

// ── ประเมินผลงานของงานแผนแบบ deterministic (เฟส 2 — LLM-judge ไว้เฟส 3) ──
export function evaluateAcceptance(task: Partial<TaskRow> | null | undefined): AcceptanceVerdict {
  const status = String(task?.status ?? "");
  const result = String(task?.result ?? "");
  const steps = Number(task?.steps ?? 0);
  const noop = result.trim().toUpperCase().startsWith("NOOP") || !result.trim();
  const hasResult = result.trim().length > 0;
  // ผ่าน = งานจบ done + มีผลงานจริงเก็บไว้ + ไม่ใช่คำตอบเปล่า/NOOP
  // (steps>0 = เคยลงมือผ่านเครื่องมืออย่างน้อยหนึ่งรอบ — ยืนยันจากตัวนับของระบบเอง)
  const passed = status === "done" && hasResult && !noop;
  return {
    passed,
    evidence: {
      steps,
      result_head: result.replace(/\s+/g, " ").slice(0, 140),
      noop: noop && hasResult, // NOOP ชัดเจน (ว่างเปล่า = has_result=false)
      has_result: hasResult,
    },
  };
}

/** ปิดงานแผน (เรียกจากคิว / inline / workflow finalize — ทุกเส้นทางจุดเดียวกัน) */
export async function finalizePlanTask(env: Env, { taskId, plan }: { taskId: number | string; plan: PlanRef }): Promise<{ status: string; acceptance: AcceptanceVerdict }> {
  const row = ((await sb<Partial<TaskRow>[]>(env, "GET",
    `agent_tasks?id=eq.${taskId}&select=id,role,source,status,result,steps&limit=1`).catch(() => [])) ?? [])?.[0] ?? null;
  const status = String(row?.status ?? "failed") === "done" ? "done" : "failed";
  const acc = evaluateAcceptance(row);
  const summaryHead = String(row?.result ?? "").replace(/\s+/g, " ").slice(0, 400);

  // 1) อัปเดตสถานะ session ในแผน (+ ตรา acceptance ให้เห็นที่ผล session เลย)
  try {
    const { setPlanStatusBySlot } = await import("../org/planner.js");
    await setPlanStatusBySlot(env, plan.date, plan.slotTime, status,
      `${acc.passed ? "✅ ผ่านเงื่อนไข" : "❌ ยังไม่ผ่านเงื่อนไข"} · ${summaryHead}`);
  } catch { /* แผนอัปเดตไม่ได้ = ไม่กระทบงานหลัก (ตามพฤติกรรมเดิม) */ }

  // 2) จด acceptance ลง audit — หลักฐาน "ตรวจได้" ของเฟส 2
  await audit(env, String(row?.role ?? "system"), "v20:acceptance",
    { task_id: Number(taskId), plan_date: plan.date, slot: plan.slotTime, status, passed: acc.passed, evidence: acc.evidence },
    acc.passed,
    `session ${plan.slotTime} ${status} · acceptance ${acc.passed ? "ผ่าน" : "ไม่ผ่าน"} (steps=${acc.evidence.steps}, has_result=${acc.evidence.has_result})`).catch(() => {});

  // 3) progress note ให้ session ถัดไป + ความจำ procedural (ย้ายมาจาก planner.js ให้ทุกเส้นทางได้ประโยชน์)
  try {
    await setConfig(env, `plan_progress_${plan.date}`, JSON.stringify({
      slot: plan.slotTime, role: row?.role ?? "system", status, acceptance: acc.passed ? "pass" : "fail",
      summary: summaryHead.slice(0, 400), updatedAt: new Date().toISOString(),
    })).catch(() => {});
    const { rememberTier } = await import("../memory/memory.js");
    // (rememberTier เป็น JS ที่ destructuring หลวม — TS เข้มกว่า จึง cast ให้พ้นหู)
    await rememberTier(env, {
      tier: "procedural", scope: "team", role: String(row?.role ?? "system"),
      text: `แผน ${plan.date} session ${plan.slotTime} (${row?.role ?? "?"}) ผล=${status} acceptance=${acc.passed ? "ผ่าน" : "ไม่ผ่าน"}: ${summaryHead.slice(0, 220)}`,
      importance: acc.passed ? 3 : 4,
    } as unknown as Parameters<typeof rememberTier>[1]).catch(() => {});
  } catch { /* ไม่กระทบงานหลัก */ }

  // 4) คืนงานให้ระบบเดิม (marker ล้าง — คิว/DO ทำงานต่อได้เต็มที่)
  await clearWfMarker(env, taskId).catch(() => {});

  return { status, acceptance: acc };
}
