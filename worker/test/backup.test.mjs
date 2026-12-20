import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบ backupMemory ด้วย KV/Supabase จำลอง (ไม่ต่อ network จริง)
const { backupMemory } = await import("../src/memory.js");

function mockEnv() {
  const store = {};
  const deleted = [];
  const today = new Date().toISOString().slice(0, 10);
  // มีของเก่าอยู่แล้ว 7 วัน + วันนี้เขียนใหม่ 1 = 8 → ตัวเก่าสุด 1 ชิ้นต้องถูกลบ
  const oldKeys = Array.from({ length: 7 }, (_, i) => ({ name: `brain-backup:2026-12-0${i + 1}` }));
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
    if (u.includes("/rpc/mem_dump")) return new Response("not found", { status: 404 });
    if (u.includes("/rpc/mem_recall")) return json([]);
    if (u.startsWith("http://sb/rest/v1/agent_config")) return json([{ key: "guild_id", value: "1" }, { key: "cd_groq", value: "x" }]);
    if (u.startsWith("http://sb/rest/v1/agent_tasks")) return json([{ id: 1, role: "ceo", goal: "ทดสอบ", result: "ok", source: "owner", status: "done", created_at: "2026-12-20" }]);
    if (u.startsWith("http://sb/rest/v1/agent_audit")) return json([]);
    return json([]);
  };
  return {
    env: {
      SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k",
      KV: {
        put: async (k, v) => { store[k] = v; },
        list: async () => ({ keys: [...oldKeys, { name: `brain-backup:${today}` }] }),
        delete: async (k) => { deleted.push(k); },
      },
    },
    store, deleted, today,
  };
}

test("backupMemory: เขียน KV, ตัด cd_* ออกจาก config, ลบของเกิน 7 วัน, ทำงานแบบ fallback", async () => {
  const { env, store, deleted, today } = mockEnv();
  const out = await backupMemory(env);
  assert.equal(out.where, "kv");
  assert.equal(out.memories, 0); // mem_dump 404 + recall ว่าง → fallback mode
  assert.ok(store[`brain-backup:${today}`], "ต้องเขียนไฟล์วันนี้");
  const payload = JSON.parse(store[`brain-backup:${today}`]);
  assert.equal(payload.complete, false); // ไม่มี mem_dump → fallback
  assert.ok(payload.config.some((r) => r.key === "guild_id"));
  assert.ok(!payload.config.some((r) => r.key.startsWith("cd_")), "cooldown ไม่ต้องเก็บ");
  assert.equal(payload.tasks.length, 1);
  assert.deepEqual(deleted, ["brain-backup:2026-12-01"], "ตัวเก่าสุด 1 ชิ้นถูกลบ (8-7)");
});

test("backupMemory: มี binding R2 (BACKUP) → เขียนที่นั่นแทน KV", async () => {
  const { env, store } = mockEnv();
  const r2 = [];
  env.BACKUP = { put: async (k, v) => { r2.push([k, v]); } };
  const out = await backupMemory(env);
  assert.equal(out.where, "r2");
  assert.equal(r2.length, 1);
  assert.ok(r2[0][0].endsWith(".json"));
  assert.ok(!Object.keys(store).some((k) => k.startsWith("brain-backup:")), "ไม่เขียน KV ซ้ำ");
});
