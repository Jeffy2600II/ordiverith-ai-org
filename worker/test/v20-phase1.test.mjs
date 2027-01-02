// test/v20-phase1.test.mjs — v20 Phase 1: contracts + policy + model health
import { readFileSync } from "node:fs";
import { validateToolArgs, TOOL_CONTRACTS, contractOf, scopeAllows } from "../src/ops/contracts.ts";
import { classifyModelFailure } from "../src/ops/model-health.ts";
import { checkPolicy } from "../src/ops/policy.ts";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) สัญญาครอบคลุมเครื่องมือหลัก ═══
const need = ["discord_send_message", "dm_user", "discord_list_channels", "discord_overview", "discord_set_permissions", "discord_api", "note_write", "memory_search", "delegate", "ask_colleague", "message_colleague", "propose_initiative", "initiative_list", "initiative_update", "contact_owner", "discord_create_channel"];
ok("contracts: ครอบ 16 เครื่องมือหลัก", need.every((n) => !!TOOL_CONTRACTS[n]), `ขาด: ${need.filter((n) => !TOOL_CONTRACTS[n]).join(",")}`);
ok("contracts: ทุกตัวมี version + scope + idempotency", Object.values(TOOL_CONTRACTS).every((c) => c.version && c.requiredScope && c.idempotency));

// ═══ 2) validation จับ arg ผิดและบอกวิธีแก้ ═══
let v = validateToolArgs("discord_send_message", {});
ok("validate: ขาด channel+content = error บอกชื่อ field", !v.ok && v.errors.join(" ").includes("channel") && v.errors.join(" ").includes("content"));
v = validateToolArgs("discord_send_message", { channel: "ai-staff", content: "สวัสดี" });
ok("validate: args ถูก = ผ่าน", v.ok);
v = validateToolArgs("discord_send_message", { channel: "ai-staff", content: "" });
ok("validate: content ว่าง = ไม่ผ่าน", !v.ok && /content/.test(v.errors.join(" ")));
v = validateToolArgs("discord_api", { method: "FETCH", path: "/x" });
ok("validate: method ผิด enum = แจ้งค่าที่รับได้", !v.ok && /GET \| POST/.test(v.errors.join(" ")));
v = validateToolArgs("delegate", { role: "cto" });
ok("validate: ขาด goal = แจ้ง", !v.ok && /goal/.test(v.errors.join(" ")));
v = validateToolArgs("propose_initiative", { title: "x", objective: "สั้น" });
ok("validate: title/objective สั้นเกิน = แจ้งความยาวขั้นต่ำ", !v.ok && /title/.test(v.errors.join(" ")) && /objective/.test(v.errors.join(" ")));
v = validateToolArgs("discord_create_channel", { name: "test-room" });
ok("validate: discord_create_channel ผ่าน", v.ok);
v = validateToolArgs("discord_send_message", { channel: "ai-staff", content: "   " });
ok("validate: content ช่องว่างล้วน = ไม่ผ่าน (เคสจริง Discord 400)", !v.ok && /ขาด argument "content"/.test(v.errors.join(" ")));
v = validateToolArgs("memory_search", {});
ok("validate: memory_search ขาด q = แจ้ง", !v.ok && /q/.test(v.errors.join(" ")));
v = validateToolArgs("unknown_tool_x", { anything: 1 });
ok("validate: เครื่องมือไม่มีสัญญา = ผ่านไปตามเส้นทางเดิม", v.ok);
v = validateToolArgs("note_write", { key: "k", value: "x".repeat(1600) });
ok("validate: value ยาวเกิน = แจ้งให้ย่อ", !v.ok && /ย่อ/.test(v.errors.join(" ")));

// ═══ 3) scope ═══
ok("scope: cto ใช้ discord:channels:write ได้", scopeAllows("cto", "discord:channels:write"));
ok("scope: ทุก role อ่าน guild ได้", ["ceo", "coo", "cto", "cmo", "chro"].every((r) => scopeAllows(r, "discord:guild:read")));
// v20.1c: bug จริง — CMO โพสต์ข้อความ/สร้างช่องถูก policy บล็อกทั้งที่ tool.roles ให้ (scope เดิมไม่มี cmo)
ok("scope: cmo โพสต์ข้อความได้ (แก้ bug v20.1)", scopeAllows("cmo", "discord:messages:write"));
ok("scope: cmo สร้างช่องได้ (แก้ bug v20.1)", scopeAllows("cmo", "discord:channels:write"));
ok("scope: chro ตั้งสิทธิ์ช่องได้", scopeAllows("chro", "discord:permissions:write"));
ok("scope: cmo ตั้งสิทธิ์ช่องไม่ได้ (ตาม tool.roles ของ set_permissions)", !scopeAllows("cmo", "discord:permissions:write"));

// ═══ 3b) invariant: policy scope ต้องไม่เข้มกว่า tool.roles (ทุกเครื่องมือที่มีสัญญา) ═══
// อ่าน tool.roles จาก tools.js แล้วเทียบว่า role ที่ tool อนุญาตทุกตัวต้องผ่าน scopeAllows ด้วย
// (กัน class ของ bug ที่สองชั้นสิทธิ์ขัดกัน — policy บล็อกสิ่งที่ tool อนุญาต)
{
  const src = readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8");
  const ALL = ["ceo", "coo", "cto", "cmo", "chro"];
  const toolRoles = {};
  for (const m of src.matchAll(/^  (\w+): \{\s*\n\s+risk: "[^"]+", roles: (ROLES|\[[^\]]*\])/gm)) {
    const [, name, rolesExpr] = m;
    toolRoles[name] = rolesExpr === "ROLES" ? ALL : [...rolesExpr.matchAll(/"(.*?)"/g)].map((x) => x[1]);
  }
  const mismatches = [];
  for (const [name, c] of Object.entries(TOOL_CONTRACTS)) {
    const roles = toolRoles[name];
    if (!roles) continue; // เครื่องมือไม่อยู่ใน tools.js (เช่น อยู่ไฟล์อื่น) — ข้าม
    for (const r of roles) {
      if (!scopeAllows(r, c.requiredScope)) mismatches.push(`${name}: ${r} ผ่าน tool.roles แต่ policy scope ${c.requiredScope} บล็อก`);
    }
  }
  ok("invariant: policy ไม่เข้มกว่า tool.roles (ทุก contract × ทุก role)", mismatches.length === 0, mismatches.slice(0, 3).join(" · "));
  ok("invariant: อ่าน tool.roles ได้อย่างน้อย 16 เครื่องมือ (regex ยังตรงโครงสร้าง)", Object.keys(toolRoles).length >= 16, `ได้ ${Object.keys(toolRoles).length}`);
}

// ═══ 3c) invariant: ชื่อ argument ของ contract ต้องตรง tool schema / needArg ═══
// บทเรียนจากเคสจริง (2 ม.ค. 2027): contract ของ memory_search ประกาศ "q" แต่ schema ที่โมเดลเห็น
// และ needArg ของ run() ใช้ "query" — โมเดลส่งถูกตาม schema ก็โดน contract ปฏิเสธทุกครั้ง
// จน breaker ปิดเครื่องมือ (ตรวจพบจาก /internal/slo: memory_search ล้ม 8/8) — invariant นี้กัน class
// ของ bug "ชื่อ field เพี้ยนระหว่างสองฝั่ง" กลับมา
{
  const src = readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8");
  // ตัดเนื้อ string ทิ้งก่อน parse (description มี {} ในตัว เช่น "{id}" ทำให้ regex flat-block พลาด)
  const stripped = src.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  // แยกบล็อกของแต่ละเครื่องมือ (key: { ... } ที่ indent 2 space ใน TOOLS)
  const toolBlocks = {};
  {
    const lines = stripped.split("\n");
    let cur = null, depth = 0, buf = [];
    for (const ln of lines) {
      const m = ln.match(/^  (\w+): \{$/);
      if (depth === 0 && m) { cur = m[1]; buf = []; depth = 1; continue; }
      if (cur) {
        buf.push(ln);
        depth += (ln.match(/\{/g) || []).length - (ln.match(/\}/g) || []).length;
        if (depth === 0) { toolBlocks[cur] = buf.join("\n"); cur = null; }
      }
    }
  }
  const argProblems = [];
  let checkedTools = 0;
  for (const [name, c] of Object.entries(TOOL_CONTRACTS)) {
    const block = toolBlocks[name];
    if (!block) continue; // เครื่องมืออยู่ไฟล์อื่น — ไม่ตรวจฝั่งนี้
    checkedTools++;
    const argsMatch = block.match(/\n\s*args: \{([^{}]*)\}/); // flat block (หลังตัด string แล้วไม่มี brace ซ้อน)
    const schemaKeys = new Set(argsMatch ? [...argsMatch[1].matchAll(/(\w+)\s*:/g)].map((x) => x[1]) : []);
    const needKeys = new Set([...block.matchAll(/needArg\(a, "(\w+)"\)/g)].map((x) => x[1]));
    const contractKeys = Object.keys(c.args);
    const requiredKeys = contractKeys.filter((k) => c.args[k].required);
    const known = (k) => schemaKeys.has(k) || needKeys.has(k);
    for (const k of requiredKeys) if (!known(k)) argProblems.push(`${name}: contract required "${k}" แต่ schema/needArg ไม่มีชื่อนี้`);
    for (const k of needKeys) if (!contractKeys.includes(k)) argProblems.push(`${name}: run() needArg "${k}" แต่ contract ไม่มี field นี้`);
    for (const k of contractKeys) if (!known(k)) argProblems.push(`${name}: contract มี "${k}" แต่ schema ไม่ประกาศให้โมเดลเห็น`);
  }
  ok("invariant: ชื่อ arg ของ contract ตรง schema/needArg ทุกตัว (กัน bug แบบ memory_search q/query)", argProblems.length === 0, argProblems.slice(0, 3).join(" · "));
  ok("invariant: ตรวจฝั่ง tools.js ได้อย่างน้อย 14 เครื่องมือที่มีสัญญา (regex ยังตรงโครงสร้าง)", checkedTools >= 14, `ได้ ${checkedTools}`);
  // regression เคสจริง: โมเดลส่ง query ตาม schema ต้องผ่าน contract
  const vms = validateToolArgs("memory_search", { query: "สุขภาพ" });
  ok("regression: memory_search รับ query (ตาม schema ที่โมเดลเห็น) ผ่าน contract", vms.ok, vms.errors.join(" · "));
}

// ═══ 4) policy: idempotency guard (ใช้ mock fetch) ═══
{
  const cfgStore = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/rest/v1/agent_config")) {
      if ((init.method ?? "GET") === "GET") {
        return new Response(JSON.stringify(Object.entries(cfgStore).map(([key, value]) => ({ key, value }))), { status: 200 });
      }
      try { const b = JSON.parse(String(init.body ?? "{}")); if (b.key) cfgStore[b.key] = b.value; } catch {}
      return new Response("[]", { status: 200 });
    }
    return new Response("[]", { status: 200 });
  };
  const env = { SUPABASE_URL: "http://mock", SUPABASE_SERVICE_KEY: "k" };
  // discord_create_channel = guarded
  const p1 = await checkPolicy(env, "ceo", "discord_create_channel", { name: "test-guard-room" });
  ok("policy: ครั้งแรกผ่าน + ได้ guardKey", p1.pass && !!p1.guardKey);
  const { markGuardDone } = await import("../src/ops/policy.ts");
  await markGuardDone(env, p1.guardKey);
  const p2 = await checkPolicy(env, "ceo", "discord_create_channel", { name: "test-guard-room" });
  ok("policy: ครั้งที่สองถูกกัน (ภายใน 5 นาที)", !p2.pass && /ห้ามสร้างซ้ำ/.test(p2.reason ?? ""));
  const p3 = await checkPolicy(env, "ceo", "discord_create_channel", { name: "ห้องอื่น" });
  ok("policy: ชื่อคนละอัน = ผ่าน (guard เฉพาะตัวตนเดียวกัน)", p3.pass);
  // เครื่องมือ non-guarded ไม่ถูกกัน
  const p4 = await checkPolicy(env, "ceo", "note_write", { key: "k", value: "v" });
  ok("policy: note_write (natural) ไม่ถูกกัน", p4.pass && !p4.guardKey);
}

// ═══ 5) จำแนกประเภทความล้มเหลวของโมเดล ═══
ok("classify: 5006 oneOf = capability", classifyModelFailure(400, "5006: Error: oneOf at '/' not met, required properties") === "capability");
ok("classify: required properties = capability", classifyModelFailure(400, "Invalid request: required properties at '/' are 'prompt'") === "capability");
ok("classify: model not found = capability", classifyModelFailure(404, "The model llama-x does not exist") === "capability");
ok("classify: 429 = quota", classifyModelFailure(429, "Rate limit reached for model") === "quota");
ok("classify: 4006 daily = quota", classifyModelFailure(400, "4006 daily free allocation exceeded") === "quota");
ok("classify: token exhausted = quota", classifyModelFailure(429, "Token Exhausted") === "quota");
ok("classify: 401 = auth", classifyModelFailure(401, "invalid api key") === "auth");
ok("classify: token expired = auth", classifyModelFailure(200, "token expired or incorrect") === "auth");
ok("classify: 403 empty = transient (IP-block)", classifyModelFailure(403, "Forbidden") === "transient");
ok("classify: 500 = transient", classifyModelFailure(500, "internal error") === "transient");
ok("classify: timeout = transient", classifyModelFailure(undefined, "timeout of 12000ms exceeded") === "transient");

// ═══ 6) model health persist (behavior) ═══
{
  const cfgStore = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/rest/v1/agent_config")) {
      if ((init.method ?? "GET") === "GET") {
        return new Response(JSON.stringify(Object.entries(cfgStore).map(([key, value]) => ({ key, value }))), { status: 200 });
      }
      try { const b = JSON.parse(String(init.body ?? "{}")); if (b.key) cfgStore[b.key] = b.value; } catch {}
      return new Response("[]", { status: 200 });
    }
    return new Response("[]", { status: 200 });
  };
  const env = { SUPABASE_URL: "http://mock", SUPABASE_SERVICE_KEY: "k" };
  const { recordModelFailure, modelSkippedReason, modelHealthSnapshot, clearModelHealth } = await import("../src/ops/model-health.ts");
  await recordModelFailure(env, "workers-ai", "test/model-a", "capability", "5006 oneOf");
  const r1 = await modelSkippedReason(env, "workers-ai", "test/model-a");
  ok("model-health: capability → ถูกข้ามถาวร", !!r1 && /ถูกข้ามถาวร/.test(r1));
  await recordModelFailure(env, "groq", "test/model-b", "auth", "401 token expired");
  const r2 = await modelSkippedReason(env, "groq", "test/model-b");
  ok("model-health: auth → พัก 6 ชม. พร้อมบอกให้เปลี่ยน key", !!r2 && /เปลี่ยน key/.test(r2));
  const snap = await modelHealthSnapshot(env);
  ok("model-health: snapshot แสดง skipped/paused", snap.skipped.length === 1 && snap.paused.length === 1);
  const n = await clearModelHealth(env, "workers-ai");
  ok("model-health: clear เฉพาะ provider", n === 1);
  const snap2 = await modelHealthSnapshot(env);
  ok("model-health: หลัง clear เหลือ groq", snap2.skipped.length === 0 && snap2.paused.length === 1);
}

// ═══ 7) ต่อสายจริงในโค้ด (static contract) ═══
const tools = readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8");
const mesh = readFileSync(new URL("../src/mesh/mesh.js", import.meta.url), "utf8");
ok("tools: execTool เรียก validateToolArgs + checkPolicy", tools.includes("validateToolArgs(name, a)") && tools.includes("checkPolicy(env, role, name, a)"));
ok("tools: markGuardDone หลังสำเร็จ", tools.includes("markGuardDone(env, policy.guardKey)"));
ok("mesh: workers-ai ตรวจ modelSkippedReason ก่อนยิง", mesh.includes('modelSkippedReason(env, "workers-ai", modelName)'));
ok("mesh: groq ตรวจ modelSkippedReason ก่อนยิง", mesh.includes('modelSkippedReason(env, "groq", modelName)'));
ok("mesh: groq error จด cls= ใน audit", /cls=\$\{clsG\}/.test(mesh));
ok("mesh: workers-ai ใช้ classifyModelFailure", mesh.includes("classifyModelFailure(undefined, String(err.message))"));

// ═══ 8) v20.1e: queue consumer ต้อง tolerate body แบบ object (แก้ด้วยหลักฐาน wrangler tail) ═══
{
  const idxSrc = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  ok("queue: consumer รองรับ body ที่เป็น object แล้ว (ไม่ JSON.parse ตาย — เคสจริง '[object Object]')",
    /typeof m\.body === "string"/.test(idxSrc) && !/const b = JSON\.parse\(m\.body\)/.test(idxSrc));
}

console.log(`\n═══ v20 phase-1 tests: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
if (FAIL.length) { console.log("พัง:\n" + FAIL.map((x) => "  ✗ " + x).join("\n")); process.exit(1); }
console.log("✓ ผ่านทั้งหมด");

