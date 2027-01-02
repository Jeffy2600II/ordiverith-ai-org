// worker/src/ops/task-flow.ts — v20.2 Phase 2: AgentTaskFlow (Cloudflare Workflows)
// ═══════════════════════════════════════════════════════════════════════════
// เรียนรู้จาก production จริง (2 ม.ค.): คลาส Workflow "ต้อง" extends WorkflowEntrypoint
//   ที่ import จาก "cloudflare:workers" (ไม่ใช่ cloudflare:workflows — โมดูลนั้น
//   export แค่ NonRetryableError ตามที่ทีม v19 เคยสังเกต แต่ตอนนั้นหาโมดูลผิด)
//   — MaintenanceFlow แบบ plain class ของ v19 create() สำเร็จแต่ instance errored
//   ทุกตัว ("refers to a Durable Object class") = งานบ้านกลางคืนไม่เคยรันเลย 4 วัน
//   (กลั่นความจำ + สำรองสมอง) โดย fallback ไม่ทำงานเพราะ create() "สำเร็จ"
// โครงสร้าง: คลาสนี้เป็นเปลือกบาง — logic ทั้งหมดอยู่ที่ task-flow-logic.ts
//   (แยกไว้ให้ทดสอบใน Node ได้ ไม่ต้องแตะ "cloudflare:workers" ของจริง)
// ฟรี tier: 3,000 steps/วัน — งานแผน ~10-20 steps · จำกัด maxSlices + งบรายวันที่ registry
// ═══════════════════════════════════════════════════════════════════════════
import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { Env } from "../types/core.js";
import { runAgentTaskFlow, type AgentTaskFlowParams } from "./task-flow-logic.js";

export type { AgentTaskFlowParams };

export class AgentTaskFlow extends WorkflowEntrypoint<Env, AgentTaskFlowParams> {
  async run(event: WorkflowEvent<AgentTaskFlowParams>, step: WorkflowStep): Promise<unknown> {
    return runAgentTaskFlow(this.env, event.payload, step as unknown as import("./task-flow-logic.js").WFStep);
  }
}
