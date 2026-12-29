// worker/src/data/textnorm.ts — v13: normalize ชื่อสำหรับ "การเทียบเท่านั้น" (ต้นฉบับไม่ถูกแตะ)
// แก้ 2 ปัญหาจริง:
//   1. ชื่อสวย Unicode (small caps ᴡᴇʟᴄᴏᴍᴇ) — NFKC ไม่มี decomposition ของ small caps
//      → ต้องมีตารางจับคู่เอง (ตาม Unicode confusables แนวคิดเดียวกับ NFKC: เทียบเท่าเชิงการมองเห็น)
//   2. fullwidth/วงกลม/คณิตศาสตร์ตัวอักษร — NFKC จัดการให้
// ใช้เฉพาะการค้นหา/เทียบชื่อ — ชื่อที่แสดงผู้ใช้เป็นต้นฉบับเสมอ (lossy ห้ามเอาไปโชว์)
// v19: ย้ายจาก textnorm.js เป็น TypeScript แบบ strict

// small caps → ตัวพิมพ์เล็กปกติ (ไม่มีใน NFKC)
const SMALLCAPS: Record<string, string> = {
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ꞯ": "q", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};
// ตัวอักษรหน้าตาคล้ายกันที่พบบ่อยในชื่อช่อง Discord (สระพวกนี้ NFKC ไม่ครอบ)
const CONFUSABLES: Record<string, string> = {
  "ƒ": "f", "ɡ": "g", "ℊ": "g", "ℓ": "l", "ɪ": "i", "𝗑": "x",
  "ⓐ": "a", "ⓑ": "b", "ⓒ": "c", // (ส่วนใหญ่ NFKC ครอบอยู่แล้ว — ซ้ำก็ไม่เป็นไร)
};

export function foldConfusables(s: string): string {
  let out = "";
  for (const ch of s) out += SMALLCAPS[ch] ?? CONFUSABLES[ch] ?? ch;
  return out;
}

// normalize สำหรับเทียบชื่อช่อง/อีเวนต์: NFKC → fold small caps → lowercase → เหลือ [0-9a-zไทย-]
export function normComparable(s: unknown): string {
  return foldConfusables(String(s ?? "").normalize("NFKC"))
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2043\u2212]/g, "-") // hyphen หลายพันธุ์ → -
    .replace(/[^0-9a-z\u0e00-\u0e7f-]/g, "")     // ตัด emoji/│/decoration
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}
