import test from "node:test";
import assert from "node:assert/strict";

// ทดสอบที่ประชุม ORDIVERITH — นับเสียง (offline) + เปิดวาระ/ประมวลผลวาระ (mock network)
const { tallyVotes, openMeeting, processMeetingTask } = await import("../src/meetings.js");

const ENV = {
  SUPABASE_URL: "http://sb", SUPABASE_SERVICE_KEY: "k", GROQ_API_KEY: "g",
  DISCORD_BOT_TOKEN: "t", DISCORD_APP_ID: "app",
  INTERNAL_SECRET: "s", GATEWAY_URL: "http://gw",
};

function mock({ stances = {} } = {}) {
  const calls = { meetings: [], votes: [], tasks: [], cards: [], pendings: [], groq: 0, audit: [] };
  let meetingId = 100;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });

    if (u.includes("api.groq.com")) {
      calls.groq++;
      // ตอบตาม stance ของโมเดลแต่ละครั้ง (หมุนตามลำดับ ceo→coo→cto→cmo→chro)
      const order = ["ceo", "coo", "cto", "cmo", "chro"];
      const role = order[(calls.groq - 1) % 5];
      const stance = stances[role] ?? "agree";
      return json({ choices: [{ message: { content: JSON.stringify({ stance, reason: `เหตุผลของ ${role}` }) } }], usage: { total_tokens: 100 } });
    }
    if (u.startsWith("http://sb/rest/v1/agent_meetings")) {
      if (init.method === "POST") { calls.meetings.push(body); return json([{ id: ++meetingId, ...body }]); }
      if (init.method === "PATCH") return json([{ id: meetingId }]);
      return json([{ id: meetingId, topic: "ทดสอบ", proposal: "ทดสอบญัตติ", proposer: "ceo", status: "scheduled", created_at: new Date().toISOString() }]);
    }
    if (u.startsWith("http://sb/rest/v1/agent_meeting_votes")) { calls.votes.push(body); return json(null, 201); }
    if (u.startsWith("http://sb/rest/v1/agent_tasks")) { calls.tasks.push(body); return json([{ id: 55 }]); }
    if (u.startsWith("http://sb/rest/v1/agent_pending")) { if (init.method === "POST") calls.pendings.push(body); return json([{ id: 77 }]); }
    if (u.startsWith("http://sb/rest/v1/agent_audit")) { calls.audit.push(body); return json(null, 201); }
    if (u.startsWith("http://sb/rest/v1/agent_config")) return json([{ key: "guild_id", value: "1" }, { key: "staff_channel_id", value: "15" }, { key: "owner_id", value: "42" }]);
    if (u.startsWith("http://sb/rest/v1/rpc/")) return json([]);
    if (u.includes("discord.com")) { calls.cards.push([u, body]); return new Response(null, { status: 204 }); }
    if (u.startsWith("http://gw")) return json({ ok: true });
    return json([]);
  };
  return { calls, meetingId: () => meetingId };
}

test("tallyVotes: เห็นด้วย ≥ 3 จาก 5 = ผ่านมติ (เสียงข้างมาก)", () => {
  const v = (s) => ({ stance: s });
  assert.equal(tallyVotes([v("agree"), v("agree"), v("agree"), v("disagree"), v("conditional")]).approved, true);
  assert.equal(tallyVotes([v("agree"), v("agree"), v("disagree"), v("disagree"), v("conditional")]).approved, false, "2 เสียงเห็นด้วย = ไม่ผ่าน");
  assert.equal(tallyVotes([v("agree"), v("agree"), v("conditional"), v("conditional"), v("conditional")]).approved, false, "เงื่อนไขไม่นับเป็นเห็นด้วย");
  assert.equal(tallyVotes([v("disagree"), v("disagree"), v("disagree"), v("disagree"), v("disagree")]).approved, false);
  const t = tallyVotes([v("agree"), v("agree"), v("agree"), v("agree"), v("disagree")]);
  assert.match(t.summary, /เห็นด้วย 4/);
});

test("openMeeting: สร้างวาระ + งานคิว (โค้ดเร็ว ไม่ประมวลผลทันที)", async () => {
  const { calls } = mock();
  const r = await openMeeting(ENV, { topic: "กิจกรรมปีใหม่", proposal: "จัดอีเวนต์ต้อนรับปีใหม่", proposer: "cmo" });
  assert.match(r.text, /เปิดวาระที่ประชุม #\d+/);
  assert.equal(calls.meetings.length, 1);
  assert.equal(calls.meetings[0].proposer, "cmo");
  assert.equal(calls.meetings[0].status, "scheduled");
  assert.equal(calls.tasks.length, 1, "ต้องสร้างงานคิวให้รอบถัดไปประมวลผล");
  assert.equal(calls.tasks[0].source, "meeting");
});

test("processMeetingTask: ถามครบ 5 ตำแหน่ง → ลงมติ → โพสต์การ์ด 2 ครั้ง (เปิด+ผล)", async () => {
  const { calls } = mock({ stances: { ceo: "agree", coo: "agree", cto: "agree", cmo: "disagree", chro: "conditional" } });
  const r = await processMeetingTask(ENV, { id: 9, goal: "[ที่ประชุม] ประมวลผลวาระ #101: กิจกรรมปีใหม่" });
  assert.equal(r.done, true);
  assert.equal(calls.groq, 5, "ต้องถามความเห็นครบ 5 ตำแหน่ง");
  assert.equal(calls.votes.length, 5, "บันทึกความเห็นครบ 5 รายการ");
  assert.match(r.text, /ผ่าน/);
  assert.match(r.text, /เห็นด้วย 3/);
  // การ์ดโพสต์ช่อง staff: เปิดวาระ 1 + ผลประชุม 1
  assert.equal(calls.cards.length, 2);
});

test("processMeetingTask: มติไม่ผ่าน = ไม่สร้างหน้าต่างยืนยัน", async () => {
  const { calls } = mock({ stances: { ceo: "agree", coo: "disagree", cto: "disagree", cmo: "disagree", chro: "agree" } });
  const r = await processMeetingTask(ENV, { id: 9, goal: "[ที่ประชุม] ประมวลผลวาระ #101: เรื่องทดสอบ" });
  assert.match(r.text, /ไม่ผ่าน/);
  assert.equal(calls.pendings.length, 0, "มติไม่ผ่านต้องไม่มีการลงมือ");
});

test("processMeetingTask: มติผ่าน + มี action เสี่ยงสูง → ส่งหน้าต่างยืนยัน owner (ไม่ทำอัตโนมัติ)", async () => {
  const { calls } = mock(); // default ทุกตำแหน่ง agree
  globalThis.fetch = ((orig) => async (u, i) => {
    if (String(u).startsWith("http://sb/rest/v1/agent_meetings") && (i?.method ?? "GET") !== "POST" && String(u).includes("?")) {
      return new Response(JSON.stringify([{ id: 101, topic: "ลบช่องเก่า", proposal: "ลบช่องที่ไม่ใช้", proposer: "ceo", status: "scheduled", action: { tool: "discord_delete_channel", args: { channel: "123" }, reason: "มติที่ประชุม" }, created_at: new Date().toISOString() }]), { headers: { "content-type": "application/json" } });
    }
    return orig(u, i);
  })(globalThis.fetch);
  const r = await processMeetingTask(ENV, { id: 9, goal: "[ที่ประชุม] ประมวลผลวาระ #101: ลบช่องเก่า" });
  assert.match(r.text, /ผ่าน/);
  assert.ok(calls.pendings.length >= 1, "ต้องส่งหน้าต่างยืนยันให้ owner");
  assert.equal(calls.pendings[0].tool, "discord_delete_channel");
});
