// worker/src/ops/model-health.ts — v20 Phase 1: แยกประเภทความล้มเหลวของโมเดล + persist ข้าม isolate
// ═══════════════════════════════════════════════════════════════════════════
// ปัญหาจริง (รายงาน v20 ข้อ 5.1): 429/401/403/5006/5xx ถูกจัดการเหมือนกันหมด
//   → โมเดลหนึ่งไม่รองรับ tool-calling (capability) ทำให้พักทั้ง provider ทั้งที่อีกโมเดลใช้ได้
//   → key ตาย (auth) ถูก retry ทุกวันเปล่า ๆ
// แก้: จำแนกเป็น 4 ประเภท + จดสถานะต่อ (provider, model) ใน agent_config (ไม่ต้องมี DDL)
//   · capability → ข้ามโมเดลนี้ถาวรจนกว่าจะมีการล้าง (โมเดลไม่รองรับ tool-calling/ไม่มีโมเดลนี้)
//   · quota     → พักตามเวลารีเซ็ตจริง (ตัวเดิม cooldown ทำอยู่ — เพิ่มการจดประเภทให้วัดได้)
//   · auth      → พักยาว 6 ชม. ต่อ provider (รอ owner เปลี่ยน key — retry ไม่ช่วย)
//   · transient → retry ถอยหลังตามเดิม (ไม่ persist)
import { getConfig, setConfig } from "../data/store.ts";
import type { Env } from "../types/core.js";

export type FailureClass = "capability" | "quota" | "auth" | "transient";

const KEY = "model_health_v1";
const AUTH_PAUSE_MS = 6 * 3600e3;

interface ModelHealthEntry { cls: FailureClass; at: string; until?: string; note?: string }
type HealthMap = Record<string, ModelHealthEntry>;

let CACHE: { at: number; data: HealthMap } = { at: 0, data: {} };

async function load(env: Env, force = false): Promise<HealthMap> {
  if (!force && Date.now() - CACHE.at < 60e3) return CACHE.data;
  const cfg = await getConfig(env).catch(() => ({}));
  let map: HealthMap = {};
  try {
    const raw = (cfg as Record<string, unknown>)[KEY];
    map = raw ? (typeof raw === "string" ? JSON.parse(raw) : (raw as HealthMap)) : {};
  } catch { map = {}; }
  // ล้างรายการหมดอายุออกจากแผนที่ (กันโต)
  const now = Date.now();
  for (const [k, v] of Object.entries(map)) {
    if (v.until && Date.parse(v.until) <= now) delete map[k];
  }
  CACHE = { at: Date.now(), data: map };
  return map;
}

async function persist(env: Env): Promise<void> {
  await setConfig(env, KEY, CACHE.data).catch(() => {});
}

/** จำแนกประเภทความล้มเหลวจาก status + ข้อความ (ใช้ทุก provider) */
export function classifyModelFailure(status: number | string | undefined, message: string): FailureClass {
  const s = Number(status) || 0;
  const m = String(message ?? "");
  // capability: โมเดลไม่รองรับ tool-calling / ไม่มีโมเดลนี้ / รูปแบบคำขอไม่รองรับที่โมเดลนี้ตลอดไป
  if (/5006|oneOf at|required properties|does not exist|model_not_found|not supported|tool[- ]call/i.test(m)) return "capability";
  if (s === 404 && /model/i.test(m)) return "capability";
  // auth: key ตาย (retry ไม่ช่วย — ต้องรอ owner เปลี่ยน)
  if (s === 401) return "auth";
  if (/token expired|incorrect api key|invalid api key|invalid_api_key/i.test(m)) return "auth";
  if (s === 403 && /api ?key/i.test(m)) return "auth";
  // quota: โควตา/เพดาน — พักตามเวลาจริง
  if (s === 429 || s === 4006) return "quota";
  if (/rate limit|quota|token exhausted|daily free allocation|tokens per day|TPD/i.test(m)) return "quota";
  // transient: 5xx / timeout / network / 403 แบบ IP-block
  return "transient";
}

/** บันทึกความล้มเหลวต่อ (provider, model) — capability/auth ถูก persist ข้าม isolate */
export async function recordModelFailure(env: Env, provider: string, model: string, cls: FailureClass, note = ""): Promise<void> {
  try {
    const map = await load(env);
    const k = `${provider}|${model}`;
    const prev = map[k];
    const now = Date.now();
    const entry: ModelHealthEntry = { cls, at: new Date().toISOString(), note: note.slice(0, 120) };
    if (cls === "capability") {
      // ถาวรจนกว่าจะล้าง — ไม่มี until
      entry.until = undefined;
    } else if (cls === "auth") {
      // พัก 6 ชม. (รอเปลี่ยน key) — ถ้าพักอยู่แล้วให้ยืดต่อ ไม่สร้างใหม่เปล่า ๆ
      if (prev?.cls === "auth" && prev.until && Date.parse(prev.until) > now) return;
      entry.until = new Date(now + AUTH_PAUSE_MS).toISOString();
    } else if (cls === "quota") {
      // ไม่ persist ที่นี่ (cooldown เดิมจัดการเวลารีเซ็ตแม่นกว่า) — เก็บไว้ให้ SLO อ่านได้ 30 นาที
      entry.until = new Date(now + 30 * 60e3).toISOString();
    } else {
      // transient: เก็บไว้ให้ SLO อ่านได้ 10 นาที ไม่ปิดโมเดล
      entry.until = new Date(now + 10 * 60e3).toISOString();
    }
    map[k] = entry;
    CACHE.data = map;
    await persist(env);
  } catch { /* model health พัง = ไม่กระทบงานหลัก */ }
}

/** เหตุผลที่โมเดลถูกข้าม (null = ใช้ได้) — เฉพาะ capability/auth ที่ยังมีผล */
export async function modelSkippedReason(env: Env, provider: string, model: string): Promise<string | null> {
  const map = await load(env);
  const e = map[`${provider}|${model}`];
  if (!e) return null;
  if (e.cls === "capability") {
    return `โมเดล ${model} ถูกข้ามถาวร: ไม่รองรับ tool-calling หรือไม่มีโมเดลนี้ (${e.note || "capability error"}) — ใช้โมเดลอื่นของ ${provider}`;
  }
  if (e.cls === "auth" && e.until && Date.parse(e.until) > Date.now()) {
    const until = new Date(e.until).toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit" });
    return `โมเดล ${model} พักถึง ~${until} น. เพราะ key ของ ${provider} ถูกปฏิเสธ (401/403 แบบ key) — retry ไม่ช่วย ต้องรอ owner เปลี่ยน key`;
  }
  return null;
}

/** ล้างสถานะโมเดล (ใช้เมื่อ owner เปลี่ยน key หรือต้องการให้ลองใหม่) */
export async function clearModelHealth(env: Env, provider?: string, model?: string): Promise<number> {
  const map = await load(env, true);
  let n = 0;
  for (const k of Object.keys(map)) {
    if (provider && !k.startsWith(`${provider}|`)) continue;
    if (model && !k.endsWith(`|${model}`)) continue;
    delete map[k];
    n++;
  }
  if (n) await persist(env);
  return n;
}

/** สรุปสถานะโมเดลที่ถูกข้าม/พัก (สำหรับ /internal/slo) */
export async function modelHealthSnapshot(env: Env): Promise<{ skipped: string[]; paused: string[] }> {
  const map = await load(env);
  const now = Date.now();
  const skipped: string[] = [];
  const paused: string[] = [];
  for (const [k, v] of Object.entries(map)) {
    if (v.cls === "capability") skipped.push(k);
    else if (v.until && Date.parse(v.until) > now) paused.push(`${k} (${v.cls})`);
  }
  return { skipped, paused };
}
