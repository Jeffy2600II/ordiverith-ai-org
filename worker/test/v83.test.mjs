import test from "node:test";
import assert from "node:assert/strict";

// ═══ ชุดทดสอบ v8.3 (24 ธ.ค. 2026 ค่ำ) — "Token Diet ขั้น 2 + ด่านคุณภาพผลงาน" ═══
// ครอบคลุมของใหม่ทั้งหมดของ v8.3:
//   1. schemaToolsFor — ส่งเฉพาะ tool schema ชั้น core (เครื่องมือ extended ยังรันได้)
//   2. delegateResultGate — ด่านตรวจผลงานมอบแบบ deterministic (จุดฝังสกิล #2)
//   3. BOUNCE_MARKER — นับการตีกลับจาก history (ไม่มีคอลัมน์ bounce ใน DB)
//   4. กติกา 3 ส่วนของงานมอบ (จุดฝังสกิล #1) — อยู่ใน CHAT_RULES
//   5. ลำดับคิวใหม่: ดึงรายกลุ่ม owner/member ก่อน แล้ว delegate/ack
//   6. delegate reply แจ้งกรอบเวลารอผล

// ─── 1. schemaToolsFor: core/extended ───
test("v8.3: schemaToolsFor ส่งเฉพาะเครื่องมือ core — ตัด extended ออกจาก schema ทุกตำแหน่ง", async () => {
  const { toolsFor, schemaToolsFor } = await import("../src/tools.js");
  for (const role of ["ceo", "coo", "cto", "cmo", "chro"]) {
    const full = toolsFor(role, { trusted: true }).map(([n]) => n);
    const core = schemaToolsFor(role, { trusted: true }).map(([n]) => n);
    // core ต้องเป็น subset ของ full เสมอ
    for (const n of core) assert.ok(full.includes(n), `${n} ต้องอยู่ใน full ของ ${role} ด้วย`);
    // ตัดลงจริง (อย่างน้อยครึ่งหนึ่งของ extended หายไปจาก schema)
    assert.ok(core.length < full.length, `${role}: core(${core.length}) ต้องน้อยกว่า full(${full.length})`);
    // เครื่องมือสื่อสารหลักต้องอยู่ใน core ทุกตำแหน่ง
    for (const must of ["discord_api", "delegate", "note_write", "initiative_list"]) {
      if (full.includes(must)) assert.ok(core.includes(must), `${role}: ${must} ต้องอยู่ใน core`);
    }
    // เครื่องมือที่ซ่อนไปต้องเป็นพวกที่ discord_api ทำแทนได้จริง (สร้าง/แก้ role, event, invite, timeout, broadcast ฯลฯ)
    for (const hidden of ["discord_create_role", "discord_create_event", "discord_create_invite", "broadcast_team", "memory_invalidate"]) {
      if (full.includes(hidden)) assert.ok(!core.includes(hidden), `${role}: ${hidden} ต้องถูกซ่อน (discord_api/เครื่องมืออื่นครอแทน)`);
    }
  }
});

test("v8.3: เครื่องมือ extended ยังรันได้เต็มสิทธิ์ผ่าน execTool (ไม่ได้ถูกลบออกจากระบบ)", async () => {
  const { TOOLS, schemaToolsFor } = await import("../src/tools.js");
  const core = new Set(schemaToolsFor("chro", { trusted: true }).map(([n]) => n));
  // มีอยู่จริงใน TOOLS (ยังรันผ่าน execTool/discord_api ได้) แค่ไม่โชว์ใน schema
  for (const t of ["discord_create_role", "discord_assign_role", "discord_timeout_member", "broadcast_team"]) {
    assert.ok(TOOLS[t], `${t} ยังต้องมีใน TOOLS`);
    assert.ok(!core.has(t), `${t} ไม่ควรอยู่ใน schema core`);
  }
});

test("v8.3: cto ยังเห็น cf_get/db_select/propose_improvement ใน core (เครื่องมือเฉพาะที่ไม่มีตัวแทน)", async () => {
  const { schemaToolsFor } = await import("../src/tools.js");
  const core = schemaToolsFor("cto", { trusted: true }).map(([n]) => n);
  for (const must of ["cf_get", "db_select"]) assert.ok(core.includes(must), `cto ต้องเห็น ${must}`);
  // v9: propose_improvement ออกจาก core (usage ต่ำ — ยังรันผ่าน execTool ได้; แจ้งปัญหาระบบ = note_write/contact_owner)
  // แต่ cf_write (เสี่ยงสูง แทบไม่ใช้) ถูกซ่อน
  assert.ok(!core.includes("cf_write"), "cf_write ต้องถูกซ่อนจาก schema (ยังรันได้ผ่าน execTool)");
});

// ─── 2. delegateResultGate ───
test("v8.3: delegateResultGate — งาน delegate ที่ไม่เรียกเครื่องมือเลยและตอบหลอก = ตีกลับ", async () => {
  const { delegateResultGate } = await import("../src/guard.js");
  const task = { source: "delegate", history: [] };
  // ตอบสั้นๆ ไม่มีหลักฐาน ไม่มี tool call
  const r = delegateResultGate(task, { text: "รับทราบครับ เดี๋ยวทำครับ", actions: [] }, 0);
  assert.equal(r.pass, false, "ต้องตีกลับ");
  assert.equal(r.bounce, 1);
});

test("v8.3: delegateResultGate — มี tool call = ผ่าน (ลงมือจริงแล้ว)", async () => {
  const { delegateResultGate } = await import("../src/guard.js");
  const r = delegateResultGate({ source: "delegate", history: [] }, { text: "ทำแล้ว", actions: ["x: 1"] }, 1);
  assert.equal(r.pass, true);
});

test("v8.3: delegateResultGate — ไม่มี tool call แต่คำตอบมีหลักฐานจับต้องได้ = ผ่าน", async () => {
  const { delegateResultGate } = await import("../src/guard.js");
  const r = delegateResultGate({ source: "delegate", history: [] }, { text: "ตรวจพบช่อง #general ยังอยู่ id=123", actions: [] }, 0);
  assert.equal(r.pass, true);
});

test("v8.3: delegateResultGate — รายงานว่าทำไม่ได้พร้อมเหตุผล = ผ่าน (ซื่อตรงดีกว่าแกล้งทำ)", async () => {
  const { delegateResultGate } = await import("../src/guard.js");
  const r = delegateResultGate({ source: "delegate", history: [] }, { text: "ทำไม่ได้เพราะไม่มีสิทธิ์แก้ช่องนั้น", actions: [] }, 0);
  assert.equal(r.pass, true);
});

test("v8.3: delegateResultGate — ตีกลับได้สูงสุด 2 ครั้ง ครั้งที่ 3 ปล่อยผ่านพร้อมโฟล็อก (กันวนลูป)", async () => {
  const { delegateResultGate, BOUNCE_MARKER } = await import("../src/guard.js");
  // history มี marker 2 อัน = เคยตีกลับมาแล้ว 2 ครั้ง
  const hist = [
    { role: "user", content: `${BOUNCE_MARKER} ครั้งที่ 1] ...` },
    { role: "user", content: `${BOUNCE_MARKER} ครั้งที่ 2] ...` },
  ];
  const r = delegateResultGate({ source: "delegate", history: hist }, { text: "เดี๋ยวครับ", actions: [] }, 0);
  assert.equal(r.pass, true);
  assert.equal(r.warned, true, "ครั้งที่ 3 ต้องปล่อยผ่าน + ติดแฟล็ก");
});

test("v8.3: delegateResultGate — งานที่ไม่ใช่ delegate ไม่ถูกด่านนี้ (ไม่กระทบงานสนทนา/รอบตรวจ)", async () => {
  const { delegateResultGate } = await import("../src/guard.js");
  for (const source of ["owner", "member", "hb", "initiative", "ack", "colleague"]) {
    const r = delegateResultGate({ source, history: [] }, { text: "อะไรก็ได้", actions: [] }, 0);
    assert.equal(r.pass, true, `${source} ต้องผ่านเสมอ`);
  }
});

// ─── 3. กติกา 3 ส่วน (จุดฝังสกิล #1) อยู่ใน CHAT_RULES ───
test("v8.3: CHAT_RULES มีกติกาผลงานมอบ 3 ส่วน (ลงมือ/หลักฐาน/สันนิษฐาน) — จุดฝังสกิล #1", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/agent.js", import.meta.url), "utf8");
  const m = src.match(/const CHAT_RULES = `([\s\S]*?)`;/);
  assert.ok(m, "ต้องมี CHAT_RULES");
  const rules = m[1];
  assert.ok(rules.includes("ลงมืออะไรแล้ว"), "CHAT_RULES ต้องมี 'ลงมืออะไรแล้ว'");
  assert.ok(/หลักฐาน(ที่เห็น)?จากผลเครื่องมือ/.test(rules), "CHAT_RULES ต้องมีกติกาหลักฐานจากเครื่องมือ");
  assert.ok(rules.includes("ข้อสันนิษฐาน"), "CHAT_RULES ต้องมี 'ข้อสันนิษฐาน'");
  // กติกาซ้ำถูกย่อแล้ว (P0-3): ไม่เหลือข้อยาวเดิม
  assert.ok(!rules.includes("ทั้ง 5 ตำแหน่งจะแสดงความเห็นและลงมติเสียงข้างมาก ไม่ใช่ CEO ตัดสินคนเดียว"), "บรรทัดซ้ำกับ COMMON ต้องถูกย่อ");
});

// ─── 4. ลำดับคิวใหม่ (ดึงรายกลุ่ม) ───
test("v8.3: autonomy.js ดึงคิวแบบกลุ่ม owner/member ก่อน แล้ว delegate/ack — limit 6", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/autonomy.js", import.meta.url), "utf8");
  assert.ok(src.includes('["owner", "member"]'), "กลุ่มแรกต้องเป็น owner/member");
  assert.ok(src.includes('["delegate", "ack"]'), "กลุ่มสองต้องเป็น delegate/ack (ack ไม่ตกท้ายคิวอีก)");
  assert.ok(/limit=\$\{6 - open\.length\}/.test(src), "limit ต้องเป็น 6 แบบ dynamic");
  // ไม่มี query จริงที่ใช้ order=source.desc อีก (เหลือแค่ใน comment อธิบาย)
  const queries = src.split("\n").filter((l) => l.includes("order=") && !l.trim().startsWith("//"));
  for (const q of queries) assert.ok(!q.includes("source.desc"), `query จริงห้ามใช้ source.desc: ${q.trim().slice(0, 80)}`);
});

// ─── 5. delegate reply แจ้งกรอบเวลา ───
test("v8.3: delegate tool แจ้งกรอบเวลารอผล (~5 นาที) เมื่องานลูกยังไม่จบในรอบเดียว", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/tools.js", import.meta.url), "utf8");
  // หาบรรทัด return ที่แจ้ง "กำลังลงมือ" (ไม่ใช่ return ตัวจบในรอบเดียว)
  const line = src.split("\n").find((l) => l.includes("return `มอบงานให้") && l.includes("กำลังลงมือ"));
  assert.ok(line, "ต้องมี return แบบยังไม่เสร็จ (กำลังลงมือ)");
  assert.ok(line.includes("~5 นาที"), "ต้องแจ้งกรอบเวลา ~5 นาที");
  assert.ok(line.includes("15 นาที"), "ต้องแจ้งเพดานสูงสุด ~15 นาทีกรณีโควตาติดขัด");
});

// ─── 6. งานสนทนายังเก็บสรุปลง result (ไม่ถูกด่านใหม่ทำพัง) ───
test("v8.3: งาน owner/member ไม่ผ่านด่าน delegate gate — result สรุปยังทำงานเหมือน v8.2", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/agent.js", import.meta.url), "utf8");
  assert.ok(src.includes("[ตอบผู้ใช้แล้ว]"), "สรุปงานสนทนาต้องยังอยู่");
  assert.ok(src.includes("delegateResultGate"), "ด่านตรวจต้องถูกเรียกใน processTask");
});
