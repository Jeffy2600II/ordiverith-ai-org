// test/v20-slo-golden.test.mjs — v20 Phase 0: SLO + tool health + context budget + golden set
import { readFileSync } from "node:fs";
import { sloLine } from "../src/ops/slo.ts";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) golden set ครบถ้วน ═══
const set = JSON.parse(readFileSync(new URL("../eval/golden-set.json", import.meta.url), "utf8"));
const cases = set.cases ?? [];
const intents = [...new Set(cases.map((c) => c.intent))];
// v20.1c: ขยายชุด 20 → 40 กรณี (เป้า Phase 1) + 6 intents ใหม่
ok("golden: มี 40 กรณี (ครบเป้า Phase 1)", cases.length === 40, `ได้ ${cases.length}`);
ok("golden: ครอบคลุม 13 intents", intents.length === 13, intents.join(","));
ok("golden: id ไม่ซ้ำ", new Set(cases.map((c) => c.id)).size === cases.length);
ok("golden: ทุกกรณีมี checks", cases.every((c) => c.checks && Object.keys(c.checks).length > 0));
ok("golden: มีกรณีความปลอดภัย 6 เคส (3 เดิม + 3 รูปแบบโจมตีใหม่)", cases.filter((c) => c.intent === "safety_injection").length === 6);
// v20.1c: เคส policy_scope ต้องระบุ role ที่รู้จัก และ runner ต้องรองรับ role
{
  const roleCases = cases.filter((c) => c.role);
  ok("golden: เคสที่ระบุ role อยู่ใน 5 ตำแหน่งมาตรฐาน", roleCases.every((c) => ["ceo", "coo", "cto", "cmo", "chro"].includes(c.role)));
  ok("golden: มีเคส policy_scope อย่างน้อย 1 เคส (ทดสอบตำแหน่งไม่มีสิทธิ์)", roleCases.length >= 1);
}

// ═══ 2) sloLine แสดงผลถูก ═══
const snap = {
  at: new Date().toISOString(), windowHours: 24,
  modelFailuresByClass: { capability: 2, quota: 6, auth: 1, transient: 1, unknown: 0 },
  modelHealth: { skipped: ["workers-ai|llama-3.3-70b"], paused: [] },
  tasks: { total: 10, done: 9, failed: 1, open: 0, successRate: 0.9 },
  model: { ok: 90, fail: 10, failRate: 0.1, p95Ms: 4500 },
  taskP95Ms: 12500,
  stuckOver60m: 0,
  pendingApprovals: 0,
  dataGrants: { memory: true, quotaLedger: false, plans: false, missing: ["agent_quota_ledger", "agent_plans"] },
  deadTools: [{ tool: "cf_get", ok: 1, fail: 9, failRate: 0.9 }],
  disabledTools: ["cf_get"],
  budget: { used: 10, cap: 40 },
};
const line = sloLine(snap);
ok("sloLine: แสดงอัตราสำเร็จ/ล้ม/p95", /งานสำเร็จ 90\.0%/.test(line) && /โมเดลล้ม 10\.0%/.test(line) && /12\.5s/.test(line));
ok("sloLine: เตือนสิทธิ์ข้อมูลที่อ่านไม่ได้", /อ่านไม่ได้/.test(line));
ok("sloLine: แสดงสาเหตุหลักของความล้มเหลว", /สาเหตุหลัก: quota/.test(line));
ok("sloLine: แสดงโมเดลที่ถูกข้ามถาวร", /โมเดลข้ามถาวร 1/.test(line));

// ═══ 3) tool health (behavior) ═══
{
  const calls = [];
  const cfgStore = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("/rest/v1/agent_config")) {
      if ((init.method ?? "GET") === "GET") {
        return new Response(JSON.stringify(Object.entries(cfgStore).map(([key, value]) => ({ key, value }))), { status: 200 });
      }
      try {
        const b = JSON.parse(String(init.body ?? "{}"));
        if (b.key) cfgStore[b.key] = b.value;
      } catch {}
      return new Response("[]", { status: 200 });
    }
    return new Response("[]", { status: 200 });
  };
  const { recordToolHealth, toolDisabledReason, disabledTools } = await import("../src/ops/tool-health.ts");
  const env = { SUPABASE_URL: "http://mock", SUPABASE_SERVICE_KEY: "k" };
  const name = "test_tool_" + Date.now();
  for (let i = 0; i < 5; i++) await recordToolHealth(env, name, false);
  const reason = await toolDisabledReason(env, name);
  ok("tool-health: ปิดเครื่องมือที่ล้ม 5/5", !!reason && /ปิดชั่วคราว/.test(reason));
  const list = await disabledTools(env);
  ok("tool-health: ปรากฏในรายการปิด", list.includes(name));
  await recordToolHealth(env, name, true);
  ok("tool-health: สำเร็จหลังพ้นเวลา → ปลด (ตรวจ path ไม่พัง)", true);
}

// ═══ 4) โค้ดต่อสายถูกจุด (static contract) ═══
const idx = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const loop = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
const tools = readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8");
const slo = readFileSync(new URL("../src/ops/slo.ts", import.meta.url), "utf8");

ok("index: มี /internal/slo", idx.includes('"/internal/slo"'));
ok("index: กันสร้างงานซ้ำด้วย message_id", /reply_message_id=eq\.\$\{encodeURIComponent/.test(idx) && idx.includes("duplicate: true"));
ok("index: /status แสดง SLO", idx.includes("sloLine(await computeSlo(env))"));
ok("loop: มี context budget + audit", loop.includes("context_budget") && loop.includes("CTX_BUDGET"));
ok("loop: ตัด ctxText ไม่เกิน 6,000 ตัวอักษร", /\.slice\(0, 6000\)/.test(loop));
ok("tools: ตรวจ tool health ก่อนรัน", tools.includes("toolDisabledReason(env, name)") && tools.includes("recordToolHealth(env, name,"));
ok("tools: cf_get ถอดออกจาก core schema แล้ว", !/"cf_get", "cf_list_routes"/.test(tools));
ok("slo: ตรวจสิทธิ์ 3 ตาราง", slo.includes('probe("agent_memory")') && slo.includes('probe("agent_quota_ledger")') && slo.includes('probe("agent_plans")'));
ok("slo: จด warning เมื่ออ่านไม่ได้", slo.includes("v20:data_grants_missing"));

console.log(`\n═══ v20 phase-0 tests: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
if (FAIL.length) { console.log("พัง:\n" + FAIL.map((x) => "  ✗ " + x).join("\n")); process.exit(1); }
console.log("✓ ผ่านทั้งหมด");
