// worker/src/approval.js — ระบบขออนุมัติงานเสี่ยงสูงแบบ GUI (ปุ่มกด)
// หลักการ:
//   · แจ้งเป็นภาษาคนอ่าน (describeAction) ไม่ใช่ JSON ดิบ
//   · แนบปุ่ม [อนุมัติทันที] [ยกเลิก] [ขยายเวลา] ในช่อง staff
//   · เฉยไว้ = ทำอัตโนมัติตามเวลาเดิม (โครงสร้าง agent_pending เดิม 100%)
//   · ปุ่มถูกจัดการใน index.js (interaction type 3) — custom_id = "ap:<id>" | "vt:<id>" | "dl:<id>"
import { sb, getConfig, audit } from "./db.js";
import { sendComponent } from "./dc.js";
import { describeAction } from "./outguard.js";

const QUEUE_DELAY_MIN = 20;

// ปุ่มอนุมัติ (style: 3=เขียว, 4=แดง, 2=เทา)
function approvalButtons(pendingId) {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 3, label: "อนุมัติทันที", custom_id: `ap:${pendingId}` },
        { type: 2, style: 4, label: "ยกเลิก", custom_id: `vt:${pendingId}` },
        { type: 2, style: 2, label: "ขยาย 20 นาที", custom_id: `dl:${pendingId}` },
      ],
    },
  ];
}

// ข้อความแจ้งคิวแบบคนอ่าน
function pendingNotice({ id, role, tool, args, after, delayMin = QUEUE_DELAY_MIN }) {
  const action = describeAction(tool, args);
  const ts = Math.floor(Date.parse(after) / 1e3);
  return [
    `⏳ **ขออนุมัติงานเสี่ยงสูง #${id}** — ทีม AI (${String(role).toUpperCase()}) เห็นว่าควรทำสิ่งนี้`,
    `> ${action}`,
    `หากไม่มีการกดปุ่ม ระบบจะทำอัตโนมัติ <t:${ts}:R> (พิมพ์ \`/veto id:${id}\` ยกเลิก หรือ \`/approve id:${id}\` อนุมัติเร็วก็ได้)`,
  ].join("\n");
}

// สร้างคำขอ + โพสต์การ์ดอนุมัติพร้อมปุ่มลงช่อง staff
async function createPending(env, { role, tool, args, reason, delayMin = QUEUE_DELAY_MIN, sourceLabel = "" }) {
  const after = new Date(Date.now() + delayMin * 6e4).toISOString();
  const row = await sb(env, "POST", "agent_pending", {
    role, tool, args: args ?? {}, reason: String(reason ?? "").slice(0, 300), execute_after: after,
  });
  const id = row?.[0]?.id;
  if (!id) throw new Error("สร้างคำขออนุมัติไม่สำเร็จ (Supabase)");

  const cfg = await getConfig(env).catch(() => ({}));
  const notice = pendingNotice({ id, role, tool, args, after, delayMin }) + (sourceLabel ? `\nที่มา: ${sourceLabel}` : "");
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
  return { id, after };
}

// แปลงแถว agent_pending เป็นข้อความอ่านง่าย (ใช้ใน /actions)
function describePendingRow(r) {
  const ts = Math.floor(new Date(r.execute_after).getTime() / 1e3);
  return `#${r.id} **${String(r.role).toUpperCase()}** — ${describeAction(r.tool, r.args)} · ทำอัตโนมัติ <t:${ts}:R>`;
}

export { QUEUE_DELAY_MIN, createPending, approvalButtons, pendingNotice, describePendingRow };
