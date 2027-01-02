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
import { dc, sendMessage, dmUser } from "../platform/dc.js";
import { sb, getConfig, audit, nudgeScheduler } from "../data/store.ts";
import { remember, recall, memRpc, invalidateChannelFacts } from "../memory/memory.js";
import { createPending } from "../safety/approvals.js";
import { describeAction, safeText } from "../safety/gate-output.js";
import { openMeeting } from "../org/meetings.js";
import { proposeInitiative, updateInitiative, listInitiatives } from "../org/initiatives.js";
import { findGrant, findDenial } from "../org/permissions.js";
import { toolDisabledReason, recordToolHealth } from "../ops/tool-health.ts";
import { validateToolArgs } from "../ops/contracts.ts";
import { checkPolicy, markGuardDone } from "../ops/policy.ts";
import { userContextOf, a2aEnvelope, a2aHistory } from "../org/relay.js";
// v8: delegate ทำทันที — import processTask แบบ lazy (กัน circular import: agent.js → guard.js → tools.js → agent.js)
let processTaskFn = null;
async function runTaskNow(env, taskId, opts) {
  if (!processTaskFn) processTaskFn = (await import("../conversation/loop.js")).processTask;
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

// v13 (ระยะ 3 — แก้ "ค้นช่องชื่อสวยไม่เจอ แล้ว AI ตอบว่าไม่มี"): normalize กลางผ่าน textnorm.js
//   NFKC ยุบ fullwidth/เลขวงกลม + ตาราง small caps ที่ NFKC ไม่ครอบ (ᴡᴇʟᴄᴏᴍᴇ → welcome)
//   หลักสำคัญ: ใช้เฉพาะ "สำเนาที่ใช้เทียบ" เท่านั้น ชื่อต้นฉบับ (c.name) ไม่ถูกแตะ
import { normComparable } from "../data/textnorm.ts";
function normChan(s) {
  return normComparable(s);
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

// v10 (ระยะ 0 ข้อ 2): resolver ผู้ใช้ — แก้จุดตายของเคส "DM มาหาฉัน" (งาน #257/#269)
//   เดิม dm_user ต้องการ user_id ตัวเลขเท่านั้น แต่ไม่มีเครื่องมือแปลง "owner/ชื่อ" → id เลย
//   ทำให้ AI ต้องเดา endpoint เองจนพลาด 400 หรือขอ id จากผู้ใช้ทั้งที่ระบบรู้จักอยู่แล้ว
//   วินัยเดียวกับ resolveChannelFull: ตรวจสดจาก Discord เสมอ ห้ามเดา ไม่เจอคืน hint ที่ใช้ได้จริง
async function resolveUserFull(env, ref) {
  const cfg = await getConfig(env);
  const raw = String(ref).replace(/[<@!>]/g, "").trim();
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^0-9a-z\u0e00-\u0e7f]/g, "");

  // 0) v10b: ชื่อตำแหน่ง AI ทีม (COO/ซีโอโอ) → บัญชีบอทของตำแหน่งนั้น
  //    เคสจริงงาน #282: owner สั่ง "บอก COO ส่งข้อความส่วนตัวมาหาฉัน" โมเดลส่ง user_id="COO" ตรงๆ
  //    ทั้งที่ไม่มีสมาชิกชื่อนั้น → เดิม error "ไม่พบสมาชิกชื่อ COO" วนซ้ำทุกรอบ cron
  //    ทางออก: ถ้าเป็นชื่อตำแหน่งมาตรฐาน → หาบัญชีบอทที่ username/nick ขึ้นต้นด้วยชื่อตำแหน่ง (บอททีมตั้งชื่อ coo/coo2/...)
  const stdRole = normalizeRole(raw);
  if (stdRole) {
    const gid = await guildId(env);
    const membersRaw = await dc(env, "GET", `/guilds/${gid}/members?limit=1000`).catch(() => []);
    const members = Array.isArray(membersRaw) ? membersRaw : [];
    const nRole = norm(stdRole);
    const bot = members.find((m) => m.user?.bot && [m.user?.username, m.nick, m.user?.global_name].some((v) => {
      const nv = norm(v);
      return nv && (nv === nRole || nv.startsWith(nRole)); // "coo", "coo2", "coo-bot" ล้วนตรง
    }));
    if (bot) return { id: bot.user.id, name: `${stdRole.toUpperCase()} (บัญชี AI ทีม)`, teamBot: true };
    // ไม่เจอบัญชีบอทของตำแหน่ง → ตกไปค้นชื่อสมาชิกปกติต่อ (มีคนชื่อซ้ำกับตำแหน่งก็ยัง resolve ได้)
  }

  // 1) บทบาทพิเศษ: "owner" → เจ้าของเซิร์ฟเวอร์ (แหล่งเดียวที่เชื่อได้ = ค่าที่ตั้งไว้ในระบบ)
  if (/^(owner|เจ้าของ|บอส|เจ้าของเซิร์ฟเวอร์)$/i.test(raw)) {
    const oid = cfg.owner_id;
    if (!oid) throw new Error("ระบบยังไม่ได้ตั้งค่า owner_id — ใช้ discord_api GET /guilds/{guild}?with_counts=true ดู owner_id ของเซิร์ฟเวอร์แทน");
    return { id: String(oid), name: "owner", owner: true };
  }

  // 2) id ตรง — ตรวจว่ายังเป็นสมาชิกจริง (ถ้าโดนเตะไปแล้วจะได้ไม่ส่ง DM หาคนหาย)
  //    ยอมรับ 5-25 หลัก (Discord จริง 17-19 หลัก แต่ค่าใน cfg/เทสอาจสั้นกว่า — เอาแค่เป็นตัวเลขล้วนที่ไม่ใช่ชื่อ)
  if (/^\d{5,25}$/.test(raw)) {
    const gid = await guildId(env);
    const m = await dc(env, "GET", `/guilds/${gid}/members/${raw}`).catch(() => null);
    if (m?.user) return { id: raw, name: m.nick || m.user.username, owner: false };
    throw new Error(`ไม่พบสมาชิก id ${raw} ในเซิร์ฟเวอร์ (ตรวจสดแล้ว — อาจออกไปแล้ว) ใช้ resolve_user ด้วยชื่อ หรือ list สมาชิกผ่าน discord_api`);
  }

  // 3) ค้นชื่อ — ดึงสมาชิกเป็นระยะ (limit 1000 ครอบคลุมเซิร์ฟเวอร์ขนาดเรา) แล้วจับคู่ username/global_name/nick
  const gid = await guildId(env);
  const listRaw = await dc(env, "GET", `/guilds/${gid}/members?limit=1000`).catch(() => []);
  const list = Array.isArray(listRaw) ? listRaw : []; // v10b: กันกรณี API คืน object error — ไม่หลุดเป็น crash
  const nRaw = norm(raw);
  const hits = list.filter((m) => [m.user?.username, m.user?.global_name, m.nick].some((v) => norm(v) === nRaw && nRaw));
  if (hits.length === 1) return { id: hits[0].user.id, name: hits[0].nick || hits[0].user.global_name || hits[0].user.username, owner: false };
  if (hits.length > 1) {
    throw new Error(`ชื่อ "${ref}" ตรงกับ ${hits.length} คน — ระบุ user_id แทน: ${hits.slice(0, 5).map((m) => `${m.user.id} (${m.nick || m.user.username})`).join(" / ")}`);
  }

  // 4) ไม่เจอ — คืนตัวเลือกใกล้เคียง (ตัดคำตรงกัน ≥ 3 ตัว) ไม่เดา
  const near = list
    .map((m) => ({ m, nm: norm(m.nick || m.user.global_name || m.user.username) }))
    .filter(({ nm }) => nm && (nm.includes(nRaw) || nRaw.includes(nm)))
    .slice(0, 5);
  const hint = near.length
    ? `ชื่อที่ใกล้เคียง (ตรวจสดแล้ว): ${near.map(({ m }) => `${m.user.id} (${m.nick || m.user.username})`).join(" / ")}`
    : `ใช้ discord_api GET /guilds/{guild}/members?limit=1000 เพื่อดูรายชื่อสมาชิกเต็ม`;
  throw new Error(`ไม่พบสมาชิกชื่อ "${ref}" — ${hint}`);
}

async function protectedSet(env) {
  const cfg = await getConfig(env);
  return new Set([cfg.staff_channel_id, cfg.owner_id, cfg.bot_id].filter(Boolean));
}

// v12: แทนชื่อช่องที่อยู่ใน path ของ discord_api ด้วย id จริง (เช่น /channels/ai-staff/messages)
//   ทำงานเฉพาะกับ segment ที่ "ไม่ใช่ตัวเลขล้วน" และอยู่หลัง /channels/ — ไม่แตะ id ที่ถูกต้องอยู่แล้ว
async function replaceChannelNames(env, raw) {
  const m = raw.match(/\/channels\/([^/?]+)(.*)/);
  if (!m) return raw;
  const seg = decodeURIComponent(m[1]);
  if (/^\d+$/.test(seg)) return raw; // เป็น id อยู่แล้ว
  try {
    const ch = await resolveChannelFull(env, seg);
    return `/channels/${ch.id}${m[2]}`;
  } catch {
    return raw; // resolve ไม่ได้ — ปล่อยต้นทางเดิมให้ error ตรงไปตรงมา
  }
}

const CHAN_TYPES = { text: 0, voice: 2, category: 4, announcement: 5, forum: 15 };

// ───────── v19.4: สิทธิ์ช่อง (permission overwrites) ─────────
// บทเรียนจากงานจริง #406/#407 (30 ธ.ค.): owner สั่ง "จัดการสิทธิ์ช่อง staff ให้เหมือน ai-staff" สองครั้ง
//   แล้วไม่สำเร็จทั้งสองครั้ง — เพราะ (1) ไม่มีเครื่องมือจัดการสิทธิ์เลย (2) AI เรียก discord_api เองตาม
//   คำอธิบาย "PATCH /channels/{id} + permission_overwrites" แต่ {id} ไม่ถูกแทน และ allow/deny
//   ต้องเป็น bitfield ไม่ใช่ชื่อสิทธิ์ → Discord ตอบ 400/404 ทุกครั้ง
//   แก้: (ก) เครื่องมือเฉพาะ discord_set_permissions ที่รับ "ชื่อ role/ชื่อสิทธิ์" แล้วแปลงเอง
//        (ข) discord_api แปลง permission_overwrites ให้เองเมื่อโมเดลใช้ประตูสากล
// Discord ใช้ bitfield สูงสุด 2^41 (เกิน Number ปลอดภัย) → ใช้ BigInt แล้วส่งเป็น string
const PERM_BITS = {
  CREATE_INSTANT_INVITE: 1n << 0n, KICK_MEMBERS: 1n << 1n, BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n, MANAGE_CHANNELS: 1n << 4n, MANAGE_GUILD: 1n << 5n,
  ADD_REACTIONS: 1n << 6n, VIEW_AUDIT_LOG: 1n << 7n, PRIORITY_SPEAKER: 1n << 8n,
  STREAM: 1n << 9n, VIEW_CHANNEL: 1n << 10n, SEND_MESSAGES: 1n << 11n,
  SEND_TTS_MESSAGES: 1n << 12n, MANAGE_MESSAGES: 1n << 13n, EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n, READ_MESSAGE_HISTORY: 1n << 16n, MENTION_EVERYONE: 1n << 17n,
  USE_EXTERNAL_EMOJIS: 1n << 18n, VIEW_GUILD_INSIGHTS: 1n << 19n, CONNECT: 1n << 20n,
  SPEAK: 1n << 21n, MUTE_MEMBERS: 1n << 22n, DEAFEN_MEMBERS: 1n << 23n,
  MOVE_MEMBERS: 1n << 24n, USE_VAD: 1n << 25n, CHANGE_NICKNAME: 1n << 26n,
  MANAGE_NICKNAMES: 1n << 27n, MANAGE_ROLES: 1n << 28n, MANAGE_WEBHOOKS: 1n << 29n,
  MANAGE_GUILD_EXPRESSIONS: 1n << 30n, USE_APPLICATION_COMMANDS: 1n << 31n,
  REQUEST_TO_SPEAK: 1n << 32n, MANAGE_EVENTS: 1n << 33n, MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n, CREATE_PRIVATE_THREADS: 1n << 36n,
  USE_EXTERNAL_STICKERS: 1n << 37n, SEND_MESSAGES_IN_THREADS: 1n << 38n,
  USE_EMBEDDED_ACTIVITIES: 1n << 39n, MODERATE_MEMBERS: 1n << 40n,
};
// รับได้ทั้ง: ตัวเลข/สตริงตัวเลข, ชื่อสิทธิ์ตัวเดียว, อาร์เรย์ชื่อ, "all"
function permBits(value) {
  if (value === undefined || value === null || value === "") return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return BigInt(raw);
  const list = Array.isArray(value) ? value : raw.split(/[,|]+/);
  let bits = 0n;
  for (let item of list) {
    item = String(item ?? "").trim().toUpperCase().replace(/[ -]+/g, "_");
    if (!item) continue;
    if (item === "ALL") { bits |= (1n << 41n) - 1n; continue; }
    if (item === "NONE") continue;
    const b = PERM_BITS[item];
    if (b === undefined) throw new Error(`ไม่รู้จักชื่อสิทธิ์ "${item}" — ใช้ชื่อของ Discord เช่น VIEW_CHANNEL, SEND_MESSAGES, MANAGE_MESSAGES`);
    bits |= b;
  }
  return bits;
}

// แปลงรายการ overwrite ที่โมเดลเขียน (มีได้ทั้งชื่อ role/ชื่อสมาชิก/ชื่อสิทธิ์) → รูปที่ Discord รับ
async function normalizeOverwrites(env, input) {
  let arr = input;
  if (typeof arr === "string") {
    try { arr = JSON.parse(arr); } catch { throw new Error("overwrites ต้องเป็น JSON array เช่น [{\"role\":\"Core Team\",\"allow\":[\"VIEW_CHANNEL\"]}]"); }
  }
  if (!Array.isArray(arr)) throw new Error("overwrites ต้องเป็น array");
  const gid = await guildId(env);
  const roles = (await dc(env, "GET", `/guilds/${gid}/roles`).catch(() => [])) ?? [];
  const findRole = (name) => {
    const want = normChan(name);
    if (!want) return null;
    const hits = roles.filter((r) => normChan(r.name) === want);
    if (hits.length > 1) throw new Error(`ชื่อ role "${name}" ซ้ำ ${hits.length} ตัว — ระบุ role_id แทน`);
    return hits[0] ?? null;
  };
  const out = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    let type = raw.type;
    if (type === "role") type = 0;
    else if (type === "member" || type === "user") type = 1;
    type = Number(type) === 1 ? 1 : 0;
    let id = raw.id ?? raw.role_id ?? raw.user_id ?? raw.member;
    if (raw.role && !raw.id) {
      const hit = findRole(raw.role);
      if (!hit) throw new Error(`ไม่พบ role "${raw.role}" — ใช้ discord_api GET /guilds/{guild}/roles ดูรายชื่อ role`);
      id = hit.id;
      type = 0;
    }
    if (id === undefined || id === null || id === "") throw new Error("แต่ละ overwrite ต้องระบุว่าเป็นของใคร (id / role / user_id)");
    let idStr = String(id).trim();
    if (/^(everyone|@everyone|guild)$/i.test(idStr)) idStr = gid;
    else if (!/^\d{5,25}$/.test(idStr)) {
      const hit = findRole(idStr);
      if (hit) { idStr = hit.id; type = 0; }
      else if (type === 1) { idStr = (await resolveUserFull(env, idStr)).id; }
      else throw new Error(`ไม่พบ role "${idStr}" — ถ้าต้องการตั้งสิทธิ์ให้สมาชิก ให้ใส่ "type": 1 และ user_id เป็นตัวเลข`);
    }
    out.push({ id: idStr, type, allow: permBits(raw.allow ?? "0").toString(), deny: permBits(raw.deny ?? "0").toString() });
  }
  return out;
}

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
      // v15 Dynamic Identity + Memory Hygiene: ทุกครั้งที่เห็นชื่อเซิร์ฟเวอร์ —
      //   อัปเดต KV (แหล่งอ่านของ currentServerName) + ถ้าชื่อเปลี่ยนให้จด+ปิดความจำเก่า (self-healing)
      try {
        const snapshot = JSON.stringify({ name: g.name, members: g.approximate_member_count, online: g.approximate_presence_count, at: Date.now() });
        if (env.KV?.put) await env.KV.put("discord_guild", snapshot);
        const { invalidateGuildName } = await import("../memory/memory.js");
        const ren = await invalidateGuildName(env, { newName: g.name }).catch(() => ({ changed: false }));
        if (ren.changed) {
          await audit(env, "system", "guild_rename_detected", { from: ren.old, to: g.name }, true, "v15 self-healing identity").catch(() => {});
        }
      } catch { /* identity sync พังไม่กระทบข้อมูลหลักที่คืน */ }
      // v17 1C Thai-first: ผลลัพธ์ที่โมเดลเห็นเป็น "ภาษาไทยอ่านง่าย" เสมอ
      //   เดิม: คืน raw JSON อังกฤษล้วน (id|name|t4|cat) — 17% ของงาน done เก็บผลแบบนี้
      //   และเป็นต้นน้ำของการเล็ดอังกฤษถึงผู้ใช้ (หลักฐาน: 33/36 เคส raw ใน result มาจากเครื่องมือนี้)
      //   ใหม่: raw เก็บแยกใน KV (discord_guild_full) ให้เครื่องมืออื่นที่ต้องการ id จริงเรียกใช้ต่อได้
      const cats = Object.fromEntries(chs.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
      try {
        if (env.KV?.put) {
          await env.KV.put("discord_guild_full", JSON.stringify({
            at: Date.now(),
            guild: { id: g.id, name: g.name, members: g.approximate_member_count, online: g.approximate_presence_count },
            channels: chs.map((c) => ({ id: c.id, name: c.name, type: c.type, category: cats[c.parent_id] ?? null })),
            roles: roles.map((r) => ({ id: r.id, name: r.name })),
          }));
        }
      } catch { /* KV พัง — ไม่กระทบผลหลัก */ }
      const TH_TYPE = { 0: "ช่องข้อความ", 2: "ช่องเสียง", 4: "หมวด", 5: "ช่องประกาศ", 13: "เวที", 15: "ฟอรัม" };
      const chLines = chs
        .filter((c) => c.type !== 4)
        .map((c) => `  · #${c.name} (${TH_TYPE[c.type] ?? "ชนิด " + c.type})${cats[c.parent_id] ? ` — หมวด: ${cats[c.parent_id]}` : ""}`)
        .join("\n");
      const catCount = chs.filter((c) => c.type === 4).length;
      const roleLines = roles
        .filter((r) => r.name !== "@everyone")
        .slice(0, 30)
        .map((r) => `  · ${r.name}`)
        .join("\n");
      return (
        `ภาพรวมเซิร์ฟเวอร์ "${g.name}"\n` +
        `สมาชิก ${g.approximate_member_count ?? "?"} คน · ออนไลน์ ${g.approximate_presence_count ?? "?"} คน · ` +
        `${catCount} หมวด · ${chs.length - catCount} ช่อง · ${roles.length} บทบาท\n\n` +
        `รายชื่อช่อง:\n${chLines}\n\n` +
        `บทบาท (role):\n${roleLines || "  · (ไม่มีบทบาทเพิ่มเติม)"}`
      );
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
      // v19.4: กันโพสต์ซ้ำสองรอบ — ถ้างานนี้ผู้ใช้กำลังรอคำตอบอยู่ในช่องเดียวกัน
      //   ระบบส่ง "ข้อความสุดท้าย" ไปที่ช่องนั้นให้อยู่แล้ว (gateway/sendReply)
      //   โมเดลที่เรียก discord_send_message เองจะทำให้ผู้ใช้เห็นข้อความซ้ำ (เคสจริง 30 ธ.ค. 04:26 "สวัสดี" สองรอบ)
      if (ctx.taskId) {
        const row = (await sb(env, "GET", `agent_tasks?id=eq.${Number(ctx.taskId)}&select=reply_channel_id,source&limit=1`).catch(() => []))?.[0];
        if (row?.reply_channel_id && String(row.reply_channel_id) === String(ch.id) && ["owner", "member"].includes(String(row.source))) {
          return `ข้ามการส่ง: งานนี้ระบบจะส่งคำตอบสุดท้ายไปที่ ${channelLabel(ch)} ให้อยู่แล้ว — เขียนคำตอบเป็นข้อความปกติแทน (ไม่ต้องเรียก discord_send_message เอง)`;
        }
      }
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
  // v19.4: เครื่องมือจัดการสิทธิ์ช่อง — รับ "ชื่อ role/ชื่อสิทธิ์" แล้วแปลงเป็น bitfield เอง
  //   เคสจริง #406/#407: "จัดการสิทธิ์ให้เหมือนช่อง ai-staff" ล้มทั้งสองครั้งเพราะไม่มีเครื่องมือนี้
  discord_set_permissions: {
    risk: "low", roles: ["ceo", "coo", "cto", "chro"],
    desc: "จัดการสิทธิ์การเข้าถึงช่อง (permission overwrites) — ใช้ทันทีเมื่อผู้ใช้ขอ 'จัดการ/ตั้ง/คัดลอก/แก้สิทธิ์ช่อง' หรือ 'ให้เหมือนช่อง X' · วิธีใช้: (1) copy_from=ช่องต้นแบบ → คัดลอกสิทธิ์ทั้งชุดมาทับ (2) overwrites=[{\"role\":\"Core Team\",\"allow\":[\"VIEW_CHANNEL\",\"SEND_MESSAGES\"],\"deny\":[\"MANAGE_MESSAGES\"]}] หรือ {\"id\":\"@everyone\",\"deny\":[\"VIEW_CHANNEL\"]} → ตั้งเอง (ใช้ชื่อสิทธิ์ Discord ได้เลย ไม่ต้องคำนวณ bitfield) · อย่าใช้ discord_api ทำเรื่องสิทธิ์ช่อง",
    args: {
      channel: "ช่องเป้าหมาย (id หรือชื่อ)",
      copy_from: "(ถ้ามี) ช่องต้นแบบ — คัดลอก permission_overwrites ทั้งชุดจากช่องนี้",
      overwrites: "(ถ้ามี) JSON array ของสิทธิ์ที่จะตั้ง เช่น [{\"role\":\"Core Team\",\"allow\":[\"VIEW_CHANNEL\",\"SEND_MESSAGES\"]}]",
      mode: "(ถ้ามี) replace=ทับทั้งชุด (ค่าเริ่มต้นเมื่อมี copy_from) | merge=รวมกับของเดิม",
    },
    async run(env, a, ctx) {
      const ch = await resolveChannelFull(env, needArg(a, "channel"));
      if ((await protectedSet(env)).has(ch.id)) throw new Error("ช่องนี้เป็นช่องที่ระบบป้องกันไว้ — แก้สิทธิ์ช่องระบบไม่ได้");
      const mode = String(a.mode ?? (a.copy_from ? "replace" : "merge")).toLowerCase();
      const current = (await dc(env, "GET", `/channels/${ch.id}`).catch(() => null))?.permission_overwrites ?? [];
      const toOverwrite = (o) => ({ id: String(o.id), type: o.type === 1 ? 1 : 0, allow: String(o.allow ?? "0"), deny: String(o.deny ?? "0") });
      let next = [];
      if (a.copy_from) {
        const src = await resolveChannelFull(env, a.copy_from);
        next = ((await dc(env, "GET", `/channels/${src.id}`)).permission_overwrites ?? []).map(toOverwrite);
      } else if (mode === "merge") {
        next = current.map(toOverwrite);
      }
      if (a.overwrites) {
        const extra = await normalizeOverwrites(env, a.overwrites);
        for (const e of extra) {
          const i = next.findIndex((o) => o.id === e.id && o.type === e.type);
          if (i >= 0) next[i] = e; else next.push(e);
        }
      }
      if (!next.length) throw new Error("ต้องระบุ copy_from หรือ overwrites อย่างน้อยหนึ่งอย่าง (ถ้าต้องการล้างสิทธิ์ทั้งหมดให้ระบุ mode=replace พร้อม overwrites=[{\"id\":\"@everyone\"}])");
      // กันบอทล็อกตัวเองออกจากช่อง: บอทต้องเห็น+พิมพ์ได้เสมอ
      const cfg = await getConfig(env);
      const must = permBits(["VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY", "EMBED_LINKS", "ATTACH_FILES"]);
      if (cfg.bot_id) {
        const i = next.findIndex((o) => o.type === 1 && o.id === String(cfg.bot_id));
        if (i >= 0) {
          next[i] = { ...next[i], allow: ((BigInt(next[i].allow) | must) & ~BigInt(next[i].deny)).toString(), deny: (BigInt(next[i].deny) & ~must).toString() };
        } else {
          const everyone = next.find((o) => o.type === 0 && o.id === String(cfg.guild_id));
          if (everyone && (BigInt(everyone.deny) & (1n << 10n))) {
            next.push({ id: String(cfg.bot_id), type: 1, allow: must.toString(), deny: "0" });
          }
        }
      }
      await dc(env, "PATCH", `/channels/${ch.id}`, { permission_overwrites: next }, `${ctx.role} agent: ตั้งสิทธิ์ช่อง`);
      // สรุปเป็นภาษาคน (แปลง bitfield กลับเป็นชื่อสิทธิ์หลัก)
      const roles = (await dc(env, "GET", `/guilds/${await guildId(env)}/roles`).catch(() => [])) ?? [];
      const roleName = (id) => roles.find((r) => r.id === String(id))?.name ?? (String(id) === String(cfg.guild_id) ? "@everyone" : `id ${id}`);
      const NAMES = ["VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY", "MANAGE_MESSAGES", "MANAGE_CHANNELS", "CONNECT", "SPEAK", "MENTION_EVERYONE", "ADMINISTRATOR"];
      const bitsToNames = (bits) => {
        const b = BigInt(bits || "0");
        const hit = NAMES.filter((n) => (b & PERM_BITS[n]) !== 0n);
        return hit.length ? hit.join("+") : "—";
      };
      const lines = next.map((o) => `${o.type === 1 ? "สมาชิก" : "role"} ${o.type === 1 ? o.id : roleName(o.id)} → อนุญาต: ${bitsToNames(o.allow)} · ห้าม: ${bitsToNames(o.deny)}`);
      return `ตั้งสิทธิ์ ${channelLabel(ch)} เรียบร้อย (${next.length} รายการ):\n${lines.join("\n")}`;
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
    desc: "ลบช่อง (ถาวร ย้อนไม่ได้ — ผ่านการ์ดยืนยัน 2 ชั้นเสมอ: ดูเป้าหมายเต็ม + พิมพ์ชื่อช่องยืนยัน แม้ owner สั่งเองก็ตาม)",
    args: { channel: "id หรือชื่อเต็มของช่อง", reason: "เหตุผล" },
    async run(env, a, ctx) {
      const ch = await resolveChannelFull(env, needArg(a, "channel"));
      if ((await protectedSet(env)).has(ch.id)) throw new Error("ช่องนี้เป็นช่องที่ระบบป้องกันไว้");
      await dc(env, "DELETE", `/channels/${ch.id}`, undefined, a.reason || `${ctx.role} agent`);
      // v13: invalidation ความจำ — จด fact ใหม่ + ปิด fact เก่าที่อ้าง id/ชื่อช่องนี้ (กัน AI ใช้ id เก่าตอบผิด)
      await invalidateChannelFacts(env, { channelId: ch.id, channelName: ch.name, event: "deleted" }).catch(() => {});
      return `ลบช่อง ${channelLabel(ch)} เรียบร้อย (เก็บ snapshot ไว้กู้ชื่อ/ตำแหน่งได้ และจดความจำว่า id เก่าใช้ไม่ได้แล้ว)`;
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
  // ───── v10 (ระยะ 0 ข้อ 2): resolve_user — แปลงชื่อ/owner/id → user_id จริง ─────
  //   แก้จุดตายของงาน #257 (โมเดลเดา endpoint เองจน 400) และ #269 (ขอ id จากผู้ใช้ทั้งที่ระบบรู้จัก)
  resolve_user: {
    risk: "low", roles: ROLES,
    desc: "แปลงชื่อสมาชิก/\"owner\"/id → รหัสผู้ใช้ (user_id) จริงจาก Discord — ใช้ก่อนเรียก dm_user หรือเครื่องมือที่ต้องการ user_id เสมอ (เช่น ผู้ใช้พูดถึงตัวเอง/เจ้าของ ให้ค้นด้วยชื่อหรือคำว่า owner ได้เลย ไม่ต้องถามผู้ใช้ขอรหัส)",
    args: { query: "ชื่อสมาชิก หรือ \"owner\" หรือ user_id (ตรวจว่ายังอยู่จริง)" },
    async run(env, a) {
      const u = await resolveUserFull(env, needArg(a, "query"));
      return `user_id = ${u.id}${u.owner ? " (เจ้าของเซิร์ฟเวอร์)" : ` (${u.name})`} — ใช้รหัสนี้กับ dm_user หรือเครื่องมืออื่นได้เลย`;
    },
  },
  dm_user: {
    risk: "low", roles: ROLES,
    desc: "ส่งข้อความส่วนตัว (DM) หาสมาชิกโดยตรง — ใช้ตอบ/ติดต่อสมาชิกนอกช่อง เช่น owner ขอให้ติดต่อเขาทาง DM หรือส่งข้อมูลส่วนตัวให้สมาชิก (ภาษาไทย สุภาพ ไม่สแปม) · user_id รับได้ทั้งรหัสตัวเลข, \"owner\", หรือชื่อสมาชิก — ถ้าไม่แน่ใจให้เรียก resolve_user ก่อน",
    args: { user_id: "รหัสสมาชิก (id) หรือ \"owner\" หรือชื่อสมาชิก", message: "ข้อความภาษาไทย" },
    async run(env, a, ctx) {
      // v10 (ระยะ 0 ข้อ 2): ผ่าน resolver — ผู้ใช้พูดว่า "DM มาหาฉัน" ก็ส่งได้เลยโดยไม่ต้องถามรหัสกลับ (แก้งาน #269)
      const u = await resolveUserFull(env, String(needArg(a, "user_id")));
      const uid = u.id;
      // v10b: DM หาบัญชี AI ทีมตัวเอง = วนหลุ้ย (บอทคุยกับบอท ผู้ใช้ไม่เห็น)
      //   เคสจริงงาน #282: owner สั่ง "ให้ COO DM มาหาฉัน" — ถ้า CEO ไปส่ง DM ให้บัญชี COO เอง
      //   ผู้ใช้จะไม่ได้รับอะไรเลย ทั้งที่เจตนาคือ DM หา "คนสั่ง" — เตือนให้ส่งหาผู้ใช้แทน
      if (u.teamBot) {
        throw new Error(`ปลายทางเป็นบัญชี AI ทีม (${u.name}) ไม่ใช่คน — ถ้าผู้ใช้ขอให้ "ส่ง DM มาหาเขา" ให้ resolve_user ด้วยชื่อผู้ใช้จริงหรือ "owner" แล้วส่งหาผู้ใช้คนนั้นแทน`);
      }
      const msg = await safeText(env, String(needArg(a, "message")).slice(0, 1800), { where: "dm_user" });
      await dmUser(env, uid, `**[ORDIVERITH ส่งถึงคุณ]**\n${msg}`);
      return `ส่ง DM เรียบร้อยแล้ว (ถึง ${u.owner ? "owner" : u.name})`;
    },
  },
  discord_api: {
    risk: "low", roles: ROLES,
    desc: "เรียก Discord API โดยตรงแบบสากล — ทำได้ทุกอย่างที่บอททำได้: แก้ข้อความ (PATCH /channels/{id}/messages/{mid}), reaction (/reactions/emoji/@me), pin, thread, ปักหมุด, emoji ของเซิร์ฟเวอร์, webhook, กิจกรรม, ดึงข้อความเก่า, ปรับ role ฯลฯ · path ไม่ต้องมี /api/v10 นำหน้า · เขียน path แทน id ได้: {guild} {me} · ⚠️ สำหรับตั้ง/คัดลอกสิทธิ์ช่อง ให้ใช้ discord_set_permissions แทน (รับชื่อ role/ชื่อสิทธิ์ได้เลย)",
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
      // v12: โมเดลมักใส่ "ชื่อช่อง" แทน id (เช่น /channels/ai-staff/messages) — resolve ให้อัตโนมัติ
      //   ตามปรัชญา v12: AI ต้องทำงานได้จริงไม่ตัน เครื่องมือใจดีกับรูปแบบที่ใช้จริง
      raw = await replaceChannelNames(env, raw);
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
      // v12: GET/HEAD ห้ามมี body — โมเดลบางครั้งใส่มา ให้ตัดทิ้งแทนการพังทั้งคำสั่ง
      if (["GET", "HEAD"].includes(method)) body = undefined;
      else if (a.body !== undefined && a.body !== null && String(a.body).trim()) {
        if (typeof a.body === "object") body = a.body;
        else {
          try { body = JSON.parse(String(a.body)); } catch { throw new Error("body ต้องเป็น JSON object เช่น {\"topic\":\"...\",\"rate_limit_per_user\":5}"); }
        }
      }
      // v19.4: ถ้าโมเดลใช้ประตูสากลตั้งสิทธิ์ช่องเอง ให้แปลงชื่อ role/ชื่อสิทธิ์เป็น bitfield ให้
      //   (เคสจริง #406: allow:["VIEW_CHANNEL"] + id:"role_id" → Discord 400 ทั้งคำสั่ง)
      if (body && Array.isArray(body.permission_overwrites)) {
        body = { ...body, permission_overwrites: await normalizeOverwrites(env, body.permission_overwrites) };
      } else if (body && (body.allow !== undefined || body.deny !== undefined)) {
        body = { ...body, allow: permBits(body.allow ?? "0").toString(), deny: permBits(body.deny ?? "0").toString() };
      }
      // v19.4: placeholder ที่แทนไม่ได้ = บอกตรง ๆ ก่อนยิง Discord (เดิมได้ 400 "NUMBER_TYPE_COERCE" ที่อ่านไม่ออก)
      const leftoverPh = raw.match(/\{[a-z_]+\}/i);
      if (leftoverPh) {
        throw new Error(`path ยังมี placeholder ${leftoverPh[0]} ที่แทนค่าไม่ได้ — ใส่ id ตัวเลขหรือชื่อช่อง/role แทน (ระบบแปลงชื่อให้เอง) หรือใช้เครื่องมือ discord_set_permissions สำหรับเรื่องสิทธิ์ช่อง`);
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
      // v10.2 ระยะ 2 (A2A envelope): delegate เดิมส่งแค่ user_id/ช่อง — ไม่ส่งชื่อผู้ใช้และข้อความต้นทาง
      //   ผู้รับต้องเดาว่า "ผู้ใช้" ที่ได้ยินมาคือใคร ตอนนี้สารมีบริบทครบชุด (walk-to-root หาต้นกำเนิด)
      const userCtx = await userContextOf(env, ctx.taskId);
      const goal = a2aEnvelope({ from: ctx.role, kind: "delegate", payload: String(needArg(a, "goal")).slice(0, 1200), userCtx }) +
        `\n(งานนี้ถูกมอบหมายโดยตรง — ลงมือทำจริงทันที แล้วรายงานผลเป็นรูปธรรม: ทำอะไรแล้ว ได้ผล/ข้อมูลอะไร ขั้นต่อไปคืออะไร ห้ามตอบ NOOP ถ้ายังไม่ได้ลงมือ ถ้าทำไม่ได้จริงให้บอกเหตุผลชัดๆ)`;
      const row = await sb(env, "POST", "agent_tasks", {
        role: to,
        goal,
        source: "delegate",
        parent_id: ctx.taskId ?? null,
        requester_role: ctx.role,
        depth: (p.depth ?? 0) + 1,
        reply_channel_id: p.reply_channel_id ?? null,
        reply_message_id: p.reply_message_id ?? null,
        user_id: userCtx?.user_id ?? p.user_id ?? null,
        history: a2aHistory(userCtx, `[มอบงานจาก ${ctx.role.toUpperCase()}] ${String(needArg(a, "goal")).slice(0, 1200)}`),
      });
      const id = row?.[0]?.id;
      nudgeScheduler(env).catch(() => {}); // v15: งานลูกเข้าคิว → ปลุก DO (เผื่องบแม่หมดก่อน ลูกได้รันต่อทันที)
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
      // v10 (ระยะ 0 ข้อ 1): เทมเพลตใหม่ — แก้ต้นตอ NOOP ปลอม (งาน #274: COO ตอบ "จะส่ง DM ทันที"
      //   แต่ไม่ลงมือ จบงาน done เฉยๆ เพราะเทมเพลตเดิมสั่ง "ตอบรับสั้นๆ ... ตอบสั้นๆ ว่า NOOP")
      //   หลักใหม่: ข้อความที่มี "คำขอให้ลงมือ" ต้องถูกลงมือจริงในรอบนี้ (เรียกเครื่องมือทันที)
      //   ส่วนข้อมูลประกอบ/ไม่มีอะไรต้องทำเท่านั้นที่ตอบรับสั้นได้ — ด่านตรวจใน guard.js บังคับรอง (ดู actionResultGate)
      // v10.2 ระยะ 2 (A2A envelope): เดิม message_colleague ทิ้งบริบทผู้ใช้ทั้งหมด
      //   ผู้รับไม่รู้เลยว่าเรื่องนี้เกี่ยวกับผู้ใช้คนไหน คุยในช่องไหน — ตอนนี้แนบครบทุกครั้ง
      //   (walk-to-root: ถ้างานต้นทางเป็นงานต่อจากงานอื่น จะปีนขึ้นหาบริบทผู้ใช้ตั้งต้นให้)
      const p = await taskCtx(env, ctx.taskId);
      const userCtx = await userContextOf(env, ctx.taskId);
      const row = await sb(env, "POST", "agent_tasks", {
        role: to,
        goal: a2aEnvelope({ from: ctx.role, kind: "message", payload: msg, userCtx }) +
          `\n(อ่านแล้ว: ถ้าข้อความมีคำขอให้ลงมือ เช่น ส่ง DM/สร้าง/ตรวจ/รายงาน — ให้เรียกเครื่องมือทำจริงทันทีในรอบนี้แล้วตอบด้วยผลจริง ห้ามตอบแค่ "รับทราบ จะทำ" แล้วจบ หากไม่รู้ user_id ให้ใช้ resolve_user ก่อน; ถ้าเป็นแค่ข้อมูลประกอบที่ไม่มีอะไรต้องทำ ให้จดจำสิ่งที่เกี่ยวข้องกับงานของคุณด้วย note_write แล้วตอบสั้นๆ ว่า NOOP)`,
        source: "colleague",
        requester_role: ctx.role,
        // v10.2: มี parent จริงเมื่อมาจากงานอื่น + บริบทผู้ใช้ติดไปกับสาร (ผู้รับ DM ตอบผู้ใช้รายนั้นได้เลย)
        parent_id: ctx.taskId ?? null,
        depth: (p?.depth ?? 0) + 1,
        reply_channel_id: p?.reply_channel_id ?? null,
        user_id: userCtx?.user_id ?? p?.user_id ?? null,
        history: a2aHistory(userCtx, `[ข้อความจาก ${ctx.role.toUpperCase()}] ${msg}`),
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
      // v10.2 ระยะ 2 (A2A envelope): ดึงบริบทผู้ใช้ต้นทางมาแนบไปกับสารเสมอ
      //   เดิม ask_colleague ทิ้ง user_id/ช่องตอบกลับทั้งหมด — เพื่อนทำงานให้แล้วส่งผลไม่ถึงผู้ใช้
      const p = await taskCtx(env, ctx.taskId);
      const userCtx = await userContextOf(env, ctx.taskId);
      if (ctx.taskId) {
        depth = p?.depth ?? 0;
      }
      if (depth >= 3) throw new Error("ห่วงโซ่การถามลึกเกินไป (สูงสุด 3 ชั้น) ให้สรุปเท่าที่มีแล้วตอบเอง");
      const q = String(needArg(a, "question")).slice(0, 1200);
      const goal = a2aEnvelope({ from: ctx.role, kind: "ask", payload: q, userCtx }) +
        `\n(ตอบสั้น ตรงประเด็น อิงข้อมูลจริงที่ตรวจได้)`;
      const row = (await sb(env, "POST", "agent_tasks", {
        role: to,
        goal,
        source: "colleague",
        parent_id: ctx.taskId ?? null,
        requester_role: ctx.role,
        depth: depth + 1,
        // v10.2: บริบทผู้ใช้ติดไปกับสาร — ผู้ตอบส่งผลถึงผู้ใช้ได้เอง (เดิมทิ้งไปหมด)
        reply_channel_id: p?.reply_channel_id ?? null,
        user_id: userCtx?.user_id ?? p?.user_id ?? null,
        history: a2aHistory(userCtx, `[คำถามจาก ${ctx.role.toUpperCase()}] ${q}`),
      }))?.[0];
      const id = row?.id;
      nudgeScheduler(env).catch(() => {}); // v15: คำถามข้ามฝ่ายเข้าคิว → ปลุก DO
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
    desc: "อ่านข้อมูลจาก Cloudflare API (GET) — path ต้องขึ้นต้นด้วยเส้นทางที่ cf_list_routes คืนให้เท่านั้น (v14: ปิดช่องเดา 404)",
    args: { path: "เส้นทาง API จาก cf_list_routes" },
    async run(env, a) {
      // v8: CF_ACCOUNT_ID ยังเป็น placeholder ใน production → บอกวิธีแก้ชัด แทน error 404 ลึกลับ
      if (!env.CF_ACCOUNT_ID || /your_account_id|xxx|example/i.test(String(env.CF_ACCOUNT_ID))) {
        throw new Error("CF_ACCOUNT_ID ยังไม่ได้ตั้งค่าจริง (ยังเป็นค่า placeholder) — ให้ owner รัน: npx wrangler secret put CF_ACCOUNT_ID หรือตั้ง Vars ในหน้า Cloudflare dashboard → Workers → ordiverith-ai-csuite → Settings → Variables (ค่าจริงคือ account id ของ Cloudflare 32 ตัวอักษร)");
      }
      // v14 ระยะ 2 (poka-yoke): path ต้องอยู่ใน registry จริง — ค่าใกล้เคียงระบบแนะนำ ค่าโก่งปฏิเสธพร้อมรายการที่ใช้ได้
      //   (audit จริง: cf_get ล้ม 85% โดย 21 ครั้งเป็น 404 No route — โมเดลเดา URI เอง)
      const path = String(needArg(a, "path"));
      const check = await validateCfPath(env, path);
      if (!check.ok) throw new Error(check.message);
      const out = await cfApi(env, "GET", check.path);
      return JSON.stringify(out).slice(0, 1800);
    },
  },
  cf_list_routes: {
    risk: "low", roles: ["cto"],
    desc: "v14: แสดงเส้นทาง Cloudflare API ที่ใช้ได้จริง (prefix registry จาก account นี้) — เรียกก่อน cf_get ทุกครั้ง แล้วใช้ path จากที่นี่",
    args: {},
    async run(env, a) {
      const routes = await cfRouteRegistry(env);
      return `เส้นทางที่ใช้ได้ (แทน {account} ด้วย account id จริง ระบบแทนให้อัตโนมัติ):\n` + routes.join("\n");
    },
  },
  cf_write: {
    risk: "high", roles: ["cto"],
    desc: "เขียน/แก้ Cloudflare API (POST/PUT/PATCH/DELETE) เช่น ตั้ง cron — path ต้องมาจาก cf_list_routes เข้าคิวก่อน",
    args: { method: "POST|PUT|PATCH|DELETE", path: "เส้นทางจาก cf_list_routes", body: "JSON object (ถ้ามี)" },
    async run(env, a) {
      const method = String(needArg(a, "method")).toUpperCase();
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("method ไม่ถูกต้อง");
      // v14 ระยะ 2: คำสั่งเขียนก็ต้องผ่าน registry เหมือนกัน (เขียนผิดที่แย่กว่าอ่านผิด)
      const check = await validateCfPath(env, String(needArg(a, "path")));
      if (!check.ok) throw new Error(check.message);
      const out = await cfApi(env, method, check.path, a.body);
      return JSON.stringify(out).slice(0, 1800);
    },
  },
  db_select: {
    risk: "low", roles: ["cto"],
    desc: "อ่านตารางใน Supabase — table ต้องเป็นชื่อจาก db_list_tables เท่านั้น (v14: ปิดช่องเดาชื่อตาราง) และ query เช่น select=*&order=id.desc&limit=10",
    args: { table: "ชื่อตารางจาก db_list_tables", query: "query string" },
    async run(env, a) {
      const table = String(needArg(a, "table"));
      if (!/^[a-z_]+$/.test(table)) throw new Error("ชื่อตารางไม่ถูกต้อง (a-z กับ _ เท่านั้น)");
      // v14 ระยะ 2 (poka-yoke): ต้องเป็นตารางที่มีอยู่จริง — ใกล้เคียงแนะนำ โก่งปฏิเสธพร้อมรายการ
      //   (audit จริง: db_select ล้ม 44% เพราะเดาชื่อตาราง เช่น 'settings' ที่ไม่มีจริง)
      const known = await dbTableRegistry(env);
      if (!known.includes(table)) {
        const near = known.filter((t) => t.slice(0, 4) === table.slice(0, 4) || table.includes(t) || t.includes(table.split("_")[0]));
        throw new Error(`ไม่มีตารางชื่อ "${table}" — ตารางที่มีจริง: ${known.join(", ")}${near.length ? ` (ใกล้เคียง: ${near.join(", ")})` : ""} เรียก db_list_tables ดูรายการเต็มได้`);
      }
      const rows = await sb(env, "GET", `${table}?${String(a.query ?? "select=*&limit=10").replace(/[\r\n]/g, "")}`);
      return JSON.stringify(rows).slice(0, 1800);
    },
  },
  db_list_tables: {
    risk: "low", roles: ["cto"],
    desc: "v14: แสดงตาราง Supabase ที่มีจริงในระบบ — เรียกก่อน db_select ทุกครั้ง แล้วใช้ชื่อจากที่นี่",
    args: {},
    async run(env, a) {
      const known = await dbTableRegistry(env);
      return `ตารางที่มีจริง: ${known.join(", ")}`;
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

// ───── v14 ระยะ 2: Registry ปิดช่องเดา (poka-yoke ตามงานวิจัย MAST/Anthropic ACI) ─────
// audit จริง: cf_get ล้ม 85% (เดา URI), db_select ล้ม 44% (เดาชื่อตาราง)
// → ค่าที่เป็นไปได้ต้องมาจากระบบจริง ไม่ใช่การเดาของโมเดล

// แคช registry ใน KV 5 นาที (กันยิง CF API ทุกครั้ง)
const REGISTRY_TTL_MS = 5 * 60e3;

// เส้นทาง Cloudflare ที่ใช้ได้จริง — prefix ตรวจกับ {account} แล้วระบบแทนค่าให้
const CF_ROUTES = [
  "/accounts/{account}/workers/scripts",
  "/accounts/{account}/workers/scripts/{script_name}",
  "/accounts/{account}/workers/scripts/{script_name}/schedules",
  "/accounts/{account}/workers/scripts/{script_name}/settings",
  "/accounts/{account}/workers/deployments/by-script/{script_name}",
  "/accounts/{account}/workers/durable_objects/namespaces",
  "/accounts/{account}/workers/kv/namespaces",
  "/accounts/{account}/workers/kv/namespaces/{namespace_id}/keys",
  "/accounts/{account}/workers/queues",
  "/accounts/{account}/workers/analytics",
  "/accounts/{account}/crons",
  "/accounts/{account}/rulesets",
  "/accounts/{account}/firewall/access_rules/rules",
  "/accounts/{account}/storage/kv/namespaces",
  "/accounts/{account}/d1/database",
  "/accounts/{account}/r2/buckets",
  "/accounts/{account}/members",
  "/accounts/{account}/tokens/verify",
  "/user/tokens/verify",
  "/user/subscriptions",
  "/zones",
  "/zones/{zone_id}/dns_records",
];

async function cfRouteRegistry(env) {
  // KV แคช — รายการเส้นทางคงที่ตาม account จริง ๆ แต่เก็บแคชเผื่ออนาคตขยาย dynamic
  if (env.KV) {
    const hit = await env.KV.get("v14:cf_routes", "json").catch(() => null);
    if (Array.isArray(hit) && hit.length) return hit;
    await env.KV.put("v14:cf_routes", JSON.stringify(CF_ROUTES), { expirationTtl: 3600 }).catch(() => {});
  }
  return CF_ROUTES;
}

// ตรวจ path กับ registry: คืน {ok, path} หรือ {ok:false, message} พร้อมแนะนำค่าใกล้เคียง
async function validateCfPath(env, rawPath) {
  let p = String(rawPath ?? "").trim().replace(/^\/?/, "/");
  if (!p.startsWith("/")) p = "/" + p;
  // แทน account จริง/placeholder ให้เป็นรูป {account} ก่อนเทียบ
  const norm = p.replace(env.CF_ACCOUNT_ID ?? "___", "{account}").replace(/\/accounts\/\d{20,}\//, "/accounts/{account}/");
  // หา prefix ที่ตรง (รองรับ sub-path เช่น /accounts/{account}/workers/scripts/xxx/settings)
  const match = CF_ROUTES.find((r) => {
    const rParts = r.split("/").filter(Boolean);
    const pParts = norm.split("/").filter(Boolean);
    if (pParts.length < rParts.length) return false;
    return rParts.every((seg, i) => (seg.startsWith("{") ? true : seg === pParts[i]));
  });
  if (match) return { ok: true, path: p };
  // ไม่ตรง — หาค่าใกล้เคียง (หลัก segment แรก ๆ เหมือน) เพื่อแนะนำ
  const head = norm.split("/").slice(0, 3).join("/");
  const near = [...new Set(CF_ROUTES.filter((r) => r.startsWith(head)).concat(CF_ROUTES.filter((r) => r.includes(norm.split("/")[2] ?? "___"))))].slice(0, 5);
  return {
    ok: false,
    message: `path "${rawPath}" ไม่อยู่ในเส้นทางที่รองรับ — เรียก cf_list_routes ดูรายการเต็ม${near.length ? ` (ใกล้เคียง: ${near.join(" | ")})` : ""}`,
  };
}

// ตาราง Supabase ที่มีจริง — ตรวจสดครั้งแรกแล้วแคช (ใช้ agent_audit ซึ่งมีจริงทุกตารางแค่ตรวจ 405)
//   วิธี: ลอง GET แบบ select=id&limit=1 ต่อตาราง — ตารางไหนตอบ 200/206 = มีจริง
const DB_TABLES_CANDIDATES = [
  "agent_tasks", "agent_audit", "agent_config", "agent_pending", "agent_memory",
  "agent_grants", "agent_denials", "agent_initiatives", "agent_meetings", "agent_usage",
];
async function dbTableRegistry(env) {
  if (env.KV) {
    const hit = await env.KV.get("v14:db_tables", "json").catch(() => null);
    if (Array.isArray(hit) && hit.length) return hit;
  }
  const found = [];
  await Promise.all(DB_TABLES_CANDIDATES.map(async (t) => {
    try {
      const r = await sb(env, "GET", `${t}?select=id&limit=1`);
      if (Array.isArray(r)) found.push(t);
    } catch { /* ไม่มีตารางนี้ — ข้าม */ }
  }));
  const list = found.sort();
  if (env.KV && list.length) await env.KV.put("v14:db_tables", JSON.stringify(list), { expirationTtl: Math.round(REGISTRY_TTL_MS / 1000) }).catch(() => {});
  return list.length ? list : DB_TABLES_CANDIDATES; // KV/ตรวจสดพังหมด → ยอมให้รายการเดิม (fail-open อ่านอย่างเดียว ไม่เสี่ยง)
}

// ───── v16 (P1-1): นโยบายแจ้งเตือน 3 ระดับ — "ส่งเมื่อจำเป็นจริง" ─────
//   หลัก SRE: ทุกแจ้งเตือนต้อง actionable + urgent ไม่งั้นเป็น dashboard/log
//   🔴 page   = ผู้พัฒนาต้องตัดสินใจ/รู้ทันที (ส่งเลย)
//   🟡 digest = ตามได้ทีหลัง → รวมกันส่งเป็นก้อนเดียว (dedup ในตัว)
//   ⚪ log    = ระบบจัดการเองได้ → เข้า audit อย่างเดียว ไม่โพสต์เลย
//   dev_mode (config dev_mode=true): ทุกระดับส่งทันทีเหมือนเดิม — ใช้ตอนพัฒนา/ทดสอบระบบ
//   จำแนกระดับจากหน้าตาข้อความ (ทุกจุดเรียกเดิมไม่ต้องแก้) + บังคับระดับผ่าน opts.level
const ALERT_PAGE_RE = /(ทุกชั้นโมเดลตาย|ALL_DEAD|การ์ด #\d+|รอเจ้าของ|ส่งเข้าด่านยืนยัน|🛑|เตะสมาชิก|แบนสมาชิก|ลบช่อง|ลบ role)/i;
const ALERT_DIGEST_RE = /(🔁|⏸️|😴|Quota Gate|VERIFY\]|ตีกลับ|พักและจะกลับมา|⚠️ ทำงานไม่สำเร็จ|โมเดล\/เครือข่ายมีปัญหา|อัปเดตสถานะโครงการ|🗂️|ไอเดีย|ข้อเสนอ)/i;
const ALERT_LOG_RE = /(📤[^\n]{0,40}รายงานผลงาน|heartbeat|รอบตรวจ|ปลุกระบบตื่น|failover สำเร็จ|จบสถานะ)/i;

function alertLevelOf(message, forced) {
  if (forced === "page" || forced === "digest" || forced === "log") return forced;
  const t = String(message ?? "");
  if (ALERT_LOG_RE.test(t)) return "log";
  if (ALERT_PAGE_RE.test(t)) return "page";
  if (ALERT_DIGEST_RE.test(t)) return "digest";
  return "digest"; // ไม่รู้จัก = กลาง ๆ → digest (กันโพสต์ตลอดเวลา แต่ไม่ทำหาย)
}

// dedup: เหตุการณ์เดียวกัน (key เดียวกัน) ภายใน 60 นาที → รวมเป็น "×N ครั้ง" ใน digest
//   key = ข้อความตัด id/ตัวเลขออก (งาน #312 กับ #313 ที่เหตุผลเดียวกัน = สแปมเดียวกัน เคสจริง 26 ธ.ค.)
const DIGEST_STORE = new Map(); // key → { count, first, sample, until }
const DEDUP_WINDOW_MS = 60 * 60 * 1000;
function digestKey(message) {
  return String(message ?? "")
    .replace(/#\d+/g, "#N")      // งาน/การ์ด id
    .replace(/\d{2,}/g, "N")     // เลขยาว (id/timestamp)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

async function postStaff(env, message, opts = {}) {
  const cfg = await getConfig(env);
  const level = alertLevelOf(message, opts.level);
  const devMode = cfg.dev_mode === true || cfg.dev_mode === "true";

  // ⚪ log: ระบบจัดการเองได้ → ไม่โพสต์ (audit ยังเก็บแยกที่จุดเรียกอยู่แล้ว)
  if (level === "log" && !devMode) return null;

  // 🟡 digest: เก็บเข้าคิว → ส่งรวมกันก้อนเดียวโดย flushDigest (dev_mode = ส่งเลยตามเดิม)
  if (level === "digest" && !devMode) {
    const key = digestKey(message);
    const now = Date.now();
    const rec = DIGEST_STORE.get(key);
    if (rec && now < rec.until) {
      rec.count++;
      rec.until = now + DEDUP_WINDOW_MS; // อายุยืดถ้าเรื่องยังเดินทางต่อ (เหมือน alert grouping)
    } else {
      DIGEST_STORE.set(key, { count: 1, first: now, until: now + DEDUP_WINDOW_MS, sample: String(message ?? "") });
    }
    return null;
  }

  // 🔴 page (+ dev_mode ทุกระดับ): ส่งทันที — ผ่านด่านตรวจขาออกกัน JSON/secret เหมือนเดิม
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

// ส่ง digest ที่ค้างในคิว — เรียกจากรอบ cron/scheduler
//   เงื่อนไข: เก็บสะสมอย่างน้อย 30 นาทีก่อนส่งรวม (กัน digest เศษ ๆ) · สูงสุด 12 แถว/ก้อน
async function flushDigest(env) {
  const cfg = await getConfig(env);
  const devMode = cfg.dev_mode === true || cfg.dev_mode === "true";
  if (devMode || !cfg.staff_channel_id || !env.DISCORD_BOT_TOKEN) return;
  const now = Date.now();
  const ready = [];
  for (const [key, rec] of DIGEST_STORE) {
    if (now - rec.first >= 30 * 60 * 1000) {
      ready.push(rec);
      DIGEST_STORE.delete(key);
    }
  }
  if (!ready.length) return;
  const lines = ready
    .sort((a, b) => b.count - a.count)
    .slice(0, 12)
    .map((r) => {
      const one = r.sample.split("\n").filter((l) => l.trim()).slice(0, 2).join(" ").slice(0, 150);
      return `- ${one}${r.count > 1 ? ` (×${r.count} ครั้ง)` : ""}`;
    });
  const body = `🔔 **สรุปเหตุการณ์รอบนี้** (${ready.length} เรื่อง — รายละเอียดเต็มอยู่ใน log)\n${lines.join("\n")}`;
  const safe = await safeText(env, body, { where: "digest" });
  try {
    await sendMessage(env, cfg.staff_channel_id, safe, "staff digest");
  } catch (e) {
    console.error("flushDigest failed:", e.message);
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
  // v12: action ที่งาน v12 เรียกใช้บ่อย — โมเดลต้องเห็น schema จึงเรียกถูก
  //   (เคสจริง: งาน "ลบช่อง" โมเดลไม่รู้จัก discord_delete_channel → เดา /channels/{id} ผ่าน discord_api พัง)
  "discord_delete_channel", "discord_send_message", "discord_list_channels",
  // v19.4: จัดการสิทธิ์ช่องต้องอยู่ใน core — เดิมโมเดลมองไม่เห็นจึงเดาผ่าน discord_api แล้วล้มทุกครั้ง
  "discord_set_permissions",
  "note_write", "memory_search",
  "delegate", "my_delegations", "message_colleague", "ask_colleague",
  "propose_initiative", "initiative_list", "initiative_update",
  "call_meeting",
  // เฉพาะตำแหน่ง (กรองซ้ำกับ roles ใน toolsFor อยู่แล้ว)
  "db_select", "db_list_tables", "tool_stats",          // cto (+ceo ได้ tool_stats) — v14: list_* ช่วยปิดช่องเดา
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

// ───── v14 ระยะ 6: Circuit breaker ต่อเครื่องมือ (per-tool) ─────
// งานวิจัย production patterns: breaker แยกรายเครื่องมือ — เครื่องมือหนึ่งล้มติด ๆ
// ต้องพักตัวมันเอง ไม่ลากให้เครื่องมืออื่น (หรือทั้งระบบ) ตายตาม
// อยู่ใน isolate เดียวกัน (เหมือน breaker ของ provider) + เก็บสถานะใน Map
const TOOL_BREAKER = new Map(); // name → { fails, openUntil }
function toolBreakerCheck(name) {
  const st = TOOL_BREAKER.get(name);
  if (!st) return null;
  if (st.openUntil && Date.now() < st.openUntil) {
    return `เครื่องมือ ${name} พักชั่วคราวหลังล้มติดต่อกัน (circuit breaker) — เปิดใช้อีกครั้ง ${new Date(st.openUntil).toLocaleTimeString("th-TH")} ให้ใช้เครื่องมืออื่นแทนระหว่างนี้`;
  }
  return null;
}
function toolBreakerRecord(name, ok) {
  let st = TOOL_BREAKER.get(name) || { fails: 0, openUntil: 0, opens: 0 };
  if (ok) { st = { fails: 0, openUntil: 0, opens: st.opens }; } // สำเร็จ → รีเซ็ต
  else {
    st.fails++;
    if (st.fails >= 3) {
      st.opens++;
      // 30s → 60s → 120s → 240s (แตะเพดาน 300s) — แบบ exponential ตามแบบแผนวิจัย
      const ms = Math.min(30e3 * 2 ** (st.opens - 1), 300e3);
      st.openUntil = Date.now() + ms;
      st.fails = 0;
    }
  }
  TOOL_BREAKER.set(name, st);
}

// ───── รันเครื่องมือ (v13: no bypass — ทุกคนผ่านด่านเดียวกัน) ─────
// กฎ v13 (แทนกฎเดิม "owner สั่งตรง = ทำทันที" ทั้งหมด — เหตุการณ์ลบช่องผิด 26 ธ.ค. 2026):
//   · ความเสี่ยงต่ำ → ทำได้เลย (เหมือนเดิม)
//   · เสี่ยงสูง (สร้างช่อง/role/event/invite) → การ์ดปุ่มกดให้ owner ตัดสินใจ (เหมือนเดิม)
//   · ถาวร (ลบช่อง/ลบ role/แบน) → การ์ด preview เป้าหมายเต็ม + พิมพ์ชื่อยืนยัน (createGuardedPending)
//   · opts.direct ถูกยกเลิก — คำสั่ง owner ตรงก็ต้องผ่านการ์ดเหมือนกัน (no bypass)
//   · grant 24 ชม. ไม่ครอบการกระทำถาวร (IRREVERSIBLE) — ปุ่ม "อนุญาต 24 ชม." ใช้กับเครื่องมือ
//     สร้าง/แก้ไขเท่านั้น การลบต้องยืนยันทุกครั้ง
async function execTool(env, role, name, args, { trusted = true, fromQueue = false, taskId = null, direct = false, requester = null } = {}) {
  const tool = TOOLS[name];
  const a = args && typeof args === "object" ? args : {};
  try {
    if (!tool) throw new Error(`ไม่มีเครื่องมือชื่อ ${name}`);
    if (!tool.roles.includes(role)) throw new Error(`${role.toUpperCase()} ไม่มีสิทธิ์ใช้ ${name}`);
    // v20: เครื่องมือที่ล้มบ่อยใน 24 ชม. ถูกปิดชั่วคราวข้าม isolate — กันเรียกซ้ำเปล่า (เคส cf_get)
    const disabled = await toolDisabledReason(env, name).catch(() => null);
    if (disabled) throw new Error(disabled);
    // v20 Phase 1 (สัญญาความสามารถ): ตรวจ args ตาม contract ก่อนแตะระบบภายนอก —
    //   error บอกวิธีแก้ (แนวทาง Anthropic) ไม่ใช่รหัสดิบ โมเดลแก้ตัวเองได้ในรอบถัดไป
    const v = validateToolArgs(name, a);
    if (!v.ok) throw new Error(`argument ไม่ผ่านสัญญาของ ${name}: ${v.errors.join(" · ")}`);
    // v20 Phase 1 (policy engine): scope + idempotency guard ก่อนลงมือจริง
    const policy = await checkPolicy(env, role, name, a).catch(() => ({ pass: true }));
    if (!policy.pass) throw new Error(policy.reason ?? "นโยบายไม่อนุญาต");
    // v14 ระยะ 6: per-tool breaker — เครื่องมือที่เพิ่งล้มติด ๆ พักอยู่ ไม่ยิงซ้ำเปล่า
    //   (ยกเว้นการ์ดอนุมัติ/คิว — พวกนั้นสร้าง pending ไม่ใช่ call ภายนอก)
    if (tool.risk !== "high") {
      const breaker = toolBreakerCheck(name);
      if (breaker) throw new Error(breaker);
    }
    if (tool.risk === "high" && !fromQueue) {
      // v13: การกระทำถาวร → การ์ด preview + พิมพ์ยืนยัน (safety.js)
      const { IRREVERSIBLE, createGuardedPending } = await import("../safety/gate-intent.js");
      if (IRREVERSIBLE.has(name)) {
        const priorDenial = await findDenial(env, { role, tool: name, args: a });
        const { id } = await createGuardedPending(env, {
          role, tool: name, args: a,
          reason: priorDenial ? `${String(a.reason ?? "").slice(0, 150)}\n(⚠️ คำขอรูปนี้เคยถูกปฏิเสธ ${priorDenial.count} ครั้ง — เหตุผลล่าสุด: ${String(priorDenial.reason ?? "").slice(0, 120)})`.slice(0, 300) : a.reason,
          requester, origin: "เรียกจากบทสนทนา (v13 safety)",
        });
        await audit(env, role, name, a, true, `guarded #${id}`);
        return `ส่งการ์ดยืนยันการกระทำถาวรแล้ว (#${id}) — การ์ดแสดงเป้าหมายเต็มที่ช่อง staff ต้องพิมพ์ชื่อเป้าหมายยืนยันก่อนระบบจึงลงมือ บอกผู้ใช้ตามนี้ได้เลย`;
      }
      // v10.1 ระยะ 1 ชั้น 1: owner เคยอนุญาตชั่วคราวไว้ (ยังไม่หมดอายุ) → ทำได้เลย ไม่ต้องขอใหม่
      //   (v13: grant ไม่ครอบ IRREVERSIBLE — ผ่านเงื่อนไขข้างบนไปแล้ว)
      const grant = await findGrant(env, { role, tool: name, args: a });
      if (grant) {
        const out = await tool.run(env, a, { role, taskId });
        await audit(env, role, name, a, true, `grant ถึง ${grant.expires_at}: ${out}`);
        return String(out).slice(0, 1800);
      }
      // v10.1 ระยะ 1 ชั้น 2: คำขอรูปนี้เคยถูกปฏิเสธพร้อมเหตุผล → แนบเหตุผลเดิมในการ์ดให้ owner เห็นทันที
      const priorDenial = await findDenial(env, { role, tool: name, args: a });
      // AI ริเริ่มเอง / สมาชิกร้องขอ — ส่งหน้าต่างยืนยัน (ปุ่มกด) ให้ owner แล้วรอเท่านั้น
      const { id } = await createPending(env, {
        role, tool: name, args: a,
        reason: priorDenial ? `${String(a.reason ?? "").slice(0, 150)}\n(⚠️ คำขอรูปนี้เคยถูกปฏิเสธ ${priorDenial.count} ครั้ง — เหตุผลล่าสุด: ${String(priorDenial.reason ?? "").slice(0, 150)})`.slice(0, 300) : a.reason,
        requester,
      });
      await audit(env, role, name, a, true, `queued #${id}`);
      return priorDenial
        ? `ส่งหน้าต่างยืนยันให้ owner แล้ว (#${id}) — คำขอรูปนี้เคยถูกปฏิเสธ ${priorDenial.count} ครั้งเพราะ "${priorDenial.reason}" ถ้า owner ปฏิเสธอีกครั้ง ระบบจะเสนอเข้าที่ประชุมเพื่อหาข้อสรุปร่วม ตอนนี้เล่าให้ผู้ใช้ทราบว่ากำลังรอการยืนยัน`
        : `ส่งหน้าต่างยืนยันให้ owner แล้ว (#${id}) — ปุ่มอนุมัติอยู่ช่อง staff ระบบจะรอจนกว่า owner จะกดอนุมัติเท่านั้น (ไม่มีการทำอัตโนมัติ) ตอนนี้ให้เล่าให้ผู้ใช้ทราบว่าทีมเสนอเรื่องนี้และกำลังรอการยืนยัน`;
    }
    if (!trusted && !tool.memberSafe) throw new Error("คำขอนี้ไม่มีสิทธิ์ใช้เครื่องมือนี้");
    // v14 ระยะ 6: จับเวลา + จด breaker ต่อผลจริง (call ภายนอกเท่านั้น)
    const t0 = Date.now();
    const out = await tool.run(env, a, { role, taskId });
    toolBreakerRecord(name, true);
    await recordToolHealth(env, name, true).catch(() => {});
    await markGuardDone(env, policy.guardKey).catch(() => {});
    await audit(env, role, name, a, true, `ms=${Date.now() - t0} ${String(out).slice(0, 1400)}`.slice(0, 1500));
    return String(out).slice(0, 1800);
  } catch (e) {
    toolBreakerRecord(name, false); // v14 ระยะ 6: นับต่อ breaker (แม้ error จาก validation ก็กัน spam ได้)
    await recordToolHealth(env, name, false).catch(() => {});
    await audit(env, role, name, a, false, e.message);
    return `ผิดพลาด: ${e.message}`;
  }
}

export { TOOLS, describeTools, execTool, postStaff, flushDigest, toolsFor, schemaToolsFor, resolveChannelFull, normalizeRole, permBits };
