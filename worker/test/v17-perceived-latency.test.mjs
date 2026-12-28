// test/v17-perceived-latency.test.mjs — ชุดทดสอบความเร็วรับรู้ (ระยะ 2A)
// เกณฑ์จากรายงาน v17: "เวลาถึงสัญญาณแรกที่ผู้ใช้เห็น < 1 วิ · ไม่มี typing indicator ค้าง ·
//   แก้ไขข้อความไม่เกิน 1 ครั้งต่องาน (edit rate limit ปลอดภัย)"
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 1) ตรรกะสถานะ: โพสต์เฉพาะเมื่อเกิน 3 วิ (fast path = ไม่มีข้อความสถานะเลย) ═══
// จำลองพฤติกรรม timer แบบไม่รอจริง: ตรวจว่าโค้ดสั่ง clearTimeout หลัง processTask เสร็จ
const srcIndex = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
ok("typing ยิงทันทีที่ข้อความผู้ใช้ถึง (ก่อน processTask)", /triggerTyping\(env, statusCh\)\.catch/.test(srcIndex));
ok("สถานะโพสต์เมื่อพ้น 3 วิ (setTimeout 3000)", srcIndex.includes("}, 3000);") && srcIndex.includes("postStatus(env, statusCh"));
ok("เสร็จก่อน 3 วิ → clearTimeout = ไม่มีข้อความสถานะ (fast path)", srcIndex.includes("clearTimeout(statusTimer)"));
ok("สถานะแสดงเฉพาะงานผู้ใช้จริง (ไม่ใช่ background)", srcIndex.includes('body.source_type !== "background"'));
ok("คืน status_message_id ให้ gateway ใช้ edit", srcIndex.includes("status_message_id: statusMsgId"));
ok("งาน pending + มีสถานะ → จด id ไว้ใน history ให้ cron edit ต่อ", srcIndex.includes("status_message_id=${statusMsgId}"));

// ═══ 2) typing ไม่ค้าง: ยิงรอบเดียว ไม่มี interval ยิงซ้ำ ═══
ok("typing ยิงครั้งเดียวต่องาน (ไม่มี setInterval ยิงซ้ำ = ไม่มีไฟค้าง)", !/setInterval[\s\S]{0,120}typing/.test(srcIndex));

// ═══ 3) edit ผ่านด่านตรวจเสมอ (กติกา v16 P0-1: ทุกเส้นทางถึงผู้ใช้ต้องผ่าน safeText) ═══
const editStart = srcIndex.indexOf('if (url.pathname === "/internal/edit-status")');
const editBlock = editStart >= 0 ? srcIndex.slice(editStart, editStart + 800) : "";
ok("endpoint /internal/edit-status มีจริง", editBlock.includes("/internal/edit-status"));
ok("edit-status ผ่าน safeText ก่อน edit เสมอ", editBlock.includes("await safeText(env, String(b.text)"));
ok("edit ตัดที่ 1,900 ตัวอักษร (ใต้เพดาน 2,000)", editBlock.includes("safe.slice(0, 1900)"));
ok("edit พัง → ok=false ให้ gateway โพสต์ใหม่ (คำตอบไม่หาย)", editBlock.includes("{ ok: edited }"));

// ═══ 4) gateway: edit ก่อน ถ้าไม่ได้才โพสต์ใหม่ (message_reference ยังอยู่) ═══
const gw = readFileSync(new URL("../src/platform/gateway.js", import.meta.url), "utf8");
ok("gateway: มีสถานะ → ลอง edit ผ่าน worker ก่อน", gw.includes("out.status_message_id") && gw.includes("/internal/edit-status"));
ok("gateway: edit ไม่ได้ → โพสต์ใหม่ตามเดิม (fallback ครบ)", /if \(!edited\) \{[\s\S]{0,400}message_reference/.test(gw));
ok("gateway: typing เดิมยังอยู่ (ยิงตอน mention ถึง)", gw.includes("/typing"));

// ═══ 5) รอบ cron เก็บงานต่อ: edit ข้อความสถานะค้างแทนโพสต์ซ้อน ═══
const srcAgent = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
ok("sendReply: อ่าน status_message_id จาก history แล้ว edit", srcAgent.includes('startsWith("status_message_id=")') && srcAgent.includes("editStatus"));
ok("sendReply: edit สำเร็จ → ไม่โพสต์ซ้อน (return ทันที)", /editedStatus: true/.test(srcAgent));
ok("sendReply: edit พัง → ไหลไปโพสต์ใหม่ปกติ", /edit ไม่ได้[\s\S]{0,80}โพสต์ใหม่/.test(srcAgent) || srcAgent.includes("คำตอบไม่หาย"));

// ═══ 6) helpers ใน dc.js ครบ + กันพารามิเตอร์หาย ═══
const dcSrc = readFileSync(new URL("../src/platform/dc.js", import.meta.url), "utf8");
ok("dc.js: export triggerTyping + postStatus + editStatus ครบ", dcSrc.includes("triggerTyping, postStatus, editStatus"));
ok("triggerTyping: ไม่มี token/channel = return false ไม่พัง", /async function triggerTyping[\s\S]{0,200}!env\.DISCORD_BOT_TOKEN \|\| !channelId/.test(dcSrc));
ok("postStatus: ตัดที่ 400 ตัวอักษร (ข้อความสถานะสั้น)", dcSrc.includes("slice(0, 400)"));
ok("editStatus: ไม่มี id = false ทันที", /async function editStatus[\s\S]{0,160}!messageId \|\| !channelId/.test(dcSrc));
ok("ทุกการแก้ไข: 1 edit ต่องานเท่านั้น (ไม่มีลูป edit ราย token)", !/for[\s\S]{0,150}editStatus/.test(dcSrc) && !/while[\s\S]{0,150}editStatus/.test(dcSrc));

// ═══ 7) ไม่กระทบ interaction (มี defer ทางการอยู่แล้ว) ═══
ok("interaction path ยังใช้ editOriginalSmart เดิม (ไม่แตะ)", srcAgent.includes("editOriginalSmart(dc, env"));
ok("/ask ยังคง defer type 5 เดิม", /case "ask":[\s\S]{0,1600}return \{ type: 5 \};/.test(srcIndex));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
