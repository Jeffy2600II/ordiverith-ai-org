// scheduler.js — v15 (27 ธ.ค. 2026) Self-Scheduling Core
// ═══════════════════════════════════════════════════════════════════════════
// แบบแผน v15 สายเสาที่ 4: แทน "ตื่นทุก 5 นาทีตามตารางตายตัว (288 ครั้ง/วัน แม้ไม่มีงาน)"
// ด้วย Durable Object ที่ "คำนวณเวลาตื่นครั้งถัดไปจากงานจริง" แล้ว setAlarm เฉพาะจุดนั้น
//
// หลักฐานสนับสนุน (วิจัยรอบ v15):
//   · Cloudflare docs (ธ.ค. 2026): DO SQLite ฟรี 100K req/วัน + alarm นับเป็น row written เพียง 1 —
//     เหมาะกับงานจับเวลาพอดี · Cron Triggers ไม่ programmatic (ตายตัว) ขณะที่ alarm ตั้งได้จากใน DO
//   · สถิติ production: ส่วนใหญ่ของ 288 ตื่น/วัน ไม่มีงานใหม่เลย = ยิง Supabase + request เปล่า
//
// การทำงาน:
//   · wake() — คำนวณเวลาตื่นถัดไปจาก 3 แหล่ง: (1) งาน pending ที่ใกล้ not_before ที่สุด
//     (2) ตารางประจำ (heartbeat/nightly/probe โควตา) (3) ขอบสุดท้าย MAX_GAP (กัน DO หลับนานเกิน)
//     แล้ว setAlarm จุดเดียว — ตื่น 1 ครั้ง ทำงานให้เสร็จ แล้ววางปลุกใหม่เอง
//   · alarm() — ตื่น → เรียก /internal/tick ของ worker หลัก (ประมวลงานเท่าที่มี) → wake() ใหม่
//   · ping(whenMs) — ใครก็ได้ (งานจบ/คิวใหม่/interaction) ขอให้ตื่นเร็วกว่าที่วางไว้
//   · safety net: cron ของ worker (เหลือ */30) ยังยิง /internal/tick เป็นระยะ กัน DO หลับถาวร
//
// โควตาฟรีที่ใช้ (ตรวจแล้ว): alarm 1 ครั้ง = 1 row written (เพดาน 100K/วัน — เราใช้ <500)
// ═══════════════════════════════════════════════════════════════════════════

const MAX_GAP_MS = 6 * 3600e3;      // v18: ตื่นขอบสุดท้ายทุก 6 ชม. (เดิม 15 นาที — ทำให้ตื่น 96 ครั้ง/วันโดยไม่มีงาน)
const MIN_GAP_MS = 20e3;           // ห้ามตื่นถี่กว่านี้ (กัน busy-loop เผา request)
const REGULAR_CHECKS = [];          // ตารางประจำถูกอ่านจาก config แทน hard-code (ดู computeNextWake)

export class SchedulerDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  // หน้าต่าง fetch สำหรับเรียกจาก worker หลัก: POST /wake | /ping | GET /status
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/wake" || path === "/") return new Response(JSON.stringify(await this.wake()));
    if (path === "/ping") {
      const body = await request.json().catch(() => ({}));
      return new Response(JSON.stringify(await this.ping(body.whenMs)));
    }
    if (path === "/status") {
      const alarm = await this.state.storage.getAlarm();
      return new Response(JSON.stringify({ alarm: alarm ? new Date(alarm).toISOString() : null, now: new Date().toISOString() }));
    }
    return new Response("not found", { status: 404 });
  }

  // ── คำนวณเวลาตื่นถัดไปจากของจริง แล้วตั้งปลุกจุดเดียว ──
  async wake() {
    const now = Date.now();
    let nextAt = now + MAX_GAP_MS; // ขอบสุดท้ายเสมอ (DO ฟรีไม่ควรเงียบนานเกิน)

    // (1) งาน pending ที่ใกล้ที่สุด — ถาม worker หลักผ่าน /internal/scheduler-peek (ไม่ต้องมี SUPABASE_KEY ใน DO)
    try {
      const base = this.env.WORKER_BASE || "https://ordiverith-ai-csuite.nontakorn2600.workers.dev";
      const r = await fetch(new URL("/internal/scheduler-peek", base).href, {
        headers: { "x-internal-secret": this.env.INTERNAL_SECRET ?? "" },
        signal: AbortSignal.timeout(5e3),
      });
      if (r.ok) {
        const j = await r.json();
        if (j.nextTaskAt) {
          const t = Date.parse(j.nextTaskAt);
          if (Number.isFinite(t)) nextAt = Math.min(nextAt, t);
        }
        // ตารางประจำ (heartbeat ฯลฯ) — มาจาก config ของ worker หลัก (cd/hb schedule)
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
  async ping(whenMs) {
    const now = Date.now();
    const target = Number.isFinite(whenMs) && whenMs > now ? whenMs : now + MIN_GAP_MS;
    const cur = await this.state.storage.getAlarm();
    if (!cur || target < cur) {
      await this.state.storage.setAlarm(target);
      return { woke: true, nextWakeAt: new Date(target).toISOString() };
    }
    return { woke: false, nextWakeAt: cur ? new Date(cur).toISOString() : null };
  }

  // ── ตื่นจริง: สั่ง worker หลักประมวลงาน → วางปลุกใหม่ ──
  async alarm() {
    try {
      const base = this.env.WORKER_BASE || "https://ordiverith-ai-csuite.nontakorn2600.workers.dev";
    const r = await fetch(new URL("/internal/tick", base).href, {
        method: "POST",
        headers: { "x-internal-secret": this.env.INTERNAL_SECRET ?? "" },
        signal: AbortSignal.timeout(25e3), // ใกล้เคียงงบ CPU ของ cron เดิม
      });
    } catch { /* tick พัง → วางปลุกใหม่แล้วลองรอบหน้า (งานไม่หาย — status=open อยู่ใน DB) */ }
    await this.wake();
  }
}
