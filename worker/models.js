import { trim as _ } from "./util.js";

const TIMEOUT_MS = 25e3;

// ลำดับโมเดลบน Workers AI: ฉลาดที่สุดก่อน แล้ว fallback ลงเรื่อย ๆ
const WORKERS_AI_MODELS = [
  "@cf/openai/gpt-oss-120b", // ฉลาดสุดบน Workers AI ฟรี (reasoning model)
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/meta/llama-3.1-8b-instruct",
];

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
  for (const p of providers) {
    if (!p.available) continue;
    try {
      const text = await p.call({ system, messages, temperature, maxTokens });
      if (text && String(text).trim()) return { text: String(text).trim(), provider: p.name };
      reasons.push(`${p.name}: ตอบกลับว่างเปล่า`);
    } catch (err) {
      console.error(`provider ${p.name} failed:`, err.message);
      reasons.push(`${p.name}: ${String(err.message).slice(0, 120)}`);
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
    return "⚠️ โมเดลทุกตัวตอบไม่สำเร็จตอนนี้ ลองใหม่อีกครั้งนะ (ระบบยังออนไลน์)\n-# สาเหตุ: " + err.message;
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

function groqProvider(env, model = {}) {
  return {
    name: "groq",
    available: !!env.GROQ_API_KEY,
    async call({ system, messages, temperature, maxTokens }) {
      const res = await withTimeout(
        fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.GROQ_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: model?.groq ?? "llama-3.3-70b-versatile",
            messages: [{ role: "system", content: system }, ...messages],
            temperature,
            max_tokens: maxTokens,
          }),
        })
      );
      if (!res.ok) throw new Error(`groq ${res.status}`);
      return (await res.json()).choices?.[0]?.message?.content;
    },
  };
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
      const models = [...new Set([model?.workersAi, ...WORKERS_AI_MODELS].filter(Boolean))];
      const attempts = [];
      for (const modelName of models) {
        for (const mode of [env.AI ? "binding" : null, env.CF_API_TOKEN && env.CF_ACCOUNT_ID ? "rest" : null]) {
          if (!mode) continue;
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
          }
        }
      }
      throw new Error(attempts.join("; "));
    },
  };
}

export {
  WORKERS_AI_MODELS,
  chatModel,
  extractText,
  routeToModel,
  selfTest,
};
