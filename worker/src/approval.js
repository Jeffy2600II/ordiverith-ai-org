// worker/src/approval.js — ระบบขออนุมัติงานเสี่ยงสูงแบบ GUI (ปุ่มกด)
// หลักการ (owner กำหนดใหม่ 21 ธ.ค. 2026):
//   · แจ้งเป็นภาษาคนอ่าน (describeAction) ไม่ใช่ JSON ดิบ
//   · แนบปุ่ม [อนุมัติทันที] [ยกเลิก] ในช่อง staff
//   · ⛔ ไม่มีการทำอัตโนมัติอีกต่อไป — รอจนกว่า owner จะกดปุ่มเท่านั้น
//     (คอลัมน์ execute_after เดิมถูกใช้เป็น "เวลานัดเตือน" 6 ชม. แทน — ดู autonomy.js remindPending)
//   · ปุ่มถูกจัดการใน index.js (interaction type 3) — custom_id = "ap:<id>" | "vt:<id>"
import { sb, getConfig, audit } from "./db.js";
import { sendComponent } from "./dc.js";
import { describeAction } from "./outguard.js";

const REMIND_AFTER_HOURS = 6; // ค้างอนุมัติเกิน 6 ชม. → เตือน owner ครั้งเดียว (แจ้งเท่านั้น ไม่ execute)

// ปุ่มอนุมัติ (style: 3=เขียว, 4=แดง)
function approvalButtons(pendingId) {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 3, label: "อนุมัติทันที", custom_id: `ap:${pendingId}` },
        { type: 2, style: 4, label: "ยกเลิก", custom_id: `vt:${pendingId}` },
      ],
    },
  ];
}

// ข้อความแจ้งคำขอแบบคนอ่าน
function pendingNotice({ id, role, tool, args, sourceLabel = "" }) {
  const action = describeAction(tool, args);
  return [
    `⏳ **ขออนุมัติงานเสี่ยงสูง #${id}** — ทีม AI (${String(role).toUpperCase()}) เห็นว่าควรทำสิ่งนี้`,
    `> ${action}`,
    `🔒 ระบบจะรอจนกว่า owner จะกดปุ่ม **อนุมัติ** เท่านั้น — ไม่มีการทำอัตโนมัติ (พิมพ์ \`/approve id:${id}\` หรือ \`/veto id:${id}\` ก็ได้)`,
  ].join("\n") + (sourceLabel ? `\nที่มา: ${sourceLabel}` : "");
}

// สร้างคำขอ + โพสต์การ์ดอนุมัติพร้อมปุ่มลงช่อง staff
// execute_after = เวลานัดเตือน (ไม่ใช่เวลา execute อีกต่อไป)
async function createPending(env, { role, tool, args, reason, sourceLabel = "" }) {
  const remindAt = new Date(Date.now() + REMIND_AFTER_HOURS * 36e5).toISOString();
  const row = await sb(env, "POST", "agent_pending", {
    role, tool, args: args ?? {}, reason: String(reason ?? "").slice(0, 300), execute_after: remindAt,
  });
  const id = row?.[0]?.id;
  if (!id) throw new Error("สร้างคำขออนุมัติไม่สำเร็จ (Supabase)");

  const cfg = await getConfig(env).catch(() => ({}));
  const notice = pendingNotice({ id, role, tool, args, sourceLabel });
  if (cfg.staff_channel_id) {
    await sendComponent(env, cfg.staff_channel_id, { content: notice, components: approvalButtons(id) }, `approval #${id}`)
      .catch((e) => console.error("approval notice failed:", e.message));
  } else if (env.DISCORD_WEBHOOK_URL) {
    await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ORDIVERITH C-Suite", content: notice.slice(0, 1900) }),
    }).catch(() => {});
  }
  return { id, remindAt };
}

// แปลงแถว agent_pending เป็นข้อความอ่านง่าย (ใช้ใน /actions)
function describePendingRow(r) {
  const created = Number.isFinite(Date.parse(r.created_at)) ? `<t:${Math.floor(Date.parse(r.created_at) / 1e3)}:R>` : "-";
  return `#${r.id} **${String(r.role).toUpperCase()}** — ${describeAction(r.tool, r.args)} · รออนุมัติจาก owner (คำขอเมื่อ ${created}) — จะไม่ทำอัตโนมัติ`;
}

export { REMIND_AFTER_HOURS, createPending, approvalButtons, pendingNotice, describePendingRow };
