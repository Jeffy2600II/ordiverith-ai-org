// worker/src/ops/tool-health.ts — v20 Phase 0: สุขภาพเครื่องมือแบบ persist (ข้าม isolate)
// ═══════════════════════════════════════════════════════════════════════════
// ปัญหาจริง (รายงาน v20 ข้อ 5.2): cf_get ถูกเรียก 43 ครั้ง สำเร็จ 7 ครั้ง เพราะโทเคน Cloudflare ตาย
//   breaker เดิมอยู่ใน isolate เดียว → cron รอบใหม่ลืมหมด เครื่องมือตายจึงถูกเรียกซ้ำทุกวัน
// แก้: จดสถิติ fail/success ลง agent_config (ไม่ต้องมี DDL) + ปิดชั่วคราวเมื่อล้มบ่อย
//   เกณฑ์: ใน 24 ชม. ล้ม ≥5 ครั้ง และอัตราล้ม ≥60% → ปิด 1 ชม. (half-open: ปล่อยทดลอง 1 ครั้งหลังพัก)
import { getConfig, setConfig } from "../data/store.ts";
import type { Env } from "../types/core.js";

interface ToolStat { f: number; s: number; at: string; disabledUntil?: string }
type HealthMap = Record<string, ToolStat>;

const KEY = "tool_health_v1";
const WINDOW_MS = 24 * 3600e3;
const MIN_FAILS = 5;
const FAIL_RATIO = 0.6;
const DISABLE_MS = 3600e3;

let CACHE: { at: number; data: HealthMap } = { at: 0, data: {} };
let DIRTY = false;

async function load(env: Env, force = false): Promise<HealthMap> {
  if (!force && Date.now() - CACHE.at < 60e3) return CACHE.data;
  const cfg = await getConfig(env).catch(() => ({}));
  let map: HealthMap = {};
  try {
    const raw = (cfg as Record<string, unknown>)[KEY];
    map = raw ? (typeof raw === "string" ? JSON.parse(raw) : (raw as HealthMap)) : {};
  } catch { map = {}; }
  CACHE = { at: Date.now(), data: map };
  return map;
}

async function persist(env: Env): Promise<void> {
  const map = CACHE.data;
  await setConfig(env, KEY, map).catch(() => {});
  DIRTY = false;
}

/** เหตุผลที่เครื่องมือถูกปิดชั่วคราว (null = ใช้ได้) */
export async function toolDisabledReason(env: Env, name: string): Promise<string | null> {
  const map = await load(env);
  const st = map[name];
  if (!st) return null;
  if (st.disabledUntil && Date.parse(st.disabledUntil) > Date.now()) {
    const until = new Date(st.disabledUntil).toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit" });
    return `เครื่องมือ ${name} ถูกปิดชั่วคราวเพราะล้มเหลวบ่อย (${st.f} ครั้งจาก ${st.f + st.s} ใน 24 ชม.) — ปิดถึง ~${until} น. ใช้เครื่องมืออื่นแทนหรือแจ้ง owner ตรวจสอบ`;
  }
  return null;
}

/** บันทึกผลการเรียกเครื่องมือ (เรียกทุกครั้งหลัง run จริง) */
export async function recordToolHealth(env: Env, name: string, ok: boolean): Promise<void> {
  try {
    const map = await load(env);
    const now = Date.now();
    let st = map[name];
    if (!st || now - Date.parse(st.at) > WINDOW_MS) st = { f: 0, s: 0, at: new Date().toISOString() };
    if (ok) {
      st.s++;
      // half-open: ถ้าพ้นเวลาปิดแล้วสำเร็จ 1 ครั้ง → ล้างสถานะปิด
      if (st.disabledUntil && Date.parse(st.disabledUntil) <= now) delete st.disabledUntil;
    } else {
      st.f++;
      if (st.f >= MIN_FAILS && st.f / (st.f + st.s) >= FAIL_RATIO) {
        st.disabledUntil = new Date(now + DISABLE_MS).toISOString();
      }
    }
    st.at = new Date().toISOString();
    map[name] = st;
    CACHE.data = map;
    DIRTY = true;
    // เขียนลง DB เฉพาะจุดสำคัญ (ปิด/ปลด) หรือทุก 5 ครั้ง — กันเขียนถี่เกิน
    if (st.disabledUntil || ok || st.f % 5 === 0) await persist(env);
  } catch { /* สุขภาพเครื่องมือพัง = ไม่กระทบงานหลัก */ }
}

/** รายการเครื่องมือที่ถูกปิด (สำหรับ /internal/slo) */
export async function disabledTools(env: Env): Promise<string[]> {
  const map = await load(env);
  const now = Date.now();
  return Object.entries(map)
    .filter(([, st]) => st.disabledUntil && Date.parse(st.disabledUntil) > now)
    .map(([name]) => name);
}
