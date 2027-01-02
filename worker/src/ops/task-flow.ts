// worker/src/ops/task-flow.ts — v20.2 Phase 2: AgentTaskFlow (Cloudflare Workflows)
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v20 บท 6 + ADR-1/5): งาน agent ที่มีขั้นตอนชัด (โดยเฉพาะงานแผน)
//   ต้อง "ทำต่อจากที่ตาย" ได้จริง — เดิมงาน tool-loop ยาวตายที่ 50 subrequest/invocation
//   หรือถูก waitUntil ฆ่าที่ ~30 วิ แล้วต้องเริ่มใหม่จากข้อความต้นทาง (v20.1f ต้องใช้
//   กลไก retry 1/3/10 นาทีไล่ทำทีละเศษ) — ที่นี่วิ่งบน Workflows ของ Cloudflare:
//   · แต่ละ slice = step.do หนึ่งก้อน (งบ 45 วิ + subrequest สด 50 ลูกต่อ slice)
//   · slice ตายกลางทาง → engine เดินต่อจาก step ล่าสุดเอง (checkpoint อยู่ที่
//     task.history ซึ่ง runChat เขียนทุกรอบตั้งแต่ v20.2 — context ไม่หาย)
//   · step ห้าม throw เด็ดขาด (throw = instance errored ไม่มีใครปลุก) — ทุกอย่าง
//     normalize เป็นผลลัพธ์ แล้วตัดสินใจที่ตัว orchestration
//   · ทุกผลลัพธ์ที่ "มีคนดูแลต่อแล้ว" (คิวรอโควตา / รอเพื่อนร่วมทีม / retry ถูกจัดแล้ว)
//     = workflow ถอนตัวอย่างสง่างาม (give-up: ล้าง marker คืนงานให้ระบบเดิม)
// ฟรี tier: 3,000 steps/วัน — งานแผน ~10-20 steps · จำกัด maxSlices + งบรายวันที่ registry
// ═══════════════════════════════════════════════════════════════════════════
import type { Env } from "../types/core.js";

type WFEvent<T> = Readonly<{ payload: T; instanceId: string; timestamp: Date }>;
interface WFStep {
  do: (name: string, fn: () => Promise<unknown>, options?: unknown) => Promise<unknown>;
  sleep: (name: string, duration: string | number) => Promise<void>;
}

export interface AgentTaskFlowParams {
  taskId: number;
  plan?: { date: string; slotTime: string };
  maxSlices?: number;
}

interface SliceOutcome {
  ok: boolean;
  res?: Record<string, unknown> | null;
  error?: string;
}

const SLICE_BUDGET_MS = 45e3;          // งบต่อ slice (สั้นกว่าคิว 90 วิ — เผื่อ subrequest)
const MAX_BUSY_RETRIES = 2;            // เจอ busy (คนอื่นถือ lock) → งีบแล้วลองใหม่ได้ 2 ครั้ง
const MAX_FAIL_STREAK = 2;             // slice พังติดกัน → ยอมแพ้ คืนงานให้ระบบเดิม

// test seam: ชุดทดสอบแทน processTask ด้วยของปลอมได้ (production ใช้ของจริงเสมอ)
type ProcessTaskFn = (env: unknown, taskId: number, opts: unknown) => Promise<unknown>;
let _loadProcessTask: () => Promise<ProcessTaskFn> = async () => {
  const m = await import("../conversation/loop.js");
  return m.processTask as ProcessTaskFn;
};
export function _setProcessTaskForTest(fn: ProcessTaskFn | null): void {
  _loadProcessTask = fn
    ? async () => fn
    : (async () => { const m = await import("../conversation/loop.js"); return m.processTask as ProcessTaskFn; });
}

export class AgentTaskFlow {
  env: Env;
  constructor(_ctx: unknown, env: Env) {
    this.env = env;
  }

  /** อ่านสถานะงานจริงจาก DB — ใช้ตัดสินว่า slice ก่อนหน้าจบงานไปแล้วหรือยัง */
  private async taskStatus(taskId: number): Promise<{ status: string; notBefore: number }> {
    try {
      const { sb } = await import("../data/store.ts");
      const rows = (await sb<Array<{ status?: string; not_before?: string | null }>>(this.env, "GET",
        `agent_tasks?id=eq.${taskId}&select=status,not_before&limit=1`)) ?? [];
      const r = rows?.[0];
      const nb = r?.not_before ? Date.parse(r.not_before) : NaN;
      return { status: String(r?.status ?? "unknown"), notBefore: Number.isFinite(nb) ? nb : 0 };
    } catch { return { status: "unknown", notBefore: 0 }; }
  }

  async run(event: WFEvent<AgentTaskFlowParams>, step: WFStep): Promise<unknown> {
    const p = event.payload ?? ({} as AgentTaskFlowParams);
    const taskId = Number(p.taskId);
    if (!Number.isFinite(taskId) || taskId <= 0) return { error: "bad-payload" };
    const maxSlices = Math.min(Math.max(Number(p.maxSlices) || 16, 1), 24);
    let busyRetries = 0;
    let failStreak = 0;

    for (let i = 0; i < maxSlices; i++) {
      // ── slice: ห้าม throw — ทุกความผิดพลาด normalize เป็นผลลัพธ์ ──
      const r = (await step.do(`slice-${i}`, async (): Promise<SliceOutcome> => {
        try {
          const processTask = await _loadProcessTask();
          const res = await processTask(this.env, taskId, { budgetMs: SLICE_BUDGET_MS });
          return { ok: true, res: (res ?? null) as Record<string, unknown> | null };
        } catch (e) {
          return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) };
        }
      })) as SliceOutcome;

      if (!r?.ok) {
        failStreak++;
        if (failStreak >= MAX_FAIL_STREAK) return await this.giveUp(step, taskId, `slice พังติดกัน ${failStreak} ครั้ง: ${r?.error ?? "?"}`);
        await step.sleep(`recover-${failStreak}`, 30); // งีบ 30 วิแล้ว slice ถัดไปลองใหม่
        continue;
      }
      failStreak = 0;

      const res = r.res ?? {};
      // ── จบจริง: processTask คืน done (คำตอบส่งแล้วผ่าน outbox ภายใน finishTask) ──
      if (res.done === true) return await this.finalize(step, taskId, p);
      // ── งานถูก "จัดการต่อโดยกลไกเดิม" แล้ว: คิวรอโควตา / รอเพื่อนร่วมทีม / งบเลื่อน 2 ชม.
      //    processTask ตั้ง not_before + ส่งคิว/ปลุกให้เองแล้ว — workflow ต้องถอนตัว ห้ามไล slice ต่อ
      if (res.queued_for_reset === true || res.deferred === true || res.waiting === true) {
        return await this.giveUp(step, taskId,
          `งานถูก${res.queued_for_reset ? "จัดคิวรอโควตารีเซ็ต" : res.deferred ? "เลื่อนเพราะงบงานอัตโนมัติ" : "พักรอเพื่อนร่วมทีม"} — คิว/DO เป็นเจ้าของต่อ`);
      }
      // ── มีคนถือ lock อยู่ (แย่งกับคิวชั่วคราว) — ถ้างานจบไปแล้วให้ finalize เลย ──
      if (res.busy === true) {
        const st = await this.taskStatus(taskId);
        if (st.status === "done" || st.status === "failed") return await this.finalize(step, taskId, p);
        if (++busyRetries > MAX_BUSY_RETRIES) return await this.giveUp(step, taskId, "งานถูกคนอื่นถือ lock ต่อเนื่อง");
        await step.sleep(`busy-${busyRetries}`, 60);
        continue;
      }
      // ── ไม่มีผลลัพธ์ชัด (งบ slice หมดกลางทาง / bounce / retry ถูกจัดแล้ว) — ดูงานจริง ──
      const st = await this.taskStatus(taskId);
      if (st.status === "done" || st.status === "failed") return await this.finalize(step, taskId, p);
      // not_before ในอนาคต = มีคนจัดคิวปลุกแล้ว (scheduleRetry / defer) — คืนงานให้เจ้าของเดิม
      if (st.notBefore > Date.now() + 30e3) {
        return await this.giveUp(step, taskId, `งานถูกจัดเวลาทำต่อแล้ว (not_before อนาคต) — status=${st.status}`);
      }
      if (i < maxSlices - 1) continue; // งบหมดกลางทาง (context เช็คพอยต์แล้ว) → slice ถัดไปทำต่อทันที
      return await this.giveUp(step, taskId, `ครบ ${maxSlices} slice งานยังไม่จบ (status=${st.status})`);
    }
    return await this.giveUp(step, taskId, `ครบ ${maxSlices} slice`);
  }

  /** ปิดงานแผน + ตรวจ acceptance + ล้าง marker (มีเฉพาะงานแผน — งานทั่วไปแค่ล้าง marker) */
  private async finalize(step: WFStep, taskId: number, p: AgentTaskFlowParams): Promise<unknown> {
    await step.do("finalize", async () => {
      try {
        const { finalizePlanTask, clearWfMarker } = await import("./acceptance.ts");
        if (p.plan?.date && p.plan?.slotTime) {
          const r = await finalizePlanTask(this.env, { taskId, plan: p.plan });
          return { finalized: true, status: r.status, acceptance: r.acceptance.passed };
        }
        await clearWfMarker(this.env, taskId).catch(() => {});
        return { finalized: true };
      } catch (e) {
        // finalize พัง (เช่น DB ล่ม) ไม่ทำให้งานหาย — คิว/cron ยังเก็บกวาดแผนเองได้
        return { finalized: false, error: String((e as Error)?.message ?? e).slice(0, 200) };
      }
    });
    return { done: true, taskId };
  }

  /** ถอนตัวอย่างสง่างาม: ล้าง marker คืนงานให้ DO/คิวเดิม + จดเหตุผล */
  private async giveUp(step: WFStep, taskId: number, reason: string): Promise<unknown> {
    await step.do("give-up", async () => {
      try {
        const { clearWfMarker } = await import("./acceptance.ts");
        await clearWfMarker(this.env, taskId).catch(() => {});
        const { audit } = await import("../data/store.ts");
        await audit(this.env, "system", "v20:wf_gave_up", { task_id: taskId, reason: reason.slice(0, 200) }, true,
          `workflow คืนงาน #${taskId} ให้ระบบเดิม: ${reason.slice(0, 160)}`).catch(() => {});
      } catch { /* ทำได้สุดคือนี้ — marker มี TTL 2 ชม. อยู่แล้ว */ }
      return "ok";
    });
    return { done: false, gave_up: true, taskId, reason };
  }
}
