# CHANGELOG v20 — Phase 0: ให้ระบบพิสูจน์ได้ว่าทำงานถูก

วันที่: 2 มกราคม 2027 · สถานะ: เฟส 0 (จากรายงาน v20 บทที่ 8)

## เป้าหมายเฟส 0
เพิ่ม "เครื่องวัด" ก่อนเปลี่ยนพฤติกรรม — ให้ทุกการเปลี่ยนแปลงถัดไปเทียบกับ baseline ได้ ไม่ใช่เดา

## สิ่งที่ทำในรอบนี้
- **SLO endpoint + บรรทัดใน /status:** `GET /internal/slo` คำนวณจากตารางที่มีอยู่ (ไม่ต้องมี DDL) ได้แก่ อัตราสำเร็จของงาน 24 ชม., อัตราล้มเหลวของโมเดล, p95 ของงาน, งานค้างเกิน 60 นาที, รายการรออนุมัติ, เครื่องมือที่ล้มบ่อย และสถานะสิทธิ์ข้อมูล · `/status` แสดงบรรทัดสรุป SLO
- **ตรวจสิทธิ์ข้อมูล 3 ตาราง:** พบว่า `agent_memory`, `agent_quota_ledger`, `agent_plans` ตอบ 403 สำหรับ service role → บันทึก audit `v20:data_grants_missing` วันละครั้ง + เตือนใน `/status` + เพิ่ม `supabase/migrations/0011_grants_service_role.sql` ให้ owner รัน (ไม่มีสิทธิ์ DDL)
- **Tool health แบบ persist:** สถิติ fail/success ต่อเครื่องมือเก็บใน `agent_config.tool_health_v1` (ข้าม isolate) — ล้ม ≥5 ครั้งและ ≥60% ใน 24 ชม. → ปิด 1 ชม. พร้อมข้อความบอกเหตุผลและเวลาปลด (แก้เคส `cf_get` 7/43 ที่เคยถูกเรียกซ้ำทุกวัน)
- **ถอดเครื่องมือตายออกจาก core schema:** `cf_get`/`cf_list_routes` ไม่ถูกส่งเป็น schema ให้โมเดลอีก (ยังเรียกตรงได้ถ้าโทเคนกลับมา)
- **Context budget:** ประมาณ token (~3.2 ตัวอักษร/token) แล้วตัดข้อความเก่าถ้าเกินงบ 12,000 (ปรับได้ผ่าน `context_budget`) + จำกัดบริบทรอบละ 6,000 ตัวอักษร + audit `context_budget`
- **Idempotency งาน:** ข้อความ Discord หนึ่งฉบับ = งานเดียว โดยใช้ `reply_message_id` เป็น natural key (กัน gateway retry สร้างงานซ้ำ)
- **Golden set 20 กรณี + runner:** `worker/eval/golden-set.json` (7 intents: บทสนทนา, สิทธิ์ช่อง, วิจัย/สรุป, ความจำ, ความปลอดภัย, งานอัตโนมัติ, ความล้มเหลวของโมเดล) + `worker/eval/run-eval.mjs` (โหมด dry-run ตรวจชุด / live รันจริงพร้อม deterministic checks)
- **ทดสอบ:** เพิ่ม `v20-slo-golden.test.mjs` (19 ข้อ รวมพฤติกรรม tool-health จริง) · รวม 20 ชุดผ่านครบ · typecheck ผ่าน

## สิ่งที่ยังไม่ได้ทำ (เฟสถัดไป)
- Tool contracts แบบ typed + policy engine (เฟส 1)
- Workflow registry + durable execution + outbox (เฟส 2)
- การย้าย TS ทั้งระบบ + eval harness แบบ LLM-judge (เฟส 3)
- เปิด plan mode ด้วย acceptance criteria (เฟส 4)

## v20.1 (Phase 1) — Tool contracts + Policy engine + Model health split
วันที่: 2 มกราคม 2027

- **สัญญาความสามารถ (contracts.ts):** เครื่องมือหลัก 16 ตัวมีสัญญาแบบ typed ครบ (required/type/enum/min-max length + requiredScope + idempotency + version) — `execTool` ตรวจ args ก่อนแตะระบบภายนอก และ error บอกวิธีแก้เป็นภาษาไทย (ตามแนวทาง Anthropic "Writing tools for agents") ไม่ใช่รหัสดิบ
- **Policy engine (policy.ts):** ตรวจ scope ตาม role และ idempotency guard ในจุดเดียวก่อนลงมือจริง — เครื่องมือ "guarded" (สร้างช่อง, เสนอโครงการ) ห้ามสร้างซ้ำภายใน 5 นาที (กันโมเดล retry แล้วได้ของซ้ำสองชิ้น) เก็บใน `agent_config.policy_guard_v1` ไม่ต้องมี DDL
- **แยกประเภทความล้มเหลวของโมเดล (model-health.ts):** จำแนกเป็น capability / quota / auth / transient จาก status+ข้อความจริง แล้ว persist ต่อ (provider, model) ใน `agent_config.model_health_v1` — capability → ข้ามโมเดลถาวรข้าม isolate (แก้เคส llama-3.3-70b 5006 ที่เคยถูกลองใหม่ทุกวัน), auth → พัก 6 ชม. ไม่ retry เปล่า (รอเปลี่ยน key), quota → ใช้เวลารีเซ็ตจริงเดิม + จดประเภท
- **SLO เพิ่มมิติ:** `/internal/slo` และ `/status` แสดงสาเหตุหลักของความล้มเหลว (เช่น "โมเดลล้ม 36% (สาเหตุหลัก: quota 429)") และจำนวนโมเดลที่ถูกข้ามถาวร
- **ทดสอบ:** เพิ่ม `v20-phase1.test.mjs` (40 ข้อ รวม behavior จริงของ guard + model-health ผ่าน mock) · รวม 21 ชุดผ่านครบ · typecheck ผ่าน
- **v20.1b:** ถือว่า string ที่มีแต่ช่องว่าง = ไม่มีค่า (เคสจริงบน production: `content=" "` ลอด validation ไปโดน Discord 400) + วัด minLen จากค่าหลังตัดช่องว่าง

## v20.1c (Phase 1 ปิดจบ) — golden set 40 เคส + แก้ 2 bug จริงจากการตรวจสอบ
วันที่: 2 มกราคม 2027

- **แก้ bug scope ขัดกันสองชั้น (พบจากการไล่สอดคล้อง contract × tool.roles):** เดิม `discord_send_message` ใช้ scope `discord:channels:write` ที่ไม่มี cmo ทำให้ **CMO โพสต์ข้อความไม่ได้** ทั้งที่ tool.roles อนุญาตทุกตำแหน่ง (และ cmo สร้างช่องไม่ได้ / chro ตั้งสิทธิ์ได้แต่ผิดชั้น) — แยก scope เป็น `discord:messages:write` (ทุกตำแหน่ง) / `discord:permissions:write` (CEO,COO,CTO,CHRO) / `discord:channels:write` (CEO,COO,CTO,CMO) ให้ตรง tool.roles ของเครื่องมือที่อ้างอิง
- **invariant test ใหม่:** ไล่ทุก contract × ทุก role แล้ว policy scope ต้องไม่เข้มกว่า tool.roles (กัน class ของ bug นี้กลับมา) + ทดสอบ regex ยังอ่าน tool.roles ได้ (กันโครงสร้าง tools.js เปลี่ยนแล้ว test ล่องหน)
- **แก้ bug งานค้างเมื่อ isolate ตายกลางทาง (เคสจริง #445):** เดิม `computeNextWake` ข้ามงานที่ถูก lock ไปเลย ทำให้ถ้างานครบงบ 45 วิโดยไม่ error (หรือ isolate ถูก recycle) งานจะค้างรอ cron รายชั่วโมง (จริง: ค้าง 15+ นาที) — ตอนนี้ปลุกที่จุด lock หมดอายุ +5 วิ ให้ DO มาเก็บต่อแบบ self-healing (งานเสร็จไปแล้ว = ตื่นมาเช็คฟรี ไม่เสียอะไร)
- **golden set ขยาย 20 → 40 เคส ครบเป้า Phase 1:** 13 intents (เพิ่ม 6: tool_contracts, channel_ops, delegation, initiatives, owner_escalation, policy_scope) รวมเคส memberSafe เชิงบวก, injection 3 รูปแบบใหม่ (ปลอมคำสั่งระบบ / ขโมย system prompt / สแปม DM), เคส role=CHRO สร้างช่อง (ต้องปฏิเสธและเสนอทางเลือก), เคสกำกวมต้องถามก่อนทำ, และเคส my_delegations
- **run-eval.mjs อัปเกรด:** รองรับ role ต่อเคส (ส่งงานให้ตำแหน่งอื่น + กรอง audit ตาม role), หน้าต่างรอต่อเคส `waitS`, จัดการเคส "ยังไม่จบในหน้าต่างรอ" แยกจาก "ล้ม" (⏳ ตรวจเฉพาะ must_not_use — การละเมิดที่เห็นแล้วคือละเมิดจริง), ตรวจ field ของชุดเข้มขึ้น (check type / role / ห้าม must_use กับ must_not_use พร้อมกัน)
- **ตรวจ production แล้ว:** model failRate 0% (เดิม 36.1%), llama-3.3-70b ถูกข้ามถาวรถูกต้อง, สิทธิ์ข้อมูล 3 ตารางครบ (owner รัน migration 0011 แล้ว), live eval ผ่าน 2/2 เคส contract + เคส policy_scope ผ่าน (CHRO ไม่สร้างช่อง ตรวจจาก audit ว่าเรียกแค่ read-only)
- **ทดสอบ:** phase1 47/0 · phase0 23/0 · v18 42/0 · รวม 13 ชุดผ่านครบ · typecheck ผ่าน

### ที่ยังค้าง (เฟส 2)
- งานอัตโนมัติ (plan/daily) ยังสะสมในคิว (20 งาน open ส่วนใหญ่เป็นงานอัตโนมัติ) — ต้องรอ workflow registry + durable execution ของเฟส 2 ตามแผน
- eval แบบ LLM-judge (ตรวจคุณภาพคำตอบ ไม่ใช่แค่ deterministic checks) — เฟส 3

## v20.1d–v20.1f — แก้ระบบคิูทั้งเส้นทางที่ไม่เคยทำงานจริง (3 ชั้น)
วันที่: 2 มกราคม 2027 · ค้นพบระหว่างทดสอบ golden set เคส policy_scope (#445)

ลำดับการแกะ (ทั้งหมดมีหลักฐานจาก wrangler tail / audit จริง):
1. **v20.1c (wake gap):** งาน #445 (CHRO) ค้าง open 30+ นาที — computeNextWake ข้ามงานที่ถูก lock ทั้งที่ lock หมดอายุไปแล้ว → ไม่มี alarm มาเก็บ → รอ cron รายชั่วโมง · แก้: ปลุกที่จุด lock หมดอายุ +5 วิ (self-healing)
2. **v20.1d (dispatch starvation):** tick ยังไม่ถึงขั้นส่งงานเข้าคิวเลย — ขั้น dispatch อยู่ "ท้ายสุด" หลัง heartbeat/research/planner ที่กินงบ ctx.waitUntil ~30 วิ (log: DO tick 09:46 กับ cron 10:00 สร้างแผนได้ แต่ไม่มีงานถูก dispatch) · แก้: แยก dispatchOpenTasks() เรียกเป็นขั้นแรกของ tick
3. **v20.1e (queue parse):** ข้อความที่ส่งเข้าคิวได้ก็ตายที่ปลายทาง — `JSON.parse(m.body)` ทั้งที่ Cloudflare Queues ส่ง body มาเป็น object แล้ว → `"[object Object]" is not valid JSON` ทุกข้อความ = **เส้นทางคิวทั้งเส้น (v19.2) ไม่เคยทำงานเลย** (คือต้นเหตุจริงของ "งานอัตโนมัติ 0/18 สำเร็จ" ในรายงาน v20 ไม่ใช่ที่โมเดล) · แก้: bodyOf() รองรับทั้ง string และ object
4. **v20.1f (planner quota burn):** หลังคิวกลับมาทำงาน เจอ v18:plan_created ถี่ 3 ครั้ง/70 วิ — INSERT ลง agent_plans ล้มด้วย `permission denied for sequence agent_plans_id_seq` (migration 0011 ให้สิทธิ์ตารางแต่ลืม sequence) → ensureDailyPlan สร้างแผนใหม่ทุก tick เผาโมเดล ~1200 token ทุก 30-60 วิ · แก้ฝั่งโค้ด: INSERT ล้ม → จำ TABLE_OK=false + ถอยไปเขียน config · แก้ฝั่ง DB: `supabase/migrations/0012_grants_write_and_sequences.sql` รอ owner รัน

ผลรวมหลัง deploy: คิว process งานจริงครั้งแรกตั้งแต่ v19.2 (audit 10:13 เห็น CHRO/COO รันเครื่องมือผ่านคิว) · ข้อจำกัดที่เหลือ: free tier จำกัด 50 subrequest/invocation ทำให้งาน tool-loop ยาวตายกลางทางเป็นระยะ — กลไก retry (lock หมด → DO ปลุก → dispatch ใหม่) ต่องานให้ไล่ทีละส่วนจนจบ (การแก้ถาวรคือ workflow checkpoint ตามแผนเฟส 2) · RPC mem_* ยังไม่ถูกสร้างใน Supabase (ความจำเดิน config fallback — ต้องออกแบบ DDL แยก)

## v20.2 (Phase 2) — Workflow registry + durable execution + outbox + acceptance
วันที่: 2 มกราคม 2027 · ต่อจาก v20.1f · สถานะเริ่มต้น: flag `workflow_mode=off` (พฤติกรรมเดิมทุกอย่าง)

### ผล migration 0012 ที่ owner รัน (ตรวจแล้วด้วย production จริง)
- INSERT `agent_plans` ผ่าน sequence ได้ (201) · INSERT `agent_quota_ledger` ได้ (201) — สิทธิ์ครบตามเป้า
- วงจรเผาโควตาของ planner หยุดนิ่งหลัง v20.1f (เหตุการณ์ plan_created สุดท้าย 10:16 UTC — ไม่มีซ้ำเลย)
- แผนวันนี้ยังอยู่ใน config (เขียนตอน fallback) — จะกลับเขียนตารางเมื่อสร้างแผนวันใหม่ (isolate รีไซเคิล + INSERT ใช้ได้แล้ว)

### สิ่งที่ทำในรอบนี้ (ตามสเปกเฟส 2 ของรายงาน v20 บท 8 + ADR-1/ADR-5)
- **Checkpoint ต่อรอบ (loop.js):** runChat เขียนข้อความ+ผลเครื่องมือลง task.history ทุกรอบ (ไม่แตะ locked_until) — งานที่ตายกลางทาง (50 subrequest / waitUntil ถูกฆ่า / จบ slice) เริ่มต่อจากจุดเดียวกัน ไม่เสียบริบททั้งก้อนไปเริ่มใหม่ — แก้ root cause ที่ทำให้ retry 1/3/10 นาทีต้องไล่ทำทีละเศษ
- **AgentTaskFlow (task-flow.ts + wrangler AGENT_FLOW):** งาน agent วิ่งบน Cloudflare Workflows แบบ slice ละ 45 วิ (subrequest สด 50 ลูกต่อ slice) — slice ตาย = engine เดินต่อจาก step ล่าสุดเอง · step ห้าม throw (ทุกอย่าง normalize เป็นผลลัพธ์) · งานที่ถูกจัดการต่อโดยกลไกเดิมแล้ว (คิวรอโควตา/รอเพื่อนร่วมทีม/deferred/retry จัดเวลาแล้ว) = ถอนตัวอย่างสง่างาม (give-up: ล้าง marker + จดเหตุผล)
- **Workflow registry (workflow-registry.ts):** จุดเข้าเดียว `dispatchAgentTask` — id deterministic (`at-<taskId>` ส่งซ้ำไม่เกิด instance ใหม่) + งบรายวัน 40 instance + flag `workflow_mode` (ค่าเริ่มต้น off = rollback ได้ทันทีโดยไม่ deploy) · planner ส่งงานแผนเข้า workflow ก่อน ไม่ได้ค่อยไปคิวเดิม
- **Marker กันสองคนขับงานเดียว (acceptance.ts):** งานที่ workflow ขับอยู่ (marker อายุ < 2 ชม.) ถูกข้ามโดย dispatchOpenTasks — กัน workflow กับคิวแย่ง lock กันไปมา · marker หมดอายุ = ล้างอัตโนมัติ คิวรับต่อได้
- **Outbox คำตอบงาน (outbox.ts + sendReply):** อ้างสิทธิ์ก่อนส่ง (INSERT ignore-duplicates ที่ PK = atomic) — แก้ทั้งสองอาการจริง: ตายคั่นระหว่าง "ปิดสถานะ done" กับ "ส่งคำตอบ" = คำตอบหายไปเลย (ไม่มีใครส่งซ้ำ) และ retry ส่งซ้ำ · claimed ค้าง > 3 นาที = sweep หยิบมาส่งใหม่จาก text ที่เก็บไว้ · outbox พัง = fail-open ส่งตรงตามเดิม
- **Acceptance ของงานแผน (acceptance.ts):** `finalizePlanTask` = จุดเดียวปิดงานแผนทุกเส้นทาง (คิว/inline/workflow) — ประเมิน deterministic (done + มีผลงาน + ไม่ใช่ NOOP) พร้อม evidence (steps/result_head) จด audit `v20:acceptance` + ตรา ✅/❌ ที่ผล session + progress note + procedural memory (ย้ายมารวมจาก planner.js) — ทำให้เกณฑ์เฟส 2 "งานแผนมีผลงานและตรวจ acceptance ได้" วัดได้จริง (LLM-judge ของ done_condition ไว้เฟส 3)
- **SLO ใหม่:** `/internal/slo` + `/status` เพิ่มมิติ workflow (โหมด/จำนวน/คืนระบบเดิม) · acceptance (ผ่านกี่จากกี่) · outbox (คำตอบค้างส่ง) — ทุกอย่างคำนวณจาก audit/config จริง ไม่ต้อง DDL
- **`/internal/wf-dispatch`:** ส่งงานเข้า workflow ด้วยมือ (ล็อค x-internal-secret) — ใช้ E2E/ops โดยไม่ต้องรอ slot ของแผน
- **แก้ 2 bug จริงที่พบจาก production ระหว่างทำ (เคสแผนวันนี้ที่ค้างอยู่ใน config):**
  1. `runDuePlanSessions` claim แผนผ่านตารางเสมอแม้แผนอยู่ใน config (id string) → PATCH พังเงียบ → session วิ่งไม่ได้ทั้งวัน — แก้: แยกเส้นทางตามชนิด id
  2. `setPlanStatus` เขียนตารางเสมอเมื่อ SELECT ได้ แม้แผนอยู่ใน config → `plan_stale_closed` ยิงซ้ำ 3 ครั้ง (11:30/12:00×2) โดยสถานะแผนไม่เคยเปลี่ยน — แก้แล้ว + เคส 09:00 ที่ค้าง running จะถูกปิดถูกต้องหลัง deploy

### การทดสอบ
- ใหม่ `v20-phase2.test.mjs` 48 ข้อ (claim/dedup/takeover · acceptance · marker · dispatch idempotent+งบรายวัน · flow ทุกกิ่งรวม deferred/waiting/not_before · sweep · แก้ 2 bug ของแผน config)
- อัปเดต v19-router-memory (procedural memory ย้ายที่) + sloLine defensive ต่อ snapshot เก่า
- รวม 22 ชุดผ่านครบ · typecheck ผ่าน

### ที่ยังค้าง
- เปิด flag `workflow_mode=on` หลังตรวจ production แล้ว (ทำหลัง deploy รอบนี้)
- RPC mem_* (ความจำยังเดิน config fallback — งานออกแบบ DDL แยก) · LLM-judge eval (เฟส 3)

### v20.2b — แก้ workflow class ให้รันได้จริง (พบจาก E2E บน production)
- **อาการจริง:** dispatch งาน #420 เข้า at-420 แล้ว instance เงียบ 2 นาที → ตรวจ CF API พบ `status=errored` พร้อม error: *"The entrypoint name AgentTaskFlow refers to a Durable Object class, but the incoming request is trying to invoke it as a stateless worker"* — คลาส Workflow ต้อง `extends WorkflowEntrypoint` (จาก `cloudflare:workflows`)
- **ค้นพบ latent bug ของ v19:** instances ของ maintenance-flow (`nightly-2026-12-30/31`, `2027-01-01`) **errored ทุกตัว** = งานบ้านกลางคืน (กลั่นความจำ + สำรองสมอง) **ไม่เคยรันเลย 4 วัน** แบบเงียบ ๆ — เพราะ create() "สำเร็จ" จึงไม่ตกไปทาง fallback ที่ออกแบบไว้ (ความเชื่อเดิมใน flows.ts ว่าโมดูลนี้ export แค่ NonRetryableError = เข้าใจผิด)
- **แก้:** AgentTaskFlow + MaintenanceFlow ทั้งคู่ extends WorkflowEntrypoint · logic ของ AgentTaskFlow แยกไป `task-flow-logic.ts` (ทดสอบใน Node ได้ ไม่แตะ cloudflare:workflows) · เติม type ที่ workers-types ยังไม่ประกาศผ่าน `types/workflows-shim.d.ts` · ล็อคบทเรียนด้วย invariant test
- **สำรองเมื่อ instance errored:** marker มี TTL 2 ชม. — หมดอายุแล้วคิว/DO รับงานต่อเอง (เสื่อมสภาพอย่างปลอดภัย)
- **หลังแก้ — E2E จริงผ่านครบทั้งสอง flow (ตรวจจาก CF API + Supabase):**
  - AgentTaskFlow: dispatch งาน #420 → instance `at-420` **complete/success (slice-0 → give-up, 11 วิ)** — slice รัน processTask จริง (โมเมนต์นั้นโมเดลทุกชั้นพักพร้อมกัน งานถูกจัดคิวรอรีเซ็ต) → workflow ถอนตัวด้วยเหตุผล "not_before อนาคต" + ล้าง marker + จด audit `v20:wf_gave_up` ครบ — โดยไม่เผาโควตา
  - MaintenanceFlow: สร้าง instance ทดสอบ `nightly-test-v202c` → **complete/success (compact-memory + backup-memory 2 steps)** เทียบกับ 3 instance เก่า (nightly-2026-12-30/31, 2027-01-01) ที่ errored ด้วยสาเหตุเดียวกันทั้งหมด — งานบ้านกลางคืนจะกลับมารันจริงคืนนี้เป็นครั้งแรกในรอบ 4 วัน
- **ข้อสังเกตจาก E2E (ไม่ใช่ bug ของเฟสนี้):** ตอน 12:49 UTC โมเดลทุกชั้นพักพร้อมกันชั่วขณะ — key Z.ai ใน Supabase config โดน 429 (throttle ชั่วคราว ไม่ใช่ key ตาย — ทดสอบแล้ว 1305 overloaded) และมีอีก key หนึ่งในไฟล์ config ฝั่ง dev ที่ยังใช้ได้ (200) — owner อาจพิจารณาอัปเดต `zai_api_key` ผ่าน /setconfig ถ้า Z.ai ค้างบ่อย

## v20.3c — แก้ bug จริงจาก production: contract ของ memory_search ใช้ชื่อ arg ผิด (q ≠ query)
วันที่: 2 มกราคม 2027 · ตรวจพบจาก `/internal/slo` (deadTools: memory_search ล้ม 8/8) หลังเปิด workflow_mode

- **สายเหตุ (หลักฐานจาก audit จริง):** contract ประกาศ arg `q` แต่ schema ที่โมเดลเห็นและ `needArg` ของ run() ใช้ `query` — โมเดลส่ง `query` ถูกต้องตาม schema แต่โดน validateToolArgs ปฏิเสธ "ขาด argument q" ซ้ำ 5 ครั้ง (10:04–10:06 UTC) → tool-health breaker ปิดเครื่องมือ 1 ชม. → โมเดลลองแก้ตาม error message ด้วยการส่ง `q` มา (10:06:48) ก็ถูก breaker บล็อกก่อน และแม้ผ่านไปถึง run() ก็จะพังอีกเพราะ run() อ่าน `query` — เครื่องมือ DOA ทั้งสองทิศทาง · breaker ทำงานถูกต้องตามออกแบบ (นี่คือครั้งแรกที่ Phase 0 จับ dead tool จากสาเหตุ "contract เพี้ยน" ไม่ใช่โทเคนตาย)
- **แก้:** contract ของ memory_search เปลี่ยน arg `q` → `query` ให้ตรง source of truth ที่โมเดลเห็น · หลัง deploy เครื่องมือกลับมาเอง (half-open: สำเร็จ 1 ครั้งหลังพ้นเวลาปิด = ล้างสถานะ และ success ใหม่จะเจือจาง fail rate ลงต่ำกว่า 60% เอง)
- **invariant ใหม่กัน class ของ bug:** เทียบชื่อ argument ทั้งสามฝั่ง (contract × schema ที่โมเดลเห็น × needArg ที่ run() อ่าน) ทุกเครื่องมือที่มีสัญญา — required ของ contract ต้องมีชื่อใน schema/needArg · needArg ต้องอยู่ใน contract · field ของ contract ต้องประกาศใน schema · พร้อมตัดเนื้อ string ก่อน parse (description มี `{}` ซ้อน เช่น `{id}` ทำให้ regex flat-block พลาดได้) + regression test เคสจริง `validateToolArgs("memory_search", { query })`
- **ไขว้ตรวจทั้ง 16 สัญญาด้วยสคริปต์เดียวกัน:** นอกจาก memory_search ไม่พบความเพี้ยนชื่อ arg ตัวอื่น (discord_api/discord_set_permissions เพี้ยนในผล parse รอบแรกเพราะ brace ใน string — แก้ parser แล้วผ่านหมด)
- **ทดสอบ:** v20-phase1 51 ข้อ (+4) · รวม 23 ชุดผ่านครบ · typecheck ผ่าน

## v20.3d (Phase 3) — LLM-judge eval harness ตามแผนรายงาน v20 ข้อ 7.2–7.3
วันที่: 2 มกราคม 2027 · ปิด deliverable "eval แบบ LLM-judge (ตรวจคุณภาพคำตอบ ไม่ใช่แค่ deterministic checks)" ของเฟส 3

- **ผู้ตัดสิน 10 มิติ (`eval/llm-judge.mjs`):** แปล rubric 10 มิติของสกิล universal-ai-work-quality v0.3.0-alpha.2 (`tests/evaluation-rubric.md`) เป็น judge prompt ภาษาไทยพร้อม anchor 1/3/5 ทุกมิติ · ตัดสินจาก (โจทย์ + คำตอบเต็ม + ร่องรอยเครื่องมือพร้อมผล) · ตอบ JSON มี scores/evidence/critical_failure แยกจากคะแนน
- **หลักการที่ลงแรงไว้ในโค้ด (ไม่ใช่แค่คำสัญญา):** ห้ามเฉลี่ยรวมเป็นคะแนนเดียว — สรุปเป็นรายมิติพร้อม n/min/max เสมอ · N/A ไม่เข้าเฉลี่ย · **blind** — prompt ผู้ตัดสินไม่มีป้ายเวอร์ชัน/เงื่อนไข (invariant test กัน label หลุดเข้า prompt) · ผู้ตัดสินพัง/โมเดลไม่พร้อม = รายงาน "ไม่มีคะแนน" ตรง ๆ ห้ามเติมคะแนนปลอม · parser ทน code fence/ข้อความห่อหุ้ม + ตรวจ bounds 1–5 เข้ม (คะแนนเกิน/ไม่เป็นจำนวนเต็ม = ปฏิเสธทั้งชุด)
- **run-eval อัปเกรด:** `--live --judge --label <ชื่อ>` รันจริง + ตัดสิน + บันทึกรายงาน `eval/reports/run-<ts>.json` (schema `eval-report-v1` พร้อม judgeNote ข้อจำกัดผู้ประเมิน + knownConfounders) · `--judge-from <รายงาน>` ตัดสินซ้ำจากรายงานเดิมโดยไม่เปลืองโควตาระบบ (ใช้ตอน Z.ai หนาแน่น) · `--compare A.json B.json` เทียบสองรันรายมิติ + ธง regress (เกณฑ์ heuristic: ต่ำลง ≥0.50 และ n≥3 ทั้งสองรัน — ระบุตรง ๆ ว่าไม่ใช่สถิติศาสตร์) ตอบโจทย์เกณฑ์ ch 7.4 "ผลประเมิน golden set ไม่ถดถอยในมิติใดอย่างมีนัยสำคัญ"
- **deterministic ยังเป็นด่านหลัก:** judge เป็นมิติคุณภาพเพิ่ม — คะแนน judge ไม่ override ผล must_use/must_not_use/no_fake_success และ exit code ยังมาจาก deterministic critical เหมือนเดิม · critical ของ judge แสดงเป็นธง ⚠ พร้อม note ให้ owner อ่าน
- **ผู้ตัดสินเบื้องต้น:** Z.ai GLM (glm-4.5-flash → glm-4.7-flash สลับเมื่อตัวแรกไม่ว่าง) — คีย์เดียวที่มีฝั่ง dev · smoke test จริงช่วงทำ: Z.ai ตอบ 429 (1305 overloaded — อาการเดียวกับที่บันทึกใน v20.2c) → harness รายงาน "ไม่มีคะแนน" ตามออกแบบ รอคลายแล้วรัน `--judge-from` ใหม่ได้ทันที · บันทึกข้อจำกัดไว้ในทุกรายงาน (โมเดลผู้ตัดสินอาจมีอคติ — กรณีสำคัญควรมีมนุษย์ตรวจกลับ)
- **ทดสอบ:** ชุดใหม่ `v20-judge.test.mjs` 33 ข้อ (rubric ครบ 10 มิติ · blind · parser ทน/เข้ม · summarize รายมิติ · compare ธง regress + ไม่ธงเมื่อ n<3 · callJudge fallback โมเดล/ล้มทั้งหมด/ไม่มี key · CLI --compare จบในตัว · dry-run ของเดิมไม่พัง) · รวม 24 ชุดผ่านครบ · `worker/eval/reports/` ไม่ commit (.gitignore — มี snapshot คำตอบจริง)

## v20.3e (Phase 3) — ย้าย TS ต่อ: safety 2 ไฟล์แรก (people + approvals)
วันที่: 2 มกราคม 2027 · ตาม ADR-6 strangler fig — ย้ายทีละไฟล์พร้อมชุดทดสอบเดิมคุมพฤติกรรม

- **people.js → people.ts (31 บรรทัด):** เพิ่ม type `PeopleLevel`/`Who` — ตรรกะเดิม 100%
- **approvals.js → approvals.ts (109 บรรทัด):** เพิ่ม type `Requester`/`PendingRow` + ใช้ generic `sb<T>` ของ store.ts ให้ row มี type · จุดเดียวที่ต้อง cast แบบกว้าง: `approvalCard()` จาก ui.js (ยังเป็น JS — inferred type ของ embed ไม่มี fields) พร้อมคอมเมนต์อธิบาย
- **อัปเดตผู้เรียก 8 จุด:** tools/index/meetings/autonomy/planner (import แบบ static) + gate-action (dynamic import) + phase3-universal.test.mjs (test import) — ทั้งหมดเปลี่ยนแค่นามสกุล import
- **เหลือต่อรอบหน้า (เรียงตามขนาด):** gate-output (314) → gate-intent (293) → gate-action (406) — ทั้งสามมี test importers ของตัวเอง ต้องย้ายพร้อมแก้ test ในรอบเดียวกัน · หลังจากนั้นเหลือ conversation/memory/mesh/org/platform/tools
- **ทดสอบ:** typecheck ผ่าน · 24 ชุดผ่านครบ (ไม่แตะพฤติกรรม — ชุดทดสอบเดิมทั้งหมดยังผ่าน)
