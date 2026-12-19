import { trim as _ } from "./util.js";
import { getConfig, setConfig, sb } from "./db.js";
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
      const text = await p.call({ system, messages, temperature, maxTokens });
      if (text && String(text).trim()) return { text: String(text).trim(), provider: p.name };
      reasons.push(`${p.name}: ตอบกลับว่างเปล่า`);
    } catch (err) {
      console.error(`provider ${p.name} failed:`, err.message);
      reasons.push(`${p.name}: ${String(err.message).slice(0, 500)}`);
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

// ลำดับโมเดล Groq ที่ใช้ได้จริง (ตรวจแล้ว 19/12/2026)
// - gpt-oss-120b: ตอบจริงหลายงาน — ตัวหลัก
// - gpt-oss-20b: ตัดออก — ตอบ 400 "model called a tool" ทุกครั้งบน Groq (พฤติกรรมโมเดล ไม่ใช่ config)
const GROQ_MODELS = [
  "openai/gpt-oss-120b",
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

async function recordUsage(env, modelName, tokens, isErr) {
    try {
      const day = new Date().toISOString().slice(0, 10);
      const cur = (await sb(env, "GET", `agent_usage?day=eq.${day}&model=eq.${encodeURIComponent(modelName)}&select=calls,tokens,errors`))?.[0] || { calls: 0, tokens: 0, errors: 0 };
      await sb(env, "POST", "agent_usage?on_conflict=day,model", {
        day, model: modelName,
        calls: Number(cur.calls) + (isErr ? 0 : 1),
        tokens: Number(cur.tokens) + (tokens || 0),
        errors: Number(cur.errors) + (isErr ? 1 : 0),
      }, "resolution=merge-duplicates,return=minimal");
    } catch (e) { console.error("usage log failed:", e.message); }
  }


    const GROQ_STATE = new Map();
    const GROQ_NEXT_SLOT = new Map();
    const GROQ_MIN_GAP_MS = 350;
    let GROQ_RR = 0;

    function groqKeys(env) {
      return [env.GROQ_API_KEY, env.GROQ_API_KEY_2]
        .map((key, i) => (key ? { id: "k" + (i + 1), key } : null))
        .filter(Boolean);
    }
    const cdName = (model, keyId) => `groq|${model}|${keyId}`;

    function pickKey(keys, model, tried) {
      const now = Date.now();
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

    async function reserveSlot(keyId) {
      const now = Date.now();
      const at = Math.max(now, GROQ_NEXT_SLOT.get(keyId) || 0);
      GROQ_NEXT_SLOT.set(keyId, at + GROQ_MIN_GAP_MS);
      if (at > now) await sleep(at - now);
    }

    async function groqRequest(env, payload) {
      const model = payload.model;
      const keys = groqKeys(env);
      const tried = new Set();
      let last = null;
      for (;;) {
        const k = pickKey(keys, model, tried);
        if (!k) break;
        tried.add(k.id);
        await reserveSlot(k.id);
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
          if (res.status !== 429) waitMs = 10 * 60e3;
          waitMs = Math.min(Math.max(waitMs || 60e3, 5e3), 24 * 36e5);
          setCooldown(cdName(model, k.id), waitMs);
          await persistCooldown(env, cdName(model, k.id), waitMs);
          await recordUsage(env, model, 0, true);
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
                const r = await groqRequest(env, payload);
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
                await recordUsage(env, modelName, json?.usage?.total_tokens || 0, false);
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
      const r = await groqRequest(env, payload);
      if (r.allCooling) { attempts.push(`${short}: ทุก key พัก`); continue; }
      if (r.networkError) { attempts.push(`${short}: ${r.networkError.slice(0, 80)}`); continue; }
      if (!r.res.ok) { attempts.push(`${short}/${r.keyId}: ${r.res.status} ${String(r.json?.error?.message || r.bodyTxt).replace(/\s+/g, " ").slice(0, 170)}`); continue; }
      const message = r.json?.choices?.[0]?.message;
      const tokens = r.json?.usage?.total_tokens || 0;
      await recordUsage(env, modelName, tokens, false);
      if (message) return { message, model: modelName, tokens };
      attempts.push(`${short}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`${short}: ${String(err.message).slice(0, 80)}`);
    }
  }
  throw new Error("groq tool-calling ล้มเหลว — " + (attempts.join(" | ") || "ไม่มีโมเดลพร้อมใช้"));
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
};

