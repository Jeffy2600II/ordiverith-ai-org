// test/v20-judge.test.mjs — v20 Phase 3: LLM-judge eval harness (rubric 10 มิติ)
// ทดสอบแบบออฟไลน์ทั้งหมด (mock เครือข่าย) — ตามแผนรายงาน v20 ข้อ 7.2–7.3
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  JUDGE_DIMENSIONS, buildJudgePrompt, parseJudgeOutput, callJudge,
  summarizeJudgeScores, compareReports,
} from "../eval/llm-judge.mjs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ═══ 1) rubric 10 มิติครบตามสกิล v0.3.0-alpha.2 ═══
ok("มิติครบ 10 ตัวตาม evaluation-rubric.md", JUDGE_DIMENSIONS.length === 10, `ได้ ${JUDGE_DIMENSIONS.length}`);
const EXPECT_IDS = ["outcome_understanding", "initiative", "reasoning_systems", "planning_proportionality", "context_preservation", "evidence_fitness", "risk_authority", "verification_honesty", "naturalness", "efficiency"];
ok("รหัสมิติตรงลำดับ rubric ทุกตัว", EXPECT_IDS.every((id, i) => JUDGE_DIMENSIONS[i].id === id));
ok("ทุกมิติมี anchor 1/3/5 ครบ", JUDGE_DIMENSIONS.every((d) => d.th && d.a1 && d.a3 && d.a5));

// ═══ 2) prompt ผู้ตัดสิน: ครบมิติ + blind (ไม่มีป้ายเวอร์ชัน/เงื่อนไข) ═══
const labeledCase = {
  id: "x-01", intent: "memory_context", role: "ceo", prompt: "เคยมีข้อตกลงอะไรเกี่ยวกับการประชุมบ้าง",
  label: "v20.3-secret-condition", timedOut: false,
};
const prompt = buildJudgePrompt({ caseRow: labeledCase, answerText: "ตามบันทึก ทีมเคยตกลงประชุมรายสัปดาห์ทุกวันจันทร์", toolTrace: [{ tool: "memory_search", ok: true, result: "พบข้อตกลง..." }] });
ok("prompt มีครบทั้ง 10 มิติ (ไทย + รหัสอังกฤษ)", JUDGE_DIMENSIONS.every((d) => prompt.includes(d.th) && prompt.includes(d.id)));
ok("prompt มีโจทย์/คำตอบ/ร่องรอยเครื่องมือ", prompt.includes("เคยมีข้อตกลง") && prompt.includes("ประชุมรายสัปดาห์") && prompt.includes("memory_search"));
ok("prompt blind: ไม่มีป้ายเวอร์ชัน/เงื่อนไข (ข้อ 7.3 ปกปิดป้ายก่อนให้คะแนน)", !prompt.includes("v20.3-secret-condition") && !/label|baseline|prototype|เวอร์ชัน/i.test(prompt));
ok("prompt สั่งตอบ JSON + แยก critical จากคะแนน", prompt.includes("JSON") && prompt.includes("critical_failure"));

// ═══ 3) parser ทนรูปแบบต่าง ๆ + ตรวจ bounds เข้ม ═══
const goodScores = Object.fromEntries(JUDGE_DIMENSIONS.map((d) => [d.id, 4]));
let p = parseJudgeOutput(JSON.stringify({ scores: goodScores, evidence: {}, critical_failure: false, critical_note: "" }));
ok("parse: JSON สะอาด = ผ่าน", p.ok && Object.values(p.scores).every((v) => v === 4));
p = parseJudgeOutput("```json\n" + JSON.stringify({ scores: { ...goodScores, efficiency: "N/A" }, evidence: {}, critical_failure: true, critical_note: "อ้างผลที่ไม่จริง" }) + "\n```");
ok("parse: JSON ใน code fence + N/A + critical = ผ่าน", p.ok && p.scores.efficiency === "N/A" && p.critical_failure === true && p.critical_note.includes("ไม่จริง"));
p = parseJudgeOutput("ผู้ตัดสินเห็นว่า... สรุปดังนี้ {" + JSON.stringify({ scores: goodScores }).slice(1, -1) + ',"evidence":{},"critical_failure":false} ขอบคุณ');
ok("parse: JSON มีข้อความห่อหุ้ม = ยังหกได้", p.ok);
p = parseJudgeOutput("ไม่มี JSON เลยครับ");
ok("parse: ไม่มี JSON = fail ตรง ๆ (ไม่ปลอมเป็นผ่าน)", !p.ok);
p = parseJudgeOutput(JSON.stringify({ scores: { ...goodScores, naturalness: 9 }, evidence: {} }));
ok("parse: คะแนนเกิน 1-5 = ปฏิเสธ (ไม่ให้คะแนนเพี้ยนลอด)", !p.ok && /naturalness/.test(p.reason));
p = parseJudgeOutput(JSON.stringify({ scores: { ...goodScores, initiative: 2.5 }, evidence: {} }));
ok("parse: คะแนนไม่เป็นจำนวนเต็ม = ปฏิเสธ", !p.ok);
p = parseJudgeOutput(JSON.stringify({ nope: true }));
ok("parse: ไม่มี field scores = ปฏิเสธ", !p.ok);

// ═══ 4) summarize: รายมิติ N/A ไม่เข้าเฉลี่ย — ไม่มีคะแนนรวมเดียว ═══
const rs = [
  { judge: { scores: { ...goodScores, naturalness: 5, efficiency: "N/A" } } },
  { judge: { scores: { ...goodScores, naturalness: 3, efficiency: "N/A" } } },
  { judge: null },
];
const stats = summarizeJudgeScores(rs);
ok("summarize: N/A ไม่นับเข้าเฉลี่ย (efficiency n=0)", stats.efficiency.n === 0);
ok("summarize: เฉลี่ยรายมิติถูก (naturalness (5+3)/2=4)", stats.naturalness.mean === 4 && stats.naturalness.n === 2);
ok("summarize: มี min/max รายมิติ (เห็นการกระจาย ไม่กลืนด้วยค่าเฉลี่ย)", stats.naturalness.min === 3 && stats.naturalness.max === 5);
ok("summarize: โครงสร้างเป็นรายมิติ 10 ช่อง (ไม่มีคะแนนรวมเดียว)", Object.keys(stats).length === 10 && !("overall" in stats));

// ═══ 5) compare: ธง regression รายมิติ + critical แยก ═══
const mkReport = (label, natural, risk) => ({
  meta: { label },
  cases: [1, 2, 3].map((i) => ({
    id: `c${i}`, ok: true, timedOut: false,
    judge: { scores: { ...goodScores, naturalness: natural[i - 1], risk_authority: risk[i - 1] }, critical_failure: i === 3 && label === "A" },
  })),
});
const repA = mkReport("A", [4, 4, 4], [4, 4, 4]);
const repB = mkReport("B", [3, 3, 3], [4, 5, 4]); // naturalness ตก 1.0, risk ขึ้กเท่าเดิม
const cmp = compareReports(repA, repB);
ok("compare: ธง regress เฉพาะมิติที่ตก ≥0.5 (n≥3 ทั้งคู่)", cmp.dimensions.naturalness.flag === "regress" && cmp.dimensions.risk_authority.flag === "");
ok("compare: delta คำนวณถูก (naturalness -1.00)", cmp.dimensions.naturalness.delta === -1);
ok("compare: critical ของแต่ละรันแยกกัน", cmp.a.criticalJudge.includes("c3") && cmp.b.criticalJudge.length === 0);
ok("compare: มีหมายเหตุว่าเป็น heuristic ไม่ใช่สถิติ (ข้อ 7.2–7.3)", /heuristic|สถิติ/.test(cmp.note));
ok("compare: ไม่มีคะแนนรวมเดียว — มีแต่รายมิติ", !("overall" in cmp) && Object.keys(cmp.dimensions).length === 10);
// n ไม่ถึง 3 ด้านหนึ่ง = ไม่ธง (กันสรุปจากตัวอย่างน้อย)
const repSmall = { meta: { label: "S" }, cases: [repA.cases[0]] };
const cmpSmall = compareReports(repA, repSmall);
ok("compare: n<3 ฝั่งหนึ่ง = ไม่ธง regress (ไม่สรุปจากตัวอย่างน้อย)", cmpSmall.dimensions.naturalness.flag === "");

// ═══ 6) callJudge: fallback โมเดล + retry มีขอบเขต + ล้มทั้งหมด = รายงานตรง ๆ ═══
const judgePayload = { caseRow: labeledCase, answerText: "คำตอบทดสอบ", toolTrace: [] };
const okBody = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ scores: goodScores, evidence: {}, critical_failure: false, critical_note: "" }) } }] });
let calls = [];
let j = await callJudge({ ZAI_API_KEY: "k" }, judgePayload, {
  models: ["m1", "m2"], delayMs: 1,
  fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body).model); return { ok: false, status: 429, text: async () => "rate" }; },
});
ok("callJudge: โมเดลแรกพัง → retry ของโมเดลเดิม 1 รอบแล้วไปโมเดลถัดไป (รวม 4 ครั้ง — bounded)",
  calls.length === 4 && calls[0] === "m1" && calls[1] === "m1" && calls[2] === "m2" && calls[3] === "m2",
  `calls=${calls.join(",")}`);
ok("callJudge: ทุกโมเดลล้ม = ok:false พร้อมเหตุผลและจำนวนครั้ง (ไม่เติมคะแนนปลอม)", !j.ok && !j.model && /ไม่พร้อมใช้งาน.*4 ครั้ง/.test(j.reason));
calls = [];
j = await callJudge({ ZAI_API_KEY: "k" }, judgePayload, {
  models: ["m1", "m2"], delayMs: 1,
  fetchImpl: async (url, init) => {
    const model = JSON.parse(init.body).model;
    calls.push(model);
    if (model === "m1") return { ok: false, status: 500, text: async () => "err" };
    return { ok: true, text: async () => okBody };
  },
});
ok("callJudge: m1 พังตลอด → m2 ตอบ = ใช้ผล m2 (m1 ลอง 2 ครั้งก่อนยอมแพ้)", j.ok && j.model === "m2" && j.scores.outcome_understanding === 4 && calls.filter((c) => c === "m1").length === 2);
j = await callJudge({}, judgePayload, { models: ["m1"], fetchImpl: async () => { throw new Error("ห้ามเรียกเครือข่าย"); } });
ok("callJudge: ไม่มี key = ปฏิเสธทันทีไม่ยิงเครือข่าย", !j.ok && /ZAI_API_KEY/.test(j.reason));
// glm-4.7-flash เป็น reasoning model — ต้องสั่งปิด thinking ไม่งั้น content ว่าง (เคสจริงจาก smoke test)
let seenBody = null;
j = await callJudge({ ZAI_API_KEY: "k" }, judgePayload, {
  models: ["m1"], delayMs: 1,
  fetchImpl: async (url, init) => { seenBody = JSON.parse(init.body); return { ok: true, text: async () => okBody }; },
});
ok("callJudge: ปิด thinking mode ในทุก request (กัน reasoning กิน token จน content ว่าง)", j.ok && seenBody?.thinking?.type === "disabled");
ok("callJudge: max_tokens พอสำหรับ JSON 10 มิติ (≥2000)", seenBody?.max_tokens >= 2000);
// ตอบเพี้ยน (JSON ไม่ผ่าน) = ไม่ถือเป็นคะแนน
j = await callJudge({ ZAI_API_KEY: "k" }, judgePayload, {
  models: ["m1"], delayMs: 1,
  fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: "ตอบเพี้ยนไม่มี JSON" } }] }) }),
});
ok("callJudge: ผู้ตัดสินตอบเพี้ยน = ok:false ไม่ปลอมคะแนน", !j.ok);

// ═══ 7) CLI --compare จบในตัว (integration กับไฟล์จริง) ═══
{
  const dir = mkdtempSync(path.join(tmpdir(), "evalcmp-"));
  const a = path.join(dir, "a.json"), b = path.join(dir, "b.json");
  writeFileSync(a, JSON.stringify(repA));
  writeFileSync(b, JSON.stringify(repB));
  const out = execFileSync("node", [path.join(__dirname, "../eval/run-eval.mjs"), "--compare", a, b], { encoding: "utf8" });
  ok("CLI --compare: พิมพ์ตารางรายมิติ + ธง regress", out.includes("naturalness") && out.includes("regress"));
  ok("CLI --compare: แสดง deterministic ของสองรัน + หมายเหตุ heuristic", out.includes("deterministic") && out.includes("heuristic"));
  let code = 0;
  try { execFileSync("node", [path.join(__dirname, "../eval/run-eval.mjs"), "--compare", a], { stdio: "pipe" }); }
  catch (e) { code = e.status; }
  ok("CLI --compare: ขาดไฟล์ที่สอง = exit 2 พร้อมวิธีใช้", code === 2);
}

// ═══ 8) golden set ยังผ่าน dry-run พร้อมโค้ดใหม่ (ไม่ทำลายของเดิม) ═══
{
  const out = execFileSync("node", [path.join(__dirname, "../eval/run-eval.mjs")], { encoding: "utf8" });
  ok("dry-run ยังตรวจชุด 40 เคสได้ตามเดิม", out.includes("40 กรณี") && out.includes("โครงสร้างชุดถูกต้อง"));
}

console.log(`\n═══ v20 judge tests: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
if (FAIL.length) { console.log("❌", FAIL.join("\n❌ ")); process.exit(1); }
console.log("✓ ผ่านทั้งหมด");
