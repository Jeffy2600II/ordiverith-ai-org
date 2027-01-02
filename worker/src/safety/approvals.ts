// worker/src/approval.ts — ระบบขออนุมัติงานเสี่ยงสูงแบบหน้าต่างอินเทอร์แอคทีฟ (v2, 20 ธ.ค. 2026)
// หลักการ (owner กำหนด):
//   · ทุกคำของานเสี่ยงสูง = "หน้าต่างยืนยัน" ที่มีปุ่มกด ภาษาไทย — ไม่ใช่ข้อความเปล่าถาม owner
//     (รวมถึงคำสั่งจากสมาชิกทั่วไป: ระบบส่งหน้าต่างให้ owner ยืนยัน ไม่ต้องถามเป็นข้อความ)
//   · กดปุ่มปั๊บ → ปุ่มล็อคทันที (disabled) กันกดซ้ำ/กดแข่งกัน แล้วระบบลงมือ/ยกเลิกตามปุ่ม
//   · ⛔ ไม่มีการทำอัตโนมัติ — รอจนกว่า owner จะกดปุ่มเท่านั้น (ค้าง 6 ชม. → เตือน 1 ครั้ง)
//   · ปุ่มถูกจัดการใน index.js (interaction type 3) — custom_id = "ap:<id>" | "vt:<id>"
//   · card_message_id เก็บไว้เพื่อ "ล็อคการ์ด" ตอนตัดสินผ่านคำสั่ง /approve /veto ด้วย
// v20.3e: ย้ายจาก .js เป็น TypeScript strict (ตรรกะเดิม 100% เพิ่มแค่ type)
import { sb, getConfig, audit } from "../data/store.ts";
import { dc, sendComponent } from "../platform/dc.js";
import { describeAction } from "./gate-output.js";
import { approvalCard, decidedApprovalCard } from "../platform/ui.js";
import type { Env, ConfigMap } from "../types/core.js";

const REMIND_AFTER_HOURS = 6; // ค้างอนุมัติเกิน 6 ชม. → เตือน owner ครั้งเดียว (แจ้งเท่านั้น ไม่ execute)
const MAX_PENDING_PER_HOUR = 8; // กันสแปมการ์ดอนุมัติ (ทั้งระบบ)
const MAX_PENDING_PER_USER_PER_HOUR = 2; // ต่อผู้ใช้ที่ร้องขอ

export interface Requester {
  id?: string | number | null;
  name?: string | null;
}

export interface PendingRow {
  id?: number;
  role?: string;
  tool?: string;
  args?: Record<string, unknown>;
  reason?: string | null;
  card_message_id?: string | null;
  created_at?: string;
  requester_user_id?: string | null;
  requester_name?: string | null;
}

// ปุ่มอนุมัติ (สร้างจาก components.js — เหลือไว้เพื่อ backward-compatible กับเทสเดิม)
function approvalButtons(pendingId: number | string) {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 3, label: "อนุมัติทันที", custom_id: `ap:${pendingId}`, emoji: { name: "✅" } },
        { type: 2, style: 4, label: "ยกเลิกคำขอ", custom_id: `vt:${pendingId}`, emoji: { name: "🛑" } },
      ],
    },
  ];
}

// ข้อความแจ้งคำขอแบบคนอ่าน (ใช้เมื่อส่งการ์ดไม่ได้ เช่น ยังไม่ผูกช่อง staff)
function pendingNotice({ id, role, tool, args, sourceLabel = "" }: { id: number | string; role: string; tool: string; args?: Record<string, unknown>; sourceLabel?: string }) {
  const action = describeAction(tool, args);
  return [
    `⏳ **ขออนุมัติงานเสี่ยงสูง #${id}** — ทีม AI (${String(role).toUpperCase()}) เห็นว่าควรทำสิ่งนี้`,
    `> ${action}`,
    `🔒 ระบบจะรอจนกว่า owner จะกดปุ่ม **อนุมัติ** เท่านั้น — ไม่มีการทำอัตโนมัติ (พิมพ์ \`/approve id:${id}\` หรือ \`/veto id:${id}\` ก็ได้)`,
  ].join("\n") + (sourceLabel ? `\nที่มา: ${sourceLabel}` : "");
}

// กันสแปมการ์ด: ทั้งระบบไม่เกิน 8 ใบ/ชม. และผู้ร้องขอรายเดียวไม่เกิน 2 ใบ/ชม.
async function tooManyPending(env: Env, requesterId?: string | number | null) {
  const since = encodeURIComponent(new Date(Date.now() - 36e5).toISOString());
  const all = (await sb<Array<{ requester_user_id?: string | null }>>(env, "GET", `agent_pending?created_at=gte.${since}&select=id,requester_user_id`).catch(() => [] as Array<{ requester_user_id?: string | null }>)) ?? [];
  if (all.length >= MAX_PENDING_PER_HOUR) return true;
  if (requesterId && all.filter((r) => String(r.requester_user_id) === String(requesterId)).length >= MAX_PENDING_PER_USER_PER_HOUR) return true;
  return false;
}

// สร้างคำขอ + โพสต์ "หน้าต่างยืนยัน" (embed + ปุ่ม) ลงช่อง staff
// execute_after = เวลานัดเตือน (ไม่ใช่เวลา execute)
async function createPending(env: Env, { role, tool, args, reason, sourceLabel = "", requester = null }: { role: string; tool: string; args?: Record<string, unknown>; reason?: unknown; sourceLabel?: string; requester?: Requester | null }) {
  if (await tooManyPending(env, requester?.id)) {
    throw new Error(`มีการ์ดขออนุมัติเยอะเกินโควตาในชั่วโมงนี้ (สูงสุด ${MAX_PENDING_PER_HOUR} ใบ/ชม. ต่อระบบ, ${MAX_PENDING_PER_USER_PER_HOUR} ใบ/ชม. ต่อผู้ใช้) — รวบรวมเรื่องแล้วเสนอใหม่ภายหลัง หรือใช้ call_meeting เสนอเป็นวาระประชุมแทน`);
  }
  const remindAt = new Date(Date.now() + REMIND_AFTER_HOURS * 36e5).toISOString();
  const row = await sb<Array<{ id?: number }>>(env, "POST", "agent_pending", {
    role, tool, args: args ?? {}, reason: String(reason ?? "").slice(0, 300), execute_after: remindAt,
    requester_user_id: requester?.id ? String(requester.id) : null,
    requester_name: requester?.name ? String(requester.name).slice(0, 64) : null,
  });
  const id = row?.[0]?.id;
  if (!id) throw new Error("สร้างคำขออนุมัติไม่สำเร็จ (Supabase)");

  const actionText = describeAction(tool, args);
  const requesterName = requester?.name
    ? `${requester.name}${requester.id ? ` (สมาชิก <@${requester.id}>)` : ""}`
    : requester?.id ? `สมาชิก <@${requester.id}>` : "";
  // ui.js เป็น JS (ยังไม่ได้ย้าย TS) — inferred type ของ embed ไม่มี fields จึง cast แบบกว้างที่จุดเดียวนี้
  const card = approvalCard({ id, role, actionText, reason, requesterName, sourceLabel, createdAt: new Date().toISOString() }) as {
    embeds: Array<{ fields?: Array<{ name: string; value: string; inline: boolean }> }>;
    components: unknown;
  };
  if (sourceLabel && card.embeds[0]?.fields) card.embeds[0].fields.push({ name: "ที่มา", value: String(sourceLabel).slice(0, 200), inline: false });

  const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
  if (cfg.staff_channel_id) {
    const sent = await sendComponent(env, cfg.staff_channel_id as string, { content: "", components: card.components, embeds: card.embeds }, `approval #${id}`)
      .catch((e: Error) => (console.error("approval card failed:", e.message), null));
    // จำ message id ของการ์ดไว้ — ใช้ล็อคปุ่มตอนตัดสินผ่านคำสั่ง /approve /veto
    if (sent?.id) await sb(env, "PATCH", `agent_pending?id=eq.${id}`, { card_message_id: String(sent.id) }, "return=minimal").catch(() => {});
  } else if (env.DISCORD_WEBHOOK_URL) {
    await fetch(env.DISCORD_WEBHOOK_URL as string, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ORDIVERITH C-Suite", content: pendingNotice({ id, role, tool, args, sourceLabel }).slice(0, 1900) }),
    }).catch(() => {});
  }
  return { id, remindAt };
}

// ล็อคการ์ดคำขอในช่อง staff (ใช้เมื่อตัดสินผ่านคำสั่ง /approve /veto — ไม่ได้กดปุ่มบนการ์ด)
async function lockPendingCard(env: Env, pendingRow: PendingRow, { decision, byName, detail }: { decision: string; byName: string; detail?: string }) {
  if (!pendingRow?.card_message_id) return;
  const cfg = await getConfig(env).catch(() => ({} as ConfigMap));
  if (!cfg.staff_channel_id) return;
  const card = decidedApprovalCard({
    id: pendingRow.id, role: pendingRow.role,
    actionText: describeAction(pendingRow.tool, pendingRow.args),
    decision, byName, detail,
  });
  await dc(env, "PATCH", `/channels/${cfg.staff_channel_id}/messages/${pendingRow.card_message_id}`, {
    content: "", embeds: card.embeds, components: card.components,
  }, `approval #${pendingRow.id} ปิดการ์ด`).catch((e: Error) => console.error("lock card failed:", e.message));
}

// แปลงแถว agent_pending เป็นข้อความอ่านง่าย (ใช้ใน /actions)
function describePendingRow(r: PendingRow) {
  const created = Number.isFinite(Date.parse(r.created_at ?? "")) ? `<t:${Math.floor(Date.parse(r.created_at ?? "") / 1e3)}:R>` : "-";
  const who = r.requester_name ? ` · ผู้ร้องขอ: ${r.requester_name}` : "";
  return `#${r.id} **${String(r.role).toUpperCase()}** — ${describeAction(r.tool, r.args)}${who} · รออนุมัติจาก owner (ขอเมื่อ ${created}) — ระบบไม่ทำอัตโนมัติ กดปุ่มในการ์ด หรือ \`/approve\` / \`/veto\``;
}

export { REMIND_AFTER_HOURS, createPending, approvalButtons, pendingNotice, describePendingRow, lockPendingCard };
