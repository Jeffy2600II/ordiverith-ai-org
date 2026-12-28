// worker/src/initiatives.js — ระบบโครงการ "บริษัทขับเคลื่อนตัวเอง" (v7, 21 ธ.ค. 2026)
//
// ปรัชญา (owner กำหนด): "บริษัทไม่ควรรอให้มีงานถึงทำงาน — ระบบต้องขับเคลื่อนตัวเองจริง"
//   ทีม AI ต้องสร้างงานของตัวเองผ่านกระบวนการองค์กร ไม่ใช่นั่งรอคำถามจากผู้ใช้
//
// Pipeline: propose (proposed) → อนุมัติ (active) → kick-off งานย่อยสู่ agent_tasks
//   อัตโนมัติ (แบบ deterministic ไม่ต้องรอโมเดล) → รายงานความคืบหน้า → done/dropped พร้อมผล
//
// ตาราง: agent_initiatives (migration 0008) — tasks = [{role,goal,status}] เป็นแหล่งความจริงเดียว
import { sb, getConfig, setConfig, audit } from "../data/store.js";
import { sendMessage } from "../platform/dc.js";
import { safeText } from "../safety/gate-output.js";

const ROLES = ["ceo", "coo", "cto", "cmo", "chro"];
const STATUSES = ["proposed", "active", "paused", "done", "dropped"];
const MAX_PROPOSE_PER_DAY = 3;   // กันสแปมโครงการ: เสนอได้สูงสุด 3/วัน/ตำแหน่ง
const STALE_AFTER_HOURS = 72;    // active ไม่มีความคืบหน้าเกิน 3 วัน = ค้าง → เตือนเจ้าของโครงการ
const NUDGE_EVERY_HOURS = 24;    // เตือนซ้ำทุก 24 ชม. จนกว่าจะขยับ

// ───────── โพสต์ข้อความลงช่อง staff (ผ่านด่านตรวจขาออกเสมอ) ─────────
async function postStaff(env, message) {
  const cfg = await getConfig(env).catch(() => ({}));
  const safe = await safeText(env, message, { where: "staff" });
  if (cfg.staff_channel_id && env.DISCORD_BOT_TOKEN) {
    try {
      await sendMessage(env, cfg.staff_channel_id, safe, "initiatives report");
    } catch (e) {
      console.error("postStaff (initiatives) failed:", e.message);
    }
  }
}

// ───────── แปลง "ข้อความแผน" → รายการงานย่อย ─────────
// รองรับหลายรูปแบบต่อบรรทัด: "cmo: ออกแบบโปสเตอร์" / "cto - ตรวจระบบ" / "งานธรรมดา" (ไม่ระบุ = ตำแหน่งเจ้าของโครงการ)
export function parsePlanTasks(raw, ownerRole) {
  const lines = String(raw ?? "")
    .split(/\r?\n|;\s*/)
    .map((l) => l.replace(/^[-•*\d.\s]+/, "").trim())
    .filter((l) => l.length >= 4 && l.length <= 400);
  const tasks = [];
  for (const line of lines.slice(0, 8)) { // โครงการหนึ่งมีงานย่อยได้สูงสุด 8 ชิ้น (กันจุก)
    const m = line.match(/^(ceo|coo|cto|cmo|chro)\s*[:\-–]\s*(.+)$/i);
    tasks.push(m ? { role: m[1].toLowerCase(), goal: m[2].trim() } : { role: ownerRole, goal: line });
  }
  return tasks;
}

// ───────── เสนอโครงการใหม่ ─────────
async function proposeInitiative(env, { title, objective, plan = "", role = "ceo" }) {
  title = String(title).trim().slice(0, 150);
  objective = String(objective).trim().slice(0, 1000);
  if (title.length < 4) throw new Error("ชื่อโครงการสั้นเกินไป (อย่างน้อย 4 ตัวอักษร)");
  if (objective.length < 10) throw new Error("ต้องระบุเป้าหมายของโครงการให้ชัดเจน (อย่างน้อย 10 ตัวอักษร): ทำไมต้องทำ คาดผลอะไร");

  // ห้ามชื่อซ้ำกับโครงการที่ยังไม่จบ + กันสแปม (เสนอได้สูงสุด 3 โครงการ/วัน/ตำแหน่ง)
  const open = (await sb(env, "GET", "agent_initiatives?status=in.(proposed,active,paused)&select=title&limit=50").catch(() => [])) ?? [];
  if (open.some((r) => String(r.title).toLowerCase() === title.toLowerCase())) {
    throw new Error(`มีโครงการชื่อนี้อยู่แล้วและยังไม่จบ — ให้ต่อยอดโครงการเดิม (initiative_update) แทนการเสนอใหม่`);
  }
  const dayKey = `ini_prop_${role}_${new Date().toISOString().slice(0, 10)}`;
  const cfg = await getConfig(env, true).catch(() => ({}));
  if (Number(cfg[dayKey] ?? 0) >= MAX_PROPOSE_PER_DAY) {
    throw new Error(`คุณเสนอโครงการไปแล้ว ${cfg[dayKey]} ชิ้นวันนี้ (เพดาน ${MAX_PROPOSE_PER_DAY}) — ไปขับเคลื่อนโครงการที่มีอยู่ก่อน หรือรอพรุ่งนี้`);
  }

  const tasks = parsePlanTasks(plan, role);
  const row = (await sb(env, "POST", "agent_initiatives", {
    title, objective,
    status: "proposed", owner_role: role,
    tasks: tasks.map((t) => ({ ...t, status: "todo" })),
  }))?.[0];
  if (!row?.id) throw new Error("บันทึกโครงการไม่สำเร็จ (Supabase)");
  await setConfig(env, dayKey, Number(cfg[dayKey] ?? 0) + 1);

  await postStaff(env, `🗂️ **โครงการใหม่ #${row.id} — ${title}** (เสนอโดย ${role.toUpperCase()})
เป้าหมาย: ${objective}
${tasks.length ? `งานย่อย ${tasks.length} ชิ้น:\n${tasks.map((t, i) => `${i + 1}. [${t.role.toUpperCase()}] ${t.goal}`).join("\n")}` : "ยังไม่มีงานย่อย — จะกำหนดตอนวางแผน"}
สถานะ: รอพิจารณา (proposed) — CEO จะทบทวนในรอบวางแผนรายสัปดาห์ หรือเสนอเข้าที่ประชุมด้วย call_meeting เมื่อเป็นเรื่องใหญ่`);
  return { id: row.id, tasks: tasks.length };
}

// ───────── kick-off: สร้างงานจริงในคิว agent_tasks จากงานย่อยที่ยัง 'todo' (deterministic) ─────────
async function kickOffInitiative(env, row) {
  const tasks = Array.isArray(row.tasks) ? row.tasks : [];
  let sent = 0;
  for (const t of tasks) {
    if (t?.status !== "todo" || !ROLES.includes(t.role) || !t.goal) continue;
    const created = await sb(env, "POST", "agent_tasks", {
      role: t.role,
      goal: `[โครงการ #${row.id}: ${row.title}] ${String(t.goal).slice(0, 1200)}\n(เมื่อทำเสร็จให้รายงานผลด้วย initiative_update: id=${row.id}, task_index=${tasks.indexOf(t) + 1}, task_status=done พร้อม progress สั้นๆ)`,
      source: "initiative",
      requester_role: row.owner_role,
      depth: 1,
    }, "return=minimal").catch(() => null);
    if (created !== null) {
      t.status = "sent";
      sent++;
    }
  }
  if (sent > 0) {
    await sb(env, "PATCH", `agent_initiatives?id=eq.${row.id}`, { tasks, updated_at: new Date().toISOString() }, "return=minimal").catch(() => {});
    await postStaff(env, `🚀 **Kick-off โครงการ #${row.id} — ${row.title}**: ส่งงาน ${sent} ชิ้นเข้าคิวของแต่ละตำแหน่งแล้ว — ทีมจะลงมือในรอบถัดไปโดยอัตโนมัติ`);
  }
  return sent;
}

// ───────── อัปเดตโครงการ: สถานะ / ความคืบหน้า / งานย่อย / ผลลัพธ์ ─────────
async function updateInitiative(env, { id, status, progress, task_index, task_status, result, role = "ceo" }) {
  const nid = Number(id);
  if (!Number.isFinite(nid)) throw new Error("ต้องระบุ id ของโครงการ");
  const row = (await sb(env, "GET", `agent_initiatives?id=eq.${nid}&select=*&limit=1`))?.[0];
  if (!row) throw new Error(`ไม่พบโครงการ #${nid} — ดูรายการด้วย initiative_list`);
  const patch = { updated_at: new Date().toISOString() };
  const log = Array.isArray(row.progress_log) ? [...row.progress_log] : [];

  // ความคืบหน้า (ทุกตำแหน่งที่เกี่ยวข้องรายงานได้)
  if (progress) {
    log.unshift({ at: new Date().toISOString(), role, text: String(progress).slice(0, 400) });
    patch.progress_log = log.slice(0, 20);
  }

  // ทำเครื่องหมายงานย่อยว่าเสร็จ/ติดขัด
  // v8.4b (จากโครงการนำร่อง #2 จริง, 25 ธ.ค. 02:05): COO ส่ง task_status=done โดยไม่มี task_index
  //   → งานย่อยไม่ถูก mark เงียบๆ โครงการค้าง 1/2 ตลอด — แก้: ไม่มี task_index แต่มี task_status
  //   = smart-match งานย่อย "ชิ้นแรกที่ยัง todo และเป็นของ role ผู้รายงาน" ให้เอง (เจาะจงกว่าทางเลือกอื่น
  //   และไม่เผลอไป mark งานของคนอื่น — ถ้าไม่เจอจึง fallback ไปทุก role ที่ยัง todo)
  if ((task_index === undefined || task_index === null || task_index === "") && String(task_status ?? "").trim()) {
    const tasksNow = Array.isArray(row.tasks) ? row.tasks : [];
    let mi = tasksNow.findIndex((t) => t?.status === "todo" && t?.role === role);
    if (mi < 0) mi = tasksNow.findIndex((t) => t?.status === "todo");
    if (mi >= 0) task_index = mi + 1;
  }
  if (task_index !== undefined && task_index !== null && task_index !== "") {
    const tasks = Array.isArray(row.tasks) ? [...row.tasks] : [];
    const i = Number(task_index) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= tasks.length) {
      throw new Error(`task_index ไม่ถูกต้อง — โครงการ #${nid} มีงานย่อย ${tasks.length} ชิ้น (ระบุ 1-${tasks.length})`);
    }
    if (!["done", "stuck", "todo"].includes(String(task_status ?? "done"))) throw new Error("task_status ต้องเป็น done | stuck | todo");
    tasks[i] = { ...tasks[i], status: String(task_status ?? "done") };
    patch.tasks = tasks;
    if (String(task_status ?? "done") === "done" && !progress) {
      log.unshift({ at: new Date().toISOString(), role, text: `งานที่ ${Number(task_index)} เสร็จแล้ว: ${String(tasks[i].goal ?? "").slice(0, 200)}` });
      patch.progress_log = log.slice(0, 20);
    }
  }

  // เปลี่ยนสถานะโครงการ
  let kicked = 0;
  if (status) {
    const s = String(status).toLowerCase();
    if (!STATUSES.includes(s)) throw new Error(`สถานะไม่ถูกต้อง — ใช้ได้: ${STATUSES.join(" | ")}`);
    if (s === "done" || s === "dropped") {
      if (!result && !String(progress ?? "").trim()) {
        throw new Error(`ปิดโครงการ (${s}) ต้องมีสรุปผลเสมอ — ระบุ result: ได้อะไร เรียนรู้อะไร ควรทำต่อไหม`);
      }
      patch.result = String(result ?? progress).slice(0, 1000);
    }
    if (s === "active" && row.status !== "active") {
      patch.status = "active";
    } else {
      patch.status = s;
    }
  }

  await sb(env, "PATCH", `agent_initiatives?id=eq.${nid}`, patch, "return=minimal");
  if (patch.status === "active" && row.status !== "active") {
    kicked = await kickOffInitiative(env, { ...row, ...patch });
  }
  if (status) {
    const label = { proposed: "รอพิจารณา", active: "เดินหน้า", paused: "พักไว้", done: "เสร็จสมบูรณ์", dropped: "ยกเลิก" }[patch.status];
    await postStaff(env, `🗂️ **โครงการ #${nid} — ${row.title}** → ${label}${kicked ? ` (ส่งงาน ${kicked} ชิ้นเข้าคิว)` : ""}${result ? `\nสรุปผล: ${String(result).slice(0, 400)}` : ""}`);
  }
  await audit(env, role, "initiative_update", { id: nid, status: status ?? null }, true, `ok`).catch(() => {});
  return `อัปเดตโครงการ #${nid} แล้ว${kicked ? ` — kick-off ส่งงาน ${kicked} ชิ้นเข้าคิว` : ""}`;
}

// ───────── รายการโครงการ ─────────
async function listInitiatives(env, status = "") {
  const q = String(status).trim().toLowerCase();
  const filter = STATUSES.includes(q) ? `?status=eq.${q}&` : "?";
  const rows = (await sb(env, "GET", `agent_initiatives${filter}order=updated_at.desc&limit=15&select=id,title,status,owner_role,tasks,updated_at`).catch(() => [])) ?? [];
  if (!rows.length) return "ยังไม่มีโครงการในสถานะนี้ — เสนอโครงการใหม่ได้ด้วย propose_initiative (ระบุเป้าหมายชัด + งานย่อย)";
  const st = { proposed: "🟡 รอพิจารณา", active: "🟢 เดินหน้า", paused: "⏸️ พัก", done: "✅ เสร็จ", dropped: "⚫ ยกเลิก" };
  return rows.map((r) => {
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    const doneN = tasks.filter((t) => t?.status === "done").length;
    const sentN = tasks.filter((t) => t?.status === "sent").length;
    return `#${r.id} ${st[r.status] ?? r.status} [เจ้าของ: ${String(r.owner_role).toUpperCase()}] ${r.title}` +
      (tasks.length ? ` — งาน ${doneN}/${tasks.length} เสร็จ${sentN && doneN < tasks.length ? ` · ส่งแล้ว ${sentN}` : ""}` : "");
  }).join("\n");
}

// ───────── เตือนโครงการค้าง (เรียกจาก cron — deterministic ไม่ผ่านโมเดล) ─────────
// active ที่ไม่ขยับเกิน STALE_AFTER_HOURS → สร้างงานเตือนเจ้าของโครงการ (เตือนซ้ำทุก NUDGE_EVERY_HOURS)
async function pushStaleInitiatives(env) {
  const cutoff = new Date(Date.now() - STALE_AFTER_HOURS * 36e5).toISOString();
  const rows = (await sb(env, "GET", `agent_initiatives?status=eq.active&updated_at=lt.${encodeURIComponent(cutoff)}&order=updated_at.asc&limit=5&select=id,title,owner_role,updated_at,tasks`).catch(() => [])) ?? [];
  const cfg = await getConfig(env, true).catch(() => ({}));
  for (const r of rows) {
    const key = `ini_nudge_${r.id}`;
    const last = cfg[key] ? Date.parse(cfg[key]) : 0;
    if (last && Date.now() - last < NUDGE_EVERY_HOURS * 36e5) continue;
    await setConfig(env, key, new Date().toISOString());
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    const pendingN = tasks.filter((t) => t?.status !== "done").length;
    await sb(env, "POST", "agent_tasks", {
      role: r.owner_role,
      goal: `[เตือนโครงการค้าง #${r.id}: ${r.title}] โครงการนี้ไม่มีความคืบหน้ามา ${STALE_AFTER_HOURS / 24} วัน (ยังมีงานไม่เสร็จ ${pendingN} ชิ้น) — ตรวจสอบด้วย initiative_list แล้วเลือก: ขับเคลื่อนต่อ (initiative_update พร้อม progress) / ปรับแผน / ปิดด้วยเหตุผล (status=done หรือ dropped พร้อม result) — ห้ามปล่อยค้างเงียบๆ`,
      source: "initiative",
      depth: 1,
    }, "return=minimal").catch(() => {});
  }
}

// ───────── แถวสำหรับ /initiatives ─────────
function describeInitiativeRow(r) {
  const st = { proposed: "🟡 รอพิจารณา", active: "🟢 เดินหน้า", paused: "⏸️ พัก", done: "✅ เสร็จ", dropped: "⚫ ยกเลิก" };
  const tasks = Array.isArray(r.tasks) ? r.tasks : [];
  const doneN = tasks.filter((t) => t?.status === "done").length;
  return `#${r.id} ${st[r.status] ?? r.status} — **${String(r.title).slice(0, 80)}**` +
    (tasks.length ? ` (งาน ${doneN}/${tasks.length})` : "") +
    ` [${String(r.owner_role ?? "?").toUpperCase()}]`;
}

async function recentInitiatives(env, limit = 10) {
  return (await sb(env, "GET", `agent_initiatives?order=updated_at.desc&limit=${Number(limit) || 10}&select=id,title,status,owner_role,tasks,updated_at`).catch(() => [])) ?? [];
}

export { proposeInitiative, updateInitiative, kickOffInitiative, listInitiatives, pushStaleInitiatives, describeInitiativeRow, recentInitiatives, STATUSES };
