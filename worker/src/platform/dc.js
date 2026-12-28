// worker/src/dc.js — Discord REST (เวอร์ชันอ่านง่าย + sendComponent สำหรับปุ่ม GUI)
const API = "https://discord.com/api/v10";

async function dc(env, method, path, body, reason) {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("ยังไม่ได้ตั้ง DISCORD_BOT_TOKEN");
  const headers = {
    Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    "Content-Type": "application/json",
  };
  if (reason) headers["X-Audit-Log-Reason"] = encodeURIComponent(String(reason).slice(0, 400));
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`discord ${res.status} ${method} ${path.split("?")[0]}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function sendMessage(env, channelId, content, reason) {
  return dc(env, "POST", `/channels/${channelId}/messages`, {
    content: String(content).slice(0, 1990),
    allowed_mentions: { parse: [] },
  }, reason);
}

// ส่งข้อความพร้อมปุ่ม (components) — ใช้กับการ์ดขออนุมัติ GUI
// v13 แก้บั๊กจริง: เดิม destructuring รับแค่ {content, components} ทิ้ง embeds ทิ้งไป
//   ทำให้การ์ดอนุมัติที่ส่งจริงไม่มีเนื้อหา embed (เหลือแต่ปุ่มลอย ๆ) — ตอนนี้รองรับ embeds เต็มรูปแบบ
async function sendComponent(env, channelId, { content, components, embeds }, reason) {
  return dc(env, "POST", `/channels/${channelId}/messages`, {
    content: String(content ?? "").slice(0, 1900),
    components: components ?? [],
    ...(embeds?.length ? { embeds } : {}),
    allowed_mentions: { parse: [] },
  }, reason);
}

async function dmUser(env, userId, content) {
  const ch = await dc(env, "POST", "/users/@me/channels", { recipient_id: userId });
  return sendMessage(env, ch.id, content);
}

// ── v17 2A ความเร็วรับรู้ (perceived latency) ──
// หลักการ: ผู้ใช้รอแบบ "ไม่รู้ว่ามีคนกำลังทำ" คือความช้าที่เจ็บที่สุด — แก้ด้วยสัญญาณทันที
//   · triggerTyping: ไฟ "กำลังพิมพ์" ในช่อง (TTL ของ Discord = 10 วิ — ต้องยิงซ้ำถ้างานนาน)
//   · typing indicator ค้างถาวรเป็น known issue ของแพทเทิร์นนี้ (openclaw issue #1296)
//     → ของเรากันโดย: ยิงรอบเดียวต่องาน + งานเกิน 45 วิมีข้อความสถานะแทน (ไฟดับเองใน 10 วิ)
async function triggerTyping(env, channelId) {
  if (!env.DISCORD_BOT_TOKEN || !channelId) return false;
  try {
    const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/typing`, {
      method: "POST",
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
    });
    return res.ok;
  } catch { return false; }
}

// โพสต์ข้อความสถานะสั้น → คืน id ข้อความ — เพื่อ "edit เป็นคำตอบจริง" เมื่องานเสร็จ (1 edit ต่องาน
// อยู่ในเพดาน edit rate limit ของ Discord อย่างปลอดภัย — ไม่ทำ streaming ราย token)
async function postStatus(env, channelId, text) {
  try {
    const m = await sendMessage(env, channelId, String(text ?? "").slice(0, 400), "v17 status");
    return m?.id ? String(m.id) : null;
  } catch { return null; }
}

// แก้ข้อความสถานะเป็นคำตอบจริง — ถ้าแก้ไม่ได้ (ข้อความหาย/สิทธิ์) คืน false ให้ผู้เรียกโพสต์ใหม่แทน
async function editStatus(env, channelId, messageId, text) {
  if (!messageId || !channelId) return false;
  try {
    const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`, {
      method: "PATCH",
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: String(text ?? "").slice(0, 2000), allowed_mentions: { parse: [] } }),
    });
    return res.ok;
  } catch { return false; }
}

export { dc, dmUser, sendMessage, sendComponent, triggerTyping, postStatus, editStatus };
