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
cd worker  && npm test      # ทดสอบ engine + ระบบความจำ (Thai scoring) ด้วย fetch จำลอง
cd worker  && npm run check # ตรวจ syntax ทุกไฟล์
```

## ระบบความจำ (ใหม่ 20 ธ.ค. 2026)
3 ชั้น: **episode** (บทสนทนาย่อ 72 ชม.) → **semantic** (ความจำกลาง/ส่วนตัวตำแหน่ง/รายบุคคล) → **distill** (กลั่นเป็นข้อเท็จจริงทุกคืน 03:00 ไทย) — รายละเอียดใน `docs/MEMORY.md`
AI ทุกตำแหน่งได้ความจำที่เกี่ยวข้อง + บทสนทนาล่าสุดยัดเข้า prompt ทุกงานอัตโนมัติ

## ตารางปลุก (ออกแบบใหม่ — กลางวันเวลาไทย)
- cron ทุก 5 นาที: ประมวลผลงานค้าง/คิวเสี่ยงสูง (ไม่เรียกโมเดลถ้าไม่มีงาน)
- 13:00 ไทย CEO สรุปประจำวัน · 08:00/20:00 ไทย CEO รอบตรวจ (ข้ามถ้าไม่มีกิจกรรม)
- 14:00 ไทย CTO ตรวจระบบ · 11:00 ไทย CMO ไอเดีย · 17:00 ไทย CHRO ชุมชน
- 03:00 ไทย งานบ้าน: กลั่นความจำ + เก็บ DB

## GitHub secrets ที่ต้องมี (สำหรับ deploy Worker อัตโนมัติ)
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` — secrets ของ Worker (GROQ_API_KEY ฯลฯ) ไม่อยู่ใน repo และคงอยู่ข้าม deploy (`keep_vars`)

## Render (gateway)
Docker, `rootDir: gateway` — ดู `render.yaml` · env: `WORKER_BASE`, `INTERNAL_SECRET` (ต้องตรงกับ secret ของ Worker), `DISCORD_BOT_TOKEN` (ไม่ตั้ง = ขอผ่าน `/internal/bootstrap`)

## KV (Cloudflare ฟรี) — `ordiverith-memory`
แคชสถานะเซิร์ฟเวอร์ 5 นาที: gateway บน Render หลับ (free tier) ก็ยังทำคำสั่งลบช่องได้เร็ว โดยไม่ต้องปลุกเซิร์ฟเวอร์
