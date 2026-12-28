// test_v14_patterns.mjs — ทดสอบ Static Answerer patterns (whitelist แคบ กัน false positive)
const P_TASKSTAT = /(?:สถิติ|สรุป).{0,15}(?:งาน|การทำงาน).{0,20}(?:วันนี้|เมื่อวาน|ทั้งหมด|ล่าสุด|ช่วง|สัปดาห์)/i;
const P_PENDING = /(?:งาน|อะไร).{0,10}(?:ค้าง|ค้างอยู่|ที่ยังไม่เสร็จ|รออยู่|รออนุมัติ)/i;
const P_SYSHEALTH = /(?:สถานะ|เช็ค|เช็ค|ตรวจ).{0,10}(?:ระบบ|เซิร์ฟเวอร์|ระบบทั้งหมด)/i;
const cases = [
  ["สถิติงานวันนี้เป็นยังไงบ้าง", P_TASKSTAT, true],
  ["ขอสรุปการทำงานล่าสุดหน่อย", P_TASKSTAT, true],
  ["มีงานอะไรค้างอยู่ไหม", P_PENDING, true],
  ["อะไรที่ยังไม่เสร็จบ้าง", P_PENDING, true],
  ["เช็คสถานะระบบหน่อย", P_SYSHEALTH, true],
  ["สถานะระบบเป็นไง", P_SYSHEALTH, true],
  ["ช่วยวางแผนกิจกรรมให้หน่อย พวกเราจะทำ referral challenge ใหม่", P_TASKSTAT, false],
  ["สร้างช่องใหม่ชื่อ marketing", P_PENDING, false],
  ["ความเห็นเรื่องงบประมาณไง", P_SYSHEALTH, false],
  ["เขียนโพสต์ประชาสัมพันธ์ 300 คำเรื่องงานอีเวนต์วันนี้", P_TASKSTAT, false],
  ["สรุปการประชุมเมื่อวานเป็นไงบ้าง", P_TASKSTAT, false], // ถามเรื่องประชุม ไม่ใช่สถิติงาน — ให้โมเดลตอบ
];
let pass = 0;
for (const [t, p, expect] of cases) {
  const r = p.test(t);
  const ok = r === expect;
  if (ok) pass++;
  console.log(ok ? "PASS" : "FAIL", JSON.stringify(t.slice(0, 45)), "got=" + r, "want=" + expect);
}
console.log(pass + "/" + cases.length, "ผ่าน");
if (pass !== cases.length) process.exit(1);
