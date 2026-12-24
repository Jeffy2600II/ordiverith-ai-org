import test from "node:test";
import assert from "node:assert/strict";

// ═══ ชุดทดสอบ v8.2 "Sticky Key + Check-Round Token Diet" (24 ธ.ค. 2026) ═══
// 1) sticky key: เรียกโมเดลเดียวกันหลายครั้งติดกัน → ใช้คีย์เดิมทุกครั้ง (ไม่สลับ org — แคช Groq ผูกกับองค์กร)
// 2) คีย์ที่ยึดอยู่โดน 429 → เคลียร์ sticky แล้วสลับไปอีกคีย์ และยึดคีย์ใหม่ต่อ
// 3) รอบตรวจ: goal ที่สร้างมีสถานะโครงการฝังอยู่แล้ว (ไม่ต้องเรียก initiative_list ผ่านโมเดล)
// 4) sticky หมดอายุ (TTL 90 นาที) → เลือกคีย์ใหม่ได้ตามปกติ

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k",
  GROQ_API_KEY: "g1", GROQ_API_KEY_2: "g2",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};
const cfg = { guild_id: "g1", staff_channel_id: "15", owner_id: "100200300400", bot_id: "500600700800" };
const cfgRows = Object.entries(cfg).map(([key, value]) => ({ key, value }));

function groqReply({ content = "โอเคครับ", tokens = 4321, cached = 0 } = {}) {
  return {
    choices: [{ message: { content } }],
    usage: { total_tokens: tokens, prompt_tokens_info: { cached_tokens: cached } },
  };
}

// mock fetch แบบ v81.test.mjs + เพิ่ม: นับว่าแต่ละ call ใช้ Authorization คีย์ไหน + บังคับ 429 ตามลำดับที่กำหนด
function mockFetch({ groqQueue = [], sbRows = {} } = {}) {
  const calls = [];
  const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
  let gi = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ u, method, body, auth: String(init.headers?.Authorization ?? "") });
    if (u.includes("api.groq.com")) {
      const r = groqQueue[Math.min(gi++, groqQueue.length - 1)] ?? groqReply();
      if (r.__status) return json(r.body, r.__status);
      return json(r);
    }
    if (u.startsWith("http://sb/rest/v1/")) {
      const table = u.split("/rest/v1/")[1].split("?")[0];
      if (table.startsWith("rpc/")) return json([]);
      if (method === "POST") {
        if (table === "agent_config") { // on_conflict upsert
          const key = body.key;
          const row = sbRows.agent_config?.find((r) => r.key === key);
          if (row) row.value = body.value; else (sbRows.agent_config ??= []).push({ ...body });
          return json([], 201);
        }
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

test("v8.2 sticky: เรียกโมเดลเดียวกัน 3 ครั้งติดกัน → ใช้คีย์เดียวกันทุกครั้ง (ไม่สลับ org ทำลายแคช)", async () => {
  const calls = mockFetch({ groqQueue: [groqReply(), groqReply(), groqReply()], sbRows: { agent_config: cfgRows } });
  const { toolChat } = await import("../src/models.js");
  const tools = [{ type: "function", function: { name: "noop", description: "ทดสอบ", parameters: { type: "object", properties: {} } } }];
  for (let i = 0; i < 3; i++) {
    await toolChat(ENV, { system: "คุณคือผู้ช่วยทดสอบ", messages: [{ role: "user", content: `คำถามที่ ${i + 1}` }], tools, maxTokens: 100 });
  }
  const posts = calls.filter((c) => c.u.includes("api.groq.com"));
  assert.equal(posts.length, 3, `ต้องเรียก 3 ครั้ง (ได้ ${posts.length})`);
  const keys = new Set(posts.map((c) => c.auth));
  assert.equal(keys.size, 1, `ต้องยึดคีย์เดียวทั้ง 3 ครั้ง — ได้ ${keys.size} คีย์ (${[...keys].join(", ")})`);
});

test("v8.2 sticky: คีย์ที่ยึดอยู่โดน 429 → สลับไปอีกคีย์ในงานเดียวกัน และยึดคีย์ใหม่ต่อในรอบถัดไป", async () => {
  const r429 = { __status: 429, body: { error: { message: "Rate limit reached for tokens per minute. Please try again in 60s" } } };
  const calls = mockFetch({ groqQueue: [r429, groqReply(), groqReply(), groqReply()], sbRows: { agent_config: cfgRows } });
  const { toolChat } = await import("../src/models.js");
  const tools = [{ type: "function", function: { name: "noop", description: "ทดสอบ", parameters: { type: "object", properties: {} } } }];
  // ครั้งแรก: k1 โดน 429 → ไหลไป k2 สำเร็จ (ใน groqRequest เดียว)
  await toolChat(ENV, { system: "คุณคือผู้ช่วยทดสอบ", messages: [{ role: "user", content: "งานที่ 1" }], tools, maxTokens: 100 });
  // ครั้งที่สอง+สาม: ต้องยึด k2 ต่อ (ไม่กลับไป k1 ที่กำลัง cooldown)
  await toolChat(ENV, { system: "คุณคือผู้ช่วยทดสอบ", messages: [{ role: "user", content: "งานที่ 2" }], tools, maxTokens: 100 });
  await toolChat(ENV, { system: "คุณคือผู้ช่วยทดสอบ", messages: [{ role: "user", content: "งานที่ 3" }], tools, maxTokens: 100 });
  const posts = calls.filter((c) => c.u.includes("api.groq.com"));
  assert.equal(posts.length, 4, `ต้องเรียก 4 ครั้ง (429 หนึ่ง + สำเร็จสาม) — ได้ ${posts.length}`);
  assert.match(posts[0].auth, /g1$/, "ครั้งแรกต้องเป็นคีย์แรก");
  assert.match(posts[1].auth, /g2$/, "หลัง 429 ต้องสลับไปคีย์สองทันที");
  assert.match(posts[2].auth, /g2$/, "รอบถัดไปต้องยึดคีย์สองต่อ (sticky)");
  assert.match(posts[3].auth, /g2$/, "รอบถัดไปยังยึดคีย์สอง");
});

test("v8.2: สถานะโครงการถูกฝังลง goal รอบตรวจ — ไม่มีโครงการ → บอกตรง ๆ ให้ข้าม initiative_list", async () => {
  const calls = mockFetch({ sbRows: { agent_config: cfgRows, agent_initiatives: [] } });
  const { tick } = await import("../src/autonomy.js");
  await tick(ENV, new Date("2026-12-24T11:00:30Z")); // 11:00 UTC = รอบตรวจ CEO (ใช้ CHECK_GOAL)
  const created = calls.filter((c) => c.u.includes("agent_tasks") && c.method === "POST").map((c) => c.body);
  const hbTask = created.find((t) => t && t.source === "hb");
  assert.ok(hbTask, "ต้องสร้างงานรอบตรวจ (hb)");
  assert.match(hbTask.goal, /ปัจจุบันไม่มีโครงการในระบบเลย/, "ต้องฝังข้อความ 'ไม่มีโครงการ' ลง goal ตรง ๆ");
  assert.ok(!hbTask.goal.includes("[สถานะโครงการ]"), "ห้ามเหลือ placeholder ตกค้าง");
});

test("v8.2: มีโครงการ active → snapshot แสดงรายการโครงการใน goal (โมเดลเห็นโดยไม่เสียโควตา)", async () => {
  const sbRows = {
    agent_config: cfgRows,
    agent_initiatives: [{ id: 9, title: "แคมเปญปีใหม่", status: "active", owner_role: "cmo", tasks: [{ status: "done" }, { status: "sent" }], updated_at: "2026-12-24T00:00:00Z" }],
  };
  const calls = mockFetch({ sbRows });
  const { tick } = await import("../src/autonomy.js");
  await tick(ENV, new Date("2026-12-24T13:00:30Z")); // 13:00 UTC = รอบตรวจ COO (ใช้ CHECK_GOAL — หลีกเลี่ยง state ค้างจากเทสต์ก่อน)
  const created = calls.filter((c) => c.u.includes("agent_tasks") && c.method === "POST").map((c) => c.body);
  const hbTask = created.find((t) => t && t.source === "hb");
  assert.ok(hbTask, "ต้องสร้างงานรอบตรวจ");
  assert.match(hbTask.goal, /#9 \[เดินหน้า\]\[เจ้าของ CMO\] แคมเปญปีใหม่ — งาน 1\/2 เสร็จ/, "ต้องฝังรายการโครงการพร้อมความคืบหน้างาน");
  assert.ok(!hbTask.goal.includes("[สถานะโครงการ]"), "ห้ามเหลือ placeholder ตกค้าง");
});

test("v8.2: sticky หมดอายุ (TTL) → ยอมให้เลือกคีย์ใหม่ได้ (ไม่ติดกับดักคีย์ตาย)", async () => {
  const calls = mockFetch({ groqQueue: [groqReply()], sbRows: { agent_config: [...cfgRows, { key: "groq_sticky_openai/gpt-oss-120b", value: "k1:" + (Date.now() - 91 * 60e3) }] } });
  const { toolChat } = await import("../src/models.js");
  const tools = [{ type: "function", function: { name: "noop", description: "ทดสอบ", parameters: { type: "object", properties: {} } } }];
  await toolChat(ENV, { system: "คุณคือผู้ช่วยทดสอบ", messages: [{ role: "user", content: "งานหลัง sticky หมดอายุ" }], tools, maxTokens: 100 });
  const posts = calls.filter((c) => c.u.includes("api.groq.com"));
  assert.equal(posts.length, 1);
  // sticky เก่า (k1) หมดอายุ → ต้องเลือกใหม่ตามคะแนน — ไม่ล้ม ไม่ติดข้อผิดพลาด
  assert.match(posts[0].auth, /g[12]$/, "ยังต้องเรียกสำเร็จด้วยคีย์ใดคีย์หนึ่ง");
});
