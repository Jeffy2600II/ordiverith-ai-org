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
