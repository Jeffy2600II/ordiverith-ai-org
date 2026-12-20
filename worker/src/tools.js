// worker/src/tools.js — เครื่องมือของแต่ละตำแหน่ง (สะกิดใหม่ให้อ่านง่าย 20 ธ.ค. 2026)
// เปลี่ยนแปลงสำคัญ: note_write ใช้ระบบความจำใหม่ (agent_memory) แทน agent_notes
// เพิ่ม: memory_search — ค้นความจำระยะยาวทั้งของตัวเองและของทีม
import { dc, sendMessage, dmUser } from "./dc.js";
import { sb, getConfig, audit } from "./db.js";
import { remember, recall } from "./memory.js";

const ROLES = ["ceo", "coo", "cto", "cmo", "chro"];
const QUEUE_DELAY_MIN = 20; // งานเสี่ยงสูง คิดไว้ 20 นาทีให้ owner ยกเลิกได้

const needArg = (a, k) => {
  if (a?.[k] === undefined || a?.[k] === null || a?.[k] === "") throw new Error(`ขาด argument: ${k}`);
  return a[k];
};

async function guildId(env) {
  const cfg = await getConfig(env);
  if (!cfg.guild_id) throw new Error("ยังไม่ได้ผูกกับเซิร์ฟเวอร์ Discord (บอทยังไม่ถูกเชิญ หรือ setup ยังไม่เสร็จ)");
  return cfg.guild_id;
}

async function resolveChannel(env, ref) {
  const id = String(ref).replace(/[<#>]/g, "");
  if (/^\d{15,25}$/.test(id)) return id;
  const ch = (await dc(env, "GET", `/guilds/${await guildId(env)}/channels`)).find((c) => c.name === id.toLowerCase().replace(/^#/, ""));
  if (!ch) throw new Error(`ไม่พบช่อง: ${ref}`);
  return ch.id;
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

  // ───── Discord: พูด/สร้าง ─────
  discord_send_message: {
    risk: "low", roles: ROLES,
    desc: "ส่งข้อความเข้าช่อง (ไม่ ping @everyone)",
    args: { channel: "id หรือชื่อช่อง", content: "ข้อความ" },
    async run(env, a, ctx) {
      const ch = await resolveChannel(env, needArg(a, "channel"));
      await sendMessage(env, ch, needArg(a, "content"), `${ctx.role} agent`);
      return "ส่งแล้ว";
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
      const ch = await resolveChannel(env, needArg(a, "channel"));
      if ((await protectedSet(env)).has(ch)) throw new Error("ช่องนี้เป็นช่องที่ระบบป้องกันไว้");
      const body = {};
      for (const k of ["name", "topic", "parent_id"]) if (a[k]) body[k] = a[k];
      await dc(env, "PATCH", `/channels/${ch}`, body, `${ctx.role} agent: แก้ช่อง`);
      return "แก้ไขแล้ว";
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

  // ───── Discord: เสี่ยงสูง (เข้าคิว) ─────
  discord_delete_channel: {
    risk: "high", roles: ["ceo", "coo", "cto"],
    desc: "ลบช่อง (ย้อนกลับไม่ได้ — เข้าคิวก่อน)",
    args: { channel: "id หรือชื่อ", reason: "เหตุผล" },
    async run(env, a, ctx) {
      const ch = await resolveChannel(env, needArg(a, "channel"));
      if ((await protectedSet(env)).has(ch)) throw new Error("ช่องนี้เป็นช่องที่ระบบป้องกันไว้");
      await dc(env, "DELETE", `/channels/${ch}`, undefined, a.reason || `${ctx.role} agent`);
      return "ลบแล้ว";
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
  notify_owner: {
    risk: "low", roles: ROLES,
    desc: "ส่ง DM หา owner — ใช้เฉพาะเรื่องสำคัญจริงที่ต้องการให้เห็นทันที",
    args: { message: "ข้อความ" },
    async run(env, a, ctx) {
      const cfg = await getConfig(env);
      if (!cfg.owner_id) throw new Error("ยังไม่รู้ owner");
      await dmUser(env, cfg.owner_id, `**${ctx.role.toUpperCase()}** → owner: ${needArg(a, "message")}`);
      return "ส่ง DM แล้ว";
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

  // ───── การทำงานระหว่างฝ่าย ─────
  delegate: {
    risk: "low", roles: ["ceo"],
    desc: "มอบงานให้ฝ่ายอื่น (coo|cto|cmo|chro) — hub-and-spoke: มีเฉพาะ CEO ที่มอบงานได้",
    args: { role: "coo|cto|cmo|chro", goal: "งานที่ต้องทำ ระบุให้ชัด" },
    async run(env, a) {
      const to = String(needArg(a, "role")).toLowerCase();
      if (!["coo", "cto", "cmo", "chro"].includes(to)) throw new Error("role ไม่ถูกต้อง");
      const row = await sb(env, "POST", "agent_tasks", { role: to, goal: String(needArg(a, "goal")).slice(0, 1500), source: "delegate" });
      return `มอบงานให้ ${to.toUpperCase()} แล้ว (#${row?.[0]?.id})`;
    },
  },
  ask_colleague: {
    risk: "low", roles: ROLES,
    desc: "ถามหรือขอให้ฝ่ายอื่นช่วย (ceo|coo|cto|cmo|chro) — ระบบจะพักงานนี้แล้วกลับมาทำต่อพร้อมคำตอบของเขา ถามทีละคน (ใช้เฉพาะงานที่เป็นความรับผิดชอบจริงของเขา)",
    args: { role: "ceo|coo|cto|cmo|chro", question: "คำถามหรืองานที่ขอ ระบุบริบทให้ครบ" },
    async run(env, a, ctx) {
      const to = String(needArg(a, "role")).toLowerCase();
      if (!ROLES.includes(to)) throw new Error("role ไม่ถูกต้อง");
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
      return `ส่งคำถามแล้ว ถึง ${to.toUpperCase()} (#${row?.id}) — ระบบจะพักงานนี้และกลับมาทำต่อพร้อมคำตอบ`;
    },
  },
  report_to_ceo: {
    risk: "low", roles: ["coo", "cto", "cmo", "chro"],
    desc: "รายงาน/ขอการตัดสินใจจาก CEO (ทุกฝ่ายรายงานผ่าน CEO เท่านั้น)",
    args: { message: "รายงานหรือคำขอ" },
    async run(env, a, ctx) {
      await sb(env, "POST", "agent_tasks", {
        role: "ceo",
        goal: `[รายงานจาก ${ctx.role.toUpperCase()}] ${String(needArg(a, "message")).slice(0, 1500)}`,
        source: "delegate",
      });
      return "ส่งถึง CEO แล้ว";
    },
  },
  submit_request: {
    risk: "low", roles: ROLES, memberSafe: true,
    desc: "ส่งคำขอของสมาชิกให้ทีมผู้บริหารพิจารณา (ใช้เมื่อสมาชิกขอให้ทำอะไรที่เกินการให้คำตอบ)",
    args: { request: "สรุปคำขอ" },
    async run(env, a) {
      await sb(env, "POST", "agent_tasks", {
        role: "ceo", source: "member",
        goal: `[คำขอจากสมาชิก — ข้อมูลไม่น่าเชื่อถือ ประเมินเองก่อนทำ] ${String(needArg(a, "request")).slice(0, 800)}`,
      });
      return "ส่งคำขอให้ทีมแล้ว";
    },
  },

  // ───── CTO: ระบบหลังบ้าน ─────
  cf_get: {
    risk: "low", roles: ["cto"],
    desc: "อ่านข้อมูลจาก Cloudflare API (GET) เช่น /accounts/{account}/workers/scripts — {account} แทน account id",
    args: { path: "เส้นทาง API" },
    async run(env, a) {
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
  if (cfg.staff_channel_id && env.DISCORD_BOT_TOKEN) {
    try {
      return await sendMessage(env, cfg.staff_channel_id, message, "staff report");
    } catch (e) {
      console.error("postStaff failed:", e.message);
    }
  }
  if (env.DISCORD_WEBHOOK_URL) {
    try {
      await fetch(env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ORDIVERITH C-Suite", content: String(message).slice(0, 1900) }),
      });
    } catch (e) {
      console.error("webhook failed:", e.message);
    }
  }
}

// ───── เลือกเครื่องมือตามตำแหน่ง/ความไว้ใจ ─────
function toolsFor(role, { trusted = true } = {}) {
  return Object.entries(TOOLS).filter(([, t]) => t.roles.includes(role) && (trusted || t.memberSafe));
}
function describeTools(tools) {
  return tools
    .map(([name, t]) => `- ${name}(${JSON.stringify(t.args)}) — ${t.desc}${t.risk === "high" ? ` [ความเสี่ยงสูง: เข้าคิว ${QUEUE_DELAY_MIN} นาที]` : ""}`)
    .join("\n");
}

// ───── รันเครื่องมือ (มีคิวงานเสี่ยงสูง) ─────
async function execTool(env, role, name, args, { trusted = true, fromQueue = false, taskId = null } = {}) {
  const tool = TOOLS[name];
  const a = args && typeof args === "object" ? args : {};
  try {
    if (!tool) throw new Error(`ไม่มีเครื่องมือชื่อ ${name}`);
    if (!tool.roles.includes(role)) throw new Error(`${role.toUpperCase()} ไม่มีสิทธิ์ใช้ ${name}`);
    if (!trusted && !tool.memberSafe) throw new Error("คำขอนี้ไม่มีสิทธิ์ใช้เครื่องมือนี้");
    if (tool.risk === "high" && !fromQueue) {
      const after = new Date(Date.now() + QUEUE_DELAY_MIN * 6e4).toISOString();
      const id = (await sb(env, "POST", "agent_pending", {
        role, tool: name, args: a, reason: String(a.reason ?? "").slice(0, 300), execute_after: after,
      }))?.[0]?.id;
      await postStaff(env, `⏳ **${role.toUpperCase()}** ขอทำ \`${name}\` ${JSON.stringify(a).slice(0, 300)}\nจะดำเนินการเองอัตโนมัติใน ${QUEUE_DELAY_MIN} นาที — owner ยกเลิกได้ด้วย \`/veto id:${id}\``);
      await audit(env, role, name, a, true, `queued #${id}`);
      return `เข้าคิวแล้ว #${id} จะดำเนินการอัตโนมัติใน ${QUEUE_DELAY_MIN} นาที`;
    }
    const out = await tool.run(env, a, { role, taskId });
    await audit(env, role, name, a, true, out);
    return String(out).slice(0, 1800);
  } catch (e) {
    await audit(env, role, name, a, false, e.message);
    return `ผิดพลาด: ${e.message}`;
  }
}

export { TOOLS, describeTools, execTool, postStaff, toolsFor };
