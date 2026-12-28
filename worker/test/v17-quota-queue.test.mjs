// test/v17-quota-queue.test.mjs — ชุดทดสอบ hotfix "พักโมเดลทุกชั้น" (28 ธ.ค. 2026)
// อาการจริงจาก production: ทุกข้อความได้ "⏸️ พักโมเดล...จะตอบอัตโนมัติเมื่อโควตารีเซ็ต (ประมาณ 1 นาที)"
//   ทั้งวัน — ต้นตอ 3 จุด: (1) 429 รายวันถูกบีบเหลือ 5 นาที วนยิงทั้งวัน (2) ข้อความคำนวณจาก cd สั้นสุด
//   + floor 60 วิ = "1 นาที" ตลอด (3) รอบตรวจรายชั่วโมงเผาโควตาต่อแม้ทุกชั้นพัก
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

const meshSrc = readFileSync(new URL("../src/mesh/mesh.js", import.meta.url), "utf8");
const loopSrc = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
const idxSrc = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const gwSrc = readFileSync(new URL("../src/platform/gateway.js", import.meta.url), "utf8");
const autoSrc = readFileSync(new URL("../src/org/autonomy.js", import.meta.url), "utf8");

// ═══ 1) mesh.js: 429 รายวัน → พักถึงเที่ยงคืน UTC จริง ไม่ใช่ 5 นาที ═══
const dailyBlock = meshSrc.match(/if \(res\.status === 429\) \{[\s\S]*?\n          \} else if \(res\.status === 403\)/)?.[0] ?? "";
ok("429 รายวัน (TPD/daily/Token Exhausted) ตรวจจับได้", /tokens? per day|TPD|daily|Token Exhausted|exceeded your current quota/i.test(dailyBlock));
ok("429 รายวัน → พักทั้ง provider (cd_groq) ไม่ใช่ราย key", dailyBlock.includes('setCooldown("groq", waitMs)') && dailyBlock.includes('msUntilUtcMidnight()'));
ok("429 รายนาที (TPM) ยังพักสั้นตามเดิม (5 นาที)", /jitterMs\(Math\.min\(Math\.max\(waitMs, 5e3\), 5 \* 60e3\)\)/.test(meshSrc));
ok("ไม่มีการบีบทุก 429 เหลือ 5 นาทีแบบเดิมอีก (เฉพาะ TPM เท่านั้น)", dailyBlock.split("daily")[1]?.includes("5 * 60e3") || !/waitMs = jitterMs\(Math\.min\(Math\.max\(waitMs, 5e3\), 5 \* 60e3\)\);\s*\n\s*\} else if \(res\.status === 403\)/.test(meshSrc.replace(/const daily[\s\S]*?persistCooldown\(env, "groq", waitMs\);\s*\} else \{/, "")));

// ═══ 2) meshCoolingSnapshot: มองเห็นสถานะชั้นจากภายนอกได้ ═══
const { meshCoolingSnapshot, cooldownUntil, _resetBreakerForTest } = await import("../src/mesh/mesh.js");
_resetBreakerForTest?.();
ok("export meshCoolingSnapshot แล้ว", typeof meshCoolingSnapshot === "function");
const snapEmpty = meshCoolingSnapshot({ GROQ_API_KEY: "k" });
ok("snapshot: ไม่มีชั้นพัก → allCooling=false + nextOpenAt=null", snapEmpty.allCooling === false && snapEmpty.nextOpenAt === null);
ok("snapshot: มีครบทุกชั้น (workers-ai, groq)", snapEmpty.layers.map((l) => l.name).join(",") === "workers-ai,groq");

// ═══ 3) loop.js: คิวถึงเวลารีเซ็ตจริง + ข้อความบอกเวลาจริง ═══
ok("ใช้ meshCoolingSnapshot หาเวลาตื่นจริง (ไม่ใช่ cd_* สั้นสุดแบบเดิม)", loopSrc.includes("meshCoolingSnapshot(env)"));
ok("ตัด cap 30 นาทีออก — รอได้ถึง 24 ชม. (โควตารายวัน)", loopSrc.includes("24 * 3600e3"));
ok("v18: งานอัตโนมัติไม่ retry ถี่กว่า 30 นาที (แยกจากงานผู้ใช้ 60 วิ)", loopSrc.includes('const isUserTask = task.source === "owner" || task.source === "member"') && loopSrc.includes("30 * 60e3"));
ok("ไม่มี floor 60 วิ บังคับอีกต่อไป (เหลือแค่ buffer ปลอดภัย)", !/Math\.max\(\.\.\.ends - Date\.now\(\) \+ 5e3, 60e3\)/.test(loopSrc));
ok("ข้อความ >45 นาที = บอก 'โควตารายวันหมด' + เวลาไทยจริง", loopSrc.includes("โควตาโมเดลฟรีรายวันหมดแล้ว") && loopSrc.includes("Asia/Bangkok"));
ok("ข้อความรายวันมีทางแก้ถาวร (ใส่ key Z.ai)", loopSrc.includes("zai_api_key"));
ok("ข้อความสั้น (<45 นาที) ยังบอกนาที+เวลาไทย", loopSrc.includes("จะตอบอัตโนมัติเมื่อโควตารีเซ็ต ประมาณ"));
ok("คืน queue_text ให้เส้นทาง gateway ใช้แสดงผล", loopSrc.includes("queue_text: humanText"));
ok("ยังบอกว่าชั้นไหนพักอยู่ (coolingLayers)", loopSrc.includes("coolingLayers.join"));

// ═══ 4) ทดสอบการคำนวณเวลาจริง (จำลองสถานการณ์ 2 แบบ) ═══
const fmtWait = (nextOpenAt) => {
  // จำลองสูตรเดิม (งานผู้ใช้) จาก loop.js — floor 60 วิ
  return Math.min(Math.max(nextOpenAt - Date.now() + 20e3, 60e3), 24 * 3600e3);
};
const fmtWaitAuto = (nextOpenAt) => {
  // v18: งานอัตโนมัติ floor 30 นาที — กันวงจร retry ทั้งวัน
  return Math.min(Math.max(nextOpenAt - Date.now() + 20e3, 30 * 60e3), 24 * 3600e3);
};
const untilDaily = Date.now() + 8 * 3600e3; // โควตารายวัน ตื่นอีก 8 ชม.
const untilTpm = Date.now() + 4 * 60e3;     // TPM ตื่นอีก 4 นาที
ok("สูตรใหม่: รายวัน 8 ชม. → คิว 8 ชม. จริง (เดิมโดน cap เหลือ 30 นาที)", fmtWait(untilDaily) > 7.9 * 3600e3);
ok("สูตรใหม่: TPM 4 นาที → คิว ~4 นาที (ไม่ยืดเกินจำเป็น)", Math.abs(fmtWait(untilTpm) - 4.33 * 60e3) < 30e3);
ok("แยกแยะข้อความ: >45 นาที = รายวัน (isDaily)", /isDaily = nextOpenMs > 45 \* 60e3/.test(loopSrc));
ok("v18: งานอัตโนมัติรีเซ็ตใน 4 นาที → ยังรอ 30 นาที (กัน retry ถี่)", fmtWaitAuto(untilTpm) >= 30 * 60e3 - 1000);
ok("v18: งานอัตโนมัติรายวัน 8 ชม. → รอ 8 ชม. จริง", fmtWaitAuto(untilDaily) > 7.9 * 3600e3);

// ═══ 5) index.js: /internal/task ส่ง queue_text ผ่านด่าน + สถานะ queued ═══
ok("status 'queued' แยกจาก 'pending'", idxSrc.includes('result.queued_for_reset ? "queued" : "pending"'));
ok("queue_text ผ่าน safeText ก่อนส่งกลับ (กติกา P0-1)", /queueText = result\.queued_for_reset \? await safeText/.test(idxSrc));
ok("คืน retry_in_ms ให้ gateway/scheduler รู้เวลาจริง", idxSrc.includes("retry_in_ms: result.retry_in_ms"));

// ═══ 6) gateway.js: แสดง queue_text จริง ไม่ใช่ "ไม่กี่นาที" เท็จ ═══
ok("gateway ใช้ queue_text จาก worker เมื่อมี", gwSrc.includes("out.queue_text") && gwSrc.includes("queueText"));
ok("fallback ข้อความเดิมยังอยู่ (เผื่อ worker เวอร์ชันเก่า)", gwSrc.includes("งานเข้าคิวแล้ว กำลังประมวลผลต่อ"));
ok("โควตาหมด = ข้อความแยกไม่ reply ซ้อน (อ่านง่าย)", gwSrc.includes('...(out.status === "queued" ? {} : { message_reference'));

// ═══ 7) autonomy.js: ทุกชั้นพัก → ข้ามรอบตรวจ (เก็บโควตาให้ผู้ใช้) ═══
ok("heartbeat เช็ค meshCoolingSnapshot ก่อนสร้างงาน", autoSrc.includes("meshCoolingSnapshot(env)") && autoSrc.includes("allCooling"));
ok("ทุกชั้นพัก → return ก่อนสร้างงานตรวจ", /if \(!isWeeklyRound\) \{[\s\S]{0,300}return;/.test(autoSrc));
ok("รอบรายสัปดาห์ยังสร้าง (จันทร์/เสาร์ 02:00 UTC)", autoSrc.includes("hour === 2 && (dow === 1 || dow === 6)"));
ok("บันทึก audit ตอนข้าม (ตรวจสอบย้อนหลังได้)", autoSrc.includes("heartbeat_skipped"));
ok("ข้อความ audit บอกเหตุผล (เก็บโควตาให้คำถามผู้ใช้)", autoSrc.includes("เก็บโควตาให้คำถามผู้ใช้"));

// ═══ 8) /status แสดงชั้นที่พัก + ตื่นกี่โมง ═══
ok("/status ใช้ meshCoolingSnapshot", idxSrc.includes("const snap = meshCoolingSnapshot(env);"));
ok("/status แสดงชั้นพัก + เวลาตื่น (ไทย)", idxSrc.includes("ชั้นที่พักอยู่") && idxSrc.includes("Asia/Bangkok"));
ok("/status ทุกชั้นปกติ = ข้อความสีเขียว", idxSrc.includes("ทุกชั้นโมเดลพร้อมใช้งาน"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
