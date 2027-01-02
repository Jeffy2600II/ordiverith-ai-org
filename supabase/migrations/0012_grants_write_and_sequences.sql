-- 0012_grants_write_and_sequences.sql — v20.1f
-- แก้ไม่ครบของ 0011 ที่พบจากหลักฐานจริงบน production (2 ม.ค. 2027):
--   1) agent_plans INSERT ล้มด้วย "permission denied for sequence agent_plans_id_seq"
--      → แผนวันนี้เขียนไม่เข้าเลย ระบบสร้างแผนใหม่ทุก tick (เผาโควตาจนทีมงานแก้ด้วย code fallback)
--   2) agent_quota_ledger INSERT ล้ม (403) → งบโควตาเดินด้วย config fallback ไม่ตรงตาราง
--   3) agent_memory เขียนผ่าน RPC mem_* ซึ่ง "ไม่มีในโปรเจกต์" (PGRST202) → ระบบความจำ
--      เดินด้วย config fallback มาตลอด (เรื่องนี้ต้องตัดสินใจแยก — ดูหมายเหตุท้ายไฟล์)
-- วิธีใช้: owner รันใน Supabase SQL Editor (ทีมพัฒนาไม่มีสิทธิ์ DDL)
-- รันซ้ำได้ (GRANT เป็น idempotent)

-- 1) sequence ของคอลัมน์ id แบบ auto-increment (ตัวที่ 0011 ลืม — สาเหตุตรงของ INSERT พัง)
grant usage, select on all sequences in schema public to service_role;

-- 2) สิทธิ์เขียนครบชุดของ 3 ตาราง (0011 ให้แค่ SELECT)
grant insert, update, delete on public.agent_plans to service_role;
grant insert, update, delete on public.agent_quota_ledger to service_role;
grant insert, update, delete on public.agent_memory to service_role;

-- 3) execute บน RPC mem_* (ถ้ามี — ปัจจุบันไม่มีในโปรเจกต์ คำสั่งนี้จะ error ได้ ให้ข้ามได้)
-- grant execute on function public.mem_remember to service_role;
-- grant execute on function public.mem_recall to service_role;
-- grant execute on function public.mem_maintain to service_role;
-- grant execute on function public.mem_delete_ids to service_role;
-- grant execute on function public.mem_dump to service_role;

-- ตรวจผลหลังรัน (ต้องไม่ error):
-- insert into agent_plans (plan_date, slot_time, role, goal, done_condition, max_calls, status)
--   values ('2027-01-02', '23:59', 'cto', 'ทดสอบสิทธิ์', 'มีแถวใหม่', 2, 'planned');
-- select count(*) from agent_plans;            -- ต้องได้ >= 1
-- delete from agent_plans where goal = 'ทดสอบสิทธิ์';  -- ล้างข้อมูลทดสอบ

-- หมายเหตุสำคัญเรื่อง agent_memory:
--   โค้ดฝั่ง worker เขียนความจำผ่าน RPC (mem_remember / mem_recall / mem_maintain /
--   mem_delete_ids / mem_dump) ไม่ใช่ INSERT ตรง ๆ เพราะตารางมี RLS — แต่ฟังก์ชันเหล่านี้
--   ยังไม่ถูกสร้างในโปรเจกต์นี้ ระบบจึงเดินด้วย config fallback มาตลอด
--   การสร้าง RPC ชุดนี้เป็นงานออกแบบ DDL แยกต่างหาก (ต้องกำหนด security definer +
--   โลจิก scope role/team/user) — แจ้งทีมพัฒนาก่อนทำ อย่าสร้างเองโดยไม่ตรงสเปก
