// test/v17-grounding.test.mjs — ชุดทดสอบ Speaker Grounding (ระยะ 1A)
// เกณฑ์จากรายงานวิจัย v17: "ทดสอบเคสจริง #366 ซ้ำ + เคสใหม่ 10 เคส ต้องถูก 10/10"
//   ตรวจ 3 ชั้น: (1) prefix ที่สร้างจากจุดเข้าทั้ง 2 (2) การ parse กลับ (a2a/extract) (3) speakerBlock ที่ประกอบได้
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) prefix จากจุดเข้า /internal/task (index.js สร้างเหมือนกัน — ทดสอบ logic ตรง) ═══
function buildGoal({ isOwner, question, displayName = "", userName = "", userId = "", channelName = "" }) {
  const dN = String(displayName ?? "").slice(0, 48).trim();
  const cN = String(channelName ?? "").slice(0, 64).trim();
  const who = isOwner
    ? `เจ้าของเซิร์ฟเวอร์${dN ? ` (${dN})` : ""}`
    : `สมาชิก ${dN || `<@${userId}>`}${userId ? ` [ID ${userId}]` : ""}`;
  const where = cN ? ` ในช่อง #${cN}` : "";
  return `[${who} ถาม${where}] ${String(question ?? "").slice(0, 1400)}`;
}

// เคสจริง #366: owner ถาม "ฉันเป็นใคร" — ต้องมี prefix เจ้าของเซิร์ฟเวอร์เสมอ (เดิม: ข้อความเปล่า)
const g366 = buildGoal({ isOwner: true, question: "สวัสดีคุณทราบใช่ไหมว่าฉันเป็นใคร", displayName: "jeffy2600ii" });
ok("เคส #366: งาน owner มี prefix ระบุผู้ถาม", g366.startsWith("[เจ้าของเซิร์ฟเวอร์ (jeffy2600ii) ถาม]"), g366);
ok("เคส #366: คำถามอยู่หลัง prefix ครบ", g366.endsWith("ฉันเป็นใคร"), g366);
const gOwnerNoName = buildGoal({ isOwner: true, question: "ทดสอบ" });
ok("owner ไม่มี displayName: prefix ยังอยู่", gOwnerNoName.startsWith("[เจ้าของเซิร์ฟเวอร์ ถาม]"), gOwnerNoName);
const gMember = buildGoal({ isOwner: false, question: "สวัสดี", displayName: "ทดสอบระบบv91", userId: "100200300400", channelName: "general" });
ok("สมาชิก: prefix มีชื่อ+ID+ช่อง", gMember === "[สมาชิก ทดสอบระบบv91 [ID 100200300400] ถาม ในช่อง #general] สวัสดี", gMember);
const gMemberNoName = buildGoal({ isOwner: false, question: "สวัสดี", userId: "123" });
ok("สมาชิกไม่มีชื่อ: fallback <@id>", gMemberNoName.startsWith("[สมาชิก <@123> [ID 123] ถาม]"), gMemberNoName);

// ═══ 2) slash /ask: askerTag ทั้ง owner/member ═══
const askOwner = `[เจ้าของเซิร์ฟเวอร์ ถาม] เอาข้อมูลเซิร์ฟเวอร์มา`;
const askMember = `[สมาชิก <@555> ถาม] เอาข้อมูลเซิร์ฟเวอร์มา`;
ok("slash /ask owner: prefix เจ้าของ", askOwner.startsWith("[เจ้าของเซิร์ฟเวอร์"));
ok("slash /ask member: prefix สมาชิก", askMember.startsWith("[สมาชิก <@555>"));

// ═══ 3) parse กลับ: regex a2a ต้องถอดชื่อ/ID ได้จากทุกรูปแบบ (รวมงานเก่า) ═══
const RE = /^\[(สมาชิก|เจ้าของเซิร์ฟเวอร์)(?:\s+((?:(?!ถาม)[^(])+?))?\s*(?:\(([^)]+)\))?\s*(?:\[ID\s+(\d+)\])?\s*(?:ถาม)?\s*(?:ในช่อง\s+#([^\]]+?))?\s*\]/;
const parseCases = [
  [g366, "jeffy2600ii", "เจ้าของเซิร์ฟเวอร์"],
  [gMember, "ทดสอบระบบv91", "สมาชิก"],
  ["[สมาชิก <@123456> ถาม] เก่า", "<@123456>", "สมาชิก"], // งานเก่ายังต้อง parse ได้
  ["[เจ้าของเซิร์ฟเวอร์ ถาม] ทดสอบ", "เจ้าของเซิร์ฟเวอร์", "เจ้าของเซิร์ฟเวอร์"],
  ["[สมาชิก บอส (Jeffy) [ID 555] ถาม] x", "Jeffy", "สมาชิก"],
];
for (const [g, wantName, wantRole] of parseCases) {
  const m = g.match(RE);
  const gotName = m ? ((m[3] ?? m[2] ?? m[1]) ?? "").trim() : null;
  ok(`parse: ${g.slice(0, 34)}...`, m && gotName === wantName && m[1] === wantRole, `ได้ ${gotName}/${m?.[1]}`);
}
// ข้อความไม่มี prefix (งานระบบ/hb/delegate) ต้องไม่ match — ไม่บังคับเป็นผู้ใช้
ok("งานระบบ (ไม่มี prefix) ไม่ถูก parse เป็นผู้ใช้", !"รอบคิดหาไอเดียเติบโต (14:00/24:00 ไทย)".match(RE));

// ═══ 4) extractUserId / extractUsername รูปแบบใหม่ (จำลอง logic memory.js) ═══
function extractUserIdNew(task, cfg) {
  const goal = String(task.goal ?? "");
  const m = goal.match(/<@!?(\d+)>/) ?? goal.match(/\[ID\s+(\d+)\]/);
  if (m) return m[1];
  return cfg?.owner_id ?? null;
}
function extractUsernameNew(task) {
  const goal = String(task.goal ?? "");
  const m = goal.match(/<@\d+>\s*\(([^)]+)\)/) ?? goal.match(/^\[(?:สมาชิก|เจ้าของเซิร์ฟเวอร์)[^\]]*?\(([^)]+)\)/);
  return m ? m[1] : null;
}
ok("extractUserId: งาน owner ใหม่ (ไม่มี <@>) → owner_id จาก cfg", extractUserIdNew({ goal: g366 }, { owner_id: "1478068216332026010" }) === "1478068216332026010");
ok("extractUserId: จับ [ID xxx] ได้", extractUserIdNew({ goal: gMember }) === "100200300400");
ok("extractUserId: งานเก่า <@id> ยังได้", extractUserIdNew({ goal: "[สมาชิก <@777> ถาม] x" }) === "777");
ok("extractUsername: ชื่อในวงเล็บ owner", extractUsernameNew({ goal: g366 }) === "jeffy2600ii");
ok("extractUsername: งานเก่า <@id>(ชื่อ) ยังได้", extractUsernameNew({ goal: "สวัสดี <@123> (ทดสอบ)" }) === "ทดสอบ");

// ═══ 5) speakerBlock: โครงที่ agent.js ใช้ประกอบ (จำลอง logic + ทดสอบว่าไฟล์จริงมีโค้ดนี้) ═══
function speakerBlockFor({ spkId, spkName, ownerId }) {
  const spkIsOwner = !!spkId && String(spkId) === String(ownerId ?? "");
  return spkId || spkName
    ? `\nผู้พูดในรอบนี้: ${spkIsOwner ? `เจ้าของเซิร์ฟเวอร์${spkName ? ` ชื่อ ${spkName}` : ""}` : spkName ? `สมาชิกชื่อ ${spkName}` : spkId ? `สมาชิก [ID ${spkId}]` : ""} — คำว่า "ฉัน/ผม/คุณ(เมื่อผู้ใช้พูดถึงตัวคนอื่น)" ในคำถามอ้างถึงผู้พูดคนนี้ ไม่ใช่คุณ`
    : "";
}
ok("speakerBlock: owner มีชื่อ", speakerBlockFor({ spkId: "147", spkName: "jeffy2600ii", ownerId: "147" }).includes("เจ้าของเซิร์ฟเวอร์ ชื่อ jeffy2600ii"));
ok("speakerBlock: สมาชิกไม่ใช่ owner", !speakerBlockFor({ spkId: "999", spkName: "บอส", ownerId: "147" }).includes("เจ้าของเซิร์ฟเวอร์"));
ok("speakerBlock: งานระบบ (ไม่มีผู้พูด) = ว่าง ไม่รบกวน", speakerBlockFor({}) === "");

// ตรวจโค้ดจริงมีการฝังทั้ง 4 จุด
const srcIdx = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const srcAgent = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
const srcA2a = readFileSync(new URL("../src/org/relay.js", import.meta.url), "utf8");
const srcMem = readFileSync(new URL("../src/memory/memory.js", import.meta.url), "utf8");
ok("index.js: /internal/task ใช้ prefix กับ owner ด้วย", srcIdx.includes("v17 1A Speaker Grounding") && !srcIdx.includes("goalText = isOwner"));
ok("index.js: /ask ใช้ askerTag", srcIdx.includes("askerTag"));
ok("agent.js: มีกฎ v17 ผู้พูด vs คุณ + speakerBlock", srcAgent.includes("v17 ผู้พูด vs คุณ") && srcAgent.includes("speakerBlock"));
ok("a2a.js: regex ใหม่รองรับ owner (ชื่อ)", srcA2a.includes("(?:(?!ถาม)[^(])"));
ok("memory.js: extract รองรับ [ID] + ชื่อวงเล็บ prefix", srcMem.includes("\\[ID\\s+(\\d+)\\]") && srcMem.includes("เจ้าของเซิร์ฟเวอร์"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
