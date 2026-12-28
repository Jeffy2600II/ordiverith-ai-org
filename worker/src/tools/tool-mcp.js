// tools/tool-mcp.js — v17 ระยะ 3A: MCP-compatible tool interface
// หลักการ (จากรายงานวิจัย v17 ส่วน 4 — Model Context Protocol):
//   "เสียบเครื่องมือภายนอก/เปลี่ยนแพลตฟอร์มได้โดยไม่แก้สมอง"
//   โครง TOOLS เดิมถูกใช้โดย loop/planner ต่อไปเหมือนเดิมทุกอย่าง — ไฟล์นี้คือ "ประตูมาตรฐาน"
//   ที่ห่อ TOOLS ให้พูดรูปแบบ MCP (tools/list + tools/call):
//     · list()   → [{ name, description, inputSchema }]  (MCP tools/list)
//     · call()   → { content: [{ type: "text", text }], isError } (MCP tools/call)
//   ประโยชน์ทันที: audit รูปแบบเดียวทุกเครื่องมือ + อนาคตเปลี่ยน provider ได้เพราะสมองเรียกผ่านชั้นนี้
//   หมายเหตุ: execTool จริงยังผ่าน gate-action (ด่านความปลอดภัย) เหมือนเดิมทุกประการ — interface ไม่ข้ามด่าน

import { TOOLS, toolsFor, schemaToolsFor } from "./tools.js";

// tools/list — รายการเครื่องมือพร้อม schema (คงที่ต่อ role+trusted → ไม่ทำลายแคช)
function list({ role = "ceo", trusted = true, coreOnly = false } = {}) {
  const entries = coreOnly ? schemaToolsFor(role, { trusted }) : toolsFor(role, { trusted });
  return entries.map(([name, t]) => ({
    name,
    description: String(t.desc ?? ""),
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(t.args ?? {}).map(([k, v]) => [k, { type: "string", description: String(v) }])
      ),
      required: Object.keys(t.args ?? {}).filter((k) => !/ถ้ามี/.test(String(t.args[k])) && t.args[k] !== "true/false"),
    },
    annotations: {
      // MCP annotations: บอกความเสี่ยงแบบมาตรฐาน — destructive = ถอนไม่ได้ (delete/kick/ban)
      destructive: t.risk === "high",
      readOnly: t.risk === "low" && /ดู|ตรวจ|ค้น|รายชื่อ|สถิติ/.test(String(t.desc ?? "")),
      // idempotentCommand: v17 — สั่งซ้ำได้ปลอดภัย (อ่านอย่างเดียว)
    },
    _risk: t.risk, // ข้อมูลภายใน (ไม่ใช่ส่วนของ MCP — ใช้ต่อในระบบ)
  }));
}

// tools/call — เรียกผ่าน guardedExec (ด่าน gate-action + quota + ทุก guard เดิม)
//   ต้องส่ง exec มาเอง (dependency injection — ไฟล์นี้ไม่ import ตรงถึง loop กัน circular):
//     exec = async ({ role, name, args, goal, task, requester }) => ผลของเครื่องมือ
async function call({ exec, role = "ceo", name, args = {}, goal = "", task = null, requester = null }) {
  const t = TOOLS[name];
  if (!t) {
    // รูปแบบ MCP: เครื่องมือไม่มี = isError พร้อมรายชื่อที่ใกล้เคียง (ช่วย client แก้เองได้)
    const near = Object.keys(TOOLS).filter((k) => k.includes(String(name).split("_")[0] ?? "")).slice(0, 5);
    return { content: [{ type: "text", text: `ไม่มีเครื่องมือชื่อ "${name}"${near.length ? ` — เครื่องมือที่ใกล้เคียง: ${near.join(", ")}` : ""}` }], isError: true };
  }
  try {
    const result = await exec({ role, name, args, goal, task, requester });
    return { content: [{ type: "text", text: String(result ?? "") }], isError: false };
  } catch (err) {
    // MCP: error ของเครื่องมือไม่ใช่ crash — คืน isError ให้ caller (โมเดล) อ่านแล้วแก้ทางเองได้
    return { content: [{ type: "text", text: `เครื่องมือ ${name} ทำงานไม่สำเร็จ: ${String(err.message ?? err).slice(0, 400)}` }], isError: true };
  }
}

export { list, call, TOOLS };
