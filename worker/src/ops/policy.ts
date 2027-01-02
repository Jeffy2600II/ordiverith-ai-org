// worker/src/ops/policy.ts — v20 Phase 1: policy engine (scope + idempotency guard)
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v20 ข้อ 6.3/6.8 + OWASP LLM06 "complete mediation"):
//   ตรวจสิทธิ์และความซ้ำซ้อน "ก่อน" เรียกเครื่องมือจริงในที่เดียว — ไม่กระจายใน prompt
//   · scope: สัญญาของเครื่องมือระบุ requiredScope → policy ตรวจว่า role ได้รับ scope นั้น
//   · idempotency guard: เครื่องมือที่ระบุ idempotency="guarded" (สร้างช่อง/เสนอโครงการ)
//     ห้ามทำซ้ำภายในหน้าต่างเวลา — กันโมเดล retry แล้วสร้างของเดิมสองชิ้น
import { getConfig, setConfig } from "../data/store.ts";
import { contractOf, scopeAllows } from "./contracts.ts";
import type { Env } from "../types/core.js";

const GUARD_WINDOW_MS = 5 * 60e3; // 5 นาที — พอสำหรับ retry ของโมเดล
const GUARD_KEY = "policy_guard_v1";

export interface PolicyDecision {
  pass: boolean;
  reason?: string;        // เหตุผลเมื่อไม่ผ่าน (ใช้เป็นข้อความ error ตรง ๆ)
  guardKey?: string;      // key ที่ใช้ปลดล็อกเมื่อทำสำเร็จ
}

function deriveGuardKey(name: string, args: Record<string, unknown>): string {
  // key ของ "สิ่งที่กำลังจะถูกสร้าง" — ใช้เฉพาะ argument ที่กำหนดตัวตน (name/title)
  const ident = String(args.name ?? args.title ?? args.objective ?? "");
  return `${name}:${ident.slice(0, 120)}`;
}

/** ตรวจนโยบายก่อนเรียกเครื่องมือ: scope + idempotency guard */
export async function checkPolicy(env: Env, role: string, name: string, args: unknown): Promise<PolicyDecision> {
  const c = contractOf(name);
  if (!c) return { pass: true }; // เครื่องมือไม่มีสัญญา = ใช้เส้นทางเดิม (tool.roles + risk)

  // 1) scope — role นี้ได้รับ scope ของเครื่องมือนี้หรือไม่
  if (!scopeAllows(role, c.requiredScope)) {
    return { pass: false, reason: `นโยบาย: ตำแหน่ง ${role.toUpperCase()} ไม่ได้รับสิทธิ์ ${c.requiredScope} ที่เครื่องมือ ${name} ต้องการ` };
  }

  // 2) idempotency guard — เครื่องมือ "guarded" ห้ามทำซ้ำในหน้าต่างเวลา
  if (c.idempotency === "guarded") {
    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const gk = deriveGuardKey(name, a);
    try {
      const cfg = await getConfig(env);
      const raw = (cfg as Record<string, unknown>)[GUARD_KEY];
      const map = raw ? (typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, string>)) : {};
      const until = map[gk] ? Date.parse(map[gk]) : 0;
      if (until > Date.now()) {
        return {
          pass: false,
          reason: `ระบบเพิ่งสร้าง "${String(a.name ?? a.title ?? "").slice(0, 60)}" ด้วยเครื่องมือ ${name} ไปแล้วเมื่อสักครู่ (ภายใน 5 นาที) — ห้ามสร้างซ้ำ ถ้าผลลัพธ์ก่อนหน้าล้มเหลว ให้รอสักครู่หรือปรับแผนแทนการเรียกซ้ำ`,
        };
      }
    } catch { /* guard พัง = ปล่อยผ่าน (ไม่บล็อกงานหลัก) */ }
    return { pass: true, guardKey: gk };
  }
  return { pass: true };
}

/** ปลดล็อก guard เมื่อเครื่องมือทำสำเร็จ (จะได้ทำซ้ำได้เมื่อจำเป็นจริง ๆ หลังหน้าต่างผ่าน) */
export async function markGuardDone(env: Env, guardKey?: string): Promise<void> {
  if (!guardKey) return;
  try {
    const cfg = await getConfig(env, true);
    const raw = (cfg as Record<string, unknown>)[GUARD_KEY];
    const map = raw ? (typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, string>)) : {};
    map[guardKey] = new Date(Date.now() + GUARD_WINDOW_MS).toISOString();
    // เก็บสูงสุด 30 key ล่าสุด (กันโต)
    const entries = (Object.entries(map) as [string, string][]).sort((x, y) => Date.parse(y[1]) - Date.parse(x[1])).slice(0, 30);
    await setConfig(env, GUARD_KEY, Object.fromEntries(entries));
  } catch { /* ไม่กระทบงานหลัก */ }
}

/** ล้าง guard (เผื่อ owner ต้องการให้ทำซ้ำได้ทันที) */
export async function clearGuards(env: Env): Promise<void> {
  await setConfig(env, GUARD_KEY, {}).catch(() => {});
}
