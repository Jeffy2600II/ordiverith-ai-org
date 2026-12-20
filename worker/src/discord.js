// worker/src/discord.js — เครื่องมือ Discord webhook (v6: editOriginal รองรับ embed + ปุ่ม)
import { trim as clipText } from "./util.js";

async function postWebhook(env, payload) {
  if (!env.DISCORD_WEBHOOK_URL) {
    console.warn("DISCORD_WEBHOOK_URL not set — skip webhook post");
    return;
  }
  try {
    const res = await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ORDIVERITH C-Suite", ...payload }),
    });
    if (!res.ok) throw new Error(`webhook ${res.status}`);
  } catch (e) {
    console.error("discord webhook failed:", e.message);
  }
}

// แก้ไขข้อความต้นทางของ interaction (ใช้ได้ 15 นาทีหลัง interaction เกิด)
// v6: รับ embeds + components เพิ่ม — ใช้อัปเดต "การ์ด" หลังลงมือเสร็จ (ปุ่มล็อค + ผลลัพธ์)
async function editOriginal(env, token, content, { embeds, components } = {}) {
  try {
    const body = { content: clipText(content ?? "") };
    if (embeds) body.embeds = embeds;
    if (components) body.components = components;
    const res = await fetch(`https://discord.com/api/v10/webhooks/${env.DISCORD_APP_ID}/${token}/messages/@original`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) console.error("editOriginal failed:", res.status, await res.text());
  } catch (e) {
    console.error("editOriginal error:", e.message);
  }
}

export { editOriginal, postWebhook };
