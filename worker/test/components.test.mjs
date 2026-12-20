import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบระบบหน้าต่างอินเทอร์แอคทีฟ (embed + ปุ่ม + ล็อคหลังกด) — ไม่ต้องต่อ network
const { lockComponents, approvalCard, decidedApprovalCard, workingApprovalCard, meetingCard, button, row, selectMenu } = await import("../src/components.js");

test("lockComponents: ปุ่มทุกปุ่มถูกล็อค (disabled) หลังมีการกด", () => {
  const card = approvalCard({ id: 5, role: "ceo", actionText: "ลบช่อง #abc", reason: "ทดสอบ" });
  const locked = lockComponents(card.components);
  for (const r of locked) {
    for (const b of r.components) assert.equal(b.disabled, true, `ปุ่ม ${b.label} ต้องถูกล็อค`);
  }
  // ปุ่มต้นฉบับไม่ถูกแก้ (immutable) — การ์ดอื่นที่ใช้ components เดิมยังกดได้
  assert.equal(card.components[0].components[0].disabled, false);
});

test("approvalCard: มี embed + ปุ่มอนุมัติเขียว/ยกเลิกแดง ภาษาไทย + custom_id ถูกตำแหน่ง", () => {
  const card = approvalCard({ id: 12, role: "coo", actionText: "ลบช่อง #old", requesterName: "สมาชิก A", createdAt: new Date().toISOString() });
  assert.ok(card.embeds.length >= 1);
  assert.match(card.embeds[0].title, /ขออนุมัติงานเสี่ยงสูง #12/);
  const btns = card.components[0].components;
  assert.equal(btns[0].custom_id, "ap:12");
  assert.equal(btns[0].style, 3); // เขียว
  assert.equal(btns[0].label, "อนุมัติทันที");
  assert.equal(btns[1].custom_id, "vt:12");
  assert.equal(btns[1].style, 4); // แดง
  // ฟิลด์การ์ดเป็นภาษาไทย + แสดงผู้ร้องขอ
  const fields = card.embeds[0].fields.map((f) => f.name).join("|");
  assert.match(fields, /การกระทำที่ขออนุมัติ/);
  assert.match(fields, /ผู้ร้องขอ/);
});

test("workingApprovalCard: ปุ่มล็อคทันทีตอนกดอนุมัติ (กันกดซ้ำระหว่างระบบลงมือ)", () => {
  const card = workingApprovalCard({ id: 3, role: "cto", actionText: "แก้ระบบ" });
  const btns = card.components[0].components;
  assert.ok(btns.every((b) => b.disabled === true), "ทุกปุ่มต้อง disabled");
  assert.match(card.embeds[0].title, /กำลังลงมือ/);
});

test("decidedApprovalCard: อนุมัติ=เขียว ยกเลิก=แดง และปุ่มล็อค", () => {
  const ok = decidedApprovalCard({ id: 1, role: "ceo", actionText: "ลบช่อง #x", decision: "approved", byName: "เจ้าของเซิร์ฟเวอร์", detail: "ลบเรียบร้อย" });
  assert.match(ok.embeds[0].title, /อนุมัติแล้ว/);
  assert.equal(ok.embeds[0].color, 0x57f287);
  assert.ok(ok.components[0].components.every((b) => b.disabled === true));
  const no = decidedApprovalCard({ id: 1, role: "ceo", actionText: "ลบช่อง #x", decision: "vetoed", byName: "เจ้าของเซิร์ฟเวอร์" });
  assert.match(no.embeds[0].title, /ยกเลิกแล้ว/);
  assert.equal(no.embeds[0].color, 0xed4245);
});

test("meetingCard: แสดงความเห็นทุกตำแหน่ง + มติสีตามผล", () => {
  const votes = [
    { role: "ceo", stance: "agree", reason: "คุ้ม" },
    { role: "coo", stance: "disagree", reason: "งานเยอะ" },
    { role: "cto", stance: "agree", reason: "ระบบรองรับได้" },
  ];
  const open = meetingCard({ id: 1, topic: "จัดกิจกรรมปีใหม่", proposal: "สร้างอีเวนต์", proposer: "cmo", votes, createdAt: new Date().toISOString() });
  const body = JSON.stringify(open);
  assert.match(body, /CEO/);
  assert.match(body, /ไม่เห็นด้วย/);
  assert.match(body, /เห็นด้วยแบบมีเงื่อนไข|เห็นด้วย/);
  const pass = meetingCard({ id: 2, topic: "t", proposal: "p", proposer: "ceo", votes, result: "approved", createdAt: new Date().toISOString() });
  assert.match(pass.embeds[0].title, /มีมติผ่าน/);
});

test("button/row/selectMenu: ตรงแบบ Discord API", () => {
  const b = button({ label: "กดฉัน", custom_id: "x:1", style: 3, emoji: "✅" });
  assert.equal(b.type, 2);
  assert.equal(b.emoji.name, "✅");
  const link = button({ label: "อ่านกฎ", url: "https://discord.com" });
  assert.equal(link.style, 5);
  assert.ok(link.url);
  const r = row([b, b, b, b, b, b]);
  assert.equal(r.components.length, 5, "แถวได้สูงสุด 5 ปุ่ม");
  const sel = selectMenu({ custom_id: "sel:1", placeholder: "เลือก", options: [{ label: "ก", value: "a" }, { label: "ข", value: "b" }] });
  assert.equal(sel.components[0].type, 3);
  assert.equal(sel.components[0].options.length, 2);
});
