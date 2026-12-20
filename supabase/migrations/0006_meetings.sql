-- =====================================================================
-- 0006_meetings.sql — ที่ประชุม ORDIVERITH + ข้อมูลผู้ร้องขอบนการ์ดอนุมัติ
-- (v6, 20 ธ.ค. 2026 เย็น — ตามคำสั่ง owner: ทำงานแบบบริษัท เสนอเข้าที่ประชุม
--  ทุกตำแหน่งแสดงความเห็น แล้วลงมติเสียงข้างมาก)
--
-- ⚠️  ติดตั้งโดยรันใน Supabase SQL editor (ระบบ Worker รัน DDL เองไม่ได้)
--     ปลอดภัยกับข้อมูลเดิมทั้งหมด — แค่เพิ่มตาราง/คอลัมน์ใหม่
-- =====================================================================

-- ── วาระประชุม ──
create table if not exists public.agent_meetings (
  id            bigint generated always as identity primary key,
  topic         text    not null check (char_length(topic) between 1 and 200),
  proposal      text    not null check (char_length(proposal) between 1 and 2000),
  proposer      text    not null,                        -- ตำแหน่งที่เปิดวาระ
  status        text    not null default 'scheduled'     -- scheduled → open → done
                check (status in ('scheduled', 'open', 'done')),
  result        text    check (result in ('approved', 'rejected') or result is null),
  votes_summary text,                                    -- เช่น "เห็นด้วย 4 · ไม่เห็นด้วย 1 · เงื่อนไข 0"
  action        jsonb,                                   -- {tool,args,reason} ที่จะทำเมื่อมติผ่าน (เสี่ยงสูง → หน้าต่างยืนยัน owner)
  created_at    timestamptz not null default now(),
  done_at       timestamptz
);

create index if not exists agent_meetings_status on public.agent_meetings (status, id desc);

-- ── ความเห็นรายตำแหน่ง (1 วาระ = 5 ความเห็น) ──
create table if not exists public.agent_meeting_votes (
  id         bigint generated always as identity primary key,
  meeting_id bigint not null references public.agent_meetings(id) on delete cascade,
  role       text   not null check (role in ('ceo','coo','cto','cmo','chro')),
  stance     text   not null check (stance in ('agree','disagree','conditional')),
  reason     text,
  created_at timestamptz not null default now(),
  unique (meeting_id, role)
);

-- ── คอลัมน์เพิ่มบน agent_pending: ผู้ร้องขอ + id การ์ด (ใช้ล็อคปุ่มหลังตัดสิน) ──
alter table public.agent_pending
  add column if not exists requester_user_id text,
  add column if not exists requester_name    text,
  add column if not exists card_message_id   text;

create index if not exists agent_pending_requester
  on public.agent_pending (requester_user_id, created_at desc)
  where requester_user_id is not null;

-- ตารางใหม่: อ่าน/เขียนผ่าน service key ได้เหมือนตารางอื่นของระบบ (ไม่มีข้อมูลลับ)
alter table public.agent_meetings       enable row level security;
alter table public.agent_meeting_votes  enable row level security;
