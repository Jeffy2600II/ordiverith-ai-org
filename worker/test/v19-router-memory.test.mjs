// test/v19-router-memory.test.mjs — Model Router + ความจำ 4 ชั้น + cache + progress note
import { readFileSync } from "node:fs";
import { providerChain, availableProviders } from "../src/ops/router.ts";
import { providerOf, DEFAULT_BUDGETS } from "../src/ops/quota.ts";
import { TIER_KIND } from "../src/memory/memory.js";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) Model Router: เส้นทางตามประเภทงาน + ความเป็นส่วนตัว ═══
const envMin = { AI: {}, GROQ_API_KEY: "k1" };
const cfgMin = {};
const userMin = providerChain(envMin, cfgMin, { kind: "user" });
ok("ผู้ใช้: เริ่มที่ Workers AI แล้ว Groq (เร็วก่อน)", userMin.order[0] === "workers-ai" && userMin.order[1] === "groq");
ok("ผู้ใช้: ข้าม provider ที่ไม่มี key พร้อมบอกเหตุผล", userMin.skipped.some((x) => x.startsWith("zai:")) && userMin.skipped.some((x) => x.startsWith("mistral:")));

const envFull = { AI: {}, GROQ_API_KEY: "k1", ZAI_API_KEY: "z", MISTRAL_API_KEY: "m", GEMINI_API_KEY: "g" };
const autoFull = providerChain(envFull, {}, { kind: "auto" });
ok("อัตโนมัติ: เริ่มที่ Z.ai → Mistral → Gemini ก่อนชั้นเร็ว", autoFull.order.slice(0, 3).join(",") === "zai,mistral,gemini");

const sens = providerChain(envFull, {}, { kind: "auto", sensitive: true });
ok("ข้อมูลอ่อนไหว: ตัด Gemini/Mistral ออก (อาจใช้ข้อมูลฝึกโมเดล)", !sens.order.includes("gemini") && !sens.order.includes("mistral") && sens.skipped.some((x) => x.includes("ข้อมูลอ่อนไหว")));

ok("availableProviders: รู้จัก key ทั้ง 6 ชั้น", Object.keys(availableProviders(envFull, { openrouter_api_key: "o", zai_api_key: "z" })).length === 6);
ok("availableProviders: Z.ai อ่านได้จาก config", availableProviders({}, { zai_api_key: "z" }).zai === true);

// ═══ 2) งบโควตาครอบคลุม provider ใหม่ ═══
ok("งบเริ่มต้นมี gemini/mistral แล้ว", DEFAULT_BUDGETS.gemini === 300 && DEFAULT_BUDGETS.mistral === 300);
ok("providerOf: gemini/mistral จำแนกถูก", providerOf("gemini-3.8-flash") === "gemini" && providerOf("mistral-small-latest") === "mistral");

// ═══ 3) ความจำ 4 ชั้น ═══
ok("TIER_KIND: episodic/semantic/procedural แยกประเภท", TIER_KIND.episodic === "episode" && TIER_KIND.semantic === "fact" && TIER_KIND.procedural === "lesson");

// ═══ 4) การเสียบเข้าระบบ (static patterns) ═══
const providersSrc = readFileSync(new URL("../src/tools/providers-extra.js", import.meta.url), "utf8");
const meshSrc = readFileSync(new URL("../src/mesh/mesh.js", import.meta.url), "utf8");
const plannerSrc = readFileSync(new URL("../src/org/planner.js", import.meta.url), "utf8");
const idxSrc = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const memSrc = readFileSync(new URL("../src/memory/memory.js", import.meta.url), "utf8");
ok("providers: มี adapter ของ Mistral และ Gemini", providersSrc.includes("mistralToolLayer") && providersSrc.includes("geminiToolLayer"));
ok("providers: ทั้งสองอ่าน key จาก env หรือ config", providersSrc.includes('env: ["MISTRAL_API_KEY"], db: ["mistral_api_key"]') && providersSrc.includes('env: ["GEMINI_API_KEY"], db: ["gemini_api_key"]'));
ok("mesh: งานอัตโนมัติลอง Mistral/Gemini ก่อนชั้นเร็ว", meshSrc.includes('tryExtra("mistral", mistralToolLayer)'));
ok("mesh: มี cache สำหรับ chatModel (ลดการเรียกซ้ำ)", meshSrc.includes("v19:chat:") && meshSrc.includes("expirationTtl: 3600"));
ok("planner: เขียน progress note ให้ session ถัดไป", plannerSrc.includes("plan_progress_") && plannerSrc.includes("ความคืบหน้าล่าสุด"));
// v20.2: การบันทึก procedural memory ของงานแผนย้ายไปอยู่ที่ acceptance.ts (finalizePlanTask)
//   เพื่อให้ทุกเส้นทาง (คิว/inline/workflow) ได้ประโยชน์เหมือนกัน — planner เรียกใช้ทุกทาง
{
  const accSrc = readFileSync(new URL("../src/ops/acceptance.ts", import.meta.url), "utf8");
  ok("planner: บันทึกผลเป็น procedural memory (ย้ายไป finalizePlanTask ทุกเส้นทางใช้ร่วม)",
    accSrc.includes('tier: "procedural"') && plannerSrc.includes("finalizePlanTask"));
}
ok("memory: recall กรองตาม kind ได้ (procedural แยกจาก fact)", memSrc.includes("kinds") && memSrc.includes('["lesson", "rule"]'));
ok("/status: แสดงเส้นทาง Model Router", idxSrc.includes("Model Router"));
const wranglerSrc = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const loopSrc = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
ok("queue: wrangler มี producer/consumer ของ task-events", wranglerSrc.includes('binding = "TASK_EVENTS"') && wranglerSrc.includes('queue = "task-events"'));
ok("queue: งานเลื่อนถูกส่งเข้าคิวด้วย delay", loopSrc.includes("TASK_EVENTS?.send") && loopSrc.includes("delaySeconds"));
ok("queue: worker มี consumer handler", idxSrc.includes("async queue(batch, env, ctx)") && idxSrc.includes('b?.type === "task.deferred"'));
ok("queue: งานยาว (task.run) ผ่าน consumer 15 นาที — แก้ waitUntil 30 วิ", idxSrc.includes('"task.run"') && readFileSync(new URL("../src/org/autonomy.js", import.meta.url), "utf8").includes("env.TASK_EVENTS?.send"));
ok("planner: session แผนส่งเข้า queue + ปิดสถานะหลังจบ", plannerSrc.includes("queued: true") && plannerSrc.includes("setPlanStatusBySlot"));
const quotaSrc = readFileSync(new URL("../src/ops/quota.ts", import.meta.url), "utf8");
ok("quota: แยกงบ user/auto ได้ (v19.1)", quotaSrc.includes('kind === "user" ? "user" : "auto"') && quotaSrc.includes(".auto != null"));
ok("mesh: ส่ง kind ไปบันทึกโควตา", meshSrc.includes("QUOTA_KIND"));
ok("planner: มีด่าน grounding กันแผน hallucinate", plannerSrc.includes("isGrounded") && plannerSrc.includes("plan_ungrounded"));

// ═══ สรุป ═══
console.log(`\n═══ v19 router+memory: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
for (const f of FAIL) console.log("❌ " + f);
if (FAIL.length) process.exit(1);
console.log("✓ ทุกข้อผ่าน — พร้อม deploy v19");
