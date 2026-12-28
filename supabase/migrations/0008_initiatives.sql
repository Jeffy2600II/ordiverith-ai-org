-- =====================================================================
-- 0008_initiatives.sql — ระบบโครงการ "บริษัทขับเคลื่อนตัวเอง" (v7, 21 ธ.ค. 2026)
-- ตามปรัชญา owner: "บริษัทไม่ควรรอให้มีงานถึงทำงาน — ระบบต้องขับเคลื่อนตัวเองจริง"
--
-- กระบวนการองค์กร (pipeline): เสนอโครงการ (proposed) → วางแผน/อนุมัติเป็น active
--   → kick-off งานย่อยสู่คิว agent_tasks อัตโนมัติ → รายงานความคืบหน้า
--   → จบ (done) หรือ ยกเลิก (dropped) พร้อมสรุปผลเสมอ
--
-- ⚠️  v7.1 (แก้ไข 21 ธ.ค. 2026 หลังตรวจฐานข้อมูลจริงด้วย service key):
--     ฐานข้อมูลจริงมีตาราง agent_initiatives "ฉบับร่างเก่า" อยู่ก่อนแล้ว
--     (คอลัมน์: detail / priority / created_by — ไม่มี objective / tasks / progress_log)
--     ถ้าใช้ create table if not exists เฉยๆ ระบบจะ "ข้าม" และโค้ด v7 ยังใช้งานไม่ได้
--     ตารางเก่าว่างเปล่า 0 แถว (ตรวจก่อนแก้) → drop แล้วสร้างใหม่ = ปลอดภัยทั้งหมด
--
-- ⚠️  ติดตั้งโดยรันใน Supabase SQL editor (service key ใช้ DDL ไม่ได้)
-- =====================================================================

-- 1) ลบตารางฉบับร่างเก่า (ว่างเปล่า 0 แถว — ตรวจสอบแล้ว 21 ธ.ค. 2026)
drop table if exists public.agent_initiatives;

-- 2) สร้างตาราง v7
create table public.agent_initiatives (
  id           bigint generated always as identity primary key,
  title        text        not null check (char_length(title) between 1 and 150),
  objective    text        not null check (char_length(objective) between 1 and 1000),
  status       text        not null default 'proposed'
               check (status in ('proposed', 'active', 'paused', 'done', 'dropped')),
  owner_role   text        not null check (owner_role in ('ceo','coo','cto','cmo','chro')),
  tasks        jsonb       not null default '[]'::jsonb,   -- [{role,goal,status:'todo'|'sent'|'done'|'stuck'}]
  progress_log jsonb       not null default '[]'::jsonb,   -- [{at,role,text}] รายการล่าสุดก่อน (สูงสุด 20)
  result       text,                                    -- สรุปผลเมื่อ done/dropped
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists agent_initiatives_status
  on public.agent_initiatives (status, updated_at desc);

-- 3) ตารางใหม่: อ่าน/เขียนผ่าน service key ได้เหมือนตารางอื่นของระบบ (ไม่มีข้อมูลลับ)
alter table public.agent_initiatives enable row level security;

-- ตรวจผลหลังติดตั้ง:
--   select status, count(*) from public.agent_initiatives group by status;
--   select column_name, data_type from information_schema.columns
--     where table_schema = 'public' and table_name = 'agent_initiatives'
--     order by ordinal_position;
--   (ต้องเห็น: id, title, objective, status, owner_role, tasks, progress_log, result, created_at, updated_at)
