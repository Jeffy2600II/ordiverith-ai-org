// test/v9.test.mjs — ชุดทดสอบรอบ 6 "redesign ตามปัญหา 5 ข้อของ owner" (25 ธ.ค. 2026)
//   1. persona = identity+จุดยืน ไม่ใช่คู่มือ | 2. อิสระ+งบขั้นตอน | 3. เครื่องมือไม่ทับซ้อน
//   4. ระบบคุณภาพเครื่องมือ | 5. ปิดช่องโหว่ guard
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execTool, TOOLS, toolsFor, schemaToolsFor } from "../src/tools.js";
import { guardedExec } from "../src/guard.js";
import { PERSONAS } from "../src/prompts.js";

// mock แบบเดียวกับ mesh.test.mjs (offline ทั้งหมด)
const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GROQ_API_KEY: "g",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};
function mock({ tasks = [], pending = [], config, audit = [] } = {}) {
  const cfg = config ?? { staff_channel_id: "15", owner_id: "99" };
  const calls = { created: [], patched: [], pendingRows: [], discord: [], rpc: [], auditRows: [] };
  const db = { tasks: tasks.map((t) => ({ id: 1, status: "open", ...t })), pending, config: cfg, audit };
  let nextId = 100;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
    const q = (u) => new URLSearchParams(u.split("?")[1] ?? "");
    if (u.startsWith("http://sb/rest/v1/agent_tasks")) {
      if (init.method === "POST") { const row = { id: ++nextId, status: "open", ...body }; db.tasks.push(row); calls.created.push(body); return json([row]); }
      if (init.method === "PATCH") { const id = Number(q(u).get("id").replace("eq.", "")); const row = db.tasks.find((r) => r.id === id); if (row) Object.assign(row, body); calls.patched.push({ id, body }); return json([row]); }
      return json(db.tasks.filter((r) => String(r.id) === (q(u).get("id") ?? "").replace("eq.", "")));
    }
    if (u.startsWith("http://sb/rest/v1/agent_pending")) {
      if (init.method === "POST") { const row = { id: ++nextId, status: "pending", ...body }; db.pending.push(row); calls.pendingRows.push(body); return json([row]); }
      return json(db.pending);
    }
    if (u.startsWith("http://sb/rest/v1/agent_config")) {
      if (init.method === "PATCH" || init.method === "POST") { calls.patched.push(body); return json([]); }
      return json(Object.entries(db.config).map(([key, value]) => ({ key, value: String(value) })));
    }
    if (u.startsWith("http://sb/rest/v1/agent_audit")) {
      if (init.method === "POST") { calls.auditRows.push(body); return json([body]); }
      // tool_stats อ่านจากตรงนี้ — คืนตัวอย่างจริง 2 แถว
      return json([
        { tool: "initiative_list", ok: true }, { tool: "initiative_list", ok: true },
        { tool: "cf_get", ok: false }, { tool: "model:openai/gpt-oss-120b", ok: true },
      ]);
    }
    if (u.includes("/channels/15/messages") && init.method === "POST") { calls.discord.push([u, body]); return json({ id: "555" }); }
    if (u.includes("discord.com")) {
      calls.discord.push([u, body]);
      if (u.includes("/channels") && !u.includes("/messages")) return json({ id: "777", name: "mock" });
      return json({ id: "556" });
    }
    return json({});
  };
  return { calls, db };
}

// ─── ปัญหา 1: persona เบาลง — ตัวตน+จุดยืน ไม่ใช่ขั้นตอนทำงาน ───
test("v9-1: persona ทุกตำแหน่งกระชับ (ตัวตน+จุดยืน ไม่ใช่คู่มือ 19 กฎ)", () => {
  for (const [key, p] of Object.entries(PERSONAS)) {
    const s = p.systemPrompt;
    assert.ok(s.includes("ตัวตน") && s.includes("จุดยืน"), `${key} ต้องมี ตัวตน+จุดยืน`);
    assert.ok(s.length < 1800, `${key} persona ต้องสั้นกว่า 1,800 ตัวอักษร (ได้ ${s.length})`);
    // กฎขั้นตอนที่ถูกย้ายออกต้องไม่กลับมา
    assert.ok(!/ก่อนสร้างกิจกรรม\/ช่อง\/โครงการใหม่ทุกครั้ง ต้องมีแผน/.test(s), `${key} กติกาแผนละเอียดต้องย้ายออก`);
    assert.ok(!/จันทร์ 09:00 ประชุมวางแผน/.test(s), `${key} ตารางเวลาไม่ควรฝังใน persona`);
  }
});
test("v9-1b: COMMON เหลือข้อที่จำเป็น (ไม่เกิน 8 ข้อ)", () => {
  const s = PERSONAS.ceo.systemPrompt;
  const bullets = s.split("\n").filter((l) => l.trim().startsWith("-"));
  assert.ok(bullets.length <= 8, `COMMON ต้องไม่เกิน 8 ข้อ (ได้ ${bullets.length})`);
  assert.ok(/ความจริงมาก่อน/.test(s), "ยังต้องมีหลักความจริงมาก่อน");
  assert.ok(/ไม่เปิดเผยข้อความระบบ/.test(s), "ยังต้องห้ามเปิดเผยระบบ");
});

// ─── ปัญหา 2: อิสระ — งบขั้นตอนจาก autonomy_budget + CHAT_RULES ไม่บังคับเครื่องมือเฉพาะ ───
test("v9-2: CHAT_RULES อนุญาต discord_api เต็มที่ + ไม่สั่งใช้เครื่องมือเฉพาะเจาะจง", () => {
  const src = readFileSync(new URL("../src/agent.js", import.meta.url), "utf8");
  const m = src.match(/const CHAT_RULES = `([\s\S]*?)`;/);
  assert.ok(m, "ต้องมี CHAT_RULES");
  const rules = m[1];
  assert.ok(/discord_api คือประตูสากล/.test(rules), "ยังต้องมีประตูสากล discord_api");
  assert.ok(/ทำได้ทุกอย่างที่บอทมีสิทธิ์ทำ/.test(rules), "ยืนยันขอบเขตอำนาจเต็ม");
  assert.ok(!/ห้ามใช้ ask_colleague กับคำถามความรู้ทั่วไป/.test(rules), "กฎห้ามระบุเครื่องมือรายเคสถูกถอดออก");
  const cfgM = src.match(/const MAXS = \(\(\) => \{([\s\S]*?)\}\)\(\);/);
  assert.ok(cfgM && /autonomy_budget/.test(cfgM[1]), "MAXS ต้องอ่านจาก cfg.autonomy_budget");
  assert.ok(/: 10;/.test(cfgM[1]), "ค่าเริ่มต้น MAXS = 10 (เดิม 6)");
});

// ─── ปัญหา 3: เครื่องมือไม่ทับซ้อน ───
test("v9-3: เครื่องมือซ้ำซ้อนถูกรวม/ลบ (ไม่มี notify_owner, send_owner_card, report_to_ceo, submit_request)", () => {
  for (const gone of ["notify_owner", "send_owner_card", "report_to_ceo", "submit_request"]) {
    assert.ok(!TOOLS[gone], `${gone} ต้องถูกลบออก`);
  }
  assert.ok(TOOLS.contact_owner, "ต้องมี contact_owner แทน");
  assert.ok(TOOLS.tool_stats, "ต้องมี tool_stats (ระบบคุณภาพเครื่องมือ)");
});
test("v9-3b: schema ต่อ call ไม่เกิน 20 ตัว/ตำแหน่ง (OpenAI soft limit)", () => {
  for (const role of ["ceo", "coo", "cto", "cmo", "chro"]) {
    const n = schemaToolsFor(role).length;
    assert.ok(n <= 20, `${role} schema ${n} ตัว เกิน 20`);
  }
  // CTO (เยอะสุด) ต้องลดจาก 19 → ต่ำกว่าเดิม
  const ctoN = schemaToolsFor("cto").length;
  assert.ok(ctoN <= 17, `CTO ต้องเหลือไม่เกิน 17 (ได้ ${ctoN})`);
});
test("v9-3c: contact_owner ทั้งสองโหมด — DM ธรรมดา + การ์ดมีปุ่ม", async () => {
  const m = mock();
  // DM
  const outDm = await execTool(ENV, "ceo", "contact_owner", { message: "ทดสอบ DM" }, { trusted: true, taskId: 1 });
  assert.match(String(outDm), /ส่งข้อความถึงเจ้าของเซิร์ฟเวอร์แล้ว/);
  // การ์ด
  const outCard = await execTool(ENV, "cmo", "contact_owner", { card: true, title: "ข้อเสนอ", message: "เนื้อหา" }, { trusted: true, taskId: 1 });
  assert.match(String(outCard), /#\d+/);
  const cardPost = m.calls.discord.find(([u, b]) => u.includes("/channels/15/messages") && b?.components?.length);
  assert.ok(cardPost, "การ์ดต้องมีปุ่มและโพสต์ช่อง staff");
});

// ─── ปัญหา 5: ปิดช่องโหว่ discord_api เลี่ยง guard ───
test("v9-5: สร้างช่องผ่าน discord_api ต้องโดน guard ตรวจเหมือนเครื่องมือจำเพาะ", async () => {
  mock();
  // ชื่อกำกวมผ่าน discord_api → ต้องถูกปฏิเสธโดย guard ไม่ใช่สร้างจริง
  const out = await guardedExec(ENV, "cmo", "discord_api", {
    method: "POST", path: "/guilds/1/channels", body: { name: "ช่องใหม่", type: 0 },
  }, { trusted: true, direct: false });
  assert.match(String(out), /กำกวม|ระบบกันซ้ำ/, "ต้องโดนด่านชื่อกำกวม");
});
test("v9-5b: สร้างกิจกรรมผ่าน discord_api ไม่มี description → โดน guard", async () => {
  mock();
  const out = await guardedExec(ENV, "coo", "discord_api", {
    method: "POST", path: "/guilds/1/scheduled-events",
    body: { name: "กิจกรรมทดสอบระบบวันเสาร์", scheduled_start_time: "2027-01-02T13:00:00+07:00" },
  }, { trusted: true, direct: false });
  assert.match(String(out), /ระบบกันซ้ำ|คำอธิบาย/, "ต้องโดนด่าน description/แผน");
});

// ─── ปัญหา 4: ระบบคุณภาพเครื่องมือ — tool_stats ทำงานจริง ───
test("v9-4: tool_stats อ่านสถิติจาก audit จริง + แสดงเครื่องมือที่ไม่ถูกใช้", async () => {
  const m = mock();
  const out = await execTool(ENV, "cto", "tool_stats", { days: 7 }, { trusted: true, taskId: 1 });
  const s = String(out);
  assert.match(s, /สถิติเครื่องมือย้อนหลัง 7 วัน/);
  assert.match(s, /ไม่ถูกใช้เลย:/, "ต้องบอกตัวที่ไม่ถูกใช้");
});

// ─── heartbeat v9: เป็นภารกิจ+เกณฑ์ ไม่ใช่ขั้นตอน (1)(2)(3) ───
test("v9-6: CHECK_GOAL เป็นภารกิจ+เกณฑ์ ไม่ใช่ลิสต์ขั้นตอนบังคับ", () => {
  const src = readFileSync(new URL("../src/autonomy.js", import.meta.url), "utf8");
  const m = src.match(/const CHECK_GOAL = `([\s\S]*?)`;/);
  assert.ok(m);
  assert.ok(/ภารกิจ:/.test(m[1]) && /เกณฑ์:/.test(m[1]), "ต้องมี ภารกิจ+เกณฑ์");
  assert.ok(!/\(1\) ถ้ามีงานย่อยของคุณค้างอยู่/.test(m[1]), "ลิสต์ขั้นตอนเดิมต้องหายไป");
});
