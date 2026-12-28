import test from "node:test";
import assert from "node:assert/strict";

// ═══ ชุดทดสอบ v8 "AI คุมบอทโดยตรง" (22 ธ.ค. 2026) ═══
// ครอบคลุม: discord_api (สากล) · dm_user (DM owner ได้) · delegate ทำทันที
//           · result ไม่ว่างอีกต่อไป · guardrails ไม่ขวางคำสั่ง owner · cf_get ตรวจ placeholder

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GROQ_API_KEY: "g",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};

// id แบบ Discord จริง (ตัวเลข) — dm_user บังคับ validate ตัวเลข
const OWNER_ID = "100200300400";
const BOT_ID = "500600700800";
const cfg = { guild_id: "g1", staff_channel_id: "15", owner_id: OWNER_ID, bot_id: BOT_ID };
const cfgRows = Object.entries(cfg).map(([key, value]) => ({ key, value }));

// ─── mock fetch: บันทึกทุก call แล้วตอบตามที่กำหนด ───
function mockFetch({ sbRows = {}, discord = {} } = {}) {
  const calls = [];
  const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ u, method, body, headers: init.headers });
    if (u.startsWith("http://sb/rest/v1/")) {
      const table = u.split("/rest/v1/")[1].split("?")[0];
      if (method === "POST") {
        const row = { id: (sbRows.__seq = (sbRows.__seq ?? 100) + 1), ...body };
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
    if (u.startsWith("https://discord.com/")) {
      const route = `${method} ${u.replace("https://discord.com/api/v10", "").split("?")[0]}`;
      if (discord[route] !== undefined) {
        const d = discord[route];
        if (d === null) return new Response(null, { status: 204 });
        return json(d);
      }
      return json(discord.__default ?? {});
    }
    return json({});
  };
  return calls;
}

test("discord_api: ปรับ slow-mode ช่อง (PATCH /channels/{id}) — งานที่เดิมไม่มีเครื่องมือ ตอนนี้ทำได้", async () => {
  const calls = mockFetch({ discord: { "PATCH /channels/99": null } }); // 204 = สำเร็จไม่มี body
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "ceo", "discord_api", { method: "PATCH", path: "/channels/99", body: { rate_limit_per_user: 5 } });
  assert.match(out, /สำเร็จ/);
  const c = calls.find((x) => x.u.includes("/channels/99"));
  assert.ok(c, "ต้องมี call ไป Discord");
  assert.equal(c.method, "PATCH");
  assert.equal(c.body.rate_limit_per_user, 5);
});

test("discord_api: {guild}/{me} placeholder ถูกแทน id จริง", async () => {
  const calls = mockFetch({ sbRows: { agent_config: cfgRows }, discord: { "GET /guilds/g1/members/500600700800": { user: { id: BOT_ID } } } });
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "cto", "discord_api", { method: "GET", path: "/guilds/{guild}/members/{me}" });
  const c = calls.find((x) => x.u.includes("/members/"));
  assert.ok(c && c.u.includes("/guilds/g1/members/500600700800"), `แทน placeholder ถูก: ${c?.u} | out=${out}`);
});

test("discord_api: บัญชีดำ — DELETE /channels/{id} ผ่าน discord_api ถูกปฏิเสธ (ต้องใช้ discord_delete_channel ที่มีการ์ดยืนยัน)", async () => {
  mockFetch({ discord: {} });
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "ceo", "discord_api", { method: "DELETE", path: "/channels/123" });
  assert.match(out, /บัญชีดำ/);
});

test("discord_api: บัญชีดำ — DELETE แบน (ปลดแบน) อนุญาต PATCH แก้ช่องอนุญาต (scope ตาม method ถูกต้อง)", async () => {
  const calls = mockFetch({ sbRows: { agent_config: cfgRows }, discord: { "PATCH /channels/55": null, "DELETE /guilds/g1/bans/777": null } });
  const { execTool } = await import("../src/tools.js");
  const p1 = await execTool(ENV, "ceo", "discord_api", { method: "PATCH", path: "/channels/55", body: { topic: "ใหม่" } });
  assert.match(p1, /สำเร็จ/);
  const p2 = await execTool(ENV, "chro", "discord_api", { method: "DELETE", path: "/guilds/g1/bans/777" });
  assert.match(p2, /สำเร็จ/);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.u.includes("/bans/777")));
});

test("discord_api: body เป็น string JSON ก็รับได้", async () => {
  const calls = mockFetch({ discord: { "PATCH /channels/9": null } });
  const { execTool } = await import("../src/tools.js");
  await execTool(ENV, "coo", "discord_api", { method: "PATCH", path: "/channels/9", body: '{"topic":"ห้องรายงาน"}' });
  const c = calls.find((x) => x.method === "PATCH");
  assert.equal(c.body.topic, "ห้องรายงาน");
});

test("dm_user: ส่ง DM หาสมาชิกได้ (แก้บัค CTO ตอบ owner ไม่ได้)", async () => {
  const calls = mockFetch({ discord: { "POST /users/@me/channels": { id: "dm1" } } });
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "cto", "dm_user", { user_id: "111222333444", message: "ทดสอบ DM ครับ" });
  assert.match(out, /ส่ง DM เรียบร้อย/);
  const post = calls.find((x) => x.u.includes("/channels/dm1/messages"));
  assert.ok(post, "ต้องโพสต์ข้อความลง DM channel");
  assert.match(post.body.content, /ทดสอบ DM ครับ/);
});

test("dm_user: DM หา owner ได้โดยตรง (เคสจริง: owner สั่ง 'ให้ CTO DM มาหาฉัน')", async () => {
  const calls = mockFetch({ discord: { "POST /users/@me/channels": { id: "dmown" } } });
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "cto", "dm_user", { user_id: OWNER_ID, message: "สวัสดีครับ owner" });
  assert.match(out, /ส่ง DM เรียบร้อย/);
  assert.ok(calls.some((x) => x.u.includes("/channels/dmown/messages")));
});

test("dm_user: user_id ไม่ใช่ตัวเลข → ปฏิเสธพร้อมบอกวิธีหา id", async () => {
  mockFetch({ discord: {} });
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "cto", "dm_user", { user_id: "jeffy", message: "hi" });
  assert.match(out, /ตัวเลข/);
});

test("delegate: มอบงานปั๊บ ลูกทำทันที (ไม่รอ cron) — ผลกลับมาใน tool result เลย", async () => {
  const calls = mockFetch({
    sbRows: { agent_tasks: [], agent_config: cfgRows },
    discord: {
      "GET /guilds/g1?with_counts=true": { name: "ORDIVERITH", approximate_member_count: 10, approximate_presence_count: 3 },
      "GET /guilds/g1/channels": [], "GET /guilds/g1/roles": [],
    },
  });
  const { execTool } = await import("../src/tools.js");
  const out = await execTool(ENV, "ceo", "delegate", { role: "cto", goal: "ตรวจสมาชิกด้วย discord_overview แล้วรายงานตัวเลขจริง" });
  assert.match(out, /มอบงานให้ CTO แล้ว/);
  const patches = calls.filter((c) => c.method === "PATCH" && c.u.includes("agent_tasks"));
  assert.ok(patches.length >= 1, "ต้องมีการอัปเดตงานหลัง delegate (processTask ลูกทำงานจริง)");
});

test("guardrails: คำสั่งตรงจาก owner สร้างช่อง 'staff' ผ่าน (direct ข้ามด่านชื่อสั้น/โควตา)", async () => {
  const calls = mockFetch({
    sbRows: { agent_config: cfgRows },
    discord: {
      "GET /guilds/g1/channels": [{ id: "c1", name: "main", type: 0 }],
      "POST /guilds/g1/channels": { id: "new1", name: "staff" },
    },
  });
  const { guardedExec } = await import("../src/guard.js");
  const out = await guardedExec(ENV, "ceo", "discord_create_channel", { name: "staff", type: "text" }, { direct: true });
  assert.ok(!/ปฏิเสธ|กำกวม/.test(out), `owner ต้องสร้างได้: ${out}`);
  assert.match(out, /สร้างแล้ว|new1|staff/);
});

test("guardrails: AI ริเริ่มเอง (ไม่ใช่ owner) ยังถูกด่านชื่อกำกวมปฏิเสธตามเดิม", async () => {
  mockFetch({ sbRows: { agent_config: cfgRows }, discord: { "GET /guilds/g1/channels": [] } });
  const { guardedExec } = await import("../src/guard.js");
  const out = await guardedExec(ENV, "cmo", "discord_create_channel", { name: "staff" }, {});
  assert.match(out, /ปฏิเสธ|กำกวม/);
});

test("cf_get: CF_ACCOUNT_ID เป็น placeholder → error บอกวิธีแก้ (ไม่ใช่ 404 ลึกลับ)", async () => {
  mockFetch({});
  const { execTool } = await import("../src/tools.js");
  const out = await execTool({ ...ENV, CF_ACCOUNT_ID: "your_account_id" }, "cto", "cf_get", { path: "/accounts/{account}/workers/scripts" });
  assert.match(out, /placeholder|wrangler secret put|Variables/i);
});

test("cf_get: account id จริง + มี token → ยิง Cloudflare ปกติ", async () => {
  const calls = mockFetch({});
  const { execTool } = await import("../src/tools.js");
  await execTool({ ...ENV, CF_ACCOUNT_ID: "abc123real", CF_API_TOKEN: "cf_tok" }, "cto", "cf_get", { path: "/accounts/{account}/workers/scripts" });
  assert.ok(calls.some((c) => c.u.includes("api.cloudflare.com") && c.u.includes("abc123real")));
});

test("finishTask: งานสนทนาเสร็จ → result เก็บสรุปสั้น ไม่ใช่ null (แก้ 'เสร็จแต่ไม่เจออะไรเลย')", async () => {
  const calls = mockFetch({ sbRows: { agent_tasks: [{ id: 5, source: "owner", role: "ceo" }], agent_config: [] } });
  const agent = await import("../src/agent.js");
  await agent.finishTask(ENV, { id: 5, source: "owner", role: "ceo", goal: "สวัสดี" }, "สวัสดีครับ วันนี้อากาศดี\nบรรทัดสอง", "done", null);
  const patch = calls.find((c) => c.method === "PATCH" && c.u.includes("agent_tasks"));
  assert.ok(patch, "ต้อง PATCH งาน");
  assert.ok(patch.body.result, "result ต้องไม่เป็น null");
  assert.match(patch.body.result, /ตอบผู้ใช้แล้ว/);
  assert.ok(patch.body.result.length <= 420, `สรุปต้องสั้น: ${patch.body.result.length}`);
});

test("finishTask: งาน internal (hb/delegate) เก็บผลงานเต็มตามเดิม + NOOP ไม่เขียน [ตอบผู้ใช้แล้ว]", async () => {
  const calls = mockFetch({ sbRows: { agent_tasks: [{ id: 7, source: "hb", role: "coo" }] } });
  const agent = await import("../src/agent.js");
  await agent.finishTask(ENV, { id: 7, source: "hb", role: "coo", goal: "รอบตรวจ" }, "ตรวจแล้วทุกอย่างปกติ", "done", null);
  const patch = calls.find((c) => c.method === "PATCH" && c.u.includes("agent_tasks"));
  assert.equal(patch.body.result, "ตรวจแล้วทุกอย่างปกติ");
});
