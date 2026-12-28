// test_v13_guarded_pending_live.mjs — E2E การ์ด preview จริง (สร้าง pending จริง + โพสต์การ์ดที่ช่อง staff)
//   ไม่มีการลบช่องใด ๆ — สร้างการ์ดแล้วตรวจ จากนั้น veto ปิดท้ายเพื่อไม่ทิ้งค้าง
//   ใช้ env จริง: Supabase (สร้างแถว agent_pending) + Discord (อ่านช่อง + โพสต์การ์ดที่ staff)
import { readFileSync } from "fs";
import { createGuardedPending, snapshotOf, commitMatches } from "../../src/safety/gate-intent.js";
import { invalidateChannelFacts } from "../../src/memory/memory.js";

// ── สร้าง env จำลอง worker จาก config จริง ──
const raw = readFileSync("/home/z/my-project/config/ordiverith.env", "utf8");
const pick = (k) => (raw.match(new RegExp(k + "=([^\\r\\n]+)")) || [])[1]?.trim();
const ENVW = JSON.parse(readFileSync("/home/z/my-project/scripts/.worker_env.json", "utf8"));
const env = {
  SUPABASE_URL: ENVW.supabase_url,
  SUPABASE_SERVICE_KEY: ENVW.supabase_key,
  DISCORD_BOT_TOKEN: ENVW.bot_token,
  DISCORD_APP_ID: pick("DISCORD_APP_ID"),
  // ไม่มี KV ใน sandbox — snapshot ข้อความ 25 ล่าสุดจะข้าม (โอเคสำหรับทดสอบ)
};

console.log("env พร้อม: Supabase =", !!env.SUPABASE_SERVICE_KEY, "| Discord =", !!env.DISCORD_BOT_TOKEN);

// ── E2E: สร้างการ์ด preview สำหรับช่องทดสอบจริง ──
const TEST_CHANNEL = "1261825273473531966"; // #📣│ทดสอบข้อความประกาศ (ช่องทดสอบของเซิร์ฟเวอร์เอง)
try {
  const { id, snap } = await createGuardedPending(env, {
    role: "cto",
    tool: "discord_delete_channel",
    args: { channel: TEST_CHANNEL, reason: "ทดสอบ v13 preview gate (จะ veto ทิ้ง)" },
    requester: { id: "1478068216332026010", name: "เจ้าของเซิร์ฟเวอร์" },
    origin: "E2E ทดสอบระบบ v13 — ไม่ใช่คำขอจริง",
  });
  console.log("✓ สร้างการ์ด preview สำเร็จ: pending #" + id);
  console.log("  snapshot ช่อง:", JSON.stringify(snap.channel, null, 1).slice(0, 400));

  // ตรวจว่าการ์ดถูกโพสต์จริง (อ่านข้อความล่าสุดจากช่อง staff)
  const cfgReq = await fetch(`${env.SUPABASE_URL}/rest/v1/agent_config?select=key,value`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` },
  });
  const cfg = Object.fromEntries((await cfgReq.json()).map((r) => [r.key, r.value]));
  const msgReq = await fetch(`https://discord.com/api/v10/channels/${cfg.staff_channel_id}/messages?limit=3`, {
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
  });
  const msgs = await msgReq.json();
  const card = Array.isArray(msgs) ? msgs.find((m) => m.embeds?.length && JSON.stringify(m.embeds).includes(String(id))) : null;
  console.log(card ? `✓ การ์ดโพสต์จริงที่ช่อง staff (message ${card.id}) พร้อม embed ${card.embeds.length} อัน` : "✗ ไม่เจอการ์ดในช่อง staff");
  if (card) {
    const e = card.embeds[0];
    console.log("  หัวการ์ด:", e.title);
    console.log("  ฟิลด์:", e.fields.map((f) => f.name).join(" | "));
    console.log("  ปุ่ม:", card.components[0].components.map((b) => b.label).join(" / "));
  }

  // ทดสอบ commitMatches กับ snapshot จริง
  const name = snap.channel?.name;
  const stripped = name?.replace(/[^0-9a-z\u0e00-\u0e7f-]/gi, "");
  console.log(`✓ commitMatches("${stripped}") =`, commitMatches(stripped, snap), "| ผิด =", commitMatches("ชื่ออื่น", snap));

  // ทดสอบ invalidation (จด fact จริง — ใช้ event=updated เพื่อไม่ปนว่าถูกลบ)
  const inv = await invalidateChannelFacts(env, { channelId: TEST_CHANNEL, channelName: snap.channel?.name, event: "updated" });
  console.log("✓ invalidation ทำงาน: ปิด fact เก่า", inv.closed, "รายการ");

  // ── เก็บกวาด: veto การ์ดทดสอบ (ไม่ทิ้งค้างในคิว owner) ──
  const veto = await fetch(`${env.SUPABASE_URL}/rest/v1/agent_pending?id=eq.${id}&status=eq.pending`, {
    method: "PATCH",
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ status: "vetoed", result: "ยกเลิกโดยระบบทดสอบ v13 (E2E) — ไม่ใช่คำขอจริง" }),
  });
  console.log(veto.ok ? `✓ veto การ์ดทดสอบ #${id} เรียบร้อย (เก็บกวาด)"` : `✗ veto ไม่สำเร็จ: ${veto.status}`);
} catch (e) {
  console.error("✗ E2E ล้มเหลว:", e.message);
  console.error(e.stack?.split("\n").slice(0, 5).join("\n"));
  process.exit(1);
}
