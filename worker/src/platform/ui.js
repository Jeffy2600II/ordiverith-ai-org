// worker/src/components.js — ระบบหน้าต่างอินเทอร์แอคทีฟของ Discord (v6, 20 ธ.ค. 2026)
//
// หลักการ (owner กำหนด): "ใช้สิ่งที่ Discord สร้างไว้ให้ให้เป็นประโยชน์ที่สุด"
//   · embed        — การ์ดมีแถบสี หัวข้อ ฟิลด์ ใช้ทำการ์ดทุกชนิด (เหมือนการ์ดยืนยันตัวตนในภาพตัวอย่าง)
//   · ปุ่มกด       — style เขียว=ยืนยัน แดง=ยกเลิก เทา=รอย เหลือง/น้ำเงิน=เชิญชวน
//   · select menu  — เมนูเลือกรายการ (ใช้เมื่อตัวเลือกเยอะ)
//   · ล็อคปุ่ม     — ทุกการ์ดที่มีปุ่ม ต้องล็อคทันทีที่มีการกด 1 ครั้ง กันกดซ้ำ/กดแข่งกัน
//   · ทุกข้อความที่ "ระบบ" สร้างเป็นภาษาไทยทั้งหมด (เซิร์ฟเวอร์ไทย ทีมไทย)
//
// รูปแบบ component ใช้แบบคลาสสิก (embed + action row) ซึ่งเสถียรและรองรับทุกไคลเอนต์
// (Components V2 ห้ามใช้ร่วมกับ embed — เลือกใช้แบบคลาสสิกที่ยืดหยุ่นกว่าสำหรับงานเรา)

export const COLOR = {
  info: 0x5865f2, // น้ำเงิน — ข้อมูลทั่วไป
  wait: 0xf0b232, // เหลืองอำพัน — รออนุมัติ/รอผล
  ok: 0x57f287,   // เขียว — สำเร็จ/อนุมัติแล้ว
  stop: 0xed4245, // แดง — ยกเลิก/ผิดพลาด
  meet: 0x9b59b6, // ม่วง — ที่ประชุม
};

// ───────── สร้าง component พื้นฐาน ─────────
// style: 1=น้ำเงิน 2=เทา 3=เขียว 4=แดง 5=ลิงก์
function button({ label, custom_id, style = 2, emoji, disabled = false, url }) {
  const b = { type: 2, style: url ? 5 : style, label: String(label).slice(0, 80), disabled: !!disabled };
  if (emoji) b.emoji = { name: String(emoji) };
  if (url) b.url = url;
  else b.custom_id = String(custom_id).slice(0, 100);
  return b;
}

function row(components) {
  return { type: 1, components: components.slice(0, 5) };
}

// เมนูเลือก (ใช้เมื่อมีตัวเลือก 6-25 รายการ)
function selectMenu({ custom_id, placeholder, options, disabled = false }) {
  return {
    type: 1,
    components: [{
      type: 3, custom_id: String(custom_id).slice(0, 100),
      placeholder: String(placeholder ?? "เลือกรายการ").slice(0, 100),
      disabled: !!disabled,
      options: options.slice(0, 25).map((o) => ({
        label: String(o.label).slice(0, 100),
        value: String(o.value).slice(0, 100),
        description: o.description ? String(o.description).slice(0, 100) : undefined,
        emoji: o.emoji ? { name: String(o.emoji) } : undefined,
      })),
    }],
  };
}

// ───────── ล็อคปุ่ม: หัวใจของ "กดเสร็จปั๊บต้องล็อค" ─────────
// ปิดทุกปุ่มในทุกแถว (ปุ่มลิงก์ไม่จำเป็นต้องล็อคก็ได้ แต่ล็อคหมดเพื่อความชัดเจน)
function lockComponents(components = []) {
  return (components ?? []).map((c) =>
    c.type === 1
      ? { ...c, components: (c.components ?? []).map((b) => (b.type === 2 || b.type === 3 ? { ...b, disabled: true } : b)) }
      : c
  );
}

// ───────── embed พื้นฐาน ─────────
function embed({ title, description, color = COLOR.info, fields = [], footer, timestamp = true }) {
  const e = { title: String(title ?? "").slice(0, 250) || undefined, color };
  if (description) e.description = String(description).slice(0, 3900);
  if (fields.length) {
    e.fields = fields.slice(0, 25).map((f) => ({ name: String(f.name ?? "-").slice(0, 250), value: String(f.value ?? "-").slice(0, 1000) || "-", inline: f.inline !== false }));
  }
  e.footer = { text: String(footer ?? "ORDIVERITH AI C-Suite").slice(0, 200) };
  if (timestamp) e.timestamp = new Date().toISOString();
  return e;
}

const fmtTime = (iso) => (Number.isFinite(Date.parse(iso)) ? `<t:${Math.floor(Date.parse(iso) / 1e3)}:R>` : "-");

// ───────── การ์ดขออนุมัติงานเสี่ยงสูง (หน้าต่างยืนยัน) ─────────
// ใช้ทั้งกรณี: AI ริเริ่มเอง / สมาชิกขอมา → ระบบส่งหน้าต่างนี้ให้ owner กดยืนยันเสมอ
// ไม่มีการถามเป็นข้อความเปล่าอีกต่อไป
// v10.1 ระยะ 1: ปุ่ม 2 → 5 แบบ — owner ไม่ได้มีแค่ "อนุมัติ/ยกเลิก" อีกต่อไป:
//   · อนุมัติครั้งนี้ (แบบเดิม) · อนุญาต 24 ชม. (ชั้น 1 สิทธิ์มีอายุ — งานรูปนี้ไม่ต้องขอใหม่)
//   · ✏️ แก้คำขอ (ชั้น 2 — โมดัลแก้ args ตรงจากการ์ด แล้วระบบทำตามที่แก้)
//   · 🛑 ปฏิเสธพร้อมเหตุผล (ชั้น 2 — เหตุผลวิ่งกลับไปให้ AI คิดใหม่ + จำไว้เทียบคำขอหน้า)
//   ปุ่มเกิน 5 ต่อแถว → จัด 2 แถว (Discord จำกัด 5 ปุ่ม/แถว, 5 แถว/การ์ด)
function approvalCard({ id, role, actionText, reason, requesterName, sourceLabel, createdAt }) {
  return {
    embeds: [embed({
      title: `⏳ ขออนุมัติงานเสี่ยงสูง #${id}`,
      description: `ทีม AI ตำแหน่ง **${String(role).toUpperCase()}** เห็นว่าควรลงมือสิ่งนี้ และกำลังรอการยืนยันจากเจ้าของเซิร์ฟเวอร์`,
      color: COLOR.wait,
      fields: [
        { name: "การกระทำที่ขออนุมัติ", value: actionText, inline: false },
        ...(reason ? [{ name: "เหตุผล", value: String(reason).slice(0, 500), inline: false }] : []),
        ...(requesterName ? [{ name: "ผู้ร้องขอ", value: requesterName, inline: true }] : []),
        { name: "ขอเมื่อ", value: fmtTime(createdAt ?? new Date().toISOString()), inline: true },
      ],
      footer: "กดปุ่มเพื่อตัดสินใจ · ปุ่มจะล็อคทันทีหลังกด · ระบบไม่ทำอัตโนมัติ",
    })],
    components: [
      row([
        button({ label: "อนุมัติครั้งนี้", custom_id: `ap:${id}`, style: 3, emoji: "✅" }),
        button({ label: "อนุญาต 24 ชม.", custom_id: `g24:${id}`, style: 3, emoji: "⏱️" }),
        button({ label: "แก้คำขอ", custom_id: `ed:${id}`, style: 1, emoji: "✏️" }),
        button({ label: "ปฏิเสธ + เหตุผล", custom_id: `dn:${id}`, style: 4, emoji: "💬" }),
        button({ label: "ยกเลิกคำขอ", custom_id: `vt:${id}`, style: 4, emoji: "🛑" }),
      ]),
    ],
  };
}

// การ์ดเดียวกันแต่ล็อคแล้ว + สถานะเปลี่ยน (ใช้ตอนกดปุ่ม/อนุมัติผ่านคำสั่ง)
function decidedApprovalCard({ id, role, actionText, decision, byName, detail }) {
  const ok = decision === "approved";
  // v10.1: การ์ดปฏิเสธพร้อมเหตุผล (denied) — ต่างจาก vetoed ตรงมีเหตุผลกลับไปให้ AI
  const titles = {
    approved: "✅ อนุมัติแล้ว",
    vetoed: "🛑 ยกเลิกแล้ว",
    denied: "💬 ปฏิเสธพร้อมเหตุผล — เหตุผลถูกส่งกลับให้ AI",
    granted: "⏱️ อนุญาตชั่วคราว 24 ชม.",
  };
  const colors = { approved: COLOR.ok, vetoed: COLOR.stop, denied: COLOR.stop, granted: COLOR.ok };
  return {
    embeds: [embed({
      title: `${titles[decision] ?? (ok ? "✅ อนุมัติแล้ว" : "🛑 ยกเลิกแล้ว")} — คำขอ #${id}`,
      description: `**${String(role).toUpperCase()}** เสนอ: ${actionText}`,
      color: colors[decision] ?? (ok ? COLOR.ok : COLOR.stop),
      fields: [
        { name: "การตัดสินใจ", value: `${titles[decision] ?? (ok ? "อนุมัติ" : "ยกเลิก")} โดย ${byName ?? "เจ้าของเซิร์ฟเวอร์"}`, inline: false },
        ...(detail ? [{ name: "ผลการลงมือ", value: String(detail).slice(0, 900), inline: false }] : []),
      ],
      footer: "ปุ่มถูกล็อคแล้ว — การ์ดนี้จบสถานะ",
    })],
    components: lockComponents(approvalCard({ id, role, actionText }).components),
  };
}

// การ์ด "กำลังลงมือ..." หลังกดอนุมัติ (ปุ่มล็อคทันที กันกดซ้ำระหว่างระบบทำงาน)
function workingApprovalCard({ id, role, actionText }) {
  const base = approvalCard({ id, role, actionText });
  return {
    embeds: [embed({
      title: `⚙️ กำลังลงมือตามคำขอ #${id}...`,
      description: `อนุมัติแล้ว — ระบบกำลังทำ: ${actionText}\nผลลัพธ์จะแสดงที่การ์ดนี้ในอีกไม่กี่วินาที`,
      color: COLOR.info,
      footer: "ปุ่มถูกล็อคแล้วระหว่างลงมือ",
    })],
    components: lockComponents(base.components),
  };
}

// ───────── การ์ดที่ประชุม ─────────
function meetingCard({ id, topic, proposal, proposer, votes = [], result, createdAt }) {
  const stanceIcon = { agree: "✅ เห็นด้วย", disagree: "❌ ไม่เห็นด้วย", conditional: "🤔 เห็นด้วยแบบมีเงื่อนไข" };
  const voteLines = votes.map((v) => `**${String(v.role).toUpperCase()}** — ${stanceIcon[v.stance] ?? v.stance}\n> ${String(v.reason ?? "").slice(0, 160)}`);
  const fields = [
    { name: "ญัตติที่เสนอ", value: String(proposal).slice(0, 900), inline: false },
    { name: "ผู้เสนอ", value: String(proposer).toUpperCase(), inline: true },
    { name: "เปิดประชุมเมื่อ", value: fmtTime(createdAt), inline: true },
  ];
  if (voteLines.length) fields.push({ name: `ความเห็นจากที่ประชุม (${votes.length}/5 ตำแหน่ง)`, value: voteLines.join("\n\n").slice(0, 1000), inline: false });
  let color = COLOR.meet;
  let title = `📋 ที่ประชุม ORDIVERITH — #${id} ${topic}`;
  if (result === "approved") { color = COLOR.ok; title = `✅ ที่ประชุมมีมติผ่าน — #${id} ${topic}`; }
  if (result === "rejected") { color = COLOR.stop; title = `🛑 ที่ประชุมไม่ผ่านมติ — #${id} ${topic}`; }
  return { embeds: [embed({ title: title.slice(0, 250), description: undefined, color, fields })] };
}

// ───────── การ์ดผลงาน/แจ้งทีม (แทนข้อความเปล่า) ─────────
function staffCard({ title, body, color = COLOR.info, fields = [] }) {
  return { embeds: [embed({ title, description: String(body).slice(0, 3500), color, fields })] };
}

export { button, row, selectMenu, lockComponents, embed, approvalCard, decidedApprovalCard, workingApprovalCard, meetingCard, staffCard, fmtTime };
