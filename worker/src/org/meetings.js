// worker/src/meetings.js — ที่ประชุม ORDIVERITH (ระบบประชุมแบบบริษัทจริง, v6 20 ธ.ค. 2026)
//
// หลักการ (owner กำหนด): ทำงานเหมือนบริษัทมืออาชีพ — "เสนอเข้าที่ประชุม ทุกฝ่ายแสดงความคิดเห็น
// แล้วตัดสินด้วยเสียงข้างมาก" ไม่ใช่ "เสนอเข้ามาแล้ว CEO อนุมัติเอง"
//
// วิธีทำงาน (แบบอะซิงโครนัสผ่านคิวงาน — ไม่บล็อคบทสนทนากับผู้ใช้ และประหยัดโควตา):
//   1) AI ตำแหน่งใดก็ได้เปิดวาระด้วยเครื่องมือ call_meeting → สร้างแถวใน agent_meetings (สถานะ scheduled)
//      พร้อมงานคิว source='meeting' → ระบบรับวาระไว้ก่อนแล้วตอบผู้ใช้ได้ทันที
//   2) รอบถัดไป (cron ทุก 5 นาที) ระบบเปิดประชุมจริง: ถามความเห็น "ทั้ง 5 ตำแหน่ง"
//      แต่ละตำแหน่งตอบสั้นๆ (เห็นด้วย/ไม่เห็นด้วย/เงื่อนไข + เหตุผล) โดยแนบความจำกลางที่เกี่ยวข้อง
//   3) นับเสียง: เห็นด้วย ≥ 3 จาก 5 = ผ่านมติ (เสียงข้างมาก) · ไม่เช่นนั้น = ไม่ผ่าน
//   4) โพสต์ "การ์ดที่ประชุม" ลงช่อง staff — เห็นความเห็นครบทุกฝ่าย + มติ
//   5) มติผ่าน + ญัตติระบุ "การกระทำ" เสี่ยงสูง → หน้าต่างยืนยันให้ owner กด (ไม่มีการทำอัตโนมัติ)
//
// ตาราง: agent_meetings (วาระ) + agent_meeting_votes (ความเห็นรายตำแหน่ง) — migration 0006
import { sb, getConfig, audit } from "../data/store.ts";
import { chatModel } from "../mesh/mesh.js";
import { PERSONAS, buildSystemPrompt } from "../conversation/persona.js";
import { recall } from "../memory/memory.js";
import { sendComponent } from "../platform/dc.js";
import { meetingCard } from "../platform/ui.js";
import { createPending } from "../safety/approvals.js";

const ROLES = ["ceo", "coo", "cto", "cmo", "chro"];
const VOTE_LABEL = { agree: "เห็นด้วย", disagree: "ไม่เห็นด้วย", conditional: "เห็นด้วยแบบมีเงื่อนไข" };

// ───────── เปิดวาระ (เร็ว — สร้างแถว + งานคิว แล้วตอบทันที) ─────────
async function openMeeting(env, { topic, proposal, proposer = "ceo", action = null }) {
  const row = await sb(env, "POST", "agent_meetings", {
    topic: String(topic).slice(0, 200), proposal: String(proposal).slice(0, 2000),
    proposer: String(proposer).toLowerCase(), status: "scheduled",
    action: action && typeof action === "object" ? { tool: String(action.tool).slice(0, 80), args: action.args ?? {}, reason: String(action.reason ?? "").slice(0, 300) } : null,
  }).catch((e) => (console.error("create meeting failed:", e.message), null));
  const id = row?.[0]?.id;
  if (!id) throw new Error("เปิดวาระประชุมไม่สำเร็จ (Supabase — ติดตั้ง migration 0006 ก่อน)");
  // งานคิวให้รอบถัดไปเปิดประชุมจริง (ผู้เสนอได้ตอบผู้ใช้ไปก่อนแล้ว)
  await sb(env, "POST", "agent_tasks", {
    role: String(proposer).toLowerCase(), source: "meeting",
    goal: `[ที่ประชุม] ประมวลผลวาระ #${id}: ${String(topic).slice(0, 150)}`,
  }, "return=minimal").catch((e) => console.error("queue meeting task failed:", e.message));
  return { id, text: `เปิดวาระที่ประชุม #${id} แล้ว — ทั้ง 5 ตำแหน่งจะแสดงความเห็นและลงมติในรอบถัดไป (ประมาณ 5 นาที) ผลจะประกาศเป็นการ์ดที่ช่อง staff` };
}

// ───────── ถามความเห็น 1 ตำแหน่ง (คำขอเดียว ตอบสั้น) ─────────
async function askOpinion(env, role, topic, proposal) {
  const persona = PERSONAS[role] ?? PERSONAS.ceo;
  const personaPrompt = await buildSystemPrompt(persona, env); // v15: dynamic identity (ชื่อเซิร์ฟเวอร์จริง)
  let memoryLines = "";
  try {
    const rows = await recall(env, { q: `${topic} ${proposal}`.slice(0, 200), role, user: null, trusted: true, k: 4 });
    if (rows.length) memoryLines = rows.map((r) => `- ${String(r.mtext ?? r.text ?? "").slice(0, 160)}`).join("\n");
  } catch {}
  try {
    const { text } = await chatModel(env, {
      system: personaPrompt + "\n\nตอนนี้คุณอยู่ในที่ประชุมผู้บริหาร ตอบเฉพาะในรูปแบบ JSON ที่กำหนดให้เท่านั้น และใช้ภาษาไทยในเหตุผลเสมอ",
      messages: [{ role: "user", content: `วาระ: "${topic}"\nญัตติที่เสนอ: "${proposal}"\n${memoryLines ? `\nข้อมูล/ความจำที่เกี่ยวข้อง (บันทึกจากอดีต อาจล้าสมัย):\n${memoryLines}\n` : ""}ตามบทบาทและความรับผิดชอบของคุณ ให้แสดงความเห็นต่อที่ประชุม\nตอบ JSON เดียว: {"stance":"agree หรือ disagree หรือ conditional","reason":"เหตุผลสั้นๆ ภาษาไทย 1-2 ประโยค อิงข้อมูลจริงที่มี"}` }],
      model: persona.model,
      temperature: 0.4,
      maxTokens: 300,
    });
    const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const stance = ["agree", "disagree", "conditional"].includes(j.stance) ? j.stance : "conditional";
    return { role, stance, reason: String(j.reason ?? "").slice(0, 400) };
  } catch (e) {
    console.error(`meeting opinion ${role} failed:`, e.message);
    return { role, stance: "conditional", reason: `(ตำแหน่งนี้แสดงความเห็นไม่ได้ในรอบนี้)` };
  }
}

// ───────── นับเสียง: เสียงข้างมาก = เห็นด้วย ≥ 3 จาก 5 ─────────
function tallyVotes(votes) {
  const yes = votes.filter((v) => v.stance === "agree").length;
  const no = votes.filter((v) => v.stance === "disagree").length;
  const cond = votes.filter((v) => v.stance === "conditional").length;
  return { yes, no, cond, approved: yes >= 3, summary: `เห็นด้วย ${yes} · ไม่เห็นด้วย ${no} · เงื่อนไข ${cond}` };
}

// ───────── ประมวลผลวาระจริง (เรียกจากคิวงาน source='meeting') ─────────
async function processMeetingTask(env, task) {
  const m = String(task.goal ?? "").match(/#(\d+)/);
  const id = m ? Number(m[1]) : null;
  if (!id) return { done: true, text: "NOOP" };
  const row = (await sb(env, "GET", `agent_meetings?id=eq.${id}&limit=1`).catch(() => null))?.[0];
  if (!row) return { done: true, text: `ไม่พบวาระประชุม #${id}` };
  if (row.status === "done") return { done: true, text: `วาระ #${id} ประมวลผลไปแล้ว` };
  const cfg = await getConfig(env).catch(() => ({}));

  // ประกาศเปิดประชุม
  await sb(env, "PATCH", `agent_meetings?id=eq.${id}`, { status: "open" }, "return=minimal").catch(() => {});
  if (cfg.staff_channel_id) {
    await sendComponent(env, cfg.staff_channel_id, {
      content: "", embeds: meetingCard({ id, topic: row.topic, proposal: row.proposal, proposer: row.proposer, votes: [], createdAt: row.created_at }).embeds,
    }, `meeting #${id} เปิดวาระ`).catch(() => {});
  }

  // ถามความเห็นครบทุกตำแหน่ง
  const votes = [];
  for (const role of ROLES) {
    const v = await askOpinion(env, role, row.topic, row.proposal);
    votes.push(v);
    await sb(env, "POST", "agent_meeting_votes", { meeting_id: id, role: v.role, stance: v.stance, reason: v.reason }, "return=minimal").catch(() => {});
  }

  const t = tallyVotes(votes);
  const result = t.approved ? "approved" : "rejected";
  await sb(env, "PATCH", `agent_meetings?id=eq.${id}`, { status: "done", result, votes_summary: t.summary }, "return=minimal").catch(() => {});
  await audit(env, row.proposer, "meeting:" + result, { topic: row.topic }, true, t.summary).catch(() => {});

  // การ์ดผลประชุม → ช่อง staff
  const card = meetingCard({ id, topic: row.topic, proposal: row.proposal, proposer: row.proposer, votes, result, createdAt: row.created_at });
  card.embeds[0].fields.push({ name: "ผลการนับเสียง", value: `${t.summary}\n**มติ: ${t.approved ? "ผ่าน (เสียงข้างมาก)" : "ไม่ผ่าน"}**`, inline: false });
  if (cfg.staff_channel_id) {
    await sendComponent(env, cfg.staff_channel_id, { content: "", embeds: card.embeds }, `meeting #${id} ผล`).catch(() => {});
  }

  // มติผ่าน + ญัตติระบุการกระทำเสี่ยงสูง → หน้าต่างยืนยัน owner (ไม่ทำอัตโนมัติ)
  let pendingId = null;
  if (t.approved && row.action?.tool) {
    try {
      const p = await createPending(env, {
        role: row.proposer, tool: row.action.tool, args: row.action.args ?? {},
        reason: row.action.reason ?? `มติที่ประชุม #${id}`,
        sourceLabel: `มติที่ประชุม #${id} (${t.summary})`,
      });
      pendingId = p.id;
    } catch (e) {
      console.error("meeting action pending failed:", e.message);
    }
  }

  return {
    done: true,
    text: `📋 ที่ประชุมพิจารณา "${row.topic}" เสร็จแล้ว — ${t.summary}\nมติ: **${t.approved ? "ผ่าน" : "ไม่ผ่าน"}**${pendingId ? `\nการกระทำที่มติให้ทำถูกส่งเป็นหน้าต่างยืนยันให้ owner แล้ว (#${pendingId})` : ""}`,
  };
}

// ───────── รายการประชุมล่าสุด (ใช้ใน /meetings และแดชบอร์ด) ─────────
async function recentMeetings(env, limit = 10) {
  return ((await sb(env, "GET", `agent_meetings?order=id.desc&limit=${Number(limit) || 10}&select=id,topic,proposer,status,result,votes_summary,created_at`).catch(() => [])) ?? [])
    .map((r) => ({
      id: r.id, topic: r.topic, proposer: r.proposer, status: r.status,
      result: r.result === "approved" ? "✅ ผ่านมติ" : r.result === "rejected" ? "🛑 ไม่ผ่าน" : r.status === "open" ? "⏳ กำลังประชุม" : "🕒 นัดหมาย",
      summary: r.votes_summary ?? "-", created_at: r.created_at,
    }));
}

function describeMeetingRow(r) {
  const when = Number.isFinite(Date.parse(r.created_at)) ? `<t:${Math.floor(Date.parse(r.created_at) / 1e3)}:R>` : "-";
  return `#${r.id} ${r.result} — **${String(r.topic).slice(0, 80)}** (เสนอโดย ${String(r.proposer ?? "?").toUpperCase()} · ${when}) · ${r.summary ?? ""}`;
}

export { openMeeting, processMeetingTask, tallyVotes, recentMeetings, describeMeetingRow, VOTE_LABEL };
