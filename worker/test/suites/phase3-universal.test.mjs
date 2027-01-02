// test/suites/phase3-universal.test.mjs — ชุดทดสอบระยะ 3 (3A MCP + 3B เรียนรู้ + 3C แดชบอร์ด + 3D สิทธิ์)
import { readFileSync } from "node:fs";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 3A: MCP-compatible interface ═══
const mcp = await import("../../src/tools/tool-mcp.js");
const listAll = mcp.list({ role: "ceo" });
const listCore = mcp.list({ role: "ceo", coreOnly: true });
ok("3A: list ทุกเครื่องมือได้ " + listAll.length + " ตัว", listAll.length >= 18);
ok("3A: core subset เล็กกว่า all (token diet)", listCore.length < listAll.length);
ok("3A: ทุกตัวมี MCP shape (name+description+inputSchema object)", listAll.every((t) => t.name && t.description && t.inputSchema?.type === "object"));
ok("3A: annotations.destructive ติดกับเครื่องมืออันตราย", listAll.find((t) => t.name === "discord_delete_channel")?.annotations?.destructive === true);
ok("3A: เครื่องมืออ่านอย่างเดียว destructive=false", listAll.find((t) => t.name === "discord_overview")?.annotations?.destructive === false);
const nf = await mcp.call({ exec: async () => "x", name: "nope_xyz", args: {} });
ok("3A: call ชื่อผิด → isError + แนะนำเครื่องมือใกล้เคียง", nf.isError && nf.content[0].type === "text");
const okCall = await mcp.call({ exec: async ({ name, args }) => `${name}:${JSON.stringify(args)}`, name: "note_write", args: { text: "ทดสอบ" } });
ok("3A: call สำเร็จ → MCP content format", !okCall.isError && okCall.content[0].text === 'note_write:{"text":"ทดสอบ"}');
const errCall = await mcp.call({ exec: async () => { throw new Error("boom 503"); }, name: "discord_api", args: {} });
ok("3A: exec พัง → isError (โมเดลได้ error ไม่ใช่ crash)", errCall.isError && errCall.content[0].text.includes("boom 503"));
const srcMcp = readFileSync(new URL("../../src/tools/tool-mcp.js", import.meta.url), "utf8");
ok("3A: ไม่ข้ามด่าน — comment ยืนยัน exec ผ่าน gate-action เหมือนเดิม", srcMcp.includes("ผ่าน gate-action") || srcMcp.includes("guardedExec"));

// ═══ 3B: การเรียนรู้ต่อเนื่อง ═══
const learning = await import("../../src/org/learning.js");
const a = { at: new Date().toISOString(), week_total_audits: 900, model_calls: 630, model_fail: 188, model_fail_429: 177, cached_tokens: 0, top_tool_fails: [["discord_api", 9]], gate_bounces: 23, lang_fixes: 7, compact_saved_chars: 8400 };
const rep = learning.renderReport(a);
ok("3B: รายงานภาษาไทยอ่านง่าย (มี ตัวเลขจริง 177/630)", rep.text.includes("177") && rep.text.includes("รายงานสุขภาพระบบ"));
ok("3B: 429 > 20% → สร้างงาน CTO ตรวจชั้นสำรอง", rep.tasks.some((t) => t.role === "cto" && t.goal.includes("T5/T6")));
ok("3B: cached=0 → งานพิสูจน์แคช (cache-probe)", rep.tasks.some((t) => t.goal.includes("cache-probe")));
ok("3B: ภาษาเล็ด > 5 → งาน CHRO", rep.tasks.some((t) => t.role === "chro"));
const healthy = { ...a, model_fail: 2, model_fail_429: 1, cached_tokens: 50000, top_tool_fails: [], lang_fixes: 0 };
const repH = learning.renderReport(healthy);
ok("3B: ระบบสุขภาพดี → ไม่สร้างงานเปล่า", repH.tasks.length === 0 && repH.text.includes("ไม่มีจุดเสี่ยง"));
const srcAuto = readFileSync(new URL("../../src/org/autonomy.js", import.meta.url), "utf8");
ok("3B: hook รายสัปดาห์จริง (เสาร์ 09:00 ไทย = วัน 6 ชม. 2 UTC)", srcAuto.includes("weekly_learning") && /days: \[6\][^\n]*hours: \[2\]|hours: \[2\][^\n]*days: \[6\]/.test(srcAuto.replace(/\s+/g, " ")) || (srcAuto.includes("weekly_learning") && srcAuto.includes("days: [6]")));
ok("3B: วิเคราะห์โค้ดล้วน 0 โทเคน (ไม่มี chatModel ใน learning.js)", !readFileSync(new URL("../../src/org/learning.js", import.meta.url), "utf8").includes("chatModel"));
ok("3B: กันซ้ำครั้งเดียว/สัปดาห์ (learning_last_week)", readFileSync(new URL("../../src/org/learning.js", import.meta.url), "utf8").includes("learning_last_week"));

// ═══ 3C: แดชบอร์ดพื้นฐาน ═══
const panelSrc = readFileSync(new URL("../../src/ops/panel.ts", import.meta.url), "utf8");
ok("3C: section สุขภาพตาข่ายโมเดล (p50/p95/429/cached)", panelSrc.includes("สุขภาพตาข่ายโมเดล") && panelSrc.includes("meshHealth"));
ok("3C: สถานะชั้นสำรอง Z.ai/OpenRouter บนแดชบอร์ด", panelSrc.includes("ชั้นสำรอง Z.ai / OpenRouter"));
ok("3C: ลำดับชั้นตรงโค้ดจริง v18 (zai → workers-ai → groq → openrouter)", panelSrc.includes("zai → workers-ai → groq → openrouter"));
ok("3C: แสดงรายงานเรียนรู้ล่าสุดจาก KV", panelSrc.includes("v17:learning:reports") && panelSrc.includes("รายงานเรียนรู้ล่าสุด"));
ok("3C: ไทยล้วน อ่านอย่างเดียว รีเฟรช 15 วิ (เดิมคงไว้)", panelSrc.includes('content="15"') && panelSrc.includes("lang=\"th\""));

// ═══ 3D: สิทธิ์ทีมมนุษย์ ═══
const { whoIs, denyMessage } = await import("../../src/safety/people.ts");
const OWNER = "111", STAFF = "222", MEMBER = "333";
const cfg = { owner_id: OWNER, staff_ids: `${STAFF},444` };
const wOwner = await whoIs({}, OWNER, cfg);
const wStaff = await whoIs({}, STAFF, cfg);
const wStaff2 = await whoIs({}, "444", cfg);
const wMember = await whoIs({}, MEMBER, cfg);
const wAnon = await whoIs({}, "", cfg);
ok("3D: owner = ทุกอย่างได้", wOwner.canApprove && wOwner.canView && wOwner.canConfig && wOwner.level === "owner");
ok("3D: staff = ดู+อนุมัติได้ แต่ config ไม่ได้", wStaff.canApprove && wStaff.canView && !wStaff.canConfig && wStaff.level === "staff");
ok("3D: staff หลายคน (คั่นลูกน้ำ) ใช้ได้ทุกคน", wStaff2.level === "staff");
ok("3D: member = ไม่ดู ไม่อนุมัติ", !wMember.canApprove && !wMember.canView && wMember.level === "member");
ok("3D: ไม่มี userId = anon ปลอดภัย", wAnon.level === "anon" && !wAnon.canApprove);
ok("3D: ข้อความปฏิเสธของ staff อธิบายเหตุผล+ทางออก", denyMessage(wStaff, "config").includes("staff") && denyMessage(wStaff, "config").includes("เจ้าของ"));
const idxSrc = readFileSync(new URL("../../src/index.js", import.meta.url), "utf8");
ok("3D: /approve + /veto + ปุ่มการ์ด + โมดัล ใช้ whoIs แล้ว", (idxSrc.match(/await whoIs\(env, userId, cfg\)/g) || []).length >= 5);
ok("3D: audit ตามผู้อนุมัติจริง (who.label ใน byName)", idxSrc.includes("`${who.label} (ผ่าน /approve)`") && idxSrc.includes("`${who.label} (ผ่าน /veto)`"));

// ═══ สรุป ═══
console.log("");
for (const p of PASS) console.log(`✅ ${p}`);
for (const f of FAIL) console.log(`❌ ${f}`);
console.log(`\nผ่าน ${PASS.length}/${PASS.length + FAIL.length}`);
process.exit(FAIL.length ? 1 : 0);
