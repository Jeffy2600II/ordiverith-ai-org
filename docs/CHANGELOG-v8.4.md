# CHANGELOG v8.4 (25 ธ.ค. 2026) — Cache Probe + Audit ครบทุก Provider + CI Gate

> ปิดของค้างทั้ง 4 ข้อจากรายงานรอบ 4 (ยกเว้นนำร่องโครงการซึ่งดำเนินการอยู่ในรอบนี้)

## สิ่งที่เพิ่ม/แก้

1. **`groqProbe` + endpoint `/internal/cache-probe`** — ทดสอบ prompt caching ของ Groq แบบแยกตัวแปรบนคีย์จริง: กลุ่ม A (system ยาว ~1,400 tok ไม่มี tools), กลุ่ม B (เหมือน A แต่มี tools 1 ตัว — เคสของระบบจริง), กลุ่ม C (system สั้น — กลุ่มควบคุมลบ ต่ำกว่าเกณฑ์แคช) อ่าน usage ดิบ + latency ทุก shot และบันทึกสรุปลง agent_audit
2. **recordUsage ครบทุก provider** — chatModel บันทึก audit ทั้งความสำเร็จ (พร้อมเวลา ms + ประมาณโทเคน) และความล้มของ gemini/workers-ai (เดิม fallback ทำงานเงียบไม่มีร่องรอยใน audit เลย — งาน 230-237 รอบก่อนไม่เห็นสถิติ)
3. **CI Gate**: workflow deploy-worker เพิ่มขั้นรันชุดทดสอบทั้งหมดก่อน deploy เสมอ — deploy ที่พังต้องตายที่ CI

## หลักฐานภายนอกที่ใช้ออกแบบ probe (ค้น 25 ธ.ค. 2026)

- GroqDocs: แคชอัตโนมัติบนโมเดลที่รองรับ, ความยาวขั้นต่ำ 128-1,024 token ตามโมเดล, อายุ ~2 ชม.
- GroqDocs: tool_choice ที่เปลี่ยน/รูปภาพ = ยกเลิกแคช (ของเรา tool_choice="auto" คงที่)
- litellm#16129: ผู้ใช้หลายรายเจอ cached_tokens=0 บนแฟมิลี่ gpt-oss แม้ prefix ซ้ำเป๊ะ (ปิดโดย stale bot ไม่มีคำตอบ)

## การตรวจรับ

- ชุดทดสอบ **110/110 ผ่าน** (105 เดิม + 5 ใหม่ v84.test.mjs)
- ผล probe จริงบน production: ดูรายงานรอบ 5 (สรุปไว้ใน CHANGELOG ท้ายรอบ)
