// worker/src/ops/contracts.ts — v20 Phase 1: สัญญาความสามารถของเครื่องมือ (capability contracts)
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v20 ข้อ 6.3 + Anthropic "Writing tools for agents" [3]):
//   ย้ายความถูกต้องออกจาก prompt มาอยู่ในโค้ดที่ตรวจได้ —
//   · ทุกเครื่องมือหลักมีสัญญา: required/type/maxLength ของ argument + scope + idempotency
//   · ผิดสัญญา = ข้อความ error ที่ "บอกวิธีแก้" ไม่ใช่รหัสดิบ (แนวทาง Anthropic)
//   · validation คือ schema-lite (ไม่พึ่ง JSON Schema ไลบรารี — ทำงานบน Worker ได้เบา ๆ)
import type { Env } from "../types/core.js";

export type ArgType = "string" | "number" | "boolean" | "object" | "array";

export interface ArgSpec {
  type?: ArgType;          // default "string"
  required?: boolean;
  maxLen?: number;         // ความยาวสูงสุด (string) หรือจำนวนสมาชิก (array)
  minLen?: number;
  enumVals?: string[];     // ค่าที่ยอมรับ
  label?: string;          // ชื่ออ่านง่ายสำหรับข้อความ error
}

export interface ToolContract {
  version: string;
  requiredScope: string;   // เช่น "discord:channels:write" — policy engine ใช้ตรวจ
  idempotency: "natural" | "guarded" | "none";
  args: Record<string, ArgSpec>;
}

// ─── สัญญาของเครื่องมือหลัก 16 ตัว (ชุด core schema ที่โมเดลเห็น) ───
export const TOOL_CONTRACTS: Record<string, ToolContract> = {
  discord_send_message: {
    version: "1",
    // v20.1c: scope แยกเป็น messages:write (ทุกตำแหน่ง) — เดิมชาร์ channels:write ทำให้ CMO โพสต์ไม่ได้ (tool.roles ให้แต่ policy บล็อก)
    requiredScope: "discord:messages:write",
    idempotency: "none", // การพิมพ์ซ้ำไม่อันตราย + มีกันโพสต์ซ้ำในช่องผู้ใช้อยู่แล้ว
    args: {
      channel: { required: true, minLen: 1, maxLen: 100, label: "ช่องปลายทาง (id หรือชื่อ)" },
      content: { required: true, minLen: 1, maxLen: 1900, label: "ข้อความ" },
    },
  },
  dm_user: {
    version: "1",
    requiredScope: "discord:members:dm",
    idempotency: "none",
    args: {
      user_id: { required: true, minLen: 1, maxLen: 100, label: "รหัสสมาชิก / \"owner\" / ชื่อสมาชิก" },
      message: { required: true, minLen: 1, maxLen: 1900, label: "ข้อความภาษาไทย" },
    },
  },
  discord_list_channels: {
    version: "1",
    requiredScope: "discord:channels:read",
    idempotency: "natural",
    args: { query: { maxLen: 100, label: "คำกรองชื่อช่อง" } },
  },
  discord_overview: {
    version: "1",
    requiredScope: "discord:guild:read",
    idempotency: "natural",
    args: {},
  },
  discord_set_permissions: {
    version: "1",
    // v20.1c: scope แยกเป็น permissions:write — สิทธิ์ช่องเป็นความสามารถต่างจากการสร้าง/แก้ช่อง (CEO/CHRO จัดการพนักงาน, CMO ไม่ต้องมี)
    requiredScope: "discord:permissions:write",
    idempotency: "natural", // ตั้งค่าชุดเดิมซ้ำ = ผลเดิม
    args: {
      channel: { required: true, minLen: 1, maxLen: 100, label: "ช่องเป้าหมาย (id หรือชื่อ)" },
      copy_from: { maxLen: 100, label: "ช่องต้นแบบที่จะคัดลอกสิทธิ์" },
      overwrites: { type: "array", maxLen: 50, label: "รายการสิทธิ์ JSON array" },
      mode: { enumVals: ["replace", "merge"], label: "โหมด (replace=ทับทั้งชุด, merge=รวมกับของเดิม)" },
    },
  },
  discord_api: {
    version: "1",
    requiredScope: "discord:api:general",
    idempotency: "none", // ประตูสากล — ตรวจต่อ endpoint ไม่ได้ในระดับนี้
    args: {
      method: { required: true, enumVals: ["GET", "POST", "PATCH", "PUT", "DELETE"], label: "HTTP method" },
      path: { required: true, minLen: 1, maxLen: 300, label: "path เช่น /channels/{id}/messages" },
      body: { maxLen: 4000, label: "JSON object ของคำขอ" },
      reason: { maxLen: 400, label: "เหตุผล (แนบ audit log)" },
    },
  },
  note_write: {
    version: "1",
    requiredScope: "memory:write",
    idempotency: "natural",
    args: {
      key: { required: true, minLen: 1, maxLen: 80, label: "หัวข้อสั้น ๆ" },
      value: { required: true, minLen: 1, maxLen: 1500, label: "เนื้อหาที่ต้องจำ" },
      shared: { type: "boolean", label: "true = ให้ทั้งทีมใช้ร่วม" },
    },
  },
  memory_search: {
    version: "1",
    // v20.3c: arg ชื่อ "query" ให้ตรง schema ที่โมเดลเห็น + needArg ของ run() (เดิมเขียน "q"
    // ทำให้โมเดลส่ง query ถูกตาม schema แต่โดน contract ปฏิเสธทุกครั้ง จน breaker ปิดเครื่องมือ — เคสจริง 2 ม.ค. 2027)
    requiredScope: "memory:read",
    idempotency: "natural",
    args: { query: { required: true, minLen: 1, maxLen: 200, label: "คำค้น" } },
  },
  delegate: {
    version: "1",
    requiredScope: "org:delegate",
    idempotency: "none",
    args: {
      role: { required: true, enumVals: ["ceo", "coo", "cto", "cmo", "chro"], label: "ตำแหน่งผู้รับงาน" },
      goal: { required: true, minLen: 1, maxLen: 1200, label: "โจทย์งานที่มอบ" },
    },
  },
  ask_colleague: {
    version: "1",
    requiredScope: "org:colleague",
    idempotency: "none",
    args: {
      role: { required: true, enumVals: ["ceo", "coo", "cto", "cmo", "chro"], label: "ตำแหน่งที่จะถาม" },
      question: { required: true, minLen: 1, maxLen: 1200, label: "คำถามพร้อมบริบท" },
    },
  },
  message_colleague: {
    version: "1",
    requiredScope: "org:colleague",
    idempotency: "none",
    args: {
      role: { required: true, enumVals: ["ceo", "coo", "cto", "cmo", "chro"], label: "ตำแหน่งผู้รับข้อความ" },
      message: { required: true, minLen: 1, maxLen: 1500, label: "ข้อความ" },
    },
  },
  propose_initiative: {
    version: "1",
    requiredScope: "org:initiative:write",
    idempotency: "guarded", // กันเสนอโครงการเดิมซ้ำ (เคย fail 14 ครั้ง — ส่วนใหญ่เกณฑ์ไม่ผ่านแล้ว retry ซ้ำ)
    args: {
      title: { required: true, minLen: 4, maxLen: 120, label: "ชื่อโครงการ (ชัดเจน เฉพาะเจาะจง)" },
      objective: { required: true, minLen: 10, maxLen: 1000, label: "เป้าหมาย: ทำไมต้องทำ คาดหวังผลอะไร (อิงข้อมูลจริง)" },
      plan: { maxLen: 1000, label: "งานย่อย 1 บรรทัดต่อชิ้น รูปแบบ 'ตำแหน่ง: งาน'" },
    },
  },
  initiative_list: {
    version: "1",
    requiredScope: "org:initiative:read",
    idempotency: "natural",
    args: { status: { enumVals: ["proposed", "active", "paused", "done", "dropped"], label: "สถานะที่จะกรอง" } },
  },
  initiative_update: {
    version: "1",
    requiredScope: "org:initiative:write",
    idempotency: "natural",
    args: {
      id: { type: "number", required: true, label: "เลขโครงการ" },
      status: { enumVals: ["proposed", "active", "paused", "done", "dropped"], label: "สถานะใหม่" },
      result: { maxLen: 800, label: "สรุปผล (จำเป็นเมื่อปิดโครงการ)" },
    },
  },
  contact_owner: {
    version: "1",
    requiredScope: "org:owner:contact",
    idempotency: "none",
    args: {
      message: { required: true, minLen: 1, maxLen: 1500, label: "ข้อความถึง owner" },
      card: { type: "boolean", label: "true = ส่งเป็นหน้าต่างมีปุ่ม" },
      title: { maxLen: 120, label: "หัวข้อการ์ด" },
    },
  },
  discord_create_channel: {
    version: "1",
    requiredScope: "discord:channels:write",
    idempotency: "guarded", // กันสร้างช่องซ้ำจาก retry ของโมเดล
    args: {
      name: { required: true, minLen: 1, maxLen: 90, label: "ชื่อช่อง" },
      type: { enumVals: ["text", "voice", "category", "announcement", "forum"], label: "ชนิดช่อง" },
      parent_id: { maxLen: 25, label: "id หมวด" },
      topic: { maxLen: 1000, label: "หัวข้อช่อง" },
      private: { type: "boolean", label: "true = ช่องส่วนตัวทีมงาน" },
    },
  },
};

export interface ValidationResult { ok: boolean; errors: string[] }

const typeOk = (v: unknown, t: ArgType): boolean => {
  switch (t) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" || (typeof v === "string" && v !== "" && !Number.isNaN(Number(v)));
    case "boolean": return typeof v === "boolean" || v === "true" || v === "false";
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
    case "array": return Array.isArray(v) || (typeof v === "string" && v.trim().startsWith("["));
    default: return true;
  }
};

/** ตรวจ args ตามสัญญา — คืนข้อความที่บอกวิธีแก้ (ไม่ใช่รหัสดิบ) */
export function validateToolArgs(name: string, args: unknown): ValidationResult {
  const c = TOOL_CONTRACTS[name];
  if (!c) return { ok: true, errors: [] }; // ไม่มีสัญญา = เครื่องมือ extended ตรวจตามของเดิม
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const errors: string[] = [];
  for (const [k, spec] of Object.entries(c.args)) {
    const v = a[k];
    const label = spec.label ?? k;
    // v20.1b: ถือว่า string ที่มีแต่ช่องว่าง = ไม่มีค่า (เคสจริง: content=" " ลอดไป Discord แล้วโดน 400)
    const isBlank = typeof v === "string" && v.trim() === "";
    const has = v !== undefined && v !== null && v !== "" && !isBlank;
    if (spec.required && !has) {
      errors.push(`ขาด argument "${k}" (${label}) — ใส่ให้ครบก่อนเรียกใหม่`);
      continue;
    }
    if (!has) continue;
    if (spec.type && !typeOk(v, spec.type)) {
      errors.push(`"${k}" ต้องเป็น ${spec.type === "array" ? "array (หรือ JSON string ของ array)" : spec.type} — ได้รับ ${typeof v}`);
      continue;
    }
    if (spec.enumVals && !spec.enumVals.includes(String(v))) {
      errors.push(`"${k}" ต้องเป็นหนึ่งใน: ${spec.enumVals.join(" | ")} — ได้รับ "${String(v).slice(0, 40)}"`);
      continue;
    }
    const s = typeof v === "string" ? v : Array.isArray(v) ? JSON.stringify(v) : String(v);
    const eff = typeof v === "string" ? v.trim() : s; // วัดความยาวจากค่าหลังตัดช่องว่าง
    if (spec.minLen && eff.length < spec.minLen) {
      errors.push(`"${k}" (${label}) สั้นเกินไป — ต้องยาวอย่างน้อย ${spec.minLen} ตัวอักษร (ตอนนี้ ${s.length})`);
    }
    if (spec.maxLen && s.length > spec.maxLen) { // วัด maxLen จากค่าดิบ (ส่งต่อจริง)
      errors.push(`"${k}" (${label}) ยาวเกิน ${spec.maxLen} ตัวอักษร (ตอนนี้ ${s.length}) — ย่อให้เหลือใจความสำคัญ`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** scope ที่ role หนึ่งได้รับ (แผนที่ scope → roles ที่มีสิทธิ์)
 *  v20.1c: หลักการ — policy scope ต้อง "ไม่เข้มกว่า" tool.roles ของเครื่องมือที่อ้าง scope นั้น
 *  (แก้ bug จริง: เดิม discord_send_message ชาร์ scope channels:write ที่ไม่มี cmo
 *   ทำให้ CMO โพสต์ข้อความไม่ได้ตั้งแต่ v20.1 แม้ tool.roles จะอนุญาตทุกตำแหน่ง) */
const SCOPE_ROLES: Record<string, string[]> = {
  "discord:channels:read": ["ceo", "coo", "cto", "cmo", "chro"],
  // สร้าง/แก้ช่อง: tool.roles ของ create=[ceo,coo,cto,cmo] edit=[ceo,coo,cto] → scope = ยูเนียน
  "discord:channels:write": ["ceo", "coo", "cto", "cmo"],
  // ตั้งสิทธิ์ช่อง: tool.roles ของ set_permissions=[ceo,coo,cto,chro]
  "discord:permissions:write": ["ceo", "coo", "cto", "chro"],
  // โพสต์ข้อความ: tool.roles = ทุกตำแหน่ง
  "discord:messages:write": ["ceo", "coo", "cto", "cmo", "chro"],
  "discord:guild:read": ["ceo", "coo", "cto", "cmo", "chro"],
  "discord:members:dm": ["ceo", "coo", "cto", "cmo", "chro"],
  "discord:api:general": ["ceo", "coo", "cto", "cmo", "chro"],
  "memory:read": ["ceo", "coo", "cto", "cmo", "chro"],
  "memory:write": ["ceo", "coo", "cto", "cmo", "chro"],
  "org:delegate": ["ceo", "coo", "cto", "cmo", "chro"],
  "org:colleague": ["ceo", "coo", "cto", "cmo", "chro"],
  "org:initiative:read": ["ceo", "coo", "cto", "cmo", "chro"],
  "org:initiative:write": ["ceo", "coo", "cto", "cmo", "chro"],
  "org:owner:contact": ["ceo", "coo", "cto", "cmo", "chro"],
};

export function scopeAllows(role: string, scope: string): boolean {
  const allowed = SCOPE_ROLES[scope];
  if (!allowed) return true; // scope ไม่มีในแผนที่ = ไม่จำกัดเพิ่ม (ใช้ tool.roles เดิมเป็นหลัก)
  return allowed.includes(role);
}

export function contractOf(name: string): ToolContract | null {
  return TOOL_CONTRACTS[name] ?? null;
}
