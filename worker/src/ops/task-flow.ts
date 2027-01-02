// worker/src/ops/task-flow.ts — v20.2 Phase 2: AgentTaskFlow (Cloudflare Workflows)
// ═══════════════════════════════════════════════════════════════════════════
// เรียนรู้จาก production จริง (2 ม.ค.): คลาส Workflow "ต้อง" extends WorkflowEntrypoint
//   — MaintenanceFlow แบบ plain class ของ v19 create() สำเร็จแต่ instance errored
//   ทุกตัว ("refers to a Durable Object class") = งานบ้านกลางคืนไม่เคยรันเลย 4 วัน
//   (กลั่นความจำ + สำรองสมอง) โดย fallback ไม่ทำงานเพราะ create() "สำเร็จ"
// โครงสร้าง: คลาสนี้เป็นเปลือกบาง — logic ทั้งหมดอยู่ที่ task-flow-logic.ts
//   (แยกไว้ให้ทดสอบใน Node ได้ ไม่ต้องแตะ "cloudflare:workflows" ที่รันได้เฉพาะบน CF)
// ฟรี tier: 3,000 steps/วัน — งานแผน ~10-20 steps · จำกัด maxSlices + งบรายวันที่ registry
// ═══════════════════════════════════════════════════════════════════════════
import { WorkflowEntrypoint } from "cloudflare:workflows";
import type { Env } from "../types/core.js";
import { runAgentTaskFlow, type WFStep, type AgentTaskFlowParams } from "./task-flow-logic.js";

type WFEvent<T> = Readonly<{ payload: T; instanceId: string; timestamp: Date }>;

export type { AgentTaskFlowParams };

export class AgentTaskFlow extends WorkflowEntrypoint<Env, AgentTaskFlowParams> {
  async run(event: WFEvent<AgentTaskFlowParams>, step: WFStep): Promise<unknown> {
    return runAgentTaskFlow(this.env, event.payload, step);
  }
}
