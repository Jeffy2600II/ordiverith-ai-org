import test from "node:test";
import assert from "node:assert/strict";

// ═══ ชุดทดสอบ v8.4 (25 ธ.ค. 2026) — "Cache Probe + Audit ครบทุก Provider" ═══
// 1) chatModel บันทึก audit ให้ provider ที่ตอบสำเร็จทุกตัว (gemini/workers-ai เคยหายไป)
// 2) chatModel บันทึก audit เมื่อ provider ล้ม (เคยหายทั้งหมด)
// 3) groqProbe: โครงสร้าง shots ครบ 3 กลุ่มแยกตัวแปร (A ไม่มี tools / B มี tools / C สั้น=ควบคุมลบ)
// 4) groqProbe: คู่เดียวกันต้องส่ง prefix เหมือนเป๊ะ + tools เป็นตัวแปรเดียวที่ต่าง
// 5) /internal/cache-probe มีอยู่จริงใน index.js และผูก internal-secret

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k",
  GROQ_API_KEY: "g1", GROQ_API_KEY_2: "g2",
  GEMINI_API_KEY: "gm1",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};

// mock fetch แบบ v82.test.mjs — เพิ่ม gemini + workers-ai ให้ตอบสำเร็จ/ล้มตามที่กำหนด
function mockFetch({ groqQueue = [], gemini = null, sbRows = {} } = {}) {
  const calls = [];
  const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
  let gi = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ u, method: init.method ?? "GET", body, headers: init.headers });
    if (u.startsWith("http://sb/rest/v1/")) {
      const table = u.split("/rest/v1/")[1].split("?")[0];
      if (init.method === "POST") return json(sbRows[table]?.POST ?? [], 201);
      if (init.method === "PATCH") return json(sbRows[table]?.PATCH ?? [], 200);
      return json(sbRows[table] ?? [], 200);
    }
    if (u.startsWith("https://api.groq.com/")) {
      const q = groqQueue[gi++];
      if (!q) return json({ error: { message: "no more mock" } }, 500);
      return json(q, q.__status ?? 200);
    }
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      if (gemini === "fail") return json({ error: { message: "boom" } }, 500);
      return json({ candidates: [{ content: { parts: [{ text: "ตอบจาก gemini" }] } }] });
    }
    return json({});
  };
  return calls;
}

const cfgRows = Object.entries({ guild_id: "g1", staff_channel_id: "15" }).map(([key, value]) => ({ key, value }));

// ─── 1+2: chatModel บันทึก audit ครบทุก provider ───
test("v8.4: chatModel — groq ล้ม ตกไป gemini สำเร็จ → มีบันทึก audit ทั้งความล้มของ groq และความสำเร็จของ gemini", async () => {
  // groq โดน 429 ทั้ง 2 คีย์ ทั้ง 2 โมเดล (จำนวน mock ให้เผื่อรอบ retry ของ chatModel หลัก+สำรอง)
  const calls = mockFetch({
    groqQueue: Array.from({ length: 12 }, () => ({ __status: 429, error: { message: "Rate limit reached" } })),
    gemini: "ok",
    sbRows: { agent_config: cfgRows },
  });
  const { chatModel } = await import("../src/models.js");
  const out = await chatModel(ENV, { system: "ทดสอบ", messages: [{ role: "user", content: "hi" }] });
  assert.equal(out.provider, "gemini");
  // หา POST ลง agent_audit
  const auditPosts = calls.filter((c) => c.u.includes("agent_audit") && c.method === "POST");
  const tools = auditPosts.map((c) => c.body?.tool);
  assert.ok(tools.some((t) => String(t).startsWith("model:openai/gpt-oss-120b")), "ต้องบันทึกความล้มของ groq: " + tools.join(","));
  assert.ok(tools.some((t) => String(t).startsWith("model:gemini")), "ต้องบันทึกความสำเร็จของ gemini: " + tools.join(","));
  // แถว gemini ต้อง ok=true พร้อมเวลา (ms)
  const geminiRow = auditPosts.find((c) => String(c.body?.tool).startsWith("model:gemini"));
  assert.equal(geminiRow.body.ok, true);
  assert.match(String(geminiRow.body.result), /\d+ms/);
});

test("v8.4: chatModel — ทุก provider ล้ม → ทุกตัวมีบันทึก audit ok=false (ไม่หายเงียบอีก)", async () => {
  const calls = mockFetch({
    groqQueue: [{ __status: 429, error: { message: "rl" } }, { __status: 429, error: { message: "rl" } }, { __status: 429, error: { message: "rl" } }, { __status: 429, error: { message: "rl" } }],
    gemini: "fail",
    sbRows: { agent_config: cfgRows },
  });
  const { chatModel } = await import("../src/models.js");
  // workers-ai ไม่มี binding AI ใน ENV และไม่มี CF token → not available → gemini fail = โยน error
  await assert.rejects(() => chatModel(ENV, { system: "s", messages: [{ role: "user", content: "x" }] }));
  const auditPosts = calls.filter((c) => c.u.includes("agent_audit") && c.method === "POST");
  const errs = auditPosts.filter((c) => c.body?.ok === false);
  assert.ok(errs.length >= 2, "ต้องมีบันทึกล้มอย่างน้อย 2 แถว (groq อย่าง + gemini อย่าง): " + JSON.stringify(auditPosts.map((c) => c.body?.tool)));
});

// ─── 3+4: groqProbe โครงสร้าง ───
test("v8.4: groqProbe — ยิง 6 shots ครบ 3 กลุ่ม และคู่เดียวกัน prefix เหมือนเป๊ะ ต่างกันแค่ตัวแปรที่ตั้งใจ", async () => {
  // preflight กิน 1 reply + 6 shots = ต้องเตรียม mock 7 ชุด (แถวแรกสำหรับ preflight)
  const calls = mockFetch({
    groqQueue: Array.from({ length: 7 }, (_, i) => ({
      choices: [{ message: { content: "ok" } }],
      usage: { total_tokens: 1500, prompt_tokens_info: { cached_tokens: i >= 1 ? 1400 : 0 } },
    })),
    sbRows: { agent_config: cfgRows },
  });
  const { groqProbe } = await import("../src/models.js");
  const out = await groqProbe(ENV);
  assert.equal(out.shots.length, 6, "ต้องมี 6 shots");
  const by = Object.fromEntries(out.shots.map((s) => [s.name, s]));
  for (const n of ["A1_long_notools", "A2_long_notools", "B1_long_tools", "B2_long_tools", "C1_short_notools", "C2_short_notools"]) {
    assert.ok(by[n], `ต้องมี shot ${n}`);
    assert.equal(by[n].status, 200, `${n} status`);
  }
  // ตรวจ request จริงที่ยิงไป: คู่ A เหมือนเป๊ะ, B มี tools, C สั้น (ข้าม preflight ตัวแรก)
  const reqs = calls.filter((c) => c.u.startsWith("https://api.groq.com/"));
  assert.equal(reqs.length, 7);
  const [pf, a1, a2, b1, b2, c1, c2] = reqs.map((r) => r.body);
  assert.ok(String(a1.messages[0].content).length > 500, "A ต้องเป็น system ยาว");
  assert.equal(a1.messages[0].content, a2.messages[0].content, "คู่ A prefix ต้องเหมือนกันเป๊ะ");
  assert.equal(b1.messages[0].content, b2.messages[0].content, "คู่ B prefix ต้องเหมือนกันเป๊ะ");
  assert.equal(a1.messages[0].content, b1.messages[0].content, "A กับ B ใช้ prefix ยาวเดียวกัน (ต่างที่ tools)");
  assert.ok(Array.isArray(b1.tools) && b1.tools.length === 1, "B ต้องมี tools 1 ตัว");
  assert.ok(!a1.tools, "A ต้องไม่มี tools");
  assert.ok(c1.messages[0].content.length < 100, "C ต้องเป็น system สั้น (ต่ำกว่าเกณฑ์แคช)");
  assert.equal(c1.messages[0].content, c2.messages[0].content, "คู่ C prefix ต้องเหมือนกันเป๊ะ");
  // ทุก request ใช้คีย์เดียวกัน (preflight เลือกแล้ว)
  assert.ok(reqs.every((r) => JSON.stringify(r.headers).includes("g1")), "ทุก shot ต้องใช้คีย์เดียวกัน");
});

test("v8.4: groqProbe — คีย์แรกโดน 403 → preflight ข้ามไปคีย์สองอัตโนมัติ", async () => {
  // preflight กิน 2 ครั้ง (k1 โดน 403, k2 ผ่าน) + 6 shots = 8 mock replies
  const calls = mockFetch({
    groqQueue: [
      { __status: 403, error: { message: "Forbidden" } }, // preflight k1 → 403
      { choices: [{ message: { content: "ok" } }], usage: { total_tokens: 5 } }, // preflight k2 → ผ่าน
      ...Array.from({ length: 6 }, () => ({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 100 } })),
    ],
    sbRows: { agent_config: cfgRows },
  });
  const { groqProbe } = await import("../src/models.js");
  const out = await groqProbe(ENV);
  assert.equal(out.keyId, "k2", "ต้องเลือกคีย์สอง");
  assert.ok(out.shots.every((s) => s.status === 200), "ทุก shot ต้องสำเร็จด้วยคีย์สอง");
  const reqs = calls.filter((c) => c.u.startsWith("https://api.groq.com/"));
  assert.equal(reqs.length, 8, "preflight 2 + shots 6");
  assert.ok(reqs[2] && JSON.stringify(reqs[2].headers).includes("g2"), "shot แรกหลัง preflight ต้องใช้ g2");
});

test("v8.4: groqProbe — บันทึกสรุปผลลง agent_audit เป็น model:...|probe", async () => {
  const calls = mockFetch({
    groqQueue: Array.from({ length: 6 }, () => ({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 100 } })),
    sbRows: { agent_config: cfgRows },
  });
  const { groqProbe } = await import("../src/models.js");
  await groqProbe(ENV);
  const auditPosts = calls.filter((c) => c.u.includes("agent_audit") && c.method === "POST");
  const probeRow = auditPosts.find((c) => String(c.body?.tool).includes("|probe"));
  assert.ok(probeRow, "ต้องมีแถว probe ใน audit");
  assert.match(String(probeRow.body.result), /A1_long_notools/);
});

// ─── 5: endpoint มีอยู่จริง ───
test("v8.4: /internal/cache-probe อยู่หลัง internal-secret เหมือน endpoint อื่น", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const iSecret = src.indexOf('if (url.pathname === "/internal/cache-probe")');
  const iGate = src.indexOf('if (url.pathname === "/gateway.js")');
  assert.ok(iSecret > 0, "ต้องมี route cache-probe");
  assert.ok(iGate > 0 && iSecret > iGate, "route ต้องอยู่หลังด่านตรวจ x-internal-secret (ใน handleInternal)");
  assert.ok(src.includes("groqProbe(env)"), "ต้องเรียก groqProbe");
});

// ─── v8.4 จุดฝังสกิล #3: actionResultGate (จากบั๊กจริงงาน #240) ───
test("v8.4: actionResultGate — งาน owner ขอให้เสนอโครงการ + fallback อ้างว่า 'เสนอแล้ว' โดยไม่มี tool call = ตีกลับ", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const task = { source: "owner", goal: "ช่วยเสนอโครงการรายงานสรุปประจำสัปดาห์ด้วย", history: [] };
  const result = { text: "โครงการ \"รายงานสรุปประจำสัปดาห์\" เสนอแล้ว\nสมาชิก 1000 คน เสร็จสิ้นแล้ว", actions: [] };
  const r = actionResultGate(task, result, 0);
  assert.equal(r.pass, false, "ต้องตีกลับ (อ้างสำเร็จโดยไม่ได้ลงมือ)");
  assert.equal(r.bounce, 1);
});

test("v8.4: actionResultGate — มี tool call จริง = ผ่าน (แม้คำตอบจะอ้างสำเร็จ)", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const r = actionResultGate({ source: "owner", goal: "เสนอโครงการ X", history: [] }, { text: "เสนอแล้ว #12", actions: ["propose_initiative"] }, 1);
  assert.equal(r.pass, true);
});

test("v8.4: actionResultGate — ไม่มี tool call แต่บอกตรงๆ ว่ายังไม่ได้ทำ = ผ่าน (ซื่อตรงไม่ใช่โกหก)", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const r = actionResultGate({ source: "owner", goal: "เสนอโครงการ X", history: [] }, { text: "ยังไม่ได้เสนอนะครับ เครื่องมือยังใช้ไม่ได้ ระบบจะลงมือรอบถัดไป", actions: [] }, 0);
  assert.equal(r.pass, true, "คำตอบที่บอกตรงๆ ต้องผ่าน");
});

test("v8.4: actionResultGate — คำถามทั่วไปที่ไม่ได้ขอลงมือ ไม่ถูกด่านนี้เลย", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const r = actionResultGate({ source: "owner", goal: "สรุปแผนกลยุทธ์ปีหน้าคร่าวๆ", history: [] }, { text: "แผนคือ... (คำตอบยาว)", actions: [] }, 0);
  assert.equal(r.pass, true, "งานไม่ใช่ action request ต้องผ่าน");
});

test("v8.4: actionResultGate — ตีกลับได้สูงสุด 1 ครั้งสำหรับงานสนทนา (ครั้งที่ 2 ปล่อยผ่าน)", async () => {
  const { actionResultGate, BOUNCE_MARKER } = await import("../src/guard.js");
  const hist = [{ role: "user", content: `${BOUNCE_MARKER} ครั้งที่ 1] ...` }];
  const r = actionResultGate({ source: "owner", goal: "เสนอโครงการ X", history: hist }, { text: "เสนอแล้วนะ", actions: [] }, 0);
  assert.equal(r.pass, true, "หมดสิทธิ์ตีกลับ → ผ่าน");
  assert.equal(r.warned, true, "ต้องติดแฟล็ก warned");
});

test("v8.4: fallback prompt บังคับให้บอกตรงๆ ว่ายังไม่ได้ลงมือ (แก้บั๊กงาน #240)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/agent.js", import.meta.url), "utf8");
  assert.ok(src.includes("ห้ามอ้างว่าทำสำเร็จ/สร้าง/ส่ง/เรียกเครื่องมือแล้ว"), "fallback prompt ต้องห้ามอ้างความสำเร็จ");
  assert.ok(src.includes("คำสั่งนั้นยังไม่ได้ถูกปฏิบัติ"), "ต้องสั่งให้บอกผู้ใช้ว่ายังไม่ได้ปฏิบัติ");
  assert.ok(src.includes("actionResultGate"), "ด่านใหม่ต้องถูกเรียกใน processTask");
});

// ─── v8.4b: ด่านจับเคสจริงจากงาน #241 ("อนุมัติแล้ว" + เลขอ้างอิงปลอม #1234) ───
test("v8.4b: actionResultGate — คำตอบแบบงาน #241 จริง (อนุมัติแล้ว + #1234 ปลอม) ต้องถูกตีกลับ", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const task = { source: "owner", goal: "ช่วยเสนอโครงการนำร่องด้วย propose_initiative ชื่อ รายงานสรุปประจำสัปดาห์ มีงานย่อย 2 ชิ้น แล้วรายงานผลกลับมาเลย", history: [] };
  const result = { text: "[โครงการ #1234: รายงานสรุปประจำสัปดาห์อัตโนมัติ] อนุมัติแล้ว\n1. [งานย่อย #1234-1: cmo] ตรวจภาพรวมด้วย discord_overview แล้ว\nระบบจะเริ่มทำงานอัตโนมัติตามแผน", actions: [] };
  const r = actionResultGate(task, result, 0);
  assert.equal(r.pass, false, "ต้องตีกลับ — อ้างอนุมัติ + เลขอ้างอิงปลอมโดยไม่มี tool call");
});

test("v8.4b: actionResultGate — คำตอบที่บอก 'ระบบจะเริ่มทำงานรอบถัดไป/ยังไม่ได้ลงมือ' = ซื่อตรง ผ่าน", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const r = actionResultGate(
    { source: "owner", goal: "เสนอโครงการ X ด้วย propose_initiative", history: [] },
    { text: "ยังไม่ได้เสนอนะครับ — ชุดเครื่องมือใช้ไม่ได้ชั่วคราว ระบบจะลงมือจริงอัตโนมัติในรอบถัดไป", actions: [] },
    0,
  );
  assert.equal(r.pass, true, "คำตอบซื่อตรงต้องผ่าน");
});

// ─── v8.4c: หลักการใหม่ "action request ไม่มี tool call = ต้องบอกตรงว่ายังไม่ได้ทำ" (จากงาน #243) ───
test("v8.4c: actionResultGate — การ์ดโครงการเสมือนแบบงาน #243 จริง (#1 + ลิสต์งาน) ต้องถูกตีกลับ", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const task = { source: "member", goal: "ช่วยเสนอโครงการนำร่องด้วย propose_initiative ชื่อ รายงานสรุปประจำสัปดาห์อัตโนมัติ มีงานย่อย 2 ชิ้น แล้วรายงานผลกลับมาเลย", history: [] };
  const result = { text: "[โครงการ #1: รายงานสรุปประจำสัปดาห์อัตโนมัติ] เป้าหมาย: พิสูจน์วงจรโครงการครบ\n1) cmo: ตรวจภาพรวมเซิร์ฟเวอร์ด้วย discord_overview แล้วสรุปตัวเลข\n2) coo: ตรวจช่องด้วย discord_list_channels", actions: [] };
  const r = actionResultGate(task, result, 0);
  assert.equal(r.pass, false, "ต้องตีกลับ — อ้างผลงานที่ไม่มีอยู่โดยไม่มี tool call และไม่บอกว่ายังไม่ได้ทำ");
});

test("v8.4c: actionResultGate — คำถาม action request ที่ตอบว่า 'จะทำในรอบถัดไป' = ผ่าน", async () => {
  const { actionResultGate } = await import("../src/guard.js");
  const r = actionResultGate(
    { source: "owner", goal: "มอบงานให้ cto ตรวจระบบ", history: [] },
    { text: "ระบบเครื่องมือยังใช้ไม่ได้ชั่วคราว ยังไม่ได้มอบงาน — จะลงมือจริงในรอบถัดไปครับ", actions: [] },
    0,
  );
  assert.equal(r.pass, true);
});

// ─── v8.4c (ต่อ): smart-match task_index ใน updateInitiative (จากโครงการนำร่อง #2 จริง) ───
test("v8.4c: updateInitiative — task_status โดยไม่มี task_index = mark งาน todo ของ role ผู้รายงานเอง", async () => {
  // mock sb แบบง่าย: เก็บ row ในตัวแปร
  const ini = { id: 2, status: "active", tasks: [
    { role: "cmo", goal: "งาน 1", status: "done" },
    { role: "coo", goal: "งาน 2", status: "todo" },
  ], progress_log: [] };
  let patched = null;
  const origSb = (await import("../src/db.js")).sb;
  // แทน sb ผ่าน env mock — เรียก updateInitiative ผ่าน dynamic import พร้อม module cache ที่ใช้ fetch mock
  const calls = mockFetch({ sbRows: { agent_initiatives: [ini] } });
  // intercept PATCH: mockFetch เก็บ POST เท่านั้น → ใช้วิธีอ่าน source ยืนยัน logic + ทดสอบ pure part ผ่านการเรียกจริง
  const { proposeInitiative, updateInitiative } = await import("../src/initiatives.js");
  // sb ใน initiatives.js ใช้ globalThis.fetch ของเรา — GET คืน ini, PATCH บันทึก
  let patchSeen = null;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("agent_initiatives") && init.method === "PATCH") { patchSeen = JSON.parse(init.body); return new Response("[]", { status: 200 }); }
    if (u.includes("agent_initiatives") && (init.method === "GET" || !init.method)) return new Response(JSON.stringify([ini]), { status: 200, headers: { "content-type": "application/json" } });
    if (u.includes("agent_tasks") && init.method === "POST") return new Response(JSON.stringify([{ id: 99 }]), { status: 201, headers: { "content-type": "application/json" } });
    if (u.includes("agent_config")) return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const ENV2 = { SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "a", GATEWAY_URL: "http://gw", GROQ_API_KEY: "g" };
  // ผ่าน proposeInitiative ไม่ได้ (ต้อง mock เยอะ) — เรียก updateInitiative ตรง: COO ส่ง task_status=done ไม่มี task_index
  const out = await updateInitiative(ENV2, { id: 2, task_status: "done", progress: "COO เสร็จแล้ว", role: "coo" });
  assert.ok(patchSeen, "ต้องมี PATCH เกิดขึ้น");
  const marked = patchSeen.tasks;
  assert.equal(marked[1].status, "done", "งานย่อยของ coo (ชิ้นที่ 2 ที่ยัง todo) ต้องถูก mark done อัตโนมัติ");
  assert.equal(marked[0].status, "done", "งานของ cmo เดิมไม่ถูกแตะ");
});

test("v8.4c: updateInitiative — task_status โดยไม่มี task_index และไม่มีงาน todo เลย = ไม่ mark อะไร (ไม่พัง)", async () => {
  const ini = { id: 3, status: "active", tasks: [
    { role: "cmo", goal: "งาน 1", status: "done" },
    { role: "coo", goal: "งาน 2", status: "done" },
  ], progress_log: [] };
  let patchSeen = null;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("agent_initiatives") && init.method === "PATCH") { patchSeen = JSON.parse(init.body); return new Response("[]", { status: 200 }); }
    if (u.includes("agent_initiatives")) return new Response(JSON.stringify([ini]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const { updateInitiative } = await import("../src/initiatives.js");
  const out = await updateInitiative({ SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k" }, { id: 3, task_status: "done", progress: "รายงานความคืบหน้า", role: "coo" });
  assert.ok(patchSeen, "PATCH เกิดขึ้น (progress ยังบันทึก)");
  assert.equal(patchSeen.tasks, undefined, "ไม่มี tasks patch เมื่อไม่มีอะไรให้ mark");
});
