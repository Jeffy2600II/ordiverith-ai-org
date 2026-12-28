-- 0009_quota_ledger.sql — v18 Quota Governor: บัญชีโควตารายวัน (append-only)
-- 1 แถว = 1 การเรียกโมเดลจริง (requests=1) เพื่อให้นับรวมต่อวันได้โดยไม่ต้อง upsert ทับค่า
create table if not exists agent_quota_ledger (
  id bigserial primary key,
  use_date date not null,
  provider text not null,
  requests int not null default 1,
  tokens int not null default 0,
  neurons int not null default 0,
  failures int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists agent_quota_ledger_date_idx on agent_quota_ledger (use_date);
