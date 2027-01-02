// test/v19-4-permissions-context.test.mjs — v19.4 แก้ 2 ปัญหาจริงจากช่อง ai-staff (30 ธ.ค. 2026)
//   1) "จัดการสิทธิ์ช่องไม่เคยทำได้เลย" → เครื่องมือ discord_set_permissions + แปลง bitfield
//   2) "บอทจับข้อความตอบกลับของตัวเอง" → กรองเสียงรบกวนของบอทออกจากบริบท
//   + กันผลลัพธ์เสื่อน (จุดไข่ปลายาว ๆ) และ queue retry กันงานค้าง 60 นาที
import { readFileSync } from "node:fs";
import { permBits, TOOLS } from "../src/tools/tools.js";
import { filterChannelContext, isBotNoise } from "../src/data/context-filter.ts";
import { guardOut } from "../src/safety/gate-output.js";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));
const idx = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

// ═══ 1) แปลงชื่อสิทธิ์ → bitfield (ตัวเลขที่ Discord รับ) ═══
ok("permBits: VIEW_CHANNEL = 1024", permBits("VIEW_CHANNEL") === 1024n);
ok("permBits: SEND_MESSAGES = 2048", permBits(["SEND_MESSAGES"]) === 2048n);
ok("permBits: READ_MESSAGE_HISTORY = 65536", permBits("READ_MESSAGE_HISTORY") === 65536n);
ok("permBits: อาร์เรย์รวมกันได้ (68608 = ดู+พิมพ์+อ่าน历史)", permBits(["VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY"]) === 68608n);
ok("permBits: ตัวเลขส่งตรง", permBits("1024") === 1024n);
ok("permBits: ชื่อผิมพลาส = error ที่อ่านออก", (() => { try { permBits("VIEW_CHANNELX"); return false; } catch (e) { return /ไม่รู้จักชื่อสิทธิ์/.test(e.message); } })());

// ═══ 2) เครื่องมือจัดการสิทธิ์มีจริงและรูปร่างถูก ═══
const tool = TOOLS.discord_set_permissions;
ok("tool: มี discord_set_permissions", !!tool);
ok("tool: ระบุว่าให้ใช้แทน discord_api เรื่องสิทธิ์", /อย่าใช้ discord_api/.test(tool?.desc ?? ""));
ok("tool: รองรับ copy_from", !!tool?.args?.copy_from);
ok("tool: รองรับ overwrites แบบชื่อ role/ชื่อสิทธิ์", !!tool?.args?.overwrites);
ok("tool: ใช้ได้ทั้ง ceo/coo/cto/chro", ["ceo", "coo", "cto", "chro"].every((r) => tool.roles.includes(r)));
ok("tool: run เป็นฟังก์ชัน", typeof tool?.run === "function");
ok("tool: กันบอทล็อกตัวเอง (must มี VIEW_CHANNEL+SEND_MESSAGES)", /กันบอทล็อกตัวเอง/.test(String(tool.run)) && /VIEW_CHANNEL/.test(String(tool.run)));

// ═══ 3) discord_api แปลง permission_overwrites ให้เอง (กัน 400 แบบงาน #406) ═══
ok("discord_api: แปลง permission_overwrites ก่อนยิง Discord", /Array\.isArray\(body\.permission_overwrites\)/.test(idx) === false && /normalizeOverwrites\(env, body\.permission_overwrites\)/.test(readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8")));
ok("discord_api: ไม่ปล่อย placeholder ค้างใน path", /placeholder ที่แทนค่าไม่ได้|path ยังมี placeholder/.test(readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8")));

// ═══ 4) กรองเสียงรบกวนของบอทออกจากบริบท (แก้ "จับข้อความตอบกลับของตัวเอง") ═══
const noiseCases = [
  "🔎 กำลังตรวจข้อมูลจริงก่อนตอบ — เดี๋ยวอัปเดตข้อความนี้เป็นคำตอบครับ",
  "⏳ กำลังทำอยู่ คำตอบจะตามมาในช่องนี้ครับ/ค่ะ",
  "🛠️ คำสั่งนี้ยังอยู่ในคิวดำเนินการ (20 นาทีแล้ว — ช่วงนี้โมเดล/โควตาหนาแน่น)",
  '⚠️ ขออภัยครับ/ค่ะ — คำสั่งนี้ ("จัดการสิทธิ์") ยังไม่สำเร็จภายใน 60 นาที',
  "⏳ รายการรออนุมัติ — ระบบจะไม่ทำอัตโนมัติ",
  "📋 สรุปคำถาม/กิจกรรมล่าสุดของทีม AI",
  "🟢 สถานะระบบ ORDIVERITH AI C-Suite",
];
for (const c of noiseCases) ok(`บริบท: ตัด "${c.slice(0, 18)}…"`, isBotNoise({ b: true, t: c }));

ok("บริบท: เก็บคำตอบจริงของบอทไว้ (คุยต่อได้)", !isBotNoise({ b: true, t: "สวัสดีครับ! มีอะไรให้ช่วยหรืออยากพูดคุยเรื่องเซิร์ฟเวอร์บ้างไหม?" }));
ok("บริบท: ข้อความผู้ใช้ไม่ถูกตัดแม้ขึ้นต้นเหมือนกัน", !isBotNoise({ b: false, t: "⚠️ ช่วยเตือนฉันด้วย" }));
const filtered = filterChannelContext([
  { b: true, u: "AI", t: "⏳ กำลังทำอยู่ คำตอบจะตามมาในช่องนี้ครับ/ค่ะ" },
  { b: false, u: "jeffy", t: "จัดการสิทธิ์ให้เหมือนในช่อง ai-staff ด้วยสิ" },
  { b: false, u: "jeffy", t: "จัดการสิทธิ์ให้เหมือนในช่อง ai-staff ด้วยสิ" },
  { b: true, u: "AI", t: "สวัสดี" },
  { b: true, u: "AI", t: "สวัสดี" },
  { b: false, u: "jeffy", t: "" },
]);
ok("บริบท: เหลือเฉพาะข้อความจริงที่ไม่ซ้ำ (2 จาก 6)", filtered.length === 2, `ได้ ${filtered.length}`);
ok("บริบท: ลำดับเดิมไม่ปน (ข้อความผู้ใช้อยู่ก่อนคำตอบบอท)", filtered[0].u === "jeffy" && filtered[1].u === "AI");
ok("index.js: ใช้ filterChannelContext ก่อนสร้าง history", /filterChannelContext\(body\.channel_context\)/.test(idx));

// ═══ 5) กันผลลัพธ์เสื่อน (งาน #403: "สวั่ง... ... ...") ═══
const degenerate = "สวั่ง... " + "... ".repeat(120) + " Sorry ... " + "… ".repeat(80);
const g = guardOut(degenerate);
ok("ผลลัพธ์เสื่อน: ถูกแทนด้วยข้อความแจ้งผู้ใช้", /ผลลัพธ์เสื่อนจากโมเดล/.test(g.text), g.notes.join(","));
ok("ผลลัพธ์เสื่อน: จด note ลง audit", g.notes.includes("degenerate-replaced"));
const normal = guardOut("สวัสดีครับ วันนี้ระบบพร้อมใช้งาน มีอะไรให้ช่วยไหมครับ");
ok("ผลลัพธ์ปกติ: ไม่ถูกแตะ", !normal.notes.includes("degenerate-replaced") && /สวัสดี/.test(normal.text));

// ═══ 6) งานค้าง 60 นาที: queue retry + ไม่ทับ history ═══
ok("queue: ส่งกลับคิวเองเมื่อยังไม่เสร็จ (ถอยหลัง 1/3/10 นาที)", /\[60, 180, 600\]/.test(idx) && /tries < 3/.test(idx));
ok("queue: ไม่ retry ซ้ำกรณีรอโควตา/รอเพื่อนร่วมทีม", /!r\.queued_for_reset && !r\.waiting/.test(idx));
ok("history: เติม marker หน้า history เดิม (ไม่ทับทิ้ง)", /\[\{ role: "system", content: `status_message_id=\$\{statusMsgId\}` \}, \.\.\.prevHist\]/.test(idx));

// ═══ 7) กันโพสต์ซ้ำในช่องที่ผู้ใช้รออยู่ (เคสจริง: "สวัสดี" สองรอบ) ═══
const toolsSrc = readFileSync(new URL("../src/tools/tools.js", import.meta.url), "utf8");
ok("send_message: ข้ามเมื่อช่องเป้าหมาย = ช่องที่ผู้ใช้รอคำตอบ", /reply_channel_id && String\(row\.reply_channel_id\) === String\(ch\.id\)/.test(toolsSrc));
ok("prompt: มีกฎห้ามส่งซ้ำในช่องเดียวกัน", /กันโพสต์ซ้ำ/.test(readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8")));

// ═══ 8) เก็บกวาดงานอัตโนมัติเก่า (กัน "งานค้าง: 20" ค้างข้ามวัน) ═══
const auto = readFileSync(new URL("../src/org/autonomy.js", import.meta.url), "utf8");
ok("sweep: ปิดงานอัตโนมัติเกิน 48 ชม. ที่ไม่เคยเริ่ม", /sweepStaleAutoTasks/.test(auto) && /48 \* 3600e3/.test(auto));
ok("sweep: ไม่แตะงานผู้ใช้/initiative", /STALE_AUTO_SOURCES = \["plan", "hb", "daily", "weekly_plan"\]/.test(auto) && !/STALE_AUTO_SOURCES[^;]*owner/.test(auto));

console.log(`\n═══ v19.4 permissions+context tests: ผ่าน ${PASS.length} · พัง ${FAIL.length} ═══`);
if (FAIL.length) { console.log("พัง:\n" + FAIL.map((x) => "  ✗ " + x).join("\n")); process.exit(1); }
console.log("✓ ผ่านทั้งหมด");
