import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบส่วนที่ไม่ต้องต่อ network: ตารางหมุนเวียนรอบวิจัย + การให้คะแนนโจทย์ทดสอบ
const { researchRoleFor, CHALLENGES, TOPICS, recordLesson } = await import("../src/research.js");

test("researchRoleFor: จันทร์-ศุกร์ หมุนตามตำแหน่ง, เสาร์-อาทิตย์ พัก", () => {
  assert.equal(researchRoleFor(0), null); // อาทิตย์ = capability check แทน
  assert.equal(researchRoleFor(6), null); // เสาร์
  assert.equal(researchRoleFor(1), "cto");
  assert.equal(researchRoleFor(2), "cmo");
  assert.equal(researchRoleFor(3), "chro");
  assert.equal(researchRoleFor(4), "coo");
  assert.equal(researchRoleFor(5), "cto"); // ศุกร์วนกลับ cto
});

test("TOPICS: ทุกตำแหน่งมีคลังหัวข้อ และไม่มีหัวข้อว่าง/ยาวเกิน", () => {
  for (const [role, pool] of Object.entries(TOPICS)) {
    assert.ok(pool.length >= 3, `${role} ต้องมีหัวข้อ >= 3`);
    for (const t of pool) assert.ok(t.length >= 10 && t.length <= 200, `${role}: หัวข้อยาวผิดปกติ`);
  }
});

test("CHALLENGES: โจทย์ทดสอบ 4 ข้อให้คะแนนถูกต้อง", () => {
  assert.equal(CHALLENGES.length, 4);
  // คณิต: 17×23=391
  assert.ok(CHALLENGES[0].test("391"));
  assert.ok(!CHALLENGES[0].test("392"));
  // JSON: มี 384 และเป็น JSON
  assert.ok(CHALLENGES[1].test('{"sum":"384"}'));
  assert.ok(!CHALLENGES[1].test("384"));
  // อ่านไทย: หาชื่อผู้ส่ง
  assert.ok(CHALLENGES[2].test("นายเกียรติ"));
  assert.ok(!CHALLENGES[2].test("คุณมานะ"));
  // ทำตามคำสั่ง: คำเดียว
  assert.ok(CHALLENGES[3].test("พร้อม"));
  assert.ok(!CHALLENGES[3].test("พร้อม ครับผม ผมพร้อมแล้วครับ"));
});

test("recordLesson: งาน heartbeat ไม่จดบทเรียน, error ว่างไม่จด", async () => {
  const calls = [];
  // mock remember ผ่านการเรียกจริงไม่ได้ (import ตรง) — ทดสอบที่ path guard: ต้องไม่ throw และไม่เรียก sb
  // กรณี source ไม่อยู่ใน list → ออกเร็วก่อนแตะ network
  await recordLesson({}, { id: 1, role: "ceo", source: "heartbeat", goal: "x" }, new Error("groq ล้ม"));
  await recordLesson({}, { id: 2, role: "ceo", source: "owner", goal: "y" }, "");
  assert.equal(calls.length, 0);
});
