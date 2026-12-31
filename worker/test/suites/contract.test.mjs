// test/suites/contract.test.mjs — ข้อตกลงระหว่าง Worker ↔ Gateway ↔ Scheduler (contract tests)
// เหตุผล: การย้ายไป TypeScript ต้องมีข้อตกลงที่ตรวจได้ก่อน ไม่ใช่แค่ความรู้สึกว่า "หน้าตาเหมือนเดิม"
import { readFileSync } from "node:fs";
const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

const idx = readFileSync(new URL("../../src/index.js", import.meta.url), "utf8");
const gw = readFileSync(new URL("../../src/platform/gateway.js", import.meta.url), "utf8");
const mesh = readFileSync(new URL("../../src/mesh/mesh.js", import.meta.url), "utf8");
const auto = readFileSync(new URL("../../src/org/autonomy.js", import.meta.url), "utf8");
const planner = readFileSync(new URL("../../src/org/planner.js", import.meta.url), "utf8");

// ═══ 1) /internal/task: รูปร่างคำตอบที่ gateway ใช้ ═══
ok("task: คืน task_id", idx.includes("task_id: taskId"));
ok("task: คืน status 3 แบบ (done/queued/pending)", idx.includes('result.done ? "done" : result.queued_for_reset ? "queued" : "pending"'));
ok("task: คืน text ผ่านด่าน safeText", /replyText = result\.done \? await safeText/.test(idx));
ok("task: คืน queue_text ผ่านด่าน safeText", /queueText = result\.queued_for_reset \? await safeText/.test(idx));
ok("task: คืน retry_in_ms และ status_message_id", idx.includes("retry_in_ms: result.retry_in_ms") && idx.includes("status_message_id: statusMsgId"));

// ═══ 2) gateway: ใช้ contract นั้นจริง ═══
ok("gateway: อ่าน out.queue_text", gw.includes("out.queue_text") && gw.includes("queueText"));
ok("gateway: แยกสถานะ queued จาก pending", gw.includes('out.status === "queued"'));
ok("gateway: fallback ข้อความเดิมยังอยู่ (ผู้ใช้ไม่เห็นที่ว่าง)", gw.includes("งานเข้าคิวแล้ว กำลังประมวลผลต่อ"));

// ═══ 3) scheduler-peek: contract ของ DO ═══
ok("peek: คืน nextTaskAt + regularAt", idx.includes("nextTaskAt, regularAt: null"));
ok("peek: ไม่จำกัดเวลาที่ now+60s อีก", !idx.includes("Date.now() + 60e3"));
ok("peek: ใช้ computeNextWake", idx.includes("computeNextWake({ tasks:"));

// ═══ 4) ความปลอดภัยเส้นทางภายใน ═══
ok("internal: ตรวจ x-internal-secret ก่อนทุก endpoint", idx.includes('const secret = request.headers.get("x-internal-secret")') && idx.includes("status: 401"));

// ═══ 5) v19 contract ใหม่ ═══
ok("router: /status แสดงเส้นทาง provider", idx.includes("Model Router"));
ok("router: chatModel รับ kind และเรียงตามประเภทงาน", mesh.includes('kind = "user"') && mesh.includes('kind === "auto"'));
ok("router: planner ส่ง kind=auto", planner.includes('kind: "auto"'));
ok("autonomy: งบอัตโนมัติหมด → ข้ามงานอัตโนมัติใน tick", auto.includes("v19:auto_budget_skip"));
ok("autonomy: งานผู้ใช้ยังผ่านเมื่องบหมด", auto.includes('["owner", "member"].includes(String(open[i].source'));

console.log(`\n═══ contract tests: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
for (const f of FAIL) console.log("❌ " + f);
if (FAIL.length) process.exit(1);
console.log("✓ ข้อตกลง Worker↔Gateway↔Scheduler ครบ");
