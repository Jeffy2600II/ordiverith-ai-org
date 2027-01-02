// worker/src/ops/outbox.ts — v20.2 Phase 2: outbox ขาออก (ADR-5 ของรายงาน v20)
// ═══════════════════════════════════════════════════════════════════════════
// ปัญหาจริงที่แก้: finishTaskInner PATCH สถานะ done ก่อน แล้วค่อยส่งคำตอบ — ถ้า
//   invocation ตายคั่นกลาง (50 subrequest / waitUntil ถูกฆ่า) งานเป็น done แต่
//   คำตอบ "หายไปเลย" (retry เจอ busy จึงไม่มีใครส่งซ้ำ) และถ้าตายหลังส่งแต่ก่อน
//   ปิดสถานะ ก็ "ส่งซ้ำ" — ทั้งสองอาการคือ at-least-once ที่ไม่มี idempotency
// วิธี: คำตอบงานผ่าน outbox ใน agent_config (PK=key — atomic ที่ระดับ DB, ไม่ต้อง DDL)
//   · claim = INSERT แบบ ignore-duplicates: แถวใหม่ = ได้สิทธิ์ส่ง / แถวเดิม = มีคนส่งแล้ว
//   · sent = ส่งสำเร็จแล้ว (เก็บ message ids) — retry ถัดไปข้าม
//   · takeover = เจอ claimed ค้างเกินกรอบเวลา → ยึดสิทธิ์กลับมาส่งเอง (คำตอบหาย
//     แย่กว่าส่งซ้ำนานๆ ครั้ง — หน้าต่างซ้ำคือช่วง ~วินาทีระหว่าง Discord 200 กับ DB write)
//   · sweep = รอบเก็บกวาด claimed ค้าง (เรียกจาก dispatch/tick — bounded)
// fail-open: outbox พัง (เขียนไม่ได้) → ส่งตรงตามพฤติกรรมเดิม ไม่บล็อกคำตอบ
// ═══════════════════════════════════════════════════════════════════════════
import { sb, setConfig, audit } from "../data/store.ts";
import type { Env } from "../types/core.js";

export interface OutboxRow {
  st: "claimed" | "sent";
  at: string;
  channel_id?: string | null;
  ids?: string[];
  len?: number;
  text?: string; // เก็บไว้เผื่อต้องส่งใหม่ตอน takeover (ตัดที่ 3,500 ตัวอักษร)
  iid?: string;  // workflow instance ที่ claim (ไว้ trace)
}

export type ClaimKind = "claimed" | "already-sent" | "takeover" | "error";
export interface ClaimResult { kind: ClaimKind; ids?: string[] }

const TAKEOVER_MS = 3 * 60e3; // claimed ค้างเกิน 3 นาที = คนเดิมตายแล้ว (slice ปกติจบใน ~45 วิ)

export function replyKey(taskId: number | string): string {
  return `outbox:task:${taskId}:reply`;
}

/** อ้างสิทธิ์การส่งคำตอบของงาน (atomic ที่ PK ของ agent_config) */
export async function claimReplyOutbox(env: Env, taskId: number | string, text: string, iid?: string): Promise<ClaimResult> {
  const key = replyKey(taskId);
  const value: OutboxRow = {
    st: "claimed", at: new Date().toISOString(),
    channel_id: null, len: String(text ?? "").length,
    text: String(text ?? "").slice(0, 3500), iid,
  };
  try {
    // INSERT แบบ ignore-duplicates: แถวเดิม (PK ชน) จะคืน [] ไม่ error
    const rows = (await sb<Array<{ key: string }>>(env, "POST", "agent_config",
      [{ key, value, updated_at: new Date().toISOString() }],
      "resolution=ignore-duplicates,return=representation")) ?? [];
    if (Array.isArray(rows) && rows.length) return { kind: "claimed" };
    // มีแถวอยู่แล้ว — ดูสถานะ
    const existing = await readOutbox(env, taskId);
    if (!existing) return { kind: "claimed" }; // อ่านไม่ได้ = ถือว่าได้สิทธิ์ (fail-open)
    if (existing.st === "sent") return { kind: "already-sent", ids: existing.ids };
    const age = Date.now() - Date.parse(existing.at);
    if (Number.isFinite(age) && age > TAKEOVER_MS) {
      await audit(env, "system", "v20:outbox_takeover", { task_id: taskId, age_ms: age }, true,
        `ยึดสิทธิ์ส่งคำตอบคืน (claim เดิมค้าง ${Math.round(age / 1000)} วิ)`).catch(() => {});
      return { kind: "takeover" };
    }
    // claim ใหม่ (วินาทีที่แล้ว) = slice เดิมถูก engine รันซ้ำหลังตายกลางทาง → ยึดส่งต่อ
    // เพราะคนเดิมตายแน่ (ถ้ายังอยู่และส่งสำเร็จจะเห็น st=sent) — คำตอบหายแย่กว่าซ้ำ
    return { kind: "takeover" };
  } catch {
    return { kind: "error" }; // ผู้เรียก fail-open: ส่งตรงตามพฤติกรรมเดิม
  }
}

/** ทำเครื่องหมายว่าส่งแล้ว (พร้อม message ids) */
export async function markReplySent(env: Env, taskId: number | string, ids: string[]): Promise<void> {
  const existing = await readOutbox(env, taskId).catch(() => null);
  const value: OutboxRow = {
    ...(existing ?? { at: new Date().toISOString() }),
    st: "sent", at: new Date().toISOString(), ids: ids.filter(Boolean),
  };
  await setConfig(env, replyKey(taskId), value).catch(() => {});
}

async function readOutbox(env: Env, taskId: number | string): Promise<OutboxRow | null> {
  try {
    const rows = (await sb<Array<{ key: string; value: OutboxRow }>>(env, "GET",
      `agent_config?key=eq.${encodeURIComponent(replyKey(taskId))}&select=key,value&limit=1`)) ?? [];
    const v = rows?.[0]?.value;
    return v && typeof v === "object" ? v : null;
  } catch { return null; }
}

export async function replyOutboxStatus(env: Env, taskId: number | string): Promise<OutboxRow | null> {
  return readOutbox(env, taskId);
}

/**
 * เก็บกวาดคำตอบที่ claimed ค้าง (คนส่งตายกลางทาง) — ส่งใหม่จาก text ที่เก็บไว้
 * เรียกจาก dispatchOpenTasks / finalize แบบ bounded ทุกครั้ง (ปกติ 0 งาน)
 */
export async function sweepReplyOutbox(env: Env, { limit = 2 } = {}): Promise<number> {
  let rows: Array<{ key: string; value: OutboxRow }> = [];
  try {
    rows = (await sb<Array<{ key: string; value: OutboxRow }>>(env, "GET",
      `agent_config?select=key,value&key=like.${encodeURIComponent("outbox:task:*")}&order=updated_at.desc&limit=50`)) ?? [];
  } catch { return 0; }
  const now = Date.now();
  const stale = rows.filter((r) => {
    const v = r?.value;
    return v?.st === "claimed" && Number.isFinite(Date.parse(v.at)) && now - Date.parse(v.at) > TAKEOVER_MS;
  }).slice(0, limit);
  let delivered = 0;
  for (const r of stale) {
    const m = String(r.key).match(/^outbox:task:(\d+):reply$/);
    if (!m || !m[1] || !r.value.channel_id || !r.value.text) continue;
    try {
      const [{ sendChannelMulti }, { dc }] = await Promise.all([
        import("../platform/cards.js"), import("../platform/dc.js"),
      ]);
      const res = await sendChannelMulti(dc, env, r.value.channel_id, r.value.text, { why: `outbox-sweep task#${m[1]}` });
      await markReplySent(env, m[1], res?.ids ?? []);
      await audit(env, "system", "v20:outbox_swept", { task_id: Number(m[1]), sent: res?.sent ?? 0 }, true,
        `เก็บกวาดคำตอบค้างส่งใหม่ (task #${m[1]})`).catch(() => {});
      delivered++;
    } catch (e) {
      await audit(env, "system", "v20:outbox_sweep_failed", { task_id: Number(m[1]) }, false,
        `ส่งคำตอบค้างไม่ได้: ${String((e as Error).message ?? e).slice(0, 150)}`).catch(() => {});
    }
  }
  return delivered;
}
