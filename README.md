# ordiverith-ai-org

ระบบ AI C-Suite ของ ORDIVERITH: **Worker (สมอง)** บน Cloudflare + **Gateway (มือ/หู)** บน Render (Docker) + **Supabase** (ความจำ/คิวงาน)

```
gateway/    Discord gateway + ตัวลงมือสั่ง Discord (Node 22, ไม่มี dependency, Docker)
worker/     Cloudflare Worker (src/ = โค้ดที่รันจริง, test/) — engine สนทนาธรรมชาติ + native tool-calling + ระบบความจำ
supabase/   migrations
docs/       สถาปัตยกรรม (ARCHITECTURE.md), ระบบความจำ (MEMORY.md) และแผนพัฒนา (ROADMAP.md)
```

## ทำงานประจำวัน
แตก `feature/xxx` → PR (CI รัน test + docker build) → merge `main` → Render build Docker ใหม่เอง · GitHub Actions deploy Worker (ต้องมี secrets ด้านล่าง)

```bash
cd gateway && npm test      # ทดสอบ rate-limit/retry/exec กับ Discord จำลอง
cd worker  && npm test      # ทดสอบ engine + ความจำ + วิจัย + backup + output guard ด้วย fetch จำลอง
cd worker  && npm run check # ตรวจ syntax ทุกไฟล์
```

## ระบบอนุมัติแบบ GUI + Smart Approval + Agent Mesh (ใหม่ 20 ธ.ค. 2026 บ่าย)
- **การ์ดอนุมัติปุ่มกด**: งานเสี่ยงสูงที่ AI ริเริ่มเอง ระบบโพสต์การ์ด (ภาษาคนอ่าน ไม่มี JSON ดิบ) พร้อมปุ่ม **อนุมัติทันที / ยกเลิก / ขยาย 20 นาที** ในช่อง staff — เฉยไว้ก็ทำอัตโนมัติตามเวลา (`/approve` `/veto` ใช้ได้เหมือนเดิม)
- **Smart Approval**: คำสั่งตรงจาก owner = ทำทันที + แจ้งยืนยันผล (ไม่ต้องรออนุมัติ) · AI ริเริ่มเอง = ขออนุมัติก่อน
- **Output Guard** (`worker/src/outguard.js`): ด่านสุดท้ายก่อนทุกข้อความออกจากระบบ — แกะ `{"final":...}`, แปลง JSON ดิบเป็นข้อความอ่านง่าย, เซ็นเซอร์ token/secret, แปลงตาราง markdown, ตัด @everyone
- **Agent Mesh**: ทุกตำแหน่งสื่อสารกันเองได้อิสระ — `message_colleague` (ส่งข้อความไม่ต้องรอคำตอบ) · `ask_colleague` (ประมวลผลคำตอบทันที ไม่พัก 30 นาทีแบบเดิม) · `delegate` เปิดให้ทุกตำแหน่ง
- แผนพัฒนาฉบับสมบูรณ์: `docs/ROADMAP.md`

## ระบบความจำ (ใหม่ 20 ธ.ค. 2026)
3 ชั้น: **episode** (บทสนทนาย่อ 72 ชม.) → **semantic** (ความจำกลาง/ส่วนตัวตำแหน่ง/รายบุคคล) → **distill** (กลั่นเป็นข้อเท็จจริงทุกคืน 03:00 ไทย) — รายละเอียดใน `docs/MEMORY.md`
AI ทุกตำแหน่งได้ความจำที่เกี่ยวข้อง + บทสนทนาล่าสุดยัดเข้า prompt ทุกงานอัตโนมัติ · สำรอง "สมอง" ลง KV/R2 ทุกคืน (ย้อนหลัง 7 วัน)

## ระบบวิจัยและเรียนรู้ (ใหม่ 20 ธ.ค. 2026)
- **รอบวิจัย** 16:00 ไทย จ-ศ (หมุนตำแหน่ง CTO/CMO/CHRO/COO): ตั้งคำถาม → ตอบ → ตรวจทานคำตอบตัวเอง (self-critique) → เก็บข้อค้นพบเป็นความจำกลาง ttl 90 วัน = ทีมสะสมความรู้ที่พิสูจน์แล้ว
- **บทเรียน** อัตโนมัติเมื่องานล้มเหลว: จดสาเหตุ+วิธีเลี่ยงเป็นความจำกลาง (error รูปแบบเดิม = บทเรียนเดียว)
- **ทดสอบความสามารถโมเดล** อาทิตย์ 09:00 ไทย: 4 โจทย์มาตรฐาน (คณิต/JSON/อ่านไทย/ทำตามคำสั่ง) → คะแนนเข้า agent_audit + ความจำ = เห็นแนวโน้มว่าโมเดลเล็กดีขึ้นหรือแย่ลง

## ตารางปลุก (ออกแบบใหม่ — ทำงานได้ทั้งวัน เว้นห่างไม่เกิน 2 ชม.)
- cron ทุก 5 นาที: ประมวลผลงานค้าง/คิวอนุมัติ (ไม่เรียกโมเดลถ้าไม่มีงาน)
- รอบตรวจหมุนเวียน **ทุก 2 ชั่วโมง** 08:00–24:00 ไทย หมุน CEO→COO→CTO→CMO→CHRO (ข้ามได้ถ้า 2 ชม. ไม่มีกิจกรรมเลย)
- 13:00 ไทย CEO สรุปประจำวัน (รอบเดียวที่รันทุกวันเสมอ)
- 16:00 ไทย จ-ศ รอบวิจัย (หมุนตำแหน่ง) · อาทิตย์ 09:00 ไทย ทดสอบความสามารถโมเดล
- 03:00 ไทย งานบ้าน: กลั่นความจำ + สำรอง "สมอง" ไป KV/R2 + เก็บ DB

## GitHub secrets ที่ต้องมี (สำหรับ deploy Worker อัตโนมัติ)
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` — secrets ของ Worker (GROQ_API_KEY ฯลฯ) ไม่อยู่ใน repo และคงอยู่ข้าม deploy (`keep_vars`)

## Render (gateway)
Docker, `rootDir: gateway` — ดู `render.yaml` · env: `WORKER_BASE`, `INTERNAL_SECRET` (ต้องตรงกับ secret ของ Worker), `DISCORD_BOT_TOKEN` (ไม่ตั้ง = ขอผ่าน `/internal/bootstrap`)

## KV (Cloudflare ฟรี) — `ordiverith-memory`
แคชสถานะเซิร์ฟเวอร์ 5 นาที: gateway บน Render หลับ (free tier) ก็ยังทำคำสั่งลบช่องได้เร็ว โดยไม่ต้องปลุกเซิร์ฟเวอร์ · ใช้เก็บ backup "สมอง" รายคืน (คีย์ `brain-backup:*`) · เปิดใช้ R2 ทีหลังได้โดยเพิ่ม binding `BACKUP` ให้ Worker
