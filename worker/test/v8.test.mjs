// worker/test/v8.test.mjs — ชุดทดสอบ v8 "Direct Control" (AI = the Bot)
// ทดสอบส่วนที่เป็น pure logic ได้ offline: self-protection path parser, tool schema,
// และ goal template ของการส่งต่อเพื่อนร่วมทีม (ต้องสอนให้ "ลงมือ" ไม่ใช่ "ตอบรับ/NOOP")
import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, describeTools, toolsFor, normalizeRole, protectedTargetFromPath } from "../src/tools.js";

test("v8: มีเครื่องมือ discord_api สากล (มือของบอท)", () => {
  const t = TOOLS.discord_api;
  assert.ok(t, "ต้องมี discord_api");
  assert.equal(t.risk, "high");
  assert.ok(t.roles.length === 5, "ทุกตำแหน่งใช้ได้");
  assert.ok(t.desc.includes("บอททำอะไรได้ คุณทำได้ทั้งหมด"), "desc ต้องบอกว่าบอททำอะไรได้ AI ทำได้ทั้งหมด");
  assert.ok(t.args.method && t.args.path && t.args.body, "ต้องมี args method/path/body");
});

test("v8: protectedTargetFromPath จับเป้าหมายที่ห้ามแตะ (3 ข้อ self-protection)", () => {
  // แบน owner/bot = PUT /guilds/:id/bans/:uid
  assert.equal(protectedTargetFromPath("PUT", "/guilds/123/bans/456"), "456");
  assert.equal(protectedTargetFromPath("PUT", "/guilds/123/bans/456?delete_message_days=7"), "456");
  // เตะ = DELETE /guilds/:id/members/:uid
  assert.equal(protectedTargetFromPath("DELETE", "/guilds/123/members/456"), "456");
  // ลบ guild ทั้งอัน
  assert.equal(protectedTargetFromPath("DELETE", "/guilds/123"), "GUILD");
  // สิ่งที่ต้องปล่อยผ่าน (ไม่บล็อก): แก้ช่อง ลบช่อง ลบข้อความ แก้สิทธิ์ ปกติทั้งหมด
  assert.equal(protectedTargetFromPath("PATCH", "/channels/123"), null);
  assert.equal(protectedTargetFromPath("DELETE", "/channels/123"), null);
  assert.equal(protectedTargetFromPath("PUT", "/channels/123/permissions/456"), null);
  assert.equal(protectedTargetFromPath("DELETE", "/channels/123/messages/789"), null);
  assert.equal(protectedTargetFromPath("PATCH", "/guilds/123/members/456"), null); // แก้ nickname/timeout ไม่ใช่เตะ
  assert.equal(protectedTargetFromPath("GET", "/guilds/123/members/456"), null);
  assert.equal(protectedTargetFromPath("PUT", "/guilds/123/bans"), null); // รูปแบบผิด (ไม่มี uid) ไม่ใช่ self-protection — Discord จะตอบ 4xx เอง
});

test("v8: discord_api ปฏิเสธ input ที่ผิดรูป (method/path)", async () => {
  const t = TOOLS.discord_api;
  await assert.rejects(() => t.run({ DISCORD_BOT_TOKEN: "x" }, { method: "HACK", path: "/x" }, { role: "cto" }), /method ไม่รองรับ/);
  await assert.rejects(() => t.run({ DISCORD_BOT_TOKEN: "x" }, { method: "GET", path: "guilds/x" }, { role: "cto" }), /path ต้องขึ้นต้นด้วย/);
});

test("v8: goal ของการส่งต่อเพื่อนร่วมทีมต้องสอนให้ 'ลงมือทันที' ไม่ใช่ 'ตอบรับ/NOOP'", () => {
  // เคสจริง 21 ธ.ค.: CEO บอก CTO ให้ DM สมาชิก — CTO ตอบ "รับทราบ จะส่งคำขอให้ Owner" แล้ว mark done โดยไม่ลงมือ
  // v8: goal ที่ระบบเขียนให้ผู้รับต้องบังคับให้ใช้เครื่องมือจริง
  const reg = /ลงมือ(ทำจริง)?ทันที|ลงมือทันที/;
  const goalTexts = [
    TOOLS.message_colleague.desc,
  ];
  // ตรวจว่าไม่มี goal template ที่สอนให้ NOOP แบบเดิมอีก
  for (const name of ["message_colleague", "ask_colleague", "delegate", "report_to_ceo", "broadcast_team"]) {
    const d = TOOLS[name].desc;
    assert.ok(!/NOOP/.test(d), `${name} desc ต้องไม่มีคำว่า NOOP`);
  }
  assert.ok(reg.test(goalTexts[0]) || /ทันที/.test(goalTexts[0]), "message_colleague ต้องบอกว่าลงมือทันที");
});

test("v8: เครื่องมือส่งต่อทุกตัวเป็น risk ต่ำ (inline ทันที ไม่ต้องรออนุมัติ)", () => {
  for (const name of ["message_colleague", "ask_colleague", "delegate", "report_to_ceo", "broadcast_team"]) {
    assert.equal(TOOLS[name].risk, "low", `${name} ต้องเป็น risk low`);
  }
});

test("v8: describeTools ไม่พูดว่า 'รอเท่านั้น/ไม่มีการทำอัตโนมัติ' กับเครื่องมือเสี่ยงสูงอีก", () => {
  const s = describeTools(toolsFor("cto", { trusted: true }));
  assert.ok(s.includes("discord_api"));
  assert.ok(!s.includes("ไม่มีการทำอัตโนมัติ"), "เลิกภาษา 'รอ owner เท่านั้น' — AI ริเริ่มเองลงมือได้");
  assert.ok(s.includes("ลงมือทันที"));
});

test("v8: normalizeRole ยังรองรับชื่อไทย/พิมพ์เล่น", () => {
  assert.equal(normalizeRole("ซีอีโอ"), "ceo");
  assert.equal(normalizeRole("CTO"), "cto");
  assert.equal(normalizeRole("ให้ cto ช่วย"), "cto");
  assert.equal(normalizeRole("hr"), "chro");
});
