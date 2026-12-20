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
async function sendComponent(env, channelId, { content, components }, reason) {
  return dc(env, "POST", `/channels/${channelId}/messages`, {
    content: String(content).slice(0, 1900),
    components: components ?? [],
    allowed_mentions: { parse: [] },
  }, reason);
}

async function dmUser(env, userId, content) {
  const ch = await dc(env, "POST", "/users/@me/channels", { recipient_id: userId });
  return sendMessage(env, ch.id, content);
}

export { dc, dmUser, sendMessage, sendComponent };
