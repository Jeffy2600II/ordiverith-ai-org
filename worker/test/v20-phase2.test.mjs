// test/v20-phase2.test.mjs — v20.2 Phase 2: workflow registry + outbox + acceptance + durable flow
// เกณฑ์ผ่านของเฟส 2 (รายงาน v20 บท 8): งานแผนมีผลงานและตรวจ acceptance ได้
//   + rollback ได้ (flag off = พฤติกรรมเดิม) + outbox กันคำตอบหาย/ซ้ำ (ADR-5)
import { readFileSync } from "node:fs";
import { evaluateAcceptance, wfMarkerKey, filterWorkflowDriven } from "../src/ops/acceptance.ts";
import { claimReplyOutbox, markReplySent, replyKey, sweepReplyOutbox } from "../src/ops/outbox.ts";
import { dispatchAgentTask, WORKFLOW_MODE_KEY, WF_DAILY_CAP } from "../src/ops/workflow-registry.ts";
import { runAgentTaskFlow, _setProcessTaskForTest } from "../src/ops/task-flow-logic.ts";
import { clearConfigCache } from "../src/data/store.ts";

const PASS = [], FAIL = [];
const ok = (name, cond, detail = "") => (cond ? PASS : FAIL).push(name + (detail ? ` — ${detail}` : ""));

// ═══ 0) โครงสร้างโค้ด: invariant ที่ต้องอยู่ครบ (อ่านไฟล์จริง — กัน refactor ล่องหน) ═══
{
  const loop = readFileSync(new URL("../src/conversation/loop.js", import.meta.url), "utf8");
  const planner = readFileSync(new URL("../src/org/planner.js", import.meta.url), "utf8");
  const autonomy = readFileSync(new URL("../src/org/autonomy.js", import.meta.url), "utf8");
  const index = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const wrangler = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  // ดึง "ตัว PATCH ของ checkpoint" มาดูจริง — body ต้องมีแค่ steps+history (ไม่มี locked_until)
  const cpAt = loop.indexOf("v20.2 Phase 2 checkpoint");
  const cpBody = cpAt >= 0 ? loop.slice(cpAt, cpAt + 700).match(/\{ steps, history: flattenForSave\(msgs\)\.slice\(-30\) \}/) : null;
  ok("loop: checkpoint ต่อรอบเขียน history + steps (ไม่แตะ locked_until)",
    cpAt >= 0 && !!cpBody && !loop.slice(cpAt, cpAt + 700).match(/locked_until\s*:/));
  ok("loop: sendReply ผ่าน outbox (claim ก่อนส่ง + mark หลังส่ง + fail-open)",
    loop.includes("claimReplyOutbox") && loop.includes("already-sent") && loop.includes("obMark?.(") && loop.includes("fail-open"));
  ok("planner: dispatch ผ่าน workflow ก่อนคิว + ถอยไปคิวเดิมได้",
    planner.includes("dispatchAgentTask") && planner.includes('via: "workflow"') && planner.indexOf("dispatchAgentTask") < planner.indexOf("TASK_EVENTS?.send"));
  ok("autonomy: งานที่ workflow ขับถูกข้าม + เรียก outbox sweep",
    autonomy.includes("filterWorkflowDriven") && autonomy.includes("sweepReplyOutbox"));
  ok("index: export AgentTaskFlow + queue consumer ใช้ finalizePlanTask",
    index.includes("AgentTaskFlow") && index.includes("finalizePlanTask"));
  ok("wrangler: binding AGENT_FLOW ลงทะเบียน (class AgentTaskFlow)",
    wrangler.includes('binding = "AGENT_FLOW"') && wrangler.includes('class_name = "AgentTaskFlow"'));
  // v20.2 (บทเรียนจาก production จริง): คลาส Workflow ที่ไม่ extends WorkflowEntrypoint
  //   create() สำเร็จแต่ instance errored ทันทีทุกตัว — MaintenanceFlow ของ v19 เจอมา 4 วัน
  const taskFlow = readFileSync(new URL("../src/ops/task-flow.ts", import.meta.url), "utf8");
  const flows = readFileSync(new URL("../src/ops/flows.ts", import.meta.url), "utf8");
  ok("flow: AgentTaskFlow extends WorkflowEntrypoint (จาก cloudflare:workers — ไม่ใช่ cloudflare:workflows)",
    taskFlow.includes("extends WorkflowEntrypoint") && taskFlow.includes('from "cloudflare:workers"'));
  ok("flow: MaintenanceFlow extends WorkflowEntrypoint (แก้ bug งานบ้านกลางคืนไม่เคยรัน v19)",
    flows.includes("extends WorkflowEntrypoint") && flows.includes('from "cloudflare:workers"'));
  ok("flow: logic แยกจากคลาส (ทดสอบใน Node ได้ ไม่ import cloudflare:workers/workflows)",
    taskFlow.includes("task-flow-logic") &&
    !readFileSync(new URL("../src/ops/task-flow-logic.ts", import.meta.url), "utf8").includes('from "cloudflare:'));
}

// ═══ mock ฐานข้อมูล (Supabase REST จำลอง — ตามแบบ v20-phase1) ═══
function makeMockDb() {
  const state = { cfg: {}, tasks: {}, plans: {}, deletedKeys: [], audits: [], planPatches: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const prefer = String(init.headers?.Prefer ?? init.headers?.prefer ?? "");
    if (u.includes("/rest/v1/agent_config")) {
      if (method === "GET") {
        let rows = Object.entries(state.cfg).map(([key, value]) => ({ key, value, updated_at: new Date().toISOString() }));
        const eq = u.match(/key=eq\.([^&]+)/);
        if (eq) {
          const k = decodeURIComponent(eq[1]);
          rows = rows.filter((r) => r.key === k);
        } else if (u.includes("key=like.")) {
          const pat = decodeURIComponent(u.split("key=like.")[1]?.split("&")[0] ?? "").replace(/\*/g, "");
          rows = rows.filter((r) => r.key.startsWith(pat));
        }
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      if (method === "DELETE") {
        const m = u.match(/key=eq\.([^&]+)/);
        if (m) { const k = decodeURIComponent(m[1]); delete state.cfg[k]; state.deletedKeys.push(k); }
        return new Response(null, { status: 204 });
      }
      // POST: array (outbox claim / setConfig bulk) หรือ object เดี่ยว (setConfig)
      try {
        const b = JSON.parse(String(init.body ?? "{}"));
        const rowsIn = Array.isArray(b) ? b : [b];
        const out = [];
        for (const row of rowsIn) {
          if (!row?.key) continue;
          if (prefer.includes("ignore-duplicates") && state.cfg[row.key] != null) continue; // PK ชน = แถวเดิม
          state.cfg[row.key] = row.value ?? null;
          if (prefer.includes("return=representation")) out.push({ key: row.key });
        }
        return new Response(JSON.stringify(out), { status: 201 });
      } catch { /* body ไม่ใช่ JSON */ }
      return new Response("[]", { status: 201 });
    }
    if (u.includes("/rest/v1/agent_tasks") && method === "GET") {
      const m = u.match(/id=eq\.(\d+)/);
      const row = m ? state.tasks[Number(m[1])] : null;
      return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
    }
    if (u.includes("/rest/v1/agent_tasks") && (method === "PATCH" || method === "POST")) {
      try {
        const b = JSON.parse(String(init.body ?? "{}"));
        if (method === "PATCH") {
          const m = u.match(/id=eq\.(\d+)/);
          if (m && state.tasks[Number(m[1])]) Object.assign(state.tasks[Number(m[1])], b);
        } else if (b?.role) { state.tasks[b.id ?? 999] = { id: b.id ?? 999, ...b }; }
      } catch {}
      return new Response("[]", { status: 200 });
    }
    if (u.includes("/rest/v1/agent_audit") && method === "POST") {
      try { state.audits.push(JSON.parse(String(init.body ?? "{}"))); } catch {}
      return new Response("[]", { status: 201 });
    }
    if (u.includes("/rest/v1/agent_plans")) {
      if (method === "GET") {
        const pd = u.match(/plan_date=eq\.(\d{4}-\d{2}-\d{2})/);
        const rows = pd ? (state.plans[pd[1]] ?? []) : [];
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      if (method === "PATCH") {
        try { state.planPatches.push(JSON.parse(String(init.body ?? "{}"))); } catch {}
        return new Response("[]", { status: 200 });
      }
    }
    return new Response("[]", { status: 200 });
  };
  return { state };
}
const env = { SUPABASE_URL: "http://mock", SUPABASE_SERVICE_KEY: "k", DISCORD_BOT_TOKEN: "test-token" };
const refresh = () => clearConfigCache(); // ล้างแคช config 60 วิหลังแก้ state ตรง ๆ

// ═══ 1) outbox: claim / dedup / takeover / mark ═══
{
  const { state } = makeMockDb();
  const c1 = await claimReplyOutbox(env, 101, "คำตอบทดสอบ");
  ok("outbox: claim ครั้งแรก = claimed", c1.kind === "claimed", JSON.stringify(c1));
  const c2 = await claimReplyOutbox(env, 101, "คำตอบทดสอบ");
  ok("outbox: claim ซ้ำ (recent) = takeover (กันคำตอบหายจาก slice ที่ตาย)", c2.kind === "takeover", JSON.stringify(c2));
  await markReplySent(env, 101, ["msg-1", "msg-2"]);
  ok("outbox: mark แล้ว st=sent + เก็บ ids", state.cfg[replyKey(101)]?.st === "sent" && JSON.stringify(state.cfg[replyKey(101)]?.ids) === JSON.stringify(["msg-1", "msg-2"]));
  const c3 = await claimReplyOutbox(env, 101, "คำตอบทดสอบ");
  ok("outbox: claim หลัง sent = already-sent (retry ไม่ส่งซ้ำ)", c3.kind === "already-sent" && c3.ids?.length === 2, JSON.stringify(c3));
  state.cfg[replyKey(102)] = { st: "claimed", at: new Date(Date.now() - 5 * 60e3).toISOString(), channel_id: "ch", text: "ค้างจากคนที่ตาย" };
  const c4 = await claimReplyOutbox(env, 102, "คำตอบใหม่");
  ok("outbox: claimed ค้าง > 3 นาที = takeover (sweep/ยึดคืนได้)", c4.kind === "takeover", JSON.stringify(c4));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("network down"); };
  const c5 = await claimReplyOutbox(env, 103, "x");
  ok("outbox: DB พัง = error (fail-open ส่งตรงตามพฤติกรรมเดิม)", c5.kind === "error");
  globalThis.fetch = realFetch;
}

// ═══ 2) acceptance: ประเมินแบบ deterministic ═══
ok("acceptance: done + มีผลงาน = ผ่าน", evaluateAcceptance({ status: "done", result: "discord_overview: พบ 12 ช่อง", steps: 3 }).passed === true);
ok("acceptance: done + NOOP = ไม่ผ่าน", evaluateAcceptance({ status: "done", result: "NOOP", steps: 0 }).passed === false);
ok("acceptance: done + result ว่าง = ไม่ผ่าน (กัน done หลอก)", evaluateAcceptance({ status: "done", result: "", steps: 5 }).passed === false);
ok("acceptance: failed = ไม่ผ่าน", evaluateAcceptance({ status: "failed", result: "มีรายงาน", steps: 3 }).passed === false);
ok("acceptance: evidence เก็บ steps + หัวผลงาน", (() => {
  const v = evaluateAcceptance({ status: "done", result: "note_write: จดบทเรียนแล้ว", steps: 2 });
  return v.evidence.steps === 2 && v.evidence.has_result === true && v.evidence.result_head.includes("note_write");
})());

// ═══ 3) workflow marker: กันสองคนขับงานเดียว ═══
{
  const { state } = makeMockDb();
  const { setWfMarker } = await import("../src/ops/acceptance.ts");
  await setWfMarker(env, 201, "at-201");
  refresh();
  const open = [{ id: 201 }, { id: 202 }];
  const removed = await filterWorkflowDriven(env, open);
  ok("marker: งานที่ workflow ขับถูกตัดออกจาก dispatch", removed === 1 && open.length === 1 && open[0].id === 202, `removed=${removed}`);
  state.cfg[wfMarkerKey(203)] = { iid: "at-203", at: new Date(Date.now() - 3 * 3600e3).toISOString() };
  refresh();
  const open2 = [{ id: 203 }];
  const removed2 = await filterWorkflowDriven(env, open2);
  ok("marker: หมดอายุ = ไม่ตัด + ล้าง marker (คิวรับงานต่อ)", removed2 === 0 && open2.length === 1 && state.deletedKeys.includes(wfMarkerKey(203)),
    `removed2=${removed2} deleted=${JSON.stringify(state.deletedKeys)}`);
  refresh();
  const open3 = [{ id: 202 }];
  ok("marker: ไม่มี marker = ผ่านตามปกติ", (await filterWorkflowDriven(env, open3)) === 0 && open3.length === 1);
}

// ═══ 4) dispatch: flag / binding / idempotent / งบรายวัน ═══
{
  const { state } = makeMockDb();
  refresh();
  const d0 = await dispatchAgentTask(env, { taskId: 301, plan: { date: "2027-01-02", slotTime: "03:00" } });
  ok("dispatch: flag off (ค่าเริ่มต้น) = ไปคิวเดิม (rollback ได้)", d0.dispatched === false && d0.reason === "flag-off", JSON.stringify(d0));
  state.cfg[WORKFLOW_MODE_KEY] = "on";
  refresh();
  const d1 = await dispatchAgentTask({ ...env }, { taskId: 301 });
  ok("dispatch: ไม่มี binding AGENT_FLOW = ไปคิวเดิม", d1.dispatched === false && d1.reason === "no-binding", JSON.stringify(d1));
  const created = [];
  const envWithFlow = { ...env, AGENT_FLOW: { create: async (opts) => { created.push(opts); return { id: opts.id }; } } };
  const d2 = await dispatchAgentTask(envWithFlow, { taskId: 301, plan: { date: "2027-01-02", slotTime: "03:00" } });
  const dayKey = `wf_dispatched_${new Date().toISOString().slice(0, 10)}`;
  ok("dispatch: สำเร็จ + id = at-<taskId> (deterministic)", d2.dispatched === true && d2.id === "at-301" && created[0]?.id === "at-301", JSON.stringify(d2));
  ok("dispatch: ส่ง params แบบพร้อมแผน", created[0]?.params?.taskId === 301 && created[0]?.params?.plan?.slotTime === "03:00");
  ok("dispatch: ตั้ง marker + นับงบรายวัน + จด audit", state.cfg[wfMarkerKey(301)]?.iid === "at-301" && Number(state.cfg[dayKey]) === 1 &&
    state.audits.some((a) => a.tool === "v20:wf_dispatched" && a.args?.task_id === 301));
  const envDup = { ...env, AGENT_FLOW: { create: async () => { throw new Error("instance id at-301 already exists"); } } };
  const d3 = await dispatchAgentTask(envDup, { taskId: 301 });
  ok("dispatch: id ซ้ำ = ถือว่าสำเร็จ (idempotent)", d3.dispatched === true && d3.reason === "already-exists", JSON.stringify(d3));
  const envErr = { ...env, AGENT_FLOW: { create: async () => { throw new Error("workflows API not enabled"); } } };
  const d4 = await dispatchAgentTask(envErr, { taskId: 302 });
  ok("dispatch: create พัง = ไปคิวเดิมพร้อมเหตุผล", d4.dispatched === false && /create-failed/.test(d4.reason ?? ""), JSON.stringify(d4));
  state.cfg[dayKey] = WF_DAILY_CAP;
  refresh();
  const d5 = await dispatchAgentTask(envWithFlow, { taskId: 303 });
  ok("dispatch: งบรายวันเต็ม = ไปคิวเดิม (กันเผา steps)", d5.dispatched === false && /daily-cap/.test(d5.reason ?? ""), JSON.stringify(d5));
}

// ═══ 5) AgentTaskFlow: orchestration ที่ทนตายกลางทาง (แทน processTask ด้วยของปลอม) ═══
function makeStepRecorder() {
  const calls = { do: [], sleep: [] };
  const step = {
    do: async (name, fn) => { calls.do.push(name); return await fn(); },
    sleep: async (name, dur) => { calls.sleep.push({ name, dur }); },
  };
  return { step, calls };
}
const PAYLOAD = (taskId, extra = {}) => ({ payload: { taskId, ...extra }, instanceId: `at-${taskId}`, timestamp: new Date() });

{
  // 5a) done ใน slice เดียว → finalize (ปิดแผน + acceptance + ล้าง marker)
  const { state } = makeMockDb();
  state.tasks[401] = { id: 401, status: "done", result: "discord_overview: ตรวจครบ", steps: 2, role: "cto" };
  state.plans["2027-01-02"] = [{ id: 1, plan_date: "2027-01-02", slot_time: "03:00", role: "cto", status: "running", goal: "x", done_condition: "y" }];
  _setProcessTaskForTest(async () => ({ done: true, text: "เสร็จแล้ว" }));
  const { step, calls } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, { taskId: 401, plan: { date: "2027-01-02", slotTime: "03:00" } }, step);
  ok("flow: done → finalize + คืน done:true", r.done === true && calls.do.includes("slice-0") && calls.do.includes("finalize"));
  ok("flow: finalize จด acceptance + ตราผล session แผน",
    state.audits.some((a) => a.tool === "v20:acceptance" && a.args?.task_id === 401 && a.ok === true) &&
    state.planPatches.some((p) => String(p.result ?? "").includes("✅ ผ่านเงื่อนไข")),
    `audits=${state.audits.filter((a) => a.tool === "v20:acceptance").length} patches=${state.planPatches.length}`);
  ok("flow: finalize ล้าง marker คืนงานให้ระบบเดิม", state.deletedKeys.includes(wfMarkerKey(401)));
  _setProcessTaskForTest(null);
}
{
  // 5b) slice แรกหมดงบกลางทาง (undefined) → slice ถัดไปทำต่อจน done (checkpoint ทำให้ทำต่อได้)
  const { state } = makeMockDb();
  state.tasks[402] = { id: 402, status: "open", result: null, steps: 1, role: "cto" };
  let n = 0;
  _setProcessTaskForTest(async () => { n++; return n < 3 ? undefined : { done: true }; });
  const { step, calls } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, PAYLOAD(402).payload, step);
  ok("flow: งบหมดกลางทาง = slice ถัดไปทำต่อ (ไม่เริ่มใหม่)", n === 3 && calls.do.filter((x) => x.startsWith("slice-")).length === 3 && r.done === true,
    `n=${n} slices=${calls.do.filter((x) => x.startsWith("slice-")).length}`);
  _setProcessTaskForTest(null);
}
{
  // 5c) งานถูกจัดการต่อโดยกลไกเดิม (queued_for_reset/deferred/waiting) → give-up ทันที ห้ามไล slice ต่อ
  const { state } = makeMockDb();
  state.tasks[403] = { id: 403, status: "open", result: null, steps: 0, role: "cto" };
  _setProcessTaskForTest(async () => ({ done: false, queued_for_reset: true, retry_in_ms: 36e5 }));
  const { step, calls } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, PAYLOAD(403).payload, step);
  ok("flow: queued_for_reset = ถอนตัว (คิวรอโควตาเป็นเจ้าของต่อ)", r.gave_up === true && calls.do.includes("give-up") && state.audits.some((a) => a.tool === "v20:wf_gave_up"));
  ok("flow: give-up ล้าง marker", state.deletedKeys.includes(wfMarkerKey(403)));

  // deferred (งบงานอัตโนมัติหมด ถูกเลื่อน 2 ชม. แล้ว) = ถอนตัวหลัง slice เดียว
  const rec3b = makeStepRecorder();
  _setProcessTaskForTest(async () => ({ done: false, deferred: true }));
  const r3b = await runAgentTaskFlow(env, PAYLOAD(408).payload, rec3b.step);
  ok("flow: deferred = ถอนตัวทันที (ไม่ไล slice เผา steps)",
    r3b.gave_up === true && rec3b.calls.do.filter((x) => x.startsWith("slice-")).length === 1);

  // waiting (รอเพื่อนร่วมทีม) = ถอนตัวหลัง slice เดียว
  const rec3c = makeStepRecorder();
  _setProcessTaskForTest(async () => ({ done: false, waiting: true }));
  const r3c = await runAgentTaskFlow(env, PAYLOAD(409).payload, rec3c.step);
  ok("flow: waiting = ถอนตัว (ระบบเดิมปลุกต่อ)", r3c.gave_up === true && rec3c.calls.do.filter((x) => x.startsWith("slice-")).length === 1);

  // undefined + not_before ในอนาคต (retry ถูกจัดแล้ว) = ถอนตัว ไม่ไล slice
  const { state: s3d } = makeMockDb();
  s3d.tasks[410] = { id: 410, status: "open", result: null, steps: 0, role: "cto", not_before: new Date(Date.now() + 3600e3).toISOString() };
  const rec3d = makeStepRecorder();
  let n3d = 0;
  _setProcessTaskForTest(async () => { n3d++; return undefined; });
  const r3d = await runAgentTaskFlow(env, PAYLOAD(410).payload, rec3d.step);
  ok("flow: retry ถูกจัดเวลาแล้ว (not_before อนาคต) = ถอนตัว",
    r3d.gave_up === true && n3d === 1 && /not_before/.test(String(r3d.reason)), JSON.stringify(r3d));
  _setProcessTaskForTest(null);
}
{
  // 5d) busy + งานจบไปแล้ว = finalize / busy ติดกัน = give-up หลังงีบ 2 ครั้ง
  const { state } = makeMockDb();
  state.tasks[404] = { id: 404, status: "done", result: "จบโดยคิวแล้ว", steps: 1, role: "cto" };
  _setProcessTaskForTest(async () => ({ done: false, busy: true }));
  const { step, calls } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, PAYLOAD(404).payload, step);
  ok("flow: busy + งานจบไปแล้ว (คิวทำ) = finalize ไม่ทิ้งผล", r.done === true && calls.do.includes("finalize"));
  _setProcessTaskForTest(null);

  const { state: s2 } = makeMockDb();
  s2.tasks[405] = { id: 405, status: "open", result: null, steps: 0, role: "cto" };
  _setProcessTaskForTest(async () => ({ done: false, busy: true }));
  const rec2 = makeStepRecorder();
  const r2 = await runAgentTaskFlow(env, PAYLOAD(405).payload, rec2.step);
  ok("flow: busy ต่อเนื่อง = give-up หลังงีบ 2 ครั้ง (ไม่วนกิน steps ฟรี)",
    r2.gave_up === true && rec2.calls.sleep.filter((s) => s.name.startsWith("busy-")).length === 2,
    `sleeps=${JSON.stringify(rec2.calls.sleep)}`);
  _setProcessTaskForTest(null);
}
{
  // 5e) slice พัง (processTask โยน exception) ติดกัน = give-up ไม่ใช่ instance errored
  const { state } = makeMockDb();
  state.tasks[406] = { id: 406, status: "open", result: null, steps: 0, role: "cto" };
  _setProcessTaskForTest(async () => { throw new Error("supabase 503"); });
  const { step, calls } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, PAYLOAD(406).payload, step);
  ok("flow: slice พังติดกัน 2 ครั้ง = give-up (ห้าม throw ให้ instance ตาย)", r.gave_up === true && calls.sleep.some((s) => s.name.startsWith("recover-")));
  _setProcessTaskForTest(null);
}
{
  // 5f) ครบ maxSlices งานยังไม่จบ = คืนงานให้ระบบเดิม (คิว/DO เก็บต่อจาก checkpoint)
  const { state } = makeMockDb();
  state.tasks[407] = { id: 407, status: "open", result: null, steps: 0, role: "cto" };
  let n407 = 0;
  _setProcessTaskForTest(async () => { n407++; return undefined; });
  const { step, calls } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, PAYLOAD(407, { maxSlices: 3 }).payload, step);
  ok("flow: ครบ maxSlices = give-up คืนระบบเดิม (งานไม่หาย — history เช็คพอยต์แล้ว)",
    r.gave_up === true && n407 === 3 && calls.do.filter((x) => x.startsWith("slice-")).length === 3 && calls.do.includes("give-up"));
  _setProcessTaskForTest(null);
}
{
  // 5g) payload เสีย = ไม่พัง
  const { step } = makeStepRecorder();
  const r = await runAgentTaskFlow(env, {}, step);
  ok("flow: payload ไม่มี taskId = ตอบ error เฉย ๆ (ไม่ throw)", r && r.error === "bad-payload");
}

// ═══ 6) sweep: คำตอบที่ถูก claim แล้วคนส่งตาย → เก็บกวาดส่งใหม่ ═══
{
  const { state } = makeMockDb();
  state.cfg[replyKey(501)] = { st: "claimed", at: new Date(Date.now() - 10 * 60e3).toISOString(), channel_id: "ch-501", text: "คำตอบที่หายไป" };
  state.cfg[replyKey(502)] = { st: "sent", at: new Date().toISOString(), ids: ["m"] };
  state.cfg[replyKey(503)] = { st: "claimed", at: new Date().toISOString(), channel_id: "ch", text: "ยังส่งอยู่ (ไม่แตะ)" };
  const sent = [];
  const dbFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("discord.com") && u.includes("/channels/") && u.includes("/messages")) {
      sent.push(String(JSON.parse(init.body ?? "{}").content ?? ""));
      return new Response(JSON.stringify({ id: `fake-${sent.length}` }), { status: 200 });
    }
    return dbFetch(url, init);
  };
  const n = await sweepReplyOutbox(env, { limit: 2 });
  globalThis.fetch = dbFetch;
  ok("sweep: หยิบเฉพาะ claimed ค้าง > 3 นาที มาส่งใหม่", n === 1 && sent.length === 1 && sent[0].includes("คำตอบที่หายไป"),
    `n=${n} sent=${JSON.stringify(sent)}`);
  ok("sweep: ส่งแล้ว mark เป็น sent (ไม่ส่งซ้ำรอบถัดไป)", state.cfg[replyKey(501)]?.st === "sent");
  ok("sweep: sent แล้ว/กำลังส่งอยู่ ไม่ถูกแตะ", state.cfg[replyKey(502)]?.st === "sent" && state.cfg[replyKey(503)]?.st === "claimed");
}

// ═══ 7) แผนใน config (bug จริง 2 ม.ค.): อัปเดตสถานะต้องลง config ไม่ใช่ตาราง ═══
{
  const { state } = makeMockDb();
  const { setPlanStatusBySlot } = await import("../src/org/planner.js");
  // แผนเก็บใน config (id แบบ string) — เหมือนเคสจริงวันที่ INSERT ตารางพังก่อน migration 0012
  const date = "2027-01-02";
  const sessions = [
    { id: `${date}-03:00`, slot_time: "03:00", role: "cto", goal: "ตรวจระบบ", done_condition: "มีรายงาน", status: "planned" },
    { id: `${date}-09:00`, slot_time: "09:00", role: "coo", goal: "ดูแลระบบ", done_condition: "มีรายงาน", status: "running" },
  ];
  state.cfg[`plan_${date}`] = JSON.stringify(sessions);
  refresh();
  // ปิด session 09:00 ที่ค้าง running (เคสเดียวกับ plan_stale_closed ที่เคยยิงซ้ำ 3 ครั้ง)
  await setPlanStatusBySlot(env, date, "09:00", "failed", "ปิดเพราะค้าง running");
  const updated = JSON.parse(state.cfg[`plan_${date}`]);
  ok("planner-fix: แผนใน config ถูกอัปเดตสถานะจริง (เดิม PATCH ตาราง id-string พังเงียบ)",
    updated.find((s) => s.slot_time === "09:00")?.status === "failed" &&
    String(updated.find((s) => s.slot_time === "09:00")?.result ?? "").includes("ปิดเพราะค้าง"),
    JSON.stringify(updated.map((s) => [s.slot_time, s.status])));
  ok("planner-fix: session อื่นใน config ไม่ถูกแตะ", updated.find((s) => s.slot_time === "03:00")?.status === "planned");
  // static check: เส้นทาง claim แยกตามชนิด id แล้ว
  const plannerSrc = readFileSync(new URL("../src/org/planner.js", import.meta.url), "utf8");
  ok("planner-fix: claim แยกตามชนิด id (ตาราง=ตัวเลข, config=string)",
    plannerSrc.includes("plansTable(env) && Number.isFinite(Number(due.id))"));
}

// ═══ สรุป ═══
console.log(`\n══ v20-phase2: ผ่าน ${PASS.length} · พัง ${FAIL.length} ══`);
if (FAIL.length) { for (const f of FAIL) console.log("✗ " + f); process.exit(1); }
console.log("✓ พร้อม deploy (เกณฑ์เฟส 2: ตรวจ acceptance ได้ + rollback ด้วย flag + outbox กันหาย/ซ้ำ)");
