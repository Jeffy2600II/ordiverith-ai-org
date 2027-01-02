-- 0011_grants_service_role.sql — v20 Phase 0
-- ปัญหาที่พบจากการตรวจจริง (รายงาน v20 ข้อ 5.5):
--   service_role อ่านตาราง agent_memory / agent_quota_ledger / agent_plans ไม่ได้ (403)
--   ทำให้ระบบเดินด้วย fallback ใน agent_config แบบเงียบ (ledger/แผนไม่ตรงความจริง)
-- วิธีใช้: owner รันใน Supabase SQL Editor (ทีมพัฒนาไม่มีสิทธิ์ DDL)
-- หมายเหตุ: ตรวจชื่อ role จริงในโปรเจกต์ก่อน (ค่าเริ่มต้นของ Supabase คือ service_role)
--   ถ้าใช้ role อื่น ให้เปลี่ยนชื่อให้ตรง

grant select on public.agent_memory to service_role;
grant select on public.agent_quota_ledger to service_role;
grant select, insert, update on public.agent_plans to service_role;

-- ตรวจผลหลังรัน (ต้องไม่ error):
-- select count(*) from agent_memory;
-- select count(*) from agent_quota_ledger;
-- select count(*) from agent_plans;
