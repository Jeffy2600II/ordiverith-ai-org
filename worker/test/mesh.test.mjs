import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบ v7.2 "Agent Mesh ตอบรับจริง" — แก้บัคการมอบหมายงาน/สื่อสารระหว่างฝ่าย
// offline ทั้งหมด ด้วย mock network
const { TOOLS, execTool, toolsFor, normalizeRole } = await import("../src/tools.js");

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GROQ_API_KEY: "g",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};

// ───── mock supabase/discord ─────
function mock({ tasks = [], pending = [], config = { staff_channel_id: "15" } } = {}) {
  const calls = { created: [], patched: [], pendingRows: [], discord: [], rpc: [] };
  const db = { tasks: tasks.map((t) => ({ id: 1, status: "open", ...t })), pending, config };
  let nextId = 100;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
    const q = (u) => new URLSearchParams(u.split("?")[1] ?? "");

    if (u.startsWith("http://sb/rest/v1/agent_tasks")) {
      if (init.method === "POST") {
        const row = { id: ++nextId, status: "open", ...body };
        db.tasks.push(row);
        calls.created.push(body);
        return json([row]);
      }
      if (init.method === "PATCH") {
        const id = Number(q(u).get("id").replace("eq.", ""));
        const row = db.tasks.find((r) => r.id === id);
        if (row) Object.assign(row, body);
        calls.patched.push({ id, body });
        return json([row]);
      }
      // GET — จำลอง filter ที่ใช้จริง (id, requester_role, source in.)
      const qs = q(u);
      let rows = db.tasks;
      const id = qs.get("id");
      if (id) rows = rows.filter((r) => String(r.id) === id.replace("eq.", ""));
      const rr = qs.get("requester_role");
      if (rr) rows = rows.filter((r) => r.requester_role === rr.replace("eq.", ""));
      const src = qs.get("source");
      if (src?.startsWith("in.")) {
        const list = src.replace(/^in\./, "").replace(/[()]/g, "").split(",");
        rows = rows.filter((r) => list.includes(r.source));
      } else if (src) rows = rows.filter((r) => r.source === src.replace("eq.", ""));
      const sel = qs.get("select");
      if (sel) rows = rows.map((r) => Object.fromEntries(sel.split(",").map((k) => [k, r[k]])));
      return json(rows);
    }
    if (u.startsWith("http://sb/rest/v1/agent_pending")) {
      if (init.method === "POST") {
        const row = { id: db.pending.length + 1, status: "pending", ...body };
        db.pending.push(row);
        calls.pendingRows.push(body);
        return json([row]);
      }
      return json(db.pending.filter((r) => r.status === "pending"));
    }
    if (u.startsWith("http://sb/rest/v1/agent_config")) {
      if (init.method === "POST") { db.config[body.key] = body.value; return json(null, 201); }
      return json(Object.entries(db.config).map(([key, value]) => ({ key, value })));
    }
    if (u.startsWith("http://sb/rest/v1/rpc/")) { calls.rpc.push(body); return json([]); }
    if (u.includes("discord.com")) {
      calls.discord.push([u, body]);
      return new Response(JSON.stringify({ id: "msg_1" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.startsWith("http://gw")) return json({ ok: true });
    return json([]);
  };
  return { calls, db };
}

// ───────── normalizeRole: ชื่อตำแหน่งหลายรูปแบบ ─────────
test("normalizeRole: ไทย/อังกฤษ/พิมพ์เล่น → role มาตรฐาน", () => {
  assert.equal(normalizeRole("ceo"), "ceo");
  assert.equal(normalizeRole("CEO"), "ceo");
  assert.equal(normalizeRole("ซีอีโอ"), "ceo");
  assert.equal(normalizeRole("ซีทีโอ"), "cto");
  assert.equal(normalizeRole("CTO"), "cto");
  assert.equal(normalizeRole("HR"), "chro");
  assert.equal(normalizeRole("hr"), "chro");
  assert.equal(normalizeRole("ให้ cto ช่วยดู"), "cto");
  assert.equal(normalizeRole("การตลาด"), "cmo");
  assert.equal(normalizeRole("คนงานทำความสะอาด"), null);
});

// ───────── delegate: ต้องผูก parent + ส่งต่อบริบท + ห้าม NOOP ─────────
test("delegate: สร้างงานพร้อม parent_id/depth/บริบทช่องตอบกลับ และสั่งให้รายงานผลรูปธรรม", async () => {
  const m = mock({ tasks: [{ id: 7, role: "ceo", source: "owner", status: "open", depth: 0, reply_channel_id: "ch123", reply_message_id: "m456", user_id: "u1" }] });
  const out = await execTool(ENV, "ceo", "delegate", { role: "ซีทีโอ", goal: "ตรวจสอบระบบ cron ทำงานปกติไหม" }, { trusted: true, taskId: 7 });
  const created = m.calls.created[0];
  assert.ok(created, "ต้องสร้างงานใหม่");
  assert.equal(created.role, "cto");
  assert.equal(created.source, "delegate");
  assert.equal(created.parent_id, 7, "ต้องผูก parent_id กับงานผู้มอบหมาย");
  assert.equal(created.requester_role, "ceo");
  assert.equal(created.depth, 1);
  assert.equal(created.reply_channel_id, "ch123", "ต้องส่งต่อช่องที่ผู้ใช้รอคำตอบ");
  assert.equal(created.reply_message_id, "m456");
  assert.equal(created.user_id, "u1");
  assert.match(created.goal, /ห้ามตอบ NOOP/, "goal ต้องสั่งให้ลงมือจริงและรายงานผล");
  assert.match(String(out), /CTO/);
});

test("delegate: ห่วงโซ่ลึกเกิน 3 ชั้น → ปฏิเสธ", async () => {
  const m = mock({ tasks: [{ id: 7, depth: 3, source: "delegate" }] });
  const out = await execTool(ENV, "ceo", "delegate", { role: "cto", goal: "ทำอะไรก็ได้" }, { trusted: true, taskId: 7 });
  assert.match(String(out), /ผิดพลาด/);
  assert.match(String(out), /ลึกเกินไป/);
});

test("delegate: มอบให้ตำแหน่งที่ไม่มีอยู่ → แจ้งชัดเจน (แก้บัค 'มอบหมายให้ใครก็ไม่รู้')", async () => {
  const m = mock();
  const out = await execTool(ENV, "ceo", "delegate", { role: "แม่บ้าน", goal: "ทำความสะอาด" }, { trusted: true, taskId: 1 });
  assert.match(String(out), /ไม่รู้จักตำแหน่งนี้/);
  assert.equal(m.calls.created.length, 0);
});

// ───────── my_delegations: เห็นงานค้าง + ผลล่าสุด ─────────
test("my_delegations: แสดงงานค้างและผลงานล่าสุดของตำแหน่งตนเอง", async () => {
  const m = mock({
    tasks: [
      { id: 20, role: "cto", source: "delegate", status: "open", requester_role: "ceo", goal: "[มอบงานจาก CEO] ตรวจระบบ", result: null },
      { id: 19, role: "cmo", source: "delegate", status: "done", requester_role: "ceo", goal: "[มอบงานจาก CEO] ออกแบบประกาศ", result: "โพสต์ประกาศแล้ว 1 ชิ้น" },
    ],
  });
  const out = await execTool(ENV, "ceo", "my_delegations", {}, { trusted: true, taskId: 1 });
  assert.match(String(out), /งานที่ยังค้างอยู่ \(1\)/);
  assert.match(String(out), /CTO/);
  assert.match(String(out), /ตรวจระบบ/);
  assert.match(String(out), /โพสต์ประกาศแล้ว/);
});

// ───────── send_owner_card: ส่งหน้าต่างยืนยันจริง ─────────
test("v9 contact_owner(card=true): สร้างการ์ดรออนุมัติจริง (แทน send_owner_card เดิม)", async () => {
  const m = mock();
  const out = await execTool(ENV, "cmo", "contact_owner", { card: true, title: "ทดสอบหน้าต่าง", message: "นี่คือการทดสอบระบบจาก CMO" }, { trusted: true, taskId: 1 });
  const pend = m.calls.pendingRows[0];
  assert.ok(pend, "ต้องสร้างแถว agent_pending");
  assert.equal(pend.role, "cmo");
  assert.equal(pend.tool, "notify_staff");
  assert.match(String(out), /#\d+/);
  // การ์ดต้องถูกโพสต์ลงช่อง staff จริง (มี embed/ปุ่ม)
  const cardPost = m.calls.discord.find(([u, b]) => u.includes("/channels/15/messages") && b?.components?.length);
  assert.ok(cardPost, "การ์ดต้องมีปุ่มกดและโพสต์ลงช่อง staff");
  assert.ok(cardPost[1].components.some((row) => row.components.some((c) => /อนุมัติ|ยกเลิก/.test(c.custom_id + c.label))));
});

test("v9 contact_owner(card=true): งานจากสมาชิก (ไม่ trusted) ใช้ไม่ได้ — สิทธิ์เฉพาะทีมเซิร์ฟเวอร์", async () => {
  const m = mock();
  const out = await execTool(ENV, "ceo", "contact_owner", { card: true, title: "x", message: "y" }, { trusted: false, taskId: 1 });
  assert.match(String(out), /ผิดพลาด|ไม่มีสิทธิ์/);
  assert.equal(m.calls.pendingRows.length, 0);
  // และต้องไม่โผล่ใน toolsFor ของงานสมาชิก
  const names = toolsFor("ceo", { trusted: false }).map(([n]) => n);
  assert.ok(!names.includes("contact_owner"), "สมาชิกต้องไม่เห็น contact_owner");
  assert.ok(!names.includes("my_delegations"), "สมาชิกต้องไม่เห็น my_delegations");
  const trustedNames = toolsFor("ceo", { trusted: true }).map(([n]) => n);
  assert.ok(trustedNames.includes("contact_owner"));
  assert.ok(trustedNames.includes("my_delegations"));
});

// ───────── notifyParent: งานแม่ปิดแล้ว → สร้างงาน ack ให้ผู้มอบหมาย ─────────
test("notifyParent: งานแม่ปิดไปแล้ว → ผู้มอบหมายได้รับงาน 'ผลงาน' กลับมา (ไม่หลุดหาย)", async () => {
  // notifyParent ไม่ได้ export ตรงๆ — ทดสอบผ่าน finishTask ของ agent.js
  const agent = await import("../src/agent.js");
  const m = mock({
    tasks: [
      { id: 7, role: "ceo", source: "owner", status: "done", history: [] }, // งานแม่ปิดแล้ว
      { id: 8, role: "cto", source: "delegate", status: "open", parent_id: 7, requester_role: "ceo", depth: 1, goal: "[มอบงานจาก CEO] ตรวจระบบ" },
    ],
  });
  await agent.finishTask(ENV, m.db.tasks[1], "ตรวจแล้ว cron ทำงานปกติ พบงานค้าง 0 ชิ้น", "done", []);
  const ack = m.calls.created.find((c) => c.source === "ack");
  assert.ok(ack, "ต้องสร้างงาน ack ให้ผู้มอบหมาย");
  assert.equal(ack.role, "ceo");
  assert.match(ack.goal, /ผลงานจาก CTO/);
  assert.match(ack.goal, /\(#8\)\]/);
  // งานลูกต้องถูกปิด + เก็บผล
  const patch = m.calls.patched.find((p) => p.id === 8);
  assert.equal(patch.body.status, "done");
  assert.match(patch.body.result, /cron ทำงานปกติ/);
  // ผลงานต้องถูกโพสต์ช่อง staff (งานภายในไม่มีช่องตอบผู้ใช้)
  const staff = m.calls.discord.find(([u, b]) => u.includes("/channels/15/messages") && /รายงานผลงาน/.test(b?.content ?? ""));
  assert.ok(staff, "ต้องโพสต์ผลงานที่ช่อง staff");
});

test("notifyParent: งานแม่ยังเปิด → ผนวกคำตอบเข้า history งานแม่ (เส้นทางเดิมยังทำงาน)", async () => {
  const agent = await import("../src/agent.js");
  const m = mock({
    tasks: [
      { id: 7, role: "ceo", source: "owner", status: "open", history: [{ role: "user", content: "ถามอะไรบางอย่าง" }] },
      { id: 8, role: "cto", source: "colleague", status: "open", parent_id: 7, requester_role: "ceo", depth: 1, goal: "[คำถามจาก CEO] ..." },
    ],
  });
  await agent.finishTask(ENV, m.db.tasks[1], "คำตอบคือ 42", "done", []);
  const patch = m.calls.patched.find((p) => p.id === 7);
  assert.ok(patch, "ต้อง PATCH งานแม่");
  assert.equal(patch.body.not_before, null, "ปลดล็อคให้งานแม่ทำต่อได้ทันที");
  const appended = patch.body.history.at(-1);
  assert.match(appended.content, /คำตอบจาก CTO/);
  assert.match(appended.content, /42/);
  assert.equal(m.calls.created.filter((c) => c.source === "ack").length, 0, "แม่ยังเปิด → ไม่สร้างงาน ack ซ้ำ");
});

test("notifyParent: มีช่องตอบผู้ใช้อยู่แล้ว → ไม่สร้างงาน ack (ผลไปช่องนั้นแล้ว)", async () => {
  const agent = await import("../src/agent.js");
  const m = mock({
    tasks: [
      { id: 7, role: "ceo", source: "owner", status: "done", history: [] },
      { id: 8, role: "cto", source: "delegate", status: "open", parent_id: 7, requester_role: "ceo", depth: 1, reply_channel_id: "ch999", reply_message_id: "m1", goal: "[มอบงานจาก CEO] ทดสอบ" },
    ],
  });
  await agent.finishTask(ENV, m.db.tasks[1], "ทำเสร็จแล้วได้ผลอย่างนี้", "done", []);
  assert.equal(m.calls.created.filter((c) => c.source === "ack").length, 0);
  // แต่ต้องตอบลงช่องผู้ใช้ พร้อมชื่อตำแหน่ง
  const reply = m.calls.discord.find(([u, b]) => u.includes("/channels/ch999/messages"));
  assert.ok(reply, "ต้องโพสต์คำตอบลงช่องผู้ใช้");
  assert.match(reply[1].content, /^\*\*\[CTO\]\*\*/, "ต้องนำหน้าด้วยชื่อตำแหน่งผู้ตอบ");
});

test("notifyParent: งาน ack ไม่ซ้ำ (มีงานเปิดอยู่แล้ว → ไม่สร้างเพิ่ม)", async () => {
  const agent = await import("../src/agent.js");
  const m = mock({
    tasks: [
      { id: 7, role: "ceo", source: "owner", status: "done", history: [] },
      { id: 8, role: "cto", source: "delegate", status: "open", parent_id: 7, requester_role: "ceo", depth: 1, goal: "[มอบงานจาก CEO] ตรวจระบบ" },
      { id: 50, role: "ceo", source: "ack", status: "open", goal: "[ผลงานจาก CTO ตามงานที่คุณมอบหมาย (#8)] เดิมอยู่แล้ว" },
    ],
  });
  await agent.finishTask(ENV, m.db.tasks[1], "ผลใหม่", "done", []);
  assert.equal(m.calls.created.filter((c) => c.source === "ack").length, 0, "ต้องไม่สร้าง ack ซ้ำ");
});

// ───────── sendReply ซ้ำ: suppressChannelReply ─────────
test("finishTask: suppressChannelReply → ไม่โพสต์ลงช่อง (gateway เป็นคนส่งเอง)", async () => {
  const agent = await import("../src/agent.js");
  const m = mock({
    tasks: [{ id: 9, role: "ceo", source: "owner", status: "open", reply_channel_id: "ch1", reply_message_id: "m1", goal: "คำถามผู้ใช้" }],
  });
  await agent.finishTask(ENV, m.db.tasks[0], "คำตอบ", "done", [], { suppressChannelReply: true });
  assert.ok(!m.calls.discord.some(([u]) => u.includes("/channels/ch1/messages")), "ห้ามโพสต์เองเมื่อ suppress");
  // ไม่มี suppress → โพสต์ปกติ
  const m2 = mock({
    tasks: [{ id: 9, role: "ceo", source: "owner", status: "open", reply_channel_id: "ch1", reply_message_id: "m1", goal: "คำถามผู้ใช้" }],
  });
  await agent.finishTask(ENV, m2.db.tasks[0], "คำตอบ", "done", []);
  assert.ok(m2.calls.discord.some(([u]) => u.includes("/channels/ch1/messages")), "ปกติต้องโพสต์เอง");
});
