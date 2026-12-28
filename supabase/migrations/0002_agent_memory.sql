-- =====================================================================
-- 0002_agent_memory.sql — ระบบความจำ 3 ชั้น (episode / semantic / distill)
-- โครงสร้างตรงกับ production ณ 20 ธ.ค. 2026 (สร้างซ้ำจากการตรวจสอบ RPC จริง)
-- ⚠️  สำหรับ "ติดตั้งระบบใหม่" เท่านั้น — ห้ามรันซ้ำบน production ที่มี RPC อยู่แล้ว
--     (production ติดตั้งเมื่อ 20 ธ.ค. 2026 ผ่าน Supabase SQL editor)
--
-- หลักการ: โค้ด Worker เข้าตารางนี้ "ตรงๆ ไม่ได้" (revoke สิทธิ์หมด)
-- ต้องผ่าน RPC mem_* ซึ่งเป็น SECURITY DEFINER ทั้งหมด
-- =====================================================================

-- ── ตารางความจำ ──
create table if not exists public.agent_memory (
  id           bigint generated always as identity primary key,
  scope        text    not null check (scope in ('team', 'role', 'user')),
  role         text,                          -- เจ้าของเมื่อ scope='role'
  user_id      text,                          -- เจ้าของเมื่อ scope='user'
  kind         text    not null default 'fact'
               check (kind in ('fact', 'pref', 'decision', 'note', 'episode', 'summary')),
  text         text    not null check (char_length(text) between 1 and 1500),
  importance   int     not null default 3 check (importance between 1 and 5),
  public       boolean not null default true, -- false = มองเห็นเฉพาะเจ้าของ/เชื่อถือได้
  key          text,                          -- รหัสกันซ้ำ (ใช้ key เดิม = ทับอัปเดต)
  source_task  bigint,                        -- งานที่สร้างความจำนี้
  uses         int     not null default 0,
  last_used    timestamptz,
  expires_at   timestamptz,                   -- episode 72 ชม. / ข้อเท็จจริง ~60 วัน
  created_at   timestamptz not null default now()
);

create index if not exists agent_memory_scope_role  on public.agent_memory (scope, role);
create index if not exists agent_memory_user        on public.agent_memory (user_id) where user_id is not null;
create index if not exists agent_memory_expires     on public.agent_memory (expires_at) where expires_at is not null;
create index if not exists agent_memory_kind_created on public.agent_memory (kind, created_at desc);

-- ล็อกตาราง: ทุก role อ่าน/เขียนตรงไม่ได้ ต้องผ่าน RPC
alter table public.agent_memory enable row level security;
revoke all on public.agent_memory from anon, authenticated, service_role;

-- ── เขียนความจำ (คืน id ของแถว) ──
create function public.mem_remember(
  p_scope text default 'team', p_role text default null, p_user text default null,
  p_kind text default 'fact', p_text text, p_key text default null,
  p_importance int default 3, p_public boolean default true,
  p_ttl_hours int default null, p_source_task bigint default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  if p_text is null or char_length(trim(p_text)) < 1 then
    raise exception 'p_text ว่าง';
  end if;
  -- key เดิม + เจ้าของเดิม = ทับอัปเดต (กันโน้ตบวม)
  if p_key is not null then
    update public.agent_memory set
      kind = p_kind, text = p_text, importance = p_importance, public = p_public,
      source_task = coalesce(p_source_task, source_task),
      expires_at = case when p_ttl_hours is not null then now() + make_interval(hours => p_ttl_hours) else expires_at end,
      created_at = now()
    where scope = p_scope
      and coalesce(role, '') = coalesce(p_role, '')
      and coalesce(user_id, '') = coalesce(p_user, '')
      and key = p_key
    returning id into v_id;
  end if;
  if v_id is null then
    insert into public.agent_memory (scope, role, user_id, kind, text, importance, public, key, source_task,
      expires_at)
    values (p_scope, p_role, p_user, p_kind, p_text, p_importance, p_public, p_key, p_source_task,
      case when p_ttl_hours is not null then now() + make_interval(hours => p_ttl_hours) else null end)
    returning id into v_id;
  end if;
  return v_id;
end $$;

-- ── ค้นความจำ + กรองสิทธิ์การมองเห็น ──
-- กฎการมองเห็น (ยืนยันจาก production 20 ธ.ค. 2026):
--   scope='team' : ทุกตำแหน่งเห็น แต่ public=false ต้อง p_trusted
--   scope='role' : เฉพาะตำแหน่งนั้น (public=false ต้อง p_trusted ด้วย)
--   scope='user' : เฉพาะเจ้าของ p_user ตรงกัน
--   kind='episode' ถูกคัดออกเสมอ (ดึงแยกผ่าน mem_episodes)
create function public.mem_recall(
  p_q text default '', p_role text default 'ceo', p_user text default null,
  p_trusted boolean default true, p_k int default 40
) returns table (id bigint, scope text, role text, kind text, mtext text, importance int, created_at timestamptz)
language sql security definer set search_path = public as $$
  with visible as (
    select m.* from public.agent_memory m
    where m.kind <> 'episode'
      and (m.expires_at is null or m.expires_at > now())
      and (
        (m.scope = 'team' and (m.public or p_trusted))
        or (m.scope = 'role' and m.role = p_role and (m.public or p_trusted))
        or (m.scope = 'user' and m.user_id = p_user)
      )
  )
  select v.id, v.scope, v.role, v.kind, v.text as mtext, v.importance, v.created_at
  from visible v
  order by v.created_at desc
  limit greatest(1, least(p_k, 200));
$$;

-- ── ดึงความจำด้วย key (คืนข้อความโดยตรง) ──
create function public.mem_get(p_key text) returns text
language sql security definer set search_path = public as $$
  select m.text from public.agent_memory m
  where m.key = p_key and (m.expires_at is null or m.expires_at > now())
  order by m.created_at desc limit 1;
$$;

-- ── episode ล่าสุดของผู้ใช้ (บทสนทนาต่อเนื่อง) ──
create function public.mem_episodes(p_user text, p_hours int default 24, p_n int default 4)
returns table (text text, created_at timestamptz)
language sql security definer set search_path = public as $$
  select m.text, m.created_at from public.agent_memory m
  where m.kind = 'episode' and m.user_id = p_user
    and m.created_at > now() - make_interval(hours => greatest(1, p_hours))
  order by m.created_at desc
  limit greatest(1, least(p_n, 20));
$$;

-- ── episode แก่พอกลั่น (สำหรับ distill กลางคืน) ──
create function public.mem_old_episodes(p_limit int default 40, p_older_hours int default 24)
returns table (id bigint, text text, created_at timestamptz)
language sql security definer set search_path = public as $$
  select m.id, m.text, m.created_at from public.agent_memory m
  where m.kind = 'episode' and m.created_at < now() - make_interval(hours => greatest(1, p_older_hours))
  order by m.created_at asc
  limit greatest(1, least(p_limit, 100));
$$;

-- ── ลบเป็นชุดด้วย id (คืนจำนวนที่ลบ) ──
create function public.mem_delete_ids(p_ids bigint[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_ids is null or array_length(p_ids, 1) is null then return 0; end if;
  delete from public.agent_memory where id = any(p_ids);
  get diagnostics n = row_count;
  return n;
end $$;

-- ── งานบ้าน DB: เก็บตารางบันทึกไม่ให้บวม ──
-- คืน {"audit":N,"tasks":N,"trace":N,"messages":N,"memory_rows":N} (N = จำนวนที่ลบ, memory_rows = คงเหลือ)
create function public.mem_maintain(p_max int default 500) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_audit int := 0; v_tasks int := 0; v_trace int := 0; v_msgs int := 0; v_mem int := 0;
begin
  -- audit เก็บใหม่สุดไม่เกิน p_max แถว
  delete from public.agent_audit where id in (
    select id from public.agent_audit order by id desc offset greatest(50, p_max));
  get diagnostics v_audit = row_count;
  -- งานเสร็จเก่า > 30 วัน
  delete from public.agent_tasks
  where status = 'done' and created_at < now() - interval '30 days' and id not in (
    select coalesce(source_task, 0) from public.agent_memory where source_task is not null);
  get diagnostics v_tasks = row_count;
  -- ตาราง legacy (อาจถูก drop ไปแล้ว — ให้พังเงียบๆ)
  begin
    delete from public.agent_trace where created_at < now() - interval '14 days';
    get diagnostics v_trace = row_count;
  exception when undefined_table then v_trace := 0;
  end;
  begin
    delete from public.agent_messages where created_at < now() - interval '14 days';
    get diagnostics v_msgs = row_count;
  exception when undefined_table then v_msgs := 0;
  end;
  -- ความจำหมดอายุ
  delete from public.agent_memory where expires_at is not null and expires_at < now();
  select count(*) into v_mem from public.agent_memory;
  return jsonb_build_object('audit', v_audit, 'tasks', v_tasks, 'trace', v_trace,
    'messages', v_msgs, 'memory_rows', v_mem);
end $$;

-- ── ตัดความจำเกิน (episode ค้างเกิน 7 วัน = ตัดทิ้ง) ──
create function public.mem_trim() returns void
language sql security definer set search_path = public as $$
  delete from public.agent_memory
  where kind = 'episode' and created_at < now() - interval '7 days';
$$;

-- ── อนุญาตให้เรียก RPC ได้ (ผ่าน service key ของ Worker) ──
grant execute on function public.mem_remember(text, text, text, text, text, text, int, boolean, int, bigint) to anon, authenticated, service_role;
grant execute on function public.mem_recall(text, text, text, boolean, int) to anon, authenticated, service_role;
grant execute on function public.mem_get(text) to anon, authenticated, service_role;
grant execute on function public.mem_episodes(text, int, int) to anon, authenticated, service_role;
grant execute on function public.mem_old_episodes(int, int) to anon, authenticated, service_role;
grant execute on function public.mem_delete_ids(bigint[]) to anon, authenticated, service_role;
grant execute on function public.mem_maintain(int) to anon, authenticated, service_role;
grant execute on function public.mem_trim() to anon, authenticated, service_role;
