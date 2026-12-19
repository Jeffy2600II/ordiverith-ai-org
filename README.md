# ordiverith-ai-org

ระบบ AI C-Suite ของ ORDIVERITH: **Worker (สมอง)** บน Cloudflare + **Gateway (มือ/หู)** บน Render (Docker) + **Supabase** (ความจำ/คิวงาน/trace)

```
gateway/    Discord gateway + ตัวลงมือสั่ง Discord (Node 22, ไม่มี dependency, Docker)
worker/     Cloudflare Worker (src/ = โค้ดที่รันจริง, test/)  — engine v2 อยู่ใน src/v2.js
supabase/   migrations
docs/       สถาปัตยกรรมและขั้นตอนย้าย
```

## ทำงานประจำวัน
แตก `feature/xxx` → PR (CI รัน test + docker build) → merge `main` → Render build Docker ใหม่เอง · GitHub Actions deploy Worker (ต้องมี secrets ด้านล่าง)

```bash
cd gateway && npm test      # ทดสอบ rate-limit/retry/exec กับ Discord จำลอง
cd worker  && npm test      # ทดสอบ engine v2 (planner/executor) ด้วย fetch จำลอง
```

## เปิด/ปิด engine v2 (ย้อนกลับได้ทันที)
```sql
insert into agent_config(key,value) values ('engine','"v2"') on conflict (key) do update set value='"v2"';  -- เปิด
update agent_config set value='"v1"' where key='engine';                                                  -- ปิด (กลับ v1)
```
v2 ใช้กับงานที่ **owner สั่งตรง** เท่านั้น; ถ้า v2 ทำไม่ได้ (โมเดลล้ม/ไม่มีสถานะ) จะถอยกลับ v1 เอง ดูร่องรอยที่ตาราง `agent_trace`

## GitHub secrets ที่ต้องมี (สำหรับ deploy Worker อัตโนมัติ)
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` — secrets ของ Worker (GROQ_API_KEY ฯลฯ) ไม่อยู่ใน repo และคงอยู่ข้าม deploy (`keep_vars`)

## Render (gateway)
Docker, `rootDir: gateway` — ดู `render.yaml` · env: `WORKER_BASE`, `INTERNAL_SECRET` (ต้องตรงกับ secret ของ Worker), `DISCORD_BOT_TOKEN` (ไม่ตั้ง = ขอผ่าน `/internal/bootstrap`)
