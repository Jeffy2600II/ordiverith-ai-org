import test from "node:test";
import assert from "node:assert/strict";

// ═══ ชุดทดสอบ v8.1 "Token Diet" (24 ธ.ค. 2026) ═══
// 1) system prompt เหมือนเป๊ะทุกครั้งต่อตำแหน่ง (ส่วนถาวรแยกจากบริบท) → Groq prompt cache ทำงานได้
// 2) cached_tokens จาก Groq ถูกบันทึกลง agent_audit (วัดผลแคชได้จริง)
// 3) โมเดลไม่สรุปคำตอบ + มีการลงมือ → แจ้งตรงๆ ว่าเป็นบันทึกการลงมือ ไม่ปลอมเป็นคำตอบ

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GROQ_API_KEY: "g",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};
const cfg = { guild_id: "g1", staff_channel_id: "15", owner_id: "100200300400", bot_id: "500600700800" };
const cfgRows = Object.entries(cfg).map(([key, value]) => ({ key, value }));

function groqReply({ content = "ทุกอย่างเป็นไปตามแผนครับ", toolCalls = null, cached = 0, tokens = 4321 } = {}) {
  return {
    choices: [{ message: toolCalls ? { content: null, tool_calls: toolCalls } : { content } }],
    usage: { total_tokens: tokens, prompt_tokens_info: { cached_tokens: cached } },
  };
}

// mock fetch: คิคำตอบ Groq ตามลำดับ + Supabase/Discord ตามรูปแบบเดียวกับ v8.test.mjs
function mockFetch({ groqQueue = [], sbRows = {} } = {}) {
  const calls = [];
  const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
  let gi = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ u, method, body });
    if (u.includes("api.groq.com")) {
      const r = groqQueue[Math.min(gi++, groqQueue.length - 1)] ?? groqReply();
      return json(r);
    }
    if (u.startsWith("http://sb/rest/v1/")) {
      const table = u.split("/rest/v1/")[1].split("?")[0];
      if (table.startsWith("rpc/")) return json([]); // rpc (mem_recall ฯลฯ) → ไม่มีความจำ
      if (method === "POST") {
        const row = { id: (sbRows.__seq = (sbRows.__seq ?? 200) + 1), ...body };
        (sbRows[table] ??= []).push(row);
        return json([row]);
      }
      if (method === "PATCH") return json([sbRows[table]?.slice(-1)[0] ?? { id: 1, status: "open", history: [] }]);
      const rows = sbRows[table] ?? [];
      let out = rows;
      const q = new URLSearchParams(u.split("?")[1] ?? "");
      for (const [k, v] of q.entries()) {
        const m = String(v).match(/^eq\.(.+)$/);
        if (m && rows.length && k in rows[0]) out = out.filter((r) => String(r[k]) === m[1]);
      }
      return json(out);
    }
    return json({});
  };
  return calls;
}

test("v8.1: system มีแต่ส่วนถาวร — ไม่มีเวลา/บริบทปน และเหมือนเป๊ะทุกครั้งต่อตำแหน่ง (prompt cache ทำงานได้)", async () => {
  const calls = mockFetch({ groqQueue: [groqReply({ cached: 567 })], sbRows: { agent_config: cfgRows } });
  const { runChat } = await import("../src/agent.js");
  await runChat(ENV, { id: 501, role: "ceo", source: "owner", goal: "สรุปสถานการณ์ให้ฟังหน่อย" }, { budgetMs: 8e3 });
  await runChat(ENV, { id: 502, role: "ceo", source: "owner", goal: "อีกเรื่องที่ต่างออกไปโดยสิ้นเชิง" }, { budgetMs: 8e3 });
  const posts = calls.filter((c) => c.u.includes("api.groq.com") && c.method === "POST");
  assert.ok(posts.length >= 2, `ต้องมี model call อย่างน้อย 2 ครั้ง (ได้ ${posts.length})`);
  const [p1, p2] = posts;
  const s1 = p1.body.messages[0];
  const s2 = p2.body.messages[0];
  assert.equal(s1.role, "system");
  assert.equal(s1.content, s2.content, "system ต้องเหมือนกันเป๊ะ (byte-identical) เพื่อให้ prefix cache hit");
  assert.ok(!s1.content.includes("วันที่/เวลาปัจจุบัน"), "system ต้องไม่มีเวลาปัจจุบัน (dynamic) ปน");
  assert.ok(!s1.content.includes("ความจำระยะยาวที่เกี่ยวข้องกับงานนี้"), "system ต้องไม่มีเนื้อหาความจำ (dynamic) ปน");
  const u1 = p1.body.messages[1];
  assert.equal(u1.role, "user");
  assert.ok(String(u1.content).startsWith("[บริบทของรอบนี้]"), "บริบทต้องเป็นข้อความแรกของ user");
  assert.match(String(u1.content), /วันที่\/เวลาปัจจุบัน/);
  assert.match(String(u1.content), /สรุปสถานการณ์ให้ฟังหน่อย/, "งานต้องอยู่ในข้อความ user พร้อมบริบท");
});

test("v8.1: cached_tokens จาก Groq ถูกบันทึกลง agent_audit (วัดผลแคชได้จริง)", async () => {
  const calls = mockFetch({ groqQueue: [groqReply({ cached: 567, tokens: 4321 })], sbRows: { agent_config: cfgRows } });
  const { runChat } = await import("../src/agent.js");
  await runChat(ENV, { id: 503, role: "cto", source: "owner", goal: "เช็คสถานะระบบวันนี้" }, { budgetMs: 8e3 });
  const audits = calls.filter((c) => c.method === "POST" && c.u.includes("agent_audit"));
  const usage = audits.find((c) => /cached=567/.test(String(c.body?.result ?? "")) || c.body?.args?.cached === 567);
  assert.ok(usage, `ต้องมีแถว audit ที่บันทึก cached=567 (มี audit ${audits.length} แถว)`);
  assert.equal(usage.body.args.tokens, 4321);
});

test("v8.1: โมเดลไม่สรุปคำตอบแต่ลงมือแล้ว → แจ้งตรงๆ ว่าเป็นบันทึกการลงมือ ไม่ปลอมเป็นคำตอบ", async () => {
  const toolCall = groqReply({
    toolCalls: [{ id: "t1", type: "function", function: { name: "initiative_list", arguments: "{}" } }],
    cached: 100,
  });
  const empty = groqReply({ content: "", cached: 100 });
  const calls = mockFetch({ groqQueue: [toolCall, ...Array(14).fill(empty)], sbRows: { agent_config: cfgRows, agent_initiatives: [] } });
  const { runChat } = await import("../src/agent.js");
  const r = await runChat(ENV, { id: 504, role: "ceo", source: "owner", goal: "ดูโครงการทั้งหมดที่มี" }, { budgetMs: 15e3 });
  assert.equal(r.done, true);
  assert.match(r.text, /ระบบแจ้ง/, "ต้องบอกตรงๆ ว่าเป็นการแจ้งของระบบ");
  assert.match(r.text, /บันทึกการลงมือ/, "ต้องระบุว่าเป็นบันทึกการลงมือดิบ ไม่ใช่คำตอบ");
  assert.ok((r.actions ?? []).length >= 1, "ต้องมีการลงมืออย่างน้อย 1 ข้อติดมาด้วย");
});
