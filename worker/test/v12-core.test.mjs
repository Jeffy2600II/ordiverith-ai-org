// test/v12-core.test.mjs — ทดสอบหัวใจ v12 แบบ offline (จำลอง Supabase + AI + ไม่เผาโควตาจริง)
// วิธีรัน: node --experimental-vm-modules test/v12-core.test.mjs (หรือ node test/v12-core.test.mjs)
import assert from "node:assert";

// ── จำลองแดชบอร์ด Supabase ในหน่วยความจำ (schema ตรงตาม production) ──
function makeFakeDb() {
  const tasks = new Map(); // id → row (เลียน agent_tasks)
  const config = new Map(); // key → value (เลียน agent_config)
  const audits = [];
  let nextId = 1;
  let staffPosts = [];
  return {
    tasks, config, audits, staffPosts,
    async sb(env, method, path, body, prefer) {
      // เลียน sb() ของ db.js: path รูป "agent_tasks?..." หรือ "rpc/..."
      const [table, qs = ""] = path.split("?");
      const params = new URLSearchParams(qs);
      const id = params.get("id")?.replace("eq.", "");

      const list = () => [...tasks.values()].filter((r) => {
        if (id && r.id !== Number(id)) return false; // กรอง by id ให้จริงเหมือน PostgREST
        for (const [k, v] of params.entries()) {
          if (k === "id" || k === "order" || k === "limit" || k === "select") continue;
          const want = v.replace("eq.", "").replace("gte.", "");
          const actual = String(r[k] ?? "");
          if (v.startsWith("gte.")) { if (!(actual >= want)) return false; }
          else if (actual !== want) return false;
        }
        return true;
      });

      if (table === "agent_tasks") {
        if (method === "POST") {
          const row = { id: nextId++, created_at: new Date().toISOString(), status: "open", steps: 0, attempts: 0, ...body };
          tasks.set(row.id, row);
          return prefer?.includes("minimal") ? null : [row];
        }
        if (method === "GET") {
          let rows = list();
          if (params.get("order")?.includes("id.asc")) rows.sort((a, b) => a.id - b.id);
          if (params.get("order")?.includes("id.desc")) rows.sort((a, b) => b.id - a.id);
          const lim = Number(params.get("limit") ?? 100);
          return rows.slice(0, lim);
        }
        if (method === "PATCH") {
          const row = tasks.get(Number(id));
          if (!row) return [];
          // เลียนเงื่อนไข status=eq.open + locked_until — processTask ใช้ล็อคงาน
          const statusF = params.get("status");
          if (statusF === "eq.open" && row.status !== "open") return [];
          Object.assign(row, body);
          return [row];
        }
      }
      if (table === "agent_config") {
        if (method === "POST") {
          for (const r of body) config.set(r.key, r.value);
          return null;
        }
        if (method === "GET") return [...config.entries()].map(([key, value]) => ({ key, value }));
      }
      throw new Error(`fake sb: ${method} ${table} ยังไม่รองรับ`);
    },
    async getConfig(env, force) { return Object.fromEntries(config.entries()); },
    async setConfig(env, k, v) { config.set(k, v); },
    async audit(env, role, tool, args, ok, result) { audits.push({ role, tool, args, ok, result: String(result) }); },
    async postStaff(env, text) { staffPosts.push(text); },
  };
}

// ── จำลอง env ของ Worker (AI binding + ตัวแปร) ──
function makeEnv(db, opts = {}) {
  return {
    SUPABASE_URL: "https://fake.supabase.co",
    SUPABASE_SERVICE_KEY: "sb_fake",
    AI: {
      async run(model, payload) {
        if (opts.aiDown) throw new Error("workers-ai โควตารายวันหมด (4006) — พักจนถึงเที่ยงคืน UTC (07:00 ไทย)");
        // ผู้ตรวจ VERIFY ถาม JSON — ตอบตาม opts.verifyPass (default: ผ่าน)
        const sysMsg = payload?.messages?.[0]?.content ?? "";
        if (String(sysMsg).includes("ผู้ตรวจอิสระ")) {
          const pass = opts.verifyPass !== false;
          return { choices: [{ message: { content: `{"pass": ${pass}, "reason": "${pass ? "มีหลักฐานชัดเจน" : "ไม่มีหลักฐานการลงมือ"}"}` } }] };
        }
        return { choices: [{ message: { content: "pong" } }], usage: { total_tokens: 10 } };
      },
    },
    ...opts.env,
    __db: db,
  };
}

// patch: ให้ v12core ใช้ fake แทน module จริง — โหลด source แล้วแทนที่ import
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execSync } from "node:child_process";

// สร้าง shim: ก๊อป v12core ไป /tmp พร้อม stub dependencies ที่โหนไม่ได้ (db.js/tools.js/agent.js/models.js)
// v20.3: pipeline ย้ายเป็น TypeScript แล้ว — shim จึงต้องเป็น .mts (Node 24 ตัด type ออกให้เอง)
//   บรรทัด import ทั้ง 4 ใน pipeline.ts ถูกเก็บรูปเดิมเป๊ะเพื่อให้ replace นี้ยังเจอเหมือนเดิม
const SRC = new URL("../src/ops/pipeline.ts", import.meta.url).pathname;
let code = readFileSync(SRC, "utf-8");
code = code
  .replace('import { sb, getConfig, setConfig, audit } from "../data/store.ts";', 'const sb = (...a) => globalThis.__V12DEPS.sb(...a); const getConfig = (...a) => globalThis.__V12DEPS.getConfig(...a); const setConfig = (...a) => globalThis.__V12DEPS.setConfig(...a); const audit = (...a) => globalThis.__V12DEPS.audit(...a);')
  .replace('import { processTask } from "../conversation/loop.js";', 'const processTask = (...a) => globalThis.__V12DEPS.processTask(...a);')
  .replace('import { chatModel } from "../mesh/mesh.js";', 'const chatModel = (...a) => globalThis.__V12DEPS.chatModel(...a);')
  .replace('import { postStaff } from "../tools/tools.js";', 'const postStaff = (...a) => globalThis.__V12DEPS.postStaff(...a);');
mkdirSync("/tmp/v12test", { recursive: true });
writeFileSync("/tmp/v12test/v12core.shim.mts", code);
const v12 = await import("/tmp/v12test/v12core.shim.mts");

// ── ชุดทดสอบ ──
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(["✅", name]); }
  catch (e) { results.push(["❌", name + " — " + String(e.message).slice(0, 160)]); }
}

// 1) Budget Keeper: วันใหม่ = งบรีเซ็ตอัตโนมัติ
await test("Budget Keeper: วันใหม่รีเซ็ตงบเป็น 0 และห้องทุกห้องเริ่มนับกะใหม่", async () => {
  const db = makeFakeDb();
  // วาง state เมื่อวานที่พักค้าง
  await db.setConfig(null, "v12_state", JSON.stringify({ day: "2026-12-25", neuronsUsed: 9500, sessionsToday: { ceo: 10 }, paused: true, pausedAt: "x", probe: { count: 2, nextAt: null }, wip: { ceo: 55 } }));
  globalThis.__V12DEPS = { ...db, processTask: async () => ({ done: true, text: "ok" }), chatModel: async () => ({ text: '{"pass":true,"reason":"ok"}' }) };
  const env = makeEnv(db);
  const st = await v12.loadState(env);
  assert.equal(st.day, new Date().toISOString().slice(0, 10), "วันเป็นวันนี้");
  assert.equal(st.neuronsUsed, 0, "งบรีเซ็ตเป็น 0");
  assert.equal(st.paused, true, "พักค้างยังไม่เปิด — รอ probe พิสูจน์จริง (กัน bug รีเซ็ตแล้วยัง 429)");
});

// 2) Quota Gate: งบเต็ม = ห้ามทำงาน (pause) — ไม่มีปุ่ม Continue
await test("Quota Gate: งบหมด → pause ทุกห้อง และแจ้งเจ้าของแบบเงียบ (ไม่มีการ์ดขออนุมัติ)", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async () => { throw new Error("ห้ามเรียกโมเดลเมื่องบหมด"); }, chatModel: async () => ({ text: "nope" }) };
  const env = makeEnv(db);
  await v12.setV12(env, true);
  // สร้างงานไว้ 1 งาน
  await v12.createV12Job(env, { role: "ceo", goal: "ทดสอบ", doneCondition: "เสร็จ" });
  // ตั้งงบเต็ม
  const st = await v12.loadState(env);
  st.neuronsUsed = 10000;
  await v12.saveState(env, st);
  const r = await v12.runWorkSession(env, "ceo");
  assert.equal(r.paused, true, "session ต้อง pause ไม่ทำงาน");
  assert.equal(r.ran, false, "ห้ามปลุกมาเปล่า");
  const st2 = await v12.loadState(env);
  assert.equal(st2.paused, true, "state บันทึกว่าพัก");
  assert.ok(st2.probe.nextAt, "ตั้งเวลา probe แล้ว");
  assert.ok(db.staffPosts.some((p) => p.includes("จะกลับมาทำต่อเอง")), "แจ้งเจ้าของว่ากลับมาเอง — ไม่ใช่ขออนุมัติ");
  // ตรวจว่าไม่มีการ์ดขออนุมัติใด ๆ เกิดขึ้น (audit ต้องเป็น v12:pause ไม่ใช่การสร้าง pending)
  assert.ok(db.audits.some((a) => a.tool === "v12:pause"), "audit บันทึก v12:pause");
});

// 3) probe จริง → กลับมาเอง (resume ไม่มีปุ่ม Continue)
await test("probe ผ่าน → resume อัตโนมัติ: เคลียร์ paused + แจ้งกลับมาทำต่อ", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async () => ({ done: true, text: "ok" }), chatModel: async () => ({ text: '{"pass":true,"reason":"ok"}' }) };
  const env = makeEnv(db, { aiDown: false });
  await v12.setV12(env, true);
  const st = await v12.loadState(env);
  st.paused = true;
  st.probe = { count: 0, nextAt: new Date(Date.now() - 1000).toISOString() }; // ถึงเวลา probe แล้ว
  await v12.saveState(env, st);
  const r = await v12.quotaProbeTick(env);
  assert.equal(r.passed, true, "probe ผ่าน");
  assert.equal(r.probed, true);
  const st2 = await v12.loadState(env);
  assert.equal(st2.paused, false, "เลิกพัก — กลับมาเอง");
  assert.ok(db.staffPosts.some((p) => p.includes("กลับมาทำงานต่อทันที")), "แจ้งกลับมาทำต่อ");
});

// 4) probe ไม่ผ่าน 4 ครั้ง → ถอยรอรอบใหญ่ (งานไม่หาย)
await test("probe ไม่ผ่านครบ 4 ครั้ง → ถอยไปรอ 12 ชม. ไม่ยิงเปล่าต่อ", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async () => ({ done: true }), chatModel: async () => ({ text: "no" }) };
  const env = makeEnv(db, { aiDown: true }); // AI ล้มเหลวทุก call = โควตายังติดจริง
  await v12.setV12(env, true);
  const st = await v12.loadState(env);
  st.paused = true;
  st.probe = { count: 3, nextAt: new Date(Date.now() - 1000).toISOString() }; // ครั้งที่ 4 กำลังจะเกิด
  await v12.saveState(env, st);
  const r = await v12.quotaProbeTick(env);
  assert.equal(r.passed, false, "ยังไม่ผ่าน");
  assert.equal(r.exhausted, true, "ครบ 4 ครั้ง → ถอย");
  const st2 = await v12.loadState(env);
  assert.equal(st2.paused, true, "ยังพักต่อ");
  assert.ok(Date.parse(st2.probe.nextAt) > Date.now() + 11 * 36e5, "นัดรอบใหญ่ถัดไป (~12 ชม.)");
});

// 5) WIP=1: งานเบื้องหน้าค้าง → กะถัดไปทำงานเดิมต่อ ไม่หยิบงานใหม่
await test("WIP=1: ห้องมีงานค้าง → กะถัดไปทำงานเดิมต่อ (ห้ามสมาธิสั้น)", async () => {
  const db = makeFakeDb();
  let processed = [];
  globalThis.__V12DEPS = {
    ...db,
    processTask: async (env, id, opts) => {
      processed.push(id);
      // งานแรก (เก่า) ยังไม่จบ — จำลองเวลากะหมด
      return { done: false };
    },
    chatModel: async () => ({ text: '{"pass":true}' }),
  };
  const env = makeEnv(db);
  await v12.setV12(env, true);
  const j1 = await v12.createV12Job(env, { role: "coo", goal: "งานเก่า (ยาว)", doneCondition: "จบงานเก่า" });
  const j2 = await v12.createV12Job(env, { role: "coo", goal: "งานใหม่ (ยังห้ามทำ)", doneCondition: "จบงานใหม่" });
  const r1 = await v12.runWorkSession(env, "coo");
  assert.equal(r1.continued, true, "กะแรกจบแบบยังไม่เสร็จ (checkpoint)");
  const st = await v12.loadState(env);
  assert.equal(st.wip.coo, j1.id, "WIP ผูกกับงานเก่า");
  const r2 = await v12.runWorkSession(env, "coo");
  assert.deepEqual(processed, [j1.id, j1.id], "กะที่สองต้องทำงานเดิมซ้ำ ไม่หยิบงานใหม่");
});

// 6) done-condition บังคับตอนสร้างงาน
await test("สร้างงาน v12 ไม่มี done-condition → ปฏิเสธ (เขียนเงื่อนไขจบก่อนเริ่มเสมอ)", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async () => ({}), chatModel: async () => ({ text: "" }) };
  const env = makeEnv(db);
  await assert.rejects(() => v12.createV12Job(env, { role: "ceo", goal: "x", doneCondition: "" }), /done-condition/);
});

// 7) VERIFY ไม่ผ่าน → ตีกลับทำต่อ (ไม่ปิดงานปลอม)
await test("VERIFY: ผู้ตรวจแยกตอบไม่ผ่าน → ตีกลับให้ทำต่อจนจบ (งานไม่ถูกปิดปลอม)", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = {
    ...db,
    processTask: async (env, id) => {
      // จำลอง: processTask ทำเสร็จ (status=done) แต่ result ไม่มีหลักฐาน
      const row = db.tasks.get(id);
      row.status = "done";
      row.result = null;
      return { done: true, text: "ครับผมทำเสร็จแล้วครับ" };
    },
    chatModel: async () => ({ text: '{"pass":false,"reason":"ไม่มีหลักฐานการลงมือในคำตอบ"}' }),
  };
  const env = makeEnv(db, { verifyPass: false }); // ผู้ตรวจ (Workers AI ตรง) ตอบไม่ผ่าน
  await v12.setV12(env, true);
  const j = await v12.createV12Job(env, { role: "cto", goal: "สรุปสถิติเซิร์ฟเวอร์เป็นรายงาน", doneCondition: "มีรายงานพร้อมตัวเลขจริงจากเครื่องมือ" });
  const r = await v12.runWorkSession(env, "cto");
  assert.equal(r.bounced, true, "VERIFY ไม่ผ่าน → ตีกลับ");
  const st = await v12.loadState(env);
  assert.equal(st.wip.cto, j.id, "งานยังเป็น WIP — กะถัดไปทำต่อจนผ่าน");
  const row = db.tasks.get(j.id);
  assert.equal(row.status, "open", "งานถูกเปิดกลับ (ไม่ปิดปลอม)");
});

// 8) VERIFY ผ่าน → DONE จริง + เคลียร์ WIP
await test("VERIFY ผ่าน → DONE จริง + WIP ว่าง + นับงานจบของวัน", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = {
    ...db,
    processTask: async (env, id) => {
      const row = db.tasks.get(id);
      row.status = "done";
      row.result = "ส่งแล้ว (ช่อง ai-staff): รายงานพร้อมตัวเลขจริง #401";
      return { done: true, text: "ส่งรายงานแล้ว" };
    },
    chatModel: async () => ({ text: '{"pass":true,"reason":"มีหลักฐานการส่งจริง"}' }),
  };
  const env = makeEnv(db);
  await v12.setV12(env, true);
  const j = await v12.createV12Job(env, { role: "cmo", goal: "โพสต์ขอบคุณสมาชิกใหม่", doneCondition: "ข้อความถูกส่งในช่องจริง" });
  const r = await v12.runWorkSession(env, "cmo");
  assert.equal(r.done, true && r.verified, "จบจริง + ผ่าน VERIFY");
  const st = await v12.loadState(env);
  assert.equal(st.wip.cmo, null, "WIP ว่าง พร้อมรับงานถัดไป");
});

// 9) ความจุรายห้อง: ครบ 10 กะ → เลื่อนเป็นวันถัดไป (งานไม่หาย)
await test("ความจุ: ครบ 10 กะ/วัน → กะถัดไปถูกเลื่อน (deferred) งานอยู่ในคิวต่อ", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async (env, id) => { const row = db.tasks.get(id); row.status = "done"; row.result = "สำเร็จ #1"; return { done: true, text: "ok" }; }, chatModel: async () => ({ text: '{"pass":true}' }) };
  const env = makeEnv(db);
  await v12.setV12(env, true);
  // จำลองคิวยาว: มีงานใหม่ทุกกะ (สถานการณ์จริง "วันงานแน่น")
  for (let i = 0; i < 10; i++) {
    await v12.createV12Job(env, { role: "chro", goal: `งานที่ ${i + 1}`, doneCondition: "เสร็จ" });
    await v12.runWorkSession(env, "chro");
  }
  const st = await v12.loadState(env);
  assert.equal(st.sessionsToday.chro, 10, "ใช้ครบ 10 กะ");
  await v12.createV12Job(env, { role: "chro", goal: "งานที่ 2", doneCondition: "เสร็จ" });
  const r = await v12.runWorkSession(env, "chro");
  assert.equal(r.deferred, true, "กะที่ 11 ถูกเลื่อน — ความจุผูกกับงบจริง");
});

// 10) งบเหลือ <20% → downgrade (อนุญาตแต่บังคับ T0)
await test("Quota Gate: งบเหลือ < 20% → downgrade=true (ยังทำงานต่อด้วยชั้นประหยัด)", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async () => ({ done: false }), chatModel: async () => ({ text: "" }) };
  const env = makeEnv(db);
  await v12.setV12(env, true);
  const st = await v12.loadState(env);
  st.neuronsUsed = 8500; // 85% ของ 10,000
  await v12.saveState(env, st);
  const gate = await v12.quotaGate(env, st);
  assert.equal(gate.allow, true, "ยังอนุญาต");
  assert.equal(gate.downgrade, true, "บังคับลดชั้น");
});

// 11) เวลานอกทำการ → v12Tick ไม่ปลุกห้อง (พักจริง ไม่ทำงานตลอด 24 ชม.)
await test("v12Tick นอกเวลาทำการ (01:00-17:00 UTC) → ไม่ปลุกห้องทำงานปกติ (ยัง probe โควตา)", async () => {
  const db = makeFakeDb();
  let sessionCalled = 0;
  globalThis.__V12DEPS = { ...db, processTask: async () => { sessionCalled++; return { done: true }; }, chatModel: async () => ({ text: "" }) };
  const env = makeEnv(db);
  await v12.setV12(env, true);
  await v12.createV12Job(env, { role: "ceo", goal: "งาน", doneCondition: "เสร็จ" });
  const lateNight = new Date(Date.UTC(2026, 11, 26, 23, 0, 0)); // 23:00 UTC = 06:00 ไทย (นอกเวลา)
  const r = await v12.v12Tick(env, lateNight);
  assert.equal(r.sessions.length, 0, "ไม่มี session เกิดขึ้นนอกเวลาทำการ");
  const workHour = new Date(Date.UTC(2026, 11, 26, 5, 0, 0)); // 05:00 UTC = 12:00 ไทย (เวลาทำการ)
  const r2 = await v12.v12Tick(env, workHour);
  assert.ok(r2.sessions.length > 0, "ในเวลาทำการ ปลุกทำงาน");
});

// 12) state machine: ห้ามข้ามขั้น RUNNING → DONE (ต้องผ่าน VERIFY)
await test("state machine: RUNNING → DONE โดยตรง = โยน error (ห้ามข้าม VERIFY)", async () => {
  const db = makeFakeDb();
  globalThis.__V12DEPS = { ...db, processTask: async () => ({}), chatModel: async () => ({ text: "" }) };
  const env = makeEnv(db);
  await assert.rejects(
    () => v12.markStateForTest("RUNNING", "DONE"),
    /ห้ามข้ามขั้น/
  );
});

// ── สรุปผล ──
console.log("\n════════ ผลทดสอบหัวใจ v12 (offline — ไม่เผาโควตาจริง) ════════");
for (const [mark, name] of results) console.log(mark, name);
const pass = results.filter(([m]) => m === "✅").length;
console.log(`\nผ่าน ${pass}/${results.length}`);
if (pass !== results.length) process.exit(1);
