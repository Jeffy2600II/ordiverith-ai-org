// worker/src/ops/clock.ts — v15 (27 ธ.ค. 2026) Self-Scheduling Core
// ═══════════════════════════════════════════════════════════════════════════
// แบบแผน v15 สายเสาที่ 4: แทน "ตื่นทุก 5 นาทีตามตารางตายตัว (288 ครั้ง/วัน แม้ไม่มีงาน)"
// ด้วย Durable Object ที่ "คำนวณเวลาตื่นครั้งถัดไปจากงานจริง" แล้ว setAlarm เฉพาะจุดนั้น
// v18: MAX_GAP 15 นาที → 6 ชม. (ลดการตื่นเปล่า) · v19: ย้ายเป็น TypeScript แบบ strict
// ═══════════════════════════════════════════════════════════════════════════
import type { Env } from "../types/core.js";

const MAX_GAP_MS = 6 * 3600e3;      // v18: ตื่นขอบสุดท้ายทุก 6 ชม. (เดิม 15 นาที = 96 ครั้ง/วันโดยไม่มีงาน)
const MIN_GAP_MS = 20e3;            // ห้ามตื่นถี่กว่านี้ (กัน busy-loop เผา request)

interface PeekResponse { nextTaskAt?: string | null; regularAt?: string | null }

export class SchedulerDO {
  state: DurableObjectState;
  env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  // หน้าต่าง fetch สำหรับเรียกจาก worker หลัก: POST /wake | /ping | GET /status
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/wake" || path === "/") return new Response(JSON.stringify(await this.wake()));
    if (path === "/ping") {
      const body = (await request.json().catch(() => ({}))) as { whenMs?: number };
      return new Response(JSON.stringify(await this.ping(body.whenMs)));
    }
    if (path === "/status") {
      const alarm = await this.state.storage.getAlarm();
      return new Response(JSON.stringify({ alarm: alarm ? new Date(alarm).toISOString() : null, now: new Date().toISOString() }));
    }
    return new Response("not found", { status: 404 });
  }

  // ── คำนวณเวลาตื่นถัดไปจากของจริง แล้วตั้งปลุกจุดเดียว ──
  async wake(): Promise<{ nextWakeAt: string }> {
    const now = Date.now();
    let nextAt = now + MAX_GAP_MS; // ขอบสุดท้ายเสมอ (DO ฟรีไม่ควรเงียบนานเกิน)

    // (1) งาน pending ที่ใกล้ที่สุด — ถาม worker หลักผ่าน /internal/scheduler-peek
    try {
      const base = String(this.env.WORKER_BASE ?? "https://ordiverith-ai-csuite.nontakorn2600.workers.dev");
      const r = await fetch(new URL("/internal/scheduler-peek", base).href, {
        headers: { "x-internal-secret": this.env.INTERNAL_SECRET ?? "" },
        signal: AbortSignal.timeout(5e3),
      });
      if (r.ok) {
        const j = (await r.json()) as PeekResponse;
        if (j.nextTaskAt) {
          const t = Date.parse(j.nextTaskAt);
          if (Number.isFinite(t)) nextAt = Math.min(nextAt, t);
        }
        if (j.regularAt) {
          const t = Date.parse(j.regularAt);
          if (Number.isFinite(t)) nextAt = Math.min(nextAt, t);
        }
      }
    } catch { /* peek พัง → ใช้ขอบ MAX_GAP (safety net cron ยังคุมอยู่) */ }

    // ห่างขั้นต่ำ + กันอดีต
    nextAt = Math.max(nextAt, now + MIN_GAP_MS, now);
    await this.state.storage.setAlarm(nextAt);
    return { nextWakeAt: new Date(nextAt).toISOString() };
  }

  // ขอให้ตื่นเร็วกว่าที่วางไว้ (เช่น มีงานใหม่เข้า/งานจบพร้อม continue)
  async ping(whenMs?: number): Promise<{ woke: boolean; nextWakeAt: string | null }> {
    const now = Date.now();
    const target = Number.isFinite(whenMs) && (whenMs as number) > now ? (whenMs as number) : now + MIN_GAP_MS;
    const cur = await this.state.storage.getAlarm();
    if (!cur || target < cur) {
      await this.state.storage.setAlarm(target);
      return { woke: true, nextWakeAt: new Date(target).toISOString() };
    }
    return { woke: false, nextWakeAt: cur ? new Date(cur).toISOString() : null };
  }

  // ── ตื่นจริง: สั่ง worker หลักประมวลงาน → วางปลุกใหม่ ──
  async alarm(): Promise<void> {
    try {
      const base = String(this.env.WORKER_BASE ?? "https://ordiverith-ai-csuite.nontakorn2600.workers.dev");
      const r = await fetch(new URL("/internal/tick", base).href, {
        method: "POST",
        headers: { "x-internal-secret": this.env.INTERNAL_SECRET ?? "" },
        signal: AbortSignal.timeout(25e3), // ใกล้เคียงงบ CPU ของ cron เดิม
      });
      void r;
    } catch { /* tick พัง → วางปลุกใหม่แล้วลองรอบหน้า (งานไม่หาย — status=open อยู่ใน DB) */ }
    await this.wake();
  }
}
