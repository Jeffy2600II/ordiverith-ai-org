# สถาปัตยกรรม v2

## ปัญหาของ v1 (วัดจากโค้ด/ข้อมูลจริง ธ.ค. 2026)
1. เครื่องมือเสี่ยงสูง (ลบ/แบน/เตะ) เข้าคิว 20 นาทีเสมอ แม้เจ้าของสั่งตรง และคิวถูกหยิบโดย cron ทุก 5 นาที
2. AI ทำทีละก้าว 1 คำขอโมเดลต่อ 1 เครื่องมือ (สูงสุด 10 ก้าว) ส่ง prompt ใหญ่ซ้ำทุกก้าว → ชน rate limit
3. ผลเครื่องมือถูกตัดเหลือ 1,200 ตัวอักษร (รายการช่องยาวหาย) และ AI ต้อง "พิมพ์ JSON" เอง
4. Discord REST ไม่อ่าน rate-limit header ไม่ retry 429
5. gateway ดาวน์โหลดโค้ดจาก Worker ตอนสตาร์ต (ไม่มี repo/ไม่ใช้ Docker), ไม่ RESUME, ไม่ตรวจ zombie connection
6. งานรอ (ask_colleague) พัก 30 นาที, งานลูกรอ cron

## เป้าหมาย
คำสั่งชัดเจนเสร็จเป็นวินาที · ชุดคำสั่งทำครบโดยไม่วน · ไม่ชน rate limit · เห็นร่องรอยทุกก้าว

## รูปแบบ
```
Discord/Owner ─► Gateway (Render, Docker) ─► Worker /internal/task
                                                │
                  ┌─────────────────────────────┤
                  │ ชัดเจน (regex/โมเดลเล็ก)     │ ต้องคิด
                  ▼                             ▼
             Executor ◄──────── Planner (โมเดลใหญ่ 1 คำขอ ใช้ native tool-calling, หลาย action)
                  │  นโยบาย: owner สั่งตรง = ทำทันที / AI ริเริ่มเอง = เข้าคิว + /veto
                  ▼
        POST gateway /internal/exec  (คิว rate-limit ของ Discord, ผลรายตัว)
                  ▼
        สรุปผล (ไม่ผ่านโมเดลถ้าแค่ "ลบแล้ว") + บันทึก agent_trace
```
- **Gateway = มือ**: `/internal/exec` รับ `actions[]` (ถึง 50) ทำตามลำดับ ผลรายตัว ตัวพังไม่ล้มชุด · `/internal/state` ให้สถานะช่อง/role สดจากแคช event (ไม่ต้องเรียก overview)
- **Worker = สมอง**: Planner/Executor, คุมโควตา Groq (key pool ทำแล้ว), ตัวคุมกลางด้วย Durable Object (ถัดไป)
- **ความปลอดภัย**: `INTERNAL_SECRET` เทียบแบบ timing-safe · เลิกส่ง bot token ผ่าน bootstrap โดยตั้ง `DISCORD_BOT_TOKEN` บน Render · ลดสิทธิ์บอทจาก Administrator

## สถานะการทำ (20 ธ.ค. 2026 — ระบบความจำใหม่ + ปรับตารางปลุก)
- gateway v2 (Docker) บน `ordiverith-gateway-v2` (Render) · engine สนทนาธรรมชาติ + native tool-calling ใช้กับทุกงาน
- **ระบบความจำ 3 ชั้น** (episode/semantic/distill) — ดู `MEMORY.md`
- cron ทุก 5 นาที (จากเดิมทุก 1 นาที) · รอบตรวจ 5 งาน/วัน เวลาไทยกลางวัน · activity-aware
- KV `ordiverith-memory` แคชสถานะเซิร์ฟเวอร์ · usage/trace ย้ายไป agent_audit (ตารางเดิมโดน RLS 403)
- ยังไม่ทำ: Durable Object คุมโควตา Groq กลาง, Queues/Workflows แทน cron

## ย้ายแบบย้อนกลับได้
1. สร้าง service ใหม่จาก repo นี้ (Docker) ชื่อ `ordiverith-gateway-v2` — ตัวเก่ายังรันอยู่
2. ตรวจ `/healthz`, ทดสอบ mention + `/internal/exec` บน staging
3. สลับ `GATEWAY_URL` ใน Worker → ตัวใหม่; ปิดตัวเก่าหลังเสถียร (suspend ก่อน ค่อยลบ)
4. Worker engine v2 ทำหลัง flag `agent_config.engine = v2`; ค่าเริ่มต้น v1 ย้อนกลับได้ทันที
