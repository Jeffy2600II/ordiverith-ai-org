// worker/test/resolver.test.mjs — ทดสอบความปลอดภัยของการค้นหาช่อง + ระบบอนุมัติแบบรอจริง
// บทเรียนจากเหตุการณ์จริง (21 ธ.ค. 2026): owner สั่งลบ 🏆│referral-challenge
// แต่ระบบเดิม normalize ตัด emoji ทิ้ง แล้วไปเลือก 🏂│referral-challenge แทน = ลบผิดช่อง
import test from "node:test";
import assert from "node:assert/strict";
import { fastPlan } from "../src/v2.js";
import { resolveChannelFull } from "../src/tools.js";
import { approvalButtons, pendingNotice } from "../src/approval.js";

const mkState = (channels) => ({
  id: "1", name: "Rowings", members: 10,
  channels: channels.map((c) => ({ ...c })),
  roles: [{ id: "200", name: "Member" }],
});
const CH = {
  trophy: { id: "1164948652469539100", name: "🏆│referral-challenge", type: "t0", parent: "Event" },
  snow: { id: "1164948652469539101", name: "🏂│referral-challenge", type: "t0", parent: "Event" },
  general: { id: "1164948652469539102", name: "general", type: "t0", parent: "Info" },
  staff: { id: "1164948652469539103", name: "staff", type: "t0", parent: "-" },
  cat: { id: "1164948652469539104", name: "Event", type: "t4", parent: "-" },
};
const FULL = mkState([CH.trophy, CH.snow, CH.general, CH.staff, CH.cat]);

// ───────── fastPlan (v2 ทางลัด) ─────────

test("fastPlan: ขอลบ 🏆 แต่ในเซิร์ฟเวอร์มีแต่ 🏂 → ต้องปฏิเสธ (ห้ามเลือกช่องอื่นแทน)", () => {
  const onlySnow = mkState([CH.snow, CH.general, CH.staff, CH.cat]);
  const p = fastPlan("ลบช่อง 🏆│referral-challenge", onlySnow);
  assert.equal(p, null, "ต้องคืน null ให้ planner — ห้ามลบ 🏂 แทน 🏆 เด็ดขาด");
});

test("fastPlan: ขอลบ 🏆 และมี 🏆 อยู่จริง (มี 🏂 ด้วย) → ลบเฉพาะ 🏆 ที่ตรงเป๊ะ", () => {
  const p = fastPlan("ลบช่อง 🏆│referral-challenge", FULL);
  assert.ok(p, "ชื่อตรงเป๊ะต้อง resolve ได้");
  assert.deepEqual(p.map((c) => c.args.channel), [CH.trophy.id]);
});

test("fastPlan: ชื่อหลักไม่มี decoration + มีช่องเดียวที่ตรง → ใช้ได้", () => {
  const onlyTrophy = mkState([CH.trophy, CH.general, CH.staff, CH.cat]);
  const p = fastPlan("ลบช่อง referral-challenge", onlyTrophy);
  assert.ok(p, "ชื่อหลัก + ผลลัพธ์เดียว = resolve ได้");
  assert.deepEqual(p.map((c) => c.args.channel), [CH.trophy.id]);
});

test("fastPlan: ชื่อหลักไม่มี decoration + มี 2 ช่องที่ normalize ตรงกัน → กำกวม ต้องปฏิเสธ (null)", () => {
  const p = fastPlan("ลบช่อง referral-challenge", FULL);
  assert.equal(p, null, "🏆 กับ 🏂 normalize แล้วเหมือนกัน = ห้ามเดา ให้คืน null");
});

test("fastPlan: ลบด้วย id แบบ snowflake ที่มีจริง → ผ่าน, id ที่ไม่มี → null", () => {
  assert.deepEqual(fastPlan(`ลบช่อง ${CH.snow.id}`, FULL).map((c) => c.args.channel), [CH.snow.id]);
  assert.equal(fastPlan("ลบช่อง 999999999999999999", FULL), null);
});

// ───────── resolveChannelFull (tools.js — ใช้สดจาก Discord REST) ─────────
function mockDiscord(channels) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("agent_config")) {
      return new Response(JSON.stringify([{ key: "guild_id", value: "1" }]), { headers: { "content-type": "application/json" } });
    }
    if (u.includes("/guilds/1/channels")) {
      return new Response(JSON.stringify(channels), { headers: { "content-type": "application/json" } });
    }
    throw new Error("unmocked " + u);
  };
}
const ENV = { DISCORD_BOT_TOKEN: "t", SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k" };
const LIVE = [
  { id: CH.trophy.id, name: "🏆│referral-challenge", type: 0, parent_id: "104" },
  { id: CH.snow.id, name: "🏂│referral-challenge", type: 0, parent_id: "104" },
  { id: CH.general.id, name: "general", type: 0, parent_id: null },
  { id: "104", name: "Event", type: 4, parent_id: null },
];

test("resolveChannelFull: ชื่อตรงเป๊ะ → ได้ช่องนั้นพร้อมชื่อจริง", async () => {
  mockDiscord(LIVE);
  const r = await resolveChannelFull(ENV, "🏆│referral-challenge");
  assert.deepEqual(r, { id: CH.trophy.id, name: "🏆│referral-challenge" });
});

test("resolveChannelFull: ขอ 🏆 แต่มีแต่ 🏂 → โยน error พร้อมรายชื่อใกล้เคียง (ไม่ใช่ 'ไม่พบ' เฉยๆ)", async () => {
  mockDiscord(LIVE.filter((c) => c.id !== CH.trophy.id));
  await assert.rejects(
    () => resolveChannelFull(ENV, "🏆│referral-challenge"),
    (e) => {
      assert.match(e.message, /คนละช่อง/);
      assert.match(e.message, /🏂│referral-challenge/);
      assert.match(e.message, new RegExp(CH.snow.id));
      return true;
    }
  );
});

test("resolveChannelFull: ชื่อหลักเดียว + ไม่ซ้ำ → ได้ / ซ้ำ 2 ช่อง → โยน error บอกให้ระบุ id", async () => {
  const onlyTrophy = LIVE.filter((c) => c.id !== CH.snow.id);
  mockDiscord(onlyTrophy);
  assert.deepEqual(await resolveChannelFull(ENV, "referral-challenge"), { id: CH.trophy.id, name: "🏆│referral-challenge" });
  mockDiscord(LIVE);
  await assert.rejects(
    () => resolveChannelFull(ENV, "referral-challenge"),
    (e) => new RegExp(`${CH.trophy.id}|${CH.snow.id}`).test(e.message)
  );
});

test("resolveChannelFull: หาไม่เจอเลย → error แนะนำใช้ discord_list_channels (ไม่ใช่ประโยค dead-end)", async () => {
  mockDiscord(LIVE);
  await assert.rejects(
    () => resolveChannelFull(ENV, "zzz-not-exist"),
    (e) => /discord_list_channels/.test(e.message)
  );
});

// ───────── ระบบอนุมัติ: รอจนกว่าจะกดปุ่มเท่านั้น ─────────
test("approval: ปุ่มมีแค่ อนุมัติ/ยกเลิก (ไม่มีปุ่มขยายเวลา/ทำอัตโนมัติ)", () => {
  const btns = approvalButtons(77)[0].components;
  assert.equal(btns.length, 2);
  assert.deepEqual(btns.map((b) => b.custom_id), ["ap:77", "vt:77"]);
});

test("approval: การ์ดอนุมัติบอกชัดว่ารอจนกว่าจะได้รับการอนุมัติ และไม่มีข้อความ 'ทำอัตโนมัติ'", () => {
  const notice = pendingNotice({ id: 77, role: "cto", tool: "discord_delete_channel", args: { channel: CH.trophy.id, reason: "ทดสอบ" } });
  assert.match(notice, /รอจนกว่า owner จะกดปุ่ม/);
  assert.match(notice, /ไม่มีการทำอัตโนมัติ/);
  assert.doesNotMatch(notice, /ทำอัตโนมัติ <t:/, "ห้ามมี promise เรื่องเวลา execute อัตโนมัติ");
  assert.doesNotMatch(notice, /20 นาที/);
  assert.match(notice, /ลบช่อง/, "ต้องอธิบาย action เป็นภาษาคน ไม่ใช่ JSON");
  assert.ok(!/\{"channel"/.test(notice), "ห้ามมี JSON ดิบในการ์ด");
});
