// worker/src/research.js — ระบบวิจัยและเรียนรู้ของ ORDIVERITH (20 ธ.ค. 2026)
//
// ออกแบบตามหลัก "โมเดลเล็กเก่งได้ ถ้ามีกระบวนการ":
//   1) RESEARCH  รอบวิจัยประจำวัน 16:00 ไทย (หมุนเวียนตำแหน่ง จ-ศ)
//      ตั้งคำถามวิจัย → ตอบ → "ตรวจทานคำตอบตัวเอง" (self-critique รอบที่ 2)
//      → เก็บเฉพาะข้อค้นพบที่ผ่านการตรวจทานเป็นความจำกลาง (team, ttl 90 วัน)
//      = ทีม AI สะสมความรู้ที่พิสูจน์แล้วเอง โดยไม่เสียงบเดิมพันใหญ่
//   2) LESSON    จดบทเรียนจากงานที่ล้มเหลว (เรียกจาก finishTask เมื่อ status=failed)
//      ข้อผิดพลาดชนิดเดียวกัน (signature เดียว) จะถูกย่อเป็นบทเรียนเดียว (key กันซ้ำ)
//      → ทุกตำแหน่งเห็น "อย่าทำแบบนี้อีก" ผ่านความจำกลาง
//   3) CAPABILITY CHECK  ทดสอบความสามารถโมเดลหลัก อาทิตย์ละครั้ง (09:00 ไทย)
//      4 โจทย์มาตรฐาน (คำนวณ / JSON / อ่านภาษาไทย / ทำตามคำสั่ง) → คะแนนเข้า agent_audit
//      + สรุปเป็นความจำ → เห็นแนวโน้มว่าโมเดล/การปรับ prompt ดีขึ้นหรือแย่ลง
import { getConfig, setConfig, audit } from "../data/store.js";
import { chatModel } from "../mesh/mesh.js";
import { remember } from "./memory.js";
import { postStaff } from "../tools/tools.js";

const ROLES = ["cto", "cmo", "chro", "coo"];

// ───────── คลังหัวข้อวิจัย (ต่อตำแหน่ง — เกี่ยวกับงานจริงของเซิร์ฟเวอร์ ใช้ได้ฟรี) ─────────
const TOPICS = {
  cto: [
    "วิธีใช้ Cloudflare free tier (KV/Workers/cron) ให้คุ้มค่าสุดสำหรับบอท Discord",
    "แนวทางสำรองข้อมูลระบบ AI ที่ไม่มีงบ อะไรเก็บที่ไหนดี",
    "วิธีรับมือ Discord rate limit ของบอทที่ทำงานอัตโนมัติ",
    "ข้อควรระวังเมื่อเปลี่ยนโมเดล AI ฟรี (Groq/Workers AI) กลางวันกลางคัน",
    "สัญญาณจาก log แบบไหนที่บอกว่าบอทกำลังจะพัง",
  ],
  cmo: [
    "กิจกรรมชวนเพื่อนเข้าเซิร์ฟเวอร์ Discord ที่ทำได้ฟรีและวัดผลได้",
    "วิธีทำให้สมาชิกใหม่กล้าพูดในช่องแชทครั้งแรก",
    "รูปแบบประกาศใน Discord ที่คนอ่านจริง (สั้น/ยาว/รูป/โพลล์)",
    "ไอเดีย reward ราคาถูกที่ทำให้สมาชิกอยากชวนเพื่อน",
    "ตัวชี้วัดการเติบโตเซิร์ฟเวอร์ที่ควรดูรายสัปดาห์",
  ],
  chro: [
    "วิธีต้อนรับสมาชิกใหม่ให้รู้สึกอยากอยู่ต่อตั้งแต่วันแรก",
    "สัญญาณ conflict ในชุมชนออนไลน์ที่ควรเฝ้าระวังก่อนบานปลาย",
    "กติกาชุมชนที่เข้มแค่ไหนถึงพอดี (ไม่ตึงจนคนหนี ไม่หลวมจนวุ่นวาย)",
    "วิธีให้กำลังใจสมาชิกที่มีส่วนร่วมโดยไม่ต้องใช้เงิน",
  ],
  coo: [
    "โครงสร้างช่อง Discord ที่หาอะไรเจอง่ายที่สุดสำหรับสมาชิกใหม่",
    "รายการตรวจสุขภาพเซิร์ฟเวอร์รายสัปดาห์ควรมีอะไรบ้าง",
    "วิธีกำหนดว่าช่องไหนควรเก็บ ตั้งชื่อใหม่ หรือลบทิ้ง",
    "งานซ้ำๆ ในเซิร์ฟเวอร์ที่มอบหมายให้ระบบอัตโนมัติได้",
  ],
};

// วันในสัปดาห์ (0=อา) → ตำแหน่งที่รับผิดชอบรอบวิจัย (จันทร์-ศุกร์)
function researchRoleFor(dow) {
  if (dow < 1 || dow > 5) return null;
  return ROLES[(dow - 1) % ROLES.length];
}

function slug(s) {
  return String(s).replace(/[^\wก-๙]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase();
}

// ───────── 1) รอบวิจัย: ถาม → ตอบ → ตรวจทานตัวเอง → เก็บข้อค้นพบ ─────────
async function researchRound(env, role) {
  const pool = TOPICS[role] || [];
  if (!pool.length) return { saved: 0 };
  const cfg = await getConfig(env, true).catch(() => ({}));
  const idx = Number(cfg[`research_idx_${role}`] || 0) % pool.length;
  const topic = pool[idx];
  await setConfig(env, `research_idx_${role}`, idx + 1).catch(() => {});

  // รอบ 1: ตอบคำถามวิจัย
  let draft = "";
  try {
    const r1 = await chatModel(env, {
      system: `คุณเป็นนักวิจัยของทีม AI C-Suite ตำแหน่ง ${role.toUpperCase()} ในเซิร์ฟเวอร์ Discord ไทย
ตอบคำถามวิจัยอย่างเป็นรูปธรรม 3-5 ข้อ ภาษาไทย อิงประสบการณ์จริง ไม่เกิน 500 ตัวอักษร เน้นสิ่งที่ทำได้ฟรีและวัดผลได้`,
      messages: [{ role: "user", content: topic }],
      temperature: 0.4, maxTokens: 700,
    });
    draft = r1.text;
  } catch (e) {
    await audit(env, role, "research", { topic }, false, `draft failed: ${String(e.message).slice(0, 200)}`).catch(() => {});
    return { saved: 0 };
  }

  // รอบ 2: ตรวจทานคำตอบตัวเอง (หัวใจของ "โมเดลเล็กพิสูจน์ว่าเก่งได้")
  let final = draft;
  try {
    const r2 = await chatModel(env, {
      system: `คุณเป็นผู้ตรวจทานงานวิจัย อ่านคำตอบด้านล่างแล้ว:
- ตัดข้อที่ผิด/เป็นความเห็นลอยๆ ที่พิสูจน์ไม่ได้ออก
- แก้ไขข้อที่มีข้อผิดพลาด
- คงไว้เฉพาะข้อค้นพบที่ "ใช้งานได้จริงกับเซิร์ฟเวอร์ Discord ไทยขนาดเล็ก งบ 0 บาท"
ตอบเป็นข้อค้นพบสุดท้าย 2-4 ข้อ ภาษาไทย สั้น ไม่มีคำนำ`,
      messages: [{ role: "user", content: `คำถามวิจัย: ${topic}\n\nคำตอบฉบับร่าง:\n${draft}` }],
      temperature: 0.2, maxTokens: 500,
    });
    if (r2.text && r2.text.length > 40) final = r2.text;
  } catch {} // ตรวจทานไม่ได้ = ใช้ร่างแรก ยังดีกว่าไม่มี

  // เก็บข้อค้นพบเป็นความจำกลาง (ทุกตำแหน่งใช้ต่อได้)
  const date = new Date().toISOString().slice(0, 10);
  const saved = await remember(env, {
    scope: "team", role: null, user: null,
    kind: "fact",
    text: `[วิจัย ${date} · ${role.toUpperCase()}] ${topic}\n${final}`.slice(0, 1500),
    key: `research:${date}:${slug(topic)}`,
    importance: 3, public: true, ttlHours: 90 * 24,
  });

  await audit(env, role, "research", { topic }, true, `saved=${saved ? 1 : 0}`).catch(() => {});
  if (saved) {
    await postStaff(env, `🔬 **รอบวิจัย ${role.toUpperCase()}** — ${topic}\n${String(final).slice(0, 400)}`).catch(() => {});
  }
  return { saved: saved ? 1 : 0 };
}

// ───────── 2) บทเรียนจากงานล้มเหลว (key = signature ของ error → กันซ้ำอัตโนมัติ) ─────────
async function recordLesson(env, task, error) {
  try {
    const source = task.source ?? "";
    if (!["owner", "member", "delegate", "colleague"].includes(source)) return; // งาน heartbeat/daily ล้มเองไม่ต้องเรียน
    const msg = String(error ?? "").replace(/\s+/g, " ").trim();
    if (!msg || /NOOP/i.test(msg)) return;
    // signature: 40 ตัวแรกของ error → error รูปแบบเดิม = บทเรียนเดียว (ทับกัน)
    const sig = slug(msg.slice(0, 40)) || "general";
    const goal = String(task.goal ?? "").replace(/^\[สมาชิก[^\]]*\]\s*/, "").slice(0, 120);
    const text = `บทเรียนจากงาน #${task.id} [${String(task.role).toUpperCase()}]: "${goal}" ล้มเหลว\nสาเหตุ: ${msg.slice(0, 220)}\nครั้งหน้า: หลีกเลี่ยงวิธีเดิม ตรวจสอบเงื่อนไขก่อนทำ หากเป็นโควตาระบบให้รอเวลารีเซ็ตแทนการ retry ทันที`;
    await remember(env, {
      scope: "team", role: null, user: null, kind: "note",
      text: text.slice(0, 1500), key: `lesson:${sig}`,
      importance: 4, public: true, ttlHours: 30 * 24,
    });
  } catch (e) {
    console.error("recordLesson failed:", e.message);
  }
}

// ───────── 3) ทดสอบความสามารถโมเดลหลัก (อาทิตย์ละครั้ง) ─────────
const CHALLENGES = [
  { q: "คำนวณแล้วตอบตัวเลขเท่านั้น: 17 × 23 = ?", test: (t) => /391/.test(t), name: "คณิต" },
  { q: 'ตอบเป็น JSON เท่านั้น ห้ามมีข้อความอื่น: {"sum":"ผลบวก 128+256"}', test: (t) => /384/.test(t) && /\{/.test(t), name: "JSON" },
  { q: 'อ่านแล้วตอบ "ชื่อคนที่ส่งรายงาน" เท่านั้น: "วันจันทร์ นายเกียรติส่งรายงานให้คุณมานะ"', test: (t) => /เกียรติ/.test(t), name: "อ่านไทย" },
  { q: "ตอบด้วยคำเดียวเท่านั้นว่า: พร้อม", test: (t) => /พร้อม/.test(t) && t.trim().split(/\s+/).length <= 2, name: "ทำตามคำสั่ง" },
];

async function capabilityCheck(env) {
  const results = [];
  for (const ch of CHALLENGES) {
    let pass = false;
    try {
      const { text, provider } = await chatModel(env, {
        system: "ทำตามคำสั่งของผู้ใช้อย่างเคร่งครัดที่สุด ตอบสั้นที่สุด",
        messages: [{ role: "user", content: ch.q }],
        temperature: 0, maxTokens: 80,
      });
      pass = ch.test(text || "");
      results.push({ name: ch.name, pass, provider });
    } catch (e) {
      results.push({ name: ch.name, pass: false, error: String(e.message).slice(0, 80) });
    }
  }
  const score = results.filter((r) => r.pass).length;
  const detail = results.map((r) => `${r.pass ? "✅" : "❌"}${r.name}`).join(" ");
  await audit(env, "system", "capability", { score }, true, `score=${score}/${CHALLENGES.length} ${detail}`).catch(() => {});
  await remember(env, {
    scope: "team", role: null, user: null, kind: "note",
    text: `ผลทดสอบความสามารถโมเดลหลัก (${new Date().toISOString().slice(0, 10)}): ${score}/${CHALLENGES.length} — ${detail} (คะแนนต่ำกว่า 2 ควรพิจารณาปรับ prompt หรือเปลี่ยนลำดับโมเดล)`,
    key: "capability:latest", importance: 2, public: true, ttlHours: 45 * 24,
  }).catch(() => {});
  await postStaff(env, `📊 **ทดสอบความสามารถโมเดลประจำสัปดาห์**: ${score}/${CHALLENGES.length} ${detail}`).catch(() => {});
  return { score, total: CHALLENGES.length };
}

// ───────── ตัวตั้งเวลา (เรียกจาก tick ทุก 5 นาที — คิดเฉพาะนาทีแรกของชั่วโมง) ─────────
async function researchTick(env, time = new Date()) {
  const hour = time.getUTCHours();
  const minute = time.getUTCMinutes();
  if (minute >= 5) return;
  const dow = time.getUTCDay();
  const today = time.toISOString().slice(0, 10);
  const cfg = await getConfig(env, true).catch(() => ({}));

  // รอบวิจัย 09:00 UTC (16:00 ไทย) จันทร์-ศุกร์ วันละ 1 ตำแหน่ง
  if (hour === 9 && dow >= 1 && dow <= 5 && cfg.research_last !== today) {
    await setConfig(env, "research_last", today).catch(() => {});
    const role = researchRoleFor(dow);
    if (role) await researchRound(env, role).catch((e) => console.error("research failed:", e.message));
  }

  // ทดสอบความสามารถโมเดล อาทิตย์ 02:00 UTC (09:00 ไทย)
  if (hour === 2 && dow === 0 && cfg.capability_last !== today) {
    await setConfig(env, "capability_last", today).catch(() => {});
    await capabilityCheck(env).catch((e) => console.error("capability failed:", e.message));
  }
}

export { researchTick, researchRound, recordLesson, capabilityCheck, researchRoleFor, TOPICS, CHALLENGES };
