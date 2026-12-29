// worker/src/ops/quota.ts — v18 Quota Governor: บัญชีโควตารายวัน + งบงานอัตโนมัติ
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v18 ข้อ 7.5): โควตาคือทรัพยากรจำกัด — ทุกการเรียกโมเดลต้อง (1) ผ่านด่านงบ
//   ก่อนเรียก (2) ถูกบันทึกลงบัญชีหลังเรียก (3) งานอัตโนมัติห้ามใช้งบสำรองของผู้ใช้
// ที่เก็บ: ตาราง agent_quota_ledger (migration 0009) — ถ้ายังไม่ได้ติดตั้งตาราง
//   จะ fallback ไปเก็บใน agent_config คีย์ quota_<วันที่> (JSON) เพื่อให้ระบบทำงานได้ทันที
// งบ: ตั้งผ่าน agent_config (เจ้าของระบบปรับได้ด้วย /setconfig) มีค่าเริ่มต้นถ้าไม่ได้ตั้ง
// v19: ย้ายจาก quota.js เป็น TypeScript แบบ strict · v19.1: แยกงบ user/auto
// ═══════════════════════════════════════════════════════════════════════════
import { sb, getConfig, setConfig } from "../data/store.ts";
import type { Env, ConfigMap, QuotaUsage } from "../types/core.js";

type Provider = "zai" | "workers-ai" | "groq" | "openrouter" | "gemini" | "mistral" | string;
type Kind = "user" | "auto";

const DEFAULT_BUDGETS: Record<string, number> = { zai: 800, "workers-ai": 300, groq: 80, openrouter: 40, gemini: 300, mistral: 300 };
const KEY_MAP: Record<string, string> = {
  zai: "zai_requests_day", "workers-ai": "wai_requests_day", groq: "groq_requests_day",
  openrouter: "or_requests_day", gemini: "gemini_requests_day", mistral: "mistral_requests_day",
};
const ZERO = (): QuotaUsage => ({ requests: 0, tokens: 0, neurons: 0, failures: 0 });

// แปลงชื่อโมเดล → ผู้ให้บริการ (สำหรับบัญชีโควตา)
export function providerOf(model: unknown): Provider | null {
  const m = String(model ?? "").toLowerCase();
  if (!m || m === "provider_mesh_preflight") return null;
  if (m.includes("glm") || m.startsWith("zai") || m.includes("z.ai")) return "zai";
  if (m.includes("gemini")) return "gemini";
  if (m.includes("mistral") || m.includes("nemo")) return "mistral";
  if (m.startsWith("@cf") || m.includes("workers-ai")) return "workers-ai";
  if (m.includes("openrouter")) return "openrouter";
  if (m.includes("gpt-oss") || m.includes("qwen") || m.includes("groq")) return "groq";
  return null;
}

export function budgetFor(cfg: ConfigMap, provider: string): number {
  const raw = cfg?.[KEY_MAP[provider] as string];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : (DEFAULT_BUDGETS[provider] ?? 9999);
}
export function autoBudgetFor(cfg: ConfigMap): number {
  const n = Number(cfg?.auto_requests_day);
  return Number.isFinite(n) && n > 0 ? n : 40; // งานอัตโนมัติรวมกันไม่เกิน 40 request/วัน
}

// ── ที่เก็บ: ตารางก่อน ถ้าไม่มีใช้ config ──
let TABLE_OK: boolean | null = null;
async function ledgerTable(env: Env): Promise<boolean> {
  if (TABLE_OK !== null) return TABLE_OK;
  try {
    await sb(env, "GET", "agent_quota_ledger?select=id&limit=1");
    TABLE_OK = true;
  } catch { TABLE_OK = false; }
  return TABLE_OK;
}
interface LedgerConfigShape { [provider: string]: QuotaUsage }
function ledgerFromConfig(cfg: ConfigMap, date: string): LedgerConfigShape {
  try { return JSON.parse(String(cfg?.[`quota_${date}`] ?? "{}")) as LedgerConfigShape; } catch { return {}; }
}

interface LedgerRow { provider: string; requests: number; tokens: number; neurons: number; failures: number }
const CACHE = { at: 0, rows: [] as LedgerRow[] };
async function todayRows(env: Env, force = false): Promise<LedgerRow[]> {
  if (!force && CACHE.rows.length && Date.now() - CACHE.at < 30e3) return CACHE.rows;
  const date = new Date().toISOString().slice(0, 10);
  let rows: LedgerRow[] = [];
  if (await ledgerTable(env)) {
    rows = ((await sb<LedgerRow[]>(env, "GET",
      `agent_quota_ledger?use_date=eq.${date}&select=provider,requests,tokens,neurons,failures&limit=1000`
    ).catch(() => [])) ?? []) as LedgerRow[];
  } else {
    const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
    const led = ledgerFromConfig(cfg, date);
    rows = Object.entries(led).map(([provider, s]) => ({ provider, ...s }));
  }
  CACHE.at = Date.now();
  CACHE.rows = rows;
  return rows;
}

// ด่านงบก่อนเรียก: ใช้ได้ไหม + ใช้ไปเท่าไร + เพดานเท่าไร
export async function canSpend(env: Env, provider: string | null): Promise<{ ok: boolean; used: number; cap: number }> {
  if (!provider) return { ok: true, used: 0, cap: 9999 };
  const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
  const cap = budgetFor(cfg, provider);
  const rows = await todayRows(env);
  const used = rows.filter((r) => r.provider === provider).reduce((a, r) => a + Number(r.requests || 0), 0);
  return { ok: used < cap, used, cap };
}

// งบงานอัตโนมัติ (นับเฉพาะ request ที่มาจากงานอัตโนมัติ — ผู้ใช้มีลำดับสูงกว่าเสมอ)
//   v19.1: แยก kind แล้ว (fallback: ถ้าไม่มีฟิลด์ auto ให้นับรวมเหมือนเดิม)
export async function autoBudgetLeft(env: Env): Promise<{ ok: boolean; used: number; cap: number }> {
  const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
  const rows = await todayRows(env);
  const used = rows.reduce((a, r) => a + ((r as LedgerRow & { auto?: number }).auto != null ? Number((r as LedgerRow & { auto?: number }).auto || 0) : Number(r.requests || 0)), 0);
  const cap = autoBudgetFor(cfg);
  return { ok: used < cap, used, cap };
}

// บันทึก 1 request ลงบัญชี
export async function recordQuota(env: Env, provider: string | null, { tokens = 0, neurons = 0, ok = true, kind = "auto" }: { tokens?: number; neurons?: number; ok?: boolean; kind?: Kind } = {}): Promise<void> {
  if (!provider) return;
  const date = new Date().toISOString().slice(0, 10);
  if (await ledgerTable(env)) {
    try {
      await sb(env, "POST", "agent_quota_ledger", {
        use_date: date, provider, requests: 1,
        tokens: Number(tokens) || 0, neurons: Number(neurons) || 0, failures: ok ? 0 : 1,
      }, "return=minimal");
      CACHE.at = 0;
      return;
    } catch { TABLE_OK = false; }
  }
  // fallback: เก็บรวมใน agent_config (คีย์ต่อวัน) — ทำงานได้แม้ยังไม่มีตาราง
  try {
    const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
    const led = ledgerFromConfig(cfg, date);
    const p = led[provider] ?? ZERO();
    p.requests += 1;
    p[kind === "user" ? "user" : "auto"] = Number(p[kind === "user" ? "user" : "auto"] || 0) + 1;
    p.tokens += Number(tokens) || 0;
    p.neurons += Number(neurons) || 0;
    p.failures += ok ? 0 : 1;
    led[provider] = p;
    await setConfig(env, `quota_${date}`, JSON.stringify(led));
  } catch { /* บันทึกไม่ได้ไม่ให้กระทบงานหลัก */ }
  CACHE.at = 0;
}

// สรุปสำหรับแดชบอร์ด/สถานะ
export async function quotaSummary(env: Env): Promise<{
  byProvider: Record<string, QuotaUsage>;
  totalRequests: number;
  autoBudget: number;
  autoLeft: number;
  budgets: Record<string, number>;
}> {
  const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
  const rows = await todayRows(env, true);
  const byProvider: Record<string, QuotaUsage> = {};
  for (const r of rows) {
    const p = r.provider || "?";
    byProvider[p] = byProvider[p] ?? ZERO();
    byProvider[p].requests += Number(r.requests || 0);
    byProvider[p].tokens += Number(r.tokens || 0);
    byProvider[p].neurons += Number(r.neurons || 0);
    byProvider[p].failures += Number(r.failures || 0);
  }
  const total = Object.values(byProvider).reduce((a, s) => a + s.requests, 0);
  return {
    byProvider,
    totalRequests: total,
    autoBudget: autoBudgetFor(cfg),
    autoLeft: Math.max(0, autoBudgetFor(cfg) - total),
    budgets: Object.fromEntries(Object.keys(DEFAULT_BUDGETS).map((p) => [p, budgetFor(cfg, p)])),
  };
}

export { DEFAULT_BUDGETS };
