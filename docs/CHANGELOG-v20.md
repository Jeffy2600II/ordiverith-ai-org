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
