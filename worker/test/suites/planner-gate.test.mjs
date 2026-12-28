// test_v13_v2gate.mjs — ทดสอบ v2 preview gate กับข้อมูลจริงจาก Discord (ไม่ใช้โมเดล)
// จำลองสิ่งที่จะเกิดขึ้นเมื่อ owner สั่ง "ลบช่อง X" ผ่าน /internal/task:
//   DELETE_CH match → runV2(fastOnly) → fastPlan หาตัวเลือก → [v13] createGuardedPending (ไม่มี executeCalls!)
// เราทดสอบเฉพาะส่วน "fastPlan หาตัวเลือกถูกไหม + classifyIntent ตัดสินถูกไหม" ด้วยช่องจริงจากเซิร์ฟเวอร์
//   ส่วน createGuardedPending ต้องมี env จริง (Supabase+Discord) — ทดสอบแยกใน live test
import { classifyIntent, commitMatches, IRREVERSIBLE } from "../../src/safety/gate-intent.js";
import { fastPlan, DELETE_CH } from "../../src/conversation/planner.js";

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};

// ── ดึงช่องจริงจากเซิร์ฟเวอร์ (อ่านอย่างเดียว ผ่าน bot token) ──
import { readFileSync } from "fs";
const envCfg = JSON.parse(readFileSync("/home/z/my-project/scripts/.worker_env.json", "utf8"));
const chRes = await fetch(`https://discord.com/api/v10/guilds/1164948652469538907/channels`, {
  headers: { Authorization: `Bot ${envCfg.bot_token}` },
});
const channels = await chRes.json();
if (!Array.isArray(channels)) { console.error("ดึงช่องไม่ได้:", channels); process.exit(1); }
const cats = Object.fromEntries(channels.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
const st = {
  source: "test", name: "ORDIVERITH", members: "?",
  channels: channels.map((c) => ({ id: c.id, name: c.name, type: "t" + c.type, parent: cats[c.parent_id] ?? "-" })),
  roles: [],
};
const textChans = st.channels.filter((c) => c.type !== "t4");
console.log(`เซิร์ฟเวอร์จริง: ${channels.length} ช่อง (${textChans.length} ช่องข้อความ, ${channels.length - textChans.length} หมวด)`);

// หาช่องที่ชื่อมี "welcome" จริง (เหมือนเหตุการณ์ 26 ธ.ค. ที่มี 2 ช่อง welcome)
const welcomeChans = textChans.filter((c) => c.name.toLowerCase().includes("welcome"));
console.log(`ช่องที่ชื่อมี 'welcome': ${welcomeChans.map((c) => `#${c.name}`).join(", ") || "(ไม่มี)"}`);

console.log("\n═══ A. DELETE_CH + fastPlan — เหตุการณ์จริง 26 ธ.ค. ═══");
// กรณีเหตุการณ์จริง: "ลบช่อง welcome" ตอนมี 2 ช่อง welcome → เดิม AI เลือกเองแล้วลบ ตอนนี้ต้อง...
const goalDel = "ลบช่อง welcome";
check("DELETE_CH match 'ลบช่อง welcome'", DELETE_CH.test(goalDel));
const plan1 = fastPlan(goalDel, st);
if (welcomeChans.length >= 2) {
  // มีหลายช่อง welcome: fastPlan resolve แบบ normalize ตรงกันหลายช่อง = คืน null (กำกวม → โมเดลคิดต่อ)
  //   ซึ่งใน v13 หมายถึง: runChat จะเรียกเครื่องมือ เครื่องมือเข้า createGuardedPending → การ์ด preview แสดงทั้ง 2 ตัวเลือก
  check(`มี ${welcomeChans.length} ช่อง welcome → fastPlan ปฏิเสธเดา (null) = ดี`, plan1 === null, `ได้ ${JSON.stringify(plan1)?.slice(0, 80)}`);
} else if (welcomeChans.length === 1) {
  check("มี 1 ช่อง welcome → fastPlan เจอ 1 เป้าหมาย (จะเข้าการ์ด preview ไม่ใช่ลบตรง)", Array.isArray(plan1) && plan1.length === 1 && plan1[0].name === "discord_delete_channel");
} else {
  check("ไม่มีช่อง welcome → fastPlan null (จะตอบว่าไม่เจอ)", plan1 === null);
}
// ระบุ id ตรง (เหตุการณ์จริงครั้งที่ 2 ที่ owner นำ id มาให้)
if (welcomeChans[0]) {
  const plan2 = fastPlan(`ลบช่อง ${welcomeChans[0].id}`, st);
  check("ระบุ id ตรง → fastPlan เจอ (แต่ v13 จะส่งเข้าการ์ด ไม่ได้ลบ)", Array.isArray(plan2) && plan2.length === 1);
}
// สั่งลบ id ที่ไม่มีจริง
const plan3 = fastPlan("ลบช่อง 111111111111111111", st);
check("id ไม่มีจริง → fastPlan null (ตอบว่าไม่เจอ ไม่ลบอะไร)", plan3 === null);

console.log("\n═══ B. classifyIntent — ข้อความจริงจากเหตุการณ์ 26 ธ.ค. ═══");
const cases = [
  ["ช่องนี้ควรถูกลบไปนานแล้วนะ ลบให้หน่อย", "delete-หรือ-ambiguous"],
  ["ลบช่อง welcome ให้หน่อย", "delete-หรือ-ambiguous"],
  ["ช่อง 111111111111111111 นี่อยู่ยังไหม ตรวจสอบให้หน่อย", "chat"],
  ["เช็คให้หน่อยว่าช่อง welcome ยังอยู่ไหม", "chat"],
  ["ลบช่องนี้ทิ้งไหม เดี๋ยวเช็คก่อน", "ambiguous-หรือ-chat"],
  ["ทำสรุปสถิติสมาชิกให้หน่อย", "chat"],
  ["ลบทิ้งได้เลย ไม่เอาแล้ว", "delete-หรือ-ambiguous"],
];
for (const [msg, expect] of cases) {
  const got = classifyIntent(msg);
  const ok = expect.split("-หรือ-").includes(got);
  check(`"${msg.slice(0, 40)}" → ${got} (คาด ${expect})`, ok);
}

console.log("\n═══ C. IRREVERSIBLE ครอบเครื่องมือถาวรครบ ═══");
check("discord_delete_channel เป็นถาวร", IRREVERSIBLE.has("discord_delete_channel"));
check("discord_delete_role เป็นถาวร", IRREVERSIBLE.has("discord_delete_role"));
check("discord_ban_member เป็นถาวร", IRREVERSIBLE.has("discord_ban_member"));
check("discord_create_channel ไม่ใช่ถาวร (การ์ดปุ่มกดพอ)", !IRREVERSIBLE.has("discord_create_channel"));

console.log(`\n═══ ผลรวม: ผ่าน ${pass} / ${pass + fail} ═══`);
if (fail > 0) process.exit(1);
console.log("✓ v2 preview gate ทำงานถูกต้องกับข้อมูลเซิร์ฟเวอร์จริง");
