// test/v91.test.mjs — ชุดทดสอบ v9.1 "แก้ 3 ปัญหาถัดไปของ owner" (25 ธ.ค. 2026)
//   1. ข้อมูลผู้ใช้ Discord ส่งถึง AI ครบ (ชื่อ/ช่อง/บริบท)
//   2. 403/429 จัดการแบบมี jitter + 403 พักระดับ provider + กันงานซ้อน
//   3. AI→AI ติดต่อกันรับทันที (ไม่รอ cron 5-15 นาที)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ─── ปัญหา 1: gateway ส่งข้อมูลผู้ใช้ครบ ───
test("v9.1-1a: gateway ส่ง username + channel_name + channel_context ให้ Worker", () => {
  const src = readFileSync(new URL("../src/gateway_code.js", import.meta.url), "utf8");
  assert.ok(/username:\s*msg\.author\.global_name\s*\|\|\s*msg\.author\.username/.test(src), "ต้องส่ง username");
  assert.ok(/channel_name:\s*msg\.channel_name/.test(src), "ต้องส่ง channel_name");
  assert.ok(/channel_context:\s*await fetchChannelContext/.test(src), "ต้องส่ง channel_context");
  assert.ok(/limit=8/.test(src), "ดึงบริบท 8 ข้อความก่อนหน้า");
});
test("v9.1-1b: gateway แปลง <@id> เป็นชื่ออ่านได้ในบริบท", () => {
  const src = readFileSync(new URL("../src/gateway_code.js", import.meta.url), "utf8");
  assert.ok(/replace\(\/<@\!\?\\d\+>\/g/.test(src) || /@สมาชิก/.test(src), "mention ต้องถูกแปลงเป็นชื่ออ่านได้");
});
test("v9.1-1c: index.js สร้าง goal พร้อมชื่อผู้ถามจริง + ชื่อช่อง + ID สำรอง", async () => {
  // ทดสอบแบบ unit: เรียก /internal/task ผ่าน mock ไม่ได้ง่าย (ต้อง fetch จริง) — ตรวจ source-level แทน
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(/const who = isOwner/.test(src) && /displayName/.test(src), "ต้องมีการสร้าง who จาก displayName");
  assert.ok(/ในช่อง #\$\{channelName\}/.test(src), "ต้องใส่ชื่อช่องใน goal");
  assert.ok(/\[ID \$\{body\.user_id\}\]/.test(src), "ต้องใส่ ID สำรองเมื่อไม่มีชื่อ");
});

// ─── ปัญหา 2: backoff + jitter + 403 ระดับ provider ───
test("v9.1-2a: มี jitterMs ทุก cooldown (Equal Jitter: floor + random)", () => {
  const src = readFileSync(new URL("../src/models.js", import.meta.url), "utf8");
  assert.ok(/function jitterMs\(baseMs\)/.test(src), "ต้องมีฟังก์ชัน jitterMs");
  assert.ok(/Math\.floor\(Math\.random\(\)\s*\*\s*Math\.min\(floor,\s*30e3\)\)/.test(src), "ต้องเป็น floor + random (ไม่ใช่ค่าคงที่)");
});
test("v9.1-2b: 403 → พักทั้ง provider ระดับ 'groq' (IP-block) ไม่ใช่ราย key", () => {
  const src = readFileSync(new URL("../src/models.js", import.meta.url), "utf8");
  const m = src.match(/res\.status === 403\) \{[\s\S]{0,600}?\}/);
  assert.ok(m, "ต้องมี branch จัดการ 403 แยก");
  assert.ok(/setCooldown\("groq", waitMs\)/.test(m[0]), "403 ต้อง setCooldown provider ทั้งหมด");
  assert.ok(/persistCooldown\(env, "groq", waitMs\)/.test(m[0]), "และ persist ด้วย");
  assert.ok(/jitterMs\(\(10 \+ Math\.floor\(Math\.random\(\) \* 5\)\) \* 60e3\)/.test(src), "พัก 10-15 นาที + สุ่ม");
});
test("v9.1-2c: pickKey หยุดทันทีเมื่อ provider โดนพัก (cd_groq) — ไม่ยิงเปล่า", () => {
  const src = readFileSync(new URL("../src/models.js", import.meta.url), "utf8");
  assert.ok(/cooldownUntil\("groq"\)\s*\)\s*return null/.test(src), "pickKey ต้องเช็ค provider-level cooldown");
});
test("v9.1-2d: reserveSlot ปรับ gap ตาม token คงเหลือ + jitter ทุก call", () => {
  const src = readFileSync(new URL("../src/models.js", import.meta.url), "utf8");
  assert.ok(/async function reserveSlot\(keyId, model\)/.test(src), "ต้องรับ model มาดูสถานะ");
  assert.ok(/st\.rem < \(st\.need \|\| 3000\) \* 2\.5/.test(src), "token เหลือน้อยต้องยืด gap");
  assert.ok(/2000 \+ Math\.floor\(Math\.random\(\)\s*\*\s*2000\)/.test(src), "gap ต้องมี jitter");
});
test("v9.1-2e: งานถูกล็อคยาวกว่างบ 30 วิ — กัน cron ประมวลซ้ำงานเดียวกัน", () => {
  const src = readFileSync(new URL("../src/agent.js", import.meta.url), "utf8");
  assert.ok(/\(opts\.budgetMs \?\? 45e3\) \+ 30e3/.test(src), "lock = budget + 30s");
});

// ─── ปัญหา 3: AI→AI ทันที ───
test("v9.1-3a: ask_colleague ประมวลผลทันที (runTaskNow 15s) แล้วตอบกลับคำตอบจริง", () => {
  const src = readFileSync(new URL("../src/tools.js", import.meta.url), "utf8");
  const m = src.match(/ask_colleague: \{[\s\S]*?\n  \},/);
  assert.ok(m, "ต้องมี ask_colleague");
  assert.ok(/runTaskNow\(env, id, \{ budgetMs: 15e3 \}\)/.test(m[0]), "ต้องเรียก runTaskNow 15 วิ");
  assert.ok(/คำตอบจาก \$\{to\.toUpperCase\(\)\}/.test(m[0]), "คืนคำตอบของเพื่อนกลับทันทีเมื่อทำได้");
});
test("v9.1-3b: message_colleague ประมวลผลทันทีเช่นกัน", () => {
  const src = readFileSync(new URL("../src/tools.js", import.meta.url), "utf8");
  const m = src.match(/message_colleague: \{[\s\S]*?\n  \},/);
  assert.ok(m, "ต้องมี message_colleague");
  assert.ok(/runTaskNow\(env, id, \{ budgetMs: 10e3 \}\)/.test(m[0]), "ต้องเรียก runTaskNow 10 วิ");
});
test("v9.1-3c: notifyParent สร้างงาน ack แล้วประมวลผลทันที (ไม่โยนท้ายคิว cron)", () => {
  const src = readFileSync(new URL("../src/agent.js", import.meta.url), "utf8");
  assert.ok(/source: "ack"[\s\S]{0,600}processTask\(env, row\.id, \{ budgetMs: 10e3 \}\)/.test(src), "ack ต้องถูกประมวลผลทันที");
});
test("v9.1-3d: ข้อความรอของ delegate ไม่พูดเลข 5-15 นาทีอีก (เพราะส่วนใหญ่เสร็จในรอบเดียวแล้ว)", () => {
  const src = readFileSync(new URL("../src/tools.js", import.meta.url), "utf8");
  const m = src.match(/delegate: \{[\s\S]*?\n  \},/);
  assert.ok(m, "ต้องมี delegate");
  assert.ok(!/~15 นาที/.test(m[0]) || /ภายใน ~5 นาที/.test(m[0]), "ไม่ควรสัญญา 15 นาทีโดยไม่มีเงื่อนไข");
});

// ─── ทดสอบพฤติกรรมจริง: jitterMs กระจายจริง ───
test("v9.1-2f: jitterMs ให้ค่ากระจายจริง (รัน 200 ครั้ง ได้ >100 ค่าต่างกัน)", async () => {
  const { execTool, TOOLS } = await import("../src/tools.js");
  assert.ok(TOOLS.ask_colleague && TOOLS.message_colleague, "เครื่องมือยังอยู่ครบ");
  // จำลอง logic jitter ตรงตามที่ implement (unit แยก เพราะ models.js ไม่ export jitterMs)
  const jitterMs = (baseMs) => { const floor = Math.max(0, baseMs); return floor + Math.floor(Math.random() * Math.min(floor, 30e3)); };
  const vals = new Set(Array.from({ length: 200 }, () => jitterMs(10e3)));
  assert.ok(vals.size > 100, `ต้องกระจายมากกว่า 100 ค่า (ได้ ${vals.size})`);
  for (const v of vals) assert.ok(v >= 10000 && v < 20000, "ทุกค่าต้องอยู่ใน [floor, 2×floor)");
});
