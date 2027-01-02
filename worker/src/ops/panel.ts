// worker/src/ops/panel.ts — แดชบอร์ดพื้นฐานดูสถานะทีม AI (v6, 20 ธ.ค. 2026)
//
// หลักการ (owner กำหนด): "สร้างไว้เฉยๆให้มันดูได้ว่า AI กำลังทำอะไร ทำงานหรือไม่"
//   · หน้าเดียว อ่านอย่างเดียว ภาษาไทยทั้งหมด รีเฟรชอัตโนมัติทุก 15 วินาที
//   · ไม่มี framework — HTML สั้นๆ โหลดไว (ยังไม่ทุ่มด้าน dashboard แบบที่ owner บอก)
//   · ความปลอดภัย: ถ้าตั้ง secret DASH_KEY ต้องเปิดพร้อม ?key=... เท่านั้น (แนะนำให้ตั้ง)
//   · ไม่แสดงคำตอบเก่าของ AI (เราไม่เก็บแล้ว) — แสดงเฉพาะ "งานอะไร เข้าสถานะอะไร เมื่อไร"
// v7 (21 ธ.ค. 2026): เพิ่มส่วน "โครงการบริษัทขับเคลื่อนตัวเอง" + การ์ดนับ "โครงการเดินหน้า"
// v20.3 (เฟส 3): ย้ายจาก panel.js เป็น TypeScript แบบ strict — ตรรกะ/HTML เดิม 100% เพิ่มแค่ type
//   (แถวจาก DB เป็นข้อมูลไดนามิกหลายตาราง จึงพิมพ์เป็น Row แบบหลวมเฉพาะจุด render — ไม่เล่นละคร type)
import type { Env, ConfigMap } from "../types/core.js";
import { sb, getConfig } from "../data/store.ts";
import { permissionsSummary } from "../org/permissions.js";
import { quotaSummary } from "../ops/quota.ts"; // v18: งบโควตาบนแดชบอร์ด

type Row = { [k: string]: any; _err?: boolean };

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => (({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[c] ?? c));
const ago = (iso: unknown) => {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return "-";
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return `${s} วิที่แล้ว`;
  if (s < 3600) return `${Math.floor(s / 60)} นาทีที่แล้ว`;
  if (s < 86400) return `${Math.floor(s / 3600)} ชม.ที่แล้ว`;
  return `${Math.floor(s / 86400)} วันที่แล้ว`;
};
const TH_TIME = (iso: unknown) => {
  const t = Date.parse(String(iso ?? ""));
  return Number.isFinite(t) ? new Date(t).toLocaleString("th-TH", { timeZone: "Asia/Bangkok", dateStyle: "short", timeStyle: "short" }) : "-";
};

const ROLE_TH: Record<string, string> = { ceo: "CEO", coo: "COO", cto: "CTO", cmo: "CMO", chro: "CHRO", system: "ระบบ" };
const STATUS_TH: Record<string, string> = { open: "🟡 กำลังทำ", done: "🟢 เสร็จ", failed: "🔴 ล้มเหลว", pending: "🟠 รออนุมัติ", approved: "🟢 อนุมัติ", vetoed: "⚫ ยกเลิก", running: "⚙️ กำลังลงมือ", proposed: "🟡 รอพิจารณา", active: "🟢 เดินหน้า", paused: "⏸️ พัก", dropped: "⚫ ยกเลิก" };
const st = (s: unknown) => STATUS_TH[String(s)] ?? esc(s);

async function table(env: Env, query: string, _cols?: unknown): Promise<Row[]> {
  try {
    return ((await sb<Row[]>(env, "GET", query)) ?? []) as Row[];
  } catch {
    return [{ _err: true }]; // ตารางยังไม่ติดตั้ง / พังชั่วคราว — dashboard ยังแสดงส่วนอื่นได้
  }
}

function card(label: string, value: unknown, color: string): string {
  return `<div class="card"><div class="num" style="color:${color}">${esc(value)}</div><div class="lbl">${esc(label)}</div></div>`;
}
function tbl(headers: string[], rows: any[][]): string {
  if (!rows.length) return `<p class="empty">ยังไม่มีข้อมูล</p>`;
  if ((rows[0] as any)?._err) return `<p class="empty warn">ตารางนี้ยังไม่พร้อม (ติดตั้ง migration ใน supabase/migrations ก่อน)</p>`;
  return `<table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

interface MeshHealth {
  calls: number; fails: number; rate429: number; cached: number;
  p50: number | null; p95: number | null;
  backup: { zai: boolean; openrouter: boolean };
  lastLearning: { week?: string; [k: string]: unknown } | null;
}

async function dashboardData(env: Env) {
  const cfg = await getConfig(env, true).catch(() => ({}) as ConfigMap);
  const [tasks, pending, meetings, auditRows, initiatives] = await Promise.all([
    table(env, "agent_tasks?order=id.desc&limit=15&select=id,role,goal,source,status,created_at"),
    table(env, "agent_pending?order=id.desc&limit=10&select=id,role,tool,args,status,created_at"),
    table(env, "agent_meetings?order=id.desc&limit=8&select=id,topic,proposer,status,result,votes_summary,created_at"),
    table(env, "agent_audit?order=id.desc&limit=12&select=id,role,tool,ok,created_at"),
    table(env, "agent_initiatives?order=updated_at.desc&limit=10&select=id,title,status,owner_role,tasks,updated_at"),
  ]);
  const openTasks = tasks.filter((r) => r.status === "open").length;
  const waitPending = pending.filter((r) => r.status === "pending").length;
  const errAudit = auditRows.filter((r) => r.ok === false).length;
  const activeIni = initiatives.filter((r) => r.status === "active").length;
  // v10.1 ระยะ 1: สรุปสิทธิ์ชั่วคราว (ชั้น 1) — แสดงบนแดชบอร์ดให้ owner เห็นว่า AI ทำอะไรได้เองแล้ว
  const perms = await permissionsSummary(env).catch(() => ({ grants: [] as Row[], denials: [] as Row[] }));
  // v17 3C: สุขภาพตาข่ายโมเดล 24 ชม. (โค้ดล้วน — p50/p95/429/cached + สถานะชั้นสำรอง + รายงานเรียนรู้)
  const mesh = await meshHealth(env, cfg);
  // v18: งบโควตาวันนี้ + แผนงานล่าสุด (ถ้าตาราง agent_plans ยังไม่ติดตั้ง = แสดงว่าง)
  const quota = await quotaSummary(env).catch(() => null);
  const plans = await table(env, "agent_plans?order=id.desc&limit=6&select=id,plan_date,role,goal,slot_time,status").catch(() => [] as Row[]);
  return { cfg, tasks, pending, meetings, auditRows, initiatives, openTasks, waitPending, errAudit, activeIni, perms, mesh, quota, plans };
}

// v17 3C: สถิติโมเดลจาก audit จริง (24 ชม.) + สถานะชั้นสำรอง + รายงานเรียนรู้ล่าสุดจาก KV
async function meshHealth(env: Env, cfg: ConfigMap): Promise<MeshHealth> {
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const rows = ((await table(env, `agent_audit?tool=like.model:*&created_at=gte.${since}&select=tool,ok,result&limit=1000`).catch(() => [])) ?? []) as Row[];
  const modelRows = rows.filter((r) => !r._err);
  const fails = modelRows.filter((r) => !r.ok);
  const r429 = fails.filter((r) => /429|rate/i.test(String(r.result ?? ""))).length;
  let cached = 0, mss: number[] = [];
  for (const r of modelRows) {
    const c = String(r.result ?? "").match(/cached=(\d+)/);
    if (c) cached += Number(c[1]);
    const m = String(r.result ?? "").match(/ms=(\d+)/);
    if (m) mss.push(Number(m[1]));
  }
  mss.sort((a, b) => a - b);
  const pct = (p: number): number | null => (mss.length ? mss[Math.min(mss.length - 1, Math.floor(mss.length * p))] ?? null : null);
  // รายงานเรียนรู้ล่าสุด (v17 3B เก็บใน KV)
  let lastLearning: MeshHealth["lastLearning"] = null;
  try {
    const raw = await env.KV?.get("v17:learning:reports").catch(() => null);
    if (raw) {
      const all = JSON.parse(raw) as MeshHealth["lastLearning"][];
      lastLearning = all[all.length - 1] ?? null;
    }
  } catch { /* KV ไม่พร้อม = ไม่แสดง */ }
  return {
    calls: modelRows.length,
    fails: fails.length,
    rate429: r429,
    cached,
    p50: pct(0.5), p95: pct(0.95),
    backup: {
      zai: !!(cfg.zai_api_key || env.ZAI_API_KEY),
      openrouter: !!(cfg.openrouter_api_key || env.OPENROUTER_API_KEY),
    },
    lastLearning,
  };
}

function renderHtml(d: Awaited<ReturnType<typeof dashboardData>>): string {
  const { cfg, tasks, pending, meetings, auditRows, initiatives, openTasks, waitPending, errAudit, activeIni, perms, mesh, quota, plans } = d;
  const hbs = Object.entries(cfg)
    .filter(([k]) => k.startsWith("hb_last_"))
    .map(([k, v]) => ({ role: k.replace("hb_last_", "").replace(/_hb$|_daily$/, ""), at: v }))
    .slice(0, 10);
  const toolTh: Record<string, string> = { discord_delete_channel: "ลบช่อง", discord_kick_member: "เตะสมาชิก", discord_ban_member: "แบนสมาชิก", discord_create_channel: "สร้างช่อง", discord_create_event: "สร้างกิจกรรม", discord_send_message: "ส่งข้อความ", cf_write: "แก้ Cloudflare" };
  return `<!doctype html><html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>ORDIVERITH AI C-Suite — แดชบอร์ด</title>
<style>
:root{--bg:#0f1115;--card:#1a1d24;--line:#2a2e38;--tx:#e8eaf0;--mut:#8b93a3;--ok:#57f287;--wait:#f0b232;--bad:#ed4245;--meet:#9b59b6}
*{box-sizing:border-box}body{margin:0;font-family:'Segoe UI','Noto Sans Thai',Tahoma,sans-serif;background:var(--bg);color:var(--tx);padding:20px}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--mut);font-size:13px;margin-bottom:18px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;text-align:center}
.num{font-size:30px;font-weight:700}.lbl{color:var(--mut);font-size:13px;margin-top:4px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:16px}
h2{font-size:15px;margin:0 0 10px;color:var(--mut);font-weight:600;text-transform:uppercase;letter-spacing:.5px}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut);font-weight:600}.empty{color:var(--mut);font-size:13px;margin:4px 0}
.warn{color:var(--wait)}.badge{display:inline-block;background:var(--line);border-radius:6px;padding:1px 7px;font-size:12px}
footer{color:var(--mut);font-size:12px;text-align:center;margin-top:8px}
</style></head><body>
<h1>🏢 ORDIVERITH AI C-Suite — แดชบอร์ดทีม AI</h1>
<div class="sub">เซิร์ฟเวอร์: ${esc(cfg.guild_id ? "เชื่อมต่อแล้ว" : "ยังไม่ผูก")} · ระบบพร้อม: ${cfg.setup_done ? "ใช่" : esc(cfg.setup_error ?? "กำลังตั้งค่า")} · อัปเดตล่าสุด ${esc(TH_TIME(new Date().toISOString()))} (รีเฟรชอัตโนมัติ 15 วิ)</div>
<div class="grid">
${card("งานค้างตอนนี้", openTasks, "var(--wait)")}
${card("โครงการเดินหน้า", activeIni, "var(--ok)")}
${card("รอ owner อนุมัติ", waitPending, "var(--meet)")}
${card("การประชุมล่าสุด", meetings.filter((r) => !r._err).length, "var(--meet)")}
${card("ความผิดพลาดล่าสุด", errAudit, errAudit > 0 ? "var(--bad)" : "var(--ok)")}
${card("โมเดล p50/p95 (24ชม.)", (mesh?.p50 != null ? (mesh.p50 >= 1000 ? (mesh.p50 / 1000).toFixed(1) + "s" : mesh.p50 + "ms") : "-") + " / " + (mesh?.p95 != null ? (mesh.p95 >= 1000 ? (mesh.p95 / 1000).toFixed(1) + "s" : mesh.p95 + "ms") : "-"), mesh?.p95 != null && mesh.p95 < 6000 ? "var(--ok)" : "var(--wait)")}
${card("โทเคนโดนแคช (24ชม.)", mesh?.cached ? mesh.cached.toLocaleString("th-TH") : "0", mesh?.cached > 0 ? "var(--ok)" : "var(--wait)")}
</div>
<section><h2>📊 งบโควตาวันนี้ (v18 Quota Governor)</h2>
<table><tr><th>ผู้ให้บริการ</th><th>ใช้ไป/งบ</th><th>tokens</th><th>ล้มเหลว</th></tr>
${quota && Object.keys(quota.byProvider).length ? Object.entries(quota.byProvider).map(([p, s]) => `<tr><td>${esc(p)}</td><td>${s.requests}/${quota.budgets[p] ?? "?"}</td><td>${s.tokens.toLocaleString("th-TH")}</td><td>${s.failures}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">ยังไม่มีการเรียกโมเดลวันนี้</td></tr>`}
<tr><td><b>งานอัตโนมัติรวม</b></td><td colspan="3">${quota ? `${quota.totalRequests}/${quota.autoBudget} (เหลือ ${quota.autoLeft})` : "-"}</td></tr>
</table></section>
<section><h2>🗂️ แผนงานล่าสุด (v18 Self-Planning)</h2>
${tbl(["วันที่", "ตำแหน่ง", "เวลา UTC", "สถานะ", "เป้าหมาย"], (plans || []).filter((r) => !r._err).map((r) => [esc(String(r.plan_date).slice(0, 10)), esc(r.role), esc(r.slot_time || "-"), st(r.status), esc(String(r.goal || "").slice(0, 80))]))}
<p class="empty">เปิดใช้แผนงาน: /setconfig autonomy_mode shadow (สร้างแผนเท่านั้น) หรือ plan (ปลุกทำงานตามแผน)</p>
</section>
<section><h2>🛰️ สุขภาพตาข่ายโมเดล (v18) — zai → workers-ai → groq → openrouter</h2>
<table><tr><th>ตัวชี้วัด 24 ชม.</th><th>ค่า</th><th>อ่านว่า</th></tr>
<tr><td>การเรียกโมเดล</td><td>${mesh?.calls ?? "-"}</td><td>จำนวน call จริงจาก audit</td></tr>
<tr><td>ล้มเหลว / จากโควตา 429</td><td>${mesh?.fails ?? "-"} / ${mesh?.rate429 ?? "-"}</td><td>${mesh && mesh.calls ? Math.round((mesh.rate429 / Math.max(mesh.fails, 1)) * 100) : 0}% ของ fail มาจากโควตา — แก้ได้ด้วยชั้นสำรอง/แคช</td></tr>
<tr><td>โทเคนโดนแคช (ไม่นับโควตา)</td><td>${mesh?.cached?.toLocaleString("th-TH") ?? "0"}</td><td>${mesh?.cached > 0 ? "แคชทำงานแล้ว (v17 1B)" : "ยังเป็น 0 — ตรวจด้วย /internal/cache-probe"}</td></tr>
<tr><td>ชั้นสำรอง Z.ai / OpenRouter</td><td>${mesh?.backup?.zai ? "✅ พร้อม" : "⬜ ยังไม่ใส่ key"} / ${mesh?.backup?.openrouter ? "✅ พร้อม" : "⬜ ยังไม่ใส่ key"}</td><td>ใส่ได้ที่ /setconfig zai_api_key หรือ openrouter_api_key</td></tr>
${mesh?.lastLearning ? `<tr><td>รายงานเรียนรู้ล่าสุด</td><td>${esc(mesh.lastLearning.week ?? "-")}</td><td>งานปรับปรุงถูกสร้างให้ทีมอัตโนมัติแล้ว (ดูรายการงานด้านบน)</td></tr>` : ""}
</table></section>
<section><h2>🗂️ โครงการบริษัทขับเคลื่อนตัวเอง (เสนอ → อนุมัติ → kick-off → เสร็จ)</h2>
${tbl(["#", "โครงการ", "เจ้าของ", "สถานะ", "งานย่อย", "ขยับล่าสุด"],
    initiatives.filter((r) => !r._err).map((r) => {
      const ts: Row[] = Array.isArray(r.tasks) ? r.tasks : [];
      const doneN = ts.filter((t) => t?.status === "done").length;
      return [r.id, esc(String(r.title).slice(0, 60)), esc(ROLE_TH[r.owner_role] ?? r.owner_role), st(r.status), `${doneN}/${ts.length}`, esc(ago(r.updated_at))];
    }))}</section>
<section><h2>⏳ รออนุมัติจาก owner (กดปุ่มในช่อง staff)</h2>
${tbl(["#", "ตำแหน่ง", "การกระทำ", "สถานะ", "เมื่อ"],
    pending.filter((r) => !r._err).map((r) => [
      r.id, esc(ROLE_TH[r.role] ?? r.role),
      esc((toolTh[r.tool] ?? r.tool) + " " + Object.entries(r.args ?? {}).slice(0, 2).map(([k, v]) => `${k}=${String(v).slice(0, 30)}`).join(" ")).slice(0, 90),
      st(r.status), esc(ago(r.created_at)),
    ]))}</section>
<section><h2>⏱️ สิทธิ์ชั่วคราวที่ยังมีผล (AI ทำเองได้ — ไม่ต้องขอทุกครั้ง)</h2>
${perms?.grants?.length
    ? tbl(["ตำแหน่ง", "เครื่องมือ", "ขอบเขต", "หมดอายุ", "หมายเหตุ"],
        perms.grants.map((g: Row) => [esc(ROLE_TH[g.role] ?? g.role), esc(g.tool), esc(g.scope), esc(ago(g.expires)), esc((g.note ?? "").slice(0, 40))]))
    : "<p class='muted'>ยังไม่มี — กดปุ่ม \"อนุญาต 24 ชม.\" ในการ์ดอนุมัติเพื่อลดการขอซ้ำ</p>"}
${perms?.denials?.length ? `<h3>💬 คำขอที่เคยถูกปฏิเสธพร้อมเหตุผล (ล่าสุด)</h3>${tbl(["คำขอ", "ครั้ง", "เหตุผลของ owner"], perms.denials.map((x: Row) => [esc(x.sig), x.count, esc(x.reason)]))}` : ""}</section>
<section><h2>📋 ที่ประชุมล่าสุด</h2>
${tbl(["#", "วาระ", "ผล", "เสียง", "เมื่อ"],
    meetings.filter((r) => !r._err).map((r) => [
      r.id, esc(String(r.topic).slice(0, 70)), st(r.result), esc(r.votes_summary ?? "-"), esc(ago(r.created_at)),
    ]))}</section>
<section><h2>🗂️ งานล่าสุด (ไม่เก็บเนื้อหาคำตอบ — ดูบทสนทนาได้ใน Discord)</h2>
${tbl(["#", "ตำแหน่ง", "งาน/คำถาม", "ที่มา", "สถานะ", "เมื่อ"],
    tasks.filter((r) => !r._err).map((r) => [
      r.id, esc(ROLE_TH[r.role] ?? r.role), esc(String(r.goal ?? "").replace(/^\[สมาชิก[^\]]*\]\s*/, "").slice(0, 80)),
      `<span class="badge">${esc(r.source)}</span>`, st(r.status), esc(ago(r.created_at)),
    ]))}</section>
<section><h2>🛠️ การลงมือล่าสุด (audit)</h2>
${tbl(["ตำแหน่ง", "เครื่องมือ", "ผล", "เมื่อ"],
    auditRows.filter((r) => !r._err).map((r) => [
      esc(ROLE_TH[r.role] ?? r.role), esc(toolTh[r.tool] ?? r.tool), r.ok ? "🟢" : "🔴", esc(ago(r.created_at)),
    ]))}</section>
<section><h2>💓 รอบตรวจล่าสุดของแต่ละตำแหน่ง</h2>
${hbs.length ? `<table><tbody>${hbs.map((h) => `<tr><td>${esc(ROLE_TH[h.role] ?? h.role)}</td><td>${esc(ago(h.at))}</td></tr>`).join("")}</tbody></table>` : `<p class="empty">ยังไม่มีบันทึกรอบตรวจ</p>`}</section>
<footer>ORDIVERITH AI C-Suite · หน้านี้อ่านอย่างเดียว · ตั้ง secret DASH_KEY เพื่อล็อคการเข้าถึง (?key=...)</footer>
</body></html>`;
}

// จุดเข้า: (request, env) → Response HTML
export async function handleDashboard(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (env.DASH_KEY) {
    const got = url.searchParams.get("key") ?? request.headers.get("x-dash-key") ?? "";
    if (got !== env.DASH_KEY) return new Response("ต้องใส่รหัสผ่าน (?key=...)", { status: 401, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const d = await dashboardData(env);
  return new Response(renderHtml(d), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export { dashboardData };
