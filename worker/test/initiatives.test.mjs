import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบระบบโครงการ "บริษัทขับเคลื่อนตัวเอง" (v7) — offline ทั้งหมด ด้วย mock network
const { proposeInitiative, updateInitiative, kickOffInitiative, listInitiatives, pushStaleInitiatives, parsePlanTasks, describeInitiativeRow } = await import("../src/initiatives.js");

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GROQ_API_KEY: "g",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};

function mock({ initiatives = [], cfg = {}, now = Date.now() } = {}) {
  const calls = { ini: [], iniPatch: [], tasks: [], audit: [], cfgSet: [], cards: [] };
  const db = { initiatives: initiatives.map((r) => ({ ...r })), config: { staff_channel_id: "15", ...cfg } };
  const iso = (t) => new Date(t).toISOString();
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });

    if (u.startsWith("http://sb/rest/v1/agent_initiatives")) {
      const q = new URLSearchParams(u.split("?")[1] ?? "");
      if (init.method === "POST") {
        const row = { id: db.initiatives.length + 1, progress_log: [], created_at: iso(now), updated_at: iso(now), ...body };
        db.initiatives.push(row);
        calls.ini.push(body);
        return json([row]);
      }
      if (init.method === "PATCH") {
        const id = Number(new URLSearchParams(u.split("?")[1]).get("id").replace("eq.", ""));
        const row = db.initiatives.find((r) => r.id === id);
        Object.assign(row, body);
        calls.iniPatch.push({ id, body });
        return json([row]);
      }
      // GET — จำลองการกรองฝั่งเซิร์ฟเวอร์ (status ทั้ง eq./in. และ updated_at=lt.)
      const status = q.get("status");
      let rows = db.initiatives;
      if (status?.startsWith("in.")) rows = rows.filter((r) => status.replace(/^in\./, "").replace(/[()]/g, "").split(",").includes(r.status));
      else if (status) rows = rows.filter((r) => r.status === status.replace("eq.", ""));
      const upd = q.get("updated_at");
      if (upd?.startsWith("lt.")) rows = rows.filter((r) => r.updated_at && r.updated_at < upd.slice(3));
      return json(rows.slice(0, 20));
    }
    if (u.startsWith("http://sb/rest/v1/agent_tasks")) { calls.tasks.push(body); return json([{ id: 55 }]); }
    if (u.startsWith("http://sb/rest/v1/agent_audit")) { calls.audit.push(body); return json(null, 201); }
    if (u.startsWith("http://sb/rest/v1/agent_config")) {
      if (init.method === "POST") { db.config[body.key] = body.value; calls.cfgSet.push(body); return json(null, 201); }
      return json(Object.entries(db.config).map(([key, value]) => ({ key, value })));
    }
    if (u.startsWith("http://sb/rest/v1/rpc/")) return json([]);
    if (u.includes("discord.com")) { calls.cards.push([u, body]); return new Response(null, { status: 204 }); }
    if (u.startsWith("http://gw")) return json({ ok: true });
    return json([]);
  };
  return { calls, db };
}

test("parsePlanTasks: 'ตำแหน่ง: งาน' ต่อบรรทัด — ไม่ระบุตำแหน่ง = เจ้าของโครงการ", () => {
  const tasks = parsePlanTasks("cmo: ออกแบบประกาศเชิญชวน\ncto - ตรวจระบบสถิติ\nจัดกติกากิจกรรม", "coo");
  assert.deepEqual(tasks.map((t) => t.role), ["cmo", "cto", "coo"]);
  assert.match(tasks[1].goal, /ตรวจระบบสถิติ/);
  assert.equal(parsePlanTasks("ab\n\nok", "ceo").length, 0, "บรรทัดสั้นกว่า 4 ตัวอักษรตัดทิ้ง");
});

test("proposeInitiative: สร้างโครงการ proposed + งานย่อย + โพสต์ staff + นับโควตา/วัน", async () => {
  const { calls } = mock();
  const r = await proposeInitiative(ENV, {
    title: "กิจกรรมต้อนรับปีใหม่",
    objective: "ดึงสมาชิกกลับมาใช้เซิร์ฟเวอร์ช่วงปีใหม่ตามสถิติที่ผู้ใช้ลดลง",
    plan: "cmo: ออกแบบประกาศ\nchro: เตรียมกติกา",
    role: "cmo",
  });
  assert.ok(r.id >= 1);
  assert.equal(r.tasks, 2);
  assert.equal(calls.ini[0].status, "proposed");
  assert.equal(calls.ini[0].owner_role, "cmo");
  assert.deepEqual(calls.ini[0].tasks.map((t) => t.status), ["todo", "todo"]);
  assert.equal(calls.cards.length, 1, "ต้องโพสต์แจ้งช่อง staff");
  assert.equal(calls.cfgSet.filter((c) => c.key.startsWith("ini_prop_cmo_")).length, 1, "ต้องนับโควตารายวัน");
});

test("proposeInitiative: เกิน 3 โครงการ/วัน = ปฏิเสธ + ชื่อซ้ำที่ยังไม่จบ = ปฏิเสธ", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const { calls } = mock({ initiatives: [{ id: 1, title: "โครงการเดิม", status: "active", owner_role: "ceo", tasks: [] }], cfg: { [`ini_prop_ceo_${today}`]: "3" } });
  await assert.rejects(() => proposeInitiative(ENV, { title: "อะไรใหม่", objective: "ทดสอบโควตารายวัน", role: "ceo" }), /เพดาน 3/);
  await assert.rejects(() => proposeInitiative(ENV, { title: "โครงการเดิม", objective: "ทดสอบชื่อซ้ำ", role: "ceo" }), /มีโครงการชื่อนี้อยู่แล้ว/);
  assert.equal(calls.ini.length, 0);
});

test("kick-off: ส่งเฉพาะงาน 'todo' เข้าคิว agent_tasks + ทำเครื่องหมาย sent + โพสต์ประกาศ", async () => {
  const { calls, db } = mock({ initiatives: [{ id: 3, title: "โครงการทดสอบ", status: "proposed", owner_role: "ceo", tasks: [
    { role: "cmo", goal: "งานที่ 1", status: "todo" },
    { role: "cto", goal: "งานที่ 2", status: "todo" },
    { role: "coo", goal: "งานเสร็จแล้ว", status: "done" },
  ] }] });
  const sent = await kickOffInitiative(ENV, db.initiatives[0]);
  assert.equal(sent, 2, "ส่งเฉพาะงาน todo (2 จาก 3)");
  assert.equal(calls.tasks.length, 2);
  assert.equal(db.initiatives[0].tasks.filter((t) => t.status === "sent").length, 2);
  assert.equal(calls.cards.length, 1, "โพสต์ประกาศ kick-off ที่ช่อง staff");
});

test("updateInitiative → active: kick-off งาน 'todo' เข้าคิวอัตโนมัติ (deterministic)", async () => {
  const row = { id: 7, title: "ระบบ FAQ อัตโนมัติ", status: "proposed", owner_role: "cto", progress_log: [], tasks: [
    { role: "cto", goal: "ออกแบบโครงสร้าง", status: "todo" },
    { role: "cmo", goal: "เขียนคำถามยอดฮิต", status: "todo" },
    { role: "chro", goal: "ทดสอบกับสมาชิก", status: "sent" },
  ] };
  const { calls, db } = mock({ initiatives: [row] });
  const out = await updateInitiative(ENV, { id: 7, status: "active", role: "ceo" });
  assert.match(out, /kick-off ส่งงาน 2 ชิ้น/);
  assert.equal(calls.tasks.length, 2, "ส่งเฉพาะงาน todo 2 ชิ้น (ตัว sent/done ไม่ส่งซ้ำ)");
  assert.match(calls.tasks[0].goal, /\[โครงการ #7: ระบบ FAQ อัตโนมัติ\]/);
  assert.equal(calls.tasks[0].source, "initiative");
  assert.equal(db.initiatives[0].status, "active");
  const sent = db.initiatives[0].tasks.filter((t) => t.status === "sent").length;
  assert.equal(sent, 3, "งานที่ส่งแล้วต้องถูกทำเครื่องหมาย sent ใน tasks");
});

test("updateInitiative: done ต้องมี result เสมอ · progress บันทึกลง log · task_index เกิน = error ชัดเจน", async () => {
  const { db } = mock({ initiatives: [{ id: 9, title: "โครงการ A", status: "active", owner_role: "ceo", progress_log: [], tasks: [{ role: "ceo", goal: "งานเดียว", status: "sent" }] }] });
  await assert.rejects(() => updateInitiative(ENV, { id: 9, status: "done", role: "ceo" }), /ต้องมีสรุปผล/);
  await updateInitiative(ENV, { id: 9, progress: "เดินไปได้ครึ่งทาง", role: "ceo" });
  assert.equal(db.initiatives[0].progress_log.length, 1);
  assert.match(db.initiatives[0].progress_log[0].text, /ครึ่งทาง/);
  await updateInitiative(ENV, { id: 9, task_index: 1, task_status: "done", role: "ceo" });
  assert.equal(db.initiatives[0].tasks[0].status, "done");
  await assert.rejects(() => updateInitiative(ENV, { id: 9, task_index: 5, role: "ceo" }), /task_index ไม่ถูกต้อง/);
  await updateInitiative(ENV, { id: 9, status: "done", result: "จบแล้ว ได้บทเรียน 3 ข้อ", role: "ceo" });
  assert.equal(db.initiatives[0].status, "done");
  assert.match(db.initiatives[0].result, /บทเรียน 3 ข้อ/);
});

test("pushStaleInitiatives: active นิ่งเกิน 3 วัน → สร้างงานเตือนเจ้าของ · เตือนซ้ำเมื่อครบ 24 ชม. เท่านั้น", async () => {
  const stale = new Date(Date.now() - 4 * 24 * 36e5).toISOString();
  const fresh = new Date(Date.now() - 1 * 24 * 36e5).toISOString();
  const { calls, db } = mock({
    initiatives: [
      { id: 11, title: "โครงการค้าง", status: "active", owner_role: "cmo", updated_at: stale, tasks: [{ role: "cmo", goal: "x", status: "sent" }] },
      { id: 12, title: "โครงการสด", status: "active", owner_role: "ceo", updated_at: fresh, tasks: [] },
    ],
  });
  await pushStaleInitiatives(ENV);
  assert.equal(calls.tasks.length, 1, "เตือนเฉพาะโครงการค้าง");
  assert.equal(calls.tasks[0].role, "cmo");
  assert.match(calls.tasks[0].goal, /เตือนโครงการค้าง #11/);
  // เรียกซ้ำทันที — ต้องไม่เตือนซ้ำ (กัน 24 ชม.)
  const calls2 = calls.tasks.length;
  await pushStaleInitiatives(ENV);
  assert.equal(calls.tasks.length, calls2, "ห่างกันไม่ถึง 24 ชม. ห้ามเตือนซ้ำ");
});

test("listInitiatives + describeInitiativeRow: แสดงสถานะไทย + นับงานเสร็จ", async () => {
  const { } = mock({ initiatives: [
    { id: 1, title: "โครงการเดินหน้า", status: "active", owner_role: "cto", tasks: [{ role: "cto", goal: "a", status: "done" }, { role: "coo", goal: "b", status: "sent" }] },
    { id: 2, title: "โครงการเสร็จ", status: "done", owner_role: "ceo", tasks: [] },
  ] });
  const txt = await listInitiatives(ENV, "");
  assert.match(txt, /#1 🟢 เดินหน้า/);
  assert.match(txt, /งาน 1\/2 เสร็จ/);
  assert.match(txt, /#2 ✅ เสร็จ/);
  const row = describeInitiativeRow({ id: 1, title: "ทดสอบแถว", status: "active", owner_role: "cto", tasks: [{ status: "done" }, { status: "sent" }] });
  assert.match(row, /🟢 เดินหน้า/);
  assert.match(row, /งาน 1\/2/);
  assert.match(row, /\[CTO\]/);
});
