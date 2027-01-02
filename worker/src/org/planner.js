// worker/src/org/planner.js — v18 Self-Planning Core: Planner + Work Session
// ═══════════════════════════════════════════════════════════════════════════
// แบบแผน v18 (รายงานข้อ 7.3): เปลี่ยนจาก "ตื่นตามตารางตายตัว 9-12 รอบ/วัน" เป็น
//   "AI วางแผนเองวันละครั้ง → ระบบปลุกเฉพาะช่วงที่วางไว้" โดยแต่ละช่วงมีเงื่อนไขความสำเร็จ
// โหมด (agent_config.autonomy_mode):
//   legacy = ระบบเดิมทั้งหมด (ค่าเริ่มต้น — ไม่เปลี่ยนพฤติกรรมจนกว่าเจ้าของจะสั่ง)
//   shadow = สร้างแผนทุกวันแต่ยังไม่สั่งทำงาน (ใช้ตรวจคุณภาพแผนก่อนเปิดจริง)
//   plan    = สร้างแผน + ปลุกทำงานตามแผน (งานอัตโนมัติเดิมถูกลดเหลือรายสัปดาห์)
// ที่เก็บ: ตาราง agent_plans (migration 0010) — ถ้ายังไม่ได้ติดตั้ง จะเก็บใน
//   agent_config คีย์ plan_<วันที่> (JSON array) เพื่อให้ทำงานได้ทันที
// ═══════════════════════════════════════════════════════════════════════════
import { sb, getConfig, setConfig, audit } from "../data/store.ts";
import { processTask } from "../conversation/loop.js";
import { autoBudgetLeft } from "../ops/quota.ts";

const ROLES = new Set(["ceo", "coo", "cto", "cmo", "chro"]);
const MAX_SESSIONS = 4;

// เวลาไทย (ICT = UTC+7) → เวลา UTC สำหรับเก็บใน slot_time
function ictToUtc(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? ""));
  if (!m) return null;
  const h = (Number(m[1]) - 7 + 24) % 24;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

// ── กล่องด่านคุณภาพแผน: รับ JSON/ข้อความจากโมเดล → เฉพาะ session ที่ผ่านเกณฑ์ ──
function normalizePlan(input) {
  let raw = input;
  if (typeof raw === "string") {
    const i = raw.indexOf("{");
    const j = raw.lastIndexOf("}");
    if (i >= 0 && j > i) {
      try { raw = JSON.parse(raw.slice(i, j + 1)); } catch { raw = null; }
    } else raw = null;
  }
  const arr = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : null;
  if (!arr) return [];
  const out = [];
  for (const s of arr.slice(0, MAX_SESSIONS)) {
    const role = String(s?.role ?? "").toLowerCase();
    const goal = String(s?.goal ?? "").trim();
    const done = String(s?.done_condition ?? s?.doneCondition ?? "").trim();
    const slot = ictToUtc(s?.slot);
    const maxCalls = Math.max(2, Math.min(12, Number(s?.max_calls) || 8));
    if (!ROLES.has(role) || goal.length < 10 || done.length < 5 || !slot) continue;
    out.push({ role, goal: goal.slice(0, 600), done_condition: done.slice(0, 400), slot_time: slot, max_calls: maxCalls });
  }
  out.sort((a, b) => a.slot_time.localeCompare(b.slot_time));
  const spaced = [];
  for (const s of out) {
    if (spaced.length) {
      const [h1, m1] = spaced[spaced.length - 1].slot_time.split(":").map(Number);
      const [h2, m2] = s.slot_time.split(":").map(Number);
      if ((h2 * 60 + m2) - (h1 * 60 + m1) < 60) continue; // แต่ละช่วงห่างกัน ≥ 60 นาที
    }
    spaced.push(s);
  }
  return spaced;
}

// แผนสำรอง (ใช้เมื่อโมเดลสร้างแผนไม่ได้) — งานประจำวันที่ระบบเดิมทำอยู่แล้ว 3 ช่วง
function defaultPlan() {
  return [
    { role: "cto", goal: "ตรวจสุขภาพระบบจาก audit 7 วัน: หา error ซ้ำ งานค้าง และชั้นโมเดลที่ล้มเหลวบ่อย แล้วสรุปปัญหาที่ควรแก้ก่อน", done_condition: "มีรายงานสุขภาพ 1 ฉบับ และงานแก้ไขถูกสร้างในคิวหรือระบุเหตุผลว่าไม่จำเป็น", slot_time: "03:00", max_calls: 8 },
    { role: "coo", goal: "ตรวจความคืบหน้าโครงการทั้งหมด ไล่งานที่หยุดนิ่ง และเสนอก้าวต่อไปของแต่ละโครงการ", done_condition: "ทุกโครงการมีสถานะที่ตรงความจริง และมีงานเดินหน้าหรือเหตุผลชัดเจนว่าทำไม่ได้", slot_time: "07:00", max_calls: 8 },
    { role: "ceo", goal: "สรุปประจำวัน: ทีมทำอะไร โครงการไหนเดินหน้าหรือติดขัด และแผนที่เหลือของวัน", done_condition: "มีสรุปวันนี้ 1 ฉบับ พร้อมแผนวันถัดไปที่เขียนไว้ในความจำกลาง", slot_time: "12:00", max_calls: 8 },
  ];
}

// สรุปสถานะโครงการ (ไม่เรียกโมเดล — อ่านจาก DB ตรง ๆ)
async function initiativesSnapshot(env) {
  const rows = (await sb(env, "GET", "agent_initiatives?order=updated_at.desc&limit=12&select=id,title,status,owner_role,tasks").catch(() => [])) ?? [];
  if (!rows.length) return "ยังไม่มีโครงการในระบบ";
  const st = { proposed: "รอพิจารณา", active: "เดินหน้า", paused: "พัก", done: "เสร็จ", dropped: "ยกเลิก" };
  return rows.map((r) => {
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    const doneN = tasks.filter((t) => t?.status === "done").length;
    return `#${r.id} [${st[r.status] ?? r.status}][เจ้าของ ${String(r.owner_role).toUpperCase()}] ${r.title}${tasks.length ? ` — งาน ${doneN}/${tasks.length} เสร็จ` : ""}`;
  }).join("\n");
}

// ── ที่เก็บแผน: ตารางก่อน ถ้าไม่มีใช้ config ──
// v20.1f (เคสจริง 2 ม.ค.): ตรวจแค่ SELECT ได้ไม่พอ — migration 0011 ให้ SELECT แต่ลืม
//   grant sequence ทำให้ INSERT พังเงียบ ๆ → ensureDailyPlan สร้างแผนใหม่ทุก tick
//   (เผาโมเดล ~1200 token ทุก 30-60 วิ ต่อกันหลายชั่วโมง) — ตอนนี้ INSERT ล้มแล้ว
//   จะ "จำ" ว่าตารางเขียนไม่ได้ (ต่อ isolate) แล้วถอยไปเขียน config แทน
let TABLE_OK = null;
async function plansTable(env) {
  if (TABLE_OK !== null) return TABLE_OK;
  try {
    await sb(env, "GET", "agent_plans?select=id&limit=1");
    TABLE_OK = true;
  } catch { TABLE_OK = false; }
  return TABLE_OK;
}
async function readPlans(env, date) {
  let rows = [];
  if (await plansTable(env)) {
    rows = (await sb(env, "GET", `agent_plans?plan_date=eq.${date}&select=*&order=slot_time.asc`).catch(() => [])) ?? [];
  }
  if (rows.length) return rows;
  // ตารางว่าง → ตรวจ config ด้วยเสมอ (แผนอาจถูกเขียนลง config ตอน INSERT ตารางพัง)
  const cfg = await getConfig(env).catch(() => ({}));
  try { return JSON.parse(cfg?.[`plan_${date}`] || "[]"); } catch { return []; }
}
async function writePlans(env, date, plans) {
  const cfg = await getConfig(env).catch(() => ({}));
  const next = { ...cfg, [`plan_${date}`]: JSON.stringify(plans) };
  await setConfig(env, `plan_${date}`, JSON.stringify(plans));
  return next;
}

// ── v19.1: ด่าน "grounding" ของแผน — ห้าม AI สร้างโครงการ/KPI ที่ไม่มีอยู่จริง ──
//   เหตุผล: แผน shadow วันแรกมีงานตั้ง KPI/โมเดลภาพ/แคมเปญที่ไม่เกี่ยวกับระบบเลย (hallucination)
//   กติกา: เป้าหมายต้องอ้างถึง (1) ชื่อ/หัวข้อโครงการที่มีในสถานะจริง หรือ (2) หัวข้อระบบที่อนุญาต
const SYSTEM_TOPICS = ["สุขภาพ", "ระบบ", "โครงการ", "งานค้าง", "ความจำ", "บทเรียน", "สรุป", "audit", "error", "โควตา", "สมาชิก", "ช่อง", "เซิร์ฟเวอร์", "ดูแล", "ตรวจ"];
function isGrounded(session, snapshotText) {
  const g = String(session?.goal ?? "").toLowerCase();
  const snap = String(snapshotText ?? "").toLowerCase();
  // (1) ชื่อโครงการจาก snapshot ปรากฏใน goal
  const titles = String(snapshotText ?? "").split("\n").map((l) => l.replace(/^#\d+\s*\[[^\]]*\]\[[^\]]*\]\s*/, "").trim()).filter((t) => t.length >= 4);
  if (titles.some((t) => t && g.includes(t.toLowerCase()))) return true;
  // (2) หัวข้อระบบที่อนุญาต
  return SYSTEM_TOPICS.some((k) => g.includes(k.toLowerCase()));
}

// ── สร้างแผนวันนี้ (1 ครั้ง/วัน) ──
async function ensureDailyPlan(env, now = new Date()) {
  const cfg = await getConfig(env).catch(() => ({}));
  const mode = cfg.autonomy_mode || "legacy";
  if (mode === "legacy") return { mode, created: 0 };
  const date = now.toISOString().slice(0, 10);
  const existing = await readPlans(env, date);
  if (existing.length) return { mode, created: 0 };

  let sessions = [];
  let source = "ai";
  try {
    const { chatModel } = await import("../mesh/mesh.js");
    const snapshot = await initiativesSnapshot(env);
    const prompt = [
      "สร้างแผนงานวันนี้ให้ทีม AI ของบริษัท (2-4 ช่วง ห่างกันอย่างน้อย 60 นาที ไม่รวมช่วง 23:00-08:00 น.)",
      "แต่ละช่วงต้องมี: role (ceo/coo/cto/cmo/chro), goal (เป้าหมายที่ทำได้จริง), done_condition (เงื่อนไขความสำเร็จที่ตรวจสอบได้), slot (เวลาไทย HH:MM), max_calls (จำนวนครั้งเรียกโมเดลสูงสุด 2-12)",
      "ข้อห้าม: ห้ามสร้างโครงการใหม่ ห้ามตั้ง KPI/ตัวเลข/งบประมาณที่ไม่มีในข้อมูล และห้ามพูดถึงผลิตภัณฑ์ที่ไม่มีในระบบ — ทุกเป้าหมายต้องอ้างถึงโครงการที่มีอยู่จริงหรืองานดูแลระบบเท่านั้น",
      'ตอบเฉพาะ JSON รูป {"sessions":[...]} ห้ามมีข้อความอื่น',
      `สถานะโครงการล่าสุด:\n${snapshot}`,
    ].join("\n");
    const r = await chatModel(env, {
      system: "คุณคือ Planner ของทีม AI บริษัท สร้างแผนงานที่ทำได้จริงและตรวจสอบได้ ตอบเป็น JSON เท่านั้น",
      messages: [{ role: "user", content: prompt }],
      maxTokens: 1200,
      kind: "auto", // v19: งานวางแผนเป็นงานอัตโนมัติ — ใช้ชั้นฟรีที่มีความจุมากก่อน Groq
    });
    sessions = normalizePlan(r?.text ?? r);
    // v19.1: กรองงานที่ไม่ตรงกับความจริงของระบบ (กัน hallucination) — ถ้าเหลือ < 2 งาน ใช้แผนสำรอง
    const before = sessions.length;
    sessions = sessions.filter((s) => isGrounded(s, snapshot));
    if (sessions.length < 2) {
      await audit(env, "system", "v19:plan_ungrounded", { before, after: sessions.length }, true,
        "แผนจาก AI ไม่ผูกกับโครงการจริง — ใช้แผนสำรอง").catch(() => {});
      sessions = [];
    }
  } catch (e) {
    source = "fallback";
  }
  if (!sessions.length) {
    sessions = defaultPlan();
    source = "fallback";
  }

  // v20.1f: เขียนแผนลงตาราง ถ้า INSERT ล้ม (เช่น sequence 403 — เคสจริง) ให้ถอยไป
  //   เขียน config + จำว่าตารางเขียนไม่ได้ใน isolate นี้ — กันวงจรสร้างแผนใหม่ทุก tick
  let wrote = false;
  if (await plansTable(env)) {
    wrote = true;
    for (const s of sessions) {
      await sb(env, "POST", "agent_plans", { plan_date: date, ...s }, "return=minimal")
        .catch(() => { wrote = false; });
    }
    if (!wrote) TABLE_OK = false; // isolate นี้ใช้ config ต่อไป (isolate ใหม่จะลองตารางอีกครั้ง)
  }
  if (!wrote) {
    await writePlans(env, date, sessions.map((s) => ({ ...s, id: `${date}-${s.slot_time}`, status: "planned", result: null })));
  }
  await audit(env, "system", "v18:plan_created", { date, sessions: sessions.length, source, store: wrote ? "table" : "config" }, true,
    `สร้างแผน ${sessions.length} ช่วง (${source}${wrote ? "" : " · เก็บใน config เพราะตารางเขียนไม่ได้"})`).catch(() => {});
  return { mode, created: sessions.length, source, store: wrote ? "table" : "config" };
}

// ── ทำงานตามแผน: 1 session ต่อรอบ (WIP=1) ──
async function runDuePlanSessions(env, now = new Date()) {
  const cfg = await getConfig(env).catch(() => ({}));
  const mode = cfg.autonomy_mode || "legacy";
  if (mode !== "plan") return { mode, ran: 0 };
  const date = now.toISOString().slice(0, 10);
  const hhmm = now.toISOString().slice(11, 16);
  const plans = await readPlans(env, date);
  // v19.2: เก็บกวาด session ที่ติด "running" นานเกิน 30 นาที (processTask ตายกลางทาง) → ปิดเป็น failed
  //   ไม่งั้น session นั้นค้างตลอดวันและ runDuePlanSessions รอแต่ session ถัดไป
  const staleCutoff = Date.now() - 30 * 60e3;
  for (const p of plans) {
    if (p.status === "running" && (p.claimedAt ?? p.claimed_at ? Date.parse(String(p.claimedAt ?? p.claimed_at)) < staleCutoff : true)) { // ไม่มี claimed = มาจากก่อน v19.2 — ถือว้า stale
      await setPlanStatus(env, date, p, "failed", "session ค้าง running เกิน 30 นาที — ปิดอัตโนมัติให้ session ถัดไปเดินต่อ");
      p.status = "failed";
      await audit(env, String(p.role ?? "system"), "v19:plan_stale_closed", { slot: p.slot_time }, true,
        `ปิด session ${p.slot_time} ที่ค้าง running`).catch(() => {});
    }
  }
  const due = plans.filter((p) => p.status === "planned" && p.slot_time && p.slot_time <= hhmm)
    .sort((a, b) => String(a.slot_time).localeCompare(String(b.slot_time)))[0];
  if (!due) return { mode, ran: 0 };

  // claim (กันทำซ้ำระหว่าง isolate)
  // v20.2 fix (เคสจริง 2 ม.ค.): แผนที่เก็บใน config (มาจาก fallback ตอน INSERT ตารางพัง) มี id
  //   เป็น string รูป "วันที่-เวลา" — เดิม claim ด้วย PATCH ตารางเสมอเมื่อ SELECT ได้ = พังเงียบ ๆ
  //   ทุกครั้ง (PostgREST หา id ตัวเลขไม่เจอ) ทำให้ session วิ่งไม่ได้เลยทั้งวัน
  if (await plansTable(env) && Number.isFinite(Number(due.id))) {
    const claimed = (await sb(env, "PATCH", `agent_plans?id=eq.${due.id}&status=eq.planned`, { status: "running", claimed_at: new Date().toISOString() }, "return=representation").catch(() => null))?.[0];
    if (!claimed) return { mode, ran: 0 };
  } else {
    const all = await readPlans(env, date);
    const target = all.find((p) => p.id === due.id);
    if (!target || target.status !== "planned") return { mode, ran: 0 };
    target.status = "running";
    target.claimedAt = new Date().toISOString();
    await writePlans(env, date, all);
  }

  // ด่านงบ: งานอัตโนมัติห้ามใช้โควตาเกินส่วนของตัวเอง (เก็บไว้ให้ผู้ใช้)
  const budget = await autoBudgetLeft(env);
  if (!budget.ok) {
    await setPlanStatus(env, date, due, "planned", `พักไว้: งบงานอัตโนมัติวันนี้หมด (${budget.used}/${budget.cap})`);
    return { mode, ran: 0, deferred: true };
  }

  // v19 progress note: session ถัดไปอ่านความคืบหน้าของ session ก่อนหน้า (แบบ initializer/progress file)
  let progressNote = "";
  try {
    const cfgNow = await getConfig(env).catch(() => ({}));
    const raw = cfgNow[`plan_progress_${date}`];
    if (raw) {
      const j = JSON.parse(raw);
      if (j?.summary) progressNote = `\n\nความคืบหน้าล่าสุดจาก session ก่อน: ${String(j.summary).slice(0, 400)}`;
    }
  } catch { /* ไม่มี progress = เริ่มใหม่ */ }

  const created = (await sb(env, "POST", "agent_tasks", {
    role: due.role,
    goal: `${due.goal}\n\nเงื่อนไขความสำเร็จ (ต้องทำให้ได้): ${due.done_condition}${progressNote}`,
    source: "plan",
  }, "return=representation").catch(() => null))?.[0];
  if (!created) {
    await setPlanStatus(env, date, due, "planned");
    return { mode, ran: 0 };
  }
  // v20.2 Phase 2: workflow-first — งานแผนวิ่งบน Cloudflare Workflows (durable slice
  //   ต่อรอบ + checkpoint ที่ history) เมื่อเปิด flag workflow_mode; ปิด/ไม่มี binding →
  //   คิวเดิม (พฤติกรรมเดิมทุกอย่าง — กติกา rollback ของแผนเฟส 2)
  try {
    const { dispatchAgentTask } = await import("../ops/workflow-registry.ts");
    const wf = await dispatchAgentTask(env, { taskId: created.id, plan: { date, slotTime: due.slot_time } });
    if (wf.dispatched) {
      return { mode, ran: 1, queued: true, via: "workflow", instance: wf.id };
    }
  } catch { /* dispatch พัง = ไปทางคิวเดิม */ }
  // v19.2: ส่งงานเข้า queue (consumer มีเวลา 15 นาที) แทนการรันใน tick ที่ถูกฆ่าที่ ~30 วิ
  //   fallback: ไม่มี queue = รัน inline แบบเดิม
  if (env.TASK_EVENTS?.send) {
    await env.TASK_EVENTS.send({ type: "task.run", id: created.id, plan: { date, slotTime: due.slot_time } }).catch(() => {});
    return { mode, ran: 1, queued: true };
  }
  const r = await processTask(env, created.id, { budgetMs: 45e3 }).catch((e) => ({ done: false, error: String(e.message ?? e) }));
  // v20.2: ปิด session + acceptance ผ่านจุดเดียว (เดิมกระจายโลจิกอยู่ที่นี่)
  try {
    const { finalizePlanTask } = await import("../ops/acceptance.ts");
    await finalizePlanTask(env, { taskId: created.id, plan: { date, slotTime: due.slot_time } });
  } catch { /* ไม่กระทบงานหลัก */ }
  return { mode, ran: 1, status: r?.done ? "done" : "failed" };
}

async function setPlanStatus(env, date, row, status, result) {
  // v20.2 fix (เคสจริง: plan_stale_closed ยิงซ้ำ 3 ครั้งเพราะอัปเดตไม่เคยลง config):
  //   เดิมเขียนตารางเสมอเมื่อ SELECT ได้ แม้แผนจะอยู่ใน config (id string) — PATCH พังเงียบ
  //   แล้ว return = สถานะแผน config ไม่เคยเปลี่ยน ระบบปิด session เดิมซ้ำทุก tick
  if (Number.isFinite(Number(row.id))) {
    await sb(env, "PATCH", `agent_plans?id=eq.${row.id}`, { status, ...(result ? { result } : {}) }, "return=minimal").catch(() => {});
    return;
  }
  const all = await readPlans(env, date);
  const target = all.find((p) => p.id === row.id);
  if (target) {
    target.status = status;
    if (result) target.result = result;
    await writePlans(env, date, all);
  }
}

// แผนวันนี้ที่ยังไม่ทำ — สำหรับ scheduler-peek
async function pendingPlans(env, now = new Date()) {
  const cfg = await getConfig(env).catch(() => ({}));
  if ((cfg.autonomy_mode || "legacy") === "legacy") return [];
  const date = now.toISOString().slice(0, 10);
  const plans = await readPlans(env, date);
  return plans.filter((p) => p.status === "planned" && p.slot_time).slice(0, 5);
}

async function setPlanStatusBySlot(env, date, slotTime, status, result) {
  const all = await readPlans(env, date);
  const target = all.find((p) => String(p.slot_time) === String(slotTime));
  if (!target) return;
  await setPlanStatus(env, date, target, status, result);
}

export { normalizePlan, defaultPlan, ensureDailyPlan, runDuePlanSessions, pendingPlans, ictToUtc, setPlanStatusBySlot };
