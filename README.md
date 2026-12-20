# ordiverith-ai-org

ระบบ AI C-Suite ของ ORDIVERITH: **Worker (สมอง)** บน Cloudflare + **Gateway (มือ/หู)** บน Render (Docker) + **Supabase** (ความจำ/คิวงาน)

```
gateway/    Discord gateway + ตัวลงมือสั่ง Discord (Node 22, ไม่มี dependency, Docker)
worker/     Cloudflare Worker (src/ = โค้ดที่รันจริง, test/) — engine สนทนาธรรมชาติ + native tool-calling + ระบบความจำ
supabase/   migrations
docs/       สถาปัตยกรรม (ARCHITECTURE.md) และระบบความจำ (MEMORY.md)
```

## ทำงานประจำวัน
แตก `feature/xxx` → PR (CI รัน test + docker build) → merge `main` → Render build Docker ใหม่เอง · GitHub Actions deploy Worker (ต้องมี secrets ด้านล่าง)

```bash
cd gateway && npm test      # ทดสอบ rate-limit/retry/exec กับ Discord จำลอง
cd worker  && npm test      # ทดสอบ engine + ความจำ + วิจัย + backup ด้วย fetch จำลอง
cd worker  && npm run check # ตรวจ syntax ทุกไฟล์
```

## การอนุมัติงานเสี่ยงสูง (ปรับใหม่ 21 ธ.ค. 2026)
- **owner สั่งตรง** (mention/slash/"ลบช่อง X") → ทำทันที + แจ้งยืนยันผลที่ช่อง staff
- **AI ริเริ่มเอง** → ขออนุมัติผ่านการ์ดปุ่ม [อนุมัติทันที] [ยกเลิก] แล้ว**รอเท่านั้น — ไม่มีการทำอัตโนมัติ** (ค้าง 6 ชม. → เตือน 1 ครั้ง)
- การค้นหาช่องปลอดภัย: emoji/สัญลักษณ์ตกแต่งต่างกัน = คนละช่อง ห้ามเลือกแทน · ค้นไม่เจอจะได้รายชื่อใกล้เคียง + id เสมอ (เครื่องมือ `discord_list_channels`)

## ระบบความจำ (ใหม่ 20 ธ.ค. 2026)
3 ชั้น: **episode** (บทสนทนาย่อ 72 ชม.) → **semantic** (ความจำกลาง/ส่วนตัวตำแหน่ง/รายบุคคล) → **distill** (กลั่นเป็นข้อเท็จจริงทุกคืน 03:00 ไทย) — รายละเอียดใน `docs/MEMORY.md`
AI ทุกตำแหน่งได้ความจำที่เกี่ยวข้องยัดเข้า prompt ทุกงาน (พร้อมวันที่จด + ป้าย "อาจล้าสมัย" · episode ฉีดเฉพาะที่เกี่ยวข้องกับคำถามจริง) · สำรอง "สมอง" ลง KV/R2 ทุกคืน (ย้อนหลัง 7 วัน) · `memory_invalidate` ยกเลิกความจำเก่าที่ผิดได้

## ระบบวิจัยและเรียนรู้ (ใหม่ 20 ธ.ค. 2026)
- **รอบวิจัย** 16:00 ไทย จ-ศ (หมุนตำแหน่ง CTO/CMO/CHRO/COO): ตั้งคำถาม → ตอบ → ตรวจทานคำตอบตัวเอง (self-critique) → เก็บข้อค้นพบเป็นความจำกลาง ttl 90 วัน = ทีมสะสมความรู้ที่พิสูจน์แล้ว
- **บทเรียน** อัตโนมัติเมื่องานล้มเหลว: จดสาเหตุ+วิธีเลี่ยงเป็นความจำกลาง (error รูปแบบเดิม = บทเรียนเดียว)
- **ทดสอบความสามารถโมเดล** อาทิตย์ 09:00 ไทย: 4 โจทย์มาตรฐาน (คณิต/JSON/อ่านไทย/ทำตามคำสั่ง) → คะแนนเข้า agent_audit + ความจำ = เห็นแนวโน้มว่าโมเดลเล็กดีขึ้นหรือแย่ลง

## ตารางปลุก (ออกแบบใหม่ — กลางวันเวลาไทย)
- cron ทุก 5 นาที: ประมวลผลงานค้าง/คิวเสี่ยงสูง (ไม่เรียกโมเดลถ้าไม่มีงาน)
- 13:00 ไทย CEO สรุปประจำวัน · 08:00/20:00 ไทย CEO รอบตรวจ (ข้ามถ้าไม่มีกิจกรรม)
- 14:00 ไทย CTO ตรวจระบบ · 11:00 ไทย CMO ไอเดีย · 17:00 ไทย CHRO ชุมชน
- 16:00 ไทย จ-ศ รอบวิจัย (หมุนตำแหน่ง) · อาทิตย์ 09:00 ไทย ทดสอบความสามารถโมเดล
- 03:00 ไทย งานบ้าน: กลั่นความจำ + สำรอง "สมอง" ไป KV/R2 + เก็บ DB

## GitHub secrets ที่ต้องมี (สำหรับ deploy Worker อัตโนมัติ)
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` — secrets ของ Worker (GROQ_API_KEY ฯลฯ) ไม่อยู่ใน repo และคงอยู่ข้าม deploy (`keep_vars`)

## Render (gateway)
Docker, `rootDir: gateway` — ดู `render.yaml` · env: `WORKER_BASE`, `INTERNAL_SECRET` (ต้องตรงกับ secret ของ Worker), `DISCORD_BOT_TOKEN` (ไม่ตั้ง = ขอผ่าน `/internal/bootstrap`)

## KV (Cloudflare ฟรี) — `ordiverith-memory`
แคชสถานะเซิร์ฟเวอร์ 5 นาที: gateway บน Render หลับ (free tier) ก็ยังทำคำสั่งลบช่องได้เร็ว โดยไม่ต้องปลุกเซิร์ฟเวอร์ · **ล้างอัตโนมัติทุกครั้งที่สร้าง/แก้/ลบช่อง** + ดึงสดก่อนการลบเสมอ · ใช้เก็บ backup "สมอง" รายคืน (คีย์ `brain-backup:*`) · เปิดใช้ R2 ทีหลังได้โดยเพิ่ม binding `BACKUP` ให้ Worker
