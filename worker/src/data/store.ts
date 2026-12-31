// worker/src/data/store.ts — ชั้น data (universal 10 ชั้น): ฐานข้อมูล + การเชื่อมต่อ Supabase
//   รวมจาก db.js (sb/getConfig/setConfig/audit/nudgeScheduler) + supabase.js (pingSupabase)
//   หลักการ: ทุกการคุยกับ Supabase REST ผ่านไฟล์นี้ที่เดียว — จุดเดียวที่รู้เรื่อง auth header/แคช config
// v19: ย้ายจาก store.js เป็น TypeScript แบบ strict (จุดเริ่มการย้ายทั้งระบบ)
import type { Env, ConfigMap } from "../types/core.js";

type Method = "GET" | "POST" | "PATCH" | "DELETE" | "PUT";

async function sbHeaders(env: Env, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const key = String(env.SUPABASE_SERVICE_KEY ?? "");
  return {
    apikey: key,
    ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}),
    "Content-Type": "application/json",
    ...extra,
  };
}

// เรียก Supabase REST — path รูป "agent_tasks?select=..." หรือ "rpc/..."
export async function sb<T = unknown>(env: Env, method: Method, path: string, body?: unknown, prefer = "return=representation"): Promise<T | null> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: await sbHeaders(env, { Prefer: prefer }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${res.status}: ${text.slice(0, 200)}`);
  return text ? (JSON.parse(text) as T) : null;
}

interface ConfigRow { key: string; value: unknown }

// config แคชในหน่วยความจำ 60 วิ (ต่อ isolate)
let CFG_CACHE: { at: number; data: ConfigMap | null } = { at: 0, data: null };
export async function getConfig(env: Env, force = false): Promise<ConfigMap> {
  if (!force && CFG_CACHE.data && Date.now() - CFG_CACHE.at < 6e4) return CFG_CACHE.data;
  const rows = ((await sb<ConfigRow[]>(env, "GET", "agent_config?select=key,value")) ?? []) as ConfigRow[];
  const data: ConfigMap = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  CFG_CACHE = { at: Date.now(), data };
  return data;
}
export async function setConfig(env: Env, key: string, value: unknown): Promise<void> {
  await sb(env, "POST", "agent_config?on_conflict=key",
    { key, value, updated_at: new Date().toISOString() },
    "resolution=merge-duplicates,return=minimal");
  CFG_CACHE.at = 0;
}

// audit trail — ทุกเหตุการณ์สำคัญของระบบบันทึกที่นี่
export async function audit(env: Env, role: string, tool: string, args: unknown, ok: boolean, result: unknown): Promise<void> {
  try {
    await sb(env, "POST", "agent_audit",
      { role, tool, args, ok, result: String(result ?? "").slice(0, 1500) },
      "return=minimal");
  } catch (e) {
    console.error("audit failed:", (e as Error).message);
  }
}

export function clearConfigCache(): void { CFG_CACHE = { at: 0, data: null }; }

// ─── v15 Self-Scheduling Core: ขอให้ SchedulerDO ตื่นเร็วขึ้น (งานใหม่/งานกลับคิว) ───
//   เรียกตอน: สร้างงานใหม่ · งานจบพร้อมต่อ · งานถูกจัดคิว not_before ใหม่
//   ออกแบบ best-effort: พังก็ไม่กระทบอะไร (DO ตื่นตามขอบ MAX_GAP อยู่แล้ว + safety net cron)
export async function nudgeScheduler(env: Env, whenMs?: number): Promise<void> {
  try {
    if (!env.SCHEDULER?.idFromName) return; // binding ยังไม่ได้ผูก (deploy เก่า) — เงียบผ่าน
    const id = env.SCHEDULER.idFromName("main");
    const stub = env.SCHEDULER.get(id);
    await stub.fetch("https://do/ping", { method: "POST", body: JSON.stringify({ whenMs: whenMs ?? Date.now() + 1000 }) });
  } catch { /* best-effort */ }
}

// keep-alive (ai_logs เลิกใช้แล้ว — ระบบความจำใหม่ใช้ agent_tasks + agent_memory)
export async function pingSupabase(env: Env): Promise<void> {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/agent_config?select=key&limit=1`, {
      headers: await sbHeaders(env),
    });
  } catch (e) {
    console.error("supabase ping failed:", (e as Error).message);
  }
}
