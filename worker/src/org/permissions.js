// worker/src/permissions.js — ระบบสิทธิ์ 3 ชั้น "คำขอแก้ได้" ระยะ 1 (v10.1, 25 ธ.ค. 2026)
// ═══════════════════════════════════════════════════════════════════════════
// หลักการจากงานวิจัย v10 (บท 5 "การขอสิทธิ์ไม่ใช่จุดจบ แต่คือจุดเริ่มการเจรจา"):
//   เดิม: AI ติดสิทธิ์ → ทางเดียวคือ "ส่งการ์ดขออนุมัติคำสั่งเดิม" รอ owner กด ✅/🛑
//     · ปุ่มมีแค่ 2 แบบ — owner ไม่มีทางส่งสิ่งที่ต้องการกลับไป นอกจากพิมพ์เอง
//     · AI ถามเก่งแต่ได้อะไรกลับมาเปลี่ยนแปลงไม่ได้เลย
//   ใหม่ (3 ชั้น): ด่านสิทธิ์ไม่ใช่ด่านตายอีกต่อไป —
//     ชั้น 1: อนุญาตชั่วคราวมีอายุ (owner กด "อนุญาต 24 ชม." → AI ทำงานจำพวกนี้ได้เองถึงหมดอายุ
//             โดยไม่ต้องขอใหม่ทุกครั้ง — ลดการ์ดรบกวน owner จาก "ทุกครั้ง" เหลือ "ทุกวัน")
//     ชั้น 2: คำขอปรับแก้ 2 ทาง (owner แก้คำขอ AI ได้จากหน้าการ์ดเลย หรือสั่งแก้เป็นรายครั้ง
//             ผ่านปุ่ม "✏️ แก้คำขอ" — และ AI ที่ถูกปฏิเสธพร้อมเหตุผลจะได้เหตุผลนั้นกลับไปคิดใหม่)
//     ชั้น 3: สิทธิ์ยาว = คำขอเข้าที่ประชุม (งานที่ถูกปฏิเสธบ่อย/อนุมัติแบบมีเงื่อนไขบ่อย ไม่ควร
//             วนมาขอ owner ทุกครั้ง — เสนอเป็นวาระประชุม 5 ตำแหน่ง แล้วจดมติเป็นสิทธิ์ถาวร)
//   ที่เก็บ: agent_config คีย์ "permissions" (JSON) — ไม่ต้องสร้างตารางใหม่
//     (service key แบบ legacy รัน DDL ไม่ได้ + config มี cache 60 วิ อ่านทุก tick ไม่แพง)
//   โครง JSON: { grants: [{role, tool, args_match, expires_at, scope, granted_by, note}],
//                denials: [{signature, reason, count, last_at}] }
//   เหตุผลที่เก็บใน config ไม่ใช่ตารางใหม่: อ่านถี่ (ทุก guardedExec) — cache 60 วิทำให้ถูกมาก,
//   เขียนน้อย (เฉพาะตอน owner กดปุ่ม) และ dashboard/เทสอ่านได้ทันทีผ่าน getConfig เดิม
import { getConfig, setConfig, sb, audit } from "../data/store.ts";
import { postStaff } from "../tools/tools.js";

// ───────── ชั้นที่ 1: อนุญาตชั่วคราวมีอายุ ─────────
const GRANT_HOURS = { "24h": 24, "7d": 7 * 24 };
const MAX_GRANTS = 200; // กัน config โตไม่จำกัด (เก่าสุดถูกล้างอัตโนมัติเมื่อหมดอายุ)

async function readPerms(env) {
  const cfg = await getConfig(env).catch(() => ({}));
  let p = null;
  try { p = JSON.parse(cfg?.permissions ?? "null"); } catch { p = null; }
  if (!p || typeof p !== "object") return { grants: [], denials: [] };
  if (!Array.isArray(p.grants)) p.grants = [];
  if (!Array.isArray(p.denials)) p.denials = [];
  return p;
}
async function writePerms(env, perms) {
  // ล้าง grant หมดอายุก่อนเขียน (ทำความสะอาดตัวเองทุกครั้ง)
  const now = Date.now();
  perms.grants = perms.grants.filter((g) => !g.expires_at || Date.parse(g.expires_at) > now).slice(-MAX_GRANTS);
  perms.denials = perms.denials.slice(-100);
  await setConfig(env, "permissions", JSON.stringify(perms));
}

// ค้นว่า "ตำแหน่งนี้ + เครื่องมือนี้ + args นี้" มีสิทธิ์ชั่วคราวที่ยังไม่หมดอายุอยู่ไหม
//   args_match = null (ยกให้ทั้งเครื่องมือ) หรือ {key: value} ที่ต้องตรงทุกคู่ (เช่น {channel:"ห้องเกม"} เฉพาะช่อง)
//   คืน grant ที่ตรง (ใช้ note ตอนทำงาน) หรือ null
export async function findGrant(env, { role, tool, args }) {
  const { grants } = await readPerms(env);
  const now = Date.now();
  return (
    grants.find(
      (g) =>
        g.role === role &&
        g.tool === tool &&
        (!g.expires_at || Date.parse(g.expires_at) > now) &&
        (g.args_match == null ||
          Object.entries(g.args_match).every(([k, v]) => String(args?.[k] ?? "") === String(v)))
    ) ?? null
  );
}

// owner กดปุ่ม "อนุญาต 24 ชม. / 7 วัน" → บันทึก grant
//   scope: "tool" = ทั้งเครื่องมือ | "args" = เฉพาะ args ชุดนี้ (แม่นกว่า ปลอดภัยกว่า)
export async function addGrant(env, { role, tool, args, duration = "24h", scope = "args", note = "" }) {
  const hours = GRANT_HOURS[duration] ?? 24;
  const perms = await readPerms(env);
  // มี grant ชุดเดิมอยู่แล้ว → ต่ออายุแทนการเพิ่มซ้ำ
  const argsMatch = scope === "tool" ? null : Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => k !== "reason").slice(0, 4));
  const dup = perms.grants.find(
    (g) => g.role === role && g.tool === tool && JSON.stringify(g.args_match ?? null) === JSON.stringify(argsMatch)
  );
  const expires_at = new Date(Date.now() + hours * 36e5).toISOString();
  if (dup) {
    dup.expires_at = expires_at;
    dup.granted_by = "owner";
  } else {
    perms.grants.push({ role, tool, args_match: argsMatch, expires_at, scope, granted_by: "owner", note: String(note).slice(0, 200) });
  }
  await writePerms(env, perms);
  await audit(env, role, "permission_grant", { tool, duration, scope }, true, `อนุญาตชั่วคราว ${hours} ชม. (${scope})`).catch(() => {});
  return { expires_at, hours };
}

// ───────── ชั้นที่ 2: ปฏิเสธพร้อมเหตุผล → AI ได้เหตุผลกลับไปคิดใหม่ ─────────
// signature = role+tool+args หลักๆ (ตัด reason) — คำขอรูปเดิมซ้ำ = จำเหตุผลเดิม
function requestSignature(role, tool, args) {
  const a = { ...(args ?? {}) };
  delete a.reason;
  return `${role}:${tool}:${JSON.stringify(a)}`.slice(0, 500);
}

export async function addDenial(env, { role, tool, args, reason }) {
  const perms = await readPerms(env);
  const sig = requestSignature(role, tool, args);
  const dup = perms.denials.find((d) => d.signature === sig);
  if (dup) {
    dup.count += 1;
    dup.last_at = new Date().toISOString();
    dup.reason = String(reason ?? dup.reason ?? "").slice(0, 400);
  } else {
    perms.denials.push({ signature: sig, reason: String(reason ?? "").slice(0, 400), count: 1, last_at: new Date().toISOString() });
  }
  await writePerms(env, perms);
  await audit(env, role, "permission_deny", { tool }, true, `ปฏิเสธพร้อมเหตุผล (${dup ? "ซ้ำ" : "ใหม่"})`).catch(() => {});
  return dup ? dup.count : 1;
}

// ค้นเหตุผลปฏิเสธของคำขอรูปนี้ (ถ้าเคยถูกปฏิเสธพร้อมเหตุผล) — ใช้ตอน AI จะขออีกครั้ง
//   ให้ AI รู้เลยว่า "คำขอรูปนี้เคยโดนปฏิเสธเพราะอะไร" ไม่ต้องเดา
export async function findDenial(env, { role, tool, args }) {
  const { denials } = await readPerms(env);
  const sig = requestSignature(role, tool, args);
  return denials.find((d) => d.signature === sig) ?? null;
}

// ───────── ชั้นที่ 3: งานที่วนขอซ้ำ → เสนอเข้าที่ประชุมเป็นวาระสิทธิ์ถาวร ─────────
//   เกณฑ์: คำขอรูปเดิมถูกปฏิเสธ ≥ 2 ครั้ง = สัญญาณว่า "ตัวงานจำเป็นจริง แต่แนวทาง/สิทธิ์ยังไม่ลงตัว"
//   เสนอ 1 ครั้งต่อ signature (กันสแปมวาระ) — ที่ประชุม 5 ตำแหน่งพิจารณาแล้วเสนอ owner ต่อ
export async function maybeProposePermissionMeeting(env, { role, tool, args, goal }) {
  const d = await findDenial(env, { role, tool, args });
  if (!d || d.count < 2 || d.proposed_meeting) return null;
  const perms = await readPerms(env);
  const sig = d.signature;
  const row = perms.denials.find((x) => x.signature === sig);
  if (!row || row.proposed_meeting) return null;
  row.proposed_meeting = true;
  await writePerms(env, perms);
  // เปิดวาระประชุม: ให้ที่ประชุมชั่งน้ำหนักระหว่าง "ความจำเป็นของงาน" กับ "ความเสี่ยง"
  const mtg = await sb(env, "POST", "agent_tasks", {
    role: "coo",
    goal: `[วาระสิทธิ์ถาวร] ตำแหน่ง ${role.toUpperCase()} ขอใช้ ${tool} แล้วถูกปฏิเสธ ${d.count} ครั้ง (เหตุผลล่าสุดของ owner: "${(d.reason || "-").slice(0, 150)}")\nงานต้นเหตุ: ${String(goal ?? "").slice(0, 300)}\nที่ประชุมช่วยพิจารณา: (1) งานนี้จำเป็นต่อเป้าหมายบริษัทแค่ไหน (2) ควรให้สิทธิ์แบบไหน (ชั่วคราว/มีเงื่อนไข/ไม่ให้) (3) เสนอ owner พร้อมเงื่อนไขที่ปลอดภัย\nผ่านมติแล้ว owner จะเห็นข้อเสนอในการ์ดที่ประชุม`,
    source: "meeting",
  }, "return=representation").catch(() => null);
  if (mtg?.[0]?.id) {
    await postStaff(env, `⚖️ **[ระบบสิทธิ์]** ${role.toUpperCase()} ขอใช้ \`${tool}\` ซ้ำแล้วถูกปฏิเสธ ${d.count} ครั้ง — เปิดวาระที่ประชุม #${mtg[0].id} ให้ทั้ง 5 ตำแหน่งชั่งน้ำหนักแทนการมาขอ owner ทุกครั้ง`).catch(() => {});
  }
  return mtg?.[0]?.id ?? null;
}

// ───────── สรุปสิทธิ์ปัจจุบัน (แสดงในแดชบอร์ด + /actions) ─────────
export async function permissionsSummary(env) {
  const { grants, denials } = await readPerms(env);
  const now = Date.now();
  const active = grants.filter((g) => !g.expires_at || Date.parse(g.expires_at) > now);
  const expired = grants.length - active.length;
  return {
    grants: active.map((g) => ({
      role: g.role, tool: g.tool,
      scope: g.args_match == null ? "ทั้งเครื่องมือ" : "เฉพาะเงื่อนไข",
      expires: g.expires_at ? new Date(g.expires_at).toISOString() : "-",
      note: g.note ?? "",
    })),
    expiredCount: expired,
    denials: denials.slice(-10).map((d) => ({ sig: d.signature.slice(0, 80), count: d.count, reason: (d.reason ?? "").slice(0, 120) })),
  };
}
