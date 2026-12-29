// openaiCompat.js — v16 (P2-1): ชั้นโมเดลสำรองใหม่แบบ OpenAI-compatible
//   Z.ai (GLM Flash — ฟรีถาวร, docs.z.ai/guides/overview/pricing) และ
//   OpenRouter (:free — 50 req/วัน หรือ 1,000 req/วันเมื่อซื้อเครดิตสะสม $10,
//   openrouter.ai/docs/api-reference/limits)
//   ทั้งคู่ใช้โปรโตคอล /chat/completions แบบเดียวกับ Groq จึงเสียบ toolChat ต่อท้าย Groq ได้ตรง ๆ
//   key อ่านได้จาก 2 ที่: secret ของ Worker (ZAI_API_KEY / OPENROUTER_API_KEY) หรือ
//   Supabase config (zai_api_key / openrouter_api_key) — owner ใส่เองได้ด้วย /setconfig
//   ไม่มี key = available:false ผ่านเงียบ ๆ ไม่กระทบระบบเดิม

async function getCfgValue(env, cfgKeys) {
  // env secret ก่อน → แล้ว Supabase config (แบบ lazy import กัน circular)
  for (const k of cfgKeys.env) {
    if (env?.[k]) return env[k];
  }
  try {
    const { getConfig } = await import("../data/store.ts");
    for (const k of cfgKeys.db) {
      const v = await getConfig(env, k).catch(() => null);
      if (v) return v;
    }
  } catch { /* db ไม่พร้อม = ไม่มี key */ }
  return null;
}

// เรียก OpenAI-compatible endpoint แบบ tool-calling
//   คืน { message, model, tokens, cached } เหมือนชั้นอื่นของ toolChat ทุกประการ
async function openaiCompatToolCall(env, { endpoint, apiKey, model, system, messages, tools, maxTokens, extraHeaders = {}, timeoutMs = 30_000 }) {
  const t0 = Date.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, ...messages],
      tools,
      tool_choice: "auto",
      temperature: 0.3,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bodyTxt = await res.text();
  if (!res.ok) {
    const err = new Error(`${model}: ${res.status} ${bodyTxt.slice(0, 180)}`);
    err.status = res.status;
    throw err;
  }
  const j = JSON.parse(bodyTxt);
  const message = j?.choices?.[0]?.message;
  const tokens = j?.usage?.total_tokens || 0;
  if (!message) throw new Error(`${model}: ตอบกลับว่าง`);
  // v14 ระยะ 1: จับเวลาเหมือนชั้นอื่น (audit ผ่าน recordUsage ที่ caller)
  return { message, model, tokens, cached: 0, ms: Date.now() - t0, body: j };
}

// ── ชั้น T0 (v18): Z.ai GLM Flash (ฟรีถาวร — tool calling ทดสอบจริงแล้ว 28 ธ.ค. 2026) ──
const ZAI_MODELS = ["glm-4.5-flash", "glm-4.7-flash"];
let ZAI_PAUSE_UNTIL = 0; // 429/1305 = บริการหนาแน่น → พักชั่วคราวไม่ยิงซ้ำทุก call

async function zaiToolLayer(env, { system, messages, tools, maxTokens }, attempts, recordUsage) {
  if (Date.now() < ZAI_PAUSE_UNTIL) return false; // v18: หลีกบริการที่กำลังหนาแน่น (กัน latency สะสม)
  const key = await getCfgValue(env, { env: ["ZAI_API_KEY"], db: ["zai_api_key"] });
  if (!key) return false;
  for (const model of ZAI_MODELS) {
    try {
      const r = await openaiCompatToolCall(env, {
        endpoint: "https://api.z.ai/api/paas/v4/chat/completions",
        apiKey: key,
        model,
        system, messages, tools, maxTokens,
        timeoutMs: 12_000, // v18: Z.ai จาก Cloudflare บางครั้งช้า/หมดเวลา — ตัดเร็วเพื่อไปชั้นถัดไป
      });
      if (r.message) {
        if (recordUsage) await recordUsage(env, model, r.tokens, false, 0, `ms=${r.ms}`).catch(() => {});
        return r;
      }
      attempts.push(`zai/${model}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`zai/${model}: ${String(err.message).slice(0, 90)}`);
      // v18: 429/401/timeout จาก Z.ai (รวม 1302/1305) = บริการหนาแน่นหรือเครือข่ายไม่นิ่ง
      //   → พักทั้งชั้น 10 นาที ไม่ให้ทุก call ต้องรอ 12 วินาทีซ้ำ ๆ
      if (err.status === 429 || err.status === 401 || err.status === 408 || /timeout|aborted/i.test(String(err.message))) {
        ZAI_PAUSE_UNTIL = Date.now() + 10 * 60e3;
        break;
      }
    }
  }
  return false;
}

// ── ชั้น T6: OpenRouter :free (glm-5.3:free, intellect-4:free ฯลฯ — รองรับ tool calling) ──
const OR_FREE_MODELS = ["z-ai/glm-5.3:free", "minimaxai/minimax-m2:free"];

async function openRouterToolLayer(env, { system, messages, tools, maxTokens }, attempts, recordUsage) {
  const key = await getCfgValue(env, { env: ["OPENROUTER_API_KEY"], db: ["openrouter_api_key"] });
  if (!key) return false;
  for (const model of OR_FREE_MODELS) {
    try {
      const r = await openaiCompatToolCall(env, {
        endpoint: "https://openrouter.ai/api/v1/chat/completions",
        apiKey: key,
        model,
        system, messages, tools, maxTokens,
        extraHeaders: {
          "HTTP-Referer": "https://ordiverith.ai",
          "X-Title": "ORDIVERITH C-Suite",
        },
      });
      if (r.message) {
        if (recordUsage) await recordUsage(env, model, r.tokens, false, 0, `ms=${r.ms}`).catch(() => {});
        return r;
      }
      attempts.push(`openrouter/${model}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`openrouter/${model}: ${String(err.message).slice(0, 90)}`);
      // 401/402/429 = key ใช้ไม่ได้หรือโควตา :free หมด → หยุดยิงเปล่ารอบนี้
      if (err.status === 401 || err.status === 402 || err.status === 429) break;
    }
  }
  return false;
}


// ── ชั้น v19: Mistral (La Plateforme) — OpenAI-compatible, ฟรีจำนวนมากแต่ต้องมี key ──
const MISTRAL_MODELS = ["mistral-small-latest", "open-mistral-nemo"];
let MISTRAL_PAUSE_UNTIL = 0;
async function mistralToolLayer(env, { system, messages, tools, maxTokens }, attempts, recordUsage) {
  if (Date.now() < MISTRAL_PAUSE_UNTIL) return false;
  const key = await getCfgValue(env, { env: ["MISTRAL_API_KEY"], db: ["mistral_api_key"] });
  if (!key) return false;
  for (const model of MISTRAL_MODELS) {
    try {
      const r = await openaiCompatToolCall(env, {
        endpoint: "https://api.mistral.ai/v1/chat/completions",
        apiKey: key, model, system, messages, tools, maxTokens, timeoutMs: 15_000,
      });
      if (r.message) {
        if (recordUsage) await recordUsage(env, model, r.tokens, false, 0, `ms=${r.ms}`).catch(() => {});
        return r;
      }
      attempts.push(`mistral/${model}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`mistral/${model}: ${String(err.message).slice(0, 90)}`);
      if (err.status === 429 || err.status === 401 || err.status === 403) { MISTRAL_PAUSE_UNTIL = Date.now() + 10 * 60e3; break; }
    }
  }
  return false;
}

// ── ชั้น v19: Gemini (OpenAI-compatible endpoint) — ฟรีแต่ข้อมูลอาจถูกใช้ฝึกโมเดล ──
const GEMINI_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
let GEMINI_PAUSE_UNTIL = 0;
async function geminiToolLayer(env, { system, messages, tools, maxTokens }, attempts, recordUsage) {
  if (Date.now() < GEMINI_PAUSE_UNTIL) return false;
  const key = await getCfgValue(env, { env: ["GEMINI_API_KEY"], db: ["gemini_api_key"] });
  if (!key) return false;
  for (const model of GEMINI_MODELS) {
    try {
      const r = await openaiCompatToolCall(env, {
        endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        apiKey: key, model, system, messages, tools, maxTokens, timeoutMs: 15_000,
      });
      if (r.message) {
        if (recordUsage) await recordUsage(env, model, r.tokens, false, 0, `ms=${r.ms}`).catch(() => {});
        return r;
      }
      attempts.push(`gemini/${model}: ตอบกลับว่าง`);
    } catch (err) {
      attempts.push(`gemini/${model}: ${String(err.message).slice(0, 90)}`);
      if (err.status === 429 || err.status === 401 || err.status === 403) { GEMINI_PAUSE_UNTIL = Date.now() + 10 * 60e3; break; }
    }
  }
  return false;
}

export { zaiToolLayer, openRouterToolLayer, mistralToolLayer, geminiToolLayer, ZAI_MODELS, OR_FREE_MODELS, MISTRAL_MODELS, GEMINI_MODELS };
