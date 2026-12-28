// worker/src/commands.js — slash commands (v5: เพิ่ม /initiatives ดูโครงการบริษัทขับเคลื่อนตัวเอง)
const COMMANDS_VERSION = "v6"; // v6: +/v12 ควบคุมเลน Autonomous

const ROLES = [
  { name: "ceo", value: "ceo" },
  { name: "coo", value: "coo" },
  { name: "cto", value: "cto" },
  { name: "cmo", value: "cmo" },
  { name: "chro", value: "chro" },
];

const COMMANDS = [
  {
    name: "ask",
    description: "ถาม/สั่งงานทีมผู้บริหาร AI ของ ORDIVERITH",
    options: [
      { name: "question", description: "คำถามหรืองานที่ต้องการ", type: 3, required: true },
      { name: "role", description: "เลือกตำแหน่ง (ค่าเริ่มต้น: CEO)", type: 3, required: false, choices: ROLES.map((r) => ({ name: r.name.toUpperCase(), value: r.value })) },
    ],
  },
  { name: "briefing", description: "📋 ดูสรุปคำถาม/กิจกรรมล่าสุด 7 วัน" },
  { name: "status", description: "🟢 ตรวจสถานะระบบ AI C-Suite" },
  { name: "actions", description: "⏳ ดูรายการงานเสี่ยงสูงที่รออนุมัติ (owner)" },
  { name: "meetings", description: "📋 ดูผลการประชุมล่าสุดของทีม AI" },
  { name: "initiatives", description: "🗂️ ดูโครงการทั้งหมดของบริษัท AI (เสนอ→เดินหน้า→เสร็จ)" },
  { name: "veto", description: "🛑 ยกเลิกรายการที่รออนุมัติ (owner)", options: [{ name: "id", description: "หมายเลขรายการ", type: 4, required: true }] },
  { name: "approve", description: "✅ อนุมัติรายการในคิวให้ทำทันที (owner)", options: [{ name: "id", description: "หมายเลขรายการ", type: 4, required: true }] },
  {
    name: "v12",
    description: "🤖 เลน Autonomous v12 — พนักงาน AI ที่ทำงานจริง (owner)",
    options: [
      { name: "status", description: "ดูสถานะเลน v12 (งบ คิว WIP กะ)", type: 1, required: false },
      { name: "on", description: "เปิดเลน v12 (ระบบเดิมยังเดินคู่)", type: 1, required: false },
      { name: "off", description: "ปิดเลน v12 (กลับระบบเดิมล้วน)", type: 1, required: false },
      {
        name: "job", description: "สร้างงาน v12 พร้อมเงื่อนไขความสำเร็จ", type: 1, required: false,
        options: [
          { name: "role", description: "ตำแหน่งที่รับผิดชอบ", type: 3, required: true, choices: ROLES.map((r) => ({ name: r.name.toUpperCase(), value: r.value })) },
          { name: "goal", description: "โจทย์งาน", type: 3, required: true },
          { name: "done", description: "จบแบบไหนถึงนับว่าจบ (done-condition)", type: 3, required: true },
        ],
      },
      { name: "simulate", description: "🧪 จำลองสถานการณ์ทดสอบ", type: 1, required: false, options: [{ name: "what", description: "สถานการณ์", type: 3, required: true, choices: [{ name: "โควตาหมด→กลับมาเอง", value: "quota-out" }] }] },
      { name: "rules", description: "ดูกฎเหล็กของ v12 (deny list + state machine)", type: 1, required: false },
    ],
  },
];

export { COMMANDS, COMMANDS_VERSION, ROLES };
