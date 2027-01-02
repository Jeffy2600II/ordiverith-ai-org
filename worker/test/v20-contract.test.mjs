// test/v20-contract.test.mjs — v20.3 Phase 3: contract tests Worker↔Gateway แบบบังคับใช้จริงสองฝั่ง
// ═══════════════════════════════════════════════════════════════════════════
// เหตุผล (รายงาน v20 ADR-6 + แผนเฟส 3): การย้าย TS แบบ strangler fig ต้องมี "ข้อตกลงที่ตรวจได้"
//   ก่อนย้าย ไม่ใช่ความรู้สึกว่าหน้าตาเหมือนเดิม — ชุดเดิม (test/suites/contract.test.mjs)
//   เป็น string-matching อย่างเดียว รอบนี้เพิ่มสามชั้น:
//     1. contract JSON เป็น source of truth ตัวเดียว (worker/contract/gateway-api.v1.json)
//     2. ฝั่ง gateway: แกะโค้ดจริง (GATEWAY_CODE) → ทุก path/ฟิลด์ที่ส่ง/ฟิลด์ที่อ่าน ต้องประกาศใน contract
//     3. ฝั่ง worker: boot ตัวจริง (shim index.js เฉพาะ 3 จุดที่ Node รันไม่ได้) + mock แค่เครือข่าย
//        (Supabase/Discord) → ยิง request ตาม contract แล้วเช็ค response ตาม contract ครบทุก field
//   หลักการ mock: mock เครือข่าย ไม่ mock ตรรกะ — ทุกอย่างหลัง fetch คือโค้ดจริงที่ deploy จริง
// ═══════════════════════════════════════════════════════════════════════════
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const SRC_URL = pathToFileURL(SRC_DIR).href; // file:///home/.../worker/src

// ═══ 0) contract JSON — โหลดได้ + โครงสร้างครบ (source of truth ต้องไม่เสียตัวเอง) ═══
const contract = JSON.parse(readFileSync(path.join(ROOT, "contract", "gateway-api.v1.json"), "utf8"));
const eps = contract.endpoints ?? {};
{
  ok("contract: มี 3 endpoint หลักของ gateway ครบ",
    !!eps["/internal/bootstrap"] && !!eps["/internal/task"] && !!eps["/internal/edit-status"]);
  const types = new Set(["boolean", "string", "string|null", "number", "number|null"]);
  let bad = [];
  for (const [ep, def] of Object.entries(eps)) {
    for (const [grp, fields] of Object.entries({ request: def.request ?? {}, response: def.response ?? {} })) {
      for (const [f, spec] of Object.entries(fields)) {
        if (spec && typeof spec === "object" && spec.type && !types.has(spec.type) && !String(spec.type).startsWith("array<")) bad.push(`${ep}.${grp}.${f}=${spec.type}`);
      }
    }
  }
  ok("contract: ทุก field ใช้ type ที่รู้จัก (ไม่มี type เถื่อน)", bad.length === 0, bad.join(","));
  ok("contract: /internal/task ประกาศ status enum 3 ค่า",
    JSON.stringify(eps["/internal/task"].response.status.enum) === JSON.stringify(["done", "queued", "pending"]));
}

// แกะ keys ของ object literal ตัวแรกหลัง marker — scan วงเล็บปีกกาแบบสมดุล (กันล้นไปโดน object ถัดไป)
function objectKeysAfter(code, marker) {
  const at = code.indexOf(marker);
  if (at < 0) return [];
  const open = code.indexOf("{", at + marker.length);
  if (open < 0) return [];
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") {
      depth--;
      if (depth === 0) {
        const block = code.slice(open, i + 1);
        return [...new Set([...block.matchAll(/[{,\s]([a-z_][a-z0-9_]*)\s*[:,]/g)].map((m) => m[1]))];
      }
    }
  }
  return [];
}

// ═══ 1) ฝั่ง gateway: ทุกอย่างที่โค้ดจริงส่ง/อ่าน ต้องอยู่ใน contract ═══
const gw = readFileSync(path.join(SRC_DIR, "platform", "gateway.js"), "utf8");
// gateway.js เก็บโค้ดเป็น string — ดึงส่วนใน String.raw`...` มาวิเคราะห์
const gwCode = gw.slice(gw.indexOf("String.raw`") + 11, gw.lastIndexOf("`"));
{
  // 1.1 ทุก path ที่ gateway เรียก worker ต้องประกาศใน contract (หรือเป็น /gateway.js bootstrap โค้ด)
  const called = [...gwCode.matchAll(/callWorker\(\s*"([^"]+)"/g)].map((m) => m[1]);
  const fetched = [...gwCode.matchAll(/WORKER_BASE \+ "([^"]+)"/g)].map((m) => m[1]);
  const all = [...new Set([...called, ...fetched])];
  ok("gateway: เรียกแค่ endpoint ที่ประกาศใน contract", all.length > 0 && all.every((p) => eps[p] || p === "/gateway.js"),
    `เรียกจริง: ${all.join(", ")}`);
  ok("gateway: ใช้ 3 endpoint หลักครบตาม contract",
    all.includes("/internal/bootstrap") && all.includes("/internal/task") && all.includes("/internal/edit-status"));

  // 1.2 ฟิลด์ที่ gateway ส่งไป /internal/task — แกะ object literal แบบสมดุลวงเล็บ
  const sentKeys = objectKeysAfter(gwCode, 'callWorker("/internal/task",');
  const declaredReq = Object.keys(eps["/internal/task"].request);
  const unknownSent = sentKeys.filter((k) => !declaredReq.includes(k));
  ok("gateway: ฟิลด์ที่ส่งเข้า /internal/task อยู่ใน contract ครบ (ไม่มีฟิลด์หลุด)",
    sentKeys.length > 0 && unknownSent.length === 0, `หลุด: ${unknownSent.join(",") || "ไม่มี"}`);
  ok("gateway: ส่ง message_id เป็น idempotency key (v20)", sentKeys.includes("message_id"));

  // 1.3 ฟิลด์ที่ gateway อ่านจากคำตอบ worker — ต้องประกาศใน contract.response
  const readOut = [...new Set([...gwCode.matchAll(/out\.([a-z_]+)/g)].map((m) => m[1]))];
  const declaredRes = Object.keys(eps["/internal/task"].response);
  const unknownRead = readOut.filter((k) => !declaredRes.includes(k));
  ok("gateway: ฟิลด์คำตอบที่อ่าน (out.*) อยู่ใน contract ครบ", unknownRead.length === 0,
    `อ่านจริง: ${readOut.join(",")} · ไม่ประกาศ: ${unknownRead.join(",")}`);

  // 1.4 ฟิลด์ bootstrap ที่ gateway อ่าน (BOOT.*) ต้องอยู่ใน /internal/bootstrap.response
  const readBoot = [...new Set([...gwCode.matchAll(/BOOT\.([a-z_]+)/g)].map((m) => m[1]))];
  const declaredBoot = Object.keys(eps["/internal/bootstrap"].response);
  const unknownBoot = readBoot.filter((k) => !declaredBoot.includes(k));
  ok("gateway: ฟิลด์ bootstrap ที่อ่าน (BOOT.*) อยู่ใน contract ครบ", unknownBoot.length === 0,
    `อ่านจริง: ${readBoot.join(",")}`);

  // 1.5 edit-status: ฟิลด์ที่ส่งตรงตาม contract
  const editKeys = objectKeysAfter(gwCode, 'callWorker("/internal/edit-status",');
  const declaredEdit = Object.keys(eps["/internal/edit-status"].request);
  ok("gateway: ฟิลด์ /internal/edit-status ตรง contract",
    ["channel_id", "message_id", "text"].every((k) => editKeys.includes(k)) && editKeys.every((k) => declaredEdit.includes(k)),
    `ส่งจริง: ${editKeys.join(",")}`);
}

// ═══ 2) ฝั่ง worker (static): ทุกฟิลด์ request ที่ handler อ่าน ต้องประกาศใน contract ═══
const idx = readFileSync(path.join(SRC_DIR, "index.js"), "utf8");
{
  const start = idx.indexOf('url.pathname === "/internal/task"');
  const end = idx.indexOf('url.pathname === "/internal/bind"');
  const region = start >= 0 && end > start ? idx.slice(start, end) : "";
  const reads = [...new Set([...region.matchAll(/body\.([a-z_]+)/g)].map((m) => m[1]))];
  const declaredReq = Object.keys(eps["/internal/task"].request);
  const unknown = reads.filter((k) => !declaredReq.includes(k));
  ok("worker: ทุกฟิลด์ request ที่อ่าน (body.*) ประกาศใน contract แล้ว",
    region.length > 0 && unknown.length === 0, `อ่านจริง: ${reads.join(",")} · ไม่ประกาศ: ${unknown.join(",")}`);
  // ข้อตกลง 2 ทาง: ทุกฟิลด์ที่ gateway ส่ง worker ต้องอ่านจริง (ไม่มีฟิลด์ตายสะสม)
  const sentFromGw = ["role", "question", "user_id", "username", "channel_id", "channel_name", "message_id", "channel_context"];
  const dead = sentFromGw.filter((k) => !reads.includes(k));
  ok("round-trip: ทุกฟิลด์ที่ gateway ส่ง worker อ่านจริง (ไม่มีฟิลด์ตาย)", dead.length === 0, `ตาย: ${dead.join(",")}`);
}

// ═══ 3) ฝั่ง worker (behavioral): boot ตัวจริง + mock เครือข่าย ═══
// shim index.js เฉพาะ 3 จุดที่ Node รันไม่ได้: (1) processTask → stub คุมผลได้ (2) MaintenanceFlow
//   (3) re-export AgentTaskFlow — สองอันนี้ import "cloudflare:workers" ที่มีเฉพาะบน Cloudflare
//   นอกนั้นทุก import ชี้ไปไฟล์จริง (rewrite เป็น absolute URL) — ตรรกะที่ถูกทดสอบคือของจริงทั้งหมด
let shimOk = true;
try {
  let code = idx
    .replace('import { processTask } from "./conversation/loop.js";',
      'const processTask = (...a) => globalThis.__CT_DEPS.processTask(...a);')
    .replace('import { MaintenanceFlow } from "./ops/flows.ts";', 'class MaintenanceFlow {}')
    .replace('export { AgentTaskFlow } from "./ops/task-flow.ts";', '');
  // rewrite relative imports → absolute file URL (shim อยู่ /tmp)
  code = code
    .replace(/(from\s+)"\.\/([^"]+)"/g, (_m, pre, p) => `${pre}"${SRC_URL}/${p}"`)
    .replace(/import\("\.\/([^"]+)"\)/g, (_m, p) => `import("${SRC_URL}/${p}")`);
  mkdirSync("/tmp/v20contract", { recursive: true });
  writeFileSync("/tmp/v20contract/index.shim.mjs", code);
} catch (e) { shimOk = false; ok("shim: เตรียม index.js สำหรับ Node ได้", false, e.message); }

if (shimOk) {
  const worker = (await import("/tmp/v20contract/index.shim.mjs")).default;
  const { clearConfigCache } = await import(pathToFileURL(path.join(SRC_DIR, "data", "store.ts")).href);

  // ── fake Supabase (PostgREST เทียม — schema ตรง production) + capture Discord ──
  const makeFakeWorld = () => {
    const configRows = [{ key: "owner_id", value: "1478068216332026010" }];
    const tasks = new Map(); let nextId = 1;
    const audits = []; const discordCalls = []; const sbCalls = [];
    const respond = (data, status = 200) => new Response(data === null ? null : JSON.stringify(data), { status });
    return {
      tasks, audits, discordCalls, sbCalls,
      fetch: async (input, init = {}) => {
        const url = typeof input === "string" ? input : input.url;
        const method = (init.method ?? (typeof input === "object" ? input.method : "GET") ?? "GET").toUpperCase();
        if (url.startsWith("https://fake.supabase.co/")) {
          const u = new URL(url);
          const [table, qs = ""] = u.pathname.replace("/rest/v1/", "").split("?");
          const params = new URLSearchParams(qs);
          const body = init.body ? JSON.parse(init.body) : undefined;
          sbCalls.push({ table, method, params: qs, body });
          if (table === "agent_config" && method === "GET") return respond(configRows);
          if (table === "agent_config" && method === "POST") { configRows.push(body); return respond(null, 201); }
          if (table === "agent_tasks" && method === "POST") {
            const row = { id: nextId++, status: "open", steps: 0, attempts: 0, created_at: new Date().toISOString(), ...body };
            tasks.set(row.id, row); return respond([row], 201);
          }
          if (table === "agent_tasks" && method === "GET") {
            let rows = [...tasks.values()];
            const rid = params.get("reply_message_id")?.replace("eq.", "");
            const gte = params.get("created_at")?.replace("gte.", "");
            if (rid) rows = rows.filter((r) => String(r.reply_message_id) === rid);
            if (gte) rows = rows.filter((r) => r.created_at >= gte);
            const sel = params.get("select");
            if (sel) rows = rows.map((r) => Object.fromEntries(sel.split(",").map((f) => [f, r[f]])));
            return respond(rows.slice(0, Number(params.get("limit") ?? 100)));
          }
          if (table === "agent_tasks" && method === "PATCH") {
            const id = Number(params.get("id")?.replace("eq.", ""));
            const row = tasks.get(id); if (row) Object.assign(row, body);
            return respond(row ? [row] : []);
          }
          if (table === "agent_audit" && method === "POST") { audits.push(body); return respond(null, 201); }
          if (table.startsWith("rpc/")) return respond([]);
          if (table === "agent_quota_ledger") return respond([]);
          throw new Error(`fake sb ไม่รองรับ: ${method} ${table}`);
        }
        if (url.includes("discord.com/api/")) {
          discordCalls.push({ url, method, body: init.body ? JSON.parse(init.body) : null });
          if (url.endsWith("/typing")) return respond({});
          return respond({ id: `dc-msg-${discordCalls.length}` });
        }
        return respond({ error: "unknown host" }, 404);
      },
    };
  };

  const env = {
    INTERNAL_SECRET: "test-secret",
    SUPABASE_URL: "https://fake.supabase.co",
    SUPABASE_SERVICE_KEY: "sb_fake_key_eyJ",
    DISCORD_BOT_TOKEN: "discord-token-123",
    DISCORD_APP_ID: "111222333444",
  };
  const ctx = { waitUntil: (p) => { try { p?.catch?.(() => {}); } catch { /* ignore */ } } };
  const call = async (pathname, { method = "GET", secret = "test-secret", body } = {}) => {
    const req = new Request(`https://worker.test${pathname}`, {
      method,
      headers: { ...(secret ? { "x-internal-secret": secret } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return worker.fetch(req, env, ctx);
  };
  const gatewayTaskBody = (over = {}) => ({
    role: "cto", question: "สรุปสถานะระบบหน่อย", user_id: "1478068216332026010",
    username: "jeffy_test", channel_id: "999000111", channel_name: "general",
    message_id: "msg-abc-1", channel_context: [{ t: "สวัสดีครับ", b: false, u: "สมาชิก" }],
    ...over,
  });

  // 3.1 ความปลอดภัย: secret ผิด = 401 (ทุก endpoint)
  {
    const w = makeFakeWorld(); globalThis.__CT_DEPS = { processTask: async () => ({ done: true }) };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const r1 = await call("/internal/task", { method: "POST", secret: "wrong", body: gatewayTaskBody() });
      const r2 = await call("/internal/bootstrap", { secret: "wrong" });
      const r3 = await call("/internal/bootstrap", { secret: "" });
      ok("security: secret ผิด/ไม่ส่ง = 401 ทุก endpoint", r1.status === 401 && r2.status === 401 && r3.status === 401);
      ok("security: ไม่แตะ Supabase เลยเมื่อ secret ผิด", w.sbCalls.length === 0);
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.2 bootstrap: ครบทุก field ตาม contract + ค่าจาก env จริง
  {
    const w = makeFakeWorld(); globalThis.__CT_DEPS = { processTask: async () => ({ done: true }) };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const r = await call("/internal/bootstrap");
      const j = await r.json();
      const declared = Object.keys(eps["/internal/bootstrap"].response);
      ok("bootstrap: ครบทุก field ตาม contract", declared.every((f) => f in j), `ได้: ${Object.keys(j).join(",")}`);
      ok("bootstrap: ok=true + bot_token/app_id จาก env จริง",
        j.ok === true && j.bot_token === "discord-token-123" && j.app_id === "111222333444");
      ok("bootstrap: ไม่มี field นอกเหนือ contract", Object.keys(j).every((f) => declared.includes(f)));
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.3 /internal/task สถานะ done — รูปร่างคำตอบครบตาม contract + ผลข้างเคียงถูกต้อง
  {
    const w = makeFakeWorld(); let ptCalls = 0;
    globalThis.__CT_DEPS = { processTask: async (e, id) => { ptCalls++; return { done: true, text: "ระบบทำงานปกติทุกส่วนครับ สรุปโดยย่อ: คิวเดิน, โมเดลพร้อม" }; } };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const r = await call("/internal/task", { method: "POST", body: gatewayTaskBody() });
      const j = await r.json();
      const declared = Object.keys(eps["/internal/task"].response);
      const isRequired = (f) => eps["/internal/task"].response[f]?.required !== false;
      ok("task(done): ครบทุก field ตาม contract (field optional อยู่ได้)",
        declared.every((f) => f in j || !isRequired(f)), `ได้: ${Object.keys(j).join(",")}`);
      ok("task(done): ไม่มี field นอกเหนือ contract", Object.keys(j).every((f) => declared.includes(f)));
      ok("task(done): ok=true · task_id เป็นตัวเลข · status='done'",
        j.ok === true && typeof j.task_id === "number" && j.status === "done");
      ok("task(done): text เป็น string ผ่านด่าน (ไม่ null ไม่เกิน 1800)",
        typeof j.text === "string" && j.text.length > 0 && j.text.length <= 1800);
      ok("task(done): queue_text/retry_in_ms/status_message_id เป็น null ตาม contract",
        j.queue_text === null && j.retry_in_ms === null && j.status_message_id === null);
      // ผลข้างเคียง: งานถูกสร้างพร้อม reply ผูกช่อง + ประวัติ + ผู้ใช้เป็น owner
      const row = w.tasks.get(j.task_id);
      ok("task(done): งานเกิดจริงใน DB พร้อม reply_channel_id/reply_message_id",
        !!row && row.reply_channel_id === "999000111" && row.reply_message_id === "msg-abc-1");
      ok("task(done): source='owner' เมื่อ user_id ตรง owner_id + goal มีชื่อผู้ถาม",
        row.source === "owner" && /\[เจ้าของเซิร์ฟเวอร์/.test(row.goal));
      ok("task(done): channel_context เข้า history แบบผ่าน context-filter",
        Array.isArray(row.history) && row.history.some((m) => String(m.content).includes("ข้อความก่อนหน้าจาก")));
      ok("task(done): ผู้ใช้คุยจริง (ไม่ใช่ background) → ยิง typing ทันที",
        w.discordCalls.some((c) => c.url.endsWith("/typing")));
      ok("task(done): processTask ถูกเรียก 1 ครั้งพร้อม task id ที่สร้าง", ptCalls === 1);
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.4 /internal/task สถานะ queued (โควตาหมด) — queue_text ต้องมีค่า
  {
    const w = makeFakeWorld();
    globalThis.__CT_DEPS = { processTask: async () => ({ done: false, queued_for_reset: true, queue_text: "⏳ โควตาวันนี้ใช้หมด ระบบจะกลับมาตอบอีกครั้งหลัง 07:00 ครับ", retry_in_ms: 3600000 }) };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const r = await call("/internal/task", { method: "POST", body: gatewayTaskBody({ message_id: "msg-queued-1" }) });
      const j = await r.json();
      ok("task(queued): status='queued' + queue_text มีค่า + text เป็น null",
        j.status === "queued" && typeof j.queue_text === "string" && j.queue_text.length > 0 && j.text === null);
      ok("task(queued): retry_in_ms ส่งกลับตาม contract", j.retry_in_ms === 3600000);
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.5 /internal/task สถานะ pending (งานยังไม่จบในงบ 45 วิ)
  {
    const w = makeFakeWorld();
    globalThis.__CT_DEPS = { processTask: async () => ({ done: false }) };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const r = await call("/internal/task", { method: "POST", body: gatewayTaskBody({ message_id: "msg-pending-1" }) });
      const j = await r.json();
      ok("task(pending): status='pending' + text/queue_text เป็น null ตาม contract",
        j.status === "pending" && j.text === null && j.queue_text === null);
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.6 idempotency: message_id เดิมใน 10 นาที = งานเดิม ไม่สร้างใหม่ ไม่ประมวลซ้ำ
  {
    const w = makeFakeWorld(); let ptCalls = 0;
    globalThis.__CT_DEPS = { processTask: async () => { ptCalls++; return { done: true, text: "ตอบแล้วครับ" }; } };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const first = await (await call("/internal/task", { method: "POST", body: gatewayTaskBody({ message_id: "msg-dup-1" }) })).json();
      const second = await (await call("/internal/task", { method: "POST", body: gatewayTaskBody({ message_id: "msg-dup-1" }) })).json();
      ok("task(dup): ครั้งที่สองได้งานเดิม (task_id เดิม) + duplicate=true",
        second.duplicate === true && second.task_id === first.task_id && second.text === null);
      ok("task(dup): ไม่สร้างงานใหม่ (DB มี 1 แถว) และไม่ประมวลซ้ำ (processTask ครั้งเดียว)",
        w.tasks.size === 1 && ptCalls === 1);
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.7 /internal/task: DB ล้ม → 502 พร้อม error (ตามสัญญาแฝง — gateway เห็น non-ok แล้วบอกผู้ใช้ว่าระบบขัดข้อง)
  {
    const w = makeFakeWorld();
    const brokenFetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/rest/v1/agent_tasks") && (init.method ?? "GET") === "POST") return new Response("db down", { status: 500 });
      return w.fetch(input, init);
    };
    globalThis.__CT_DEPS = { processTask: async () => ({ done: true }) };
    const realFetch = globalThis.fetch; globalThis.fetch = brokenFetch;
    try {
      const r = await call("/internal/task", { method: "POST", body: gatewayTaskBody({ message_id: "msg-dbdown-1" }) });
      ok("task(db-down): ตอบ 502 ไม่ใช่ 200 เงียบ ๆ (gateway ได้สัญญาณ error)", r.status === 502);
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.8 /internal/edit-status: ขาดฟิลด์ = 400 · ครบ = แก้ข้อความ Discord จริง + ผ่านด่าน
  {
    const w = makeFakeWorld();
    globalThis.__CT_DEPS = { processTask: async () => ({ done: true }) };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const bad = await call("/internal/edit-status", { method: "POST", body: { channel_id: "1", message_id: "2" } });
      const badJ = await bad.json();
      ok("edit-status: ขาดฟิลด์ = 400 + ok:false", bad.status === 400 && badJ.ok === false);
      // ข้อความมี @everyone + ตาราง markdown → ด่านต้องเก็บกวาดก่อนถึง Discord
      const good = await call("/internal/edit-status", {
        method: "POST",
        body: { channel_id: "999000111", message_id: "dc-msg-9", text: "คำตอบ @everyone ครับ\n| คอลัมน์ A | คอลัมน์ B |\n|---|---|\n| 1 | 2 |" },
      });
      const goodJ = await good.json();
      const patch = w.discordCalls.find((c) => c.method === "PATCH");
      ok("edit-status: ครบฟิลด์ = ok:true + ยิง PATCH ไป Discord จริง 1 ครั้ง",
        goodJ.ok === true && !!patch && w.discordCalls.filter((c) => c.method === "PATCH").length === 1);
      ok("edit-status: ข้อความผ่านด่าน (ไม่มี @everyone และไม่มีตาราง markdown ดิบ)",
        patch && !patch.body.content.includes("@everyone") && !patch.body.content.includes("|---|"));
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }

  // 3.9 ทุก response field มี type ตรงตามที่ contract ประกาศ (ตรวจจาก task done จริง)
  {
    const w = makeFakeWorld();
    globalThis.__CT_DEPS = { processTask: async () => ({ done: true, text: "ตอบตาม contract ครับ" }) };
    const realFetch = globalThis.fetch; globalThis.fetch = w.fetch;
    try {
      const j = await (await call("/internal/task", { method: "POST", body: gatewayTaskBody({ message_id: "msg-type-1" }) })).json();
      const typeOf = (v) => v === null ? "null" : typeof v === "boolean" ? "boolean" : typeof v === "number" ? "number" : typeof v === "string" ? "string" : "other";
      const checks = {
        ok: ["boolean"], task_id: ["number"], status: ["string"],
        text: ["string", "null"], queue_text: ["string", "null"],
        retry_in_ms: ["number", "null"], status_message_id: ["string", "null"],
      };
      const bad = Object.entries(checks).filter(([f, allowed]) => !allowed.includes(typeOf(j[f]))).map(([f]) => `${f}=${typeOf(j[f])}`);
      ok("task(done): type ทุก field ตรง declaration ใน contract", bad.length === 0, bad.join(","));
    } finally { globalThis.fetch = realFetch; clearConfigCache(); }
  }
}

// ═══ สรุป ═══
console.log(`\n═══ v20.3 contract tests: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
for (const f of FAIL) console.log("❌ " + f);
if (FAIL.length) process.exit(1);
console.log("✓ ข้อตกลง Worker↔Gateway บังคับใช้จริงสองฝั่ง (contract JSON + gateway จริง + worker boot จริง)");
