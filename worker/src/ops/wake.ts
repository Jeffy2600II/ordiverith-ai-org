// worker/src/ops/wake.ts — v18 Self-Planning Core: คำนวณเวลาปลุกครั้งถัดไปจาก "งานจริง + แผนงาน"
// ═══════════════════════════════════════════════════════════════════════════
// ปัญหาที่แก้ (รายงาน v18 ข้อ 5.2): scheduler-peek เดิมจำกัด nextTaskAt ด้วย now+60s เสมอ
//   → SchedulerDO ตื่นราว 1,440 ครั้ง/วันเมื่อมีงานค้าง แม้งานจะทำในอีกหลายชั่วโมง
// หลักใหม่:
//   · งานผู้ใช้ (owner/member) ที่ถึงเวลาแล้ว → ปลุกทันที (ผู้ใช้ต้องได้คำตอบเร็ว)
//   · งานอัตโนมัติที่ถึงเวลาแล้ว → ไม่ปลุกถี่กว่า autoMinGapMs (ค่าเริ่มต้น 30 นาที)
//   · งานที่ยังไม่ถึง not_before → ปลุกเมื่อถึงเวลานั้นจริง ๆ (ไม่มี cap 60 วินาที)
//   · แผนงาน (agent_plans) → ปลุกเมื่อถึง slot ของ session ที่ยังไม่ทำ
//   · ไม่มีอะไรเลย → null (DO ใช้ขอบ MAX_GAP ของตัวเอง + cron safety net)
// v19: ย้ายจาก wake.js เป็น TypeScript แบบ strict
// ═══════════════════════════════════════════════════════════════════════════

export interface WakeTaskRow {
  source?: string | null;
  not_before?: string | null;
  locked_until?: string | null;
}
export interface WakePlanRow {
  slot_time?: string | null;
}

const USER_SOURCES = new Set(["owner", "member"]);
export const AUTO_MIN_GAP_MS = 30 * 60e3; // งานอัตโนมัติ: ระยะห่างขั้นต่ำระหว่างการปลุก
const PLAN_MIN_GAP_MS = 60e3;             // แผนงาน: อย่างน้อย 1 นาที (กัน busy-loop ตอน slot เพิ่งผ่าน)

export function computeNextWake({ tasks = [], plans = [], nowMs = Date.now(), autoMinGapMs = AUTO_MIN_GAP_MS }: {
  tasks?: WakeTaskRow[];
  plans?: WakePlanRow[];
  nowMs?: number;
  autoMinGapMs?: number;
}): string | null {
  let next: number | null = null;
  const nowIso = new Date(nowMs).toISOString();
  const today = nowIso.slice(0, 10);

  for (const t of tasks) {
    const luMs = t.locked_until ? Date.parse(t.locked_until) : NaN;
    if (Number.isFinite(luMs) && luMs > nowMs) {
      // v20.1c (แก้งานค้างจริง #445): งานที่กำลังถูกทำอยู่ → ปลุกที่จุด lock หมดอายุพอดี
      //   เดิมข้ามไปเลย ทำให้ถ้า isolate ตายกลางทาง/ครบงบ 45 วิโดยไม่ error งานจะค้าง
      //   รอ cron รายชั่วโมง (เคสจริง: งาน #445 ค้าง 15+ นาที) — ตื่นมาเช็คหนึ่งครั้งถูกกว่ามาก
      //   ถ้างานเสร็จไปแล้ว การตื่นนี้เจอแค่ status=done = ไม่เสียอะไร (safety net)
      //   กันแย่งงานที่กำลังจบจริง: เผื่อขอบ 5 วิ + processTask ใช้ atomic lock อยู่แล้ว
      const at = luMs + 5e3;
      if (next === null || at < next) next = at;
      continue;
    }
    const due = Date.parse(t.not_before ?? nowIso);
    if (!Number.isFinite(due)) continue;
    const isUser = USER_SOURCES.has(String(t.source ?? ""));
    let at = due;
    if (!isUser && at < nowMs + autoMinGapMs) at = nowMs + autoMinGapMs; // อัตโนมัติ: ไม่รีบ
    if (at < nowMs) at = nowMs;                                          // ผู้ใช้เกินเวลา: ทันที
    if (next === null || at < next) next = at;
  }

  for (const p of plans) {
    if (!p.slot_time) continue;
    const at = Date.parse(`${today}T${String(p.slot_time).slice(0, 5)}:00Z`);
    if (!Number.isFinite(at)) continue;
    const cand = Math.max(at, nowMs + PLAN_MIN_GAP_MS);
    if (next === null || cand < next) next = cand;
  }

  return next === null ? null : new Date(next).toISOString();
}

export { USER_SOURCES };
