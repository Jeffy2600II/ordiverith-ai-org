import test from "node:test";
import assert from "node:assert/strict";
import { guardOut, describeAction } from "../src/outguard.js";

test("describeAction: แปลงเครื่องมือเสี่ยงสูงเป็นภาษาคน (แก้ปัญหา JSON ดิบที่ owner เจอ)", () => {
  const t = describeAction("discord_delete_channel", { channel: "referral-challenge", reason: "สมาชิกขอให้ลบ" });
  assert.ok(t.includes("ลบช่อง"), "ควรมีคำว่า ลบช่อง");
  assert.ok(t.includes("ช่อง: referral-challenge"));
  assert.ok(t.includes("เหตุผล: สมาชิกขอให้ลบ"));
  assert.ok(!t.includes("{"), "ห้ามมี JSON ดิบ");
  assert.ok(!t.includes("discord_delete_channel"), "ห้ามโชว์ชื่อเครื่องมือภาษาอังกฤษเมื่อมีคำแปล");
});

test("describeAction: เครื่องมือไม่รู้จัก → ใช้ชื่อเดิม", () => {
  const t = describeAction("some_future_tool", { x: "1" });
  assert.ok(t.includes("some_future_tool"));
  assert.ok(t.includes("x: 1"));
});

test("guardOut: แกะ {\"final\":\"...\"} ที่โมเดลห่อค้าง", () => {
  const r = guardOut('{"final":"สวัสดีครับ วันนี้อากาศดี\\nมีอะไรให้ช่วยไหม"}');
  assert.equal(r.text, "สวัสดีครับ วันนี้อากาศดี\nมีอะไรให้ช่วยไหม");
  assert.ok(r.changed);
  assert.ok(r.notes.includes("unwrap-final"));
});

test("guardOut: JSON blob ฝังในข้อความ → แปลงเป็น key: value (เคสจริงที่ owner เจอ)", () => {
  const r = guardOut("CTO ขอทำ discord_delete_channel {\"channel\":\"🏂│referral-challenge\",\"reason\":\"สมาชิกขอ\"} ใน 20 นาที");
  assert.ok(!/\{\"channel\"/.test(r.text), "JSON ต้องถูกแปลง");
  assert.ok(r.text.includes("ช่อง: 🏂│referral-challenge"));
  assert.ok(r.text.includes("เหตุผล: สมาชิกขอ"));
  assert.ok(r.notes.includes("json-readable"));
});

test("guardOut: ตาราง markdown → bullet (Discord แสดงตารางไม่ได้)", () => {
  const r = guardOut("สรุป:\n| ช่อง | สมาชิก |\n|---|---|\n| general | 120 |\n| staff | 5 |");
  assert.ok(!/\|---\|/.test(r.text), "ต้องไม่มีแถวคั่นตาราง");
  assert.ok(r.text.includes("• ช่อง — สมาชิก"));
  assert.ok(r.text.includes("• general — 120"));
});

test("guardOut: เซ็นเซอร์ token/secret ทุกชนิด", () => {
  const token = "MTE5NzI2ODkxNTg0NzIzNjQ4Nw.GxYzAb." + "a".repeat(40);
  const r = guardOut(`เอา token ไปใช้เลย ${token} นะ`);
  assert.ok(!r.text.includes(token), "token ต้องถูกเซ็นเซอร์");
  assert.ok(r.text.includes("[ถูกซ่อน]"));
  assert.ok(r.notes.includes("secret-masked"));

  const r2 = guardOut("คีย์คือ sk-abcdefghijklmnopqrstuvwx และ gsk_abcdefghijklmnopqrstuvwxyz");
  assert.ok(!r2.text.includes("sk-abcdefghijklmnopqrstuvwx"));
  assert.ok(r2.text.includes("[ถูกซ่อน]"));
});

test("guardOut: ตัด @everyone/@here", () => {
  const r = guardOut("ประกาศ @everyone ทุกคนเข้าประชุม @here");
  assert.ok(!/@everyone|@here/.test(r.text), "ห้ามมี @everyone/@here ที่พิงได้");
});

test("guardOut: code fence json ค้าง → เอาเนื้อ", () => {
  const r = guardOut("```json\n{\"a\":\"1\"}\n```");
  assert.ok(!r.text.includes("```"));
});

test("guardOut: ข้อความปกติไม่ถูกแก้", () => {
  const ok = "สวัสดีครับ วันนี้ CEO มีแผนจัดกิจกรรม Referral Challenge สัปดาห์หน้า";
  const r = guardOut(ok);
  assert.equal(r.text, ok);
  assert.equal(r.changed, false);
  assert.deepEqual(r.notes, []);
});

test("guardOut: ความยาวเกิน → ตัด", () => {
  const r = guardOut("x".repeat(3000), { maxLen: 100 });
  assert.ok(r.text.length <= 100);
  assert.ok(r.text.endsWith("…"));
});

test("guardOut: ตัวเลข id ปกติ (17-20 หลัก) ไม่โดนเซ็นเซอร์", () => {
  const id = "1164948652469538907";
  const r = guardOut(`ช่อง id ${id} ถูกสร้างแล้ว`);
  assert.ok(r.text.includes(id), "Discord snowflake id ต้องอยู่ครบ");
  assert.equal(r.changed, false);
});
