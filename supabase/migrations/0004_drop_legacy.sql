-- =====================================================================
-- 0004_drop_legacy.sql — ล้างตารางเลิกใช้ (storage slimming ขั้นสุดท้าย)
-- ตรวจสอบแล้ว 20 ธ.ค. 2026:
--   ai_logs, agent_notes, team_actions → 0 แถว (ข้อมูลเก่าย้ายเข้า agent_memory หมด)
--   agent_usage, agent_trace → เขียนไม่ได้ด้วย key ปัจจุบัน (RLS) — สถิติ/trace
--     บันทึกลง agent_audit แทนแล้ว (tool='model:...', tool='trace:...')
--   agent_messages → ตารางกำพร้าจากดีไซน์เก่า (โค้ด worker ปัจจุบันไม่อ้างถึงเลย,
--     การคุยข้ามตำแหน่งใช้ agent_tasks source='colleague' + ask_colleague)
-- ตารางที่ระบบยังใช้อยู่: agent_tasks, agent_config, agent_memory,
--                         agent_pending, agent_audit
-- =====================================================================

drop table if exists public.ai_logs        cascade;
drop table if exists public.agent_notes    cascade;
drop table if exists public.agent_usage    cascade;
drop table if exists public.agent_trace    cascade;
drop table if exists public.agent_messages cascade;
drop table if exists public.team_actions   cascade;
