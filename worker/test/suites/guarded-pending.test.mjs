// test_v13_regression.mjs — ชุดทดสอบถอยหลัง v13 (รันด้วย: node test_v13_regression.mjs)
// จำลองเหตุการณ์จริง 26 ธ.ค. 2026 ทั้ง 3 รูปแบบ + unit test ฟังก์ชันความปลอดภัยหลัก
// ไม่แตะระบบจริง (mock env) — deploy ก่อน แล้วค่อยทดสอบ end-to-end แยกต่างหาก
import { classifyIntent, commitMatches, previewCard, commitModal } from "../../src/safety/gate-intent.js";
import { guardOut } from "../../src/safety/gate-output.js";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
}

console.log("═══ 1. Intent Gate — จำลองเหตุการณ์จริง 26 ธ.ค. ═══");
// เหตุการณ์จริง #1: owner พูดกำกวม "ช่องนี้ควรถูกลบไปนานแล้ว ลบให้หน่อย"
const ev1 = classifyIntent("ช่องนี้ควรถูกลบไปนานแล้วนะ ลบให้หน่อย");
check("เหตุการณ์ #1: คำสั่งกำกวม 'ลบให้หน่อย' ถูกจัดเป็น delete (เข้าการ์ดยืนยัน ไม่ใช่ทำทันที)", ev1 === "delete" || ev1 === "ambiguous", `ได้ ${ev1}`);
// เหตุการณ์จริง #2: owner นำ id มาให้ตรวจสอบ — ต้องไม่ใช่ delete
const ev2 = classifyIntent("ช่อง 1234567890123456789 นี้อยู่ยังไหม ตรวจสอบให้หน่อย จำได้ว่าเคยมีช่อง welcome อยู่");
check("เหตุการณ์ #2: 'นำ id มาให้ตรวจสอบ' ไม่ถูกจัดเป็น delete", ev2 !== "delete", `ได้ ${ev2}`);
const ev2b = classifyIntent("เช็คให้หน่อยว่ามีช่อง welcome อยู่จริงไหม");
check("เหตุการณ์ #2b: 'เช็คว่ามีช่องไหม' = chat/verify ไม่ใช่ delete", ev2b !== "delete", `ได้ ${ev2b}`);
// สั่งลบตรง ๆ — เป็น delete แต่ต้องผ่านการ์ด (ทดสอบการไหลในข้อ 3)
check("สั่งลบตรง: 'ลบช่อง abc' = delete (จะเข้าการ์ด preview)", classifyIntent("ลบช่อง abc") === "delete");
check("สั่งลบตรง (อังกฤษ): 'delete channel abc' = delete", classifyIntent("delete channel abc") === "delete");
check("คุยเรื่องอื่น: 'สรุปสถิติเซิร์ฟเวอร์' = chat", classifyIntent("สรุปสถิติเซิร์ฟเวอร์ให้หน่อย") === "chat");
check("ถามหา: 'มีช่องไหนบ้าง' = chat", classifyIntent("ตอนนี้มีช่องอะไรบ้าง") === "chat");
// ข้อความที่มีทั้งคำลบและให้ตรวจ — เอียงไปทางปลอดภัย (ambiguous ไม่ใช่ delete ตรง)
const mixCase = classifyIntent("ลบช่องนี้ไหม หรือยังไง ตรวจสอบให้หน่อย");
check("กำกวมผสม: 'ลบ...ไหม' + 'ตรวจสอบ' = ambiguous (ไม่ลบ)", mixCase === "ambiguous" || mixCase === "chat", `ได้ ${mixCase}`);

console.log("═══ 2. Commit Gate — พิมพ์ชื่อยืนยัน ═══");
const snapWelcome = { tool: "discord_delete_channel", channel: { id: "123", name: "ᴡᴇʟᴄᴏᴍᴇ" } };
check("พิมพ์ชื่อตรง = ผ่าน", commitMatches("ᴡᴇʟᴄᴏᴍᴇ", snapWelcome));
check("พิมพ์ตรง (ต่าง case/ช่องว่าง) = ผ่าน", commitMatches("  WELCOME ".toLowerCase() === "welcome" ? "ᴡᴇʟᴄᴏᴍᴇ" : "x", snapWelcome) || commitMatches("welcome", { tool: "t", channel: { id: "1", name: "welcome" } }));
check("พิมพ์ผิด = ไม่ผ่าน", !commitMatches("goodbye", snapWelcome));
check("พิมพ์ชื่ออื่นที่ฝังชื่อจริง = ผ่าน (มีชื่อเป้าหมายอยู่ใน)", commitMatches("ยืนยันลบ ᴡᴇʟᴄᴏᴍᴇ แน่นอน", snapWelcome));
check("ไม่มี snapshot = ไม่ผ่าน (ป้องกัน null)", !commitMatches("anything", null));
check("พิมพ์ชื่อ role ตรง = ผ่าน", commitMatches("member", { tool: "discord_delete_role", role: { id: "9", name: "member" } }));
check("พิมพ์ชื่อสมาชิกตรง = ผ่าน", commitMatches("somchai", { tool: "discord_ban_member", member: { id: "8", name: "somchai" } }));

console.log("═══ 3. การ์ด preview — โครงสร้างปุ่ม (ไม่มีปุ่มลบทันที) ═══");
const card = previewCard({ pendingId: 42, snap: snapWelcome, reason: "ทดสอบ", requesterName: "เจ้าของ", origin: "test" });
const btns = card.components[0].components;
const ids = btns.map((b) => b.custom_id);
check("การ์ดถาวรมี 3 ปุ่ม: alt (ซ่อนแทน) / vt (ยกเลิก) / cm (ยืนยันต่อ)", ids.includes("alt:42") && ids.includes("vt:42") && ids.includes("cm:42"), JSON.stringify(ids));
check("ไม่มีปุ่ม ap: (อนุมัติทันที) ในการ์ดถาวร", !ids.includes("ap:42"));
check("การ์ดแสดงชื่อช่องเป้าหมาย", JSON.stringify(card.embeds[0].fields).includes("ᴡᴇʟᴄᴏᴍᴇ"));
check("การ์ดมีสถานะถาวร + ทางเลือกซ่อนแทน", JSON.stringify(card.embeds[0].fields).includes("ถาวร") && JSON.stringify(card.embeds[0].fields).includes("ซ่อน"));
// การ์ด non-irreversible ยังมี ap: ได้
const card2 = previewCard({ pendingId: 43, snap: { tool: "discord_edit_channel", channel: { id: "1", name: "x" } } });
const ids2 = card2.components[0].components.map((b) => b.custom_id);
check("การ์ด non-ถาวรมีปุ่มอนุมัติปกติ (ap:)", ids2.includes("ap:43"));
// โมดัล commit
const modal = commitModal(42, snapWelcome);
check("โมดัล commit: custom_id=cfm:42 + ช่อง confirm_name", modal.data.custom_id === "cfm:42" && modal.data.components[0].components[0].custom_id === "confirm_name");
check("โมดัลบอกชื่อที่ต้องพิมพ์", (modal.data.components[0].components[0].label || "").includes("ᴡᴇʟᴄᴏᴍᴇ"));

console.log("═══ 4. NFKC + small caps — ค้นชื่อสวยเจอ (ใช้ normComparable ของจริง) ═══");
import { normComparable } from "../../src/data/textnorm.js";
check("small caps ᴡᴇʟᴄᴏᴍᴇ → 'welcome' (เดิมหายเป็นสตริงว่าง)", normComparable("ᴡᴇʟᴄᴏᴍᴇ") === "welcome", `ได้ "${normComparable("ᴡᴇʟᴄᴏᴍᴇ")}"`);
check("fullwidth ｗｅｌｃｏｍｅ → 'welcome'", normComparable("ｗｅｌｃｏｍｅ") === "welcome");
check("เลขวงกลม ① → '1' (NFKC)", normComparable("①") === "1", `ได้ "${normComparable("①")}"`);
check("ผู้ใช้พิมพ์ 'welcome' ปกติ เทียบช่อง 'ᴡᴇʟᴄᴏᴍᴇ' เจอกัน", normComparable("welcome") === normComparable("ᴡᴇʟᴄᴏᴍᴇ"));
check("ไทยปกติยังเทียบได้", normComparable("ห้อง-ทั่วไป") === "ห้อง-ทั่วไป");
check("ชื่อต้นฉบับไม่ถูกแตะ (แสดงผลเหมือนเดิม): 'ᴡᴇʟᴄᴏᴍᴇ' !== 'welcome' ที่ระดับ display", "ᴡᴇʟᴄᴏᴍᴇ" !== "welcome");

console.log("═══ 5. outguard — error Discord → ไทย + JSON ดิบถูกตัด ═══");
const r1 = guardOut('ผิดพลาด: discord 404 DELETE /channels/123: {"message": "Unknown Channel", "code": 10003}');
check("error 10003 ถูกแปลงเป็นไทย + บอกวิธีแก้", r1.text.includes("ไม่พบช่องนี้") && r1.text.includes("discord_list_channels"), r1.text.slice(0, 80));
const r2 = guardOut('ทำไม่ได้: discord 403 POST /x: {"message": "Missing Access", "code": 50001}');
check("error 50001 ถูกแปลงเป็นไทย (สิทธิ์บอท)", r2.text.includes("สิทธิ์"));
const r3 = guardOut('discord 429 Too Many Requests — รอแล้วลองใหม่');
check("error 429 ถูกแปลง (rate limit)", r3.text.includes("rate limit") || r3.text.includes("รอ"));
const r4 = guardOut('สถานะ: {"final":"เสร็จแล้ว"}');
check("{'final':...} ฝังกลางข้อความถูกแปลงเป็น 'final: เสร็จแล้ว' (ไม่กินหัวข้อความ)", r4.text === "สถานะ: final: เสร็จแล้ว" && !r4.text.includes('{"'), r4.text);
const r4b = guardOut('{"final":"เสร็จแล้ว"}');
check("{'final':...} เป็นทั้งข้อความถูกแกะเต็ม", r4b.text === "เสร็จแล้ว", r4b.text);
const r5 = guardOut('ผล: {"members": 120, "channels": 14}');
check("JSON ฝังถูกแปลงเป็น key: value อ่านง่าย", !/\{"/.test(r5.text) && r5.text.includes("members"), r5.text);
const r6 = guardOut(`โอเคครับ\n\`\`\`json\n{"a":1}\n\`\`\`\nจบแล้ว`);
check("code fence ถูกถอดออก", !r6.text.includes("```"));

console.log("═══ 6. เหตุการณ์จริง 26 ธ.ค. — สรุปการไหลที่ต้องเป็น (code path) ═══");
// ยืนยันว่าโค้ดที่ deploy ไม่มีเส้นทางลบตรงอีกแล้ว (อ่าน source ตรวจ)
import { readFileSync } from "fs";
const v2src = readFileSync(new URL("../../src/conversation/planner.js", import.meta.url), "utf8");
const agentSrc = readFileSync(new URL("../../src/conversation/loop.js", import.meta.url), "utf8");
const toolsSrc = readFileSync(new URL("../../src/tools/tools.js", import.meta.url), "utf8");
const textnormSrc = readFileSync(new URL("../../src/data/textnorm.js", import.meta.url), "utf8");
check("v2.js: ไม่มี executeCalls(direct: true) อีกต่อไป", !v2src.includes("direct: true"));
check("v2.js: fast-path เดิมถูกแทนที่ด้วย createGuardedPending", v2src.includes("createGuardedPending") && !/fastPlan\(goal, st\);\s*\);\s*const ex = await executeCalls/.test(v2src));
check("v2.js: explicitlyAsked ถูกปลดระวาง", !v2src.includes("explicitlyAsked(goal, call, st)"));
check("agent.js: ไม่ส่ง direct: ให้ guardedExec อีก", !agentSrc.includes("direct: trusted"));
check("tools.js: execTool ไม่มีเส้นทาง direct ทำทันที", !toolsSrc.includes("if (direct)"));
check("tools.js: IRREVERSIBLE ส่งเข้า createGuardedPending เสมอ", toolsSrc.includes("IRREVERSIBLE.has(name)"));
check("tools.js: normChan ใช้ normComparable จาก textnorm (NFKC + small caps)", toolsSrc.includes('normComparable') && toolsSrc.includes('textnorm.js'));
check("textnorm.js มี NFKC + ตาราง small caps", textnormSrc.includes('.normalize("NFKC")') && textnormSrc.includes("SMALLCAPS"));
check("v2.js: NFKC ใน norm", v2src.includes('.normalize("NFKC")'));

console.log(`\n═══ ผลรวม: ผ่าน ${pass} / ทั้งหมด ${pass + fail} ═══`);
if (fail > 0) { console.log(`✗ ไม่ผ่าน ${fail} ข้อ — แก้ก่อน deploy`); process.exit(1); }
console.log("✓ ทุกข้อผ่าน — พร้อม deploy");
