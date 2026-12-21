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

## v6 (20 ธ.ค. 2026 เย็น) — หน้าต่างอินเทอร์แอคทีฟ + ที่ประชุม + เลิกเก็บบทสนทนา
tามคำสั่ง owner หลังทดสอบของจริง (ภาพตัวอย่าง: การ์ดยืนยันตัวตนของ Synapse vs ข้อความเปล่า "CEO → owner: ..."):

1. **หน้าต่างอินเทอร์แอคทีฟครบวงจร** (`components.js`)
   - การ์ด embed สี + ปุ่ม (เขียว อนุมัติ / แดง ยกเลิก) + select menu พร้อมใช้ — ทุกการ์ดภาษาไทย
   - **ล็อคปุ่มทันทีหลังกด**: ตอบ type 7 (UPDATE_MESSAGE) พร้อมปุ่ม disabled ก่อนลงมือ แล้วอัปเดตผลลัพธ์จริงที่การ์ดเดิม
   - ปุ่มรับได้ 2 เส้นทาง: Interactions Endpoint URL ชี้ที่ Worker (ยิงตรง) หรือ Gateway รับ `INTERACTION_CREATE` แล้ว POST ต่อที่ `/internal/interaction` (Worker ตอบ Discord ผ่าน REST callback) — ตั้งค่าแบบไหนปุ่มก็ทำงาน
2. **สมาชิกของานเสี่ยงสูง = หน้าต่างยืนยัน ไม่ใช่คำปฏิเสธ/ข้อความเปล่า** — เครื่องมือ high-risk มองเห็นได้แม้ไม่ trusted แต่ `execTool` เปลี่ยนเป็น `createPending` เสมอ (พร้อมชื่อผู้ร้องขอบนการ์ด) · `submit_request` เลิกลูปตาย (ส่งทบทวนแบบ source=delegate)
3. **เลิกเก็บบทสนทนา/คำตอบ**: ตัด `logEpisode` + การฉีด episode กลับเข้า prompt (ต้นเหตุตอบซ้ำเป๊ะ) · `agent_tasks.result/history` ไม่เก็บคำตอบสนทนา (เก็บเฉพาะบันทึกการลงมือ) · บริบทต่อเนื่อง = ข้อความจริงในช่อง (gateway ดึง 12 ข้อความล่าสุดส่งมากับทุกงาน) · migration 0007 ล้างของเก่า (owner รันหลังทบทวน)
4. **เลิกแทรก mentionLine**: คำตอบ AI เป็นคำพูดของ AI ล้วนๆ
5. **ที่ประชุม** (`meetings.js` + migration 0006): call_meeting → ถามความเห็น 5 ตำแหน่ง → เสียงข้างมาก (≥3) → การ์ดผล → action เสี่ยงสูงไปหน้าต่างยืนยัน owner · ทำงานผ่านคิวงาน source='meeting' (ไม่บล็อคบทสนทนา)
6. **แดชบอร์ดพื้นฐาน** (`dashboard.js`): GET / HTML ไทย รีเฟรช 15 วิ มี DASH_KEY เก็บกันคนนอก
7. **ภาษาไทยทั้งระบบ**: prompt บังคับไทย · แม่แบบระบบไทยหมด · notify_owner ห้ามใช้ขออนุมัติ (เพราะระบบส่งการ์ดเอง)
8. **ทุกกิจกรรมต้องมีแผน**: guardCreateEvent ตรวจหาโน้ตแผน/ญัตติที่พูดถึงกิจกรรม ถ้าไม่มี = ปฏิเสธพร้อมบอกวิธีจดแผน

## v7 (21 ธ.ค. 2026) — บริษัทขับเคลื่อนตัวเอง (initiatives pipeline)

> ปรัชญา owner: "บริษัทไม่ควรรอให้มีงานถึงทำงาน — ระบบต้องขับเคลื่อนตัวเองจริง"

1. **ระบบโครงการ** (`initiatives.js` + migration 0008 ตาราง `agent_initiatives`): เสนอ (proposed) → CEO อนุมัติ (active) → รายงานความคืบหน้า → ปิด (done/dropped) บังคับมีสรุปผล
   - `propose_initiative`: ทุกตำแหน่ง — กันสแปม 3/วัน/ตำแหน่ง + ห้ามชื่อซ้ำที่ยังไม่จบ + งานย่อยสูงสุด 8 ชิ้น (parse 'ตำแหน่ง: งาน' ต่อบรรทัด)
   - **Kick-off deterministic**: `initiative_update status=active` → ระบบสร้าง `agent_tasks` (source='initiative') จากงานย่อย 'todo' ทันที — ไม่ผ่านโมเดล ไม่พลาดจังหวะ
   - งานย่อยแต่ละชิ้นสั่งใน goal ให้ AI รายงานกลับ (`initiative_update task_index/task_status`) เมื่อเสร็จ/ติดขัด — สถานะงานย่อยเก็บใน `tasks` jsonb เป็นแหล่งความจริงเดียว
2. **เอาการรอออกจากระบบ**: ลบ activityAware (เดิมเงียบ 2 ชม. = ข้ามรอบตรวจ) — ทุกรอบตรวจเริ่มจาก `initiative_list` เพื่อทำงานโครงการของตัวเองต่อ · โครงการ active นิ่ง >3 วัน → `pushStaleInitiatives` สร้างงานเตือนเจ้าของเองทุก 24 ชม.
3. **วงจรรายสัปดาห์** (heartbeat `days` ใหม่): จันทร์ 02:00 UTC (09:00 ไทย) CEO ประชุมวางแผน (อนุมัติโครงการ + kick-off) · ศุกร์ 10:00 UTC (17:00 ไทย) CEO สรุปผลรายสัปดาห์ · สรุปประจำวัน 13:00 รวมความคืบหน้าโครงการ
4. **มองเห็นได้**: `/initiatives` (commands v5) · แดชบอร์ดมีส่วนโครงการ + การ์ด "โครงการเดินหน้า"
5. **การอนุมัติยังเหมือนเดิมทุกอย่าง**: โครงการเป็นแค่ "การวางแผนและมอบงาน" — เมื่องานย่อยเสี่ยงสูง (สร้าง/ลบ ฯลฯ) ก็ยังต้องผ่านหน้าต่างยืนยัน owner เหมือนกติกา v6
