// worker/src/data/text.ts — v15 (27 ธ.ค. 2026) Output Integrity
//   เดิม: trim(n, 1900) ตัดกลาง + เติม "…" = ต้นตอปัญหา "พิมพ์ไม่จบ เป็นจุดๆๆ" ที่ owner รายงาน
//   ใหม่: ห้ามตัด+เติมจุดในเส้นทางข้อความถึงผู้ใช้ — ข้อความยาวแยกส่งเป็นหลายข้อความต่อเนื่อง
//   trim() เดิมคงไว้เฉพาะรายการที่จำกัดความยาวจริง (embed title/บัตรระบบ) — ไม่ใช่คำตอบผู้ใช้
// v19: ย้ายจาก text.js เป็น TypeScript แบบ strict

export function hexToUint8(n: string): Uint8Array {
  if (/^[0-9a-fA-F]+$/.test(n) === false || n.length % 2 !== 0) throw new Error("invalid hex string");
  const t = new Uint8Array(n.length / 2);
  for (let r = 0; r < t.length; r++) t[r] = parseInt(n.slice(r * 2, r * 2 + 2), 16);
  return t;
}

// legacy trim: ตัดที่ n แล้วเติม "…" — v15 ห้ามใช้กับคำตอบผู้ใช้แล้ว (ใช้ splitSmart + ส่งต่อเนื่องแทน)
export function trim(n: string, t = 1900): string {
  return n.length > t ? n.slice(0, t - 1) + "…" : n;
}

// ─── v15 Output Integrity: Smart Splitter ───
// แยกข้อความยาวเป็นหลาก้อน ≤ limit โดยตัดเฉพาะ "ขอบประโยค/บรรทัด/ช่องว่าง" — ไม่เติม "…" อีกต่อไป
// ลำดับจุดตัด: ขึ้นบรรทัดใหม่ > จบประโยค > ช่องว่าง > บังคับ (กันคำเดียวยาวเกิน limit เช่น URL)
export function splitSmart(text: unknown, limit = 1900): string[] {
  const s = String(text ?? "").trim();
  if (!s) return [];
  if (s.length <= limit) return [s];
  const chunks: string[] = [];
  let rest = s;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = -1;
    const nl = window.lastIndexOf("\n");
    if (nl > limit * 0.3) cut = nl;                        // ขอบบรรทัด
    if (cut < 0) {
      const sent = Math.max(
        window.lastIndexOf("。"), window.lastIndexOf("？"),
        window.lastIndexOf("！"), window.lastIndexOf("? "),
        window.lastIndexOf("! "), window.lastIndexOf(". "),
        window.lastIndexOf("ๆ "), window.lastIndexOf("\n\n"),
      );
      if (sent > limit * 0.3) cut = sent + 1;              // จบประโยค
    }
    if (cut < 0) {
      const sp = window.lastIndexOf(" ");
      if (sp > limit * 0.3) cut = sp;                      // ช่องว่าง
    }
    if (cut < 0) cut = limit;                              // บังคับ
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim()) chunks.push(rest.trim());
  return chunks.filter(Boolean);
}
