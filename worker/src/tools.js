// worker/src/tools.js — เครื่องมือของแต่ละตำแหน่ง (v8, 22 ธ.ค. 2026)
// เปลี่ยนแปลงสำคัญ v8 "AI คุมบอทโดยตรง":
//   · discord_api: เครื่องมือสากล — AI เรียก endpoint ไหนของ Discord ก็ได้ (method+path+body)
//     ครอบคลุมทุกกรณีที่เครื่องมือจำเพาะไม่ครบ (แก้สิทธิ์ช่อง, reaction, thread, emoji, webhook,
//     แก้ข้อความ, pin, forum post ฯลฯ) — มีแค่บัญชีดำ endpoint อันตราย + กั้นช่วง rate limit
//   · dm_user: ส่ง DM หาสมาชิกโดยตรง (แก้บัค CTO ตอบ owner ใน DM ไม่ได้)
//   · delegate ทำทันที: เรียก processTask ใน tool เลย ไม่รอ cron (เดิมรอ heartbeat นานถึง 2 ชม.)
//   · cf_get: ตรวจจับ placeholder CF_ACCOUNT_ID (your_account_id) → บอกวิธีแก้ชัดเจน
//   · ทุกเครื่องมือเดิมยังใช้ได้ครบ — discord_api คือ "ประตูเพิ่ม" ไม่ใช่การแทนที่
// เปลี่ยนแปลงสำคัญ v7:
//   · v7 ใหม่: propose_initiative / initiative_list / initiative_update — ระบบโครงการ "บริษัทขับเคลื่อนตัวเอง"
//     (เสนอ → อนุมัติ active → kick-off งานเข้าคิวอัตโนมัติ → รายงานความคืบหน้า → ปิดพร้อมสรุปผล)
//   · งานเสี่ยงสูงจาก "สมาชิกร้องขอ" ไม่ใช่ข้อผิดพลาดอีกต่อไป → ระบบส่ง "หน้าต่างยืนยัน" (ปุ่มกด) ให้ owner เสมอ
//   · notify_owner เป็นภาษาไทย + ห้ามใช้ขออนุมัติงานเสี่ยงสูง (ให้ระบบส่งการ์ดเอง)
//   · submit_request แก้ลูปตาย (ส่งไปทบทวนแบบทีมที่ใช้เครื่องมือได้จริง)
//   · v6: call_meeting (เสนอวาระที่ประชุม), broadcast_team (ช่องทางกลางภายใน)
import { dc, sendMessage, dmUser } from "./dc.js";
import { sb, getConfig, audit } from "./db.js";
import { remember, recall, memRpc } from "./memory.js";
import { createPending } from "./approval.js";
import { describeAction, safeText } from "./outguard.js";
import { openMeeting } from "./meetings.js";
import { proposeInitiative, updateInitiative, listInitiatives } from "./initiatives.js";
// v8: delegate ทำทันที — import processTask แบบ lazy (กัน circular import: agent.js → guard.js → tools.js → agent.js)
let processTaskFn = null;
async function runTaskNow(env, taskId, opts) {
  if (!processTaskFn) processTaskFn = (await import("./agent.js")).processTask;
  return processTaskFn(env, taskId, opts);
}

const ROLES = ["ceo", "coo", "cto", "cmo", "chro"];

const needArg = (a, k) => {
  if (a?.[k] === undefined || a?.[k] === null || a?.[k] === "") throw new Error(`ขาด argument: ${k}`);
  return a[k];
};

// v7.2: แปลงชื่อตำแหน่งหลายรูปแบบ (ไทย/อังกฤษ/พิมพ์เล่น) → role มาตรฐาน
// แก้บัค "มอบหมายงานไปให้ใครมันก็ไม่รู้": โมเดลพิมพ์ "ซีอีโอ"/"CEO"/"Ceo" แล้วเครื่องมือปฏิเสธ
const ROLE_ALIASES = {
  ceo: "ceo", ซีอีโอ: "ceo", "บอส": "ceo", ผู้บริหารสูงสุด: "ceo", เจ้านาย: "ceo",
  coo: "coo", ซีโอโอ: "coo", ปฏิบัติการ: "coo",
  cto: "cto", ซีทีโอ: "cto", เทค: "cto", เทคโนโลยี: "cto", ไอที: "cto",
  cmo: "cmo", ซีเอ็มโอ: "cmo", การตลาด: "cmo", มาร์เก็ตติ้ง: "cmo",
  chro: "chro", ซีเอชอาร์โอ: "chro", hr: "chro", ทรัพยากรบุคคล: "chro", ชุมชน: "chro",
};
function normalizeRole(raw) {
  const t = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (ROLE_ALIASES[t]) return ROLE_ALIASES[t];
  if (ROLES.includes(t)) return t;
  // ผ่านมาเป็นภาษาไทยที่มีคำอื่นปน (เช่น "ให้ cto ช่วย") — หา role ที่ฝังอยู่
  const m = t.match(/(ceo|coo|cto|cmo|chro)/);
  if (m) return m[1];
  for (const [alias, role] of Object.entries(ROLE_ALIASES)) {
    if (/[^a-z]/.test(alias) && t.includes(alias)) return role;
  }
  return null;
}

async function guildId(env) {
  const cfg = await getConfig(env);
  if (!cfg.guild_id) throw new Error("ยังไม่ได้ผูกกับเซิร์ฟเวอร์ Discord (บอทยังไม่ถูกเชิญ หรือ setup ยังไม่เสร็จ)");
  return cfg.guild_id;
}

// v7.2: ดึงบริบทงานต้นทาง (ความลึกโซ่ + ช่องที่ผู้ใช้รอคำตอบ) เพื่อส่งต่อให้งานลูก
async function taskCtx(env, taskId) {
  if (!taskId) return { depth: 0 };
  return (await sb(env, "GET", `agent_tasks?id=eq.${taskId}&select=depth,reply_channel_id,reply_message_id,user_id&limit=1`).catch(() => []))?.[0] ?? { depth: 0 };
}

// ───────── ค้นหาช่องแบบปลอดภัย (ตรวจสดจาก Discord ทุกครั้ง ไม่ใช้แคช) ─────────
// บทเรียนจากเหตุการณ์ "ขอลบ 🏆│referral-challenge แต่ระบบไปเลือก 🏂│referral-challenge" (21 ธ.ค. 2026):
//   · เดิม normalize ตัด emoji ทิ้ง ทำให้ช่องคนละตัวกลายเป็นชื่อเดียวกัน = ลบผิดช่องได้!
// กฎใหม่:
//   1) id → ตรวจว่ายังมีจริงในเซิร์ฟเวอร์
//   2) ชื่อตรงเป๊ะ (ไม่สนตัวพิมพ์) → ใช้ได้ (ซ้ำหลายช่อง = ให้ระบุ id)
//   3) ชื่อหลังตัด decoration ตรงกัน → ใช้ได้เฉพาะเมื่อผู้เรียกส่งชื่อหลักมาเอง (ไม่มี emoji/│ ฯลฯ)
//      และมีผลลัพธ์เดียวเท่านั้น — ถ้าผู้เรียกใส่ decoration มาเองแต่ไม่ตรงเป๊ะ = เป็นคนละช่อง ห้ามเลือกแทนเด็ดขาด
//   4) ไม่เจอ → error พร้อมรายชื่อช่องที่ใกล้เคียง + id เพื่อให้ AI แก้ตัวเองได้
const DECOR_RE = /[^0-9a-z\u0e00-\u0e7f-]/i; // อักขระนอกเหนือจาก อังกฤษ/ไทย/ตัวเลข/ขีด = decoration (emoji, │, ・ ฯลฯ)

function normChan(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2043\u2212]/g, "-")
    .replace(/[^0-9a-z\u0e00-\u0e7f-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function listChannels(env) {
  return (await dc(env, "GET", `/guilds/${await guildId(env)}/channels`)) ?? [];
}

const channelLabel = (c) => `#${c.name} (id: ${c.id})`;

function closeMatches(list, ref) {
  const n = normChan(ref);
  if (!n) return [];
  return list
    .map((c) => {
      const cn = normChan(c.name);
      if (!cn) return null;
      if (cn === n) return { c, s: 100 };
      if (cn.includes(n) || n.includes(cn)) return { c, s: 60 };
      return null;
    })
    .filter(Boolean)
    .sort((a, b) => b.s - a.s)
    .slice(0, 6)
    .map((x) => x.c);
}

async function resolveChannelFull(env, ref) {
  const raw = String(ref).replace(/[<#>]/g, "").trim();
  const list = await listChannels(env);

  // 1) id — ตรวจว่ายังมีจริง
  if (/^\d{15,25}$/.test(raw)) {
    const byId = list.find((c) => c.id === raw);
    if (byId) return { id: byId.id, name: byId.name };
    throw new Error(`ไม่พบช่อง id ${raw} (ตรวจสดจาก Discord แล้ว — อาจถูกลบไปก่อนหน้านี้ ใช้ discord_list_channels ดูรายชื่อล่าสุด อย่ายืนยันกับผู้ใช้ว่าไม่มีจนกว่าจะเห็นรายชื่อจริง)`);
  }

  // 2) ชื่อตรงเป๊ะ
  const exact = list.filter((c) => c.name.toLowerCase() === raw.toLowerCase());
  if (exact.length === 1) return { id: exact[0].id, name: exact[0].name };
  if (exact.length > 1) {
    throw new Error(`ชื่อ "${ref}" ตรงกับ ${exact.length} ช่อง — ระบุ id แทน: ${exact.map(channelLabel).join(" / ")}`);
  }

  // 3) ชื่อหลังตัด decoration — เฉพาะเมื่อผู้เรียกไม่ได้ใส่ decoration เอง และผลลัพธ์เดียว
  const n = normChan(raw);
  const eq = list.filter((c) => normChan(c.name) === n);
  const askedDecorated = DECOR_RE.test(raw.replace(/\s+/g, ""));
  if (!askedDecorated && n && eq.length === 1) return { id: eq[0].id, name: eq[0].name };

  // 4) ไม่เจอ/กำกวม — แนบตัวเลือกที่ใกล้เคียงเสมอ
  const near = closeMatches(list, raw);
  const hint = near.length
    ? `ช่องที่ชื่อใกล้เคียง (ตรวจสดแล้ว): ${near.map(channelLabel).join(" / ")}`
    : `เรียก discord_list_channels เพื่อดูรายชื่อช่องล่าสุดทั้งหมด แล้วระบุ id หรือชื่อเต็มที่ตรงเป๊ะ`;
  if (askedDecorated && eq.length) {
    throw new Error(`ไม่พบช่อง "${raw}" ตรงเป๊ะ — ช่องที่พบนี้ต่างจากที่ระบุ (สัญลักษณ์/อิโมจิไม่เหมือนกัน = คนละช่อง) ห้ามเลือกช่องอื่นแทนโดยอัตโนมัติ ${hint} ถ้าต้องการช่องใดช่องหนึ่งจริง ให้ระบุ id ของช่องนั้น`);
  }
  throw new Error(`ไม่พบช่อง: ${ref} — ${hint}`);
}

async function resolveChannel(env, ref) {
  return (await resolveChannelFull(env, ref)).id;
}

async function protectedSet(env) {
  const cfg = await getConfig(env);
  return new Set([cfg.staff_channel_id, cfg.owner_id, cfg.bot_id].filter(Boolean));
}

const CHAN_TYPES = { text: 0, voice: 2, category: 4, announcement: 5, forum: 15 };

const TOOLS = {
  // ───── Discord: อ่าน ─────
  discord_overview: {
    risk: "low", roles: ROLES,
    desc: "ดูภาพรวมเซิร์ฟเวอร์: จำนวนสมาชิก ช่อง หมวด role (ใช้ก่อนแก้ไขอะไรเสมอ)",
    args: {},
    async run(env) {
      const gid = await guildId(env);
      const [g, chs, roles] = await Promise.all([
        dc(env, "GET", `/guilds/${gid}?with_counts=true`),
        dc(env, "GET", `/guilds/${gid}/channels`),
        dc(env, "GET", `/guilds/${gid}/roles`),
      ]);
      const cats = Object.fromEntries(chs.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
      return JSON.stringify({
        name: g.name,
        members: g.approximate_member_count,
        online: g.approximate_presence_count,
        channels: chs.map((c) => `${c.id}|${c.name}|t${c.type}|${cats[c.parent_id] ?? "-"}`),
        roles: roles.map((r) => `${r.id}|${r.name}`),
      });
    },
  },
  discord_list_channels: {
    risk: "low", roles: ROLES, memberSafe: true,
    desc: "ดูรายชื่อช่องล่าสุดแบบสดจาก Discord — ใช้ทุกครั้งที่เครื่องมืออื่นบอก 'ไม่พบช่อง' หรือเมื่อผู้ใช้ยืนยันว่าช่องมีอยู่จริง ก่อนจะไปยืนยันอะไรกับผู้ใช้ (ห้ามบอกผู้ใช้ว่า 'ไม่มีในระบบ' โดยไม่ได้เช็กรายชื่อสดก่อน)",
    args: { query: "(ถ้ามี) กรองเฉพาะช่องที่ชื่อเกี่ยวกับคำนี้" },
    async run(env, a) {
      const list = await listChannels(env);
      const q = normChan(a.query ?? "");
      const hits = (q ? list.filter((c) => normChan(c.name).includes(q)) : list).slice(0, 60);
      if (!hits.length) {
        return q
          ? `ไม่พบช่องที่ชื่อเกี่ยวกับ "${a.query}" — ทั้งเซิร์ฟเวอร์มี ${list.length} ช่อง (เรียกโดยไม่ใส่ query เพื่อดูทั้งหมด)`
          : "เซิร์ฟเวอร์นี้ยังไม่มีช่อง";
      }
      const cats = Object.fromEntries(list.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
      return `ช่องที่พบ ${hits.length}/${list.length} รายการ (สดจาก Discord เมื่อครู่):\n` + hits.map((c) => `- id ${c.id} | ${c.name} | ${c.type === 4 ? "หมวด" : `หมวด: ${cats[c.parent_id] ?? "-"}`}`).join("\n");
    },
  },

  // ───── Discord: พูด/สร้าง ─────
  discord_send_message: {
    risk: "low", roles: ROLES,
    desc: "ส่งข้อความเข้าช่อง (ไม่ ping @everyone)",
    args: { channel: "id หรือชื่อช่อง", content: "ข้อความ" },
    async run(env, a, ctx) {
      const ch = await resolveChannelFull(env, needArg(a, "channel"));
      await sendMessage(env, ch.id, needArg(a, "content"), `${ctx.role} agent`);
      return `ส่งแล้ว (${channelLabel(ch)})`;
    },
  },
  discord_create_channel: {
    risk: "low", roles: ["ceo", "coo", "cto", "cmo"],
    desc: "สร้างช่อง/หมวด (type: text|voice|category|announcement|forum, private=true จำกัดเฉพาะทีมงาน)",
    args: { name: "ชื่อช่อง", type: "text", parent_id: "(ถ้ามี) id หมวด", topic: "(ถ้ามี)", private: "true/false" },
    async run(env, a, ctx) {
      const gid = await guildId(env);
      const cfg = await getConfig(env);
      const body = { name: String(needArg(a, "name")).slice(0, 90), type: CHAN_TYPES[a.type ?? "text"] ?? 0 };
      if (a.parent_id) body.parent_id = a.parent_id;
      if (a.topic) body.topic = String(a.topic).slice(0, 1000);
      if (a.private === true || a.private === "true") {
        body.permission_overwrites = [
          { id: gid, type: 0, deny: "1024" },
          ...[cfg.owner_id, cfg.bot_id].filter(Boolean).map((id) => ({ id, type: 1, allow: "68608" })),
        ];
      }
      const ch = await dc(env, "POST", `/guilds/${gid}/channels`, body, `${ctx.role} agent: สร้างช่อง`);
      return `สร้างแล้ว id=${ch.id} name=${ch.name}`;
    },
  },
  discord_edit_channel: {
    risk: "low", roles: ["ceo", "coo", "cto"],
    desc: "แก้ชื่อ/หัวข้อ/หมวดของช่อง",
    args: { channel: "id หรือชื่อ", name: "(ถ้ามี)", topic: "(ถ้ามี)", parent_id: "(ถ้ามี)" },
    async run(env, a, ctx) {
      const ch = await resolveChannelFull(env, needArg(a, "channel"));
      if ((await protectedSet(env)).has(ch.id)) throw new Error("ช่องนี้เป็นช่องที่ระบบป้องกันไว้");
      const body = {};
      for (const k of ["name", "topic", "parent_id"]) if (a[k]) body[k] = a[k];
      await dc(env, "PATCH", `/channels/${ch.id}`, body, `${ctx.role} agent: แก้ช่อง`);
      return `แก้ไขแล้ว (${channelLabel(ch)})`;
    },
  },
  discord_create_role: {
    risk: "low", roles: ["ceo", "coo", "cto", "chro"],
    desc: "สร้าง role (ไม่มีสิทธิ์พิเศษ) พร้อมสีเลขฐานสิบ",
    args: { name: "ชื่อ", color: "(ถ้ามี) เลขสีฐานสิบ", hoist: "true/false", mentionable: "true/false" },
    async run(env, a, ctx) {
      const r = await dc(env, "POST", `/guilds/${await guildId(env)}/roles`, {
        name: String(needArg(a, "name")).slice(0, 90),
        color: Number(a.color) || 0,
        hoist: a.hoist === true || a.hoist === "true",
        mentionable: a.mentionable === true || a.mentionable === "true",
        permissions: "0",
      }, `${ctx.role} agent: สร้าง role`);
      return `สร้างแล้ว id=${r.id}`;
    },
  },
  discord_assign_role: {
    risk: "low", roles: ["ceo", "chro"],
    desc: "ให้ role กับสมาชิก",
    args: { user_id: "id สมาชิก", role_id: "id role" },
    async run(env, a, ctx) {
      await dc(env, "PUT", `/guilds/${await guildId(env)}/members/${needArg(a, "user_id")}/roles/${needArg(a, "role_id")}`, undefined, `${ctx.role} agent`);
      return "ให้ role แล้ว";
    },
  },
  discord_timeout_member: {
    risk: "low", roles: ["ceo", "chro"],
    desc: "พักสมาชิกชั่วคราว (timeout) เป็นนาที (1-1440) ย้อนกลับได้",
    args: { user_id: "id", minutes: "จำนวนนาที", reason: "เหตุผล" },
    async run(env, a, ctx) {
      const uid = String(needArg(a, "user_id"));
      if ((await protectedSet(env)).has(uid)) throw new Error("ไม่สามารถทำกับบัญชีที่ระบบป้องกันไว้");
      const min = Math.min(1440, Math.max(1, Number(a.minutes) || 10));
      await dc(env, "PATCH", `/guilds/${await guildId(env)}/members/${uid}`, {
        communication_disabled_until: new Date(Date.now() + min * 6e4).toISOString(),
      }, a.reason || `${ctx.role} agent`);
      return `timeout ${min} นาที`;
    },
  },
  discord_create_event: {
    risk: "low", roles: ["ceo", "coo", "cmo"],
    desc: "สร้างกิจกรรม (scheduled event) แบบภายนอก ต้องมีเวลาเริ่ม/จบ ISO 8601 ในอนาคต",
    args: { name: "ชื่อ", description: "รายละเอียด", start_time: "ISO", end_time: "ISO", location: "สถานที่/ช่อง" },
    async run(env, a, ctx) {
      const ev = await dc(env, "POST", `/guilds/${await guildId(env)}/scheduled-events`, {
        name: String(needArg(a, "name")).slice(0, 100),
        description: String(a.description ?? "").slice(0, 900),
        scheduled_start_time: needArg(a, "start_time"),
        scheduled_end_time: needArg(a, "end_time"),
        privacy_level: 2,
        entity_type: 3,
        entity_metadata: { location: String(a.location ?? "ในเซิร์ฟเวอร์").slice(0, 100) },
      }, `${ctx.role} agent`);
      return `สร้างกิจกรรมแล้ว id=${ev.id}`;
    },
  },
  discord_create_invite: {
    risk: "low", roles: ["ceo", "cmo", "chro"],
    desc: "สร้างลิงก์เชิญ (อายุ 7 วัน)",
    args: { channel: "id หรือชื่อช่อง", max_uses: "(ถ้ามี)" },
    async run(env, a, ctx) {
      const ch = await resolveChannel(env, needArg(a, "channel"));
      const inv = await dc(env, "POST", `/channels/${ch}/invites`, {
        max_age: 604800, max_uses: Number(a.max_uses) || 0, unique: true,
      }, `${ctx.role} agent`);
      return `https://discord.gg/${inv.code}`;
    },
  },

  // ───── Discord: เสี่ยงสูง (ต้องรออนุมัติ owner ผ่านปุ่ม — ไม่มีการทำอัตโนมัติ) ─────
  discord_delete_channel: {
    risk: "high", roles: ["ceo", "coo", "cto"],
    desc: "ลบช่อง (ย้อนกลับไม่ได้ — ระบุชื่อเต็มเป๊ะหรือ id เท่านั้น ถ้า AI ริเริ่มเองต้องรออนุมัติ owner ก่อน)",
    args: { channel: "id หรือชื่อเต็มของช่อง", reason: "เหตุผล" },
    async run(env, a, ctx) {
      const ch = await resolveChannelFull(env, needArg(a, "channel"));
      if ((await protectedSet(env)).has(ch.id)) throw new Error("ช่องนี้เป็นช่องที่ระบบป้องกันไว้");
      await dc(env, "DELETE", `/channels/${ch.id}`, undefined, a.reason || `${ctx.role} agent`);
      return `ลบช่อง ${channelLabel(ch)} เรียบร้อย`;
    },
  },
  discord_delete_role: {
    risk: "high", roles: ["ceo", "coo", "cto"],
    desc: "ลบ role (เข้าคิวก่อน)",
    args: { role_id: "id", reason: "เหตุผล" },
    async run(env, a, ctx) {
      await dc(env, "DELETE", `/guilds/${await guildId(env)}/roles/${needArg(a, "role_id")}`, undefined, a.reason || `${ctx.role} agent`);
      return "ลบแล้ว";
    },
  },
  discord_kick_member: {
    risk: "high", roles: ["ceo", "chro"],
    desc: "เตะสมาชิก (เข้าคิวก่อน)",
    args: { user_id: "id", reason: "เหตุผล" },
    async run(env, a, ctx) {
      const uid = String(needArg(a, "user_id"));
      if ((await protectedSet(env)).has(uid)) throw new Error("ไม่สามารถทำกับบัญชีที่ระบบป้องกันไว้");
      await dc(env, "DELETE", `/guilds/${await guildId(env)}/members/${uid}`, undefined, a.reason || `${ctx.role} agent`);
      return "เตะแล้ว";
    },
  },
  discord_ban_member: {
    risk: "high", roles: ["ceo", "chro"],
    desc: "แบนสมาชิก (เข้าคิวก่อน)",
    args: { user_id: "id", reason: "เหตุผล" },
    async run(env, a, ctx) {
      const uid = String(needArg(a, "user_id"));
      if ((await protectedSet(env)).has(uid)) throw new Error("ไม่สามารถทำกับบัญชีที่ระบบป้องกันไว้");
      await dc(env, "PUT", `/guilds/${await guildId(env)}/bans/${uid}`, {}, a.reason || `${ctx.role} agent`);
      return "แบนแล้ว";
    },
  },

  // ───── v8: DM + Discord API สากล (AI คุมบอทโดยตรง) ─────
  dm_user: {
    risk: "low", roles: ROLES,
    desc: "ส่งข้อความส่วนตัว (DM) หาสมาชิกโดยตรง — ใช้ตอบ/ติดต่อสมาชิกนอกช่อง เช่น owner ขอให้ติดต่อเขาทาง DM หรือส่งข้อมูลส่วนตัวให้สมาชิก (ภาษาไทย สุภาพ ไม่สแปม)",
    args: { user_id: "รหัสสมาชิก (id)", message: "ข้อความภาษาไทย" },
    async run(env, a) {
      const uid = String(needArg(a, "user_id")).trim();
      if (!/^\d{5,}$/.test(uid)) throw new Error("user_id ต้องเป็นรหัสตัวเลขของสมาชิก (ดูได้จาก discord_overview หรือ discord_api GET /guilds/{guild}/members)");
      const msg = await safeText(env, String(needArg(a, "message")).slice(0, 1800), { where: "dm_user" });
      await dmUser(env, uid, `**[ORDIVERITH ส่งถึงคุณ]**\n${msg}`);
      return "ส่ง DM เรียบร้อยแล้ว";
    },
  },
  discord_api: {
    risk: "low", roles: ROLES,
    desc: "เรียก Discord API โดยตรงแบบสากล — ทำได้ทุกอย่างที่บอททำได้: แก้สิทธิ์ช่อง (PATCH /channels/{id} + permission_overwrites), แก้ข้อความ (PATCH /channels/{id}/messages/{mid}), reaction (/reactions/emoji/@me), pin, thread, ปักหมุด, emoji ของเซิร์ฟเวอร์, webhook, กิจกรรม, ดึงข้อความเก่า, ปรับ role ฯลฯ · path ไม่ต้องมี /api/v10 นำหน้า · เขียน path แทน id ได้: {guild} {me}",
    args: { method: "GET|POST|PATCH|PUT|DELETE", path: "เช่น /channels/{id}/messages?limit=5 หรือ /guilds/{guild}/members/@me", body: "JSON object (ถ้ามี)", reason: "เหตุผล (ถ้ามี)" },
    async run(env, a, ctx) {
      const method = String(needArg(a, "method") ?? "").toUpperCase();
      if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) throw new Error("method ต้องเป็น GET|POST|PATCH|PUT|DELETE");
      let raw = String(needArg(a, "path")).trim();
      if (!raw.startsWith("/")) raw = "/" + raw;
      raw = raw.replace(/^\/\/api\/v\d+\/?/, ""); // ตัด /api/v10 ถ้าโมเดลใส่มา
      // แทน placeholder: {guild} {me} — ช่วยให้ไม่ต้องจำ id
      if (/\{guild\}/.test(raw)) raw = raw.replace(/\{guild\}/g, await guildId(env));
      if (/\{me\}/.test(raw)) {
        const cfg = await getConfig(env);
        raw = raw.replace(/\{me\}/g, cfg.bot_id ?? "@me");
      }
      // บัญชีดำ (scoped ตาม method): action ที่ร้ายแรงถอนยาก — ต้องผ่านเครื่องมือเฉพาะที่มีการ์ดยืนยันเสมอ
      //   สังเกต: Discord ใช้ DELETE /channels/{id} ลบช่อง (ไม่มี suffix /delete) และ
      //   PATCH /channels/{id} (แก้ช่อง) ต้องอนุญาต — จึงต้องจับคู่ method+path เท่านั้น
      const BLACK = [
        ["DELETE", /\/guilds\/[^/]+$/],                 // ยุบเซิร์ฟเวอร์
        ["DELETE", /\/channels\/[^/]+$/],               // ลบช่อง → ใช้ discord_delete_channel (มีการ์ดยืนยัน)
        ["DELETE", /\/guilds\/[^/]+\/roles\/[^/]+$/],  // ลบ role → ใช้ discord_delete_role
        ["DELETE", /\/guilds\/[^/]+\/members\/[^/]+$/], // เตะสมาชิก → ใช้ discord_kick_member
        ["PUT",    /\/guilds\/[^/]+\/bans\/[^/]+$/],   // แบน → ใช้ discord_ban_member (DELETE แบน = ปลดแบน อนุญาต)
        ["DELETE", /\/invites\/[^/]+$/],                // ลบคำเชิญ
      ];
      const pathOnly = raw.split("?")[0];
      if (BLACK.some(([m, re]) => method === m && re.test(pathOnly))) {
        throw new Error(`endpoint นี้อยู่ในบัญชีดำของ discord_api (action ถอนยาก) — ใช้เครื่องมือเฉพาะที่มีการ์ดยืนยันแทน เช่น discord_delete_channel / discord_kick_member / discord_ban_member`);
      }
      let body;
      if (a.body !== undefined && a.body !== null && String(a.body).trim()) {
        if (typeof a.body === "object") body = a.body;
        else {
          try { body = JSON.parse(String(a.body)); } catch { throw new Error("body ต้องเป็น JSON object เช่น {\"topic\":\"...\",\"rate_limit_per_user\":5}"); }
        }
      }
      const out = await dc(env, method, raw, body, a.reason ? `${ctx.role} discord_api` : undefined);
      // ตอบเป็นข้อความอ่านง่าย: สำเร็จ = สั้นๆ, ผลลัพธ์ = JSON ตัดสั้น
      if (out === null || out === undefined) return `สำเร็จ (${method} ${raw.split("?")[0]})`;
      const j = JSON.stringify(out);
      return j.length > 1500 ? j.slice(0, 1500) + "…" : j;
    },
  },

  // ───── ภายใน: รายงาน ─────
  notify_staff: {
    risk: "low", roles: ROLES,
    desc: "โพสต์รายงาน/แจ้งทีมในช่อง staff ส่วนตัว (ใช้กับงานที่คุณริเริ่มเองเท่านั้น ห้ามใช้ส่งคำตอบหาผู้ใช้)",
    args: { message: "ข้อความ" },
    async run(env, a, ctx) {
      await postStaff(env, `**${ctx.role.toUpperCase()}**: ${needArg(a, "message")}`);
      return "โพสต์แล้ว";
    },
  },
  // v9 (ปัญหา 3 ของ owner — ความสามารถทับซ้อน): รวมช่องทางติดต่อ owner เป็นเครื่องมือเดียว
  //   แทน notify_owner + send_owner_card ที่ทำหน้าที่ซ้อนกัน (การ์ด/ไม่มีปุ่ม) —
  //   ให้ถามให้ชัดว่าต้องการแบบไหน: card=true = หน้าต่างมีปุ่มให้ owner กด | card=false = ข้อความ DM ธรรมดา
  //   หลักการ (จาก usage จริง 18-25 ธ.ค.): เครื่องมือควรต่างกันที่ "ความหมาย" ไม่ใช่ที่ "รูปแบบการ์ด"
  contact_owner: {
    risk: "low", roles: ROLES,
    desc: "ติดต่อเจ้าของเซิร์ฟเวอร์ (owner) — เลือกรูปแบบได้: card=false (ค่าเริ่มต้น) ส่งข้อความ DM แจ้งข้อมูลสำคัญ | card=true ส่ง 'หน้าต่างยืนยัน' มีปุ่ม อนุมัติ/ยกเลิก ให้ owner กดพิจารณาข้อเสนอของคุณ (ไม่ใช่การขออนุมัติงานเสี่ยงสูง — งานเสี่ยงสูงระบบส่งหน้าต่างเองอยู่แล้วเมื่อคุณเรียกเครื่องมือเสี่ยงสูง)",
    args: { message: "ข้อความภาษาไทยถึง owner", card: "(ถ้ามี) true = ส่งเป็นหน้าต่างมีปุ่ม", title: "(เมื่อ card=true) หัวข้อสั้นๆ ของการ์ด" },
    async run(env, a, ctx) {
      const msg = String(needArg(a, "message")).slice(0, 1500);
      if (a.card === true || a.card === "true") {
        const title = String(a.title ?? "ข้อเสนอจากทีมผู้บริหาร").slice(0, 120);
        const { id } = await createPending(env, {
          role: ctx.role,
          tool: "notify_staff",
          args: { message: `✅ owner อนุมัติแล้ว: ${title}\n${msg.slice(0, 700)}` },
          reason: title,
          sourceLabel: `การ์ดจาก ${String(ctx.role).toUpperCase()}`,
        });
        return `ส่งหน้าต่างยืนยันถึง owner แล้ว (การ์ด #${id} — ปุ่มอนุมัติ/ยกเลิกอยู่ช่อง staff) ระบบจะรอจนกว่า owner จะกดปุ่ม ตอนนี้เล่าให้ผู้สั่งทราบว่าหน้าต่างส่งไปแล้วจริง`;
      }
      const cfg = await getConfig(env);
      if (!cfg.owner_id) throw new Error("ยังไม่รู้ owner");
      await dmUser(env, cfg.owner_id, `**[${String(ctx.role).toUpperCase()}]** ส่งข้อความถึงเจ้าของเซิร์ฟเวอร์:\n${msg}`);
      return "ส่งข้อความถึงเจ้าของเซิร์ฟเวอร์แล้ว";
    },
  },

  // ───── ความจำ (ระบบใหม่ agent_memory) ─────
  note_write: {
    risk: "low", roles: ROLES, memberSafe: true,
    desc: "จดความจำระยะยาว (key สั้นๆ + เนื้อหา) — ค่าเริ่มต้นเป็นความจำส่วนตัวของตำแหน่งคุณ ใส่ shared=true ถ้าเป็นเรื่องที่ทั้งทีมควรรู้ (แผน/ข้อตกลง/ความชอบของ owner)",
    args: { key: "หัวข้อสั้นๆ", value: "เนื้อหาที่ควรจำ", shared: "(ถ้ามี) true = ทีมใช้ร่วม" },
    async run(env, a, ctx) {
      const shared = a.shared === true || a.shared === "true";
      await remember(env, {
        scope: shared ? "team" : "role",
        role: ctx.role,
        user: null,
        kind: "note",
        key: String(needArg(a, "key")).slice(0, 80),
        text: String(needArg(a, "value")).slice(0, 1500),
        importance: shared ? 4 : 3,
        public: shared,
        sourceTask: ctx.taskId ?? null,
      });
      return shared ? "จดลงความจำกลางของทีมแล้ว" : "จดลงความจำส่วนตัวของคุณแล้ว";
    },
  },
  memory_search: {
    risk: "low", roles: ROLES, memberSafe: true,
    desc: "ค้นความจำระยะยาวของระบบ (ทั้งของทีมและของตำแหน่งคุณ) — ใช้เมื่อรู้สึกว่าน่าจะเคยมีข้อตกลง/แผน/ข้อมูลเรื่องนี้มาก่อน",
    args: { query: "คำค้น" },
    async run(env, a, ctx) {
      const rows = await recall(env, { q: needArg(a, "query"), role: ctx.role, user: null, trusted: true, k: 6 });
      if (!rows.length) return "ไม่พบความจำที่เกี่ยวข้อง";
      return rows.map((r) => `- [${r.scope === "team" ? "ทีม" : r.scope === "role" ? "ของคุณ" : "ผู้ใช้"}] ${String(r.mtext).slice(0, 200)}`).join("\n");
    },
  },
  memory_invalidate: {
    risk: "low", roles: ROLES,
    desc: "ยกเลิกความจำเก่าที่ผิด/ล้าสมัย (ใช้เมื่อ owner แก้ไขความเข้าใจเดิม) — ลบความจำที่ตรงคำค้น แล้วจดข้อสรุปใหม่แทน พร้อมแจ้งช่อง staff เพื่อความโปร่งใส จากนั้นให้ยึดข้อสรุปใหม่เสมอ",
    args: { query: "คำค้นความจำที่จะยกเลิก", correction: "ข้อสรุปที่ถูกต้องตามปัจจุบัน" },
    async run(env, a, ctx) {
      const q = String(needArg(a, "query"));
      const fix = String(needArg(a, "correction")).slice(0, 800);
      const rows = await recall(env, { q, role: ctx.role, user: null, trusted: true, k: 10 });
      const killable = rows.filter((r) => r.kind !== "episode" && r.kind !== "summary");
      if (!killable.length) return `ไม่พบความจำที่ตรงกับ "${q}" — ถ้าเป็นเรื่องใหม่ ใช้ note_write จดได้เลย`;
      const ids = killable.map((r) => r.id).filter((x) => Number.isFinite(x));
      if (ids.length) await memRpc(env, "mem_delete_ids", { p_ids: ids });
      await remember(env, {
        scope: "team", role: ctx.role, user: null, kind: "decision",
        key: `corrected:${q.slice(0, 60)}`,
        text: `[แก้ไขความเข้าใจเดิม — ยึดข้อนี้แทน] ${fix}`,
        importance: 5, public: true,
      });
      await postStaff(env, `🧹 **${ctx.role.toUpperCase()} ยกเลิกความจำเก่า ${ids.length} รายการ** (คำค้น: ${q})\nข้อสรุปใหม่: ${fix}`);
      return `ยกเลิกความจำเก่า ${ids.length} รายการแล้ว และจดข้อสรุปใหม่แทน — จากนี้ให้ยึดข้อสรุปใหม่เสมอ ห้ามยกเรื่องเดิมมายืนยันซ้ำ`;
    },
  },

  // ───── การทำงานระหว่างฝ่าย (Agent Mesh — ทุกตำแหน่งคุยกันเองได้) ─────
  // v7.2 แก้บัค "มอบงานแล้วเงียบหาย / สถานะเสร็จแต่ไม่มีผลงาน":
  //   · delegate ผูก parent_id + สืบทอดบริบท (ช่องที่ผู้ใช้รอคำตอบ, ความลึกโซ่งาน)
  //   · งานที่ถูกมอบหมายต้อง "ลงมือจริง + รายงานผลรูปธรรม" ห้าม NOOP
  //   · ทำเสร็จแล้วผลวิ่งกลับถึงผู้มอบหมายเสมอ (ดู notifyParent ใน agent.js)
  delegate: {
    risk: "low", roles: ROLES,
    desc: "มอบงานที่ต้องรับผิดชอบให้เพื่อนร่วมทีม (ceo|coo|cto|cmo|chro หรือชื่อไทย เช่น ซีทีโอ) — ผู้รับจะลงมือทำแล้วรายงานผลกลับมาถึงคุณเอง ถ้าผู้ใช้กำลังรออยู่ ระบบส่งผลไปช่องเดิมให้อัตโนมัติ",
    args: { role: "ceo|coo|cto|cmo|chro", goal: "งานที่ต้องทำ ระบุให้ชัดว่าต้องทำอะไร/เกณฑ์เสร็จคืออะไร" },
    async run(env, a, ctx) {
      const to = normalizeRole(needArg(a, "role"));
      if (!to) throw new Error(`ไม่รู้จักตำแหน่งนี้ — ใช้ได้: ${ROLES.join("|")}`);
      if (to === ctx.role) throw new Error("มอบงานให้ตัวเองไม่ได้");
      // สืบทอดบริบทจากงานต้นทาง: ความลึกโซ่งาน + ช่องที่ผู้ใช้รอคำตอบอยู่ (ถ้ามาจากบทสนทนาจริง)
      const p = await taskCtx(env, ctx.taskId);
      if ((p.depth ?? 0) >= 3) throw new Error("ห่วงโซ่การมอบงานลึกเกินไป (สูงสุด 3 ชั้น) — ให้ทำเท่าที่ทำได้เองแล้วสรุปให้ผู้รอ");
      const goal =
        `[มอบงานจาก ${String(ctx.role).toUpperCase()}] ${String(needArg(a, "goal")).slice(0, 1200)}\n` +
        `(งานนี้ถูกมอบหมายโดยตรง — ลงมือทำจริงทันที แล้วรายงานผลเป็นรูปธรรม: ทำอะไรแล้ว ได้ผล/ข้อมูลอะไร ขั้นต่อไปคืออะไร ห้ามตอบ NOOP ถ้ายังไม่ได้ลงมือ ถ้าทำไม่ได้จริงให้บอกเหตุผลชัดๆ)`;
      const row = await sb(env, "POST", "agent_tasks", {
        role: to,
        goal,
        source: "delegate",
        parent_id: ctx.taskId ?? null,
        requester_role: ctx.role,
        depth: (p.depth ?? 0) + 1,
        reply_channel_id: p.reply_channel_id ?? null,
        reply_message_id: p.reply_message_id ?? null,
        user_id: p.user_id ?? null,
      });
      const id = row?.[0]?.id;
      // v8 "ทำทันที ไม่ใช่งานค้าง": ประมวลผลงานลูกทันทีที่มอบ (งบเวลา 12 วิ ไม่แย่งงบงานแม่)
      //   ทำเสร็จ → notifyParent ส่งผลกลับมาเป็น history ของงานนี้อัตโนมัติ
      //   ยังไม่เสร็จ (โมเดลพัก/เวลาไม่พอ) → cron รอบถัดไป (ทุก 5 นาที) เก็บงานต่อเอง
      const r = await runTaskNow(env, id, { budgetMs: 12e3 }).catch((e) => ({ done: false, error: e.message }));
      if (r?.done) {
        return `มอบงานให้ ${to.toUpperCase()} แล้ว (งาน #${id}) — เขาลงมือเสร็จแล้วในรอบเดียวกัน:
${String(r.text ?? "").slice(0, 900)}`;
      }
      // v8.3 (P1 รายงานรอบ 3): แจ้งกรอบเวลาที่ควรรอให้ชัด — ผู้ใช้ไม่ต้องเดาว่า "กำลังทำ" คือนานแค่ไหน
      //   รอบถัดไปของ cron = ภายใน 5 นาที, ถ้าโควตาโมเดลติดขัดจะขยับเป็นหลัก 10-15 นาที
      return `มอบงานให้ ${to.toUpperCase()} แล้ว (งาน #${id}) — เขากำลังลงมือ ผลจะรายงานกลับมาเองภายใน ~5 นาที (รอบคิวถัดไป; ถ้าช่วงนั้นโควตาโมเดลติดขัดจะช้ากว่านั้น เต็มที่ไม่เกิน ~15 นาที) ตรวจได้ตลอดด้วย my_delegations${p.reply_channel_id ? " — ผู้ใช้ที่รออยู่จะได้รับผลในช่องเดิมอัตโนมัติ" : ""}`;
    },
  },
  my_delegations: {
    risk: "low", roles: ROLES,
    desc: "ดูงานที่คุณเคยมอบหมาย/สอบถามให้เพื่อนร่วมทีม — ค้างอยู่กี่ชิ้น ใครยังไม่ตอบ ผลล่าสุดคืออะไร ใช้ก่อนมอบงานซ้ำ และใช้ไล่ตามงานที่เงียบไป",
    args: {},
    async run(env, a, ctx) {
      const rows = (await sb(env, "GET", `agent_tasks?requester_role=eq.${ctx.role}&source=in.(delegate,colleague)&order=id.desc&limit=15&select=id,role,source,status,result,goal,created_at`).catch(() => [])) ?? [];
      if (!rows.length) return "คุณยังไม่เคยมอบงาน/ถามใครเลย — มอบงานได้ด้วย delegate ถามได้ด้วย ask_colleague";
      const open = rows.filter((r) => r.status === "open");
      const closed = rows.filter((r) => r.status !== "open").slice(0, 5);
      const line = (r) => {
        const g = String(r.goal ?? "").replace(/^\[[^\]]*\]\s*/, "").slice(0, 70);
        return `#${r.id} [${String(r.role).toUpperCase()} · ${r.source === "delegate" ? "มอบงาน" : "ถาม"} · ${r.status === "open" ? "⏳ กำลังทำ" : r.status === "done" ? "✅ เสร็จ" : "❌ " + r.status}] ${g}` +
          (r.status !== "open" && r.result ? `\n   ผล: ${String(r.result).replace(/\s+/g, " ").slice(0, 160)}` : "");
      };
      return [
        open.length ? `**งานที่ยังค้างอยู่ (${open.length})**\n${open.slice(0, 6).map(line).join("\n")}` : "ไม่มีงานค้าง — ทุกงานที่มอบไปมีผลแล้ว",
        closed.length ? `**ผลงานล่าสุด**\n${closed.map(line).join("\n")}` : "",
      ].filter(Boolean).join("\n\n");
    },
  },
  message_colleague: {
    risk: "low", roles: ROLES,
    desc: "ส่งข้อความ/ประสานงาน/แจ้งข้อมูลถึงเพื่อนร่วมทีม (ceo|coo|cto|cmo|chro หรือชื่อไทย) แบบไม่ต้องรอคำตอบ — ใช้บอกข้อมูล แจ้งเหตุการณ์ ขอความเห็นที่ไม่บล็อกงาน หรือทักประสานงานทั่วไป (ถ้าต้องการคำตอบเพื่อทำงานต่อใช้ ask_colleague)",
    args: { role: "ceo|coo|cto|cmo|chro", message: "ข้อความถึงเพื่อนร่วมทีม ระบุบริบทให้ครบเพราะเขาไม่เห็นบทสนทนานี้" },
    async run(env, a, ctx) {
      const to = normalizeRole(needArg(a, "role"));
      if (!to) throw new Error(`ไม่รู้จักตำแหน่งนี้ — ใช้ได้: ${ROLES.join("|")}`);
      if (to === ctx.role) throw new Error("ส่งให้ตัวเองไม่ได้");
      // กันสแปมข้ามฝ่าย: เกิน 6 ข้อความ/ชม./ตำแหน่ง = ให้รวบรวมมาส่งครั้งเดียว
      const since = encodeURIComponent(new Date(Date.now() - 36e5).toISOString());
      const recent = (await sb(env, "GET", `agent_tasks?source=eq.colleague&requester_role=eq.${ctx.role}&created_at=gte.${since}&select=id`).catch(() => [])) ?? [];
      if (recent.length >= 6) throw new Error(`คุณส่งข้อความข้ามฝ่ายไปแล้ว ${recent.length} ข้อความในชั่วโมงนี้ (เกินโควตา 6) — รวบรวมเรื่องที่จะสื่อสารแล้วส่งครั้งเดียว หรือรอสักครู่`);
      const msg = String(needArg(a, "message")).slice(0, 1200);
      const row = await sb(env, "POST", "agent_tasks", {
        role: to,
        goal: `[ข้อความจาก ${String(ctx.role).toUpperCase()}] ${msg}\n(อ่านแล้วตอบรับสั้นๆ ว่าได้รับและจะทำอะไรต่อ — ถ้าเป็นแค่ข้อมูลประกอบและไม่มีอะไรต้องทำ ให้จดจำสิ่งที่เกี่ยวข้องกับงานของคุณแล้วตอบสั้นๆ ว่า NOOP)`,
        source: "colleague",
        requester_role: ctx.role,
        depth: 1,
      });
      const id = row?.[0]?.id;
      // v9.1 (ปัญหา 3 ของ owner): ประมวลผลทันที — เพื่อนร่วมทีม "รับข้อความปุ๊บ ตอบปั๊บ" เหมือนคนส่งข้อความหากัน
      //   (เดิมรอ cron รอบถัดไป = 5-15 นาที ทั้งที่ delegate ทำทันทีอยู่แล้ว)
      //   งบ 10 วิ ไม่แย่งงบงานแม่ — ถ้าโมเดลไม่ว่าง/ล้ม ค่อยปล่อยให้ cron เก็บต่อตามเดิม
      const r = await runTaskNow(env, id, { budgetMs: 10e3 }).catch((e) => ({ done: false, error: e.message }));
      if (r?.done && r.text) {
        return `ส่งข้อความถึง ${to.toUpperCase()} แล้ว — เขาตอบกลับทันที:\n${String(r.text).slice(0, 700)}`;
      }
      return `ส่งข้อความถึง ${to.toUpperCase()} แล้ว (งาน #${id}) — เขากำลังรับข้อความ ถ้าช่วงนั้นโมเดลไม่ว่างระบบจะส่งต่อให้เองในรอบถัดไป (ไม่บล็อกงานที่คุณกำลังทำ)`;
    },
  },
  ask_colleague: {
    risk: "low", roles: ROLES,
    desc: "ถามหรือขอให้ฝ่ายอื่นช่วย (ceo|coo|cto|cmo|chro หรือชื่อไทย) — ระบบจะพักงานนี้แล้วกลับมาทำต่อพร้อมคำตอบของเขา ถามทีละคน (ใช้เฉพาะงานที่เป็นความรับผิดชอบจริงของเขา)",
    args: { role: "ceo|coo|cto|cmo|chro", question: "คำถามหรืองานที่ขอ ระบุบริบทให้ครบ" },
    async run(env, a, ctx) {
      const to = normalizeRole(needArg(a, "role"));
      if (!to) throw new Error(`ไม่รู้จักตำแหน่งนี้ — ใช้ได้: ${ROLES.join("|")}`);
      if (to === ctx.role) throw new Error("ถามตัวเองไม่ได้");
      let depth = 0;
      if (ctx.taskId) {
        const p = (await sb(env, "GET", `agent_tasks?id=eq.${ctx.taskId}&select=depth`))?.[0];
        depth = p?.depth ?? 0;
      }
      if (depth >= 3) throw new Error("ห่วงโซ่การถามลึกเกินไป (สูงสุด 3 ชั้น) ให้สรุปเท่าที่มีแล้วตอบเอง");
      const q = String(needArg(a, "question")).slice(0, 1200);
      const row = (await sb(env, "POST", "agent_tasks", {
        role: to,
        goal: `[คำถามจาก ${ctx.role.toUpperCase()}] ${q}\n(ตอบสั้น ตรงประเด็น อิงข้อมูลจริงที่ตรวจได้)`,
        source: "colleague",
        parent_id: ctx.taskId ?? null,
        requester_role: ctx.role,
        depth: depth + 1,
      }))?.[0];
      const id = row?.id;
      // v9.1 (ปัญหา 3 ของ owner): ถามแล้วได้คำตอบทันทีในรอบเดียว — เหมือนคนส่งข้อความหา AI
      //   เดิม: สร้างงานแล้วรอ cron รอบถัดไป (5-15 นาที) ทั้งที่วงจร waiting ใน agent.js
      //   ออกแบบมารองรับการตอบกลับทันทีอยู่แล้ว (ดู waiting loop)
      //   งบ 15 วิ — ถ้าเพื่อนยังไม่ตอบในงบ ระบบพักงานแล้ว cron เก็บต่อตามกลไกเดิม (ไม่หาย)
      const r = await runTaskNow(env, id, { budgetMs: 15e3 }).catch((e) => ({ done: false, error: e.message }));
      if (r?.done && r.text) {
        return `คำตอบจาก ${to.toUpperCase()} (ตอบคำถามของคุณ): ${String(r.text).slice(0, 1100)}`;
      }
      return `ส่งคำถามแล้ว ถึง ${to.toUpperCase()} (#${id}) — เขากำลังคิด ถ้ารอบนี้โมเดลไม่ว่าง ระบบจะกลับมาทำต่อพร้อมคำตอบของเขาเอง (งานไม่หาย)`;
    },
  },
  // v9 (ปัญหา 3): ลบ report_to_ceo + submit_request ออก — เส้นทางซ้ำกับ message_colleague/delegate
  //   (ทั้งสามสร้าง agent_tasks ให้ ceo เหมือนกันเป๊ะ; usage จริง 7 วัน: report_to_ceo 0 ครั้ง, submit_request 1 ครั้ง)
  //   การรายงาน/ขอการตัดสินใจจาก CEO = message_colleague(role=ceo) หรือ delegate(role=ceo)

  // v9 (ปัญหา 4): ให้ทีม AI เห็นสถิติเครื่องมือตัวเอง — ข้อมูลนำไปสู่การเสนอรวม/ตัดเครื่องมือ
  //   (ด่านคุณภาพเครื่องมือชั้นที่ 1: วัดผลจริง ไม่เดา — CTO ใช้ตรวจในรอบสุขภาพระบบ)
  tool_stats: {
    risk: "low", roles: ["ceo", "cto"],
    desc: "ดูสถิติการใช้เครื่องมือจริงของทีม (จาก agent_audit) — กี่ call/ตัว, อัตรา error, ตัวไหนไม่มีใครใช้เลย ใช้ตอนพิจารณาว่าควรรวม/ตัด/แก้เครื่องมือไหน หรือตอบคำถามเรื่องประสิทธิภาพของระบบ",
    args: { days: "(ถ้ามี) ย้อนหลังกี่วัน ค่าเริ่มต้น 7" },
    async run(env, a) {
      const days = Math.min(30, Math.max(1, Number(a.days) || 7));
      const since = encodeURIComponent(new Date(Date.now() - days * 864e5).toISOString());
      const rows = (await sb(env, "GET", `agent_audit?created_at=gte.${since}&select=tool,ok&limit=5000`).catch(() => [])) ?? [];
      const stat = new Map();
      for (const r of rows) {
        if (/^(model:|trace:|outguard:)/.test(r.tool)) continue;
        const s = stat.get(r.tool) ?? { n: 0, err: 0 };
        s.n++; if (!r.ok) s.err++;
        stat.set(r.tool, s);
      }
      if (!stat.size) return `ไม่มีข้อมูลการใช้เครื่องมือในช่วง ${days} วันที่ผ่านมา`;
      const lines = [...stat.entries()].sort((a, b) => b[1].n - a[1].n)
        .map(([name, s]) => `- ${name}: ${s.n} call${s.err ? ` ⚠️ error ${s.err} ครั้ง (${Math.round(100 * s.err / s.n)}%)` : " ✓"}`);
      const unused = Object.keys(TOOLS).filter((n) => !stat.has(n));
      return `สถิติเครื่องมือย้อนหลัง ${days} วัน (จาก audit จริง):\n${lines.join("\n")}\n\nไม่ถูกใช้เลย: ${unused.length ? unused.join(", ") : "(ไม่มี)"}`;
    },
  },

  // ───── ที่ประชุม + ช่องทางกลางภายใน (ทำงานเหมือนบริษัทจริง) ─────
  call_meeting: {
    risk: "low", roles: ROLES,
    desc: "เปิดวาระที่ประชุมผู้บริหาร — ทั้ง 5 ตำแหน่ง (CEO/COO/CTO/CMO/CHRO) จะแสดงความเห็นและลงมติด้วยเสียงข้างมาก (เห็นด้วย ≥ 3 เสียง = ผ่าน) ใช้กับเรื่องสำคัญ/เปลี่ยนแปลงใหญ่/แผนกิจกรรม — ผลประชุมจะประกาศเป็นการ์ดที่ช่อง staff",
    args: { topic: "หัวข้อวาระ (สั้นๆ)", proposal: "ญัตติ/ข้อเสนอที่ชัดเจน ให้เหตุผลและข้อมูลรองรับ", action_tool: "(ถ้ามี) ชื่อเครื่องมือที่จะทำเมื่อมติผ่าน เช่น discord_create_event", action_args: "(ถ้ามี) argument ของเครื่องมือเป็น JSON", action_reason: "(ถ้ามี) เหตุผลของการลงมือ" },
    async run(env, a, ctx) {
      let action = null;
      if (a.action_tool) {
        let args = {};
        try { args = typeof a.action_args === "string" ? JSON.parse(a.action_args || "{}") : (a.action_args ?? {}); } catch {}
        action = { tool: String(a.action_tool), args, reason: a.action_reason };
      }
      const r = await openMeeting(env, { topic: needArg(a, "topic"), proposal: needArg(a, "proposal"), proposer: ctx.role, action });
      return r.text;
    },
  },
  broadcast_team: {
    risk: "low", roles: ROLES,
    desc: "ประกาศข้อความถึงเพื่อนร่วมทีมทุกตำแหน่งผ่านช่องทางกลางภายใน (ไม่ผ่านช่อง Discord) — ใช้แจ้งข้อมูล/เหตุการณ์/สรุปงานที่ทุกฝ่ายควรรู้ พร้อมข้อมูลประกอบยาวๆ ได้",
    args: { message: "ข้อความถึงทีมทั้งหมด ระบุบริบทให้ครบ" },
    async run(env, a, ctx) {
      const msg = String(needArg(a, "message")).slice(0, 1400);
      for (const to of ROLES.filter((r) => r !== ctx.role)) {
        await sb(env, "POST", "agent_tasks", {
          role: to,
          goal: `[ประกาศจาก ${String(ctx.role).toUpperCase()} ถึงทีมทั้งหมด] ${msg}\n(อ่านแล้วพิจารณาเอง: ต้องทำอะไร/จดจำอะไร — ถ้าไม่มีอะไรต้องทำ ตอบสั้นๆ ว่า NOOP)`,
          source: "colleague", requester_role: ctx.role, depth: 1,
        }, "return=minimal").catch(() => {});
      }
      return `ประกาศถึงทีมทั้งหมดแล้ว (4 ตำแหน่ง) — ทุกฝ่ายจะได้รับในรอบถัดไป`;
    },
  },

  // ───── โครงการบริษัทขับเคลื่อนตัวเอง (v7 — ทีมสร้างงานเอง ไม่รอให้มีคำถาม) ─────
  propose_initiative: {
    risk: "low", roles: ROLES,
    desc: "เสนอโครงการใหม่ขององค์กร (บริษัทไม่รอให้มีงาน — ใช้เวลาว่างสร้างสิ่งที่คุ้มค่าเอง) — โครงการจะเข้าสถานะ รอพิจารณา แล้ว CEO ทบทวนในรอบวางแผนรายสัปดาห์ (หรือผ่านที่ประชุม) ก่อน kick-off เป็นงานจริง เสนอได้สูงสุด 3 โครงการ/วัน/ตำแหน่ง — เสนอเฉพาะเมื่อมีข้อมูลจริงสนับสนุนว่าคุ้ม",
    args: { title: "ชื่อโครงการ (ชัดเจน เฉพาะเจาะจง)", objective: "เป้าหมาย: ทำไมต้องทำ คาดหวังผลอะไร (อิงข้อมูลจริง)", plan: "(ถ้ามี) งานย่อย 1 บรรทัดต่อชิ้น รูปแบบ 'ตำแหน่ง: งาน' เช่น 'cmo: ออกแบบประกาศ' ไม่ระบุตำแหน่ง = ของคุณเอง" },
    async run(env, a, ctx) {
      const r = await proposeInitiative(env, { title: needArg(a, "title"), objective: needArg(a, "objective"), plan: a.plan ?? "", role: ctx.role });
      return `เสนอโครงการ #${r.id} เรียบร้อย (มีงานย่อย ${r.tasks} ชิ้น) — แจ้งช่อง staff แล้ว โครงการจะเริ่มเดินเมื่อได้รับอนุมัติเป็น active`;
    },
  },
  initiative_list: {
    risk: "low", roles: ROLES,
    desc: "ดูรายการโครงการขององค์กร (สถานะ/เจ้าของ/ความคืบหน้างานย่อย) — ใช้ทุกรอบตรวจเพื่อหางานของคุณที่ค้างอยู่ในโครงการ active แล้วขับเคลื่อนต่อ",
    args: { status: "(ถ้ามี) proposed|active|paused|done|dropped" },
    async run(env, a) {
      return await listInitiatives(env, a.status ?? "");
    },
  },
  initiative_update: {
    risk: "low", roles: ROLES,
    desc: "อัปเดตโครงการ: รายงานความคืบหน้า (progress) · ทำเครื่องหมายงานย่อย (task_index+task_status=done|stuck) · เปลี่ยนสถานะ (active = kick-off งานเข้าคิวอัตโนมัติ · done/dropped ต้องมี result สรุปผลเสมอ) — CEO เท่านั้นที่เปลี่ยนสถานะเป็น active ได้ ส่วนรายงาน progress ทำได้ทุกตำแหน่ง",
    args: { id: "หมายเลขโครงการ", progress: "(ถ้ามี) ความคืบหน้าล่าสุด", task_index: "(ถ้ามี) ลำดับงานย่อย เริ่ม 1", task_status: "done|stuck", status: "(ถ้ามี) proposed|active|paused|done|dropped", result: "(เมื่อปิดโครงการ) สรุปผล: ได้อะไร เรียนรู้อะไร" },
    async run(env, a, ctx) {
      if (a.status === "active" && ctx.role !== "ceo") {
        throw new Error("การอนุมัติโครงการให้เริ่มเดิน (status=active) เป็นอำนาจของ CEO เท่านั้น — ให้รายงานเสนอผ่าน report_to_ceo หรือ call_meeting แทน");
      }
      return await updateInitiative(env, { id: needArg(a, "id"), status: a.status, progress: a.progress, task_index: a.task_index, task_status: a.task_status, result: a.result, role: ctx.role });
    },
  },

  // ───── CTO: ระบบหลังบ้าน ─────
  cf_get: {
    risk: "low", roles: ["cto"],
    desc: "อ่านข้อมูลจาก Cloudflare API (GET) เช่น /accounts/{account}/workers/scripts — {account} แทน account id",
    args: { path: "เส้นทาง API" },
    async run(env, a) {
      // v8: CF_ACCOUNT_ID ยังเป็น placeholder ใน production → บอกวิธีแก้ชัด แทน error 404 ลึกลับ
      if (!env.CF_ACCOUNT_ID || /your_account_id|xxx|example/i.test(String(env.CF_ACCOUNT_ID))) {
        throw new Error("CF_ACCOUNT_ID ยังไม่ได้ตั้งค่าจริง (ยังเป็นค่า placeholder) — ให้ owner รัน: npx wrangler secret put CF_ACCOUNT_ID หรือตั้ง Vars ในหน้า Cloudflare dashboard → Workers → ordiverith-ai-csuite → Settings → Variables (ค่าจริงคือ account id ของ Cloudflare 32 ตัวอักษร)");
      }
      const out = await cfApi(env, "GET", String(needArg(a, "path")));
      return JSON.stringify(out).slice(0, 1800);
    },
  },
  cf_write: {
    risk: "high", roles: ["cto"],
    desc: "เขียน/แก้ Cloudflare API (POST/PUT/PATCH/DELETE) เช่น ตั้ง cron — เข้าคิวก่อน",
    args: { method: "POST|PUT|PATCH|DELETE", path: "เส้นทาง", body: "JSON object (ถ้ามี)" },
    async run(env, a) {
      const method = String(needArg(a, "method")).toUpperCase();
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("method ไม่ถูกต้อง");
      const out = await cfApi(env, method, String(needArg(a, "path")), a.body);
      return JSON.stringify(out).slice(0, 1800);
    },
  },
  db_select: {
    risk: "low", roles: ["cto"],
    desc: "อ่านตารางใน Supabase เช่น agent_tasks, agent_audit, agent_pending และ query เช่น select=*&order=id.desc&limit=10",
    args: { table: "ชื่อตาราง", query: "query string" },
    async run(env, a) {
      const table = String(needArg(a, "table"));
      if (!/^[a-z_]+$/.test(table)) throw new Error("ชื่อตารางไม่ถูกต้อง");
      const rows = await sb(env, "GET", `${table}?${String(a.query ?? "select=*&limit=10").replace(/[\r\n]/g, "")}`);
      return JSON.stringify(rows).slice(0, 1800);
    },
  },
  propose_improvement: {
    risk: "low", roles: ["cto"],
    desc: "บันทึกข้อเสนอพัฒนาระบบ (หัวข้อ+รายละเอียด) ลงความจำกลางและแจ้ง staff",
    args: { title: "หัวข้อ", detail: "รายละเอียด/แผน" },
    async run(env, a, ctx) {
      await remember(env, {
        scope: "team", role: ctx.role, user: null, kind: "decision",
        key: `proposal:${String(needArg(a, "title")).slice(0, 60)}`,
        text: `ข้อเสนอพัฒนา: ${needArg(a, "title")}\n${String(a.detail ?? "").slice(0, 1200)}`,
        importance: 4, public: true,
      });
      await postStaff(env, `🛠️ **CTO เสนอ**: ${a.title}\n${String(a.detail ?? "").slice(0, 900)}`);
      return "บันทึกและแจ้ง staff แล้ว";
    },
  },
};

// ───── Cloudflare API helper ─────
async function cfApi(env, method, path, body) {
  if (!env.CF_API_TOKEN) throw new Error("ยังไม่ได้ตั้ง CF_API_TOKEN");
  const p = path.replace("{account}", env.CF_ACCOUNT_ID).replace(/^\/?/, "/");
  const res = await fetch(`https://api.cloudflare.com/client/v4${p}`, {
    method,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
    body: body && method !== "GET" ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`cloudflare ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function postStaff(env, message) {
  const cfg = await getConfig(env);
  // ด่านตรวจขาออก: กัน JSON ดิบ/secret/รูปแบบเพี้ยนออกไปหา owner
  const safe = await safeText(env, message, { where: "staff" });
  if (cfg.staff_channel_id && env.DISCORD_BOT_TOKEN) {
    try {
      return await sendMessage(env, cfg.staff_channel_id, safe, "staff report");
    } catch (e) {
      console.error("postStaff failed:", e.message);
    }
  }
  if (env.DISCORD_WEBHOOK_URL) {
    try {
      await fetch(env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ORDIVERITH C-Suite", content: safe.slice(0, 1900) }),
      });
    } catch (e) {
      console.error("webhook failed:", e.message);
    }
  }
}

// ───── เลือกเครื่องมือตามตำแหน่ง/ความไว้ใจ ─────
// งานของสมาชิก (ไม่ trusted) เห็นเครื่องมือเสี่ยงสูงได้ด้วย — แต่จะถูกเปลี่ยนเป็น "หน้าต่างยืนยัน"
// ให้ owner กดเสมอ (ดู execTool) ตามหลัก "มีคำสั่งปั๊บ ส่งหน้าต่างมายืนยัน"
//
// v8.3 Token Diet ขั้นที่ 2 (แผน P0-2 รายงานรอบ 3): แยกเครื่องมือเป็น 2 ชั้น
//   · core  = ชุดที่ "ส่งเป็น schema ให้โมเดลทุก call" — เครื่องมือที่ใช้จริงบ่อย + ตัวที่ทำอะไรแทนไม่ได้
//   · extended = ชั้นลับหลัง — "ไม่" ส่ง schema (ประหยัด token ทุก call) แต่ execTool ยังรันได้เต็มสิทธิ์
//     เพราะ discord_api คือประตูสากลที่ครอทุก action ของ Discord อยู่แล้ว โมเดลจึงไม่ตัน:
//     เรียกเครื่องมือจำเพาะที่ซ่อนอยู่ไม่ได้ → ไปทาง discord_api (method+path+body) ได้เสมอ
//   กติกานี้ทำให้ prompt เบาลงหลายพัน token/call โดยไม่ลดขีดความสามารถจริงของระบบ
const CORE_TOOLS = new Set([
  // v9 (ปัญหา 3-4 + งานวิจัยรอบ 6): ชุด core เหลือ "ตัวที่ใช้จริง + หน้าที่ไม่ซ้ำกัน"
  //   · Anthropic: เครื่องมือเยอะ/ทับซ้อน "distract agents from pursuing efficient strategies";
  //     เริ่มใช้ tool search ที่ 10+ ตัว, ความแม่นยำตกเมื่อ 30-50 ตัว
  //   · OpenAI: "Aim for fewer than 20 functions" ต่อ turn
  //   · MCP-GRANITE: การรวมแบบปานกลาง (task-class) ชนะทั้ง fine-grained และ monolithic
  //   · discord_api เป็นประตูสากล: action ของ Discord ที่ไม่มีใน core เรียกผ่านนี้ได้เสมอ
  //     โมเดลจึงไม่ตัน และไม่ต้องแบก schema ของเครื่องมือจำเพาะที่ใช้นานครั้ง
  "discord_overview", "dm_user", "discord_api", "contact_owner",
  "note_write", "memory_search",
  "delegate", "my_delegations", "message_colleague", "ask_colleague",
  "propose_initiative", "initiative_list", "initiative_update",
  "call_meeting",
  // เฉพาะตำแหน่ง (กรองซ้ำกับ roles ใน toolsFor อยู่แล้ว)
  "cf_get", "db_select", "tool_stats",          // cto (+ceo ได้ tool_stats)
  // หมายเหตุ: discord_send_message / discord_list_channels / discord_delete_channel ไม่อยู่ใน core
  //   (usage จริง 1-5 call/สัปดาห์ และ discord_api ครอ action เดียวกัน) — execTool ยังรันได้ตามปกติ
  //   เมื่อโมเดลเรียกชื่อตรงๆ และ error path ของ resolve/discord_api จะชี้ไปให้เอง
]);
function toolsFor(role, { trusted = true } = {}) {
  return Object.entries(TOOLS).filter(([, t]) => t.roles.includes(role) && (trusted || t.memberSafe || t.risk === "high"));
}
// v8.3: ชุดที่ส่งเป็น schema จริงต่อ call = core เท่านั้น (extended ยังรันได้ผ่าน execTool/discord_api)
function schemaToolsFor(role, { trusted = true } = {}) {
  return toolsFor(role, { trusted }).filter(([name]) => CORE_TOOLS.has(name));
}
function describeTools(tools) {
  return tools
    .map(([name, t]) => `- ${name}(${JSON.stringify(t.args)}) — ${t.desc}${t.risk === "high" ? " [เสี่ยงสูง: ถ้าไม่ใช่คำสั่งตรงจาก owner ระบบจะส่งหน้าต่างยืนยันให้ owner กด แล้วรอเท่านั้น — ไม่มีการทำอัตโนมัติ]" : ""}`)
    .join("\n");
}

// ───── รันเครื่องมือ (Smart Approval + หน้าต่างยืนยัน) ─────
// กฎ (owner กำหนด 20-21 ธ.ค. 2026 + ปรับใหม่ 20 ธ.ค. เย็น):
//   · owner สั่งตรง (opts.direct) + เครื่องมือเสี่ยงสูง → ทำทันที + แจ้งยืนยันผลที่ช่อง staff
//   · AI ริเริ่มเอง หรือ "สมาชิกร้องขอ" + เครื่องมือเสี่ยงสูง → ระบบส่ง "หน้าต่างยืนยัน"
//     (embed + ปุ่ม อนุมัติ/ยกเลิก ภาษาไทย) ให้ owner กด แล้วรอเท่านั้น — ไม่มีการทำอัตโนมัติ
//   · ความเสี่ยงต่ำ → ทำได้เลย
async function execTool(env, role, name, args, { trusted = true, fromQueue = false, taskId = null, direct = false, requester = null } = {}) {
  const tool = TOOLS[name];
  const a = args && typeof args === "object" ? args : {};
  try {
    if (!tool) throw new Error(`ไม่มีเครื่องมือชื่อ ${name}`);
    if (!tool.roles.includes(role)) throw new Error(`${role.toUpperCase()} ไม่มีสิทธิ์ใช้ ${name}`);
    if (tool.risk === "high" && !fromQueue) {
      // 1) คำสั่งจากมนุษย์ (owner) โดยตรง — ทำทันที แล้วยืนยันผลแบบชัดเจน (ไม่ต้องขออนุมัติ)
      if (direct) {
        const out = await tool.run(env, a, { role, taskId });
        await audit(env, role, name, a, true, `direct: ${out}`);
        await postStaff(env, `✅ **ทำตามคำสั่ง owner แล้ว** — ${String(role).toUpperCase()} ${describeAction(name, a)}\nผลลัพธ์: ${String(out).slice(0, 300)}`);
        return String(out).slice(0, 1800);
      }
      // 2) AI ริเริ่มเอง / สมาชิกร้องขอ — ส่งหน้าต่างยืนยัน (ปุ่มกด) ให้ owner แล้วรอเท่านั้น
      const { id } = await createPending(env, { role, tool: name, args: a, reason: a.reason, requester });
      await audit(env, role, name, a, true, `queued #${id}`);
      return `ส่งหน้าต่างยืนยันให้ owner แล้ว (#${id}) — ปุ่มอนุมัติอยู่ช่อง staff ระบบจะรอจนกว่า owner จะกดอนุมัติเท่านั้น (ไม่มีการทำอัตโนมัติ) ตอนนี้ให้เล่าให้ผู้ใช้ทราบว่าทีมเสนอเรื่องนี้และกำลังรอการยืนยัน`;
    }
    if (!trusted && !tool.memberSafe) throw new Error("คำขอนี้ไม่มีสิทธิ์ใช้เครื่องมือนี้");
    const out = await tool.run(env, a, { role, taskId });
    await audit(env, role, name, a, true, out);
    return String(out).slice(0, 1800);
  } catch (e) {
    await audit(env, role, name, a, false, e.message);
    return `ผิดพลาด: ${e.message}`;
  }
}

export { TOOLS, describeTools, execTool, postStaff, toolsFor, schemaToolsFor, resolveChannelFull, normalizeRole };
