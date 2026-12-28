-- =====================================================================
-- 0005_mem_dump.sql — RPC สำรองความจำแบบครบทุกแถว (ใช้โดย backupMemory รายคืน)
-- ตัวเลือก (optional): ถ้าไม่ติดตั้ง ระบบสำรองแบบ fallback จาก mem_recall ทุกตำแหน่ง
-- (ได้ team+role ครบ แต่ episode ของผู้ใช้แต่ละคนต้องประกอบแยก — ติดตั้งตัวนี้แล้วครบทุกอย่าง)
-- =====================================================================

create function public.mem_dump()
returns table (id bigint, scope text, role text, user_id text, kind text, text text,
              importance int, public boolean, key text, source_task bigint,
              expires_at timestamptz, created_at timestamptz)
language sql security definer set search_path = public as $$
  select m.id, m.scope, m.role, m.user_id, m.kind, m.text, m.importance, m.public,
         m.key, m.source_task, m.expires_at, m.created_at
  from public.agent_memory m
  order by m.id;
$$;

grant execute on function public.mem_dump() to anon, authenticated, service_role;
