-- 0010_agent_plans.sql — v18 Self-Planning Core: แผนงานที่ AI สร้างเองรายวัน
-- slot_time เก็บเป็นเวลา UTC รูป "HH:MM" (เวลาไทย = UTC+7)
create table if not exists agent_plans (
  id bigserial primary key,
  plan_date date not null,
  role text not null,
  goal text not null,
  done_condition text not null,
  slot_time text,
  max_calls int not null default 8,
  status text not null default 'planned',  -- planned | running | done | failed
  result text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agent_plans_date_status_idx on agent_plans (plan_date, status);
