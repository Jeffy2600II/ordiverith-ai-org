-- =====================================================================
-- 0008_initiatives.sql — ระบบโครงการ "บริษัทขับเคลื่อนตัวเอง" (v7, 21 ธ.ค. 2026)
-- ตามปรัชญา owner: "บริษัทไม่ควรรอให้มีงานถึงทำงาน — ระบบต้องขับเคลื่อนตัวเองจริง"
--
-- กระบวนการองค์กร (pipeline): เสนอโครงการ (proposed) → วางแผน/อนุมัติเป็น active
--   → kick-off งานย่อยสู่คิว agent_tasks อัตโนมัติ → รายงานความคืบหน้า
--   → จบ (done) หรือ ยกเลิก (dropped) พร้อมสรุปผลเสมอ
--
-- ⚠️  ติดตั้งโดยรันใน Supabase SQL editor (ระบบ Worker รัน DDL เองไม่ได้)
--     ปลอดภัยกับข้อมูลเดิมทั้งหมด — แค่เพิ่มตารางใหม่
-- =====================================================================

create table if not exists public.agent_initiatives (
  id           bigint generated always as identity primary key,
  title        text        not null check (char_length(title) between 1 and 150),
  objective    text        not null check (char_length(objective) between 1 and 1000),
  status       text        not null default 'proposed'
               check (status in ('proposed', 'active', 'paused', 'done', 'dropped')),
  owner_role   text        not null check (owner_role in ('ceo','coo','cto','cmo','chro')),
  tasks        jsonb       not null default '[]'::jsonb,   -- [{role,goal,status:'todo'|'sent'|'done'}]
  progress_log jsonb       not null default '[]'::jsonb,   -- [{at,role,text}] ย่อหน้าล่าสุดก่อน (สูงสุด 20)
  result       text,                                    -- สรุปผลเมื่อ done/dropped
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists agent_initiatives_status
  on public.agent_initiatives (status, updated_at desc);

-- ตารางใหม่: อ่าน/เขียนผ่าน service key ได้เหมือนตารางอื่นของระบบ (ไม่มีข้อมูลลับ)
alter table public.agent_initiatives enable row level security;

-- ตรวจผลหลังติดตั้ง:
--   select status, count(*) from public.agent_initiatives group by status;
