// ตัวลงมือ: รับรายการ action จาก Worker แล้วสั่ง Discord จริง (ผ่านคิวที่เคารพ rate limit) แล้วรายงานผลรายตัว
const CH_TYPE = { text: 0, voice: 2, category: 4, announcement: 5, forum: 15 };
const need = (a, k) => { if (a?.[k] === undefined || a[k] === null || a[k] === "") throw new Error(`ขาด argument: ${k}`); return a[k]; };
const bool = (v) => v === true || v === "true";

function channelId(ctx, ref) {
  const c = ctx.cache.findChannel(ctx.guildId, ref);
  if (!c) throw new Error(`ไม่พบช่อง: ${ref}`);
  return c.id;
}
const guarded = (ctx, id) => { if (ctx.protectedIds.has(String(id))) throw new Error("เป้าหมายนี้ระบบป้องกันไว้"); };

const OPS = {
  async send_message(c, a) { const id = channelId(c, need(a, "channel"));
    await c.rest.request("POST", `/channels/${id}/messages`, { content: String(need(a, "content")).slice(0, 1990), allowed_mentions: { parse: [] } }, a.reason); return "ส่งแล้ว"; },
  async create_channel(c, a) {
    const body = { name: String(need(a, "name")).slice(0, 90), type: CH_TYPE[a.type ?? "text"] ?? 0 };
    if (a.parent_id) body.parent_id = a.parent_id; if (a.topic) body.topic = String(a.topic).slice(0, 1000);
    if (bool(a.private)) body.permission_overwrites = [{ id: c.guildId, type: 0, deny: "1024" }, ...[c.ownerId, c.botId].filter(Boolean).map((id) => ({ id, type: 1, allow: "68608" }))];
    const r = await c.rest.request("POST", `/guilds/${c.guildId}/channels`, body, a.reason); return `สร้างแล้ว id=${r.id} name=${r.name}`; },
  async edit_channel(c, a) { const id = channelId(c, need(a, "channel")); guarded(c, id);
    const body = {}; for (const k of ["name", "topic", "parent_id"]) if (a[k]) body[k] = a[k];
    await c.rest.request("PATCH", `/channels/${id}`, body, a.reason); return "แก้ไขแล้ว"; },
  async delete_channel(c, a) { const id = channelId(c, need(a, "channel")); guarded(c, id);
    await c.rest.request("DELETE", `/channels/${id}`, undefined, a.reason); return "ลบแล้ว"; },
  async create_role(c, a) { const r = await c.rest.request("POST", `/guilds/${c.guildId}/roles`,
    { name: String(need(a, "name")).slice(0, 90), color: Number(a.color) || 0, hoist: bool(a.hoist), mentionable: bool(a.mentionable), permissions: "0" }, a.reason); return `สร้างแล้ว id=${r.id}`; },
  async delete_role(c, a) { await c.rest.request("DELETE", `/guilds/${c.guildId}/roles/${need(a, "role_id")}`, undefined, a.reason); return "ลบแล้ว"; },
  async assign_role(c, a) { await c.rest.request("PUT", `/guilds/${c.guildId}/members/${need(a, "user_id")}/roles/${need(a, "role_id")}`, undefined, a.reason); return "ให้ role แล้ว"; },
  async kick(c, a) { guarded(c, need(a, "user_id")); await c.rest.request("DELETE", `/guilds/${c.guildId}/members/${a.user_id}`, undefined, a.reason); return "เตะแล้ว"; },
  async ban(c, a) { guarded(c, need(a, "user_id")); await c.rest.request("PUT", `/guilds/${c.guildId}/bans/${a.user_id}`, {}, a.reason); return "แบนแล้ว"; },
  async timeout(c, a) { guarded(c, need(a, "user_id")); const m = Math.min(1440, Math.max(1, Number(a.minutes) || 10));
    await c.rest.request("PATCH", `/guilds/${c.guildId}/members/${a.user_id}`, { communication_disabled_until: new Date(Date.now() + m * 6e4).toISOString() }, a.reason); return `timeout ${m} นาที`; },
  async create_event(c, a) { const r = await c.rest.request("POST", `/guilds/${c.guildId}/scheduled-events`, {
    name: String(need(a, "name")).slice(0, 100), description: String(a.description ?? "").slice(0, 900), scheduled_start_time: need(a, "start_time"), scheduled_end_time: need(a, "end_time"),
    privacy_level: 2, entity_type: 3, entity_metadata: { location: String(a.location ?? "ในเซิร์ฟเวอร์").slice(0, 100) } }, a.reason); return `สร้างกิจกรรมแล้ว id=${r.id}`; },
  async create_invite(c, a) { const id = channelId(c, need(a, "channel"));
    const r = await c.rest.request("POST", `/channels/${id}/invites`, { max_age: 604800, max_uses: Number(a.max_uses) || 0, unique: true }, a.reason); return `https://discord.gg/${r.code}`; },
  // v8: rest passthrough — บอททำอะไรได้ Worker ก็สั่งได้ (path ที่มี {guild} จะถูกแทน id เซิร์ฟเวอร์ให้)
  async rest(c, a) {
    const method = String(need(a, "method") ?? "GET").toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error(`method ไม่รองรับ: ${method}`);
    const path = String(need(a, "path") ?? "").replace(/\{guild\}/g, c.guildId).replace(/\{guild_id\}/g, c.guildId);
    if (!path.startsWith("/")) throw new Error("path ต้องขึ้นต้นด้วย /");
    if (method === "DELETE" && /^\/guilds\/\d+$/.test(path.split("?")[0])) throw new Error("ห้ามลบเซิร์ฟเวอร์ (self-protection)");
    let body;
    if (a.body !== undefined && a.body !== null && a.body !== "") body = typeof a.body === "string" ? JSON.parse(a.body) : a.body;
    const r = await c.rest.request(method, path, body, a.reason);
    return r === undefined || r === null ? "สำเร็จ (ไม่มีเนื้อหาตอบกลับ)" : JSON.stringify(r).slice(0, 1500);
  },
};
export const OP_NAMES = Object.keys(OPS);

// actions: [{ id?, op, args }] — ทำตามลำดับ ตัวไหนพังไม่ล้มทั้งชุด (stopOnError=true ถ้าต้องการหยุด)
export async function runActions(ctx, actions, { stopOnError = false } = {}) {
  const out = [];
  for (const [i, act] of actions.entries()) {
    const t0 = Date.now(); const id = act.id ?? i;
    try {
      const fn = OPS[act.op]; if (!fn) throw new Error(`ไม่รู้จักคำสั่ง ${act.op}`);
      out.push({ id, op: act.op, ok: true, result: await fn(ctx, act.args || {}), ms: Date.now() - t0 });
    } catch (e) {
      out.push({ id, op: act.op, ok: false, error: e.message, ms: Date.now() - t0 });
      if (stopOnError) break;
    }
  }
  return out;
}
