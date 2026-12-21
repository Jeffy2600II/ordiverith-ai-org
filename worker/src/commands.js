// worker/src/commands.js — slash commands (v5: เพิ่ม /initiatives ดูโครงการบริษัทขับเคลื่อนตัวเอง)
const COMMANDS_VERSION = "v5";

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
];

export { COMMANDS, COMMANDS_VERSION, ROLES };
