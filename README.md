# ORDIVERITH AI C-Suite

ระบบทีมผู้บริหาร AI (CEO/COO/CTO/CMO/CHRO) สำหรับเซิร์ฟเวอร์ Discord Rowings Universe

- **Runtime:** Cloudflare Worker (`ordiverith-ai-csuite`) — Slash Commands + Cron Triggers ทุก 2 นาที (ไม่ใช้ Gateway)
- **Database:** Supabase (agent_tasks, agent_audit, agent_notes, agent_pending, ai_logs, team_actions, agent_config)
- **Models:** groq → gemini → Workers AI (`@cf/openai/gpt-oss-120b` → `llama-3.3-70b-fp8-fast` → `llama-3.1-8b`)
- **Deploy:** `bash scripts/deploy_worker.sh` (ใช้ `keep_bindings` เพื่อไม่ให้ secrets หาย)

## โมดูล
| ไฟล์ | หน้าที่ |
|---|---|
| index.js | จุดเข้ารับ interaction + cron |
| commands.js | นิยาม slash commands (/ask /briefing /status /actions /veto) |
| agent.js | agent loop (JSON tool-calling, ความจำ, history) |
| prompts.js | system prompt 5 ตำแหน่ง + กติกา grounding |
| models.js | model routing หลาย provider |
| tools.js | เครื่องมือทั้งหมด + คิวงานเสี่ยงสูง 20 นาที |
| autonomy.js | heartbeat ริเริ่มงานเอง (CEO/CTO/CMO/CHRO) |
| db.js / supabase.js | Supabase REST |
| dc.js / discord.js | Discord API |
| verify.js / util.js | signature verify + helpers |

## วิธีใช้ในเซิร์ฟเวอร์
- `/ask question:... role:ceo|coo|cto|cmo|chro` — ถาม/สั่งงานทีม
- `/briefing`, `/status` — สรุป/สถานะระบบ
- `/actions`, `/veto id:N` — คิวงานเสี่ยงสูง (owner เท่านั้น)
