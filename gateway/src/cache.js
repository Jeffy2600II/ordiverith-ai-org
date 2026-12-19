// แคชสถานะเซิร์ฟเวอร์จาก event ของ Discord — Worker ดึงไปใช้เป็นบริบทได้ทันที ไม่ต้องให้ AI เรียก overview
export class GuildCache {
  constructor() { this.guilds = new Map(); }
  #g(id) { if (!this.guilds.has(id)) this.guilds.set(id, { id, name: "", members: null, channels: new Map(), roles: new Map() }); return this.guilds.get(id); }
  apply(t, d) {
    switch (t) {
      case "GUILD_CREATE": { const g = this.#g(d.id); g.name = d.name; g.members = d.member_count ?? g.members;
        g.channels = new Map((d.channels || []).map((c) => [c.id, c])); g.roles = new Map((d.roles || []).map((r) => [r.id, r])); break; }
      case "GUILD_UPDATE": this.#g(d.id).name = d.name; break;
      case "GUILD_DELETE": this.guilds.delete(d.id); break;
      case "CHANNEL_CREATE": case "CHANNEL_UPDATE": if (d.guild_id) this.#g(d.guild_id).channels.set(d.id, d); break;
      case "CHANNEL_DELETE": if (d.guild_id) this.#g(d.guild_id).channels.delete(d.id); break;
      case "GUILD_ROLE_CREATE": case "GUILD_ROLE_UPDATE": this.#g(d.guild_id).roles.set(d.role.id, d.role); break;
      case "GUILD_ROLE_DELETE": this.#g(d.guild_id).roles.delete(d.role_id); break;
    }
  }
  snapshot(guildId) {
    const g = guildId ? this.guilds.get(guildId) : [...this.guilds.values()][0];
    if (!g) return null;
    const cats = new Map([...g.channels.values()].filter((c) => c.type === 4).map((c) => [c.id, c.name]));
    return {
      id: g.id, name: g.name, members: g.members,
      channels: [...g.channels.values()].map((c) => `${c.id}|${c.name}|t${c.type}|${cats.get(c.parent_id) ?? "-"}`),
      roles: [...g.roles.values()].map((r) => `${r.id}|${r.name}`),
    };
  }
  findChannel(guildId, ref) {
    const g = this.guilds.get(guildId); if (!g) return null;
    const id = String(ref).replace(/[<#>]/g, "");
    if (/^\d{15,25}$/.test(id)) return g.channels.get(id) || { id };
    const name = id.toLowerCase().replace(/^#/, "");
    const hits = [...g.channels.values()].filter((c) => c.name?.toLowerCase() === name);
    if (hits.length > 1) throw new Error(`ชื่อช่อง "${ref}" ซ้ำ ${hits.length} ช่อง ให้ระบุ id`);
    return hits[0] || null;
  }
}
