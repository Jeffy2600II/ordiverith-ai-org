import { trim as _ } from "./util.js";
import { getConfig, setConfig, sb, audit } from "./db.js";
let LIVE_CFG = {};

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
    return cfg || {};
  } catch { return {}; }
}
function cooldownUntil(name) { const until = COOLDOWN.get(name) || 0; return Date.now() < until ? until : 0; }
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

async function chatModel(env, { system, messages, model = {}, temperature = 0.45, maxTokens = 1100 }) {
  const providers = [groqProvider(env, model), geminiProvider(env, model), workersAIProvider(env, model)];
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
      // v8.4: บันทึกทุก provider ที่ตอบสำเร็จ (เดิมบันทึกแค่ Groq) — สถิติ token/latency ครบสายตา
      //   gemini/workers-ai ไม่มี usage แบบละเอียด → ประมาณจากข้อความ (~3.5 chars/token ผสมไทย-อังกฤษ)
      //   และวัดเวลาตอบจริง (ms) มาด้วย เพื่อเทียบความเร็วระหว่าง provider
      const estTok = Math.round((String(system ?? "").length + messages.reduce((s, m) => s + String(m.content ?? "").length, 0) + String(text ?? "").length) / 3.5);
      await recordUsage(env, `${p.name}:${p.name === "groq" ? (model?.groq ?? "default") : p.name === "gemini" ? (model?.gemini ?? "gemini-2.0-flash") : "cf"}`, estTok, false, 0, `${Date.now() - t0}ms`);
      if (text && String(text).trim()) return { text: String(text).trim(), provider: p.name };
      reasons.push(`${p.name}: ตอบกลับว่างเปล่า`);
    } catch (err) {
      console.error(`provider ${p.name} failed:`, err.message);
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
  const system = persona.systemPrompt + (channelContext ? `\n\n[บริบท]\n${channelContext}` : "");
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
  }


    const GROQ_STATE = new Map();
    const GROQ_NEXT_SLOT = new Map();
    // v9.1 (ปัญหา 2): gap ระหว่าง call ต่อคีย์ ปรับตาม token คงเหลือจริง (TPM 8K/org งบใหม่)
    //   เหลือมาก → 350ms พอ · เหลือ <2 เท่าของความต้องการ → ยืดเป็น 2-4 วิ กันโดน 429 ก่อนเกิด
    //   (audit จริง: 429 ra=3-37s ถี่แม้ยิง 2-6 call/นาที = โดน TPM ไม่ใช่ RPM)
    const GROQ_MIN_GAP_MS = 350;
    let GROQ_RR = 0;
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
      let stickyId = GROQ_STICKY.get(model) || loadSticky(cfg, model);
      if (stickyId && !tried.has(stickyId) && !cooldownUntil(cdName(model, stickyId))) {
        const k = keys.find((x) => x.id === stickyId);
        if (k) return k;
      }
      const ready = keys.filter((k) => !tried.has(k.id) && !cooldownUntil(cdName(model, k.id)));
      if (!ready.length) return null;
      const score = (k) => {
        const st = GROQ_STATE.get(k.id + "|" + model);
        if (!st || st.resetAt <= now) return Infinity;
        return st.rem >= st.need ? st.rem : -1;
      };
      ready.sort((a, b) => score(b) - score(a));
      const top = score(ready[0]);
      const tied = ready.filter((k) => score(k) === top);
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
            headers: { Authorization: `Bearer ${k.key}`, "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }));
          bodyTxt = await res.text();
        } catch (e) {
          last = { networkError: String(e.message), keyId: k.id };
          continue;
        }
        let json = null;
        try { json = JSON.parse(bodyTxt); } catch {}
        const remH = res.headers.get("x-ratelimit-remaining-tokens");
        if (remH !== null) {
          const stKey = k.id + "|" + model;
          const prev = GROQ_STATE.get(stKey);
          GROQ_STATE.set(stKey, {
            rem: Number(remH),
            resetAt: Date.now() + parseDur(res.headers.get("x-ratelimit-reset-tokens")),
            need: Math.max(json?.usage?.total_tokens || 0, prev?.need || 0, 3000),
          });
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
            waitMs = waitMs || 20e3; // Groq ไม่ให้ ra บางครั้ง — ค่าเริ่มต้น 20 วิ (TPM window กว้างกว่านั้น)
            waitMs = jitterMs(Math.min(Math.max(waitMs, 5e3), 5 * 60e3));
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
          await recordUsage(env, model, 0, true, 0, `${res.status} ra=${retryAfter || "?"}s rem=${remH2 ?? "?"} key=${k.id} ${msg.slice(0, 90)}`);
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
                await recordUsage(env, modelName, json?.usage?.total_tokens || 0, false, cachedTk, `key=${keyId}`);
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
        const res = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${k.key}` } });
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

function workersAIProvider(env, model = {}) {
  return {
    name: "workers-ai",
    available: !!env.AI || !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID),
    async call({ system, messages, temperature, maxTokens }) {
      const payload = [{ role: "system", content: system }, ...messages];
      // ใช้ binding เป็นหัวใจ (โหมดเดียวต่อโมเดล) — โหมด rest เป็นเสริมเฉพาะเมื่อไม่มี binding
      const modes = env.AI ? ["binding"] : [env.CF_API_TOKEN && env.CF_ACCOUNT_ID ? "rest" : null].filter(Boolean);
      const models = [...new Set([model?.workersAi, ...WORKERS_AI_MODELS].filter(Boolean))];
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

// ─── Engine v2: native tool-calling (Groq) — 1 คำขอ ได้หลาย tool_calls ───
async function toolChat(env, { system, messages, tools, maxTokens = 2000 }) {
  LIVE_CFG = await loadCooldowns(env);
  const extra = String(LIVE_CFG.groq_models || "").split(",").map((x) => x.trim()).filter(Boolean);
  let avail = [];
  try { avail = Array.isArray(LIVE_CFG.groq_available) ? LIVE_CFG.groq_available : JSON.parse(LIVE_CFG.groq_available || "[]"); } catch {}
  const models = [...new Set([...GROQ_MODELS, ...extra, ...GROQ_PREFERRED.filter((x) => avail.includes(x))])];
  const attempts = [];
  for (const modelName of models) {
    const short = modelName.split("/").pop();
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
      const r = await groqRequest(env, payload, LIVE_CFG);
      if (r.allCooling) { attempts.push(`${short}: ทุก key พัก`); continue; }
      if (r.networkError) { attempts.push(`${short}: ${r.networkError.slice(0, 80)}`); continue; }
      if (!r.res.ok) { attempts.push(`${short}/${r.keyId}: ${r.res.status} ${String(r.json?.error?.message || r.bodyTxt).replace(/\s+/g, " ").slice(0, 170)}`); continue; }
      const message = r.json?.choices?.[0]?.message;
      const tokens = r.json?.usage?.total_tokens || 0;
      // v8.1: อ่าน cached_tokens (Groq ใช้ prompt_tokens_info — รองรับชื่อ prompt_tokens_details ของสเปก OpenAI ด้วย)
      const cached = r.json?.usage?.prompt_tokens_info?.cached_tokens ?? r.json?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      await recordUsage(env, modelName, tokens, false, cached, `key=${r.keyId}`);
      if (message) return { message, model: modelName, tokens, cached };
      attempts.push(`${short}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`${short}: ${String(err.message).slice(0, 80)}`);
    }
  }
  throw new Error("groq tool-calling ล้มเหลว — " + (attempts.join(" | ") || "ไม่มีโมเดลพร้อมใช้"));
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
      headers: { "Authorization": `Bearer ${keys[i]}`, "Content-Type": "application/json" },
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
        headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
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

export {
  WORKERS_AI_MODELS,
  chatModel,
  toolChat,
  explainError,
  extractText,
  routeToModel,
  selfTest,
  refreshGroqModels,
  groqProbe,
};
