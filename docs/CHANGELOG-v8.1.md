# v8.1 — Direct Control + Token Diet (24 ธ.ค. 2026)

> ผลการวิจัยระบบ (รายงาน 7 บท + แผนผัง Mermaid 6 ชุด) → ลงมือตามข้อเสนอแนะบท 7.2 โดยตรง

## สิ่งที่พบก่อนลงมือ (ตรวจสด 24 ธ.ค.)
- **Split-brain deploy จริง**: Gateway (Render) รัน v8 อยู่ แต่ Worker (Cloudflare) ยังเป็น v7.2 —
  สคริปต์ deploy เดิมชี้โฟลเดอร์ผิด (`analysis/repo` = v7.2) ทั้งที่โค้ด v8 อยู่ใน `ordiverith-v8/`
  → v8 worker ไม่เคยขึ้น production และไม่เคยถูก push ขึ้น repo นี้
- **Groq 403 Forbidden** ตั้งแต่ ~11:00 UTC 24 ธ.ค. (ไม่ใช่ 429/โควตา — key ถูกปฏิเสธทั้ง 2 ตัวพร้อมกัน)
  ระบบยังตอบได้ทุกงานผ่าน fallback gemini-2.0-flash / workers-ai llama-3.3-70b

## v8 "Direct Control" (ของเดิมที่ครบแล้วใน deployment นี้)
- `discord_api` เครื่องมือสากล: AI เรียก Discord REST ได้ทุก endpoint ที่บอทมีสิทธิ์ (มีบัญชีดำ action ถอนยาก)
- `dm_user`: ส่ง DM หาสมาชิก/owner ได้โดยตรง
- `delegate` ทำทันที: งานลูกถูกประมวลผล inline ในรอบเดียว ไม่รอ cron
- คำสั่งตรงจาก owner ข้ามด่านชื่อกำกวม/โควตาถี่ (ยังตรวจชื่อซ้ำเสมอ)
- งานสนทนาเก็บสรุปสั้นลง result (แก้ "เสร็จแต่ result ว่าง") + `/briefing` แสดงผล

## v8.1 "Token Diet" (ใหม่วันนี้ ตามงานวิจัยบท 7.2 ขั้นที่ 2+5)
1. **Prompt แยกส่วนถาวร/ผันแปร เพื่อใช้ Groq prompt cache** (gpt-oss รองรับอัตโนมัติ
   และ **cached tokens ไม่นับเข้าโควตา TPM/TPD** ตามเอกสาร Groq):
   - `system` เหลือเฉพาะ persona + กติกา → prefix เหมือนเป๊ะทุกครั้งต่อ (ตำแหน่ง, เซ็ตเครื่องมือ)
   - เวลาปัจจุบัน + ความจำ + งาน ย้ายไปข้อความแรกของ user (`[บริบทของรอบนี้]`)
   - ค่าโง่ ~5,300 token/call จะกลายเป็น cached (ฟรี) หลัง call แรกของแต่ละ variant
     → เพิ่มความจุต่อวันราว 4-6 เท่าโดยไม่เสียค่าใช้จ่าย
2. **บันทึก cached_tokens + สาเหตุ error ลง agent_audit**
   (`result` = `tokens=N cached=M` / `error 429 ra=600s rem=0 ...`)
   → วัดผลแคชและวินิจฉัยโควตาได้จาก audit โดยตรง
3. **ปิดช่อง "done หลอก"**: โมเดลไม่ยอมสรุปคำตอบเมื่องบขั้นตอนหมด →
   คำตอบที่โพสต์ต้องบอกตรงๆ ว่าเป็น "บันทึกการลงมือดิบ" ไม่ปลอมเป็นคำตอบของโมเดล
4. **งบ /internal/task 25s → 45s** ตามดีไซน์ v8 (gateway รอ 90s) รองรับ delegate inline

## การตรวจรับสด (24 ธ.ค. 12:2x UTC)
- deploy แล้ว bindings ครบทั้ง 13 (Groq×2, AI, KV, Supabase, Discord, secret ภายใน)
- งานทดสอบผ่าน /internal/task เสร็จครบทุกงาน (#208–#215) คำตอบถูกต้อง ภาษาไทย ตอบไว
- ชุดทดสอบ unit ผ่าน 87/87 (v6/v7/v8 เดิม + v8.1 ใหม่ 3 เคส)
- **รอยืนยัน**: cached_tokens > 0 จะปรากฏใน audit เองเมื่อ Groq เลิก 403
  (ตอนนี้ทุก call โดน 403 ทั้ง 2 key — ระบบวิ่งด้วย fallback ได้ปกติ)

## งานถัดไป
- [ ] ตรวจ Groq: เข้า console.groq.com ดูว่า key ยัง active ไหม / สร้าง key ใหม่
      (ถ้าเป็นการบล็อก IP ของ Cloudflare — พิจารณา proxy ผ่าน gateway บน Render)
- [ ] รัน workflow `sync-worker-from-cloudflare` เพื่อดึง `worker/src` v8.1 เข้า repo นี้
      (ต้องมี secret `CLOUDFLARE_API_TOKEN` ใน Actions)
- [ ] วัด cached_tokens จริงหลัง Groq กลับมา แล้วเทียบ tokens/วัน ก่อน-หลัง v8.1
