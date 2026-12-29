// worker/src/v2.js — Engine v2 (Planner/Executor) — v13: ไม่มี "ทางลัดลบทันที" อีกต่อไป
// เหตุผล (เหตุการณ์จริง 26 ธ.ค. 2026): owner พูดกำกวมว่า "ช่องนี้ควรถูกลบไปนานแล้ว" →
//   fast-path เลือกช่องเองและลบทันทีโดยไม่มีการ์ด ไม่มี preview ไม่มี snapshot — ลบผิด 2 ครั้งติด
// กติกาใหม่ v13 (รายงานวิจัย ระยะ 1): ทุกคำสั่งลบ/แก้โครงสร้าง ไหลเข้า "การ์ด preview ที่มีเป้าหมายเต็ม"
//   เสมอ (createGuardedPending ใน safety.js) — owner ตัดสินใจจากข้อมูลจริง แล้วพิมพ์ยืนยันอีกชั้น
//   ฟีเจอร์เดิมที่ยังใช้: แคชสถานะ KV, planner 1 คำขอ, verifyDeletes, trace → agent_audit
import { sb, getConfig, audit } from "../data/store.ts";
import { dc } from "../platform/dc.js";
import { PERSONAS, buildSystemPrompt } from "./persona.js";
import { TOOLS, postStaff } from "../tools/tools.js";
import { toolChat } from "../mesh/mesh.js";
import { createPending } from "../safety/approvals.js";
import { createGuardedPending, classifyIntent, IRREVERSIBLE } from "../safety/gate-intent.js";
import { describeAction } from "../safety/gate-output.js";

const GATEWAY_TIMEOUT_MS = 25e3;
const STATE_CACHE_TTL = 300; // วินาที — สถานะเซิร์ฟเวอร์ถือว่าสด 5 นาที

// ชื่อเครื่องมือเดิม → op ของ gateway (/internal/exec)
const GW_OP = {
  discord_send_message: "send_message",
  discord_create_channel: "create_channel",
  discord_edit_channel: "edit_channel",
  discord_delete_channel: "delete_channel",
  discord_create_role: "create_role",
  discord_delete_role: "delete_role",
  discord_assign_role: "assign_role",
  discord_timeout_member: "timeout",
  discord_kick_member: "kick",
  discord_ban_member: "ban",
  discord_create_event: "create_event",
  discord_create_invite: "create_invite",
};
const LOCAL_TOOLS = ["note_write", "memory_search", "notify_staff", "delegate"];
const PLANNER_TOOLS = [...Object.keys(GW_OP), ...LOCAL_TOOLS];

// normalize แบบปลอดภัย: เก็บขีด hyphen ไว้ (เดิมตัดทิ้งทำให้ "🏆│x" กับ "🏂│x" กลายเป็นชื่อเดียวกัน = ลบผิดช่องได้)
// v13: +NFKC ก่อน (ยุบ small caps/fullwidth เป็นรูปปกติ — แก้ชื่อสวยค้นไม่เจอ) ใช้เฉพาะตอนเทียบ ไม่แตะชื่อต้นฉบับ
const norm = (s) => String(s ?? "")
  .normalize("NFKC")
  .toLowerCase()
  .replace(/[\u2010-\u2015\u2043\u2212]/g, "-")
  .replace(/[^0-9a-z\u0e00-\u0e7f-]/g, "")
  .replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
// มีอักขระตกแต่ง (emoji, │, ・) = ผู้ใช้ระบุช่องแบบเจาะจง — ถ้าไม่ตรงเป๊ะคือคนละช่อง ห้ามเลือกแทน
const DECOR_RE = /[^0-9a-z\u0e00-\u0e7f-]/i;
const isHigh = (name) => TOOLS[name]?.risk === "high";

// ───────── เรียก gateway (Render) ─────────
async function gatewayFetch(env, path, init = {}) {
  if (!env.GATEWAY_URL || !env.INTERNAL_SECRET) throw new Error("ไม่ได้ตั้ง GATEWAY_URL/INTERNAL_SECRET");
  const res = await fetch(env.GATEWAY_URL.replace(/\/$/, "") + path, {
    ...init,
    headers: { "x-internal-secret": env.INTERNAL_SECRET, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok && !(json && Array.isArray(json.results))) throw new Error(`gateway ${res.status}: ${text.slice(0, 160)}`);
  return json;
}

const parseRow = (row, kind) => {
  const p = row.split("|");
  return kind === "ch" ? { id: p[0], name: p[1], type: p[2], parent: p[3] } : { id: p[0], name: p[1] };
};

// ───────── สถานะเซิร์ฟเวอร์: KV cache → gateway → Discord REST ─────────
// fresh=true → ข้ามแคช ดึงสดเสมอ (ใช้ก่อน/หลังการลบช่อง เพื่อไม่ให้ "บอกไม่เจอทั้งที่ช่องยังอยู่")
async function loadState(env, cfg, { fresh = false } = {}) {
  const cacheKey = `state:${cfg.guild_id}`;
  // 0) ล้างแคชเมื่อขอสด
  if (fresh && env.KV) await env.KV.delete(cacheKey).catch(() => {});
  // 1) KV cache (ถ้ามีและสดพอ) — เร็วและไม่ต้องปลุก Render
  if (!fresh && env.KV) {
    try {
      const hit = await env.KV.get(cacheKey, "json");
      if (hit && Date.now() - hit.at < STATE_CACHE_TTL * 1000 && hit.state) return hit.state;
    } catch {}
  }
  let state = null;
  try {
    const q = cfg.guild_id ? `?guild_id=${cfg.guild_id}` : "";
    const s = await gatewayFetch(env, "/internal/state" + q);
    state = { source: "gateway", name: s.name, members: s.members, channels: s.channels.map((r) => parseRow(r, "ch")), roles: s.roles.map((r) => parseRow(r, "ro")) };
  } catch (gwErr) {
    if (!cfg.guild_id) throw gwErr;
    const [g, chs, roles] = await Promise.all([
      dc(env, "GET", `/guilds/${cfg.guild_id}?with_counts=true`),
      dc(env, "GET", `/guilds/${cfg.guild_id}/channels`),
      dc(env, "GET", `/guilds/${cfg.guild_id}/roles`),
    ]);
    const cats = Object.fromEntries(chs.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
    state = {
      source: "rest", name: g.name, members: g.approximate_member_count,
      channels: chs.map((c) => ({ id: c.id, name: c.name, type: "t" + c.type, parent: cats[c.parent_id] ?? "-" })),
      roles: roles.map((r) => ({ id: r.id, name: r.name })),
    };
  }
  if (env.KV && state) {
    env.KV.put(cacheKey, JSON.stringify({ at: Date.now(), state }), { expirationTtl: STATE_CACHE_TTL * 4 }).catch(() => {});
  }
  return state;
}

// สรุปสถานะแบบย่อให้โมเดล
function stateBlock(st) {
  const byCat = new Map();
  for (const c of st.channels) {
    if (c.type === "t4") continue;
    const k = c.parent || "-";
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k).push(`${c.id}:${c.name}${c.type === "t2" ? "(voice)" : ""}`);
  }
  const chans = [...byCat].map(([k, v]) => `[${k}] ${v.join(", ")}`).join("\n");
  const cats = st.channels.filter((c) => c.type === "t4").map((c) => `${c.id}:${c.name}`).join(", ");
  return `\n\nสถานะเซิร์ฟเวอร์จริงตอนนี้ (${st.name}, สมาชิก ${st.members ?? "?"}):\nหมวด: ${cats || "-"}\nช่อง (id:ชื่อ จัดตามหมวด):\n${chans || "-"}\nroles: ${st.roles.map((r) => `${r.id}:${r.name}`).join(", ")}`;
}

// ───────── ทางลัด: ลบช่องตามคำสั่งชัดเจน ─────────
const DELETE_CH = /^\s*(?:ช่วย|กรุณา|ช่วยกรุณา)?\s*(?:ลบ|delete|remove)\s*(?:ช่อง|channels?)\s*[:：]?\s*(.+?)\s*$/is;

function splitNames(s) {
  return s
    .split(/\s*(?:,|，|、|\n|\band\b|และ|กับ)\s*/i)
    .map((x) => x.trim().replace(/^[<#"'`“”‘’]+|[>"'`“”‘’]+$/g, "").replace(/^#/, "").trim())
    .filter(Boolean);
}
function cleanRefs(s) {
  let x = String(s);
  x = x.replace(/^\s*(?:ทั้งหมด|ทุกช่อง)?\s*(?:ที่ใช้ชื่อ|ที่มีชื่อ|ที่ชื่อ|ชื่อ)?\s*/, "");
  x = x.replace(/\s+(?:(?:ทั้งหมด|ให้หน่อย|ให้ด้วย|หน่อย|ด้วย|เลย|นะครับ|นะคะ|นะ|ครับ|ค่ะ|ให้|ที)\s*)+$/, "");
  return x.trim();
}
// ค้นช่องจากสถานะที่ให้มา — กฎความปลอดภัย (บทเรียน 🏆/🏂 referral-challenge 21 ธ.ค. 2026):
//   · id → ตรวจว่ามีจริง
//   · ชื่อตรงเป๊ะ → ใช้ได้
//   · ผู้สั่งใส่ decoration (emoji/│) มาเองแต่ไม่ตรงเป๊ะ → คนละช่อง ห้ามเลือกแทน → คืน [] (ให้ตกไปทางโมเดลซึ่งจะได้รายชื่อคล้ายจาก resolver ใหม่)
//   · ไม่มี decoration + normalize แล้วตรงกัน → ใช้ได้เฉพาะเมื่อผลลัพธ์เดียว (ซ้ำหลายช่อง = กำกวม ห้ามเดา)
function resolveChannelsAll(st, ref, allMode) {
  const id = String(ref).replace(/[<#>]/g, "");
  if (/^\d{15,25}$/.test(id)) {
    const one = st.channels.find((c) => c.id === id);
    return one ? [one] : [];
  }
  const exact = st.channels.filter((c) => c.name.toLowerCase() === id.toLowerCase());
  if (exact.length) return exact;
  const n = norm(id);
  if (!n) return [];
  const eq = st.channels.filter((c) => norm(c.name) === n);
  const askedDecorated = DECOR_RE.test(id.replace(/\s+/g, ""));
  if (askedDecorated) return []; // ระบุ decoration มาเองแต่ไม่ตรงเป๊ะ = ห้ามเลือกช่องอื่นแทนเด็ดขาด
  if (eq.length === 1) return eq;
  if (eq.length > 1 || !allMode || n.length < 8) return []; // กำกวม/ไม่ใช่โหมดทั้งหมด = ให้โมเดลคิดต่อ
  // โหมด "ทั้งหมด": ชื่อยาวพอจะเป็นแกนหลัก — จับทุกช่องที่มีแกนนี้ (เช่น "ลบช่อง challenge ทั้งหมด")
  return st.channels.filter((c) => c.type !== "t4" && norm(c.name).includes(n));
}
function fastPlan(goal, st) {
  const m = DELETE_CH.exec(goal);
  if (!m) return null;
  const refs = splitNames(cleanRefs(m[1]));
  if (!refs.length || refs.length > 25) return null;
  const targets = [];
  for (const r of refs) {
    const list = resolveChannelsAll(st, r, /ทั้งหมด|ทุก|\ball\b/i.test(goal));
    if (!list.length) return null; // หาไม่เจอ/กำกวม → ให้โมเดลคิดต่อ
    for (const c of list) if (!targets.some((t) => t.id === c.id)) targets.push(c);
  }
  return targets.map((c) => ({ name: "discord_delete_channel", args: { channel: c.id, reason: "owner สั่งลบ" }, label: `#${c.name}` }));
}

// ตรวจซ้ำหลังลบ: ช่องหายจริงไหม + มีชื่อคล้ายที่ยังเหลืออยู่ไหม (ใช้สถานะสดเสมอ)
async function verifyDeletes(env, cfg, st, calls) {
  const ids = calls.filter((c) => c.name === "discord_delete_channel").map((c) => String(c.args?.channel ?? "").replace(/[<#>]/g, ""));
  if (!ids.length) return "";
  const st2 = await loadState(env, cfg, { fresh: true });
  const gone = st.channels.filter((c) => ids.includes(c.id));
  const left = st2.channels.filter((c) => ids.includes(c.id));
  const cores = [...new Set(gone.map((c) => norm(c.name)).filter((n) => n.length >= 6))];
  const similar = st2.channels.filter((c) => !ids.includes(c.id) && c.type !== "t4" && cores.some((n) => {
    const m = norm(c.name);
    return m.length >= 6 && (m.includes(n) || n.includes(m));
  }));
  let out = left.length
    ? `\n⚠️ ตรวจซ้ำแล้วยังเหลือ ${left.length} ช่อง: ${left.map((c) => "#" + c.name).join(", ")}`
    : `\n🔎 ตรวจซ้ำแล้ว: ช่องที่สั่งลบหายไปจริง ${gone.length} ช่อง`;
  if (similar.length) {
    out += `\n💡 ยังมีช่องชื่อคล้ายกัน ${similar.length} ช่อง (ยังไม่ได้ลบ): ${similar.slice(0, 8).map((c) => "#" + c.name + " (" + c.id + ")").join(", ")} — ถ้าต้องการลบด้วย สั่ง "ลบช่อง <ชื่อ>" ได้เลย`;
  }
  return out;
}

// ───────── Planner (โมเดล 1 คำขอ, native tool-calling) ─────────
function toolSchemas(role) {
  return PLANNER_TOOLS.filter((n) => TOOLS[n]).map((name) => {
    const t = TOOLS[name];
    const props = {};
    const required = [];
    for (const [k, v] of Object.entries(t.args ?? {})) {
      props[k] = { type: "string", description: String(v) };
      if (!/ถ้ามี/.test(String(v)) && v !== "true/false") required.push(k);
    }
    return { type: "function", function: { name, description: t.desc, parameters: { type: "object", properties: props, required, additionalProperties: false } } };
  });
}

const PLANNER_RULES = `
โหมดทำงาน: คุณได้รับคำสั่งจาก owner โดยตรง ให้วางแผนแล้วเรียกเครื่องมือ "ทั้งหมดที่ต้องใช้ในคำตอบเดียว" (เรียกหลายตัวพร้อมกันได้) ระบบจะลงมือให้เอง
- ใช้ id จากสถานะเซิร์ฟเวอร์ด้านล่างเท่านั้น อย่าเดา id
- ถ้าไม่ต้องลงมืออะไร (ถามข้อมูล/ขอสรุป) ให้ตอบเป็นข้อความภาษาไทยสั้นๆ จากสถานะที่ให้ ไม่ต้องเรียกเครื่องมือ
- ถ้าจะลบ/เตะ/แบน ให้ระบุเป้าหมายตามที่ owner สั่งเท่านั้น ห้ามขยายขอบเขตเอง
- ห้ามเปิดเผย token/secret`;

async function plan(env, role, goal, st) {
  const persona = PERSONAS[role] ?? PERSONAS.ceo;
  const personaPrompt = await buildSystemPrompt(persona, env); // v15: dynamic identity
  const system = personaPrompt + PLANNER_RULES + stateBlock(st) + `\n\nเวลาปัจจุบัน (UTC): ${new Date().toISOString()} (ไทย = UTC+7)`;
  const t0 = Date.now();
  const r = await toolChat(env, { system, messages: [{ role: "user", content: String(goal) }], tools: toolSchemas(role) });
  const calls = (r.message.tool_calls ?? []).map((c) => {
    let args = {};
    try { args = JSON.parse(c.function.arguments || "{}"); } catch {}
    return { name: c.function.name, args };
  });
  return { text: String(r.message.content ?? "").trim(), calls, model: r.model, tokens: r.tokens, ms: Date.now() - t0 };
}

// ───────── Executor (โค้ดล้วน) ─────────
async function protectedIds(env, cfg) {
  return [cfg.staff_channel_id, cfg.owner_id, cfg.bot_id].filter(Boolean).map(String);
}

// v13: explicitlyAsked เดิมถูกปลดระวาง — เหตุการณ์จริง 26 ธ.ค. พิสูจน์ว่า "id ปรากฏในคำสั่ง"
//   ไม่ได้แปลว่า "owner สั่งลบสิ่งนั้น" (เจ้าของนำ id มาให้ตรวจสอบ ระบบกลับลบทันที)
//   การกระทำเสี่ยงสูงทั้งหมดไหลเข้า queueHigh → การ์ดยืนยันเสมอแล้ว

// v13: ปิดช่อง "explicitlyAsked = ลบได้เลย" ของเดิมทั้งหมด — เหตุการณ์จริง 26 ธ.ค.:
//   owner นำ id ช่องมาให้ "ตรวจสอบ" แต่ explicitlyAsked เห็น id ปรากฏในคำสั่ง = ลบทันที
//   กฎใหม่: การกระทำถาวร (IRREVERSIBLE) ไม่ว่าใครสั่ง ไม่ว่าระบุตรงแค่ไหน → การ์ด preview
//   พร้อมพิมพ์ยืนยันเสมอ · การกระทำเสี่ยงอื่น (DANGEROUS) ที่ระบุตรง → การ์ดปุ่มกดตามเดิม
// v13: จัดคิวการกระทำเสี่ยง — ถาวร (IRREVERSIBLE) ใช้การ์ด preview+พิมพ์ยืนยัน, อื่น ๆ ใช้การ์ดปุ่มกด
async function queueHigh(env, role, call, label, requester, origin) {
  if (IRREVERSIBLE.has(call.name)) {
    const { id } = await createGuardedPending(env, {
      role, tool: call.name, args: call.args ?? {}, reason: call.args?.reason,
      requester, origin: origin ?? `v2 planner (${label})`,
    });
    return `⏳ สร้างการ์ดยืนยันแล้ว #${id} — ${describeAction(call.name, call.args)} (${label})\nการ์ดแสดงข้อมูลเป้าหมายเต็มที่ช่อง staff — การกระทำถาวรต้องผ่านการพิมพ์ยืนยันอีกชั้น ระบบไม่ลบเอง`;
  }
  const { id } = await createPending(env, { role, tool: call.name, args: call.args ?? {}, reason: call.args?.reason, requester, sourceLabel: `v2 planner — ${label}` });
  return `⏳ ขออนุมัติแล้ว #${id} — ${describeAction(call.name, call.args)} (${label})\nการ์ดอนุมัติอยู่ช่อง staff — ระบบจะรอจนกว่า owner จะกดอนุมัติ (ไม่มีการทำอัตโนมัติ)`;
}

async function execLocal(env, role, call, taskId) {
  const t = TOOLS[call.name];
  if (!t) throw new Error(`ไม่มีเครื่องมือ ${call.name}`);
  const out = await t.run(env, call.args ?? {}, { role, taskId });
  return String(out);
}

async function executeCalls(env, { role, goal, calls, cfg, st, taskId, requester = null, origin = "" }) {
  const lines = [];
  const trace = [];
  let gwBatch = [];
  const outcomes = new Array(calls.length);
  for (const [i, call] of calls.entries()) {
    const t = TOOLS[call.name];
    const label = call.label ?? labelOf(call, st);
    if (!t || !PLANNER_TOOLS.includes(call.name)) { outcomes[i] = { ok: false, text: `❌ ${call.name}: ไม่มีเครื่องมือนี้` }; continue; }
    // v13: เครื่องมือเสี่ยงสูงทุกตัว (รวมคำสั่ง owner ตรง — direct ถูกยกเลิกแล้ว) → การ์ดยืนยันเสมอ
    if (t.risk === "high") {
      outcomes[i] = { ok: true, text: await queueHigh(env, role, call, label, requester, origin), queued: true };
      continue;
    }
    if (GW_OP[call.name]) gwBatch.push({ call, label, idx: i });
  }

  if (gwBatch.length) {
    const t0 = Date.now();
    // ก่อนลงมือแก้โครงสร้างช่อง: ยืนยันเป้าหมายกับสถานะสดอีกครั้ง (กันแคชเก่าทำให้เลือกผิด/อ้างว่าไม่มี)
    const touchesChannels = gwBatch.some((b) => ["discord_delete_channel", "discord_edit_channel"].includes(b.call.name));
    let freshSt = st;
    if (touchesChannels) {
      try { freshSt = await loadState(env, cfg, { fresh: true }); } catch { freshSt = st; }
      for (const b of gwBatch) {
        if (b.call.name !== "discord_delete_channel" && b.call.name !== "discord_edit_channel") continue;
        const ref = String(b.call.args?.channel ?? "").replace(/[<#>]/g, "");
        if (!/^\d{15,25}$/.test(ref)) continue; // gateway จะ resolve เอง (exact-only ปลอดภัย)
        if (!freshSt.channels.some((c) => c.id === ref)) {
          outcomes[b.idx] = { ok: false, text: `❌ ${opTh(b.call.name)} ${b.label} — ช่อง id ${ref} ไม่มีอยู่จริงตอนตรวจสด (อาจถูกลบไปแล้ว) ข้ามการลงมือ` };
          b.skip = true;
        }
      }
      gwBatch = gwBatch.filter((b) => !b.skip);
      if (!gwBatch.length) { for (const o of outcomes) if (o) lines.push(o.text); return { lines, trace, allOk: false }; }
    }
    let results;
    try {
      const body = { guild_id: cfg.guild_id, owner_id: cfg.owner_id, bot_id: cfg.bot_id, protected_ids: await protectedIds(env, cfg), actions: gwBatch.map((b, n) => ({ id: n, op: GW_OP[b.call.name], args: b.call.args })) };
      results = (await gatewayFetch(env, "/internal/exec", { method: "POST", body: JSON.stringify(body) })).results;
    } catch (gwErr) {
      // gateway ไม่ตอบ (เช่น Render กำลังสตาร์ต) → ทำเองผ่าน Discord REST
      results = [];
      const prot = new Set(await protectedIds(env, cfg));
      for (const b of gwBatch) {
        const target = String(b.call.args.channel ?? b.call.args.user_id ?? "").replace(/[<#>]/g, "");
        if (prot.has(target)) { results.push({ ok: false, error: "เป้าหมายนี้ระบบป้องกันไว้" }); continue; }
        try { results.push({ ok: true, result: await execLocal(env, role, b.call, taskId) }); }
        catch (e) { results.push({ ok: false, error: e.message }); }
      }
    }
    gwBatch.forEach((b, n) => {
      const r = results[n] ?? { ok: false, error: "ไม่มีผลจาก gateway" };
      outcomes[b.idx] = { ok: r.ok, text: `${r.ok ? "✅" : "❌"} ${opTh(b.call.name)} ${b.label}${r.ok ? (r.result && r.result !== "ลบแล้ว" ? ` — ${r.result}` : "") : ` — ${r.error}`}` };
      trace.push({ kind: "action", name: b.call.name, ok: !!r.ok, ms: r.ms ?? null, detail: { label: b.label, error: r.error ?? null } });
    });
    trace.push({ kind: "discord", name: "exec_batch", ok: results.every((r) => r.ok), ms: Date.now() - t0, detail: { n: gwBatch.length } });
    for (const [n, b] of gwBatch.entries()) audit(env, role, b.call.name, b.call.args, !!results[n]?.ok, results[n]?.result ?? results[n]?.error ?? "").catch(() => {});
    // แก้โครงสร้างช่องแล้ว → ล้างแคชสถานะทันที เพื่อไม่ให้รอบถัดไปเห็นข้อมูลเก่า
    if (touchesChannels && env.KV) await env.KV.delete(`state:${cfg.guild_id}`).catch(() => {});
  }

  for (const [i, call] of calls.entries()) {
    if (outcomes[i]) continue;
    const t0 = Date.now();
    try {
      const out = await execLocal(env, role, call, taskId);
      outcomes[i] = { ok: true, text: `✅ ${call.name}: ${out.slice(0, 200)}` };
      trace.push({ kind: "action", name: call.name, ok: true, ms: Date.now() - t0 });
    } catch (e) {
      outcomes[i] = { ok: false, text: `❌ ${call.name}: ${e.message}` };
      trace.push({ kind: "action", name: call.name, ok: false, ms: Date.now() - t0, detail: { error: e.message } });
    }
    audit(env, role, call.name, call.args, outcomes[i].ok, outcomes[i].text).catch(() => {});
  }
  for (const o of outcomes) lines.push(o.text);
  return { lines, trace, allOk: outcomes.every((o) => o?.ok) };
}

const OP_TH = {
  discord_delete_channel: "ลบช่อง", discord_delete_role: "ลบ role", discord_create_channel: "สร้างช่อง",
  discord_edit_channel: "แก้ช่อง", discord_send_message: "ส่งข้อความถึง", discord_create_role: "สร้าง role",
  discord_assign_role: "ให้ role", discord_timeout_member: "timeout", discord_kick_member: "เตะ",
  discord_ban_member: "แบน", discord_create_event: "สร้างกิจกรรม", discord_create_invite: "สร้างลิงก์เชิญ",
};
const opTh = (n) => OP_TH[n] ?? n;
function labelOf(call, st) {
  const a = call.args ?? {};
  const ref = a.channel ?? a.role_id ?? a.user_id ?? a.name ?? "";
  const obj = st.channels.find((c) => c.id === ref) ?? st.roles.find((r) => r.id === ref);
  return obj ? (st.channels.includes(obj) ? `#${obj.name}` : `@${obj.name}`) : String(ref).slice(0, 60);
}

// เขียน trace ลง agent_audit (ตาราง agent_trace เข้าไม่ได้ด้วย key ปัจจุบัน — ใช้ audit แทน)
async function writeTrace(env, taskId, rows) {
  for (const r of rows) {
    if (!r || r.kind === "action") continue; // action บันทึกผ่าน audit ไปแล้ว
    await audit(env, "system", `trace:${r.kind}:${r.name}`, { task_id: taskId, ...(r.detail ?? {}) }, !!r.ok, `ms=${r.ms ?? ""} tokens=${r.tokens ?? ""}`).catch(() => {});
  }
}

// ───────── จุดเข้า ─────────
async function runV2(env, task, { fastOnly = false } = {}) {
  const t0 = Date.now();
  const cfg = await getConfig(env).catch(() => ({}));
  if (!cfg.guild_id) return { fallback: true, error: "ยังไม่ผูกเซิร์ฟเวอร์" };
  const role = PERSONAS[task.role] ? task.role : "ceo";
  const goal = String(task.goal ?? "");
  const trace = [];

  let st;
  try { st = await loadState(env, cfg); } catch (e) { return { fallback: true, error: "โหลดสถานะเซิร์ฟเวอร์ไม่ได้: " + e.message }; }
  trace.push({ kind: "discord", name: "state:" + st.source, ok: true, ms: Date.now() - t0 });

  // 1) v13 Intent Gate + Preview Gate — ไม่มี "ลบทันที" อีกต่อไป
  //    เหตุการณ์จริง 26 ธ.ค.: "ลบช่อง x" ตรง ๆ ก็ลบผิดได้ (เลือกช่องเองตอนมี 2 ช่องชื่อคล้าย)
  //    ตอนนี้: คำสั่งลบทุกรูปแบบ → การ์ด preview เป้าหมายเต็ม + พิมพ์ยืนยัน (ผ่าน fastPlan เดิม
  //    เพื่อ "หาตัวเลือก" แต่ไม่ลบ — เจอหลายช่อง/ไม่เจอเลยก็แค่บอกตามจริงในการ์ด)
  const fast = fastPlan(goal, st);
  if (fast) {
    let stFresh = st;
    try { stFresh = await loadState(env, cfg, { fresh: true }); } catch {}
    const stillThere = fast.filter((c) => stFresh.channels.some((x) => x.id === String(c.args.channel).replace(/[<#>]/g, "")));
    if (stillThere.length !== fast.length) {
      const gone = fast.length - stillThere.length;
      return { done: true, text: `⚠️ ตรวจสดจาก Discord แล้วพบว่า ${gone} จาก ${fast.length} ช่องที่ระบุ ไม่มีอยู่จริงตอนนี้ (อาจถูกลบไปก่อนหน้านี้) — ยังไม่ได้ลบอะไรทั้งสิ้น ใช้ discord_list_channels ดูรายชื่อล่าสุด หรือระบุ id ใหม่`.slice(0, 1800) };
    }
    // หลายช่อง (โหมด "ทั้งหมด" หรือหลายชื่อ) → สร้างการ์ด preview ใบแรกให้ตัวแรก แล้วแจ้งว่าเหลืออีกกี่ช่องรออยู่
    //   (กันอนุมัติครั้งเดียวลบทีเดียวหลายช่อง — การลบถาวรต้องยืนยันเป็นช่อง ๆ ไป)
    const first = stillThere[0];
    const rest = stillThere.slice(1);
    const requester = { id: task.user_id ?? null, name: null };
    const { id } = await createGuardedPending(env, {
      role, tool: "discord_delete_channel",
      args: { channel: first.args.channel, reason: `owner สั่งลบ${rest.length ? ` (ยังมีอีก ${rest.length} ช่องในคำสั่งเดิม รอยืนยันทีละช่อง)` : ""}` },
      requester, origin: "คำสั่งตรงจาก owner (v13 preview gate)",
    });
    const restNote = rest.length
      ? `\n\nℹ️ คำสั่งนี้ระบุ ${stillThere.length} ช่อง — ระบบจะขอยืนยันทีละช่อง (${rest.map((c) => `#${c.label.replace(/^#/, "")}`).join(", ")}) เพื่อป้องกันการลบผิดหลายช่องพร้อมกัน`
      : "";
    trace.push({ kind: "plan", name: "v13-preview-gate", ok: true, ms: 0, detail: { n: stillThere.length, pending: id } });
    await writeTrace(env, task.id, trace);
    return {
      done: true, v2: true,
      text: `🛡️ คำสั่งลบช่องถูกส่งเข้าด่านยืนยันแล้ว (การ์ด #${id})\nการ์ดแสดงข้อมูลช่องเป้าหมายเต็ม (ชื่อ · id · หมวด · จำนวนข้อความ) ให้เจ้าของอ่านก่อนตัดสินใจ — การลบถาวรต้องกด "ถัดไป: ยืนยันการลบ" แล้วพิมพ์ชื่อช่องให้ตรงอีกชั้น ระบบจะไม่ลบเอง${restNote}`.slice(0, 1800),
    };
  }
  if (fastOnly) return { fallback: true, error: "nofast" };

  // 2) Planner — โมเดล 1 คำขอ
  let p;
  try { p = await plan(env, role, goal, st); }
  catch (e) {
    await writeTrace(env, task.id, [...trace, { kind: "model", name: "planner", ok: false, detail: { error: String(e.message).slice(0, 300) } }]);
    return { fallback: true, error: e.message };
  }
  trace.push({ kind: "plan", name: p.model, ok: true, ms: p.ms, tokens: p.tokens ?? null, detail: { calls: p.calls.map((c) => c.name), text: p.text.slice(0, 120) } });

  if (!p.calls.length) {
    await writeTrace(env, task.id, [...trace, { kind: "model", name: "total", ok: true, ms: Date.now() - t0 }]);
    return p.text ? { done: true, text: p.text.slice(0, 1800) } : { fallback: true, error: "planner ไม่ตอบอะไรเลย" };
  }
  const ex = await executeCalls(env, { role, goal, calls: p.calls, cfg, st, taskId: task.id, requester: { id: task.user_id ?? null, name: null }, origin: "v2 planner" });
  const vx = await verifyDeletes(env, cfg, st, p.calls).catch(() => "");
  trace.push(...ex.trace, { kind: "model", name: "total", ok: ex.allOk, ms: Date.now() - t0 });
  await writeTrace(env, task.id, trace);
  const head = p.text ? p.text + "\n" : "";
  return { done: true, v2: true, text: (head + ex.lines.join("\n") + vx).slice(0, 1800) };
}

export { runV2, loadState, stateBlock, executeCalls, fastPlan, DELETE_CH };
