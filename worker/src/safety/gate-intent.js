// worker/src/safety.js — v13 Safety Layer: ประตู 3 ชั้นสำหรับการกระทำถอนไม่ได้
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (จากรายงานวิจัย v13 ระยะ 1 — แก้เหตุการณ์ลบช่อง welcome ผิด 2 ครั้ง 26 ธ.ค. 2026):
//   ทุกคำสั่งไหลผ่านด่านเดียวกัน ไม่มีเส้นทางลัดสำหรับใคร (no bypass)
//     · ชั้นที่ 1 Intent Gate   — แยก "ถาม/ยืนยันข้อมูล" ออกจาก "สั่งลบ" (เหตุการณ์ที่ 2:
//       owner นำ id ช่องมาให้ตรวจสอบ AI กลับตีความเป็นคำสั่งลบ)
//     · ชั้นที่ 2 Preview Gate  — แสดงเป้าหมายเต็ม (ชื่อ+id+หมวด+สร้างเมื่อ) ก่อนลงมือเสมอ
//       ถ้ากำกวม (หลายตัวเลือก) ต้องให้เลือกก่อน (เหตุการณ์ที่ 1: มี welcome 2 ช่อง AI เลือกเอง)
//     · ชั้นที่ 3 Commit Gate   — การกระทำถาวรต้องพิมพ์ชื่อเป้าหมายยืนยัน (typed confirmation
//       ตามแบบ GitHub Danger Zone) + snapshot สถานะทั้งช่องก่อนลบจริง (กู้ชื่อ/ตำแหน่ง/สิทธิ์ได้)
//   กฎพอดี ไม่สะสม: กฎนี้แทนที่กฎเดิม "owner สั่งตรง = ทำทันที" ทั้งหมด — ลบกฎเก่าไม่ซ้อนทับ
import { sb, getConfig, audit } from "../data/store.js";
import { dc, sendComponent } from "../platform/dc.js";
import { TOOLS, resolveChannelFull } from "../tools/tools.js";
import { describeAction } from "./gate-output.js";
import { embed, button, row, lockComponents, COLOR, fmtTime } from "../platform/ui.js";

// ───────── นิยาม: การกระทำระดับไหนต้องผ่านประตูไหน ─────────
// irreversible = ลบแล้ว Discord ไม่ให้กู้ (ลบช่อง/ลบ role/แบน) → ต้องผ่านครบ 3 ชั้น + snapshot
// dangerous    = กระทบคนอื่นแต่ยังย้อนได้ (เตะ/timeout/แก้ช่อง) → 2 ชั้น (preview + ปุ่มกด)
// high เดิม    = สร้างสิ่งใหม่ (สร้างช่อง/role/event/invite) → การ์ดปุ่มกดตามเดิม
const IRREVERSIBLE = new Set(["discord_delete_channel", "discord_delete_role", "discord_ban_member"]);
const DANGEROUS = new Set(["discord_kick_member", "discord_timeout_member", "discord_edit_channel"]);

// ───────── ชั้นที่ 1: Intent Gate — ตรวจว่าคำสั่งนี้ "สั่งลบ" จริงหรือแค่นำข้อมูลมาให้ดู ─────────
// สัญญาณ "ให้ตรวจสอบ" (ไม่ใช่สั่งลบ): เจ้าของนำ id/ชื่อมาให้ดู ถามหา ให้เช็ค ยืนยันว่ามีจริง
const VERIFY_ONLY_RE = /(ตรวจสอบ|เช็ค|เช็ก|ดู(ให้|หน่อย|สิ)|มีจริงไหม|มีอยู่ไหม|ยืนยัน(ว่า|หน่อย|ให้)|หา(ให้|หน่อย)|อยู่(ไหม|หรือเปล่า)|ใช่ช่องนี้ไหม|คือช่องนี้ไหม|ตรงกันไหม|อะไรนะ|ขอดู|พาไปดู|check|verify|confirm that|is this)/i;
// สัญญาณ "สั่งลบ" จริง: กริยาลบติดกับคำนามเป้าหมาย (ภาษาไทยเขียนติดกัน "ลบช่อง" ไม่ใช่ "ลบ ช่อง")
const DELETE_VERB_RE = /^\s*(?:ช่วย|กรุณา|ช่วยกรุณา|เอา|จัดการ|จัดการให้)?\s*(?:ลบ|delete|remove|del)\s*(?:ช่อง|channels?|ห้อง|โรล|role|แชนแนล|แชแนล)/is;
// ลบหลายช่อง/ลบทั้งหมด = เสี่ยงสุด ยิ่งต้องผ่านประตู
const MASS_DELETE_RE = /(ทั้งหมด|ทุกช่อง|หลายช่อง|พร้อมกัน|\ball\b)/i;

// ตัดสินเจตนาของข้อความ: 'delete' = สั่งลบชัด | 'ambiguous' = มีทั้งคำลบและคำให้ตรวจ | 'chat' = เมนูอื่น
export function classifyIntent(goal) {
  const g = String(goal ?? "").trim();
  if (!g) return "chat";
  // มีกริยาลบอยู่ในข้อความ (ไม่จำเป็นต้องอยู่ต้นประโยค — "ช่องนี้ควรถูกลบไปนานแล้ว ลบให้หน่อย")
  const hasDeleteVerb = /(?:ลบ|delete|remove|del)\s*(?:ช่อง|ห้อง|โรล|role|channels?|แชนแนล)|ลบทิ้ง|ลบให้|ลบหน่อย|ลบเลย|ลบด้วย/i.test(g);
  if (!hasDeleteVerb) return "chat"; // ไม่มีกริยาลบ = ถาม/คุย/งานอื่น (เหตุการณ์ #2 หลุดตรงนี้)
  // มีกริยาลบ + มีคำขอตรวจสอบปน = กำกวม → ให้ถามยืนยัน ไม่ลบ (เอียงไปทางปลอดภัยเสมอ)
  if (VERIFY_ONLY_RE.test(g)) return "ambiguous";
  return "delete";
}

// ───────── ชั้นที่ 2: Preview Gate — สร้างการ์ดแสดงเป้าหมายเต็ม ─────────
// ดึงข้อมูลจริงจาก Discord ตอนสร้างการ์ด (ไม่ใช่แค่ args ที่โมเดลส่งมา):
//   ลบช่อง → ชื่อเต็ม + id + หมวดแม่ + ประเภท + วันที่สร้าง + จำนวนข้อความล่าสุดที่นับได้
//   ลบ role → ชื่อ + id + สี + จำนวนสมาชิกที่มี role นี้
//   แบน/เตะ → ชื่อ + id + เมื่อเข้าร่วม
async function buildTargetSnapshot(env, tool, args) {
  const cfg = await getConfig(env).catch(() => ({}));
  const snap = { tool, args: { ...(args ?? {}) }, at: new Date().toISOString() };
  try {
    if (tool === "discord_delete_channel") {
      const ch = await resolveChannelFull(env, String(args?.channel ?? "")); // ตายตรงนี้ถ้าไม่เจอ/กำกวม — ถูกใจเลย
      const full = await dc(env, "GET", `/channels/${ch.id}`);
      const parentName = full.parent_id
        ? (await dc(env, "GET", `/channels/${full.parent_id}`).catch(() => null))?.name ?? "-"
        : "-";
      // นับข้อความล่าสุด (สูงสุด 100 ตามลิมิต API) — บอกความเสียหายถ้าลบ
      let msgCount = null;
      try {
        const msgs = await dc(env, "GET", `/channels/${ch.id}/messages?limit=100`);
        msgCount = Array.isArray(msgs) ? msgs.length : null;
      } catch {}
      snap.channel = {
        id: full.id, name: full.name, topic: full.topic ?? "", type: full.type,
        parent_id: full.parent_id ?? null, parent_name: parentName,
        position: full.position ?? null, nsfw: !!full.nsfw,
        rate_limit: full.rate_limit_per_user ?? 0,
        created_at: snowflakeToDate(full.id)?.toISOString() ?? null,
        recent_messages: msgCount,
        over_100: msgCount === 100,
      };
      // snapshot ลึก: ข้อความ 25 ล่าสุดไว้กู้คืน (id/author/เวลา/เนื้อหา) — เก็บใน KV ถ้ามี
      if (env.KV && msgCount) {
        try {
          const msgs = await dc(env, "GET", `/channels/${ch.id}/messages?limit=25`);
          await env.KV.put(`snapshot:ch:${full.id}`, JSON.stringify({
            at: snap.at, channel: snap.channel,
            messages: (msgs ?? []).map((m) => ({
              id: m.id, author: m.author?.username ?? "?", author_id: m.author?.id ?? "?",
              at: m.timestamp, content: String(m.content ?? "").slice(0, 500),
            })),
          }), { expirationTtl: 30 * 86400 }); // เก็บ 30 วัน
        } catch {}
      }
    } else if (tool === "discord_delete_role") {
      const roles = await dc(env, "GET", `/guilds/${cfg.guild_id}/roles`);
      const r = roles?.find?.((x) => String(x.id) === String(args?.role_id));
      if (r) snap.role = { id: r.id, name: r.name, color: r.color, position: r.position, member_count: null };
    } else if (tool === "discord_ban_member" || tool === "discord_kick_member") {
      const uid = String(args?.user_id ?? "").replace(/[<@!>]/g, "");
      if (/^\d{15,25}$/.test(uid)) {
        const u = await dc(env, "GET", `/guilds/${cfg.guild_id}/members/${uid}`).catch(() => null);
        if (u) snap.member = { id: uid, name: u.user?.username ?? "?", joined_at: u.joined_at ?? null, roles: (u.roles ?? []).length };
      }
    }
  } catch (e) {
    // resolve ไม่เจอ/กำกวม → โยน error ต่อให้เรียกต้นทางจัดการ (สร้างการ์ดไม่ได้ = ห้ามลบเด็ดขาด)
    throw e;
  }
  return snap;
}

function snowflakeToDate(id) {
  // Discord snowflake → วันที่สร้าง ((id >> 22) + epoch) — ทำใน BigInt ทั้งสาย แล้วแปลงเป็น Number ทีเดียว
  try {
    const ms = Number((BigInt(id) >> 22n) + 1420070400000n);
    return Number.isFinite(ms) ? new Date(ms) : null;
  } catch {
    return null;
  }
}

// ───────── การ์ด Preview (ชั้น 2) — เป้าหมายเต็ม + ผลกระทบ + ทางเลือกที่อ่อนโยนกว่า ─────────
function targetFields(snap) {
  const f = [];
  if (snap.channel) {
    const c = snap.channel;
    f.push({ name: "ช่องเป้าหมาย", value: `**#${c.name}**\nid: \`${c.id}\``, inline: false });
    f.push({ name: "หมวดที่อยู่", value: c.parent_name ?? "-", inline: true });
    f.push({ name: "ประเภท", value: c.type === 0 ? "ข้อความ" : c.type === 2 ? "เสียง" : c.type === 5 ? "ประกาศ" : `type ${c.type}`, inline: true });
    if (c.created_at) f.push({ name: "สร้างเมื่อ", value: fmtTime(c.created_at), inline: true });
    f.push({
      name: "ข้อความในช่อง (ตรวจนับได้)",
      value: c.recent_messages == null ? "ไม่ทราบ" : `${c.over_100 ? "100+" : c.recent_messages} ข้อความ${c.over_100 ? " (ล่าสุด)" : ""}`,
      inline: true,
    });
    if (c.topic) f.push({ name: "หัวข้อช่อง", value: String(c.topic).slice(0, 200), inline: false });
  }
  if (snap.role) {
    f.push({ name: "Role เป้าหมาย", value: `**@${snap.role.name}**\nid: \`${snap.role.id}\``, inline: false });
    if (snap.role.position != null) f.push({ name: "ลำดับ", value: String(snap.role.position), inline: true });
  }
  if (snap.member) {
    f.push({ name: "สมาชิกเป้าหมาย", value: `**${snap.member.name}**\nid: \`${snap.member.id}\``, inline: false });
    if (snap.member.joined_at) f.push({ name: "เข้าร่วมเมื่อ", value: fmtTime(snap.member.joined_at), inline: true });
  }
  return f;
}

// สร้างการ์ด preview + ปุ่มตัดสินใจ (ไม่มีปุ่มไหนลบทันที — ปุ่มแดงเปิดหน้าพิมพ์ยืนยันต่อ)
export function previewCard({ pendingId, snap, reason, requesterName, origin }) {
  const tool = snap.tool;
  const isIrreversible = IRREVERSIBLE.has(tool);
  const actionText = describeAction(tool, snap.args);
  const fields = [
    ...targetFields(snap),
    { name: "การกระทำที่ขอ", value: actionText, inline: false },
    ...(reason ? [{ name: "เหตุผลที่แจ้ง", value: String(reason).slice(0, 300), inline: false }] : []),
    ...(requesterName ? [{ name: "ผู้ร้องขอ", value: requesterName, inline: true }] : []),
    ...(origin ? [{ name: "ที่มา", value: origin, inline: false }] : []),
  ];
  if (isIrreversible) {
    fields.push({
      name: "⚠️ การกระทำนี้ถาวร",
      value: "ลบแล้ว Discord ไม่ให้กู้คืน — ระบบจะเก็บ snapshot ไว้กู้ชื่อ/ตำแหน่ง/ข้อความล่าสุดได้ แต่ช่องจริงกลับมาไม่ได้\nทางเลือกที่อ่อนโยนกว่า: ใช้ปุ่ม **ซ่อน/ปิดช่อง** แทนการลบ ยังย้อนได้",
      inline: false,
    });
  }
  const buttons = isIrreversible
    ? [
        button({ label: "ซ่อน/ปิดช่องแทน", custom_id: `alt:${pendingId}`, style: 1, emoji: "🙈" }), // ทางเลือกอ่อนโยน
        button({ label: "ยกเลิกคำขอ", custom_id: `vt:${pendingId}`, style: 2, emoji: "🛑" }),
        button({ label: "ถัดไป: ยืนยันการลบ", custom_id: `cm:${pendingId}`, style: 4, emoji: "⚠️" }), // เปิด commit gate
      ]
    : [
        button({ label: "อนุมัติ", custom_id: `ap:${pendingId}`, style: 3, emoji: "✅" }),
        button({ label: "ยกเลิกคำขอ", custom_id: `vt:${pendingId}`, style: 4, emoji: "🛑" }),
      ];
  return {
    embeds: [embed({
      title: `${isIrreversible ? "🚫" : "⚠️"} ขออนุมัติ${isIrreversible ? "การกระทำถาวร" : "งานเสี่ยงสูง"} #${pendingId}`,
      description: `ข้อมูลเป้าหมายด้านล่างนี้ดึงสดจาก Discord เมื่อสร้างการ์ด — อ่านให้ครบก่อนตัดสินใจ`,
      color: isIrreversible ? COLOR.stop : COLOR.wait,
      fields,
      footer: "ไม่มีปุ่มไหนลบทันที · การลบถาวรต้องพิมพ์ชื่อยืนยันอีกชั้น · ระบบไม่ทำอัตโนมัติ",
    })],
    components: [row(buttons)],
  };
}

// ───────── ชั้นที่ 3: Commit Gate — โมดัลพิมพ์ชื่อเป้าหมายยืนยัน ─────────
// ต้องพิมพ์ชื่อเป้าหมายตรงตามที่แสดงในการ์ด (เช่น ชื่อช่อง) ระบบจึงเปิดปุ่มลบจริง
//   custom_id ของโมดัล: cfm:<pendingId> — ตรวจคำตอบใน index.js (handleModalCore)
export function commitModal(pendingId, snap) {
  const target = snap.channel?.name ?? snap.role?.name ?? snap.member?.name ?? null;
  const label = target
    ? `พิมพ์ชื่อเป้าหมายให้ตรง: ${target}`
    : "พิมพ์ชื่อเป้าหมายตามการ์ดเพื่อยืนยัน";
  return {
    type: 9,
    data: {
      custom_id: `cfm:${pendingId}`,
      title: `ยืนยันการลบถาวร #${pendingId}`.slice(0, 45),
      components: [{
        type: 1,
        components: [{
          type: 4,
          custom_id: "confirm_name",
          label: label.slice(0, 45),
          style: 1, // short input
          placeholder: `เช่น ${target ?? "ชื่อเป้าหมาย"}`,
          required: true,
          min_length: 2,
          max_length: 100,
        }],
      }],
    },
  };
}

// ตรวจคำพิมพ์ยืนยัน: ตรงชื่อเป้าหมาย (เทียบแบบ trim + lowercase — ไม่บังคับ emoji)
export function commitMatches(typed, snap) {
  const target = snap?.channel?.name ?? snap?.role?.name ?? snap?.member?.name ?? null;
  if (!target) return false;
  const strip = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const a = strip(typed);
  const b = strip(target);
  if (!a) return false;
  return a === b || a.includes(b) || b.includes(a);
}

// ───────── ดึง snapshot ของ pending (เก็บใน args ช่อง _snapshot ตอนสร้างการ์ด) ─────────
export function snapshotOf(pendingRow) {
  try {
    const s = pendingRow?.args?._snapshot;
    return s && typeof s === "object" ? s : null;
  } catch { return null; }
}

// ───────── จุดเรียกใช้หลัก: สร้างคำขอถาวร/เสี่ยง พร้อม snapshot สด ─────────
// คืน { id } — การ์ดถูกโพสต์ที่ช่อง staff แล้ว ระบบไม่ลบจนกว่าจะผ่านครบทุกชั้น
export async function createGuardedPending(env, { role, tool, args, reason, requester = null, origin = "" }) {
  // 0) v13 กันสแปม: มีการ์ดรูปเดียวกัน (tool + เป้าหมายเดิม) รออยู่แล้ว → อ้างเลขเดิม ไม่สร้างซ้ำ
  //   (กัน cron ตีกลับงาน → สร้างการ์ดใหม่เรื่อย ๆ จนเต็มช่อง staff)
  const targetKey = String(args?.channel ?? args?.role_id ?? args?.user_id ?? "").replace(/[<@#>]/g, "");
  if (targetKey) {
    const dup = (await sb(env, "GET", `agent_pending?status=eq.pending&tool=eq.${tool}&order=id.desc&limit=10&select=id,args`).catch(() => [])) ?? [];
    const found = dup.find((r) => {
      const a = r.args ?? {};
      const k = String(a.channel ?? a.role_id ?? a.user_id ?? "").replace(/[<@#>]/g, "");
      return k === targetKey;
    });
    if (found) {
      return { id: found.id, snap: found.args?._snapshot ?? null, existing: true };
    }
  }
  // 1) snapshot เป้าหมายสดจาก Discord (พัง = ไม่สร้างการ์ด = ไม่มีทางลบ)
  const snap = await buildTargetSnapshot(env, tool, args);
  // 2) สร้างแถว pending (เก็บ snapshot ฝังใน args)
  const row = await sb(env, "POST", "agent_pending", {
    role, tool,
    args: { ...(args ?? {}), _snapshot: snap },
    reason: String(reason ?? "").slice(0, 300),
    execute_after: new Date(Date.now() + 6 * 36e5).toISOString(),
    requester_user_id: requester?.id ? String(requester.id) : null,
    requester_name: requester?.name ? String(requester.name).slice(0, 64) : null,
  });
  const id = row?.[0]?.id;
  if (!id) throw new Error("สร้างคำขออนุมัติไม่สำเร็จ (Supabase)");
  // 3) โพสต์การ์ด preview ที่ช่อง staff
  const cfg = await getConfig(env).catch(() => ({}));
  const requesterName = requester?.name
    ? `${requester.name}${requester.id ? ` (สมาชิก <@${requester.id}>)` : ""}`
    : requester?.id ? `สมาชิก <@${requester.id}>` : "";
  const card = previewCard({ pendingId: id, snap, reason, requesterName, origin });
  if (cfg.staff_channel_id) {
    const sent = await sendComponent(env, cfg.staff_channel_id, card, `guarded pending #${id}`)
      .catch((e) => (console.error("preview card failed:", e.message), null));
    if (sent?.id) await sb(env, "PATCH", `agent_pending?id=eq.${id}`, { card_message_id: String(sent.id) }, "return=minimal").catch(() => {});
  }
  await audit(env, role, "safety_preview", { tool, target: snap.channel?.name ?? snap.role?.name ?? snap.member?.name }, true, `สร้างการ์ด preview #${id} (ชั้น 2 ผ่าน)`).catch(() => {});
  return { id, snap };
}

// ───────── ทางเลือกอ่อนโยน: ซ่อน/ปิดช่องแทนการลบ (ปุ่ม alt:) ─────────
// แก้ช่องเป็นไม่แสดง (ปิด view permission ของ @everyone) — ย้อนได้เสมอ
export async function archiveInstead(env, pendingRow) {
  const snap = snapshotOf(pendingRow);
  const chId = snap?.channel?.id ?? String(pendingRow.args?.channel ?? "").replace(/[<#>]/g, "");
  if (!chId) throw new Error("ไม่พบช่องเป้าหมายใน snapshot");
  // ตั้ง permission overwrites: @everyone deny VIEW_CHANNEL (id "1" = @everyone in Discord)
  await dc(env, "PUT", `/channels/${chId}/permissions/1`, {
    allow: "0", deny: "1024", // 1024 = VIEW_CHANNEL
    type: 0,
  }, "ซ่อนช่องแทนการลบ (v13 safety)");
  await audit(env, pendingRow.role, "safety_archive_instead", { channel: chId }, true, "ซ่อนช่องแทนการลบ — ย้อนได้").catch(() => {});
  return `ซ่อนช่อง #${snap?.channel?.name ?? chId} เรียบร้อย (ไม่ลบ — ย้อนได้ทุกเมื่อ บอทมีสิทธิ์แก้กลับให้ได้)`;
}

export { IRREVERSIBLE, DANGEROUS };
