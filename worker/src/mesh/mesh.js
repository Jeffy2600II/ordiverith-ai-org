import { trim as _ } from "../data/text.ts";
import { getConfig, setConfig, sb, audit } from "../data/store.ts";
import { recordQuota, providerOf, canSpend } from "../ops/quota.ts"; // v18 Quota Governor
import { zaiToolLayer, openRouterToolLayer, mistralToolLayer, geminiToolLayer } from "../tools/providers-extra.js"; // v16/v19: ชั้นสำรอง Z.ai/OpenRouter/Mistral/Gemini
import { classifyModelFailure, recordModelFailure, modelSkippedReason } from "../ops/model-health.ts"; // v20: แยกประเภทความล้มเหลวของโมเดล
let LIVE_CFG = {};
let QUOTA_KIND = "auto"; // v19.1: ชนิดงานของ call ปัจจุบัน (user/auto) สำหรับแยกงบโควตา

const TIMEOUT_MS = 15e3; // ต่อการเรียกครั้งเดียว
const OVERALL_DEADLINE_MS = 20e3; // ต่อการหาคำตอบทั้งรอบ (รวมทุก provider)

// ลำดับโมเดลบน Workers AI: เร็วและพอดีกับกรอบเวลา cron มาก่อน
// (llama-3.1-8b ถูก Cloudflare deprecated 2026-05-30 แล้ว — ห้ามใช้)
const WORKERS_AI_MODELS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast", // เร็ว ฉลาดพอ ตอบทันเวลา → ตัวหลัก
  "@cf/openai/gpt-oss-120b", // ฉลาดกว่าแต่ช้า — ใช้เมื่อตัวหลักล้ม
];

// Circuit breaker — พัก provider ที่โควตาหมดชั่วคราว ไม่ยิงซ้ำเปล่า ๆ จนครบกำหนด (อยู่ในชีวิตของ isolate เดียวกัน)
const COOLDOWN = new Map();
// v10 (ระยะ 0 ข้อ 3): circuit breaker ระดับ fail-streak — แยกจากโควตา (429/403)
//   เคสจริง: Groq network error/5xx ติดๆ ทั้งที่ไม่ใช่โควตา (เดิมโค้ดแค่ continue โดยไม่มีบทลงโทษ
//   = ทุก call ถัดไปยังเสียเวลาลอง Groq ก่อนเสมอ) ตามแบบ resilience4j: ติดกัน ≥ 3 ครั้งติด
//   → พัก provider 60 วิ + ครึ่งหนึ่งทุกที่พักสำเร็จ (half-open ค่อยๆ ปลด)
const FAIL_STREAK = new Map(); // name → จำนวนพังติดกัน
// v19.4: โมเดลที่ "ไม่รองรับ tool-calling" (เช่น llama-3.3-70b ตอบ 5006 oneOf ทุกครั้ง)
//   ต้องข้ามต่อไปใน isolate นี้ และห้ามนับเป็น fail-streak ของ provider — เดิมนับทำให้
//   workers-ai ถูกพัก 60 วิทั้งยวด แม้ gpt-oss-120b (รองรับ tools) จะยังใช้ได้ (เคสจริง 31 ธ.ค. งาน #417)
const WAI_TOOL_UNSUPPORTED = new Set();
function recordProviderFail(name) {
  const n = (FAIL_STREAK.get(name) || 0) + 1;
  FAIL_STREAK.set(name, n);
  if (n >= 3) setCooldown(name, 60e3); // เปิดวงจร 60 วิ — ให้ gemini/workers-ai รับงานแทนก่อน
}
function _resetBreakerForTest() {
  COOLDOWN.clear(); FAIL_STREAK.clear(); WAI_TOOL_UNSUPPORTED.clear();
  // ระยะ 3: bucket ใหม่ต้องเคลียร์ด้วย — ไม่งั้น state ค้างข้ามเทสทำผลพังผวน
  GROQ_BUCKET.clear(); WAI_BUCKET.length = 0;
  GROQ_STICKY.clear();
}
function recordProviderOk(name) {
  FAIL_STREAK.set(name, 0);
  // วงจรที่เปิดจาก fail-streak (ไม่ใช่โควตา) → ปลดครึ่งหนึ่งทุก call ที่สำเร็จ (half-open)
  const until = COOLDOWN.get(name);
  if (until && until - Date.now() < 60e3) COOLDOWN.delete(name);
}
// v10 (ระยะ 0 ข้อ 3): User-Agent บอกตัวตนทุก request ไป Groq — ตามคำแนะนำทางการของ Cloudflare
//   (error 1010/WAF มักตรวจจับ UA ว่าง/เป็น bot เริ่มต้น) ระบุตัวตนชัดๆ ช่วยลด 403 เปล่าๆ จาก edge
const GROQ_HEADERS = (key) => ({
  Authorization: `Bearer ${key}`,
  "Content-Type": "application/json",
  "User-Agent": "ORDIVERITH-AI-CSuite/10.0 (+discord-bot; contact-owner-via-discord)",
});
// v9.1 (ปัญหา 2 ของ owner): jitter ทุก cooldown — งานวิจัย AWS "Exponential Backoff and Jitter" +
//   Google SRE ch.22: เมื่อทุก client ตื่นพร้อมกันเป๊ะ (เดิม: cooldown หมดตอนเดียวกัน ทุก key×โมเดลยิง burst 4 ครั้ง
//   พร้อมกันใน 1 วินาที = เจอ 429/403 รอบใหม่เป็นชุดทันที ตามที่เห็นใน audit 26 ชม.)
//   Full Jitter: sleep = random(0, cap) แต่เราต้องการ floor ที่ retry-after ของผู้ให้บริการ
//   → Equal Jitter: floor + random(0, floor) = กระจาย 1-2 เท่าของเวลาที่แจ้น
function jitterMs(baseMs) {
  const floor = Math.max(0, baseMs);
  return floor + Math.floor(Math.random() * Math.min(floor, 30e3));
}
function setCooldown(name, ms) { COOLDOWN.set(name, Date.now() + ms); }
async function persistCooldown(env, name, ms) {
  try { await setConfig(env, 'cd_' + name, new Date(Date.now() + ms).toISOString()); } catch (e) { console.error('persist cooldown failed:', e.message); }
}
async function loadCooldowns(env) {
  try {
    const cfg = await getConfig(env, true);
    for (const [k, v] of Object.entries(cfg || {})) {
      if (!k.startsWith('cd_')) continue;
      const t = Date.parse(v || '');
      if (t && t > Date.now()) COOLDOWN.set(k.slice(3), t);
    }
    loadQuotas(cfg); // v14 ระยะ 3: คืนค่าโควตาที่ persist ไว้เข้า GROQ_STATE (isolate ใหม่ก็รู้ทันที)
    return cfg || {};
  } catch { return {}; }
}
function cooldownUntil(name) { const until = COOLDOWN.get(name) || 0; return Date.now() < until ? until : 0; }
// v14 ระยะ 3 (Quota Meter): persist โควตาคงเหลือ (rem/need/resetAt) ลง agent_config
//   เหตุผล: GROQ_STATE เป็น in-memory ของ isolate เดียว — cron แต่ละรอบอาจได้ isolate ใหม่
//   ทำให้ค่า rem= ที่เพิ่งอ่านจาก header หายหมดทุก 5 นาที ระบบจึง "รู้" โควตาแค่หลังโดน 429 (reactive)
//   → เก็บค่าลง agent_config (qm_*) เพื่อ isolate ถัดไปเลือก key/โมเดลที่เหลือโควตาเยอะได้ทันที (proactive)
//   เขียนแบบ best-effort + throttle 60 วิ/คีย์ — กันกระหน่ำ agent_config จนเป็นภาระ
const QM_LAST_WRITE = new Map();
async function persistQuota(env, keyId, model, rem, need, resetAt) {
  const name = `qm_${keyId}_${model}`;
  const now = Date.now();
  if (QM_LAST_WRITE.get(name) && now - QM_LAST_WRITE.get(name) < 60e3) return; // throttle
  QM_LAST_WRITE.set(name, now);
  try {
    await setConfig(env, name, JSON.stringify({ rem, need, resetAt, at: now })).catch(() => {});
  } catch { /* quota persist พังไม่กระทบงานหลัก */ }
}
function loadQuotas(cfg) {
  // อ่านค่า qm_* ที่ยังไม่หมดอายุ (10 นาที) กลับเข้า GROQ_STATE — isolate ใหม่มีข้อมูลต่อทันที
  const now = Date.now();
  for (const [k, v] of Object.entries(cfg || {})) {
    if (!k.startsWith("qm_")) continue;
    try {
      const st = JSON.parse(v);
      if (!st || typeof st.rem !== "number" || !st.resetAt || st.resetAt <= now) continue;
      const keyModel = k.slice(3); // เช่น "k1_openai/gpt-oss-120b"
      const m = keyModel.match(/^(k\d+)_(.+)$/);
      if (!m) continue;
      // อย่าทับค่าใหม่กว่าที่เพิ่งอัปเดตใน isolate นี้
      const cur = GROQ_STATE.get(keyModel);
      if (!cur || cur.resetAt <= now) GROQ_STATE.set(keyModel, { rem: st.rem, need: st.need ?? 3000, resetAt: st.resetAt });
    } catch { /* ค่าเสีย — ข้าม */ }
  }
}
function msUntilUtcMidnight() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 2, 0) - now.getTime();
}

// แปล error ดิบเป็นภาษาที่คนอ่านรู้เรื่อง + แนวทางแก้ — ใช้ทั้งในข้อความหาผู้ใช้และ log นักพัฒนา
const ERROR_DEFS = [
  { test: /does not exist or you do not have access/i, summary: "โมเดลนี้ถูกผู้ให้บริการปลดระวางไปแล้ว (เขาเปลี่ยนชุดโมเดลปลายปี 2026)", hint: "ระบบไล่ไปโมเดลถัดไปให้เองอัตโนมัติ" },
  { test: /Tool choice is none, but model called a tool|tool_use_fail/i, summary: "โมเดลพยายามเรียกเครื่องมือแบบ native ของ API แทนที่จะพิมพ์ JSON เป็นข้อความ", hint: "เปิดโหมด JSON mode บังคับที่ระดับ API แล้ว ถ้ายังเจอให้แจ้งทีมพัฒนา" },
  { test: /tokens per day|TPD/i, summary: "โควตาโทเคนรายวันของโมเดลบน Groq หมด", hint: "ระบบพักโมเดลนั้นจนถึงเวลารีเซ็ตแล้วลองใหม่เอง (งานไม่หาย)" },
  { test: /429|rate limit/i, summary: "ยิงโมเดลถี่เกินโควตาต่อนาทีของแพลนฟรี (Groq จำกัดคำขอ/โทเคนต่อนาที)", hint: "ระบบรอตามเวลาที่ Groq แจ้ง แล้วลองใหม่เอง (งานไม่หาย)" },
  { test: /4006|daily free allocation/i, summary: "โควตา Workers AI รายวัน (10,000 neurons ของแพลนฟรี) หมดแล้ว", hint: "รีเซ็ตเที่ยงคืน UTC (07:00 ไทย) — ก่อนหน้านั้นระบบใช้ Groq เป็นหลัก" },
  { test: /provider timeout/i, summary: "โมเดลใช้เวลาคิดนานเกิน 15 วินาทีจนหมดเวลา", hint: "งานจะถูกลองใหม่ในรอบถัดไปเอง" },
  { test: /Forbidden/i, summary: "ผู้ให้บริการปฏิเสธการเข้าถึงจาก IP ของระบบคลาวด์นี้", hint: "มักเป็นการบล็อก IP ชั่วคราว ระบบพัก 5 นาทีแล้วลองใหม่เอง" },
  { test: /empty/i, summary: "โมเดลตอบกลับมาว่าง (เผาโทเคนไปกับการคิดภายในจนหมดก่อนพิมพ์คำตอบ)", hint: "ปรับ reasoning_effort=low แล้ว ถ้ายังเจอซ้ำให้แจ้งทีมพัฒนา" },
];
function explainError(raw) {
  const s = String(raw);
  for (const def of ERROR_DEFS) {
    if (def.test.test(s)) return { summary: def.summary, hint: def.hint };
  }
  return { summary: s.slice(0, 200) || "ไม่ทราบสาเหตุ", hint: "ดูรายละเอียดเชิงเทคนิคด้านล่าง" };
}

async function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("provider timeout")), TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function extractText(t) {
  if (!t) return "";
  if (typeof t === "string") return t;
  const e = t.result ?? t;
  const n =
    e.response ??
    e.choices?.[0]?.message?.content ??
    e.choices?.[0]?.text ??
    "";
  return typeof n === "string" ? n : JSON.stringify(n);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function chatModel(env, { system, messages, model = {}, temperature = 0.45, maxTokens = 1100, kind = "user" }) {
  QUOTA_KIND = kind;
  // v19 semantic-lite cache: คำถามซ้ำ (แผน/สรุป/รายงาน) ไม่เรียกโมเดลซ้ำ — เก็บใน KV 1 ชม.
  //   ใช้ exact hash ของ system+messages+พารามิเตอร์ (ปลอดภัยกว่า semantic เพราะไม่เสี่ยงคำตอบผิดบริบท)
  let cacheKey = null;
  try {
    cacheKey = "v19:chat:" + (await sha256Hex(JSON.stringify({ system, messages, temperature, maxTokens })));
    const hit = await env.KV?.get(cacheKey);
    if (hit) {
      const j = JSON.parse(hit);
      if (j?.text) {
        await recordUsage(env, "cache:chat", 0, false, 0, "hit").catch(() => {});
        return { text: String(j.text), provider: "cache", cached: true };
      }
    }
  } catch { /* KV ไม่พร้อม = ไม่ใช้ cache ไม่กระทบงาน */ }

  // v19: งานอัตโนมัติ (kind="auto") เริ่มที่ชั้นฟรีที่มีความจุมากก่อน เพื่อเก็บโควตา Groq ไว้ให้ผู้ใช้
  const providers = kind === "auto"
    ? [geminiProvider(env, model), mistralProvider(env, model), workersAIProvider(env, model), groqProvider(env, model)]
    : [groqProvider(env, model), geminiProvider(env, model), workersAIProvider(env, model)];
  const reasons = [];
  const t0 = Date.now();
  LIVE_CFG = await loadCooldowns(env);
  for (const p of providers) {
    if (!p.available) continue;
    // circuit breaker: provider ที่โควตาหมด/โดน rate limit ถูกพักไว้ — ข้าม ไม่ยิงซ้ำเปลืองโควตาและเวลา
    const until = cooldownUntil(p.name);
    if (until) {
      reasons.push(`${p.name}: พักชั่วคราว (โควตา/rate limit) จนถึง ${new Date(until).toISOString().slice(11, 19)} UTC`);
      continue;
    }
    // งบเวลารวมของรอบนี้ใกล้หมด → หยุด อย่าใช้เวลา cron ไล่ลอง provider ที่เหลือจนถูกฆ่ากลางทาง
    if (Date.now() - t0 > OVERALL_DEADLINE_MS) {
      reasons.push(`หมดเวลารวม ${OVERALL_DEADLINE_MS / 1000}s ก่อนถึง ${p.name}`);
      break;
    }
    try {
      const t0 = Date.now();
      const text = await p.call({ system, messages, temperature, maxTokens });
      recordProviderOk(p.name); // v10: สำเร็จ → ล้าง fail-streak (+ปลดวงจร half-open ถ้าเพิ่งเปิดจาก streak)
      // v8.4: บันทึกทุก provider ที่ตอบสำเร็จ (เดิมบันทึกแค่ Groq) — สถิติ token/latency ครบสายตา
      //   gemini/workers-ai ไม่มี usage แบบละเอียด → ประมาณจากข้อความ (~3.5 chars/token ผสมไทย-อังกฤษ)
      //   และวัดเวลาตอบจริง (ms) มาด้วย เพื่อเทียบความเร็วระหว่าง provider
      const estTok = Math.round((String(system ?? "").length + messages.reduce((s, m) => s + String(m.content ?? "").length, 0) + String(text ?? "").length) / 3.5);
      await recordUsage(env, `${p.name}:${p.name === "groq" ? (model?.groq ?? "default") : p.name === "gemini" ? (model?.gemini ?? "gemini-2.0-flash") : "cf"}`, estTok, false, 0, `${Date.now() - t0}ms`);
      if (text && String(text).trim()) {
        const out = String(text).trim();
        if (cacheKey) await env.KV?.put(cacheKey, JSON.stringify({ text: out }), { expirationTtl: 3600 }).catch(() => {});
        return { text: out, provider: p.name };
      }
      reasons.push(`${p.name}: ตอบกลับว่างเปล่า`);
    } catch (err) {
      console.error(`provider ${p.name} failed:`, err.message);
      recordProviderFail(p.name); // v10: พังติดๆ ≥ 3 ครั้ง = เปิดวงจร 60 วิ ให้ provider ถัดไปรับก่อน
      reasons.push(`${p.name}: ${String(err.message).slice(0, 500)}`);
      // v8.4: บันทึกความล้มของ fallback ด้วย (เดิมหายไปจาก audit ทั้งหมด)
      await recordUsage(env, p.name, 0, true, 0, String(err.message).slice(0, 120));
      // error ที่ปลุก circuit breaker แล้วใน provider (429/4006) — ข้ามไป provider ถัดไปทันที ไม่รอเวลาเปล่า
      if (cooldownUntil(p.name)) continue;
    }
  }
  const e = new Error(reasons.join(" | ") || "ไม่มี provider ที่พร้อมใช้");
  e.reasons = reasons;
  throw e;
}

async function routeToModel(env, { persona, userMessage, channelContext = "" }) {
  let personaText = String(persona.systemPrompt ?? "");
  try { const { buildSystemPrompt } = await import("../conversation/persona.js"); personaText = await buildSystemPrompt(persona, env); } catch { /* dynamic พัง → ใช้ค่านิ่ง */ }
  const system = personaText + (channelContext ? `\n\n[บริบท]\n${channelContext}` : "");
  try {
    const { text } = await chatModel(env, {
      system,
      messages: [{ role: "user", content: userMessage }],
      model: persona.model,
    });
    return _(text);
  } catch (err) {
    const ex = explainError(err.message);
    return (
      `⚠️ ตอบไม่สำเร็จในตอนนี้ครับ/ค่ะ — ระบบยังออนไลน์อยู่ และจะลองใหม่เองในรอบถัดไป\n` +
      `**ปัญหาคือ:** ${ex.summary}\n` +
      `**แนวทาง:** ${ex.hint}\n` +
      `||-# รายละเอียดเชิงเทคนิคสำหรับนักพัฒนา: ${String(err.message).slice(0, 400)}||`
    );
  }
}

async function selfTest(env) {
  const out = [];
  for (const p of [groqProvider(env), geminiProvider(env), workersAIProvider(env)]) {
    if (!p.available) {
      out.push(`⬜ ${p.name} (ไม่ได้ตั้ง key)`);
      continue;
    }
    const t0 = Date.now();
    try {
      const reply = await p.call({
        system: "ตอบสั้นๆ",
        messages: [{ role: "user", content: "สวัสดี" }],
        temperature: 0.2,
        maxTokens: 40,
      });
      out.push(reply ? `✅ ${p.name} ตอบได้จริง (${Date.now() - t0}ms)` : `⚠️ ${p.name} ตอบกลับว่างเปล่า`);
    } catch (err) {
      out.push(`❌ ${p.name}: ${String(err.message).slice(0, 120)}`);
    }
  }
  return out;
}

// ลำดับโมเดล Groq ที่ใช้ได้จริง (ตรวจกับ /models ของบัญชี 20/12/2026)
// - gpt-oss-120b: ตัวหลัก
// - qwen/qwen3.8-27b: สำรองเมื่อ 120b โดน rate limit ทั้งสอง key
// - gpt-oss-20b: ตัดออก — ตอบ 400 "model called a tool" ทุกครั้งบน Groq (พฤติกรรมโมเดล ไม่ใช่ config)
const GROQ_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
];

const GROQ_LIMIT = new Map(); // model -> { rem, resetAt, need } อ่านจาก header x-ratelimit-*

const GROQ_PREFERRED = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"]; // ใช้เป็นสำรองเฉพาะที่ Groq ยืนยันว่ามีอยู่จริง (groq_available)

function parseDur(s) {
    if (!s) return 0;
    let ms = 0;
    for (const mt of String(s).matchAll(/([\d.]+)(ms|h|m|s)/g)) {
      const v = parseFloat(mt[1]);
      ms += mt[2] === "h" ? v * 36e5 : mt[2] === "m" ? v * 6e4 : mt[2] === "s" ? v * 1e3 : v;
    }
    return ms;
  }

function sleep(ms) { return new Promise((res) => setTimeout(res, ms)); }

async function recordUsage(env, modelName, tokens, isErr, cached = 0, why = "") {
    // agent_usage เข้าไม่ได้ด้วย key ปัจจุบัน (RLS) — บันทึกลง agent_audit แทน
    // รูปแบบ: role=system, tool=model:<ชื่อ>, result="tokens=N cached=M" — ดูสถิติได้ด้วย db_select
    // v8.1: cached = จำนวน token ที่โดน prompt cache ของ Groq (ไม่นับโควตา) — วัดได้ว่าแคชทำงานจริง
    // v8.1b: why = สาเหตุตอนล้ม (เช่น "429 ra=600s rem=0") — แยก TPM/TPD/401 ได้จาก audit เลย
    try {
      await audit(env, "system", `model:${modelName}`, { tokens: tokens || 0, cached: cached || 0 }, !isErr, isErr ? `error ${why || "?"} tokens=${tokens || 0}` : `tokens=${tokens || 0}${cached ? ` cached=${cached}` : ""}${why ? ` ${why}` : ""}`);
    } catch (e) { /* บันทึกไม่ได้ไม่ให้กระทบงานหลัก */ }
    // v18: บันทึกลงบัญชีโควตารายวันด้วย (ตัวเดียวกับที่ใช้ตรวจงบก่อนเรียก)
    try { await recordQuota(env, providerOf(modelName), { tokens: tokens || 0, ok: !isErr, kind: QUOTA_KIND }); } catch { /* ไม่กระทบงานหลัก */ }
  }


    const GROQ_STATE = new Map();
    const GROQ_NEXT_SLOT = new Map();
    // v9.1 (ปัญหา 2): gap ระหว่าง call ต่อคีย์ ปรับตาม token คงเหลือจริง (TPM 8K/org งบใหม่)
    //   เหลือมาก → 350ms พอ · เหลือ <2 เท่าของความต้องการ → ยืดเป็น 2-4 วิ กันโดน 429 ก่อนเกิด
    //   (audit จริง: 429 ra=3-37s ถี่แม้ยิง 2-6 call/นาที = โดน TPM ไม่ใช่ RPM)
    const GROQ_MIN_GAP_MS = 350;
    let GROQ_RR = 0;
    // ระยะ 3 (v11) token bucket: จำกัดอัตราส่งของเราเอง *ก่อน* โดน 429 — ไม่ใช่รอแล้วค่อยรักษา
    //   งบใหม่ของ Groq (14 ธ.ค. 2026) = RPM 10/org — เดิมเรายิงได้ 5-6 call/นาที/คีย์แล้วโดน 429 รัว
    //   เพราะ TPM 8K โดนก่อน RPM เสมอ (call เราหนัก ~3K token/call) กติกาใหม่: ต่อคีย์ ให้เบิกได้
    //   5 call/นาที (เผื่อหัว RPM 50% กันนาทีที่ burst) — เกินนั้นเลือกคีย์อื่น/ไปชั้นอื่นของบันได
    //   bucket อยู่ใน isolate (Map) — พอ isolate รีเซ็ตก็เริ่มใหม่ ยอมรับได้เพราะเป็น "เพดานกันเพ้อ"
    //   ไม่ใช่ตัวนับโควตาจริง (ตัวจริงคือ header x-ratelimit-* ที่อ่านทุก response)
    const GROQ_BUCKET = new Map(); // keyId → [t1..t5] จุดเวลา 5 call ล่าสุด
    const GROQ_BUCKET_SIZE = 5;
    const GROQ_BUCKET_WINDOW_MS = 60e3;
    function bucketFull(keyId, now = Date.now()) {
      const ts = (GROQ_BUCKET.get(keyId) ?? []).filter((t) => now - t < GROQ_BUCKET_WINDOW_MS);
      GROQ_BUCKET.set(keyId, ts);
      return ts.length >= GROQ_BUCKET_SIZE;
    }
    function bucketTake(keyId) {
      const ts = GROQ_BUCKET.get(keyId) ?? [];
      ts.push(Date.now());
      GROQ_BUCKET.set(keyId, ts);
    }
    // ระยะ 3 (v11) เพดานของ Workers AI ด้วย — กันเผา 10K neurons/วันหมดกลางวัน:
    //   งาน agent 1 task ≈ 3-8 call ปล่อยตามใจแล้วคิวหนักเผาได้ทั้งก้อนในชั่วโมงเดียว
    //   กติกา: ≤ 30 call/นาที ผ่าน binding (แค่กัน burst ไม่ใช่โควตาจริง — 4006 เป็นตัวตัดจริง)
    const WAI_BUCKET = [];
    const WAI_BUCKET_SIZE = 30;
    const WAI_BUCKET_WINDOW_MS = 60e3;
    function waiBucketFull(now = Date.now()) {
      while (WAI_BUCKET.length && now - WAI_BUCKET[0] > WAI_BUCKET_WINDOW_MS) WAI_BUCKET.shift();
      return WAI_BUCKET.length >= WAI_BUCKET_SIZE;
    }
    // v8.2 sticky key: ยึดคีย์เดียวต่อโมเดลจนกว่าจะพัง เพื่อให้ prompt cache ของ Groq (ผูกกับองค์กร) ได้ prefix เดิมต่อเนื่อง
    // การสลับคีย์=สลับองค์กรทุก call ทำให้ cached=0 ทั้ง 418 call (งานวิจัยรอบ 2, 24 ธ.ค.) — ต้นทุนคือโควตารวมเหลือใช้ไม่พร้อมกันชั่วขณะ แลกกับแคชฟรี
    let GROQ_STICKY = new Map(); // model -> keyId (หน่วยความจำ isolate) + persist ลง agent_config เพื่อข้าม cold start
    const STICKY_TTL_MS = 90 * 60e3; // ยึดยาวสุด 90 นาที (แคช Groq หมดอายุ 2 ชม. — เก็บให้อยู่ในช่วงมีชีวิต)

    function groqKeys(env) {
      return [env.GROQ_API_KEY, env.GROQ_API_KEY_2]
        .map((key, i) => (key ? { id: "k" + (i + 1), key } : null))
        .filter(Boolean);
    }
    const cdName = (model, keyId) => `groq|${model}|${keyId}`;
    // v8.2: อ่าน sticky ที่ persist ไว้ (ข้าม cold start) — รูปแบบ "k1:1740000000000"
    function loadSticky(cfg, model) {
      const raw = cfg?.[`groq_sticky_${model}`];
      if (!raw) return null;
      const m = String(raw).match(/^(k\d):(\d+)$/);
      if (!m) return null;
      const [, keyId, at] = m;
      if (Date.now() - Number(at) > STICKY_TTL_MS) return null;
      return keyId;
    }
    function saveSticky(env, model, keyId) {
      GROQ_STICKY.set(model, keyId);
      setConfig(env, `groq_sticky_${model}`, `${keyId}:${Date.now()}`).catch(() => {});
    }
    function clearSticky(env, model) {
      GROQ_STICKY.delete(model);
      setConfig(env, `groq_sticky_${model}`, "").catch(() => {});
    }

    function pickKey(keys, model, tried, cfg) {
      const now = Date.now();
      // v9.1: 403 IP-level → พักทั้ง provider (cd_groq) ทุกคีย์หยุดยิง ไม่มีการยิงเปล่าระหว่างรอ
      if (cooldownUntil("groq")) return null;
      // v8.2 sticky: มีคีย์ที่กำลังยึดอยู่และยังไม่พัง/ไม่ถูกลองแล้ว → ใช้ต่อทันที (ไม่สนคะแนนโควตา)
      // ระยะ 3: sticky ก็ต้องเคารพ bucket ด้วย — ไม่งั้นคีย์ยึดถูกยิงรัวเกิน 5/นาทีจนโดน 429 ทั้งที่กันไว้แล้ว
      let stickyId = GROQ_STICKY.get(model) || loadSticky(cfg, model);
      if (stickyId && !tried.has(stickyId) && !cooldownUntil(cdName(model, stickyId)) && !bucketFull(stickyId)) {
        const k = keys.find((x) => x.id === stickyId);
        if (k) return k;
      }
      const ready = keys.filter((k) => !tried.has(k.id) && !cooldownUntil(cdName(model, k.id)));
      // ระยะ 3: คีย์ที่ bucket เต็ม (5 call/นาที) = ไม่พร้อมในรอบนี้ — ให้คีย์อื่นหรือชั้นอื่นรับ
      const readyNoBucket = ready.filter((k) => !bucketFull(k.id));
      const pool = readyNoBucket.length ? readyNoBucket : ready; // ทุกคีย์เต็มหมด → ยอมรอ gap เดิม (ดีกว่าไปชั้นอื่นทันที เพราะโควตาจริงยังอาจเหลือ)
      if (!pool.length) return null;
      const score = (k) => {
        const st = GROQ_STATE.get(k.id + "|" + model);
        if (!st || st.resetAt <= now) return Infinity;
        return st.rem >= st.need ? st.rem : -1;
      };
      // v14 ระยะ 3 (เลี่ยงล่วงหน้า): คีย์ที่ rem เหลือไม่ถึง 1.5 เท่าของความต้องการ = กำลังจะโดน 429
      //   ถ้ามีคีย์อื่นใน pool ที่ rem ยังเพียงพอ → ตัดคีย์เสี่ยงออกก่อนเลือก (เลี่ยง แทนรอโดนแล้วพัก)
      //   ทุกคีย์เสี่ยงหมด → ใช้เดิมตามลำดับคะแนน (ยังดีกว่ากระโดดไป provider อื่นทันที)
      const safePool = pool.filter((k) => { const s = score(k); return s === Infinity || s >= 1.5 * 3000; });
      const finalPool = safePool.length ? safePool : pool;
      finalPool.sort((a, b) => score(b) - score(a));
      const top = score(finalPool[0]);
      const tied = finalPool.filter((k) => score(k) === top);
      return tied[GROQ_RR++ % tied.length];
    }

    async function reserveSlot(keyId, model) {
      const now = Date.now();
      // v9.1: gap แบบปรับตัว — ถ้า token เหลือน้อย (ใกล้ติด TPM 8K) ยืดช่วงห่างเป็นวินาที
      const st = GROQ_STATE.get(keyId + "|" + model);
      const low = st && st.rem < (st.need || 3000) * 2.5;
      const gap = low ? 2000 + Math.floor(Math.random() * 2000) : GROQ_MIN_GAP_MS + Math.floor(Math.random() * 150); // jitter ทุก call
      const at = Math.max(now, GROQ_NEXT_SLOT.get(keyId) || 0);
      GROQ_NEXT_SLOT.set(keyId, at + gap);
      if (at > now) await sleep(at - now);
      bucketTake(keyId); // ระยะ 3: จดจ่ายหน้า bucket หลังรอ gap เสร็จ (call นี้กำลังจะยิงจริง)
    }

    async function groqRequest(env, payload, cfg) {
      const model = payload.model;
      const keys = groqKeys(env);
      const tried = new Set();
      let last = null;
      for (;;) {
        const k = pickKey(keys, model, tried, cfg);
        if (!k) break;
        tried.add(k.id);
        // v8.2: ยึดคีย์นี้ต่อ (แคช prefix ของ org เดิม) — เฉพาะเมื่อได้คีย์จากการเลือกใหม่ ไม่ใช่ครั้งแรกของ sticky เดิม
        if (GROQ_STICKY.get(model) !== k.id) saveSticky(env, model, k.id);
        await reserveSlot(k.id, model);
        let res, bodyTxt;
        try {
          res = await withTimeout(fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: GROQ_HEADERS(k.key),
            body: JSON.stringify(payload),
          }));
          bodyTxt = await res.text();
        } catch (e) {
          last = { networkError: String(e.message), keyId: k.id };
          recordProviderFail("groq"); // v10: network error ติดๆ = วงจรเปิด ให้ provider อื่นรับก่อน
          continue;
        }
        let json = null;
        try { json = JSON.parse(bodyTxt); } catch {}
        const remH = res.headers.get("x-ratelimit-remaining-tokens");
        if (remH !== null) {
          const stKey = k.id + "|" + model;
          const prev = GROQ_STATE.get(stKey);
          const resetAt = Date.now() + parseDur(res.headers.get("x-ratelimit-reset-tokens"));
          GROQ_STATE.set(stKey, {
            rem: Number(remH),
            resetAt,
            need: Math.max(json?.usage?.total_tokens || 0, prev?.need || 0, 3000),
          });
          // v14 ระยะ 3 (Quota Meter): persist ทันทีที่รู้ — isolate ถัดไป (cron ใหม่) เลือก key ได้ถูกตั้งแต่ call แรก
          persistQuota(env, k.id, model, Number(remH), Math.max(json?.usage?.total_tokens || 0, prev?.need || 0, 3000), resetAt).catch(() => {});
        }
        const retryAfter = Number(res.headers.get("retry-after")) || 0;
        const out = { res, bodyTxt, json, retryAfter, keyId: k.id };
        if (res.status === 429 || res.status === 401 || res.status === 403) {
          const msg = String(json?.error?.message || bodyTxt).replace(/\s+/g, " ");
          let waitMs = retryAfter * 1000 || parseDur((msg.match(/try again in ([0-9hms.]+)/i) || [])[1]);
          // v9.1 (ปัญหา 2 ของ owner): แยกวิธีจัดการตามชนิดความล้มเหลว
          //   · 429 = โควตา (TPM 8K/RPM 10 ต่อ org ตามงบใหม่ 14 ธ.ค. 2026) → เคารพ retry-after เป็นพื้น + jitter
          //   · 403 แบบไม่มี detail (Forbidden เปล่าๆ) = IP แชร์ของ Cloudflare Workers โดน edge ของ Groq
          //     บล็อกชั่วคราว (พิสูจน์จาก pattern: ทั้ง 2 องค์กร+ทุกโมเดลล้มพร้อมกัน, ra=? rem=?)
          //     → การยิงซ้ำเร็วๆ ยิ่งเข้าโซน WAF ต้องพักยาว 10-15 นาที + jitter และพักทั้ง provider
          //     ไม่ใช่ราย key (ปัญหาอยู่ที่ IP ไม่ใช่คีย์ — เดิมพักพร้อมกันเป๊ะแล้วตื่นพร้อมกันเป๊ะ = burst ซ้ำ)
          //   · 401 = คีย์เสีย (ถาวร) → พักยาว
          if (res.status === 429) {
            // v17 hotfix (28 ธ.ค. 2026 — บั๊ก "พักโมเดลทุกชั้น" ทั้งวัน):
            //   เดิมบีบทุก 429 เหลือสูงสุด 5 นาที แม้จะเป็น "โควตารายวันหมด" (TPD 1k/วัน สมัยใหม่
            //   หรือ Token Exhausted) → ตื่นทุก 5 นาที ยิง 429 ซ้ำ วนทั้งวัน = ลุกไหม้โควตา
            //   ใหม่: แยกชนิดโควตา — รายวันพักถึงเที่ยงคืน UTC จริง · รายนาทีคง 5 นาทีตามเดิม
            const daily = /tokens? per day|TPD|daily|Token Exhausted|exceeded your current quota/i.test(msg);
            if (daily) {
              waitMs = msUntilUtcMidnight();
              setCooldown("groq", waitMs); // รายวัน = ทั้ง org หมดพร้อมกัน → พักทั้ง provider ไม่ใช่ราย key
              await persistCooldown(env, "groq", waitMs);
            } else {
              waitMs = waitMs || 20e3; // Groq ไม่ให้ ra บางครั้ง — ค่าเริ่มต้น 20 วิ (TPM window กว้างกว่านั้น)
              waitMs = jitterMs(Math.min(Math.max(waitMs, 5e3), 5 * 60e3));
            }
          } else if (res.status === 403) {
            waitMs = jitterMs((10 + Math.floor(Math.random() * 5)) * 60e3); // 10-15 นาที + jitter
            setCooldown("groq", waitMs); // พักทั้ง provider ที่ระดับ IP — ทุก key หยุดยิงไปเลย
            await persistCooldown(env, "groq", waitMs);
          } else { // 401
            waitMs = 60 * 60e3;
          }
          setCooldown(cdName(model, k.id), waitMs);
          await persistCooldown(env, cdName(model, k.id), waitMs);
          if (GROQ_STICKY.get(model) === k.id) clearSticky(env, model); // v8.2: คีย์ที่ยึดอยู่พัง → ปล่อยให้เลือกใหม่รอบถัดไป
          const remH2 = res.headers.get("x-ratelimit-remaining-tokens");
          // v20: จำแนกประเภทความล้มเหลว (quota/auth/transient) — auth = พัก 6 ชม. ต่อ provider ไม่ retry เปล่า
          const clsG = classifyModelFailure(res.status, msg);
          await recordModelFailure(env, "groq", model, clsG, msg).catch(() => {});
          await recordUsage(env, model, 0, true, 0, `cls=${clsG} ${res.status} ra=${retryAfter || "?"}s rem=${remH2 ?? "?"} key=${k.id} ${msg.slice(0, 80)}`);
          last = out;
          continue;
        }
        return out;
      }
      return last || { allCooling: true };
    }

    function groqProvider(env, model = {}) {
      const keys = groqKeys(env);
      return {
        name: "groq",
        available: keys.length > 0,
        async call({ system, messages, temperature, maxTokens }) {
          const extra = String(LIVE_CFG.groq_models || "").split(",").map((x) => x.trim()).filter(Boolean);
          let avail = [];
          try { avail = Array.isArray(LIVE_CFG.groq_available) ? LIVE_CFG.groq_available : JSON.parse(LIVE_CFG.groq_available || "[]"); } catch {}
          const fallbacks = GROQ_PREFERRED.filter((x) => avail.includes(x));
          const models = [...new Set([model?.groq, ...GROQ_MODELS, ...extra, ...fallbacks].filter(Boolean))];
          const attempts = [];
          const strictReminder = {
            role: "user",
            content: 'เตือนสำคัญ: ห้ามใช้รูปแบบ function-calling/tool-call ของ API เด็ดขาด — ไม่มีเครื่องมือจริงถูกลงทะเบียนไว้กับ API คุณต้อง "พิมพ์" คำตอบเป็นข้อความ JSON ธรรมดาใน content เท่านั้น: {"tool":"ชื่อ","args":{...}} เพื่อเรียกเครื่องมือ หรือ {"final":"คำตอบ"} เพื่อจบ และห้ามปล่อย content ว่างเด็ดขาด',
          };
          for (const modelName of models) {
            const short = modelName.split("/").pop();
            const untils = keys.map((k) => cooldownUntil(cdName(modelName, k.id)));
            if (untils.every(Boolean)) {
              attempts.push(`${short}: ทุก key พักถึง ${new Date(Math.min(...untils)).toISOString().slice(11, 19)} UTC`);
              continue;
            }
            const isReasoning = modelName.includes("gpt-oss") || modelName.includes("qwen3");
            for (const round of [1, 2]) {
              try {
                const roundMs = Date.now(); // v14 ระยะ 1: จับเวลาต่อรอบ
                const payload = {
                  model: modelName,
                  messages: round === 1 ? [{ role: "system", content: system }, ...messages] : [{ role: "system", content: system }, ...messages, strictReminder],
                  temperature,
                  tool_choice: "none",
                  response_format: { type: "json_object" },
                  ...(modelName.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
                };
                if (!isReasoning) payload.max_tokens = maxTokens;
                const r = await groqRequest(env, payload, LIVE_CFG);
                if (r.allCooling) { attempts.push(`${short}: ทุก key พัก`); break; }
                if (r.networkError) { attempts.push(`${short}: ${r.networkError.slice(0, 80)}`); break; }
                const { res, bodyTxt, json, keyId } = r;
                if (!res.ok) {
                  const err = json?.error || {};
                  const msg = String(err.message || bodyTxt).replace(/\s+/g, " ");
                  attempts.push(`${short}/${keyId}/r${round}: ${res.status} ${msg.slice(0, 170)}`);
                  if (res.status === 429 || res.status === 401 || res.status === 403) break;
                  if (res.status === 400 && err.failed_generation) {
                    const fg = String(err.failed_generation).trim();
                    if (fg) return fg;
                  }
                  if (res.status === 400 && round === 1) continue;
                  break;
                }
                const content = json?.choices?.[0]?.message?.content;
                const cachedTk = json?.usage?.prompt_tokens_info?.cached_tokens ?? json?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
                // v14 ระยะ 1 (Latency Tracer): ทุก call สำเร็จบันทึก ms= จริง — วิเคราะห์ p50/p95 ได้จาก audit
                await recordUsage(env, modelName, json?.usage?.total_tokens || 0, false, cachedTk, `ms=${Date.now() - roundMs} key=${keyId}`);
                if (content && String(content).trim()) return content;
                attempts.push(`${short}/${keyId}/r${round}: empty (finish=${json?.choices?.[0]?.finish_reason ?? "?"})`);
                if (round === 1) continue;
                break;
              } catch (err) {
                attempts.push(`${short}/r${round}: ${String(err.message).slice(0, 80)}`);
                if (round === 1) continue;
                break;
              }
            }
          }
          throw new Error("groq ทุกโมเดล/ทุก key ล้มเหลว — " + attempts.join(" | "));
        },
      };
    }

    async function refreshGroqModels(env) {
      const keys = groqKeys(env);
      if (!keys.length) return;
      let lastErr;
      for (const k of keys) {
        const res = await fetch("https://api.groq.com/openai/v1/models", { headers: GROQ_HEADERS(k.key) });
        if (!res.ok) { lastErr = "groq models " + res.status; continue; }
        const j = await res.json();
        const ids = (j.data || []).filter((x) => x.active !== false).map((x) => x.id);
        await setConfig(env, "groq_available", ids);
        return ids;
      }
      throw new Error(lastErr);
    }
  

function geminiProvider(env, model = {}) {
  return {
    name: "gemini",
    available: !!env.GEMINI_API_KEY,
    async call({ system, messages, temperature, maxTokens }) {
      const res = await withTimeout(
        fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model?.gemini ?? "gemini-2.0-flash"}:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              system_instruction: { parts: [{ text: system }] },
              contents: messages.map((m) => ({
                role: m.role === "assistant" ? "model" : "user",
                parts: [{ text: m.content }],
              })),
              generationConfig: { maxOutputTokens: maxTokens, temperature },
            }),
          }
        )
      );
      if (!res.ok) throw new Error(`gemini ${res.status}`);
      return (await res.json()).candidates?.[0]?.content?.parts?.[0]?.text;
    },
  };
}

function mistralProvider(env, model = {}) {
  const key = env.MISTRAL_API_KEY || LIVE_CFG.mistral_api_key;
  return {
    name: "mistral",
    available: !!key,
    async call({ system, messages, temperature, maxTokens }) {
      const res = await withTimeout(fetch("https://api.mistral.ai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: model?.mistral ?? "mistral-small-latest",
          messages: [{ role: "system", content: system }, ...messages],
          temperature, max_tokens: maxTokens,
        }),
      }), 20e3);
      if (!res.ok) throw new Error(`mistral ${res.status}`);
      const j = await res.json();
      return j?.choices?.[0]?.message?.content ?? "";
    },
  };
}

function workersAIProvider(env, model = {}) {
  return {
    name: "workers-ai",
    available: !!env.AI || !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID),
    async call({ system, messages, temperature, maxTokens }) {
      const payload = [{ role: "system", content: system }, ...messages];
      // ใช้ binding เป็นหัวใจ (โหมดเดียวต่อโมเดล) — โหมด rest เป็นเสริมเฉพาะเมื่อไม่มี binding
      const modes = env.AI ? ["binding"] : [env.CF_API_TOKEN && env.CF_ACCOUNT_ID ? "rest" : null].filter(Boolean);
      const models = [...new Set([...(Array.isArray(model?.workersAi) ? model.workersAi : []), ...WORKERS_AI_MODELS].filter(Boolean))];
      const attempts = [];
      for (const modelName of models) {
        for (const mode of modes) {
          try {
            let raw;
            if (mode === "binding") {
              raw = await withTimeout(env.AI.run(modelName, { messages: payload, max_tokens: maxTokens, temperature }));
            } else {
              const res = await withTimeout(
                fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/run/${modelName}`, {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${env.CF_API_TOKEN}`,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({ messages: payload, max_tokens: maxTokens, temperature }),
                })
              );
              if (!res.ok) throw new Error(`http ${res.status}`);
              raw = await res.json();
            }
            const text = extractText(raw);
            if (text && String(text).trim()) return text;
            attempts.push(`${modelName.split("/").pop()}/${mode}: empty`);
          } catch (err) {
            attempts.push(`${modelName.split("/").pop()}/${mode}: ${String(err.message).slice(0, 80)}`);
            // โควตารายวันหมด (4006) → ปลุก circuit breaker พักทั้ง provider จนถึงเที่ยงคืน UTC — ไม่ยิงเปล่าทุก step
            if (String(err.message).includes("4006") || String(err.message).toLowerCase().includes("daily free allocation")) {
              setCooldown("workers-ai", msUntilUtcMidnight());
              await persistCooldown(env, "workers-ai", msUntilUtcMidnight());
              throw new Error("workers-ai โควตารายวันหมด (4006) — พักจนถึงเที่ยงคืน UTC (07:00 ไทย)");
            }
          }
        }
      }
      throw new Error(attempts.join("; "));
    },
  };
}

// ─── v15 Provider Mesh: preflight ก่อนแจ้งผู้ใช้ว่า "โควตาหมด" ───
// ปัญหาจริง (owner รายงาน + audit 7 วัน): error โควตา 247 รายการ มี 31 ครั้งที่ระบบยอมแพ้ทั้งที่
//   ยังมี provider สำรองที่ "ยังไม่เคยถูกลองจริง" ในรอบนั้น — ผู้ใช้เลยได้ยิน "โควตาหมด" ทั้งที่ถามตอบได้
// กติกาใหม่ (ตามแบบแผน v15 สายเสาที่ 1): ห้ามแจ้งผู้ใช้ว่าระบบพัก จนกว่าจะพิสูจน์ครบ 2 ชั้น —
//   (ก) ไม่มี provider ใด "พร้อม" ตาม cooldown/bucket ในหน่วยความจำ + config (cd_*)
//   (ข) probe จริง 1 token ไปชั้นสำรองอย่างน้อย 1 ชั้นที่ยังไม่พัก — ยืนยันว่าพังจริง ไม่ใช่แค่คาดเดา
//   probe ถูกออกแบบให้ถูกที่สุด: ข้อความสั้นสุด 1-2 token ผ่านเส้นทางเดียวกับ production (เคยพิสูจน์แล้วว่า
//   preflight ต้องเลียนแบบ toolChat เป๊ะจึงจะไม่โดน 403 — โน้ต groqProbe 25 ธ.ค.)
async function providersReadyCheck(env) {
  const t0 = Date.now();
  const layers = [];
  // (ก) ประเมินจาก cooldown ก่อน — ถ้ามีชั้นที่ยังไม่พักเลย ก็ยังไม่จำเป็นต้อง probe ลึก
  const groqCooling = cooldownUntil("groq");
  const waiCooling = cooldownUntil("workers-ai");
  const groqKeysArr = groqKeys(env);
  const anyKeyLive = groqKeysArr.some((k) => !cooldownUntil(`groq|openai/gpt-oss-120b|${k.id}`) && !bucketFull(k.id));
  layers.push({ name: "workers-ai", cooling: !!waiCooling, hasBinding: !!env.AI });
  layers.push({ name: "groq", cooling: !!groqCooling, keys: groqKeysArr.length, anyKeyLive });

  // (ข) probe จริงเฉพาะชั้นที่ "ยังไม่พักตามบัญชี" — ยืนยันว่าใช้ได้จริง (กัน stale cooldown หลอก)
  const probe = async (name) => {
    try {
      if (name === "workers-ai" && env.AI) {
        const raw = await withTimeout(env.AI.run(WORKERS_AI_MODELS[0], {
          messages: [{ role: "user", content: "1" }], max_tokens: 1,
        }), 8e3);
        const t = extractText(raw);
        return { name, ok: !!(t || raw), ms: Date.now() - t0 };
      }
      if (name === "groq" && groqKeysArr.length && anyKeyLive) {
        // เลียนแบบ toolChat เป๊ะ (มี tools) — preflight เปล่าๆ โดน 403 ทุกครั้ง (พิสูจน์แล้ว 25 ธ.ค.)
        const pf = await withTimeout(fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: GROQ_HEADERS(groqKeysArr[0].key),
          body: JSON.stringify({
            model: "openai/gpt-oss-120b",
            messages: [{ role: "user", content: "1" }],
            tools: [{ type: "function", function: { name: "ping", description: "ping", parameters: { type: "object", properties: {} } } }],
            tool_choice: "auto",
            parallel_tool_calls: true,
            max_completion_tokens: 8,
            reasoning_effort: "low",
          }),
        }), 8e3);
        return { name, ok: pf.status < 500 && pf.status !== 429 && pf.status !== 403 && pf.status !== 401, status: pf.status, ms: Date.now() - t0 };
      }
      return { name, ok: false, skipped: true };
    } catch (e) {
      return { name, ok: false, error: String(e.message).slice(0, 80) };
    }
  };
  const toProbe = layers.filter((l) => !l.cooling && ((l.name === "workers-ai" && l.hasBinding) || (l.name === "groq" && l.anyKeyLive))).map((l) => l.name);

  // v18: จำกัด probe จริงไม่เกิน 4 ครั้ง/วัน — เดิม preflight ถูกเรียก 342 ครั้ง/วัน
  //   (ทุกครั้งคือ 1 call จริงไป Workers AI/Groq = เปลืองโควตาทั้งที่รู้ผลอยู่แล้ว)
  const cfg = await getConfig(env).catch(() => ({}));
  const today = new Date().toISOString().slice(0, 10);
  const probeDay = cfg.probe_day === today ? Number(cfg.probe_count || 0) : 0;
  const PROBE_CAP = 4;
  if (probeDay >= PROBE_CAP) {
    return {
      anyReady: false,
      layers: layers.map((l) => ({ ...l, probed: null })),
      verdict: "ALL_DEAD_VERIFIED",
      ms: Date.now() - t0,
      probeCapped: true,
    };
  }

  const probed = [];
  for (const name of toProbe.slice(0, 2)) probed.push(await probe(name)); // จำกัด 2 ชั้น — งบเวลา
  if (probed.length) {
    await setConfig(env, "probe_day", today).catch(() => {});
    await setConfig(env, "probe_count", probeDay + 1).catch(() => {});
  }
  const anyReady = probed.some((p) => p.ok);
  const out = {
    anyReady,
    layers: layers.map((l) => ({ ...l, probed: probed.find((p) => p.name === l.name) ?? null })),
    verdict: anyReady ? "PROVIDER_READY" : "ALL_DEAD_VERIFIED",
    ms: Date.now() - t0,
  };
  // v18: บันทึก audit เฉพาะเมื่อ probe จริงหรือ verdict เปลี่ยน — ลด noise รายร้อยเหตุการณ์/วัน
  const changed = String(cfg.last_mesh_verdict || "") !== out.verdict;
  if (probed.length || changed) {
    await recordUsage(env, "provider_mesh_preflight", 0, false, 0, `${out.verdict} ${out.ms}ms ${probed.map((p) => `${p.name}:${p.ok ? "ok" : "dead"}`).join(",") || "none-probed"}`);
    if (changed) await setConfig(env, "last_mesh_verdict", out.verdict).catch(() => {});
  }
  return out;
}

// ─── Engine v2: native tool-calling — บันได 5 ชั้น (ระยะ 3, 26 ธ.ค. 2026) ───
// หลักฐานที่นำไปสู่ดีไซน์นี้ (baseline 19-26 ธ.ค. 2026):
//   · call โมเดลพัง 431/1000 — gpt-oss-120b บน Groq โดน 429 ถึง 233 ครั้ง (63% ของ error)
//   · toolChat (เครื่องยนต์หลักของทุก task) เดิมใช้ Groq อย่างเดียว = คอขวดเดียว
//   · Workers AI มีความจุ 10K neurons/วันนอนนิ่ง (7 วันใช้สำเร็จแค่ 34 call ไม่เคยโดน 4006)
//   · probe จริงผ่าน AI binding (26 ธ.ค. 03:16 UTC): llama-3.3-70b-fp8-fast (847ms) และ
//     gpt-oss-120b (1,326ms) รองรับ native tool-calling เต็มรูปแบบ (tool_calls ครบ id+args)
//   · Gemini: ไม่มี GEMINI_API_KEY บน secrets — ตัดออกจากบันได tool-calling (เหลือเป็น
//     fallback ของ chatModel เมื่อ owner เพิ่ม key ในอนาคต)
// ลำดับใหม่:
//   T1 Workers AI llama-3.3-70b-fp8-fast (เร็ว ฟรี ความจุนอนนิ่ง)
//   T2 Workers AI gpt-oss-120b (ฉลาดกว่า เผื่อ T1 โดน 4006 โควตาวัน)
//   T3 Groq gpt-oss-120b (เครื่องยนต์เดิม — sticky key + โควตาต่อคีย์ทั้งชุดยังใช้ต่อ)
//   T4 Groq โมเดลสำรอง (qwen3.8-27b + รายชื่อจาก groq_models config)
// circuit breaker ทั้งชุดเดิม (COOLDOWN/FAIL_STREAK + persist ข้าม isolate) ใช้ร่วมกันทุกชั้น

// Workers AI คืน message ในรูป OpenAI-compatible (choices[0].message) — ตรงตามที่ toolChat ต้องการ
// ยกเว้น tool_calls.arguments เป็นสตริง JSON เหมือนกัน → แปลงขั้นสุดท้ายที่เดียว
async function workersAIToolCall(env, { system, messages, tools, modelName, maxTokens }) {
  const t0 = Date.now();
  const raw = await withTimeout(env.AI.run(modelName, {
    messages: [{ role: "system", content: system }, ...messages],
    tools,
    tool_choice: "auto",
    max_tokens: maxTokens,
    temperature: 0.3,
  }), 25e3);
  const j = typeof raw === "string" ? JSON.parse(raw) : raw;
  const message = j?.choices?.[0]?.message;
  if (!message) throw new Error(`workers-ai ${modelName.split("/").pop()} ตอบกลับไม่มี message`);
  // ว่างเปล่าทั้ง content และ tool_calls = ไม่มีอะไรกลับมาเลย → ให้ toolChat ไต่ชั้นถัดไป (ไม่ใช่สำเร็จ)
  if (!String(message.content ?? "").trim() && !message.tool_calls?.length) {
    throw new Error(`workers-ai ${modelName.split("/").pop()} ตอบกลับว่าง (ไม่มี content/tool_calls)`);
  }
  // โควตาหมด (4006) → โยนให้ breaker พักทั้ง provider จนถึงเที่ยงคืน UTC ตามเดิม
  const raw2 = JSON.stringify(j);
  if (raw2.includes("4006") || raw2.toLowerCase().includes("daily free allocation")) {
    throw new Error(`workers-ai โควตารายวันหมด (4006) — พักจนถึงเที่ยงคืน UTC (07:00 ไทย)`);
  }
  const tokens = j?.usage?.total_tokens || j?.usage?.prompt_tokens + j?.usage?.completion_tokens || 0;
  await recordUsage(env, modelName, tokens, false, 0, `${Date.now() - t0}ms`);
  return { message, model: modelName, tokens, cached: 0 };
}

async function toolChat(env, { system, messages, tools, maxTokens = 2000, kind = "auto" }) {
  QUOTA_KIND = kind; // v19.1: บันทึกงบแยก user/auto
  LIVE_CFG = await loadCooldowns(env);
  const attempts = [];

  // ── ชั้น Z.ai GLM Flash (v18): ฟรี + tool calling ผ่านการทดสอบจริง ──
  //   ลำดับขึ้นกับชนิดงาน: งานอัตโนมัติ (kind="auto") ใช้ Z.ai ก่อนเพื่อเก็บโควตา Workers AI/Groq
  //   งานผู้ใช้ (kind="user") ใช้ Workers AI ก่อนเพื่อความเร็ว (Z.ai จาก Cloudflare บางครั้งช้า)
  //   ไม่มี key = ผ่านเงียบไปชั้นถัดไป · งบโควตาจาก Quota Governor
  const tryZai = async () => {
    try {
      const zb = await canSpend(env, "zai");
      if (!zb.ok) { attempts.push(`zai: งบวันนี้หมด (${zb.used}/${zb.cap})`); return null; }
      const zr = await zaiToolLayer(env, { system, messages, tools, maxTokens }, attempts, recordUsage);
      return zr || null;
    } catch (e) { attempts.push("zai: " + String(e.message).slice(0, 60)); return null; }
  };
  if (kind !== "user") {
    const zr = await tryZai();
    if (zr) return zr;
  }

  // ── ชั้น v19: Mistral / Gemini (OpenAI-compatible) — เพิ่มความจุฟรีเมื่อมี key ──
  //   งานอัตโนมัติ: ใช้ก่อน Workers AI/Groq เพื่อเก็บโควตาของชั้นเร็วไว้ให้ผู้ใช้
  //   งานผู้ใช้: ใช้หลัง Groq (เร็วก่อน) และหลัง Z.ai
  const tryExtra = async (name, fn) => {
    try {
      const b = await canSpend(env, name);
      if (!b.ok) { attempts.push(`${name}: งบวันนี้หมด (${b.used}/${b.cap})`); return null; }
      const r = await fn(env, { system, messages, tools, maxTokens }, attempts, recordUsage);
      return r || null;
    } catch (e) { attempts.push(`${name}: ` + String(e.message).slice(0, 60)); return null; }
  };
  if (kind !== "user") {
    const mr = await tryExtra("mistral", mistralToolLayer);
    if (mr) return mr;
    const gr = await tryExtra("gemini", geminiToolLayer);
    if (gr) return gr;
  }

  // ── ชั้น T1/T2: Workers AI (ผ่าน AI binding — ไม่กินโควตา Groq เลย) ──
  const wb = await canSpend(env, "workers-ai").catch(() => ({ ok: true }));
  if (env.AI && wb.ok) {
    for (const modelName of WORKERS_AI_MODELS) {
      if (WAI_TOOL_UNSUPPORTED.has(modelName)) continue; // v19.4: โมเดลนี้ไม่รองรับ tool-calling (isolate นี้)
      // v20: โมเดลที่ถูกข้ามถาวรข้าม isolate (persist ใน agent_config) — กันเรียกซ้ำทุกวัน
      const skipReason = await modelSkippedReason(env, "workers-ai", modelName).catch(() => null);
      if (skipReason) { attempts.push(`${modelName.split("/").pop()}: [v20] ${skipReason.slice(0, 70)}`); continue; }
      if (cooldownUntil("workers-ai")) break; // โควตา 4006 พักทั้ง provider
      if (waiBucketFull()) { // ระยะ 3: burst เกิน 30 call/นาที — ส่งต่อให้ Groq แทนการเผา neurons รัว
        attempts.push(`workers-ai: เพดานชั่วคราว ${WAI_BUCKET_SIZE} call/นาที — ไปชั้นถัดไป`);
        break;
      }
      const short = modelName.split("/").pop();
      try {
        const r = await workersAIToolCall(env, { system, messages, tools, modelName, maxTokens });
        WAI_BUCKET.push(Date.now()); // จดจ่ายหน้าเมื่อยิงจริง
        if (r.message) return r;
        attempts.push(`${short}: ตอบกลับว่าง`);
      } catch (err) {
        WAI_BUCKET.push(Date.now()); // พลาดก็นับ — กัน retry รัวทำ 4006 เร็วขึ้น
        attempts.push(`${short}: ${String(err.message).slice(0, 90)}`);
        // v20: จำแนกประเภทความล้มเหลว (capability/quota/auth/transient) แล้วจด persist ต่อโมเดล
        const cls = classifyModelFailure(undefined, String(err.message));
        await recordModelFailure(env, "workers-ai", modelName, cls, String(err.message)).catch(() => {});
        // v19.4 + v20: capability (5006/oneOf) = โมเดลนี้ไม่รองรับ tool-calling — ข้ามถาวร (ทั้ง isolate และข้ามวัน)
        if (cls === "capability") {
          WAI_TOOL_UNSUPPORTED.add(modelName);
          continue;
        }
        recordProviderFail("workers-ai");
        // 4006 = โควตารายวันหมด → พักทั้ง provider จนถึงเที่ยงคืน UTC (ไม่ยิงเปล่าทุก step)
        if (String(err.message).includes("4006") || String(err.message).includes("daily free allocation")) {
          const ms = msUntilUtcMidnight();
          setCooldown("workers-ai", ms);
          await persistCooldown(env, "workers-ai", ms);
          break; // ข้ามไป Groq ทันที ไม่ลองโมเดลที่สองของ CF
        }
        if (cooldownUntil("workers-ai")) break;
      }
    }
  }

  // งานผู้ใช้: ถ้า Workers AI ไม่สำเร็จ → ลอง Z.ai ก่อนไป Groq (Z.ai ฟรีและมี tool calling)
  if (kind === "user") {
    const zr = await tryZai();
    if (zr) return zr;
  }

  // ── ชั้น T3/T4: Groq (เครื่องยนต์เดิม — sticky key + reserveSlot + โควตาต่อคีย์×โมเดล) ──
  //   v18: ลดบทบาทเป็นชั้นสำรอง + ตรวจงบก่อน (แพลนฟรีเหลือ 100 คำขอ/วัน/โมเดล)
  const gb = await canSpend(env, "groq").catch(() => ({ ok: true }));
  if (!gb.ok) attempts.push(`groq: งบวันนี้หมด (${gb.used}/${gb.cap})`);
  const extra = String(LIVE_CFG.groq_models || "").split(",").map((x) => x.trim()).filter(Boolean);
  let avail = [];
  try { avail = Array.isArray(LIVE_CFG.groq_available) ? LIVE_CFG.groq_available : JSON.parse(LIVE_CFG.groq_available || "[]"); } catch {}
  const models = gb.ok ? [...new Set([...GROQ_MODELS, ...extra, ...GROQ_PREFERRED.filter((x) => avail.includes(x))])] : [];
  for (const modelName of models) {
    const short = modelName.split("/").pop();
    // v20: โมเดลที่ถูกข้ามถาวร (capability) หรือพักด้วยเหตุ auth — ข้ามไปเลยไม่เสียเวลายิง
    const skipG = await modelSkippedReason(env, "groq", modelName).catch(() => null);
    if (skipG) { attempts.push(`${short}: [v20] ${skipG.slice(0, 70)}`); continue; }
    const payload = {
      model: modelName,
      messages: [{ role: "system", content: system }, ...messages],
      tools,
      tool_choice: "auto",
      parallel_tool_calls: true,
      temperature: 0.3,
      max_completion_tokens: maxTokens,
      ...(modelName.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
    };
    try {
      const t0 = Date.now(); // v14 ระยะ 1: จับเวลาจริงต่อโมเดล (เริ่มนับก่อน reserveSlot รวม)
      const r = await groqRequest(env, payload, LIVE_CFG);
      const callMs = Date.now() - t0;
      if (r.allCooling) { attempts.push(`${short}: ทุก key พัก`); continue; }
      if (r.networkError) { attempts.push(`${short}: ${r.networkError.slice(0, 80)}`); continue; }
      if (!r.res.ok) { attempts.push(`${short}/${r.keyId}: ${r.res.status} ${String(r.json?.error?.message || r.bodyTxt).replace(/\s+/g, " ").slice(0, 170)}`); continue; }
      const message = r.json?.choices?.[0]?.message;
      const tokens = r.json?.usage?.total_tokens || 0;
      // v8.1: อ่าน cached_tokens (Groq ใช้ prompt_tokens_info — รองรับชื่อ prompt_tokens_details ของสเปก OpenAI ด้วย)
      const cached = r.json?.usage?.prompt_tokens_info?.cached_tokens ?? r.json?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      // v14 ระยะ 1 (Latency Tracer): ms= จริงทุก call — วัด p50/p95 จาก audit ได้เลย
      await recordUsage(env, modelName, tokens, false, cached, `ms=${callMs} key=${r.keyId}`);
      if (message) return { message, model: modelName, tokens, cached };
      attempts.push(`${short}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`${short}: ${String(err.message).slice(0, 80)}`);
    }
  }

  // งานผู้ใช้: หลัง Groq ไม่สำเร็จ → ลอง Mistral/Gemini (ถ้ามี key) ก่อน OpenRouter
  if (kind === "user") {
    const mr = await tryExtra("mistral", mistralToolLayer);
    if (mr) return mr;
    const gr = await tryExtra("gemini", geminiToolLayer);
    if (gr) return gr;
  }

  // ── ชั้น T6 (v16 P2-1): OpenRouter :free — OpenAI-compatible สำรอง
  //   ใช้เมื่อมี key เท่านั้น (secret OPENROUTER_API_KEY หรือ config ชื่อเดียวกัน)
  //   ไม่มี key = ผ่านเงียบ ไม่กระทบระบบเดิม (Z.ai ย้ายขึ้นเป็นชั้น T0 แล้ว)
  try {
    const or = await openRouterToolLayer(env, { system, messages, tools, maxTokens }, attempts, recordUsage);
    if (or) return or;
  } catch (e) { attempts.push("openrouter: " + String(e.message).slice(0, 60)); }

  throw new Error("tool-calling ล้มเหลวทุกชั้น (zai → workers-ai → groq → openrouter) — " + (attempts.join(" | ") || "ไม่มีโมเดลพร้อมใช้"));
}

// ─────────────────────────────────────────────────────────────────────────────
// v8.4 cache probe (แผนรอบ 5): ทดสอบ prompt caching ของ Groq แบบแยกตัวแปร
//
// คำถามที่ต้องตอบให้จบ (จากรายงานรอบ 4):
//   cached_tokens=0 ทุก call ทั้งที่ sticky key ยึดคีย์เดิมแล้ว เพราะอะไร?
//
// หลักฐานภายนอกที่รวบรวมไว้ (ค้นเมื่อ 25 ธ.ค. 2026):
//   · GroqDocs: แคชอัตโนมัติ, ความยาวขั้นต่ำ 128-1024 token ตามโมเดล, อายุ ~2 ชม.
//   · GroqDocs: "Changes to cached sections, including tool_choice and image usage,
//     will invalidate the cache" — tool_choice เปลี่ยน = แคชพัง (ของเราคงที่ "auto")
//   · litellm#16129 (Nov 2025): gpt-oss แฟมิลี่แจ้ง cached_tokens=0 ตลอดแม้ prefix ซ้ำเป๊ะ
//     (known issue ที่ยังไม่มีใครตอบ — ปิดโดย stale bot)
//
// probe นี้ยิงตรงเข้า Groq ด้วย payload ที่เราคุมทุก byte: คีย์เดียวกัน (คีย์แรก), prefix
// เหมือนกันเป๊ะระหว่าง call, ต่างกันทีละตัวแปร แล้วอ่าน usage ดิบกลับมาให้ดูเต็มๆ
// ผลลัพธ์ที่ออกมาจะตัดสินได้ว่า: (ก) ระบบเราส่งอะไรทำให้แคชไม่เกิด (ข) Groq ไม่แคชงาน
// แบบเรา (tools array) หรือ (ค) Groq แคชจริงแต่รายงาน cached_tokens ผิด
// ─────────────────────────────────────────────────────────────────────────────
async function groqProbe(env) {
  const model = "openai/gpt-oss-120b";
  const keys = [env.GROQ_API_KEY, env.GROQ_API_KEY_2].filter(Boolean);
  if (!keys.length) return { error: "ไม่มี GROQ key" };
  // ใช้คีย์แรกที่ยังไม่โดนปฏิเสธ: ยิง preflight ก่อน — คีย์ไหนตอบ != 403 ใช้คีย์นั้นทั้งชุด
  //   (พบจากการทดลองจริง 25 ธ.ค. 03:00: preflight แบบไม่มี tools โดน 403 ทุกครั้ง ขณะที่คำขอของ
  //    toolChat ที่มี tools+tool_choice ผ่านในเวลาเดียวกัน — คีย์คู่นี้ถูกจำกัดให้ใช้เฉพาะ tool-calling
  //    แก้: preflight ต้องเลียนแบบ toolChat เป๊ะ: มี system + tools + tool_choice + parallel_tool_calls)
  const pfTool = [{
    type: "function",
    function: {
      name: "probe_ping",
      description: "ทดสอบการเรียกเครื่องมือ",
      parameters: { type: "object", properties: { msg: { type: "string", description: "ข้อความ" } }, required: ["msg"] },
    },
  }];
  let key = keys[0], keyId = "k1", preflight = null;
  for (let i = 0; i < keys.length; i++) {
    const pf = await withTimeout(fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { ...GROQ_HEADERS(keys[i]) },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: "คุณคือผู้ช่วยตรวจสอบระบบ ตอบสั้นๆ" },
          { role: "user", content: "ping" },
        ],
        tools: pfTool,
        tool_choice: "auto",
        parallel_tool_calls: true,
        temperature: 0.3,
        max_completion_tokens: 200,
        reasoning_effort: "low",
      }),
    }), 20e3);
    preflight = { key: "k" + (i + 1), status: pf.status };
    if (pf.status !== 403 && pf.status !== 401) { key = keys[i]; keyId = "k" + (i + 1); break; }
    key = keys[i + 1]; keyId = "k" + (i + 2);
  }
  if (!key) return { error: "ทุกคีย์โดนปฏิเสธ (403/401)", preflight };

  // prefix ยาวกว่าเกณฑ์สูงสุด 1,024 token แน่นอน — ประมาณ ~1,400 token (ไทย ~3.2 chars/tok)
  const longSystem = "คุณคือผู้ช่วยทดสอบแคชของระบบ ORDIVERITH " + ("โปรดจำข้อความอ้างอิงนี้ไว้ใช้ตลอดทั้งบทสนทนา: รหัสอ้างอิงคือ ORD-CACHE-2026-PROBE และค่าเซตนี้ต้องถูกใช้ซ้ำในทุกคำตอบเพื่อความสม่ำเสมอของผลทดสอบ ").repeat(10);
  const shortSystem = "คุณคือผู้ช่วยทดสอบ ตอบสั้นๆ";
  // เครื่องมือจำลอง 1 ตัว ขนาดเล็ก (เหมือนระบบจริงที่ส่ง tools ทุก call)
  const oneTool = [{
    type: "function",
    function: {
      name: "probe_ping",
      description: "ทดสอบการเรียกเครื่องมือ",
      parameters: { type: "object", properties: { msg: { type: "string", description: "ข้อความ" } }, required: ["msg"] },
    },
  }];

  const shots = [
    // (A) ไม่มี tools, system ยาว — เคสพื้นฐานที่ Groq อ้างว่าแคชอัตโนมัติ
    { name: "A1_long_notools", system: longSystem, tools: null, waitMs: 2000 },
    { name: "A2_long_notools", system: longSystem, tools: null, waitMs: 2000 },
    // (B) มี tools, system ยาว — เคสของระบบเราจริง
    { name: "B1_long_tools", system: longSystem, tools: oneTool, waitMs: 2000 },
    { name: "B2_long_tools", system: longSystem, tools: oneTool, waitMs: 2000 },
    // (C) ไม่มี tools, system สั้น — เคสควรไม่แคช (ต่ำกว่าเกณฑ์) = กลุ่มควบคุมลบ
    { name: "C1_short_notools", system: shortSystem, tools: null, waitMs: 2000 },
    { name: "C2_short_notools", system: shortSystem, tools: null, waitMs: 2000 },
  ];

  const out = { model, keyId, preflight, shots: [], note: "A/B ต่างกันที่ tools เท่านั้น; ทุกคู่ prefix เหมือนเป๊ะ; C คือกลุ่มควบคุม (ควร cached=0)" };
  for (const s of shots) {
    const payload = {
      model,
      messages: [
        { role: "system", content: s.system },
        { role: "user", content: `คำถามที่ ${s.name}: ตอบคำเดียวว่า "ok" พอ` },
      ],
      temperature: 0.3,
      max_completion_tokens: 200,
      reasoning_effort: "low",
    };
    if (s.tools) { payload.tools = s.tools; payload.tool_choice = "auto"; }
    const t0 = Date.now();
    try {
      const res = await withTimeout(fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: GROQ_HEADERS(key),
        body: JSON.stringify(payload),
      }), 30e3);
      const json = await res.json().catch(() => ({}));
      out.shots.push({
        name: s.name,
        status: res.status,
        ms: Date.now() - t0,
        usage: json?.usage ?? null,
        cached: json?.usage?.prompt_tokens_info?.cached_tokens ?? json?.usage?.prompt_tokens_details?.cached_tokens ?? null,
        finish: json?.choices?.[0]?.finish_reason ?? null,
      });
    } catch (err) {
      out.shots.push({ name: s.name, error: String(err.message).slice(0, 200) });
    }
    await sleep(s.waitMs);
  }
  // บันทึกลง audit เหมือนการเรียกปกติ — ให้เห็นในสายตาเดียวกับสถิติอื่น
  const summary = out.shots.map((x) => `${x.name}:${x.cached ?? "?"}c/${x.ms ?? "?"}ms`).join(" | ").slice(0, 350);
  await recordUsage(env, `${model}|probe`, 0, false, 0, summary);
  return out;
}

// ─── ระยะ 3 (v11): probe ความสามารถ tool-calling ของ provider ที่ไม่ใช่ Groq ───
//   เหตุผล: baseline 7 วัน (19-26 ธ.ค. 2026) พบ call โมเดลพัง 431/1000 — ตัวการหลักคือ
//   gpt-oss-120b บน Groq โดน 429 ถึง 233 ครั้ง ขณะที่ toolChat (เครื่องยนต์หลักของ agent)
//   ใช้ Groq อย่างเดียว เพราะต้องการ native tool-calling
//   ก่อนเลื่อน Workers AI / Gemini ขึ้นเป็นชั้นแรกของ toolChat ต้องพิสูจน์จริงผ่าน
//   AI binding (REST ใช้ไม่ได้ — token ปัจจุบัน scope เฉพาะ Workers deploy)
//   วิธีใช้: POST /internal/providers-probe (ผูก x-internal-secret เหมือน endpoint อื่น)
async function providersProbe(env) {
  const out = { at: new Date().toISOString(), workers: [], gemini: null };
  const TOOLS = [{
    type: "function",
    function: {
      name: "get_server_stats",
      description: "ดึงสถิติเซิร์ฟเวอร์ Discord ปัจจุบัน",
      parameters: { type: "object", properties: { days: { type: "integer", description: "จำนวนวันย้อนหลัง" } }, required: ["days"] },
    },
  }];
  const MESSAGES = [
    { role: "system", content: "คุณคือผู้ช่วยบริหารเซิร์ฟเวอร์ Discord ตอบภาษาไทย เมื่อต้องการข้อมูลจริง ให้เรียกเครื่องมือ" },
    { role: "user", content: "ช่วยเช็คสถิติเซิร์ฟเวอร์ 7 วันล่าสุดที" },
  ];

  // Workers AI ทุกโมเดลหลัก — ผ่าน AI binding เท่านั้น (โหมดเดียวที่ production ใช้จริง)
  if (env.AI) {
    for (const model of WORKERS_AI_MODELS) {
      const t0 = Date.now();
      try {
        const raw = await withTimeout(env.AI.run(model, {
          messages: MESSAGES,
          tools: TOOLS,
          tool_choice: "auto",
          max_tokens: 300,
          temperature: 0.3,
        }), 30e3);
        const j = typeof raw === "string" ? JSON.parse(raw) : raw;
        // Workers AI คืนหลายรูปแบบ: choices[0].message (OpenAI-compatible) หรือ result.response
        const msg = j?.choices?.[0]?.message ?? (typeof j?.result?.response === "string" ? null : null);
        const text = extractText(j);
        out.workers.push({
          model, ms: Date.now() - t0,
          native_tool_calls: msg?.tool_calls ? JSON.stringify(msg.tool_calls).slice(0, 300) : null,
          message_keys: msg ? Object.keys(msg) : null,
          top_keys: j && typeof j === "object" ? Object.keys(j).slice(0, 12) : String(j).slice(0, 80),
          content_preview: String(msg?.content ?? text ?? "").slice(0, 200),
        });
      } catch (e) {
        out.workers.push({ model, ms: Date.now() - t0, error: String(e.message).slice(0, 200) });
      }
    }
  } else {
    out.workers.push({ error: "ไม่มี AI binding" });
  }

  // Gemini — function calling ผ่าน field tools ของ generateContent (รูปแบบต่างจาก OpenAI)
  if (env.GEMINI_API_KEY) {
    const t0 = Date.now();
    try {
      const res = await withTimeout(fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: MESSAGES[0].content }] },
            contents: [{ role: "user", parts: [{ text: MESSAGES[1].content }] }],
            tools: [{ function_declarations: TOOLS.map(t => ({
              name: t.function.name,
              description: t.function.description,
              parameters: { type: "OBJECT", properties: { days: { type: "INTEGER", description: "จำนวนวันย้อนหลัง" } }, required: ["days"] },
            })) }],
            generationConfig: { maxOutputTokens: 300, temperature: 0.3 },
          }),
        }
      ), 30e3);
      const j = await res.json().catch(() => ({}));
      const part = j?.candidates?.[0]?.content?.parts?.find?.((p) => p.functionCall);
      out.gemini = {
        ms: Date.now() - t0, status: res.status,
        function_call: part?.functionCall ? JSON.stringify(part.functionCall).slice(0, 300) : null,
        text_preview: String(j?.candidates?.[0]?.content?.parts?.[0]?.text ?? "").slice(0, 150),
      };
    } catch (e) {
      out.gemini = { error: String(e.message).slice(0, 200) };
    }
  }
  return out;
}

// ── v17 hotfix: มองเห็นสถานะชั้นโมเดลจากภายนอก (loop.js ใช้คำนวณเวลารีเซ็ตจริง · /status ใช้แสดงผล) ──
//   คืน { allCooling, nextOpenAt (ms epoch หรือ null), layers: [{name, cooling, until}] }
//   อ่านจาก COOLDOWN ในหน่วยความจำ (ถูก loadCooldowns เติมจาก cd_* ทุกครั้งก่อน toolChat แล้ว)
function meshCoolingSnapshot(env) {
  const layers = [];
  let nextOpenAt = null;
  const push = (name, coolingUntil) => {
    const until = coolingUntil || 0;
    layers.push({ name, cooling: !!until, until: until || null });
    if (until && (nextOpenAt === null || until < nextOpenAt)) nextOpenAt = until;
  };
  push("workers-ai", cooldownUntil("workers-ai"));
  // Groq: พักทั้ง provider (cd_groq) หรือทุก key×โมเดลพักพร้อมกัน
  const gAll = cooldownUntil("groq");
  if (gAll) {
    push("groq", gAll);
  } else {
    const keys = groqKeys(env);
    const perKey = keys.map((k) => cooldownUntil(`groq|openai/gpt-oss-120b|${k.id}`)).filter(Boolean);
    push("groq", perKey.length && perKey.length === keys.length ? Math.min(...perKey) : 0);
  }
  return { allCooling: layers.every((l) => l.cooling), nextOpenAt, layers };
}

export {
  WORKERS_AI_MODELS,
  chatModel,
  cooldownUntil,
  _resetBreakerForTest,
  toolChat,
  explainError,
  extractText,
  routeToModel,
  selfTest,
  refreshGroqModels,
  groqProbe,
  providersProbe,
  providersReadyCheck,
  meshCoolingSnapshot,
};
