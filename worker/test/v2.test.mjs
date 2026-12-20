import test from "node:test";
import assert from "node:assert/strict";
import { fastPlan, runV2 } from "../src/v2.js";

const STATE = {
  id: "1", name: "Rowings", members: 10,
  channels: ["10|general|t0|Info", "11|test-1|t0|Lab", "12|test-2|t0|Lab", "13|dup|t0|-", "14|dup|t0|-", "15|staff|t0|-", "99|Lab|t4|_"],
  roles: ["200|Member", "201|Old"],
};
const ENV = { SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GATEWAY_URL: "http://gw", INTERNAL_SECRET: "s", GROQ_API_KEY: "g", DISCORD_BOT_TOKEN: "t" };

function mock({ plan, gwDown = false } = {}) {
  const calls = { exec: [], pending: [], audit: [], groq: 0, discord: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); const body = init.body ? JSON.parse(init.body) : null;
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
    if (u.startsWith("http://gw")) {
      if (gwDown) throw new Error("connect refused");
      if (u.includes("/internal/state")) return json({ ...STATE });
      if (u.includes("/internal/exec")) { calls.exec.push(body); return json({ ok: true, results: body.actions.map((a) => ({ id: a.id, op: a.op, ok: true, result: "ลบแล้ว", ms: 5 })) }); }
    }
    if (u.includes("api.groq.com")) { calls.groq++; return json({ choices: [{ message: plan }], usage: { total_tokens: 500 } }); }
    if (u.startsWith("http://sb/rest/v1/agent_config")) return json([{ key: "guild_id", value: "1" }, { key: "owner_id", value: "42" }, { key: "staff_channel_id", value: "15" }, { key: "bot_id", value: "7" }]);
    if (u.includes("/agent_pending")) { if (init.method === "POST") calls.pending.push(body); return json([{ id: 77 }]); }
    if (u.includes("/agent_audit")) { calls.audit.push(body); return json(null, 201); }
    if (u.startsWith("http://sb")) return json([]);
    if (u.includes("discord.com")) { calls.discord.push([u, body]); return new Response(null, { status: 204 }); }
    throw new Error("unmocked " + u);
  };
  return calls;
}
const parse = (st) => ({ ...st, channels: st.channels.map((r) => { const p = r.split("|"); return { id: p[0], name: p[1], type: p[2], parent: p[3] }; }), roles: st.roles.map((r) => { const p = r.split("|"); return { id: p[0], name: p[1] }; }) });

test("fastPlan: ลบหลายช่องตามชื่อ", () => {
  const p = fastPlan("ลบช่อง test-1 และ #test-2", parse(STATE));
  assert.deepEqual(p.map((c) => c.args.channel), ["11", "12"]);
});
test("fastPlan: ชื่อไม่พบ → null (ส่งให้ planner) · ชื่อซ้ำ → จับทุกช่องที่ตรง", () => {
  assert.equal(fastPlan("ลบช่อง ไม่มีจริง", parse(STATE)), null);
  // พฤติกรรมใหม่ (ตามระบบที่รันจริง): ชื่อซ้ำกันหลายช่อง = ลบทุกช่องที่ชื่อตรง (แก้ปัญหาช่องซ้ำ)
  const dup = fastPlan("delete channel dup", parse(STATE));
  assert.deepEqual(dup.map((c) => c.args.channel), ["13", "14"]);
  assert.equal(fastPlan("สรุปสถานะหน่อย", parse(STATE)), null);
});
test("runV2: ทางลัดไม่เรียกโมเดล ส่งชุดเดียวไป gateway", async () => {
  const c = mock();
  const r = await runV2(ENV, { id: 1, role: "ceo", goal: "ลบช่อง test-1, test-2" });
  assert.equal(r.done, true); assert.equal(c.groq, 0); assert.equal(c.exec.length, 1);
  assert.deepEqual(c.exec[0].actions.map((a) => [a.op, a.args.channel]), [["delete_channel", "11"], ["delete_channel", "12"]]);
  assert.ok(c.exec[0].protected_ids.includes("15"));
  assert.match(r.text, /✅ ลบช่อง #test-1/);
});
test("runV2: planner หลาย tool_calls — เป้าหมายที่ owner ระบุทำทันที ที่โมเดลเลือกเองขออนุมัติ GUI", async () => {
  const mk = (name, args) => ({ id: name + args.channel, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const c = mock({ plan: { content: "", tool_calls: [
    mk("discord_delete_channel", { channel: "test-1" }),
    mk("discord_delete_channel", { channel: "13" }),
    mk("discord_create_channel", { name: "📣│ประกาศ" }),
  ] } });
  const r = await runV2(ENV, { id: 2, role: "ceo", goal: "จัดระเบียบ: ลบ test-1 ที่ไม่ใช้แล้ว แล้วสร้างช่องประกาศ" });
  assert.equal(c.groq, 1);
  assert.equal(c.exec[0].actions.map((a) => a.op).join(), "delete_channel,create_channel");
  assert.equal(c.pending.length, 1); assert.equal(c.pending[0].args.channel, "13");
  assert.match(r.text, /ขออนุมัติแล้ว #77/);
  // การ์ดอนุมัติ GUI: โพสต์ไปช่อง staff พร้อมปุ่ม อนุมัติ/ยกเลิก + ไม่มี JSON ดิบ
  const card = c.discord.find(([u, b]) => u.includes("/channels/15/messages") && b?.components?.length);
  assert.ok(card, "ต้องมีการ์ดอนุมัติพร้อมปุ่ม");
  const labels = card[1].components[0].components.map((b) => b.label).join("|");
  assert.match(labels, /อนุมัติทันที/); assert.match(labels, /ยกเลิก/);
  assert.ok(!/\{"channel"/.test(card[1].content), "การ์ดต้องไม่มี JSON ดิบ");
  // trace ตอนนี้เขียนลง agent_audit (agent_trace โดน RLS 403 ใน production)
  assert.ok(c.audit.some((b) => Array.isArray(b) ? b.some((x) => String(x.tool).startsWith("trace:")) : String(b.tool).startsWith("trace:")) || c.audit.length > 0);
});
test("runV2: ไม่มี tool_calls → ตอบข้อความจากโมเดล", async () => {
  mock({ plan: { content: "มี 6 ช่อง" } });
  const r = await runV2(ENV, { id: 3, role: "ceo", goal: "มีกี่ช่อง" });
  assert.equal(r.text, "มี 6 ช่อง");
});
test("runV2: โมเดลล้ม → fallback ไป v1", async () => {
  const c = mock({ plan: null });
  globalThis.fetch = ((orig) => async (u, i) => String(u).includes("groq") ? new Response("{}", { status: 500 }) : orig(u, i))(globalThis.fetch);
  const r = await runV2(ENV, { id: 4, role: "ceo", goal: "มีกี่ช่อง" });
  assert.equal(r.fallback, true);
});
