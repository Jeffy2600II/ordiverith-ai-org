-- =====================================================================
-- 0003_conversation_chain.sql — คุยต่อเนื่อง (reply chain) + บันทึกงานผู้ใช้
-- ตรงกับ production ณ 20 ธ.ค. 2026
-- gateway v2: ผู้ใช้ reply ข้อความของบอท = คุยต่อโดยไม่ต้อง mention
--   /internal/bind ผูก bot_message_id ↔ task  ·  worker ไล่หาง่าย
-- ⚠️  สำหรับติดตั้งระบบใหม่ (production มีคอลัมน์เหล่านี้อยู่แล้ว)
-- =====================================================================

alter table public.agent_tasks
  add column if not exists bot_message_id   text,                -- id ข้อความบอทที่ตอบงานนี้
  add column if not exists reply_to_task_id bigint,              -- งานที่เป็นต้นทางบทสนทนา
  add column if not exists user_id          text,                -- ผู้ใช้ที่ถาม (เชื่อม episode)
  add column if not exists memorized        boolean not null default false,  -- เขียน episode แล้วยัง
  add column if not exists mem_tries        int     not null default 0;     -- จำนวนครั้งที่ลองจด

create index if not exists agent_tasks_bot_msg  on public.agent_tasks (bot_message_id) where bot_message_id is not null;
create index if not exists agent_tasks_user_rec on public.agent_tasks (user_id, id desc) where user_id is not null;
create index if not exists agent_tasks_reply    on public.agent_tasks (reply_to_task_id) where reply_to_task_id is not null;
