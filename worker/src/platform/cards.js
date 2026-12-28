// worker/src/discord.js — เครื่องมือ Discord webhook (v6: editOriginal รองรับ embed + ปุ่ม)
// v15 (27 ธ.ค. 2026) Output Integrity:
//   · editOriginalSmart — interaction card ส่งก้อนแรก + ก้อนที่เหลือส่งต่อในช่อง (ข้าม 2,000 chars ได้)
//   · sendChannelMulti — ส่งข้อความยาวเป็นหลายข้อความต่อเนื่อง (กันเติม "…" = จุดๆๆ ตามที่ owner รายงาน)
//   · Discord จำกัด 2,000 ตัวอักษร/ข้อความ + interaction token 15 นาที (เอกสารทางการ)
import { trim as clipText, splitSmart } from "../data/text.js";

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
// v10.3: คืนสถานะจริง "ok" | "expired" | "error" — เดิมกลืน error เงียบ (undefined)
//   ผู้เรียกจึงไม่มีทางรู้ว่าการ์ด "กำลังคิด..." ยังค้างอยู่ = ต้นตอบั๊กการ์ดค้างตลอดไป
//   · 1004 Unknown Webhook Token / 403 หมดอายุ → "expired" (เกิน 15 นาทีแล้ว แก้ไม่ได้อีก)
//   · เคสอื่น → "error" (เน็ตสะดุด ฯลฯ — ลองใหม่ได้)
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
    if (res.ok) return "ok";
    if (res.status === 403 || res.status === 404 || res.status === 1004) return "expired";
    console.error("editOriginal failed:", res.status, await res.text());
    return "error";
  } catch (e) {
    console.error("editOriginal error:", e.message);
    return "error";
  }
}

// v15: ส่งข้อความยาวเข้าช่องแบบหลายข้อความต่อเนื่อง — ตัดเฉพาะขอบประโยค/บรรทัด ไม่เติม "…"
// dc = ฟังก์ชันเรียก Discord API ของระบบ (ส่งมาจากผู้เรียกเพื่อไม่เกิด import วน)
async function sendChannelMulti(dc, env, channelId, text, { label = "", why = "reply" } = {}) {
  const chunks = splitSmart(String(text ?? "").trim(), 1900);
  if (!chunks.length) return { sent: 0, ids: [] };
  const ids = [];
  const total = chunks.length;
  for (let i = 0; i < total; i++) {
    const head = total > 1 ? `(${i + 1}/${total}) ` : "";
    const body = i === 0 && label ? label + head + chunks[i] : head + chunks[i];
    try {
      const sent = await dc(env, "POST", `/channels/${channelId}/messages`, {
        content: body.slice(0, 2000),
        allowed_mentions: { parse: [] },
      }, why);
      if (sent?.id) ids.push(String(sent.id));
    } catch (e) {
      console.error(`sendChannelMulti chunk ${i + 1}/${total} failed:`, e.message);
      break; // ก้อนถัดไปอาจพังเหตุผลเดียวกัน — หยุด ไม่สแปม
    }
  }
  return { sent: ids.length, total, ids };
}

// v15: การ์ด interaction = ก้อนแรก (สมบูรณ์ ไม่มีจุดไข่ปลา) + ก้อนที่เหลือโพสต์ต่อในช่องเดียวกัน
//   เหตุผล: editOriginal ทำได้แค่ 2,000 chars — เดิมคือจุดที่คำตอบยาวโดนตัด ตอนนี้ไม่มีการตัดอีก
//   ถ้า interaction หมดอายุ (เกิน 15 นาที) → ส่งทุกก้อนลงช่องตรง ๆ แทน (คำตอบไม่หาย)
async function editOriginalSmart(dc, env, { token, channelId, text, why = "interaction-reply" }) {
  const chunks = splitSmart(String(text ?? "").trim(), 1900);
  if (!chunks.length) return { card: "ok", sent: 0 };
  // ทำเนียนเดิม: ก้อนแรก (มักมีเดียว) ไปที่การ์ด interaction ก่อน — ตอบเร็วที่จุดที่ผู้ใช้ถาม
  const first = (chunks.length > 1 ? `(1/${chunks.length}) ` : "") + chunks[0];
  const card = await editOriginal(env, token, first.slice(0, 2000));
  if (card !== "ok" || chunks.length === 1) {
    if (card !== "ok" && channelId) {
      // การ์ดใช้ไม่ได้ (หมดอายุ/พัง) → ทุกก้อนลงช่อง คำตอบไม่หาย
      const r = await sendChannelMulti(dc, env, channelId, chunks.join("\n"), { why });
      return { card, sent: r.sent, total: r.total, fallback: true };
    }
    return { card, sent: card === "ok" ? 1 : 0, total: chunks.length };
  }
  // ก้อนที่เหลือโพสต์ต่อในช่องเดียวกับการ์ด (ต่อเนื่องกันทางสายตา)
  const r = await sendChannelMulti(dc, env, channelId, chunks.slice(1).join("\n"), { why: why + "-cont" });
  return { card, sent: 1 + r.sent, total: chunks.length };
}

export { editOriginal, postWebhook, sendChannelMulti, editOriginalSmart };
