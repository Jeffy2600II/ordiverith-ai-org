// test_v16_full.mjs — ชุดทดสอบรวม v16 ทั้งหมดก่อน deploy
//   ครอบ: JSON หลุด (เคสจริง 23 เคส) + ด่าน gate ใหม่ + นโยบายแจ้งเตือน + persona/mood + ชั้นโมเดลใหม่
//   รัน: node src/test_v16_full.mjs  (ต้องผ่านทุกข้อก่อน deploy)
import { readFileSync } from "fs";
import { guardOut } from "../../src/safety/gate-output.js";
import { actionResultGate, BOUNCE_MARKER } from "../../src/safety/gate-action.js";
import { buildSystemPrompt, PERSONAS, computeMood, moodLine } from "../../src/conversation/persona.js";
import { zaiToolLayer, openRouterToolLayer } from "../../src/tools/providers-extra.js";

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
};

// ═══ 1. JSON leak — เคสจริงทั้งหมด ═══
console.log("═══ 1. JSON หลุด — เคสจริงจาก Discord ═══");
const cases = JSON.parse(readFileSync("/home/z/my-project/research/json_leak_cases.json", "utf8"));
const leakSignals = [/"key"\s*:/i, /"value"\s*:/i, /"final"\s*:/i, /```json/i, /\{\s*"[a-z_]+"[\s\S]{0,60}"\s*:/i];
let jsonPass = 0;
for (const c of cases) {
  const out = guardOut(c.content ?? "").text;
  if (!leakSignals.some((re) => re.test(out))) jsonPass++;
}
ok(`เคสจริง ${cases.length} เคส ผ่าน ${jsonPass}`, jsonPass === cases.length);
// เคสเจาะจง: ล่าสุด 27 ธ.ค. (fence เปิดไม่ปิด)
const c359 = cases.find((c) => c.msg_id === "1586651360538009662");
const out359 = guardOut(c359.content).text;
ok("เคสล่าสุด #359: JSON ถูกตัด เหลือหัวข้ออ่านได้", !out359.includes("welcome_channel_missing") && out359.includes("ช่อง Welcome หายไป"));

// ═══ 2. Gate อ้างสำเร็จเท็จ ═══
console.log("═══ 2. actionResultGate — PAST_SUCCESS ═══");
const task = { source: "owner", goal: "จดบันทึกว่าช่อง welcome หายไป", history: [] };
ok("✅ บันทึก (steps=0) → ตีกลับ", !actionResultGate(task, { text: "✅ **บันทึก** หัวข้อ: test" }, 0).pass);
ok("บันทึกแล้ว + tool call จริง → ผ่าน", actionResultGate(task, { text: "✅ บันทึกแล้ว" }, 2).pass);
ok("honest defer → ผ่าน", actionResultGate(task, { text: "ยังไม่ได้บันทึกครับ" }, 0).pass);
ok("ถามกลับ → ผ่าน", actionResultGate(task, { text: "ต้องการจดหัวข้ออะไรครับ" }, 0).pass);
ok("ตีกลับสูงสุด 1 ครั้ง", actionResultGate({ ...task, history: [{ content: `(ระบบตรวจ${BOUNCE_MARKER} ครั้งที่ 1)` }] }, { text: "✅ บันทึกแล้ว" }, 0).warned === true);

// ═══ 3. นโยบายแจ้งเตือน ═══
console.log("═══ 3. นโยบายแจ้งเตือน 3 ระดับ ═══");
{
  const src = readFileSync(new URL("../../src/tools/tools.js", import.meta.url), "utf8");
  const page = eval(src.match(/const ALERT_PAGE_RE = (.+);/)[1]);
  const digest = eval(src.match(/const ALERT_DIGEST_RE = (.+);/)[1]);
  const log = eval(src.match(/const ALERT_LOG_RE = (.+);/)[1]);
  const level = (t) => (log.test(t) ? "log" : page.test(t) ? "page" : digest.test(t) ? "digest" : "digest");
  ok("การ์ดยืนยันลบช่อง → page", level("⏳ ต้องการลบช่อง — ส่งเข้าด่านยืนยันแล้ว (การ์ด #9) รอเจ้าของ") === "page");
  ok("VERIFY ตีกลับ → digest", level("🔁 [v12 VERIFY] งาน #316 ยังไม่ผ่าน — ตีกลับ") === "digest");
  ok("รายงานผลงาน → log", level("📤 **[COO] รายงานผลงาน** (งาน #357)") === "log");
  ok("ALL_DEAD → page", level("🔴 ทุกชั้นโมเดลตาย (ALL_DEAD_VERIFIED)") === "page");
  ok("ไม่รู้จัก → digest (ไม่โพสต์ตลอด)", level("ข้อความแปลก") === "digest");
  // dedup key
  const dk = (m) => m.replace(/#\d+/g, "#N").replace(/\d{2,}/g, "N").replace(/\s+/g, " ").trim().slice(0, 140);
  ok("dedup: งาน #312/#313 เหตุผลเดียวกัน = 1 เรื่อง", dk("งาน #312 (COO) ไม่พบช่อง v12-test-12345") === dk("งาน #313 (COO) ไม่พบช่อง v12-test-67890"));
}

// ═══ 4. Persona 2.0 + mood ═══
console.log("═══ 4. Persona 2.0 (living state) ═══");
// v17 1B: mood ย้ายออกจาก system (ไป moodLine แบบ per-call) เพื่อ prompt cache —
//   system ต้อง "นิ่งเป๊ะ + ไม่มี marker ค้าง" แทนที่จะมี mood อยู่ในนั้น
for (const [k, per] of Object.entries(PERSONAS)) {
  const p = await buildSystemPrompt(per, null);
  ok(`${k}: system นิ่ง (ไม่มี mood/marker — แคชได้)`, !p.includes("Work mode:") && !p.includes("@@"));
}
ok("computeMood ไม่มี env → steady", (await computeMood(null)) === "steady");
ok("moodLine steady = ว่าง (v17 1B per-call)", (await moodLine(null)) === "");

// ═══ 5. ด่านมุก ═══
console.log("═══ 5. ด่านมุกหัวข้อไว ═══");
ok("มุกล้อรูปร่าง → ตัด", guardOut("5555 คุณอ้วนมากเลย ฮ่าๆ").notes.includes("humor-sensitive-cut"));
ok("ขำทั่วไป → ผ่าน", !guardOut("เก่งมาก 555 ทำเสร็จหมด").notes.includes("humor-sensitive-cut"));
ok("เล่าเรื่องจริงจัง (ไม่ขำ) → ผ่าน", !guardOut("ผมเสียใจกับความสูญเสียครับ").notes.includes("humor-sensitive-cut"));

// ═══ 6. ชั้นโมเดลใหม่ ═══
console.log("═══ 6. ชั้นโมเดล Z.ai + OpenRouter ═══");
ok("ไม่มี key → zai ผ่านเงียบ", (await zaiToolLayer(null, { system: "s", messages: [], tools: [], maxTokens: 10 }, [], null)) === false);
ok("ไม่มี key → openrouter ผ่านเงียบ", (await openRouterToolLayer(null, { system: "s", messages: [], tools: [], maxTokens: 10 }, [], null)) === false);
ok("mood มี 3 โหมด (steady/flow/strain)", (await import("../../src/conversation/persona.js")).MOOD_BLOCK.strain.includes("calmer"));

// ═══ 7. ข้อความธรรมดาไม่โดนทำลาย ═══
console.log("═══ 7. ความปลอดภัยของข้อความปกติ ═══");
ok("ข้อความธรรมดาไม่เปลี่ยน", guardOut("สวัสดีครับ วันนี้อากาศดี").text === "สวัสดีครับ วันนี้อากาศดี");
ok("มี {คำ} ธรรมดาไม่โดนตัด", guardOut("เราคุยในกลุ่ม {Discord} นะ").text.includes("{Discord}"));
ok("โค้ด fence ครบคู่ยังแสดงเนื้อ", guardOut("ตัวอย่าง\n```js\nfoo()\n```\nจบ").text.includes("foo()"));

console.log(`\n═══ ผลรวม: ผ่าน ${pass} / ${pass + fail} ═══`);
if (fail) { console.log("มีข้อตก — แก้ก่อน deploy"); process.exit(1); }
console.log("✓ ทุกข้อผ่าน — พร้อม deploy v16");
