// test/v18-self-planning.test.mjs — ชุดทดสอบ v18 Self-Planning + Quota Governor
// เกณฑ์จากรายงาน v18: "AI วางแผนเอง + ปลุกเฉพาะจุด + งบโควตาแยกผู้ใช้/อัตโนมัติ"
import { readFileSync } from "node:fs";
import { computeNextWake, AUTO_MIN_GAP_MS } from "../src/ops/wake.ts";
import { normalizePlan, defaultPlan, ictToUtc } from "../src/org/planner.js";
import { providerOf, budgetFor, autoBudgetFor, DEFAULT_BUDGETS } from "../src/ops/quota.ts";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) computeNextWake: เลิก cap 60 วินาที + แยกผู้ใช้/อัตโนมัติ ═══
const NOW = Date.parse("2026-12-28T12:00:00Z");
ok("ไม่มีงาน/แผน → null (DO ใช้ขอบ MAX_GAP)", computeNextWake({ tasks: [], plans: [], nowMs: NOW }) === null);
ok("งานผู้ใช้เกินเวลา → ปลุกทันที (ไม่ดึง 30 นาที)",
  computeNextWake({ tasks: [{ source: "owner", not_before: "2026-12-28T11:00:00Z" }], nowMs: NOW }) === new Date(NOW).toISOString());
ok("งานอัตโนมัติเกินเวลา → เลื่อน 30 นาที (กันวงจร retry ถี่)",
  computeNextWake({ tasks: [{ source: "hb", not_before: "2026-12-28T11:00:00Z" }], nowMs: NOW }) === new Date(NOW + AUTO_MIN_GAP_MS).toISOString());
ok("งานผู้ใช้ที่ยังไม่ถึงเวลา → ปลุกเมื่อถึงเวลาจริง",
  computeNextWake({ tasks: [{ source: "member", not_before: "2026-12-28T13:30:00Z" }], nowMs: NOW }) === "2026-12-28T13:30:00.000Z");
ok("งานที่ถูกล็อกอยู่ → ปลุกที่จุด lock หมดอายุ +5 วิ (v20.1c แก้งานค้าง #445: isolate ตายกลางทางต้องมีใครมาเก็บ)",
  computeNextWake({ tasks: [{ source: "owner", not_before: "2026-12-28T11:00:00Z", locked_until: "2026-12-28T12:05:00Z" }], nowMs: NOW }) === "2026-12-28T12:05:05.000Z");
ok("งานที่ lock หมดอายุไปแล้ว → ถือว่าว่าง ปลุกทันทีตามเส้นทางปกติ",
  computeNextWake({ tasks: [{ source: "owner", not_before: "2026-12-28T11:00:00Z", locked_until: "2026-12-28T11:59:00Z" }], nowMs: NOW }) === new Date(NOW).toISOString());
ok("งาน lock ยังไม่หมด + งานผู้ใช้ค้างอยู่ → เลือกเวลาที่เร็วกว่า",
  computeNextWake({ tasks: [
    { source: "owner", not_before: "2026-12-28T12:02:00Z", locked_until: null },
    { source: "owner", not_before: "2026-12-28T11:00:00Z", locked_until: "2026-12-28T12:05:00Z" },
  ], nowMs: NOW }) === "2026-12-28T12:02:00.000Z");
ok("แผนงาน slot อนาคต → ปลุกตาม slot",
  computeNextWake({ tasks: [], plans: [{ slot_time: "14:00" }], nowMs: NOW }) === "2026-12-28T14:00:00.000Z");
ok("แผนงาน slot ที่เพิ่งผ่าน → อย่างน้อย 1 นาที (กัน busy-loop)",
  computeNextWake({ tasks: [], plans: [{ slot_time: "11:00" }], nowMs: NOW }) === new Date(NOW + 60e3).toISOString());

// ═══ 2) normalizePlan: ด่านคุณภาพแผนก่อนใช้จริง ═══
const good = JSON.stringify({
  sessions: [
    { role: "cto", goal: "ตรวจสุขภาพระบบและสรุปปัญหาที่ควรแก้ก่อน", done_condition: "มีรายงานสุขภาพ 1 ฉบับ", slot: "10:00", max_calls: 8 },
    { role: "ceo", goal: "สรุปผลประจำวันและวางแผนวันถัดไป", done_condition: "มีสรุป 1 ฉบับ", slot: "19:00", max_calls: 6 },
  ],
});
const plan = normalizePlan(good);
ok("แผนผ่านเกณฑ์ 2 ช่วง", plan.length === 2);
ok("เวลาไทย 10:00 → เก็บเป็น UTC 03:00", plan[0].slot_time === "03:00");
ok("เวลาไทย 19:00 → เก็บเป็น UTC 12:00", plan[1].slot_time === "12:00");
ok("ไม่มี done_condition = ตัดทิ้ง (งานต้องตรวจสอบได้)", normalizePlan({ sessions: [{ role: "cto", goal: "งานที่ไม่มีเงื่อนไขความสำเร็จเลย", slot: "10:00" }] }).length === 0);
ok("role ไม่รู้จัก = ตัดทิ้ง", normalizePlan({ sessions: [{ role: "intern", goal: "งานของตำแหน่งที่ไม่มีจริง", done_condition: "มีผลงาน", slot: "10:00" }] }).length === 0);
ok("ช่วงห่างกันน้อยกว่า 60 นาที = ตัดช่องที่ซ้อน", normalizePlan({ sessions: [
  { role: "cto", goal: "งานช่วงเช้าตรวจสุขภาพระบบ", done_condition: "มีรายงานผล 1 ฉบับ", slot: "10:00" },
  { role: "coo", goal: "งานช่วงเช้าที่ซ้อนกันเกินไป", done_condition: "มีรายงานผล 1 ฉบับ", slot: "10:30" },
] }).length === 1);
ok("แผนสำรองมี 3 ช่วง เรียงเวลาถูก", defaultPlan().length === 3 && defaultPlan()[0].slot_time < defaultPlan()[2].slot_time);
ok("ictToUtc: 23:30 ไทย → 16:30 UTC", ictToUtc("23:30") === "16:30");
ok("ictToUtc: ค่าผิดรูป → null", ictToUtc("99:99") === null && ictToUtc("abc") === null);

// ═══ 3) Quota Governor: จำแนกผู้ให้บริการ + งบเริ่มต้น ═══
ok("providerOf: glm → zai", providerOf("glm-4.7-flash") === "zai");
ok("providerOf: @cf → workers-ai", providerOf("@cf/meta/llama-3.3-70b") === "workers-ai");
ok("providerOf: gpt-oss → groq", providerOf("openai/gpt-oss-120b") === "groq");
ok("providerOf: preflight → null (ไม่นับโควตา)", providerOf("provider_mesh_preflight") === null);
ok("งบเริ่มต้น zai 800 / workers-ai 300 / groq 80", DEFAULT_BUDGETS.zai === 800 && DEFAULT_BUDGETS["workers-ai"] === 300 && DEFAULT_BUDGETS.groq === 80);
ok("งบจาก config ใช้ค่าที่ตั้งไว้", budgetFor({ zai_requests_day: 500 }, "zai") === 500);
ok("งบอัตโนมัติเริ่มต้น 40 request/วัน", autoBudgetFor({}) === 40 && autoBudgetFor({ auto_requests_day: 60 }) === 60);

// ═══ 4) การเสียบเข้าระบบ (static patterns) ═══
const idx = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const clock = readFileSync(new URL("../src/ops/clock.ts", import.meta.url), "utf8");
const wrangler = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const auto = readFileSync(new URL("../src/org/autonomy.js", import.meta.url), "utf8");
const loop = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
const planner = readFileSync(new URL("../src/org/planner.js", import.meta.url), "utf8");
const panel = readFileSync(new URL("../src/ops/panel.ts", import.meta.url), "utf8");
const mesh = readFileSync(new URL("../src/mesh/mesh.js", import.meta.url), "utf8");

ok("index: scheduler-peek ใช้ computeNextWake", idx.includes("computeNextWake({ tasks:"));
ok("index: เลิกจำกัด nextTaskAt ที่ now+60s", !idx.includes("Date.now() + 60e3"));
ok("clock: DO MAX_GAP 6 ชม. (เดิม 15 นาที = 96 ครั้ง/วัน)", clock.includes("6 * 3600e3"));
ok("wrangler: cron เหลือรายชั่วโมง", wrangler.includes('crons = ["0 * * * *"]'));
// v20.1c: dispatch งานต้องมา "ก่อน" งานหนักอื่นของ tick — เดิมอยู่ท้ายสุดแล้วโดนอด
// (หลักฐานจริง: DO tick 09:46 กับ cron 10:00 สร้างแผนได้แต่ไม่มีงานถูก dispatch เลย)
{
  const tickBody = auto.slice(auto.indexOf("async function tick"));
  const dispatchPos = tickBody.indexOf("dispatchOpenTasks(env)");
  const plannerPos = tickBody.indexOf("ensureDailyPlan(env, time)");
  const heartbeatPos = tickBody.indexOf("heartbeat(env, time)");
  ok("autonomy: dispatch งานเข้าคิวเป็นขั้นแรกของ tick (ก่อน planner/heartbeat)", dispatchPos >= 0 && dispatchPos < plannerPos && dispatchPos < heartbeatPos);
  ok("autonomy: dispatchOpenTasks ส่ง task.run เข้า TASK_EVENTS (เส้นทาง v19.2)", auto.includes('env.TASK_EVENTS.send({ type: "task.run", id: task.id })'));
}
ok("autonomy: สร้างแผนวันละครั้ง (v19.2: ทุก tick เมื่อยังไม่มีแผน — กันซ้ำใน ensureDailyPlan)", auto.includes("ensureDailyPlan"));
ok("autonomy: ทำงานตามแผนหลังประมวลงาน open", auto.includes("runDuePlanSessions"));
ok("autonomy: โหมด plan ลดรอบตรวจเดิมเหลือรายสัปดาห์", auto.includes('cfgNow.autonomy_mode === "plan"') && auto.includes('["weekly_plan", "weekly_review", "weekly_learning", "daily"]'));
ok("loop: งานอัตโนมัติตรวจงบก่อนเรียกโมเดล", loop.includes("autoBudgetLeft(env)") && loop.includes("v18:auto_deferred"));
ok("planner: งานตามแผนมี done-condition แนบไปกับงาน", planner.includes("เงื่อนไขความสำเร็จ (ต้องทำให้ได้)"));
ok("planner: WIP=1 (เลือก session เดียวต่อรอบ)", planner.includes("p.slot_time <= hhmm") && planner.includes(")[0]"));
ok("planner: ตรวจงบก่อนสร้างงาน (ไม่เผาโควตาอัตโนมัติ)", planner.includes("autoBudgetLeft") && planner.includes("deferred: true"));
ok("planner: โหมด legacy ไม่เปลี่ยนพฤติกรรมเดิม", planner.includes('mode === "legacy"'));
ok("panel: แสดงงบโควตา + แผนงานบนแดชบอร์ด", panel.includes("งบโควตาวันนี้") && panel.includes("แผนงานล่าสุด"));
ok("mesh: จำกัด probe 4 ครั้ง/วัน + ลด audit noise", mesh.includes("PROBE_CAP = 4") && mesh.includes("last_mesh_verdict"));
ok("mesh: งานผู้ใช้เริ่มที่ Workers AI (เร็ว) ก่อน Z.ai/Groq", mesh.includes('kind !== "user"') && mesh.includes('kind === "user"'));
ok("loop: ส่งชนิดงาน (user/auto) เข้า toolChat", loop.includes('kind: ["owner", "member"].includes(String(task.source)) ? "user" : "auto"'));
ok("providers: Z.ai timeout 12 วิ + พัก 10 นาทีเมื่อล้ม", readFileSync(new URL("../src/tools/providers-extra.js", import.meta.url), "utf8").includes("timeoutMs: 12_000"));

// ═══ สรุป ═══
console.log(`\n═══ v18 self-planning: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
for (const f of FAIL) console.log("❌ " + f);
if (FAIL.length) process.exit(1);
console.log("✓ ทุกข้อผ่าน — พร้อม deploy v18");
