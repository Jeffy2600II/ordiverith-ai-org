// test/v17-cache.test.mjs — ชุดทดสอบ Prompt Cache Stability (ระยะ 1B)
// เกณฑ์: system prompt ต้อง "นิ่งเป๊ะ" ต่อ (persona, serverName) — สิ่งที่เปลี่ยนบ่อย
//   (mood เปลี่ยนทุก 10 นาที / เวลา / ผู้พูด / ความจำ) ต้องอยู่ในส่วน per-call เท่านั้น
//   เหตุผล: Groq แคช prefix — prefix เปลี่ยน = cached_tokens=0 (หลักฐาน audit 630 call ก่อนแก้)
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// env จำลอง: KV ว่าง + ไม่มี config → currentServerName=default, computeMood=steady
const mockEnv = {
  KV: { get: async (k) => (k === "discord_guild" ? JSON.stringify({ name: "ORDIVERITH", members: 160, online: 30, at: Date.now() }) : null), put: async () => {} },
};

const { PERSONAS, buildSystemPrompt, moodLine, computeMood } = await import("../src/conversation/persona.js");

// ═══ 1) system prompt นิ่งเป๊ะ: เรียกซ้ำ 2 ครั้ง (ต่างเวลา) ต้องได้ข้อความเดียวกัน ═══
for (const key of Object.keys(PERSONAS)) {
  const a = await buildSystemPrompt(PERSONAS[key], mockEnv);
  await new Promise((r) => setTimeout(r, 15)); // เวลาเดินผ่าน
  const b = await buildSystemPrompt(PERSONAS[key], mockEnv);
  ok(`persona ${key}: สร้าง 2 ครั้งได้ผลเดียวกันเป๊ะ`, a === b, a === b ? "" : "ผลต่างกัน!");
}

// ═══ 2) mood ต้องไม่อยู่ใน system (ย้ายไป per-call แล้ว) ═══
const sysPrompt = await buildSystemPrompt(PERSONAS.ceo, mockEnv);
ok("system ไม่มี mood block (Work mode)", !sysPrompt.includes("Work mode"));
ok("system ไม่มี @@MOOD@@ ค้าง", !sysPrompt.includes("@@MOOD@@"));
ok("system ไม่มีบรรทัดเปล่าซ้ำ 3 ชั้น (จากรูเปล่า)", !/\n{3,}/.test(sysPrompt));

// ═══ 3) moodLine: steady = ว่าง, อื่น = ข้อความไทย ═══
const steadyLine = await moodLine(mockEnv);
ok("moodLine ตอน steady = ว่าง (ประหยัด token วันปกติ)", steadyLine === "", JSON.stringify(steadyLine));
// จำลอง strain: KV คืน mood เก่า
const strainEnv = { KV: { get: async (k) => (k === "v16:mood" ? "strain" : null), put: async () => {} } };
const strainLine = await moodLine(strainEnv);
ok("moodLine ตอน strain = มีข้อความเตือนโทน", strainLine.includes("ตอบนิ่ง"), JSON.stringify(strainLine));
ok("computeMood ยังอ่าน KV ได้ (แคช 10 นาที)", (await computeMood(strainEnv)) === "strain");

// ═══ 4) ตำแหน่งของ mood ใน agent.js: ต้องต่อท้าย ctxText (per-call) ไม่ใช่ system ═══
const srcAgent = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
ok("agent.js: moodLine ถูกเรียกใน ctxText (per-call)", srcAgent.includes("(await moodLine(env).catch(() => \"\"))"));
ok("agent.js: system = basePrompt + CHAT_RULES ไม่มี mood", srcAgent.includes("const system = basePrompt + CHAT_RULES;"));
ok("agent.js: speakerBlock ก็อยู่ใน ctxText", srcAgent.includes("speakerBlock +"));

// ═══ 5) สิ่งที่ระบุตัวตน variant ของแคช: (persona, tools, tool_choice) คงที่ ═══
//    tools = schemaToolsFor(role, {trusted}) → คงที่ต่อ (role, trusted) — ตรวจว่า CHAT_RULES ไม่มี Date/random
ok("CHAT_RULES เป็นค่าคงที่ (ไม่มี template ${} ที่เปลี่ยน)", !/\$\{/.test(srcAgent.match(/const CHAT_RULES = `[\s\S]*?`;/)?.[0] ?? ""));

// ═══ 6) regression: meetings.js / v2.js ใช้ buildSystemPrompt แบบไม่มี mood ได้ (ไม่พัง) ═══
const srcMeetings = readFileSync(new URL("../src/org/meetings.js", import.meta.url), "utf8");
const srcV2 = readFileSync(new URL("../src/conversation/planner.js", import.meta.url), "utf8");
ok("meetings.js: เรียกผ่าน signature เดิม (เพิ่ม optional เท่านั้น)", srcMeetings.includes("buildSystemPrompt(persona, env)"));
ok("v2.js: เรียกผ่าน signature เดิม", srcV2.includes("buildSystemPrompt(persona, env)"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
