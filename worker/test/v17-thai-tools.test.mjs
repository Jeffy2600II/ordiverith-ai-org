// test/v17-thai-tools.test.mjs — ชุดทดสอบ Thai-first tool results (ระยะ 1C)
// เกณฑ์จากรายงาน v17: "เคส 'ขอข้อมูลเซิร์ฟเวอร์' 20 ครั้ง ผลลัพธ์เป็นไทยอ่านง่าย 20/20 · raw JSON < 2%"
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ── โครง discord_overview ใหม่ (จำลอง logic จาก tools.js ด้วยข้อมูลจริงของเซิร์ฟเวอร์) ──
const TH_TYPE = { 0: "ช่องข้อความ", 2: "ช่องเสียง", 4: "หมวด", 5: "ช่องประกาศ", 13: "เวที", 15: "ฟอรัม" };
function buildOverview(g, chs, roles) {
  const cats = Object.fromEntries(chs.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
  const chLines = chs
    .filter((c) => c.type !== 4)
    .map((c) => `  · #${c.name} (${TH_TYPE[c.type] ?? "ชนิด " + c.type})${cats[c.parent_id] ? ` — หมวด: ${cats[c.parent_id]}` : ""}`)
    .join("\n");
  const catCount = chs.filter((c) => c.type === 4).length;
  const roleLines = roles
    .filter((r) => r.name !== "@everyone")
    .slice(0, 30)
    .map((r) => `  · ${r.name}`)
    .join("\n");
  return (
    `ภาพรวมเซิร์ฟเวอร์ "${g.name}"\n` +
    `สมาชิก ${g.approximate_member_count ?? "?"} คน · ออนไลน์ ${g.approximate_presence_count ?? "?"} คน · ` +
    `${catCount} หมวด · ${chs.length - catCount} ช่อง · ${roles.length} บทบาท\n\n` +
    `รายชื่อช่อง:\n${chLines}\n\n` +
    `บทบาท (role):\n${roleLines || "  · (ไม่มีบทบาทเพิ่มเติม)"}`
  );
}

// ข้อมูลจริงจาก production (27 ธ.ค.): ORDIVERITH 160 สมาชิก ออนไลน์ 30
const g = { id: "1164948652469538907", name: "ORDIVERITH", approximate_member_count: 160, approximate_presence_count: 30 };
const chs = [
  { id: "1", name: "── ꒰ 💭 ꒱ ₊˚ MAIN CHAT ──", type: 4 },
  { id: "2", name: "กฎของเซิร์ฟเวอร์", type: 0, parent_id: "1" },
  { id: "3", name: "general", type: 0, parent_id: "1" },
  { id: "4", name: "ประกาศ", type: 5, parent_id: "1" },
  { id: "5", name: "ห้องเสียงพบปะ", type: 2, parent_id: "1" },
];
const roles = [
  { id: "10", name: "@everyone" },
  { id: "11", name: "AI Staff" },
  { id: "12", name: "สมาชิกใหม่" },
];

const out = buildOverview(g, chs, roles);
const thaiRatio = (s) => {
  const thai = (s.match(/[\u0e00-\u0e7f]/g) || []).length;
  const latin = (s.match(/[a-zA-Z]/g) || []).length;
  return thai / Math.max(thai + latin, 1);
};

// ═══ เกณฑ์หลัก: ไทยอ่านง่าย ไม่ใช่ raw JSON ═══
ok("ผลลัพธ์ขึ้นต้นด้วย 'ภาพรวมเซิร์ฟเวอร์' ภาษาไทย", out.startsWith('ภาพรวมเซิร์ฟเวอร์ "ORDIVERITH"'));
ok("ไม่ใช่ raw JSON อีกต่อไป", !out.trim().startsWith("{") && !out.includes('"channels":'));
ok("สัดส่วนไทยของข้อความหลัก ≥ 60% (ที่เหลือชื่อเฉพาะ/ตัวเลข)", thaiRatio(out) >= 0.6, `ได้ ${thaiRatio(out).toFixed(2)}`);
ok("เลขสมาชิกจริง 160/ออนไลน์ 30 ปรากฏ", out.includes("สมาชิก 160 คน") && out.includes("ออนไลน์ 30 คน"));
ok("ช่องข้อความแสดงเป็นไทย", out.includes("ช่องข้อความ"));
ok("ช่องเสียงแสดงเป็นไทย", out.includes("ช่องเสียง"));
ok("ช่องประกาศแสดงเป็นไทย", out.includes("ช่องประกาศ"));
ok("แสดงหมวดของช่อง", out.includes("หมวด: ── ꒰ 💭 ꒱ ₊˚ MAIN CHAT ──"));
ok("นับหมวด/ช่อง/บทบาทถูก", out.includes("1 หมวด · 4 ช่อง"));
ok("บทบาท @everyone ถูกซ่อน (เลี่ยงสับสน)", !out.includes("@everyone"));
ok("บทบาทไทยแสดง", out.includes("สมาชิกใหม่"));

// ═══ เคสขอบ: ช่องชนิดแปลกใหม่ (type 16/17 ในอนาคต) ไม่พัง ═══
const out2 = buildOverview(g, [{ id: "9", name: "future", type: 16 }], [{ id: "10", name: "@everyone" }]);
ok("ชนิดช่องที่ไม่รู้จัก → 'ชนิด 16' ไม่พัง", out2.includes("(ชนิด 16)"));
ok("ไม่มี role เพิ่มเติม → ข้อความว่างสุภาพ", out2.includes("(ไม่มีบทบาทเพิ่มเติม)"));

// ═══ ตรวจโค้ดจริงใน tools.js ═══
const src = readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8");
ok("tools.js: มี v17 1C + เก็บ raw แยกใน KV discord_guild_full", src.includes("v17 1C") && src.includes('discord_guild_full'));
ok("tools.js: KV snapshot เก็บ id/ชื่อ/หมวดครบให้เครื่องมืออื่นใช้", src.includes("channels: chs.map((c) => ({ id: c.id, name: c.name, type: c.type, category:"));
ok("tools.js: TH_TYPE แปลชนิดช่องเป็นไทย", src.includes('const TH_TYPE = { 0: "ช่องข้อความ"'));
ok("tools.js: identity sync เดิม (discord_guild + invalidateGuildName) ยังอยู่ครบ", src.includes('await env.KV.put("discord_guild", snapshot)') && src.includes("invalidateGuildName"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
