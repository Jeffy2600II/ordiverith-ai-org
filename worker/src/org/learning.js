// org/learning.js — v17 ระยะ 3B: การเรียนรู้ต่อเนื่องจากข้อมูลจริง
// ปรัชญา (รายงานวิจัย v17 ระยะ 3B): "ทุกสัปดาห์: วิเคราะห์ audit อัตโนมัติ (fail สาเหตุหลัก
//   ด่านที่ตีกลับบ่อย · ภาษาเล็ด) → สร้างงานปรับปรุงให้ทีม AI เอง"
//   ตัวชี้วัด: มีรายงานสัปดาห์ที่ทีม AI สร้างเอง + ตัวชี้วัดหลักดีขึ้นต่อเนื่อง 2 สัปดาห์
// ออกแบบ: วิเคราะห์ด้วย "โค้ดล้วน" (ไม่ใช้โมเดล — งบ 0 token) แล้วเก็บรายงานลง KV
//   + สร้างงานปรับปรุงให้ตำแหน่งที่เกี่ยวข้อง (ครั้งเดียวต่อสัปดาห์ กันซ้ำ)

import { sb, getConfig, setConfig, audit } from "../data/store.js";

// วิเคราะห์ audit 7 วันล่าสุด → ตัวเลขจริงทั้ง 5 มิติ
async function analyzeWeekly(env) {
  const since = new Date(Date.now() - 7 * 24 * 3600e3).toISOString();
  const rows = (await sb(env, "GET",
    `agent_audit?created_at=gte.${since}&select=tool,ok,result,role&limit=3000`).catch(() => [])) ?? [];

  const total = rows.length;
  const fails = rows.filter((r) => r.ok === false);
  const modelRows = rows.filter((r) => String(r.tool ?? "").startsWith("model:"));

  // 1) โมเดล: fail ตามสาเหตุ (429 โควตา vs อื่น ๆ)
  const modelFails = modelRows.filter((r) => !r.ok);
  const rate429 = modelFails.filter((r) => /429|rate/i.test(String(r.result ?? ""))).length;
  // cached_tokens รวม (ตัวชี้วัด 1B — ต้อง > 0 หลัง deploy)
  let cachedTokens = 0;
  for (const r of modelRows) {
    const m = String(r.result ?? "").match(/cached=(\d+)/);
    if (m) cachedTokens += Number(m[1]);
  }
  // 2) เครื่องมือ: อันดับ fail
  const toolFails = {};
  for (const r of fails) {
    if (String(r.tool ?? "").startsWith("model:")) continue;
    toolFails[r.tool] = (toolFails[r.tool] ?? 0) + 1;
  }
  const topToolFails = Object.entries(toolFails).sort((a, b) => b[1] - a[1]).slice(0, 5);
  // 3) ด่านตีกลับ (BOUNCE / actionResultGate / outguard)
  const gateBounces = fails.filter((r) => /v12:verify|outguard|bounce|actionResult/i.test(String(r.tool ?? ""))).length;
  // 4) ภาษาเล็ด: audit ที่ระบุเรื่องภาษา (outguard v16 บันทึกเมื่อแก้)
  const langFixes = rows.filter((r) => /ภาษา|english|แปลงภาษา/i.test(String(r.result ?? ""))).length;
  // 5) compaction (v17 2C — วัดว่าประหยัดได้เท่าไหร่)
  let compactSaved = 0;
  for (const r of rows) {
    const m = String(r.result ?? "").match(/เดิม ([\d.]+)k → ([\d.]+)k/);
    if (m) compactSaved += (Number(m[1]) - Number(m[2])) * 1000;
  }

  return {
    at: new Date().toISOString(),
    week_total_audits: total,
    model_calls: modelRows.length,
    model_fail: modelFails.length,
    model_fail_429: rate429,
    cached_tokens: cachedTokens,
    top_tool_fails: topToolFails,
    gate_bounces: gateBounces,
    lang_fixes: langFixes,
    compact_saved_chars: Math.round(compactSaved),
  };
}

// สร้าง "รายงานสัปดาห์" ภาษาไทยอ่านง่าย (โค้ดล้วน — ไม่เผาโควตา)
function renderReport(a) {
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
  const lines = [
    `📊 **รายงานสุขภาพระบบประจำสัปดาห์ — ORDIVERITH**`,
    `สร้างโดยระบบเรียนรู้ต่อเนื่อง (v17 3B) เมื่อ ${new Date(a.at).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })}`,
    ``,
    `**โมเดล (ตาข่าย ${a.model_calls} call):**`,
    `· ล้มเหลว ${a.model_fail} ครั้ง (${pct(a.model_fail, a.model_calls)}%) — จากโควตา 429 สูงสุด ${a.model_fail_429} ครั้ง`,
    `· โทเคนที่โดนแคช (ไม่นับโควตา): ${a.cached_tokens.toLocaleString("th-TH")}`,
    ``,
    `**การลงมือ:**`,
    `· เครื่องมือที่พังบ่อยสุด: ${a.top_tool_fails.length ? a.top_tool_fails.map(([t, n]) => `${t} (${n} ครั้ง)`).join(", ") : "ไม่มี"}`,
    `· ด่านคุณภาพตีกลับ: ${a.gate_bounces} ครั้ง (กันงานเสียออกไปจริง)`,
    `· การแก้ภาษาที่เล็ด: ${a.lang_fixes} ครั้ง`,
    `· บริบทที่บีบประหยัดได้ (v17 2C): ${a.compact_saved_chars.toLocaleString("th-TH")} ตัวอักษร`,
    ``,
    `**ข้อเสนอปรับปรุงสัปดาห์นี้ (สร้างเป็นงานอัตโนมัติ):**`,
  ];
  const tasks = [];
  if (a.model_fail_429 / Math.max(a.model_calls, 1) > 0.2) {
    tasks.push({ role: "cto", goal: `รายงานสัปดาห์: 429 โควตาสูงถึง ${a.model_fail_429} จาก ${a.model_calls} call (${pct(a.model_fail_429, a.model_calls)}%) — ตรวจว่าชั้นสำรอง T5/T6 ใส่ key แล้วหรือยัง (ดู /status) และประเมินลำดับชั้นโมเดลใหม่` });
  }
  for (const [tool, n] of a.top_tool_fails.slice(0, 2)) {
    tasks.push({ role: "cto", goal: `รายงานสัปดาห์: เครื่องมือ ${tool} พัง ${n} ครั้งใน 7 วัน — ไล่สาเหตุจาก audit แล้วแก้ (หรือทำข้อความ error ให้ชัดขึ้น)` });
  }
  if (a.lang_fixes > 5) {
    tasks.push({ role: "chro", goal: `รายงานสัปดาห์: มีการแก้ภาษาเล็ด ${a.lang_fixes} ครั้ง — ทบทวนจุดที่ยังส่งอังกฤษถึงผู้ใช้แล้วเสนอวิธีปิดต้นทาง` });
  }
  if (a.cached_tokens === 0 && a.model_calls > 50) {
    tasks.push({ role: "cto", goal: `รายงานสัปดาห์: cached_tokens=0 ทั้งสัปดาห์ (${a.model_calls} call) — รัน /internal/cache-probe พิสูจน์สถานะแคชแล้วสรุปให้เจ้าของ` });
  }
  if (!tasks.length) lines.push("· ไม่มีจุดเสี่ยงเกินเกณฑ์สัปดาห์นี้ — ระบบเรียบร้อยดี");
  for (const t of tasks) lines.push(`· [${String(t.role).toUpperCase()}] ${t.goal}`);
  return { text: lines.join("\n"), tasks };
}

// จุดเข้าหลัก: วิเคราะห์ + บันทึกลง KV + สร้างงานปรับปรุง (ครั้งเดียว/สัปดาห์ กันซ้ำ)
async function weeklyLearning(env) {
  // กันซ้ำ: ถ้ารอบนี้วิเคราะห์ไปแล้วในสัปดาห์ ISO เดียวกัน = ข้าม
  const weekKey = "v17:learning:week:" + new Date().toISOString().slice(0, 10).slice(0, 7) + ":" + getISOWeek();
  const cfg = await getConfig(env, true).catch(() => ({}));
  if (cfg.learning_last_week === weekKey) return { skipped: true, reason: "สัปดาห์นี้ทำแล้ว" };

  const a = await analyzeWeekly(env);
  const { text, tasks } = renderReport(a);

  // เก็บรายงานลง KV (แดชบอร์ดและทีมดูย้อนหลังได้)
  try {
    if (env.KV?.put) {
      const prev = await env.KV.get("v17:learning:reports").catch(() => null);
      const all = [...(prev ? JSON.parse(prev) : []), { week: weekKey, analysis: a }].slice(-12); // เก็บ 12 สัปดาห์
      await env.KV.put("v17:learning:reports", JSON.stringify(all));
    }
  } catch { /* KV พังไม่กระทบงาน */ }

  // สร้างงานปรับปรุงให้ทีม AI (แหล่ง owner เพื่อให้ทำจริงในรอบตรวจ)
  let created = 0;
  for (const t of tasks) {
    const r = await sb(env, "POST", "agent_tasks", {
      role: t.role, goal: t.goal, source: "daily", priority: 30,
    }, "return=minimal").catch(() => null);
    if (r) created++;
  }
  await setConfig(env, "learning_last_week", weekKey).catch(() => {});
  await audit(env, "system", "v17:weekly_learning", { tasks_created: created }, true, `สร้างงานปรับปรุง ${created} งานจากข้อมูล 7 วัน`).catch(() => {});
  return { skipped: false, analysis: a, tasks_created: created, report: text };
}

function getISOWeek() {
  const d = new Date();
  const dayNum = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const fDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - fDayNum + 3);
  return 1 + Math.round((d - firstThursday) / (7 * 24 * 3600e3));
}

export { weeklyLearning, analyzeWeekly, renderReport };
