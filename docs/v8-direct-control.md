# v8 — Direct Control Architecture (AI = the Bot)

วันที่: 22 ธ.ค. 2026 · ยอดรวมงาน: ปรับสถาปัตยกรรมจาก "cron + คิวงาน" → "ควบคุมบอทโดยตรง + ขับเคลื่อนด้วยเหตุการณ์"

## 1. หลักฐานจากข้อมูลจริง (Supabase agent_tasks 181 แถว / agent_audit 299 แถว)

### 1.1 การส่งต่อข้อความระหว่าง AI ไม่ลงมือจริง — "จบงานปลอม"
เหตุการณ์ 21 ธ.ค. 05:32 — owner สั่ง CEO: "บอก CTO ให้ส่งข้อความส่วนตัวมาหาฉัน"
1. CEO เรียก `message_colleague` → ระบบตอบว่า "ส่งแล้ว (เขาจะได้รับในรอบถัดไป)" — คือรอ cron ถัดไป (≤5 นาที)
2. cron ปลุก CTO — แต่ goal ที่ระบบเขียนให้ CTO ระบุไว้ตรงๆ ว่า *"อ่านแล้วตอบรับสั้นๆ ... ถ้าไม่มีอะไรต้องทำ ตอบว่า NOOP"*
3. CTO ตอบข้อความเปล่าว่า "รับทราบครับ จะส่งคำขอให้ Owner อนุมัติ" → **ไม่ได้เรียกเครื่องมือใดเลย** (audit ยืนยัน: ไม่มี discord_* call ช่วงเวลานั้น)
4. งานถูก mark `done` — ผู้ใช้ไม่เคยได้รับ DM (owner: "ยังไม่มีใครส่งข้อความมาหาฉัน")
→ **ต้นตอ**: `message_colleague` ถูกออกแบบให้ผู้รับ "ตอบรับ" ไม่ใช่ "ลงมือ" + ผู้รับถูกปลุกด้วย cron ไม่ใช่ทันที

### 1.2 คำสั่งของ owner โดน guardrails ขวาง
21 ธ.ค. 05:57 — owner ขอสร้างช่อง "staff" (ช่อง staff เพิ่งถูกลบไปตามคำสั่งก่อนหน้า)
- guard.js บล็อก: `normalizeName("staff").length (6) < MIN_EVENT_NAME_LEN (8)` → "ชื่อกำกวมเกินไป"
- owner พูด "OK จัดการเลย" ก็ยังโดนบล็อกอีกครั้ง (guard ไม่มีทาง bypass สำหรับ owner เลย — มีแค่ `fromQueue` หลังกดปุ่มอนุมัติ)
- กฎที่ล้วนบล็อก owner โดยไม่จำเป็น: cooldown 45 นาที, LAZY_NAME regex (บล็อกคำว่า ทดสอบ/test/ชั่วคราว), ความยาวชื่อ ≥ 8, ชื่อคล้ายช่องเดิม, event ต้องมี description ≥ 20 ตัวอักษร + ต้องมี "แผน" จดไว้ก่อน

### 1.3 ทุกอย่างถูกนับเป็น "งาน"
- "สวัสดี", "อนุมัติ", "คืออะไร" — ทุกข้อความกลายเป็นแถวใน `agent_tasks` พร้อม status/locked_until/attempts แบบคิวงานเต็มรูปแบบ
- การสนทนาธรรมดากับระบบบริหารจึงมี "เลขงาน", "สถานะคิว", "รอบถัดไป" ปนออกมาในคำตอบ

### 1.4 เส้นทางข้ามฝ่ายไม่เรียลไทม์
- cron `*/5` ประมวลผลงาน open ได้ **สูงสุด 3 งานต่อรอบ** และเรียง `order=source.desc` ให้ `colleague` อยู่ท้ายสุด → ข้อความข้ามฝ่ายอดตัวเมื่อยุ่ง
- `message_colleague` ไม่มีการ run ผู้รับแบบ inline (มีเฉพาะ ask_colleague/delegate ใน v6.5 และก็มี fallback "พัก 10 นาที")

### 1.5 ความสามารถ Discord แคบมาก
- มีเพียง 14 เครื่องมือ discord_* (overview/list/send/create/edit channel/create role/assign/timeout/event/invite/delete channel/delete role/kick/ban)
- ไม่มีเลย: permission overwrites, ลบ/แก้ข้อความ, DM สมาชิก, แก้ role, ลบ role ออกจากคน, nickname, emoji, webhook, thread, pin, reaction, ดึงข้อความเก่า, unban, audit log, แก้หน้าตาเซิร์ฟเวอร์
- audit log ยืนยัน: ใน 299 เหตุการณ์ มีแค่ 24 discord calls และเกือบทั้งหมดเป็น `discord_overview` (อ่านอย่างเดียว)

## 2. สถาปัตยกรรมใหม่ v8

### หลักการ
1. **AI คือบอท** — เครื่องมือใหม่ `discord_api(method, path, body)` เรียก Discord REST โดยตรงทุก endpoint ที่บอทมีสิทธิ์ (ผ่าน `dc()` ที่ใช้ bot token อยู่แล้ว) บอททำอะไรได้ AI ทำได้ทั้งหมด — permission overwrites, ลบ/แก้ข้อความ, DM, role, emoji, webhook, event, ฯลฯ เครื่องมือสำเร็จรูปเดิม 14 ตัวยังอยู่เพื่อความสะดวก/ประหยัด token
2. **เรียลไทม์ ไม่ผ่าน cron** — `message_colleague` / `ask_colleague` / `delegate` ส่งแล้ว **run ผู้รับทันทีแบบ inline** (nested processTask แชร์เวลากับผู้ส่ง) แล้วคืน "ผลที่ผู้รับลงมือจริง" กลับมาใน tool result ของผู้ส่ง ไม่มี "รอบถัดไป" อีกต่อไป (cron เหลือไว้เป็น safety net สำหรับงานที่ crash ค้าง + งานตารางเวลา)
3. **เลิกนับเป็นงาน** — แถวใน `agent_tasks` กลายเป็น audit log (เขียนหลังจบ หรือปิดทันทีหลังประมวลผลเสร็จ) ไม่มีภาษา "คิว/งาน/รอบถัดไป" ในคำตอบอีก การคุยเล่นก็แค่คุย ระบบไม่ติดฉลาก
4. **owner = อิสระเต็มที่** — คำสั่งตรงจาก owner ผ่าน guardrails ทั้งหมด (cooldown/ชื่อกำกวม/ความยาว/ซ้ำ/แผน) และเครื่องมือเสี่ยงสูงลงมือทันที
5. **AI ริเริ่มเองก็ลงมือได้** — เครื่องมือเสี่ยงสูงที่ AI ริเริ่มเอง (รอบตรวจ/งานโครงการ/งานที่ถูกมอบ) ลงมือทันทีเช่นกัน เหลือ "หน้าต่างยืนยัน" เฉพาะคำขอจาก**สมาชิกทั่วไป**เท่านั้น
6. **กันพังถาวร 3 ข้อ (บล็อกทุกกรณี)** — ห้ามแบน/เตะตัวบอทเอง, ห้ามแบน/เตะ owner, ห้ามลบหรือออกจาก guild — นอกนั้นไม่จำกัด

### การเปลี่ยนแปลงไฟล์
| ไฟล์ | การเปลี่ยนแปลง |
|---|---|
| `worker/src/tools.js` | +`discord_api` สากล; เขียนใหม่ `message_colleague`/`ask_colleague`/`delegate` เป็น inline delivery; ตัดโควตา 6/ชม. → กันลูป 8/ชม./คู่; +`assertNotProtected` กันทำลายตัวเอง |
| `worker/src/agent.js` | CHAT_RULES: ภาษาใหม่ (ส่งถึง+ลงมือทันที, discord_api คือมือของบอท); waiting เหลือเฉพาะ fallback |
| `worker/src/guard.js` | guardCreateChannel/Event ข้ามเมื่อ `opts.direct` (คำสั่ง owner) |
| `worker/src/tools.js execTool` | risk-high: owner-direct **หรือ** trusted (ทุก source ยกเว้น member) → ลงมือทันที; เหลือการ์ดยืนยันเฉพาะสมาชิก |
| `worker/src/autonomy.js` | safety net sweep 3 → 10 งาน/รอบ |
| `worker/src/prompts.js` | COMMON: อิสระเต็มที่ + discord_api + inter-agent ทันที; ตัดภาษา "จะถูกระบบปฏิเสธ" |
| `worker/src/index.js` | budget /internal/task 25s → 45s |
| `worker/src/outguard.js` | +discord_api ใน TOOL_TH |
| `gateway/src/index.js` | timeout 40s → 90s; ข้อความ fallback ไม่พูดเรื่องคิว |
| `gateway/src/exec.js` | +op `rest` (passthrough Discord REST สำหรับ batch) |
| `worker/test/v8.test.mjs` | เทส unit ใหม่ (self-preservation, goal ผู้รับ, schema) |

### เส้นทางข้อมูลหลัง v8
```
Discord WS ──► Gateway (Render, ตื่นตลอด) ──► Worker /internal/task
                                                    │
                                          runChat (sync, ≤45s)
                                                    │ tool call
                                    ┌───────────────┼──────────────────┐
                            discord_api / เครื่องมือสำเร็จรูป    message_colleague /
                                    │                        ask_colleague / delegate
                                    ▼                              │ (inline ทันที)
                            Discord REST ◄──────────────────────────┘ (run ผู้รับ nested,
                                                                     คืนผลให้ผู้ส่งในคราวเดียว)
cron */5 → เหลือ: safety net งานค้าง + ตารางเวลา (ประชุม/สรุป/วิจัย/ความจำ)
```

### สิ่งที่ตั้งใจไม่แก้ (คงตามเดิม)
- การ์ดยืนยันสำหรับคำขอจากสมาชิกทั่วไป (งานเสี่ยงสูง) — ป้องกันคนนอกใช้ AI ทำลายเซิร์ฟเวอร์ ถ้า owner ต้องการปลดด้วย บอกได้เลย
- โครงสร้าง 5 ตำแหน่ง + ประชุม + โครงการ (initiatives) — เป็น "บริบทองค์กร" ไม่ใช่ "คิวงาน"
- ตาราง agent_tasks (ใช้เป็น audit log ต่อ — ไม่เปลี่ยนชื่อเพื่อไม่ต้อง migration)
