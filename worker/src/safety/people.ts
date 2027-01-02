// safety/people.ts — v17 ระยะ 3D: สิทธิ์ทีมมนุษย์ 3 ชั้น (owner / staff / member)
// ตามรายงานวิจัย v17 ระยะ 3D: "ระบบไม่ได้สร้างเพื่อคนเดียว — อนาคตมีทีมมนุษย์"
//   · owner: ทำได้ทุกอย่าง (เดิม — ผ่าน cfg.owner_id)
//   · staff: มนุษย์ทีมงาน — ดูได้ทุกอย่าง + อนุมัติ/ยกเลิกคิวได้ (แต่แก้ config/ตั้งค่าระบบไม่ได้)
//   · member: สมาชิกทั่วไป (เดิม)
// การเพิ่ม staff: /setconfig staff_ids 111,222,333 (คั่นด้วยลูกน้ำ) — เจ้าของเป็นคนใส่เท่านั้น
// audit ตามผู้อนุมัติ: ทุกการ approve บันทึกชื่อ-ระดับผู้กด (ผ่าน lockPendingCard byName เดิม)
// v20.3e: ย้ายจาก .js เป็น TypeScript strict (ตรรกะเดิม 100% เพิ่มแค่ type)
import type { Env } from "../types/core.js";
import type { ConfigMap } from "../types/core.js";

export type PeopleLevel = "anon" | "owner" | "staff" | "member";

export interface Who {
  level: PeopleLevel;
  canView: boolean;
  canApprove: boolean;
  canConfig: boolean;
  label: string;
}

async function whoIs(_env: Env, userId: unknown, cfg?: ConfigMap | null): Promise<Who> {
  const uid = String(userId ?? "");
  if (!uid) return { level: "anon", canView: false, canApprove: false, canConfig: false, label: "ไม่รู้จัก" };
  if (uid === String(cfg?.owner_id ?? "")) {
    return { level: "owner", canView: true, canApprove: true, canConfig: true, label: "เจ้าของเซิร์ฟเวอร์" };
  }
  // staff_ids เก็บแบบ "111,222,333" (เหมือน defer_closed เดิม — ไม่ต้องสร้างตารางใหม่)
  const staffIds = String(cfg?.staff_ids ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (staffIds.includes(uid)) {
    return { level: "staff", canView: true, canApprove: true, canConfig: false, label: "ทีมงาน (staff)" };
  }
  return { level: "member", canView: false, canApprove: false, canConfig: false, label: "สมาชิก" };
}

// ประโยคปฏิเสธที่อธิบายเหตุผล (ไม่ใช่แค่ "ห้าม") — บอกวิธีขอสิทธิ์ด้วย
function denyMessage(who: Who, action: string): string {
  if (who.level === "staff") {
    return `⚙️ สิ่งนี้เฉพาะเจ้าของเซิร์ฟเวอร์ (staff ดูได้ทุกอย่างและอนุมัติคิวได้ แต่${action === "config" ? "แก้การตั้งค่าระบบ" : "ใช้คำสั่งนี้"}ไม่ได้) — ติดต่อเจ้าของให้ช่วยตั้งครับ`;
  }
  return "⚠️ สำหรับเจ้าของเซิร์ฟเวอร์เท่านั้น";
}

export { whoIs, denyMessage };
