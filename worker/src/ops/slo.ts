// worker/src/ops/slo.ts — v20 Phase 0: SLO + สุขภาพระบบจากข้อมูลจริง (ไม่ต้องมี DDL)
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v20 บท 6.9): ระบบต้อง "พิสูจน์ได้ว่าทำงานถูก" ไม่ใช่แค่ดูเหมือนทำงาน
//   SLO ทั้งหมดคำนวณจากตารางที่มีอยู่แล้ว (agent_tasks/agent_audit/agent_pending)
//   ไม่เพิ่มตาราง ไม่ต้องมีสิทธิ์ DDL — เหมาะกับข้อจำกัดของ owner
//   ค่าที่คืนเป็น "baseline ที่วัดได้" ไม่ใช่เป้าหมายที่อ้างว่าบรรลุแล้ว
import { sb, getConfig, audit } from "../data/store.ts";
import type { Env } from "../types/core.js";

export interface SloSnapshot {
  at: string;
  windowHours: number;
  tasks: { total: number; done: number; failed: number; open: number; successRate: number | null };
  model: { ok: number; fail: number; failRate: number | null; p95Ms: number | null };
  modelFailuresByClass: { capability: number; quota: number; auth: number; transient: number; unknown: number };
  taskP95Ms: number | null;
  stuckOver60m: number;
  pendingApprovals: number;
  dataGrants: { memory: boolean; quotaLedger: boolean; plans: boolean; missing: string[] };
  deadTools: { tool: string; ok: number; fail: number; failRate: number }[];
  disabledTools: string[];
  modelHealth: { skipped: string[]; paused: string[] };
  budget: { used: number; cap: number } | null;
}

let CACHE: { at: number; data: SloSnapshot | null } = { at: 0, data: null };

const pct = (arr: number[], p: number): number | null => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? null;
};

/** ตรวจว่า service role อ่านตารางที่โค้ดต้องใช้ได้จริง (403 = ระบบเดินด้วย fallback เงียบ) */
export async function checkDataGrants(env: Env): Promise<SloSnapshot["dataGrants"]> {
  const probe = async (table: string) => {
    try {
      await sb(env, "GET", `${table}?select=id&limit=1`);
      return true;
    } catch { return false; }
  };
  const [memory, quotaLedger, plans] = await Promise.all([
    probe("agent_memory"), probe("agent_quota_ledger"), probe("agent_plans"),
  ]);
  const missing: string[] = [];
  if (!memory) missing.push("agent_memory");
  if (!quotaLedger) missing.push("agent_quota_ledger");
  if (!plans) missing.push("agent_plans");
  return { memory, quotaLedger, plans, missing };
}

export async function computeSlo(env: Env, { force = false } = {}): Promise<SloSnapshot> {
  if (!force && CACHE.data && Date.now() - CACHE.at < 60e3) return CACHE.data;
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const [tasks, modelAudit, traceAudit, stuck, pending, grants] = await Promise.all([
    sb(env, "GET", `agent_tasks?created_at=gte.${since}&select=status&limit=1000`).catch(() => []),
    sb(env, "GET", `agent_audit?tool=like.model:*&created_at=gte.${since}&select=ok,result&limit=1000`).catch(() => []),
    sb(env, "GET", `agent_audit?tool=eq.trace:v14:task&created_at=gte.${since}&select=result&limit=500`).catch(() => []),
    sb(env, "GET", `agent_tasks?status=eq.open&source=in.(owner,member)&created_at=lt.${encodeURIComponent(new Date(Date.now() - 3600e3).toISOString())}&select=id&limit=50`).catch(() => []),
    sb(env, "GET", `agent_pending?status=eq.pending&select=id&limit=50`).catch(() => []),
    checkDataGrants(env),
  ]);
  const tRows = Array.isArray(tasks) ? tasks : [];
  const done = tRows.filter((t: { status?: string }) => t.status === "done").length;
  const failed = tRows.filter((t: { status?: string }) => t.status === "failed").length;
  const open = tRows.filter((t: { status?: string }) => t.status === "open").length;
  const mRows = Array.isArray(modelAudit) ? modelAudit : [];
  const mOk = mRows.filter((r: { ok?: boolean }) => r.ok).length;
  const mFail = mRows.length - mOk;
  // v20: นับความล้มเหลวตามประเภท (cls=capability/quota/auth/transient ที่ mesh จดไว้)
  const clsOf = (r: { result?: unknown }) => (String(r.result ?? "").match(/cls=(\w+)/) || [])[1];
  const modelFailuresByClass = { capability: 0, quota: 0, auth: 0, transient: 0, unknown: 0 };
  for (const r of mRows as { ok?: boolean; result?: unknown }[]) {
    if (r.ok) continue;
    const c = clsOf(r);
    if (c && c in modelFailuresByClass) modelFailuresByClass[c as keyof typeof modelFailuresByClass]++;
    else modelFailuresByClass.unknown++;
  }
  const msOf = (rows: { result?: unknown }[]) => rows
    .map((r) => Number((String(r.result ?? "").match(/ms=(\d+)/) || [])[1]))
    .filter((n) => n > 0);
  const modelMs = msOf(mRows as { result?: unknown }[]);
  const taskMs = msOf(traceAudit as { result?: unknown }[]);

  // เครื่องมือที่ล้มบ่อยใน 24 ชม. (n≥5 และ fail≥60%) — ใช้ตัดสินว่าควรปิด/ซ่อม
  const toolRows = await sb(env, "GET", `agent_audit?tool=not.like.model:*&tool=neq.trace:v14:task&created_at=gte.${since}&select=tool,ok&limit=1000`).catch(() => []);
  const byTool: Record<string, { ok: number; fail: number }> = {};
  for (const r of (Array.isArray(toolRows) ? toolRows : []) as { tool?: string; ok?: boolean }[]) {
    const k = String(r.tool ?? "");
    if (!k) continue;
    const t = (byTool[k] ||= { ok: 0, fail: 0 });
    if (r.ok) t.ok++; else t.fail++;
  }
  const deadTools = Object.entries(byTool)
    .map(([tool, v]) => ({ tool, ...v, failRate: v.fail / (v.ok + v.fail) }))
    .filter((x) => x.ok + x.fail >= 5 && x.failRate >= 0.6)
    .sort((a, b) => b.failRate - a.failRate)
    .slice(0, 8);

  let disabledTools: string[] = [];
  try {
    const { disabledTools: dt } = await import("./tool-health.ts");
    disabledTools = await dt(env);
  } catch { /* ไม่มีข้อมูล = ว่าง */ }

  let modelHealth: SloSnapshot["modelHealth"] = { skipped: [], paused: [] };
  try {
    const { modelHealthSnapshot } = await import("./model-health.ts");
    modelHealth = await modelHealthSnapshot(env);
  } catch { /* ไม่มีข้อมูล = ว่าง */ }

  let budget: SloSnapshot["budget"] = null;
  try {
    const { autoBudgetLeft } = await import("./quota.ts");
    const b = await autoBudgetLeft(env);
    budget = { used: b.used, cap: b.cap };
  } catch { /* quota พัง = ไม่มีข้อมูล */ }

  const snap: SloSnapshot = {
    at: new Date().toISOString(),
    windowHours: 24,
    tasks: { total: tRows.length, done, failed, open, successRate: done + failed ? done / (done + failed) : null },
    model: { ok: mOk, fail: mFail, failRate: mRows.length ? mFail / mRows.length : null, p95Ms: pct(modelMs, 0.95) },
    modelFailuresByClass,
    taskP95Ms: pct(taskMs, 0.95),
    stuckOver60m: Array.isArray(stuck) ? stuck.length : 0,
    pendingApprovals: Array.isArray(pending) ? pending.length : 0,
    dataGrants: grants,
    deadTools,
    disabledTools,
    modelHealth,
    budget,
  };
  CACHE = { at: Date.now(), data: snap };
  // จดสถานะสิทธิ์ข้อมูลวันละครั้ง — กัน "fallback เงียบ" โดยไม่มีใครเห็น (รายงาน v20 ข้อ 5.5)
  if (grants.missing.length) {
    const cfg = await getConfig(env).catch(() => ({}));
    const key = `v20_grants_${new Date().toISOString().slice(0, 10)}`;
    if (!(cfg as Record<string, unknown>)[key]) {
      const { setConfig } = await import("../data/store.ts");
      await setConfig(env, key, grants.missing.join(",")).catch(() => {});
      await audit(env, "system", "v20:data_grants_missing", { missing: grants.missing }, true,
        `service_role อ่านตารางไม่ได้: ${grants.missing.join(", ")} — ระบบใช้ fallback`).catch(() => {});
    }
  }
  return snap;
}

/** บรรทัดสรุปสั้นสำหรับ /status (Discord) */
export function sloLine(s: SloSnapshot): string {
  const tr = s.tasks.successRate == null ? "?" : `${(s.tasks.successRate * 100).toFixed(1)}%`;
  const mr = s.model.failRate == null ? "?" : `${(s.model.failRate * 100).toFixed(1)}%`;
  const p95 = s.taskP95Ms == null ? "?" : s.taskP95Ms >= 1000 ? `${(s.taskP95Ms / 1000).toFixed(1)}s` : `${s.taskP95Ms}ms`;
  const grants = s.dataGrants.missing.length ? ` ⚠️ ข้อมูล ${s.dataGrants.missing.length} ตารางอ่านไม่ได้` : "";
  const dead = s.deadTools.length ? ` · เครื่องมือเสี่ยง ${s.deadTools.length}` : "";
  const topCls = Object.entries(s.modelFailuresByClass).sort((x, y) => y[1] - x[1]).find(([, n]) => n > 0);
  const clsLine = topCls ? ` (สาเหตุหลัก: ${topCls[0]} ${topCls[1]})` : "";
  const skipped = s.modelHealth.skipped.length ? ` · โมเดลข้ามถาวร ${s.modelHealth.skipped.length}` : "";
  return `📈 SLO 24 ชม.: งานสำเร็จ ${tr} · โมเดลล้ม ${mr}${clsLine} · งาน p95 ${p95} · ค้าง>60 นาที ${s.stuckOver60m}${dead}${skipped}${grants}`;
}
