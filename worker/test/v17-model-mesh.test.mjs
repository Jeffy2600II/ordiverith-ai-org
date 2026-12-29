// test/v17-model-mesh.test.mjs — ชุดทดสอบชั้นโมเดลสำรอง T5/T6 (ระยะ 2D)
// เกณฑ์จากรายงาน v17: "งานที่เคยค้างรอโควตา เสร็จภายในงบเวลาเดิม · audit แสดง T5/T6 รับงานจริง"
//   (การพิสูจน์สุดท้ายต้องใส่ key จริง — ชุดนี้ตรวจว่า "โครงสร้างพร้อมใช้ทันทีที่ใส่ key")
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) openaiCompat.js: key อ่านได้จาก 2 แหล่ง (secret + config) ═══
const compat = readFileSync(new URL("../src/tools/providers-extra.js", import.meta.url), "utf8");
ok("T5 Z.ai: อ่าน key จาก secret ZAI_API_KEY หรือ config zai_api_key", compat.includes('env: ["ZAI_API_KEY"], db: ["zai_api_key"]'));
ok("T6 OpenRouter: อ่าน key จาก secret หรือ config openrouter_api_key", compat.includes('env: ["OPENROUTER_API_KEY"], db: ["openrouter_api_key"]'));
ok("ไม่มี key = return false ผ่านเงียบ (ระบบหลักไม่พึ่งพอ) — v19 มี 4 ชั้น", /if \(!key\) return false;/.test(compat) && (compat.match(/if \(!key\) return false;/g) || []).length === 4);
ok("Z.ai endpoint ถูก (api.z.ai/api/paas/v4)", compat.includes("https://api.z.ai/api/paas/v4/chat/completions"));
ok("OpenRouter endpoint ถูก + ส่ง HTTP-Referer/X-Title", compat.includes("https://openrouter.ai/api/v1/chat/completions") && compat.includes("X-Title"));
ok("T5 โมเดล GLM Flash (ฟรีถาวร)", compat.includes("glm-4.5-flash"));
ok("T6 โมเดล :free", compat.includes(":free"));

// ═══ 2) ลำดับชั้นโมเดล v18: zai → workers-ai → groq → openrouter ═══
const models = readFileSync(new URL("../src/mesh/mesh.js", import.meta.url), "utf8");
const zaiPos = models.indexOf("zaiToolLayer(env");
const orPos = models.indexOf("openRouterToolLayer(env");
const waiPos = models.indexOf("ชั้น T1/T2: Workers AI");
const groqPos = models.indexOf("ชั้น T3/T4: Groq");
ok("v18: Z.ai เป็นชั้นแรก (T0) ก่อน Workers AI", zaiPos > 0 && zaiPos < waiPos);
ok("v18: Groq อยู่หลัง Workers AI (T3/T4) — ลดบทบาทเป็นชั้นสำรอง", groqPos > waiPos);
ok("v18: OpenRouter อยู่ท้ายสุด", orPos > groqPos);
ok("T5/T6 คืน message รูปร่างเดียวกับชั้นอื่น (message, model, tokens, cached)", compat.includes("return { message, model, tokens, cached: 0, ms:") || compat.includes("message, model, tokens, cached"));

// ═══ 3) OpenRouter: 402/429 = หยุดยิงเปล่า (โควตา :free หมด) ═══
ok("T6: เจอ 402/429 → break ไม่ยิงโมเดลถัดไปเปล่า ๆ", /err\.status === 402 \|\| err\.status === 429\) break/.test(compat));

// ═══ 4) /status แสดงสถานะชั้นสำรอง + บอกวิธีใส่ key ═══
const idx = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
ok("/status: แสดง Z.ai พร้อม/ยังไม่ใส่ key", idx.includes("Z.ai GLM Flash พร้อม") && idx.includes("zai_api_key"));
ok("/status: แสดง OpenRouter พร้อม/ยังไม่ใส่ key", idx.includes("OpenRouter :free พร้อม") && idx.includes("openrouter_api_key"));
ok("/status: ลำดับโมเดลตรงโค้ดจริง v18 (zai → workers-ai → groq → openrouter)", idx.includes("zai → workers-ai → groq → openrouter"));
ok("/status: อ่าน key จากทั้ง secret และ config (เหมือน layer จริง)", idx.includes("env.ZAI_API_KEY || cfg.zai_api_key") && idx.includes("env.OPENROUTER_API_KEY || cfg.openrouter_api_key"));

// ═══ 5) audit: การใช้ T5/T6 ถูกบันทึก (recordUsage ส่ง ms= จริง) ═══
ok("T5/T6: บันทึก usage ผ่าน recordUsage (เห็นใน audit เหมือนชั้นอื่น)", compat.includes("recordUsage(env, model, r.tokens, false, 0, `ms=${r.ms}`)"));
ok("v18: Z.ai เจอ 429 → พักชั้น 5 นาที ไม่ยิงซ้ำทุก call", compat.includes("ZAI_PAUSE_UNTIL") && compat.includes("err.status === 429"));
ok("v18: ตรวจงบก่อนเรียก zai/workers-ai/groq (canSpend)", models.includes('canSpend(env, "zai")') && models.includes('canSpend(env, "workers-ai")') && models.includes('canSpend(env, "groq")'));
ok("v18: บันทึกบัญชีโควตาทุกการเรียก (recordQuota ใน recordUsage)", models.includes("recordQuota(env, providerOf(modelName)"));
ok("v18: จำกัด probe จริง 4 ครั้ง/วัน", models.includes("PROBE_CAP = 4") && models.includes("probeCapped"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
