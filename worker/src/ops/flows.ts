// worker/src/ops/flows.ts — v19 Cloudflare Workflows: งานหลายขั้นที่ resume ได้
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v19 ข้อ 4.2/6.3): งานบ้านกลางคืน (กลั่นความจำ + สำรองสมอง) เป็นงาน
//   หลายขั้นที่เคยรันตรง ๆ ใน cron — ถ้า Worker ตายกลางทาง งานหายทั้งก้อน
//   Workflows ของ Cloudflare (แพลนฟรี 3,000 steps/วัน) จำตำแหน่งได้และทำต่อให้เอง
// เสียบผ่าน nightlyJob (autonomy.js): ถ้ามี binding MAINT_FLOW ใช้ workflow,
//   ไม่มีหรือสร้างไม่สำเร็จ → รันตรงแบบเดิม (fallback เสมอ — พฤติกรรมไม่เปลี่ยน)
//
// v20.2 (แก้ด้วยหลักฐาน production จริง 2 ม.ค.): plain class ไม่พอ — runtime ต้องการ
//   คลาสที่ extends WorkflowEntrypoint ไม่งั้น create() สำเร็จแต่ instance errored
//   ทันที ("The entrypoint name ... refers to a Durable Object class") — ผลคือ
//   instances nightly-2026-12-30/31 และ 2027-01-01 errored ทุกตัว งานบ้านกลางคืน
//   ไม่เคยรันเลย และ fallback ก็ไม่ทำงานเพราะ create() "สำเร็จ" — แก้โดย extends
//   (ความเชื่อเดิมว่า "โมดูลนี้ export แค่ NonRetryableError" ถูกครึ่งเดียว —
//   จริง ๆ WorkflowEntrypoint อยู่ที่ "cloudflare:workers" ไม่ใช่ cloudflare:workflows)
// ═══════════════════════════════════════════════════════════════════════════
import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { Env } from "../types/core.js";

export class MaintenanceFlow extends WorkflowEntrypoint<Env, Record<string, unknown>> {
  async run(_event: WorkflowEvent<Record<string, unknown>>, step: WorkflowStep): Promise<unknown> {
    // ขั้น 1: กลั่นความจำ (รวมโน้ตเก่า ล้างหมดอายุ)
    await step.do("compact-memory", async () => {
      const { nightlyMaintenance } = await import("../memory/memory.js");
      await nightlyMaintenance(this.env);
      return "ok";
    });
    // ขั้น 2: สำรอง "สมอง" ไป KV (เก็บย้อนหลัง 7 วัน)
    await step.do("backup-memory", async () => {
      const { backupMemory } = await import("../memory/memory.js");
      await backupMemory(this.env);
      return "ok";
    });
    return { done: true, at: new Date().toISOString() };
  }
}
