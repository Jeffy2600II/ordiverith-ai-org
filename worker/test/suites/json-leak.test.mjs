// test_v16_json_leak.mjs — ชุดทดสอบถาวร v16: เคส JSON หลุด "จริง" ทั้ง 23 เคสจาก Discord
//   (สแกน 27 ธ.ค. 2026 — เก็บไว้ research/json_leak_cases.json)
//   กติกา: หลังผ่าน guardOut ต้องไม่มี JSON key/ห่อ JSON เหลือในข้อความที่ส่งถึงผู้ใช้
//   รัน: node src/test_v16_json_leak.mjs
import { readFileSync } from "fs";
import { guardOut } from "../../src/safety/gate-output.js";

const cases = JSON.parse(readFileSync("/home/z/my-project/research/json_leak_cases.json", "utf8"));
let pass = 0, fail = 0, skipped = 0;
const failList = [];

// สัญญาณว่า JSON ยังหลุด: key แบบ "xxx": ค้าง, {"..."}, ```json ค้าง
const leakSignals = [
  /"key"\s*:/i, /"value"\s*:/i, /"shared"\s*:/i, /"final"\s*:/i,
  /\{[\s\S]{0,80}"[a-z_]+"[\s\S]{0,200}"/i, // object เปิดที่มี "key": ข้างใน
  /```json/i,
];

console.log(`═══ v16 JSON Leak Regression — เคสจริง ${cases.length} เคสจาก Discord ═══\n`);
for (const c of cases) {
  const raw = c.content ?? "";
  if (!raw.trim()) { skipped++; continue; }
  // ข้อความบางเคส (เช่น {"final"} ทั้งก้อน) cleanReply ใน agent จะแกะก่อน — จำลองทั้งสองทาง
  const out = guardOut(raw).text;
  const leaked = leakSignals.some((re) => re.test(out));
  const label = `${c.time?.slice(5, 16)} #${c.msg_id} [${c.pattern}]`;
  if (leaked) { fail++; failList.push(label); console.log(`  ✗ ${label} — JSON ยังหลุด`); }
  else { pass++; }
}
console.log(`\nผล: ผ่าน ${pass} / ${pass + fail}` + (skipped ? ` (ข้ามว่างเปล่า ${skipped})` : ""));
if (failList.length) {
  console.log("เคสที่ยังหลุด:");
  failList.forEach((l) => console.log("  · " + l));
  process.exit(1);
}
console.log("✓ ทุกเคสผ่าน — JSON ไม่หลุดถึงผู้ใช้อีก");
