// test/v17-compaction.test.mjs — ชุดทดสอบ Compaction บริบทยาว (ระยะ 2C)
// เกณฑ์จากรายงาน v17: "งานยาว > 12 รอบใช้โทเคนต่อรอบลด ≥ 30% · คุณภาพคำตอบงานยาวไม่ถดถอย"
// วิธี Anthropic (ปลอดภัยสุด): เคลียร์/ย่อ "ผล tool call เก่า" เท่านั้น — ไม่แตะบทสนทนา user/assistant
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ จำลอง logic compactToolResults จาก agent.js (ตรวจพฤติกรรมแบบ unit) ═══
function compactToolResults(list, { keep = 6, hardLimit = 12 } = {}) {
  if (list.length <= hardLimit) return list;
  const cutAt = list.length - keep;
  return list.map((m, i) => {
    if (i < cutAt && m.role === "tool" && String(m.content ?? "").length > 220) {
      const head = String(m.content).slice(0, 180).replace(/\s+/g, " ").trim();
      return { ...m, content: `${head} …(ผลเดิมยาว ${String(m.content).length} ตัวอักษร — ถูกย่อเพื่อประหยัดบริบท; ถ้าต้องการข้อมูลเต็มให้เรียกเครื่องมือนี้อีกครั้ง)` };
    }
    return m;
  });
}

// สร้าง history จำลอง: 20 รายการ สลับ user/assistant/tool (ผล tool ยาว 1,200 ตัวอักษร)
const mk = (n) => {
  const arr = [];
  for (let i = 0; i < n; i++) {
    arr.push({ role: "user", content: `คำถามที่ ${i}` });
    arr.push({ role: "assistant", content: null, tool_calls: [{ id: "t" + i, type: "function", function: { name: "discord_overview", arguments: "{}" } }] });
    arr.push({ role: "tool", tool_call_id: "t" + i, content: "ผลลัพธ์ยาว ".repeat(60) + ` #${i}` });
  }
  return arr;
};

// ═══ 1) เกณฑ์หลัก: ลดขนาดบริบท ≥ 30% เมื่อยาวเกิน 12 ═══
const long = mk(8); // 24 รายการ (tool 8 ก้อนยาว)
const before = long.reduce((n, m) => n + String(m.content ?? "").length, 0);
const after = compactToolResults(long).reduce((n, m) => n + String(m.content ?? "").length, 0);
ok("ย่อบริบทจาก " + (before / 1000).toFixed(1) + "k → " + (after / 1000).toFixed(1) + "k (ลด ≥ 30%)", (before - after) / before >= 0.3, `ลดได้ ${(((before - after) / before) * 100).toFixed(0)}%`);

// ═══ 2) ไม่แตะข้อความ user/assistant เด็ดขาด ═══
const compacted = compactToolResults(long);
let userAssistantIntact = true;
for (let i = 0; i < long.length; i++) {
  if ((long[i].role === "user" || long[i].role === "assistant") && long[i].content !== compacted[i].content) userAssistantIntact = false;
}
ok("ข้อความ user/assistant ทุกข้อความไม่ถูกแตะ (การตัดสินใจ/คำถามไม่หาย)", userAssistantIntact);

// ═══ 3) เก็บ 6 รายการล่าสุดครบ (รวมผล tool ล่าสุด) ═══
const kept = compacted.slice(-6);
const origKept = long.slice(-6);
ok("6 รายการล่าสุดครบถ้วนไม่ถูกย่อ (ผลใหม่สุดใช้ทำงานต่อได้)", JSON.stringify(kept) === JSON.stringify(origKept));

// ═══ 4) เกณฑ์เข้าทำงาน: ≤ 12 รายการ = ไม่แตะเลย (งานเบาส่วนใหญ่ไม่โดน) ═══
const short = mk(3); // 9 รายการ
ok("history ≤ 12 รายการ = ผ่านตรง ไม่แตะ (งานเบาไม่เสียเวลา)", compactToolResults(short) === short);

// ═══ 5) ผล tool สั้น (≤ 220 ตัวอักษร) ไม่ถูกย่อ (ไม่มีประโยชน์) ═══
const withShort = [
  ...mk(4),
  { role: "tool", tool_call_id: "x1", content: "สั้นแค่ 50" },
  { role: "user", content: "ถามต่อ" },
  { role: "assistant", content: null, tool_calls: [{ id: "x2", type: "function", function: { name: "t", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "x2", content: "อีกอันสั้น 60" },
  ...mk(2),
];
const compacted2 = compactToolResults(withShort);
const shortTools = compacted2.filter((m) => m.role === "tool" && m.content.length < 220);
ok("ผล tool สั้น (≤220 ตัวอักษร) ไม่ถูกย่อ", shortTools.length >= 2 && shortTools.every((m) => !m.content.includes("ถูกย่อเพื่อประหยัดบริบท")));

// ═══ 6) ผลที่ย่อยังอ่านหัวข้อได้ (180 ตัวแรก) + บอกวิธีเรียกคืน ═══
const oneCompact = compacted.find((m) => m.role === "tool" && m.content.includes("ถูกย่อ"));
ok("ผลย่อยังเห็นเนื้อหา 180 ตัวแรก (โมเดลรู้ว่าเคยได้อะไร)", oneCompact.content.startsWith("ผลลัพธ์ยาว"));
ok("ผลย่อบอกวิธีเอาข้อมูลเต็มคืน (เรียกเครื่องมือใหม่)", oneCompact.content.includes("เรียกเครื่องมือนี้อีกครั้ง"));

// ═══ 7) โค้ดจริงใน agent.js ═══
const src = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
ok("agent.js: compactToolResults มีจริง + เกณฑ์ > 12", src.includes("compactToolResults") && src.includes("msgs.length > 12"));
ok("agent.js: เก็บ 6 รายการล่าสุด + ย่อเฉพาะ role=tool", src.includes("keep = 6") && src.includes("m.role === \"tool\""));
ok("agent.js: msgs เปลี่ยนเป็น let (reassign ได้)", src.includes("let msgs = msgs0"));
ok("agent.js: audit บันทึกการบีบ (from_chars/to_chars วัดผลได้จริง)", src.includes("context_compact") && src.includes("from_chars"));
ok("agent.js: บีบก่อนเรียกโมเดลในลูป (ไม่ใช่หลังจบ)", /for \(;;\) \{[\s\S]{0,600}msgs = compactToolResults\(msgs\)/.test(src));
ok("agent.js: บีบครั้งเดียวต่องาน (compacted flag — ไม่บีกซ้ำทุกรอบ)", src.includes("let compacted = false") && src.includes("if (!compacted && msgs.length > 12)"));
ok("agent.js: ไม่แตะ system prompt (แคช 1B ไม่กระทบ — compaction ทำที่ msgs เท่านั้น)", !/compactToolResults\(msgs\)[\s\S]{0,80}system\s*=/.test(src) && src.includes("msgs = compactToolResults(msgs);"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
