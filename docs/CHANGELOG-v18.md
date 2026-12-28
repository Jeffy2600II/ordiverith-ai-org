# CHANGELOG v18 — Self-Planning Operations + Quota Governor

วันที่: 28 ธันวาคม 2026 · สถานะ: เฟส 0–3 (เฟส 0 แก้ hotfix, เฟส 1–2 พร้อมใช้ผ่าน config, เฟส 3 เปิดด้วย autonomy_mode=plan)

## เหตุผล
- ระบบตื่นราว 1,440 ครั้ง/วัน เพราะ scheduler-peek จำกัด nextTaskAt ที่ now+60s
- งานอัตโนมัติ 9–12 รอบ/วัน แย่งโควตากับผู้ใช้ ทำให้ข้อความผู้ใช้ถูกจัดคิวถึงเที่ยงคืน UTC
- Groq ฟรีเหลือ 100 คำขอ/วัน/โมเดล (14 ธ.ค. 2026) — การเรียกล้มเหลวราว 43%

## การเปลี่ยนแปลง
- **Wake engine (เฟส 0):** `src/ops/wake.js` คำนวณเวลาปลุกจากงานจริง — งานผู้ใช้ปลุกทันที, งานอัตโนมัติห่างกัน ≥30 นาที, ไม่มี cap 60 วินาที
- **DO/cron:** MAX_GAP 15 นาที → 6 ชม.; cron */30 → รายชั่วโมง (safety net)
- **Quota Governor (เฟส 1):** `src/ops/quota.js` + ตาราง agent_quota_ledger (fallback: agent_config) บันทึกทุกการเรียก ตรวจงบก่อนเรียก zai/workers-ai/groq และงานอัตโนมัติต้องมีงบเหลือ (ค่าเริ่มต้น 40 request/วัน)
- **Model mesh:** แยกตามชนิดงาน — งานอัตโนมัติเริ่มที่ Z.ai GLM Flash (T0) → Workers AI → Groq → OpenRouter; งานผู้ใช้เริ่มที่ Workers AI (เร็ว) → Z.ai → Groq → OpenRouter
  - หมายเหตุ: ทดสอบจาก Cloudflare พบ Z.ai ใช้เวลา 3–13 วินาทีต่อครั้งและบางครั้ง 429/หมดเวลา จึงตั้ง timeout 12 วินาทีและพักชั้น 10 นาทีเมื่อล้ม (ไม่ให้ทุก call รอนาน)
- **Probe cap:** จำกัด probe จริง 4 ครั้ง/วัน + บันทึก audit เฉพาะเมื่อ verdict เปลี่ยน (ลด 342 เหตุการณ์/วัน)
- **Self-Planning (เฟส 2):** `src/org/planner.js` สร้างแผน 2–4 ช่วง/วัน (AI สร้าง, fallback deterministic), ทำงาน WIP=1, มี done-condition, เก็บใน agent_plans (fallback: agent_config)
- **โหมด:** autonomy_mode = legacy (ค่าเริ่มต้น) | shadow (สร้างแผนอย่างเดียว) | plan (ปลุกทำงานตามแผน + ลดรอบตรวจเดิมเหลือรายสัปดาห์)
- **แดชบอร์ด/สถานะ:** เพิ่มงบโควตาวันนี้ + แผนงานล่าสุด + ลำดับชั้นโมเดล v18

## การติดตั้งฐานข้อมูล (owner รันใน Supabase SQL Editor)
- `supabase/migrations/0009_quota_ledger.sql`
- `supabase/migrations/0010_agent_plans.sql`
(ถ้ายังไม่รัน ระบบใช้ fallback ใน agent_config ได้ทันที — ไม่ต้องรอ)

## การเปิดใช้งานจริง
1. `/setconfig autonomy_mode shadow` — ดูแผนที่ AI สร้าง (ยังไม่ปลุกทำงาน)
2. ตรวจแผน 2–3 วัน แล้ว `/setconfig autonomy_mode plan` — เริ่มทำงานตามแผน
3. ปรับงบได้: `/setconfig auto_requests_day 40`, `zai_requests_day 800`, `groq_requests_day 80`
