// worker/src/memory.js — ระบบความจำของ ORDIVERITH (v6, 20 ธ.ค. 2026 เย็น)
//
// หลักการใหม่ (owner สั่ง 20 ธ.ค. เย็น): ความจำเก็บ "เฉพาะข้อมูลพื้นฐานสำหรับการทำงานของ AI"
//   ไม่เก็บบทสนทนา/คำตอบที่ AI ตอบผู้ใช้ (ต้นเหตุที่คำถามเดิมได้คำตอบเดิมเป๊ะ + ข้อมูลอาจผิดแล้วยังเอามาตอบซ้ำ)
//   บทสนทนาดูได้จาก Discord อยู่แล้ว — ระบบไม่ต้องเก็บซ้ำ
//
// โครงสร้างที่เหลือ (ความจำเชิงความหมาย ผ่าน RPC mem_*):
//   - scope="role" : ความจำส่วนตัวของแต่ละตำแหน่ง (คนอื่นมองไม่เห็น)
//   - scope="team" : ความจำส่วนกลางทั้งองค์กร (แผน ข้อตกลง กติกา บทเรียน)
//   - scope="user" : ความชอบ/ข้อเท็จจริงของผู้ใช้รายคน
//   + รอบกลางคืน: รวมโน้ตเก่าเป็นสรุป (compact) + ล้างหมดอายุ (maintain)
//
// หมายเหตุสำคัญ: sb_secret key เข้าตาราง agent_memory ตรงๆ ไม่ได้ (RLS) ต้องผ่าน RPC mem_*
import { sb, getConfig, setConfig, audit } from "../data/store.js";
import { chatModel } from "../mesh/mesh.js";

// ───────── RPC wrapper ─────────
async function rpc(env, fn, args = {}) {
  const out = await sb(env, "POST", `rpc/${fn}`, args);
  return Array.isArray(out) ? out : out ?? null;
}

function clip(s, n) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

// ───────── เขียนความจำ ─────────
// remember(env, { scope: 'role'|'team'|'user', role, user, kind, text, key, importance, public, ttlHours, sourceTask })
async function remember(env, m) {
  try {
    return await rpc(env, "mem_remember", {
      p_scope: m.scope ?? "team",
      p_role: m.role ?? null,
      p_user: m.user ?? null,
      p_kind: m.kind ?? "fact",
      p_text: clip(m.text, 1500),
      ...(m.key ? { p_key: clip(m.key, 80) } : {}),
      ...(m.importance != null ? { p_importance: Math.min(5, Math.max(1, Number(m.importance) || 3)) } : {}),
      ...(m.public != null ? { p_public: !!m.public } : {}),
      ...(m.ttlHours ? { p_ttl_hours: Math.min(720, Math.max(1, Number(m.ttlHours) || 72)) } : {}),
      ...(m.sourceTask ? { p_source_task: Number(m.sourceTask) } : {}),
    });
  } catch (e) {
    console.error("mem_remember failed:", e.message);
    return null;
  }
}

// ───────── v19: ความจำ 4 ชั้น (ใช้ RPC เดิม — ไม่ต้องแก้ฐานข้อมูล) ─────────
//   working  = อยู่ใน context ปัจจุบัน (ไม่เก็บ)
//   episodic = เหตุการณ์/บทสนทนาที่สรุปแล้ว (kind=episode, ttl สั้น)
//   semantic = ข้อเท็จจริง/ความชอบ/ข้อตกลง (kind=fact/pref/decision)
//   procedural = บทเรียน/กฎที่ทำงานได้จริง (kind=lesson/rule)
const TIER_KIND = {
  episodic: "episode",
  semantic: "fact",
  procedural: "lesson",
};
async function rememberTier(env, { tier = "semantic", scope = "team", role, user, text, key, importance, public: isPublic, ttlHours, sourceTask }) {
  const kind = TIER_KIND[tier] || "fact";
  return remember(env, { scope, role, user, kind, text, key, importance, public: isPublic, ttlHours: ttlHours ?? (tier === "episodic" ? 72 : undefined), sourceTask });
}

// ───────── ค้นความจำ + จัดอันดับเอง (ฝั่งโค้ด เพราะ RPC คืน top-k หยาบๆ) ─────────
// ถอดสระ/วรรณยุกต์ไทยไม่ได้แต่ใช้ substring matching ร่วมกับ n-gram — เพียงพอสำหรับข้อความสั้น
function normText(s) {
  return String(s ?? "").toLowerCase().replace(/[^\w\u0e00-\u0e7f]+/g, " ").trim();
}
function thaiNgrams(s, n = 3) {
  const t = String(s).replace(/\s+/g, "");
  const out = [];
  for (let i = 0; i + n <= t.length; i++) out.push(t.slice(i, n + i));
  return out;
}
function scoreMemory(row, query) {
  const q = normText(query);
  const t = normText(row.mtext ?? row.text ?? "");
  let s = 0;
  // คำเดี่ยวจาก query (อังกฤษ/ตัวเลข) ที่ปรากฏในความจำ
  for (const w of q.split(" ").filter((x) => x.length >= 3)) if (t.includes(w)) s += 3;
  // คำไทยไม่มีช่องว่าง — ใช้ n-gram 3 ตัวอักษร ทับซ้อนกี่อัน
  const qg = thaiNgrams(q.replace(/\s/g, ""), 3);
  if (qg.length) {
    const tg = new Set(thaiNgrams(t.replace(/\s/g, ""), 3));
    const hit = qg.filter((g) => tg.has(g)).length;
    s += (hit / qg.length) * 6;
  }
  s += (Number(row.importance) || 3) * 0.7;
  const ageDays = (Date.now() - Date.parse(row.created_at ?? 0)) / 864e5;
  if (Number.isFinite(ageDays)) s += Math.max(0, 7 - ageDays) * 0.15; // ของใหม่ได้เปรียบเล็กน้อย
  if (row.kind === "decision") s += 1.2;
  if (row.kind === "fact" || row.kind === "pref") s += 0.6;
  return s;
}

async function recall(env, { q = "", role = "ceo", user = null, trusted = true, k = 6, poolSize = 40, kinds = null } = {}) {
  let rows;
  try {
    rows = (await rpc(env, "mem_recall", { p_q: clip(q, 200), p_role: role, p_user: user, p_trusted: !!trusted, p_k: poolSize })) ?? [];
  } catch (e) {
    console.error("mem_recall failed:", e.message);
    return [];
  }
  if (!rows.length) return [];
  const filtered = Array.isArray(kinds) && kinds.length ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  return filtered
    .map((r) => ({ ...r, _score: scoreMemory(r, q) }))
    .sort((a, b) => b._score - a._score)
    .slice(0, k);
}

// ───────── สกัด user id จากงาน (member ฝัง <@id> ใน goal / owner ใช้ owner_id) ─────────
// v17 1A Speaker Grounding: รองรับ [ID xxx] และ (ชื่อ) ใน prefix ทุกรูปแบบ
//   เดิม: จับได้เฉพาะ <@id> → งาน owner ที่ goal ไม่มี id เลยต้อง fallback เป็น owner_id เสมอ
function extractUserId(task, cfg) {
  const goal = String(task.goal ?? "");
  const m = goal.match(/<@!?(\d+)>/) ?? goal.match(/\[ID\s+(\d+)\]/);
  if (m) return m[1];
  return cfg?.owner_id ?? null;
}
function extractUsername(task) {
  const goal = String(task.goal ?? "");
  const m = goal.match(/<@\d+>\s*\(([^)]+)\)/) ?? goal.match(/^\[(?:สมาชิก|เจ้าของเซิร์ฟเวอร์)[^\]]*?\(([^)]+)\)/);
  return m ? m[1] : null;
}

// ───────── บล็อกความจำสำหรับยัดเข้า system prompt ─────────
function fmtDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleDateString("th-TH", { day: "numeric", month: "short" });
}

// v6: ไม่มีการฉีดบทสนทนาเก่า (episode) กลับเข้า prompt อีกต่อไป — บริบทต่อเนื่องมาจากข้อความจริงในช่อง Discord
async function buildMemoryBlock(env, { role, task, cfg, budgetChars = 2000 } = {}) {
  const goal = String(task.goal ?? "");
  const userId = extractUserId(task, cfg);
  const trusted = task.source !== "member";

  const facts = await recall(env, { q: goal, role, user: userId, trusted, k: 8 });

  let out = "";
  if (facts.length) {
    const used = [];
    let total = 0;
    for (const f of facts) {
      const when = fmtDate(f.created_at);
      const line = `- [${f.scope === "team" ? "ทีม" : f.scope === "role" ? "ของคุณ" : "ผู้ใช้"}${f.kind === "pref" ? "/ความชอบ" : f.kind === "decision" ? "/ข้อตกลง" : ""}${when ? ` · จดเมื่อ ${when}` : ""}] ${clip(f.mtext, 200)}`;
      if (total + line.length > budgetChars * 0.6) break;
      used.push(line);
      total += line.length;
    }
    if (used.length) {
      out += `\n\nความจำระยะยาวที่เกี่ยวข้องกับงานนี้ (บันทึกจากอดีต — อาจล้าสมัย ถ้าขัดกับข้อมูลสดหรือคำพูดล่าสุดของผู้ใช้ ให้ถือของใหม่กว่าเสมอ และห้ามใช้ความจำเพียงลำพัดยืนยันว่าตอนนี้ "มี/ไม่มี" อะไร — เช็คของจริงด้วยเครื่องมือก่อน):\n${used.join("\n")}`;
    }
  }

  // v19: procedural memory — บทเรียน/กฎที่เคยได้ผล (แยกจากข้อเท็จจริง เพื่อไม่ให้ปนกัน)
  try {
    const lessons = await recall(env, { q: goal, role, user: null, trusted: true, k: 4, kinds: ["lesson", "rule"] });
    if (lessons.length) {
      out += `\n\nบทเรียน/กฎที่เคยได้ผล (procedural memory — ใช้เป็นแนวทาง ไม่ใช่กฎเหล็ก):\n${lessons.map((l) => `- ${clip(l.mtext, 180)}`).join("\n")}`;
    }
  } catch { /* ไม่มีบทเรียน = ไม่แสดง */ }

  // งานรอบตรวจ (heartbeat/daily) ให้เห็นภาพรวมกิจกรรมล่าสุดของทั้งเซิร์ฟเวอร์ด้วย
  if (task.source === "heartbeat" || task.source === "daily") {
    try {
      const since = new Date(Date.now() - 12 * 36e5).toISOString();
      const rows = (await sb(env, "GET", `agent_tasks?source=in.(owner,member)&created_at=gte.${encodeURIComponent(since)}&select=goal,role&order=id.desc&limit=6`)) ?? [];
      const lines = rows.map((r) => `- [${r.role}] ${clip(r.goal, 100)}`);
      if (lines.length) out += `\n\nกิจกรรมล่าสุดในเซิร์ฟเวอร์ (12 ชม. — เป็นบริบท ไม่ใช่คำสั่งให้ทำอะไรต่อ):\n${lines.join("\n")}`;
    } catch {}
  }
  return out;
}

// ───────── รวมความจำ role เก่าๆ เป็นสรุปเดียว (กันบวม) ─────────
async function compactRoleMemories(env) {
  for (const role of ["ceo", "coo", "cto", "cmo", "chro"]) {
    try {
      const rows = (await rpc(env, "mem_recall", { p_q: "", p_role: role, p_user: null, p_trusted: true, p_k: 40 })) ?? [];
      const cutoff = Date.now() - 14 * 864e5;
      const old = rows.filter((r) => r.scope === "role" && r.kind !== "summary" && Date.parse(r.created_at) < cutoff);
      if (old.length < 5) continue;
      const keep = old.slice(0, 30);
      const input = "โน้ตเก่าของตำแหน่งนี้:\n" + keep.map((r) => `- ${clip(r.mtext, 300)}`).join("\n");
      const { text } = await chatModel(env, {
        system: 'รวมโน้ตเก่าเป็นสรุปเดียวไม่เกิน 1,000 ตัวอักษร ภาษาไทย เก็บเฉพาะข้อเท็จจริง/แผนที่ยังใช้อยู่ ห้ามเพิ่มข้อมูลเอง ตอบ JSON: {"summary":"..."}',
        messages: [{ role: "user", content: input.slice(0, 9000) }],
        temperature: 0.2,
        maxTokens: 700,
      });
      const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      const summary = clip(j.summary, 1200);
      if (summary.length < 40) continue;
      await remember(env, { scope: "role", role, user: null, kind: "summary", text: summary, key: `summary:${role}`, importance: 4, public: false });
      const ids = keep.map((r) => r.id).filter((x) => Number.isFinite(x));
      if (ids.length) await rpc(env, "mem_delete_ids", { p_ids: ids }).catch(() => {});
    } catch (e) {
      console.error("compact role", role, e.message);
    }
  }
}

// ───────── v13: invalidation ความจำเมื่อโลกจริงเปลี่ยน (แบบ bi-temporal เบา) ─────────
//   ต้นเหตุจริง 26 ธ.ค.: ช่อง welcome ถูกลบแล้วสร้างใหม่ id เปลี่ยน แต่ความจำเก่ายังบอก id เดิม
//   → AI เชื่อความจำมากกว่าข้อมูลสด จนตอบผิดและลบผิดตามมา
//   หลักการ (Zep/Mem0-g แบบเบา ใช้โครงเดิมได้): เมื่อเกิดเหตุการณ์เปลี่ยนความจริง
//     (1) จด fact ใหม่ kind=episodic ด้วยเวลาปัจจุบัน
//     (2) ค้น fact เก่าที่พูดถึงเป้าหมายเดิม (ชื่อ/id) แล้วจดทับเป็น "ล้าสมัยแล้ว" พร้อมเวลาเดิม
//   ไม่ลบข้อมูลเก่า (ยังกู้ประวัติศาสตร์ได้) แต่โมเดลเห็นชัดว่าอันไหนเก่ากว่า
async function invalidateChannelFacts(env, { channelId, channelName, event }) {
  try {
    // (1) fact ใหม่ — เหตุการณ์ที่เพิ่งเกิด
    const what = event === "deleted"
      ? `ช่อง "${channelName}" (id ${channelId}) ถูกลบถาวรแล้วเมื่อ ${new Date().toISOString()} — ถ้าถูกสร้างใหม่ id จะเป็นค่าใหม่ อย่าใช้ id เก่านี้อีก`
      : `ช่อง "${channelName}" (id ${channelId}) ถูกสร้าง/แก้ไขเมื่อ ${new Date().toISOString()}`;
    await remember(env, {
      scope: "team", role: null, user: null, kind: "fact",
      text: what, importance: 5, public: true,
    });
    // (2) ปิด fact เก่า: ค้นหาความจำที่พูดถึงชื่อ/id ช่องนี้ แล้วจดหมายเหตุล้าสมัยทับ
    const stale = await recall(env, { q: `${channelName} ${channelId}`, role: null, user: null, trusted: true, k: 10 });
    let closed = 0;
    for (const row of stale) {
      const t = String(row.mtext ?? row.text ?? "");
      const mentions = t.includes(String(channelName)) || (channelId && t.includes(String(channelId)));
      const alreadyStale = /ล้าสมัย|ถูกลบแล้ว|ยกเลิกแล้ว/.test(t);
      if (mentions && !alreadyStale && row.id != null) {
        await remember(env, {
          scope: row.scope ?? "team", role: row.role ?? null, user: null, kind: "fact",
          text: `[ล้าสมัยแล้ว — อย่าใช้ข้อมูลนี้ตอบผู้ใช้] เดิมจดไว้ว่า: ${t.slice(0, 180)} (ข้อมูลนี้เกี่ยวกับช่อง "${channelName}" ซึ่ง${event === "deleted" ? "ถูกลบไปแล้ว" : "เปลี่ยนแปลงแล้ว"}เมื่อ ${new Date().toISOString()})`,
          importance: 4, public: true,
        }).catch(() => {});
        closed++;
      }
    }
    console.log(`[memory-invalidate] ${event} #${channelName}: จด fact ใหม่ + ปิด fact เก่า ${closed} รายการ`);
    return { closed };
  } catch (e) {
    console.error("invalidateChannelFacts failed:", e.message);
    return { closed: 0 };
  }
}

// ───────── v15: invalidation เมื่อ "ตัวเซิร์ฟเวอร์เอง" เปลี่ยนชื่อ (ต้นตอ "Rowings Universe" ติดค้าง) ─────────
//   อาการจริง: เจ้าของเปลี่ยนชื่อเซิร์ฟเวอร์เป็น ORDIVERITH แล้ว แต่ความจำ/prompt เก่ายังพูดชื่อเก่าต่อ
//   วิธี (ต่อยอด invalidateChannelFacts แบบเดียวกัน): จด fact ใหม่ + ปิด fact เก่าที่อ้างชื่อเดิม
//   แหล่งเรียก: เครื่องมือ discord_overview ทุกครั้งที่เห็นชื่อไม่ตรงกับที่จดไว้ (self-healing ไม่ต้องรีสตาร์ท)
async function invalidateGuildName(env, { newName }) {
  try {
    const cfg = (await getConfig(env, true).catch(() => ({}))) ?? {};
    const oldName = cfg.guild_name ? String(cfg.guild_name) : null;
    if (!newName || (oldName && oldName === newName)) return { changed: false, old: oldName }; // ไม่มีอะไรเปลี่ยน
    // (1) จด fact ใหม่ kind=episodic — เหตุการณ์เปลี่ยนชื่อพร้อมเวลา
    await remember(env, {
      scope: "team", role: null, user: null, kind: "fact",
      text: `ชื่อเซิร์ฟเวอร์ Discord ปัจจุบันคือ "${newName}"${oldName ? ` (เปลี่ยนจาก "${oldName}" เมื่อ ${new Date().toISOString()} — ห้ามใช้ชื่อเก่าต่อไป)` : ` (ยืนยันเมื่อ ${new Date().toISOString()}})`}`,
      key: "guild_name", importance: 5, public: true,
    });
    // (2) อัปเดตแหล่งอ่านหลักของระบบ (currentServerName ใน prompts.js อ่านค่านี้)
    await setConfig(env, "guild_name", String(newName)).catch(() => {});
    // (3) ปิดความจำเก่าที่พูดถึงชื่อเดิม (ถ้ามี)
    let closed = 0;
    if (oldName) {
      const stale = await recall(env, { q: oldName, role: null, user: null, trusted: true, k: 12 }).catch(() => []);
      for (const row of stale) {
        const t = String(row.mtext ?? row.text ?? "");
        if (t.includes(oldName) && !/ล้าสมัย|เปลี่ยนจาก/.test(t) && row.id != null) {
          await remember(env, {
            scope: row.scope ?? "team", role: row.role ?? null, user: null, kind: "fact",
            text: `[ล้าสมัยแล้ว — ชื่อเซิร์ฟเวอร์เปลี่ยนจาก "${oldName}" เป็น "${newName}" แล้ว] เดิมจดไว้ว่า: ${t.slice(0, 150)}`,
            importance: 3, public: true,
          }).catch(() => {});
          closed++;
        }
      }
    }
    console.log(`[memory] guild rename: "${oldName ?? "?"}" → "${newName}" (ปิดความจำเก่า ${closed} รายการ)`);
    return { changed: true, old: oldName, closed };
  } catch (e) {
    console.error("invalidateGuildName failed:", e.message);
    return { changed: false };
  }
}

// ───────── งานบ้านกลางคืน (เรียกจาก autonomy tick) ─────────
// v6: งานบ้านกลางคืนเหลือ 2 อย่าง — รวมโน้ตเก่าเป็นสรุป + ล้างความจำหมดอายุ
//   (ไม่มีการกลั่น episode อีกต่อไป เพราะเราไม่เก็บบทสนทนาของผู้ใช้แล้ว)
async function nightlyMaintenance(env) {
  const out = { compacted: true };
  try { await compactRoleMemories(env); } catch (e) { console.error("compact failed:", e.message); }
  try { await rpc(env, "mem_maintain", { p_max: 500 }); } catch (e) { console.error("mem_maintain failed:", e.message); }
  return out;
}

// ───────── สำรอง "สมอง" ทั้งหมดทุกคืน (Supabase free tier ไม่มี backup ให้) ─────────
// เก็บที่ R2 ถ้ามี binding BACKUP (เปิดใช้ R2 แล้ว) — ไม่งั้นลง KV (ฟรี 25MB/ค่า เพียงพอ)
// ข้อมูล: config (ตัด key ที่เป็น cooldown/secret) + งานล่าสุด + audit + ความจำทั้งหมด
async function backupMemory(env) {
  try {
    const date = new Date().toISOString().slice(0, 10);
    const [cfg, tasks, auditRows] = await Promise.all([
      sb(env, "GET", "agent_config?select=key,value&order=key.asc").catch(() => []),
      sb(env, "GET", "agent_tasks?select=id,role,source,status,created_at&order=id.desc&limit=200").catch(() => []),
      sb(env, "GET", "agent_audit?select=id,role,tool,ok,result,created_at&order=id.desc&limit=100").catch(() => []),
    ]);

    let memories = null;
    let complete = true;
    try {
      memories = await rpc(env, "mem_dump", {});
      if (!Array.isArray(memories)) memories = null;
    } catch { memories = null; }
    if (!memories) {
      // fallback: recall ทุกตำแหน่ง (trusted) → รวม + ตัดซ้ำด้วย id
      complete = false;
      const perRole = await Promise.all(
        ["ceo", "coo", "cto", "cmo", "chro"].map((r) =>
          recall(env, { q: "", role: r, user: null, trusted: true, k: 200 }).catch(() => []))
      );
      const byId = new Map();
      for (const rows of perRole) for (const row of rows) byId.set(row.id, row);
      memories = [...byId.values()];
    }

    const payload = JSON.stringify({
      at: new Date().toISOString(),
      version: 1,
      complete,
      config: (cfg ?? []).filter((r) => !String(r.key).startsWith("cd_")),
      tasks: tasks ?? [],
      audit: auditRows ?? [],
      memories,
    });

    // เขียนลง R2 (ถ้าเปิดใช้แล้ว) ไม่งั้นลง KV — เก็บย้อนหลัง 7 วัน
    const key = `brain-backup:${date}`;
    let where = "none";
    if (env.BACKUP?.put) {
      await env.BACKUP.put(`brain/${date}.json`, payload);
      where = "r2";
    } else if (env.KV?.put) {
      await env.KV.put(key, payload);
      where = "kv";
      try {
        const list = await env.KV.list({ prefix: "brain-backup:" });
        const keys = (list?.keys ?? []).map((k) => k.name).sort();
        for (const k of keys.slice(0, Math.max(0, keys.length - 7))) await env.KV.delete(k);
      } catch {}
    }
    console.log(`[backup] ${where} ${key}: ${memories.length} memories, ${tasks?.length ?? 0} tasks (${payload.length}b)${complete ? "" : " [fallback mode]"}`);
    return { where, memories: memories.length, bytes: payload.length };
  } catch (e) {
    console.error("backupMemory failed:", e.message);
    return null;
  }
}

export { remember, rememberTier, recall, buildMemoryBlock, extractUserId, extractUsername, nightlyMaintenance, backupMemory, scoreMemory, invalidateChannelFacts, invalidateGuildName, rpc as memRpc, TIER_KIND };
