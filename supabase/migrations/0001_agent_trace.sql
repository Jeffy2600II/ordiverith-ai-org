-- ร่องรอยการทำงานต่อก้าว: ใช้ดูว่างานช้า/พังที่ไหน (แทนการเดาจาก last_error)
create table if not exists public.agent_trace (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  task_id bigint,
  step int,
  kind text not null,          -- plan | action | model | discord
  name text,
  ok boolean,
  ms int,
  tokens int,
  detail jsonb
);
create index if not exists agent_trace_task_idx on public.agent_trace (task_id, id);
alter table public.agent_trace enable row level security;  -- service key ข้าม RLS ได้ ไม่เปิดให้ anon
