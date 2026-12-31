# CHANGELOG v19 — Model Router + ความจำ 4 ชั้น + รากฐาน TypeScript

วันที่: 28 ธันวาคม 2026 · สถานะ: เฟส 1 (Router), เฟส 3 (progress note), เฟส 4 (ความจำ 4 ชั้น), เฟส 5 (ราก TS) ตามแผน v19

## สิ่งที่ทำในรอบนี้
- **Model Router (เฟส 1):** เพิ่ม adapter ของ Mistral และ Gemini (OpenAI-compatible) พร้อม budget/cooldown; เพิ่ม `src/ops/router.js` เป็นนโยบายเลือกผู้ให้บริการตามประเภทงาน (ผู้ใช้/อัตโนมัติ) และความเป็นส่วนตัวของข้อมูล; `/status` แสดงเส้นทางจริง
- **Chat cache:** `chatModel` ใช้แคช exact-hash ใน KV 1 ชั่วโมง ลดการเรียกซ้ำของงานแผน/สรุป
- **ความจำ 4 ชั้น (เฟส 4):** `rememberTier` แยก episodic/semantic/procedural ผ่าน RPC เดิม (ไม่ต้องแก้ฐานข้อมูล); `recall` กรองตาม kind ได้; system prompt มีบล็อก procedural memory แยกจากข้อเท็จจริง
- **Progress note (เฟส 3):** session ตามแผนเขียนความคืบหน้า (`plan_progress_<date>`) ให้ session ถัดไป และบันทึกผลเป็น procedural memory
- **TypeScript (เฟส 5 ส่วนราก):** เพิ่ม `tsconfig.json` (strict), `src/types/core.ts` และสคริปต์ `npm run typecheck` — พร้อมสำหรับการย้ายโมดูลทีละส่วน
- **งบโควตา:** เพิ่มงบของ gemini/mistral (ค่าเริ่มต้น 300 request/วัน) และการจำแนกผู้ให้บริการใน ledger

## สิ่งที่ยังไม่ได้ทำ (ตามแผน v19)
- Event bus ด้วย Cloudflare Queues + Workflows (เฟส 2) — ยังใช้ DO alarm + DB ตามเดิม
- การย้ายโค้ดทั้งหมดไป TypeScript (ต้องทีละโมดูลพร้อม contract tests)
- ตารางความจำแยกชั้น (ใช้ RPC/kind เดิมไปก่อน เพราะยังไม่มีสิทธิ์ DDL)

## หมายเหตุ
- Gemini/Mistral จะเริ่มทำงานเมื่อเจ้าของระบบใส่ key (`/setconfig gemini_api_key`, `/setconfig mistral_api_key` หรือ secret)
- ข้อมูลอ่อนไหวจะไม่ถูกส่งไปชั้นที่อาจใช้ข้อมูลฝึกโมเดล (ตาม `PRIVACY_SAFE` ใน router)

## v19.1–v19.2 (ต่อเนื่อง)
- **Event queue:** สร้าง Cloudflare Queue `task-events` + producer/consumer; งานที่ถูกเลื่อน (โควตา) ถูกส่งเข้าคิวพร้อม delay ให้ประมวลผลซ้ำได้แบบ durable แม้ DO หลับ (ปลอดภัยเพราะ processTask ล็อกงาน)
- **Kind-aware chat routing:** `chatModel` รับ `kind` — งานอัตโนมัติ (แผนงาน) เริ่มที่ชั้นฟรีที่มีความจุมากก่อน Groq; งานผู้ใช้เริ่มที่ Groq/Workers AI เพื่อความเร็ว
- **Tick budget skip:** ถ้างบงานอัตโนมัติวันนี้หมด tick จะไม่คว้างานอัตโนมัติมาลองทีละงาน (งานผู้ใช้ยังผ่าน)
- **แยกงบ user/auto:** ledger บันทึก `auto`/`user` แยกกัน; งานอัตโนมัติถูกคุมด้วยงบของตัวเองเท่านั้น (เดิมนับรวมทำให้ผู้ใช้กินงบอัตโนมัติ)
- **ด่าน grounding ของแผน:** กรองแผนจาก AI ที่ไม่อ้างถึงโครงการ/งานระบบจริง (พบ hallucination ในแผน shadow วันแรก) — ถ้าไม่ผ่านใช้แผนสำรอง
- **Contract tests:** เพิ่มชุดทดสอบข้อตกลง Worker↔Gateway↔Scheduler (17 ข้อ)

## v19.3 — แก้ root cause งานค้างข้ามวัน + TS เฟสแรก + Workflows
- **Root cause จริงของงานอัตโนมัติค้าง:** `ctx.waitUntil` ของ tick ถูกฆ่าที่ ~30 วินาทีหลังตอบ response → งาน tool-loop (45–60 วิ) ตายกลางทางและรีสตาร์ตใหม่ทุก tick ไม่มีวันจบ
- **แก้ด้วย Queue:** งานอัตโนมัติทั้งหมด (รอบตรวจ/แผน/งานเลื่อน) ส่งเป็นข้อความ `task.run` เข้า `task-events` — consumer มีเวลาถึง 15 นาที/batch (fallback รัน inline ถ้าไม่มี queue)
- **Plan session ผ่าน queue:** สร้างงาน → ส่งคิว → consumer ประมวลผล 90 วิ → ปิดสถานะ session อัตโนมัติ + เก็บกวาด session ที่ค้าง running เกิน 30 นาที
- **TypeScript เฟสแรก:** ชั้น data (store/text/textnorm/signature) + ops (quota/wake/router/clock/flows) เป็น TS strict ครบ + `Env` types + `npm run typecheck` บังคับใน CI
- **Workflows:** `maintenance-flow` (กลั่นความจำ + สำรองสมองกลางคืน) รันแบบ resume ได้ — ตายกลางทางทำต่อเอง (fallback รันตรงเหมือนเดิม)
- **เปิดใช้จริง:** `autonomy_mode=plan` + แผนวันนี้ถูกสร้างโดย AI ผ่านด่าน grounding (อ้างโครงการจริง #2/#3)
- **ทดสอบ:** 18 ชุด + contract tests ผ่านครบ · typecheck ผ่าน · deploy production แล้ว

## v19.4 — แก้ 2 ปัญหาจากช่อง ai-staff (30 ธ.ค. 2026)
ที่มา: ตรวจข้อความจริงในช่อง ai-staff ตั้งแต่ 30 ธ.ค. + ตรวจ `agent_tasks`/`agent_audit` ย้อนหลัง
- **"จัดการสิทธิ์ช่องไม่เคยทำได้เลย" (งาน #406/#407):** owner สั่ง "จัดการสิทธิ์ให้เหมือนช่อง ai-staff" สองครั้ง ล้มทั้งคู่
  - สาเหตุ: (1) ไม่มีเครื่องมือจัดการสิทธิ์เลย (2) AI เรียก `discord_api` ตามคำอธิบายเดิม แต่ `{id}` ไม่ถูกแทน และ `allow/deny` ต้องเป็น bitfield ไม่ใช่ชื่อสิทธิ์ → Discord ตอบ 400/404 ทุกครั้ง
  - แก้: เพิ่ม `discord_set_permissions` (รับ `copy_from` หรือ `overwrites` แบบชื่อ role/ชื่อสิทธิ์ → แปลง bitfield เอง, กันบอทล็อกตัวเองออกจากช่อง) + `discord_api` แปลง `permission_overwrites`/`allow`/`deny` ให้เอง และบอกชัดถ้า path ยังมี placeholder
  - ทำคำขอเดิมให้จริงแล้ว: คัดลอกสิทธิ์ `ai-staff` → `staff` (ส่วนตัวเหมือนกัน: @everyone ห้ามดู, owner+บอท ดู/พิมพ์ได้)
- **"บอทจับข้อความตอบกลับของตัวเองแล้วทำซ้ำ":** history ของงานใหม่มีข้อความสถานะของบอท ("กำลังทำอยู่", "ยังอยู่ในคิว", "ยังไม่สำเร็จภายใน 60 นาที", ไดเจสต์) ปน 8–10 รายการ โมเดลเข้าใจเป็นคำสั่ง/ผลที่ต้องทำต่อ
  - แก้: โมดูล `data/context-filter.ts` ตัดเสียงรบกวนของบอท + ตัดข้อความซ้ำเป๊ะ ก่อนสร้าง history (ใช้ทั้ง Worker และ gateway; เก็บคำตอบจริงของบอทไว้ให้คุยต่อได้)
- **งานค้าง 60 นาที:** queue consumer เดิม ack แล้วจบแม้งานยังไม่เสร็จ (งบ 90 วิหมดกลางทาง) ต้องรอ cron รอบถัดไป → เพิ่มการส่งกลับคิวเองแบบถอยหลัง 1→3→10 นาที (สูงสุด 3 ครั้ง) ไม่ซ้ำกรณีรอโควตา/รอเพื่อนร่วมทีม
- **บั๊กทับ history:** เดิม `PATCH history = [status_message_id=...]` ก้อนเดียว ทำให้บทสนทนาเดิมหาย — แก้เป็นเติมหน้า history เดิม
- **ผลลัพธ์เสื่อน:** งาน #403 โมเดลพิมพ์ "สวั่ง... ... ..." ยาว 1,500+ ตัวอักษร → เพิ่มด่านตรวจผลลัพธ์เสื่อนใน `guardOut` (แทนด้วยข้อความแจ้งผู้ใช้)
- **เก็บกวาด:** ปิดการ์ดทดสอบเก่า #4/#6 (รออนุมัติเหลือ 0) · ทดสอบ 19 ชุดผ่านครบ · typecheck ผ่าน
- **โมเดลไม่ตายทั้งยวด (พบจาก E2E งาน #417):** llama-3.3-70b ตอบ `5006 oneOf` ทุกครั้งเมื่อส่ง `messages`+`tools` (ไม่รองรับ tool-calling) — เดิมถูกนับเป็น fail-streak ของ workers-ai จนพักทั้ง provider 60 วิ ทั้งที่ gpt-oss-120b ยังใช้ได้ → ทำเครื่องหมาย "โมเดลนี้ไม่รองรับ tool" แล้วข้ามไปโมเดลถัดไปทันที (ไม่นับ fail-streak)
- **แก้ typo ใน `workersAIProvider`:** `odel?.workersAi` → อ่านค่า `model.workersAi` ให้ถูก (เดิม override ต่อโมเดลไม่เคยทำงาน)
- **ย้าย `discord_set_permissions` เข้า core schema:** E2E จริง (งาน #418) พบว่าโมเดลยังเดาผ่าน `discord_api` เพราะเครื่องมือใหม่ไม่อยู่ในชุดที่ส่งเป็น schema (core) — เพิ่มแล้ว และปรับคำอธิบาย `discord_api` ให้ชี้ไปที่เครื่องมือใหม่
- **กันโพสต์ซ้ำในช่องผู้ใช้:** E2E และ audit 30 ธ.ค. พบบอททัก "สวัสดี" สองรอบ (โมเดลเรียก `discord_send_message` เอง แล้วระบบก็ส่งคำตอบสุดท้ายอีกรอบ) → เครื่องมือข้ามการส่งเมื่อช่องเป้าหมายคือช่องที่ผู้ใช้รอคำตอบ และเพิ่มกฎใน system prompt
- **เก็บกวาดงานอัตโนมัติเก่า:** งาน plan/hb/daily/weekly_plan ที่เกิน 48 ชม. และไม่เคยเริ่ม (steps=0) ถูกปิดอัตโนมัติ — แก้ "/status งานค้าง: 20" ที่ค้างมา 2 วันและแย่งงบโควตาของแผนปัจจุบัน (ไม่แตะงานผู้ใช้/delegate/initiative)
