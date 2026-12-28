// worker/src/store.js — ชั้น data (universal 10 ชั้น): ฐานข้อมูล + การเชื่อมต่อ Supabase
//   รวมจาก db.js (sb/getConfig/setConfig/audit/nudgeScheduler) + supabase.js (pingSupabase)
//   หลักการ: ทุกการคุยกับ Supabase REST ผ่านไฟล์นี้ที่เดียว — จุดเดียวที่รู้เรื่อง auth header/แคช config
async function sbHeaders(env, extra = {}) {
  const key = String(env.SUPABASE_SERVICE_KEY || "");
  return {
    apikey: key,
    ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}),
    "Content-Type": "application/json",
    ...extra,
  };
}

// เรียก Supabase REST — path รูป "agent_tasks?select=..." หรือ "rpc/..."
async function sb(env, method, path, body, prefer = "return=representation") {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: await sbHeaders(env, { Prefer: prefer }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

// config แคชในหน่วยความจำ 60 วิ (ต่อ isolate)
let CFG_CACHE = { at: 0, data: null };
async function getConfig(env, force = false) {
  if (!force && CFG_CACHE.data && Date.now() - CFG_CACHE.at < 6e4) return CFG_CACHE.data;
  const rows = (await sb(env, "GET", "agent_config?select=key,value")) || [];
  const data = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  CFG_CACHE = { at: Date.now(), data };
  return data;
}
async function setConfig(env, key, value) {
  await sb(env, "POST", "agent_config?on_conflict=key",
    { key, value, updated_at: new Date().toISOString() },
    "resolution=merge-duplicates,return=minimal");
  CFG_CACHE.at = 0;
}

// audit trail — ทุกเหตุการณ์สำคัญของระบบบันทึกที่นี่
async function audit(env, role, tool, args, ok, result) {
  try {
    await sb(env, "POST", "agent_audit",
      { role, tool, args, ok, result: String(result ?? "").slice(0, 1500) },
      "return=minimal");
  } catch (e) { console.error("audit failed:", e.message); }
}

function clearConfigCache() { CFG_CACHE = { at: 0, data: null }; }

// ─── v15 Self-Scheduling Core: ขอให้ SchedulerDO ตื่นเร็วขึ้น (งานใหม่/งานกลับคิว) ───
//   เรียกตอน: สร้างงานใหม่ · งานจบพร้อมต่อ · งานถูกจัดคิว not_before ใหม่
//   ออกแบบ best-effort: พังก็ไม่กระทบอะไร (DO ตื่นตามขอบ MAX_GAP อยู่แล้ว + safety net cron ทุก 30 นาที)
async function nudgeScheduler(env, whenMs) {
  try {
    if (!env.SCHEDULER?.idFromName) return; // binding ยังไม่ได้ผูก (deploy เก่า) — เงียบผ่าน
    const id = env.SCHEDULER.idFromName("main");
    const stub = env.SCHEDULER.get(id);
    await stub.fetch("https://do/ping", { method: "POST", body: JSON.stringify({ whenMs: whenMs ?? Date.now() + 1000 }) });
  } catch { /* best-effort */ }
}

// keep-alive (ai_logs เลิกใช้แล้ว — ระบบความจำใหม่ใช้ agent_tasks + agent_memory)
async function pingSupabase(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/agent_config?select=key&limit=1`, {
      headers: await sbHeaders(env),
    });
  } catch (e) {
    console.error("supabase ping failed:", e.message);
  }
}

export { sb, getConfig, setConfig, audit, clearConfigCache, nudgeScheduler, pingSupabase };
