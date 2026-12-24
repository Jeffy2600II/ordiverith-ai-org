# CHANGELOG v8.2 (24 ธ.ค. 2026) — Sticky Key + Prompt-Cache Diet

> ต่อจาก v8.1 (Token Diet) — แก้รากที่สองของ "429 ตลอดเวลา" ที่ v8.1 ยังเหลืออยู่

## ปัญหาที่พบ (งานวิจัยรอบที่ 2, 24 ธ.ค.)

การไล่โควตา Groq ใน v8.1 แก้ "รอหน้าร้าน" (429 ra=50s) ได้จริง แต่ prompt cache ของ Groq ยังค้างเป็น 0 ตลอด 418 การเรียก เพราะ **การสลับคีย์ทุก call = สลับองค์กร Groq ทุก call** และ prompt cache ผูกกับองค์กร → prefix เดิม (persona + กติกา + tool schemas ~6,400 token) ไม่เคยถูกแคชเลย

หลักฐานจาก audit จริง (24 ธ.ค. 15:00): การเรียกเดียว gpt-oss-120b กิน 7,200 token; มัธยฐานต่อ call 6,387 token — static payload คือตัวการหลักของ TPM

## สิ่งที่แก้ใน v8.2

1. **Sticky key (โมเดล → คีย์)** — ยึดคีย์เดียวต่อโมเดลจนกว่าจะพัง (TTL 90 นาที อยู่ในอายุแคช Groq 2 ชม.) + persist ลง agent_config (groq_sticky_MODEL=k1:timestamp) ข้าม cold start ของ isolate
2. **วัดแคชจริง** — recordUsage บันทึก cached=M จาก usage.prompt_tokens_cache_read ของ Groq; เห็นแคชทำงานได้จาก audit โดยตรง
3. **สาเหตุตอนล้ม (why)** — แยก TPM/TPD/401 จากบรรทัด error ใน audit เลย (เช่น "429 ra=600s rem=0")
4. **ฝังสถานะโครงการลง goal (initiativesSnapshot)** — รอบตรวจ heartbeat ไม่สั่งให้โมเดลเรียก initiative_list เองอีก (เดิมเผาโควตา 43 ครั้งเพื่อคำตอบ "ไม่มีโครงการ" ที่ระบบรู้อยู่แล้วจาก DB)
5. **งบ cron 25s → 45s** — รองรับ delegate inline (ลูก 12s) + สรุปในรอบเดียว (gateway รอ 90s)
6. **แก้ result ว่าง** — งานสนทนา (owner/member) เก็บบทสรุปสั้น 2 บรรทัดลง result เสมอ; /briefing SELECT เพิ่ม result แสดงผลจริง

## การตรวจรับ

- ชุดทดสอบ 92/92 ผ่าน (worker+gateway, node --test) ก่อน deploy
- Deploy v8.2 เวลา 14:25 + observability redeploy 14:36 (24 ธ.ค.)
- พิสูจน์สด 7/7: งานทดสอบเลขคณิต v8.2-B ถึง -G (16+16 ... 13+13) ตอบถูกหมด + sticky key ทำงานจริงเห็นใน audit (key เดิมซ้ำต่อเนื่อง)
- ข้อจำกัดที่ยังเหลือ (รายงานไว้ตรง ๆ): ขณะนั้น cached ยัง 0 เพราะ static prompt (~6.4k) ใหญ่กว่า TPM 8k ของคีย์ฟรีบางคีย์ — แคชจะเริ่มทำงานเมื่อ prefix ซ้ำเต็มและคีย์มี TPM เพียงพอ (ดูหัวข้อถัดไป)

## งานวิจัยรอบที่ 3 (24 ธ.ค. หลังเที่ยง) — ปิดวงจร GitHub

- พบว่า auto-deploy ไม่เคยทำงาน: deploy-worker.yml มี branch filter พิมพ์พลาด + sync workflow มี template expression ใน comment ทำให้ GitHub ปฏิเสธ dispatch (422)
- แก้ sync workflow → รันสำเร็จเป็นครั้งแรก (run 3) → โค้ด v8.2 บน Cloudflare sync กลับ repo (8 ไฟล์, +223/-42)
- ทดสอบ deploy-worker แบบ workflow_dispatch → สำเร็จ (run 17) → worker HTTP 200 หลัง deploy จาก GitHub — **วงจร push→CI→deploy→sync ปิดครบทั้งสองทางเป็นครั้งแรก**

## ขั้นถัดไป (โจทย์เปิดสำหรับ v8.3)

- ลด static payload ต่อ call: ย่อ tool descriptions / ส่งเฉพาะ schema ที่จำเป็น / แชร์ COMMON กติกาเป็น prefix เดียวทั้งองค์กร (เป้าหมาย < 4k จาก 6.4k) — เพื่อให้ prompt cache คุ้มและกิน TPM น้อยลง
- พิจารณา prompt caching แบบชำระเงินของ provider อื่นถ้า TPM ฟรียังเป็นคอขวด
