import http from "node:http";
import crypto from "node:crypto";
import { DiscordRest } from "./rest.js";
import { DiscordGateway } from "./gateway.js";
import { GuildCache } from "./cache.js";
import { runActions, OP_NAMES } from "./exec.js";

const PORT = process.env.PORT || 10000;
const SECRET = process.env.INTERNAL_SECRET || "";
const WORKER_BASE = (process.env.WORKER_BASE || "").replace(/\/$/, "");
const INTENTS = 1 | 512 | 32768; // GUILDS + GUILD_MESSAGES + MESSAGE_CONTENT
let BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || "";
const log = { info: (...a) => console.log(...a), warn: (...a) => console.warn(...a), error: (...a) => console.error(...a) };

const rest = new DiscordRest(() => BOT_TOKEN, { concurrency: 4 });
const cache = new GuildCache();
const seen = new Set();
let gw = null;

const authed = (req) => {
  const got = Buffer.from(String(req.headers["x-internal-secret"] || ""));
  const want = Buffer.from(SECRET);
  return want.length > 0 && got.length === want.length && crypto.timingSafeEqual(got, want);
};
const readJson = (req) => new Promise((res, rej) => {
  let n = 0; const chunks = [];
  req.on("data", (c) => { n += c.length; if (n > 256 * 1024) { rej(new Error("body too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => { try { res(JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch (e) { rej(e); } });
  req.on("error", rej);
});
const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/healthz") return send(res, 200, { ok: true, gateway: !!gw?.connected, lastEventAgoMs: gw?.lastEventAt ? Date.now() - gw.lastEventAt : null });
    if (!url.pathname.startsWith("/internal/")) return send(res, 404, { error: "not found" });
    if (!authed(req)) return send(res, 401, { error: "unauthorized" });

    // สถานะเซิร์ฟเวอร์ล่าสุด (จากแคช event) — Worker ใช้เป็นบริบทแทนการเรียก overview
    if (url.pathname === "/internal/state") {
      const snap = cache.snapshot(url.searchParams.get("guild_id") || undefined);
      return snap ? send(res, 200, snap) : send(res, 503, { error: "ยังไม่ได้รับข้อมูลเซิร์ฟเวอร์จาก Discord" });
    }
    // ลงมือสั่ง Discord: { guild_id?, owner_id?, bot_id?, protected_ids?, stop_on_error?, actions:[{id?,op,args}] }
    if (req.method === "POST" && url.pathname === "/internal/exec") {
      const b = await readJson(req);
      const guildId = b.guild_id || cache.snapshot()?.id;
      if (!guildId) return send(res, 503, { error: "ไม่ทราบ guild" });
      if (!Array.isArray(b.actions) || b.actions.length === 0 || b.actions.length > 50) return send(res, 400, { error: "actions ต้องมี 1-50 รายการ", ops: OP_NAMES });
      const ctx = { rest, cache, guildId, ownerId: b.owner_id, botId: b.bot_id || gw?.userId, protectedIds: new Set((b.protected_ids || []).map(String)) };
      const results = await runActions(ctx, b.actions, { stopOnError: !!b.stop_on_error });
      return send(res, 200, { ok: results.every((r) => r.ok), results });
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    log.error("[http]", e.message);
    return send(res, 500, { error: e.message });
  }
});
server.listen(PORT, () => log.info("[gateway] http :" + PORT));

async function fetchBootstrap() {
  if (!WORKER_BASE) return false;
  try {
    const r = await fetch(WORKER_BASE + "/internal/bootstrap", { headers: { "x-internal-secret": SECRET }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error("bootstrap " + r.status);
    const j = await r.json(); if (j.bot_token) BOT_TOKEN = j.bot_token;
    return !!BOT_TOKEN;
  } catch (e) { log.error("[gateway] bootstrap:", e.message); return false; }
}

async function onDispatch(t, d) {
  cache.apply(t, d);
  // v6: interaction (ปุ่มกด/slash ที่ส่งผ่าน gateway) → ส่งต่อให้ Worker จัดการทันที
  //   ทำให้ปุ่มทุกปุ่มทำงานได้แม้แอป Discord จะไม่ได้ตั้ง Interactions Endpoint URL ก็ตาม
  if (t === "INTERACTION_CREATE") {
    fetch(WORKER_BASE + "/internal/interaction", {
      method: "POST", headers: { "Content-Type": "application/json", "x-internal-secret": SECRET },
      body: JSON.stringify(d), signal: AbortSignal.timeout(10000),
    }).catch((e) => log.error("[interaction]", e.message));
    return;
  }
  if (t === "MESSAGE_CREATE" && d.content && !d.author?.bot) await onMessage(d);
}

// ข้อความสถานะของบอทเองที่ไม่ควรกลายเป็น "บริบทคำสั่ง" ของงานถัดไป (กันบอทจับข้อความตอบกลับของตัวเอง)
const BOT_NOISE_RE = /^(🔎|⏳|🛠️|⚠️|⏸️?|📋|🟢|🛡️|⬜|📊|🔔|💤|🧠|🗂️|📅|🗣️|🗳️|📝|🔍)/;
const isBotNoise = (m) =>
  m.b && (BOT_NOISE_RE.test(String(m.t ?? "").trim()) ||
    /กำลังตรวจข้อมูลจริงก่อนตอบ|กำลังทำอยู่|ยังอยู่ในคิวดำเนินการ|ยังไม่สำเร็จภายใน|รายการรออนุมัติ|สรุปคำถาม\/กิจกรรมล่าสุด|สถานะระบบ ORDIVERITH/.test(String(m.t ?? "")));

// ดึงบริบทบทสนทนาจริงจากช่อง (ข้อความล่าสุดก่อนข้อความนี้) — Discord เก็บอยู่แล้ว
//   เอามาให้ Worker ใช้ต่อบทสนทนา แทนการเก็บประวัติซ้ำในฐานข้อมูล
async function channelContext(channelId, beforeId) {
  try {
    const msgs = await rest.request("GET", `/channels/${channelId}/messages?limit=12&before=${beforeId}`);
    if (!Array.isArray(msgs)) return [];
    const seenText = new Set();
    return msgs
      .reverse() // เรียงเวลาเก่า → ใหม่
      .map((m) => ({ u: String(m.author?.username ?? "?").slice(0, 32), b: !!m.author?.bot, t: String(m.content ?? "").slice(0, 500) }))
      .filter((m) => m.t.trim() && !isBotNoise(m))
      .filter((m) => { const k = `${m.b ? "b" : "u"}:${m.t.trim()}`; if (seenText.has(k)) return false; seenText.add(k); return true; });
  } catch (e) {
    log.warn("[ctx]", e.message);
    return [];
  }
}

async function onMessage(msg) {
  const me = gw.userId;
  if (msg.author?.id === me) return; // v19.4: ข้อความของบอทเองไม่ใช่คำสั่ง — กัน loop จับข้อความตอบกลับของตัวเอง
  const direct = msg.mention_everyone || msg.mentions?.some?.((m) => m.id === me) || new RegExp(`<@!?${me}>`).test(msg.content);
  const ref = msg.referenced_message;
  const isReplyToBot = !!ref && ref.author?.id === me; // ตอบกลับข้อความของบอท = คุยต่อโดยไม่ต้อง mention
  if ((!direct && !isReplyToBot) || seen.has(msg.id)) return;
  seen.add(msg.id); if (seen.size > 50) seen.delete(seen.values().next().value);
  const clean = msg.content.replace(/<@!?[0-9]+>/g, "").trim();
  if (!clean) return;
  rest.request("POST", `/channels/${msg.channel_id}/typing`).catch(() => {});
  const m = clean.match(/^(ceo|coo|cto|cmo|chro)\b/i);
  // v6: บริบทบทสนทนาจากข้อความจริงในช่อง (ส่งให้ Worker แทนการดึงประวัติจาก DB)
  const ctx = await channelContext(msg.channel_id, msg.id);
  const reply = (content, ref) => rest.request("POST", `/channels/${msg.channel_id}/messages`,
    { content: content.slice(0, 1900), allowed_mentions: { parse: [] }, ...(ref ? { message_reference: { message_id: msg.id } } : {}) }).catch((e) => log.error("[reply]", e.message));
  try {
    const r = await fetch(WORKER_BASE + "/internal/task", {
      method: "POST", headers: { "Content-Type": "application/json", "x-internal-secret": SECRET }, signal: AbortSignal.timeout(90000), // v8: 40→90s รองรับการส่งต่อให้เพื่อนร่วมทีมแบบ inline (ผู้รับลงมือทันทีในคราวเดียวกัน)
      body: JSON.stringify({ role: m ? m[1].toLowerCase() : undefined, channel_context: ctx, question: clean.replace(/^(ceo|coo|cto|cmo|chro)\b\s*/i, ""), user_id: msg.author.id, username: String(msg.author.username || "").slice(0, 32), channel_id: msg.channel_id, message_id: msg.id }),
    });
    if (!r.ok) throw new Error("worker " + r.status);
    const out = await r.json();
    const sent = await reply(out.text || "⏳ กำลังทำอยู่ คำตอบจะตามมาในช่องนี้ครับ/ค่ะ", !!out.text);
    // ผูก id ข้อความบอทกับงาน เพื่อให้ผู้ใช้ reply ข้อความนี้แล้วคุยต่อได้
    if (sent?.id && out.task_id && out.text) {
      fetch(WORKER_BASE + "/internal/bind", { method: "POST", headers: { "Content-Type": "application/json", "x-internal-secret": SECRET }, body: JSON.stringify({ task_id: out.task_id, bot_message_id: sent.id }), signal: AbortSignal.timeout(10000) }).catch((e) => log.error("[bind]", e.message));
    }
  } catch (e) {
    log.error("[gateway] task:", e.message);
    await reply("⚠️ ระบบขัดข้องชั่วคราว จะลองใหม่เองครับ/ค่ะ");
  }
}

(async () => {
  if (!SECRET) { log.error("[gateway] ต้องตั้ง INTERNAL_SECRET"); process.exit(1); }
  for (let i = 0; i < 40 && !BOT_TOKEN; i++) { if (await fetchBootstrap()) break; await new Promise((r) => setTimeout(r, 15000)); }
  if (!BOT_TOKEN) log.error("[gateway] ไม่มี bot token — ตั้ง DISCORD_BOT_TOKEN หรือให้ Worker ส่ง bootstrap");
  gw = new DiscordGateway({ getToken: () => BOT_TOKEN, intents: INTENTS, onDispatch, log });
  gw.start();
  if (!process.env.DISCORD_BOT_TOKEN) setInterval(fetchBootstrap, 6 * 3600 * 1000);
})();

process.on("unhandledRejection", (e) => log.error("[gateway] unhandled:", e?.message || e));
process.on("SIGTERM", () => { gw?.stop(); server.close(() => process.exit(0)); });
