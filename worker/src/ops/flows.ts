// worker/src/ops/flows.ts — v19 Cloudflare Workflows: งานหลายขั้นที่ resume ได้
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v19 ข้อ 4.2/6.3): งานบ้านกลางคืน (กลั่นความจำ + สำรองสมอง) เป็นงาน
//   หลายขั้นที่เคยรันตรง ๆ ใน cron — ถ้า Worker ตายกลางทาง งานหายทั้งก้อน
//   Workflows ของ Cloudflare (แพลนฟรี 3,000 steps/วัน) จำตำแหน่งได้และทำต่อให้เอง
// เสียบผ่าน nightlyJob (autonomy.js): ถ้ามี binding MAINT_FLOW ใช้ workflow,
//   ไม่มีหรือสร้างไม่สำเร็จ → รันตรงแบบเดิม (fallback เสมอ — พฤติกรรมไม่เปลี่ยน)
// หมายเหตุ type: WorkflowEntrypoint อยู่ในเนมสเปซ CloudflareWorkersModule (workers-types)
//   ไม่ได้ export จาก "cloudflare:workflows" โมดูลประกาศเฉพาะ NonRetryableError —
//   จึงอ้างผ่าน CloudflareWorkersModule ตรง ๆ
// ═══════════════════════════════════════════════════════════════════════════
import type { Env } from "../types/core.js";

type WFEvent<T> = Readonly<{ payload: T; instanceId: string; timestamp: Date }>;
interface WFStep {
  do: (name: string, fn: () => Promise<unknown>, options?: unknown) => Promise<unknown>;
  sleep: (name: string, duration: string | number) => Promise<void>;
}

export class MaintenanceFlow {
  env: Env;
  constructor(_ctx: unknown, env: Env) {
    this.env = env;
  }
  async run(_event: WFEvent<Record<string, unknown>>, step: WFStep): Promise<unknown> {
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
