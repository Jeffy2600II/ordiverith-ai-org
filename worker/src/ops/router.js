// worker/src/ops/router.js — v19 Model Router: นโยบายเลือกผู้ให้บริการตามประเภทงาน ความเป็นส่วนตัว และความพร้อม
// ═══════════════════════════════════════════════════════════════════════════
// หลักการ (รายงาน v19 ข้อ 5.5): ไม่มี "โมเดลหลักตัวเดียว" — ทุกงานถูกจัดเส้นทางตาม 3 ปัจจัย
//   (1) ประเภทงาน: ผู้ใช้ต้องการเร็ว / อัตโนมัติทนช้าได้และควรประหยัด
//   (2) ความเป็นส่วนตัว: ข้อมูลอ่อนไหวห้ามไปชั้นฟรีที่อาจใช้ข้อมูลฝึกโมเดล
//   (3) ความพร้อม: ต้องมี key และไม่อยู่ในช่วงพัก (ตรวจเพิ่มใน mesh ผ่าน cooldown/งบ)
// โมดูลนี้เป็น "นโยบายล้วน" ไม่เรียกเครือข่าย เพื่อให้ทดสอบและใช้ซ้ำได้ทั้งใน /status และ toolChat
// ═══════════════════════════════════════════════════════════════════════════

const PRIVACY_SAFE = new Set(["groq", "workers-ai", "openrouter"]);

function availableProviders(env, cfg = {}) {
  return {
    zai: !!(env.ZAI_API_KEY || cfg.zai_api_key),
    "workers-ai": !!env.AI,
    groq: !!(env.GROQ_API_KEY || env.GROQ_API_KEY_2),
    openrouter: !!(env.OPENROUTER_API_KEY || cfg.openrouter_api_key),
    gemini: !!(env.GEMINI_API_KEY || cfg.gemini_api_key),
    mistral: !!(env.MISTRAL_API_KEY || cfg.mistral_api_key),
  };
}

function providerChain(env, cfg = {}, { kind = "auto", sensitive = false } = {}) {
  const av = availableProviders(env, cfg);
  const base = kind === "user"
    ? ["workers-ai", "zai", "groq", "mistral", "gemini", "openrouter"]
    : ["zai", "mistral", "gemini", "workers-ai", "groq", "openrouter"];
  const order = [];
  const skipped = [];
  for (const p of base) {
    if (!av[p]) { skipped.push(`${p}: ไม่มี key`); continue; }
    if (sensitive && !PRIVACY_SAFE.has(p)) { skipped.push(`${p}: ข้อมูลอ่อนไหว`); continue; }
    order.push(p);
  }
  return { order, skipped, available: av, kind, sensitive };
}

export { providerChain, availableProviders, PRIVACY_SAFE };
