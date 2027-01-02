// worker/src/ops/workflow-registry.ts — v20.2 Phase 2: ทะเบียน workflow + ตัวส่งงาน
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (ADR-1 workflow-first + กติกา rollback ของแผนเฟส 2): การส่งงานเข้า
//   Cloudflare Workflows ต้อง (1) เปิดด้วย flag ใน config — ปิดแล้วกลับไปคิวเดิม
//   ได้ทันทีโดยไม่ต้อง deploy ใหม่ (2) idempotent — instance id กำหนดจาก task id
//   ส่งซ้ำไม่เกิด instance ใหม่ (3) มีงบรายวันกันเผา steps ฟรี 3,000/วัน
// โครงสร้าง: ทะเบียนอยู่ที่นี่ ตัวจัดส่ง (dispatchAgentTask) เป็นจุดเข้าเดียว —
//   planner เรียกก่อนส่งเข้าคิวเสมอ ถ้าไม่ dispatched ก็ไหลไปทางเดิมเอง
// ═══════════════════════════════════════════════════════════════════════════
import { getConfig, setConfig, audit } from "../data/store.ts";
import type { Env } from "../types/core.js";

export const WORKFLOW_MODE_KEY = "workflow_mode";
/** งบรายวัน: จำกัดจำนวน instance ใหม่ต่อวัน (งานแผน ~5-8 วัน ปกติใช้ไม่ถึง 10) */
export const WF_DAILY_CAP = 40;

export interface WorkflowDef { binding: keyof Env; className: string }
export const WORKFLOW_REGISTRY: Record<string, WorkflowDef> = {
  agentTask: { binding: "AGENT_FLOW", className: "AgentTaskFlow" },
  maintenance: { binding: "MAINT_FLOW", className: "MaintenanceFlow" },
};

export interface DispatchResult {
  dispatched: boolean;
  id?: string;
  reason?: string;
}

function flowBinding(env: Env): { create: (opts: { id?: string; params?: unknown }) => Promise<unknown> } | null {
  const f = env.AGENT_FLOW as unknown as { create?: (opts: unknown) => Promise<unknown> } | undefined;
  return f && typeof f.create === "function" ? (f as { create: (opts: { id?: string; params?: unknown }) => Promise<unknown> }) : null;
}

/**
 * ส่งงานเข้า AgentTaskFlow — เป็น "ลูกศรชี้ทาง" ให้ผู้เรียกตัดสินใจ:
 *   dispatched=true → workflow รับผิดชอบงานนี้แล้ว (อย่าส่งเข้าคิวซ้ำ)
 *   dispatched=false → ไหลไปทางเดิม (คิว/inline) พร้อมเหตุผล
 */
export async function dispatchAgentTask(env: Env, { taskId, plan }: { taskId: number | string; plan?: { date: string; slotTime: string } }): Promise<DispatchResult> {
  const tid = Number(taskId);
  if (!Number.isFinite(tid) || tid <= 0) return { dispatched: false, reason: "bad-task-id" };
  try {
    const cfg = (await getConfig(env).catch(() => ({}))) as Record<string, unknown>;
    if (String(cfg[WORKFLOW_MODE_KEY] ?? "off") !== "on") return { dispatched: false, reason: "flag-off" };
    const flow = flowBinding(env);
    if (!flow) return { dispatched: false, reason: "no-binding" };
    // งบรายวัน (นับเฉพาะที่ส่งสำเร็จ — already-exists ไม่นับ)
    const dayKey = `wf_dispatched_${new Date().toISOString().slice(0, 10)}`;
    if (Number(cfg[dayKey]) >= WF_DAILY_CAP) return { dispatched: false, reason: `daily-cap ${WF_DAILY_CAP}` };
    const id = `at-${tid}`; // deterministic: งานหนึ่ง = instance เดียวตลอดกาล
    try {
      await flow.create({ id, params: { taskId: tid, plan } });
    } catch (e) {
      const s = String((e as Error)?.message ?? e);
      // id ซ้ำ = เคยส่งแล้ว (เช่น dispatch สองรอบใน tick เดียว) — ถือว่าสำเร็จ
      if (/already exist|duplicate|409|1005[0-9]/i.test(s)) return { dispatched: true, id, reason: "already-exists" };
      return { dispatched: false, reason: `create-failed: ${s.slice(0, 120)}` };
    }
    await setConfig(env, dayKey, (Number(cfg[dayKey]) || 0) + 1).catch(() => {});
    const { setWfMarker } = await import("./acceptance.ts");
    await setWfMarker(env, tid, id).catch(() => {});
    await audit(env, "system", "v20:wf_dispatched", { task_id: tid, instance: id, plan: plan ?? null }, true,
      `ส่งงาน #${tid} เข้า workflow ${id}${plan ? ` (แผน ${plan.date} ${plan.slotTime})` : ""}`).catch(() => {});
    return { dispatched: true, id };
  } catch (e) {
    return { dispatched: false, reason: `dispatch-error: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}

/** สถิติ workflow สำหรับ SLO/แดชบอร์ด */
export async function workflowStats(env: Env): Promise<{ mode: string; dispatchedToday: number }> {
  const cfg = (await getConfig(env).catch(() => ({}))) as Record<string, unknown>;
  const dayKey = `wf_dispatched_${new Date().toISOString().slice(0, 10)}`;
  return { mode: String(cfg[WORKFLOW_MODE_KEY] ?? "off"), dispatchedToday: Number(cfg[dayKey]) || 0 };
}
