import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบการให้คะแนนความเกี่ยวข้องแบบภาษาไทย (ไม่ต้องต่อ network)
// ดึงฟังก์ชันจาก memory.js (import ไม่มี side effect เรื่อง network)
const { scoreMemory } = await import("../src/memory.js");

const MEM = (mtext, kind = "fact", importance = 3, ageDays = 0) => ({
  id: 1, scope: "team", kind, importance, mtext,
  created_at: new Date(Date.now() - ageDays * 864e5).toISOString(),
});

test("scoreMemory: คำไทยตรงกันได้คะแนนสูงกว่าไม่เกี่ยว", () => {
  const q = "แผนพัฒนาเซิร์ฟเวอร์";
  const hit = MEM("แผนพัฒนาเซิร์ฟเวอร์ Rowings Universe ระยะสั้น");
  const miss = MEM("กติกาการให้ยศสมาชิกใหม่");
  assert.ok(scoreMemory(hit, q) > scoreMemory(miss, q), `hit=${scoreMemory(hit, q)} miss=${scoreMemory(miss, q)}`);
});

test("scoreMemory: คำอังกฤษ/ตัวเลข match", () => {
  const q = "Referral Challenge อยู่ช่องไหน";
  const hit = MEM("สร้างช่อง referral challenge ไว้ใน MAIN CHAT");
  const miss = MEM("สรุปประชุมทีมเมื่อวานเรื่องงบประมาณ");
  assert.ok(scoreMemory(hit, q) > scoreMemory(miss, q));
});

test("scoreMemory: importance และความสดใหม่ช่วยจัดอันดับ", () => {
  const q = "กติกา";
  const important = MEM("กติกาการโพสต์", "decision", 5, 1);
  const trivial = MEM("กติกาการโพสต์", "note", 1, 30);
  assert.ok(scoreMemory(important, q) > scoreMemory(trivial, q));
});

test("scoreMemory: คำถามที่ไม่เกี่ยวเลยยังได้คะแนนฐาน (ไม่ NaN)", () => {
  const s = scoreMemory(MEM("อะไรก็ได้"), "xyz abc");
  assert.ok(Number.isFinite(s));
});
