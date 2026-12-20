// worker/src/memory.js — ระบบความจำของ ORDIVERITH (สร้างใหม่ 20 ธ.ค. 2026)
//
// สถาปัตยกรรม 3 ชั้น:
//   1) ความจำระยะยาว (semantic)  — ตาราง agent_memory ผ่าน RPC mem_*
//      - scope="role"  : ความจำส่วนตัวของแต่ละตำแหน่ง (คนอื่นมองไม่เห็น)
//      - scope="team"  : ความจำส่วนกลางทั้งองค์กร (ทุกตำแหน่งใช้ร่วม)
//      - scope="user"  : ข้อเท็จจริง/ความชอบของผู้ใช้แต่ละคน
//   2) ความจำตอนสนทนา (episodic) — kind="episode" TTL 72 ชม. บันทึกอัตโนมัติทุกงานที่ตอบผู้ใช้
//      ใช้ต่อบทสนทนา ("เมื่อกี้เขาถามอะไร ตอบไปอะไร") โดยไม่ต้องเสียพื้นที่เก็บของดิบ
//   3) การกลั่นกลางคืน (distill) — รวม episode เก่าเป็นข้อเท็จจริงสั้นๆ แล้วลบต้นฉบับ
//      = "เก็บแบบบีบอัด" ตามแนวคิด memory ของ AI จริง
//
// หมายเหตุสำคัญ: sb_secret key เข้าตาราง agent_memory ตรงๆ ไม่ได้ (RLS) ต้องผ่าน RPC mem_*
// ซึ่งเป็น SECURITY DEFINER — ทุกการอ่าน/เขียนความจำในไฟล์นี้จึงเรียกผ่าน RPC เท่านั้น
import { sb, getConfig, audit } from "./db.js";
import { chatModel } from "./models.js";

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

async function recall(env, { q = "", role = "ceo", user = null, trusted = true, k = 6, poolSize = 40 } = {}) {
  let rows;
  try {
    rows = (await rpc(env, "mem_recall", { p_q: clip(q, 200), p_role: role, p_user: user, p_trusted: !!trusted, p_k: poolSize })) ?? [];
  } catch (e) {
    console.error("mem_recall failed:", e.message);
    return [];
  }
  if (!rows.length) return [];
  return rows
    .map((r) => ({ ...r, _score: scoreMemory(r, q) }))
    .sort((a, b) => b._score - a._score)
    .slice(0, k);
}

async function episodes(env, { user, hours = 24, n = 4 } = {}) {
  if (!user) return [];
  try {
    return (await rpc(env, "mem_episodes", { p_user: user, p_hours: hours, p_n: n })) ?? [];
  } catch (e) {
    console.error("mem_episodes failed:", e.message);
    return [];
  }
}

// ───────── สกัด user id จากงาน (member ฝัง <@id> ใน goal / owner ใช้ owner_id) ─────────
function extractUserId(task, cfg) {
  const m = String(task.goal ?? "").match(/<@!?(\d+)>/);
  if (m) return m[1];
  return cfg?.owner_id ?? null;
}
function extractUsername(task) {
  const m = String(task.goal ?? "").match(/<@\d+>\s*\(([^)]+)\)/);
  return m ? m[1] : null;
}

// ───────── บล็อกความจำสำหรับยัดเข้า system prompt ─────────
// หลักการ (owner กำหนด 21 ธ.ค. 2026 — แก้ปัญหา "AI ถูกล้างสมอง/ยึดติวิธีเดิม"):
//   · ความจำ = บันทึกในอดีต ไม่ใช่ความจริงปัจจุบัน → ใส่วันที่ให้เห็นเสมอ + ป้ายเตือน "อาจล้าสมัย"
//   · บทสนทนาเก่า (episode) ฉีดเฉพาะที่ "เกี่ยวข้องกับคำถามปัจจุบัน" เท่านั้น — ห้ามเอาเรื่องเก่าไม่เกี่ยว
//     มายัดทุกครั้ง (เคยทำให้ AI เสนอลบช่องซ้ำๆ จากบทสนทนาเดิม) + ระบุชัดว่าเป็นบริบท ห้ามนำไปเสนอทำซ้ำ
function fmtDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleDateString("th-TH", { day: "numeric", month: "short" });
}

async function buildMemoryBlock(env, { role, task, cfg, budgetChars = 2000 } = {}) {
  const goal = String(task.goal ?? "");
  const userId = extractUserId(task, cfg);
  const trusted = task.source !== "member";

  const [facts, eps] = await Promise.all([
    recall(env, { q: goal, role, user: userId, trusted, k: 8 }),
    episodes(env, { user: userId, hours: 48, n: 8 }),
  ]);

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
  if (eps.length) {
    // กรองเฉพาะ episode ที่เกี่ยวข้องกับคำถามปัจจุบันจริงๆ (คะแนน n-gram ทับซ้อน) — กันเรื่องเก่าไม่เกี่ยวหลุดเข้ามาปั่นพฤติกรรม
    const rel = eps
      .map((e) => ({ e, s: scoreMemory({ ...e, mtext: e.text ?? e.mtext, importance: 2, kind: "episode" }, goal) }))
      .filter((x) => x.s >= 2.5)
      .sort((a, b) => b.s - a.s)
      .slice(0, 3)
      .map((x) => x.e);
    if (rel.length) {
      const lines = rel.map((e) => `- ${clip(e.text ?? e.mtext, 180)}`);
      out += `\n\nบทสนทนาเก่าที่เกี่ยวข้องกับเรื่องนี้ (บริบทเพื่อความต่อเนื่องเท่านั้น — ห้ามนำเรื่องเก่าไปเสนอทำซ้ำ/ถามซ้ำ/เสนอลบหรือแก้อะไรเอง เว้นแต่ผู้ใช้จะถามถึงเรื่องนั้นเอง):\n${lines.join("\n")}`;
    }
  }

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

// ───────── บันทึก episode อัตโนมัติหลังงานผู้ใช้จบ ─────────
async function logEpisode(env, task, answer, cfg) {
  if (task.source !== "owner" && task.source !== "member") return; // เฉพาะงานที่ตอบคนจริง
  const body = String(answer ?? "").trim();
  if (!body || body.toUpperCase().startsWith("NOOP") || body.length < 15) return;
  const userId = extractUserId(task, cfg);
  if (!userId) return;
  const who = extractUsername(task);
  const goal = clip(String(task.goal ?? "").replace(/^\[สมาชิก[^\]]*\]\s*/, ""), 180);
  await remember(env, {
    scope: "user",
    role: task.role,
    user: userId,
    kind: "episode",
    text: `${who ? `${who} ` : ""}ถาม: ${goal}\n${String(task.role).toUpperCase()} ตอบ: ${clip(body, 320)}`,
    ttlHours: 72,
    sourceTask: task.id,
  });
}

// ───────── การกลั่นกลางคืน: episode เก่า → ข้อเท็จจริง ─────────
const DISTILL_PROMPT = `คุณคือระบบกลั่นความจำขององค์กร AI ให้เปลี่ยน "บันทึกบทสนทนา" ด้านล่างให้เป็นข้อเท็จจริงถาวรที่ควรจำระยะยาว
เก็บเฉพาะ: ความชอบ/ความต้องการของเจ้าของหรือสมาชิก, ข้อตกลง/การตัดสินใจ, แผนที่ยังใช้อยู่, ข้อกำหนดของเซิร์ฟเวอร์
ทิ้ง: คำถามทั่วไปที่ถามแล้วจบ, คำตอบที่เป็นข้อมูลชั่วคราว, เรื่องที่คุยแล้วไม่มีผลต่ออนาคต
ถ้าไม่มีอะไรควรจำเลย ตอบ {"facts":[]}
ตอบเป็น JSON เดียว: {"facts":[{"scope":"team หรือ user","text":"ข้อเท็จจริงสั้นกระชับ 1-2 ประโยค","importance":1-5}]} ห้ามมีข้อความอื่น`;

async function distillMemories(env) {
  let old;
  try {
    old = (await rpc(env, "mem_old_episodes", { p_limit: 40, p_older_hours: 24 })) ?? [];
  } catch (e) {
    console.error("mem_old_episodes failed:", e.message);
    return { distilled: 0 };
  }
  if (!old.length) return { distilled: 0 };

  const input = old.map((e) => `- ${clip(e.text ?? e.mtext, 400)}`).join("\n").slice(0, 9000);
  let facts = [];
  try {
    const { text } = await chatModel(env, {
      system: DISTILL_PROMPT,
      messages: [{ role: "user", content: input }],
      temperature: 0.2,
      maxTokens: 900,
    });
    const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    facts = Array.isArray(j.facts) ? j.facts.slice(0, 12) : [];
  } catch (e) {
    console.error("distill model failed:", e.message);
    return { distilled: 0 };
  }

  const cfg = await getConfig(env).catch(() => ({}));
  let saved = 0;
  for (const f of facts) {
    const t = clip(f.text, 400);
    if (t.length < 10) continue;
    const r = await remember(env, {
      scope: f.scope === "user" ? "user" : "team",
      role: null,
      user: cfg.owner_id,
      kind: /ชอบ|ต้องการ|pref/i.test(t) ? "pref" : "fact",
      text: t,
      importance: Number(f.importance) || 3,
      public: f.scope !== "user",
      ttlHours: 60 * 24, // ข้อเท็จจริงอยู่ได้ ~2 เดือน แล้วให้รอบ merge ทับซ้ำ
    });
    if (r) saved++;
  }

  // ลบ episode ที่กลั่นแล้ว (ทั้งที่สกัดได้และไม่ได้ — ต้นทุนเก็บต่ำแต่ไม่ต้องการของเก่าค้าง)
  const ids = old.map((e) => e.id).filter((x) => Number.isFinite(x));
  if (ids.length) {
    try { await rpc(env, "mem_delete_ids", { p_ids: ids }); } catch (e) { console.error("mem_delete_ids failed:", e.message); }
  }
  return { distilled: saved, removed: ids.length };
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

// ───────── งานบ้านกลางคืน (เรียกจาก autonomy tick) ─────────
async function nightlyMaintenance(env) {
  const out = { distilled: 0 };
  try { out.distill = await distillMemories(env); } catch (e) { console.error("distill failed:", e.message); }
  try { await compactRoleMemories(env); } catch (e) { console.error("compact failed:", e.message); }
  try { await rpc(env, "mem_maintain", { p_max: 500 }); } catch (e) { console.error("mem_maintain failed:", e.message); }
  return out;
}

// ───────── สำรอง "สมอง" ทั้งหมดทุกคืน (Supabase free tier ไม่มี backup ให้) ─────────
// เก็บที่ R2 ถ้ามี binding BACKUP (เปิดใช้ R2 แล้ว) — ไม่งั้นลง KV (ฟรี 25MB/ค่า เพียงพอ)
// ข้อมูล: config (ตัด key ที่เป็น cooldown/secret) + งานล่าสุด + audit + ความจำทั้งหมด
// ความจำ: ลอง RPC mem_dump ก่อน (ต้องติดตั้ง migration 0005 — ครบทุกแถว)
//          ไม่มีก็ประกอบจาก mem_recall ทุกตำแหน่ง (team+role) + episode ของผู้ใช้ที่เคี่ยวๆ
async function backupMemory(env) {
  try {
    const date = new Date().toISOString().slice(0, 10);
    const [cfg, tasks, auditRows] = await Promise.all([
      sb(env, "GET", "agent_config?select=key,value&order=key.asc").catch(() => []),
      sb(env, "GET", "agent_tasks?select=id,role,goal,result,source,status,created_at&order=id.desc&limit=200").catch(() => []),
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

export { remember, recall, episodes, buildMemoryBlock, logEpisode, extractUserId, nightlyMaintenance, backupMemory, scoreMemory, rpc as memRpc };
