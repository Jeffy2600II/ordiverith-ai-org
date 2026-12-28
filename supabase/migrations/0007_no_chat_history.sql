-- =====================================================================
-- 0007_no_chat_history.sql — เลิกเก็บบทสนทนา/คำตอบของ AI ตามนโยบายใหม่ (v6)
-- (owner สั่ง 20 ธ.ค. 2026 เย็น: "ฉันไม่ต้องการบันทึกทุกอย่างที่ AI พิมพ์
--  ตอบผู้ใช้ — ถ้าจะดึงก็ดึงผ่าน Discord ได้อยู่แล้ว")
--
-- ⚠️  ⚠️  รันไฟล์นี้ "หลังทบทวนแล้วเท่านั้น" — เป็นการลบข้อมูลถาวร ⚠️
--     สิ่งที่โดนลบ: บทสนทนาย่อ (episode) + คำตอบ/ประวัติบทสนทนาเก่าใน agent_tasks
--     สิ่งที่ "ไม่" โดนลบ: ความจำระยะยาว (แผน/ข้อตกลง/กติกา/บทเรียน),
--     คิวอนุมัติ, audit, การประชุม — ทั้งหมดยังอยู่ครบ
--
-- สำรองก่อนได้: ระบบสำรอง "สมอง" ลง KV/R2 ทุกคืน 03:00 ไทย (brain-backup:*)
-- =====================================================================

-- 1) ลบความจำชนิด episode (บันทึกถาม-ตอบเก่า — ต้นเหตุที่คำถามเดิมได้คำตอบเดิมเป๊ะ)
delete from public.agent_memory where kind = 'episode';

-- 2) ล้างคำตอบและประวัติบทสนทนาของงานเก่า (เก็บโครงสร้างงานไว้: id, role, goal, status)
--    ระบบใหม่ไม่เขียนค่าเหล่านี้อีกแล้ว — แถวเก่าล้างทิ้งเพื่อความสะอาดและพื้นที่
update public.agent_tasks
   set history = '[]'::jsonb,
       result  = null,
       memorized = true,
       mem_tries = 0
 where status in ('done', 'failed');

-- 3) ตัวช่วยตรวจผลหลังรัน (เลือกรันใน SQL editor ได้)
-- select kind, count(*) from public.agent_memory group by kind order by kind;
-- select count(*) filter (where result is not null or history <> '[]'::jsonb) as still_has_text,
--        count(*) as total from public.agent_tasks where status in ('done','failed');
