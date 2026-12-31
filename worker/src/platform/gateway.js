// โค้ด gateway สำหรับเซิร์ฟเวอร์ Render (Node.js) — เก็บเป็น string เพื่อให้ Worker เสิร์ฟผ่าน /gateway.js
// Render ดาวน์โหลดไปรันตอนสตาร์ต ไม่ต้องมี git repo
// หน้าที่: เชื่อม Discord Gateway (WebSocket) ให้บอทออนไลน์ 24 ชม. + รับข้อความ mention ทันที
//          แล้วส่งต่อให้ Cloudflare Worker ประมวลผล (สมองอยู่ที่ Worker เหมือนเดิม)
export const GATEWAY_CODE = String.raw`
const http = require("http");
const crypto = require("crypto");

const INTERNAL_SECRET = process.env.INTERNAL_SECRET || "";
const PORT = process.env.PORT || 10000;

let WORKER_BASE = "";    // ที่อยู่ Cloudflare Worker (สมอง)
let BOOT = {};           // bot_token, app_id ฯลฯ จาก /internal/bootstrap

// ─── HTTP server (Render health check + ช่วยดึง bootstrap) ───
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, gateway: !!ws, sessionId: session_id ? "connected" : "none" }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(PORT, () => console.log("[gateway] http listening on", PORT));

async function fetchBootstrap() {
  if (!WORKER_BASE) return false;
  try {
    const r = await fetch(WORKER_BASE + "/internal/bootstrap", {
      headers: { "x-internal-secret": INTERNAL_SECRET },
    });
    if (!r.ok) throw new Error("bootstrap " + r.status);
    BOOT = await r.json();
    console.log("[gateway] bootstrap ok, bot_token:", BOOT.bot_token ? "present" : "MISSING");
    return !!BOOT.bot_token;
  } catch (e) {
    console.error("[gateway] bootstrap failed:", e.message);
    return false;
  }
}

async function callWorker(path, body) {
  const r = await fetch(WORKER_BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-secret": INTERNAL_SECRET },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("worker " + path + " -> " + r.status + " " + (await r.text()).slice(0, 200));
  return r.json();
}

// ─── Discord Gateway (raw WebSocket ไม่ใช้ไลบรารี — ลด dependency ให้เหลือน้อยสุด) ───
let ws = null;
let session_id = null;
let heartbeat_interval = null;
let last_seq = null;
let reconnect_delay = 1000;
const pending = new Set(); // message id ที่กำลังประมวลผล กันซ้ำ

// Node 22 มี WebSocket ในตัว (global) — ไม่ต้องติดตั้ง dependency ใด ๆ
const WS = { OPEN: 1 };
function connect() {
  console.log("[gateway] connecting to Discord wss://gateway.discord.gg");
  ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");

  function send(op, d) {
    if (ws && ws.readyState === WS.OPEN) ws.send(JSON.stringify({ op, d, ...(last_seq != null ? { s: last_seq } : {}) }));
  }

  ws.addEventListener("open", () => { console.log("[gateway] ws open"); reconnect_delay = 1000; });
  ws.addEventListener("close", (ev) => {
    console.log("[gateway] ws close", ev.code);
    clearInterval(heartbeat_interval);
    setTimeout(connect, reconnect_delay);
    reconnect_delay = Math.min(reconnect_delay * 2, 60000);
  });
  ws.addEventListener("error", (ev) => console.error("[gateway] ws error:", ev.message || ev.type));
  ws.addEventListener("message", async (ev) => {
    const payload = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
    const { t, op, d, s } = payload;
    if (s) last_seq = s;

    if (op === 10) { // Hello — รับ heartbeat interval แล้ว identify
      heartbeat_interval = setInterval(() => send(1, last_seq), d.heartbeat_interval);
      send(2, { // Identify
        token: "Bot " + BOOT.bot_token,
        intents: 33280, // GUILDS + GUILD_MESSAGES + MESSAGE_CONTENT
        properties: { os: "linux", browser: "ordiverith-gateway", device: "ordiverith-gateway" },
      });
    }
    if (op === 11) { /* heartbeat ack */ }
    if (op === 7) { console.log("[gateway] asked to reconnect"); return ws.close(); }
    if (t === "READY") { session_id = d.session_id; console.log("[gateway] READY as", d.user?.username); return; }
    if (op === 1) { return send(1, last_seq); }

    if (t === "MESSAGE_CREATE" && d.content) {
      try {
        await onMessage(d);
      } catch (e) {
        console.error("[gateway] onMessage error:", e.message);
      }
    }
  });
}

// v9.1: ดึงข้อความล่าสุดของช่อง (ก่อนข้อความปัจจุบัน) ส่งเป็นบริบทบทสนทนา
//   format: [{t: "ข้อความ", b: true เมื่อเป็นบอท, u: "ชื่อผู้ส่ง"}] — เหมือนที่ /internal/task รองรับอยู่แล้ว
async function fetchChannelContext(auth, channelId, beforeId) {
  try {
    const r = await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages?limit=8" + (beforeId ? "&before=" + beforeId : ""), {
      headers: { Authorization: auth },
    });
    if (!r.ok) return [];
    const msgs = await r.json();
    // เรียงเก่า→ใหม่ กรองข้อความเปล่า ตัดยาว และแปลง <@id> เป็นชื่ออ่านได้
    // v19.4: กรอง "ข้อความสถานะของบอทเอง" ออกจากบริบท (กำลังทำอยู่/ยังอยู่ในคิว/ยังไม่สำเร็จภายใน)
    //   ไม่ให้กลายเป็น "คำสั่ง" ของงานถัดไป — ต้นเหตุที่บอทวนทำเรื่องเดิมซ้ำ
    const noise = /^(🔎|⏳|🛠️|⚠️|⏸️?|📋|🟢|🛡️|⬜|📊|🔔|💤|🧠|🗂️|📅|🗣️|🗳️|📝|🔍)/;
    const ctx = [];
    const seenText = new Set();
    for (const mm of msgs.slice().reverse()) {
      if (!mm.content || !mm.content.trim()) continue;
      if (mm.author?.bot && (noise.test(mm.content.trim()) || /กำลังตรวจข้อมูลจริงก่อนตอบ|กำลังทำอยู่|ยังอยู่ในคิวดำเนินการ|ยังไม่สำเร็จภายใน|รายการรออนุมัติ|สรุปคำถาม\/กิจกรรมล่าสุด|สถานะระบบ ORDIVERITH/.test(mm.content))) continue;
      const key = (mm.author?.bot ? "b" : "u") + ":" + mm.content.trim();
      if (seenText.has(key)) continue;
      seenText.add(key);
      const author = mm.author?.bot
        ? (mm.author.username || "บอท")
        : (mm.author?.global_name || mm.author?.username || "สมาชิก");
      let text = mm.content.replace(/<@!?(\d+)>/g, (all, id) => (id === BOOT.app_id ? "@ทีมAI" : "@สมาชิก")).slice(0, 300);
      ctx.push({ t: text, b: !!mm.author?.bot, u: author.slice(0, 40) });
    }
    return ctx;
  } catch (e) {
    console.error("[gateway] channel context failed:", e.message);
    return [];
  }
}

async function onMessage(msg) {
  if (msg.author?.bot) return;
  // ตื่นเมื่อบอทถูก mention จริง ๆ เท่านั้น (@บอท / @everyone / @here)
  const direct = msg.mention_everyone ||
    msg.mentions?.some?.((m) => m.id === BOOT.app_id) ||
    new RegExp("<@!?" + (BOOT.app_id || "0") + ">").test(msg.content);
  if (!direct) return;
  if (pending.has(msg.id)) return;
  pending.add(msg.id);
  if (pending.size > 20) pending.delete(pending.values().next().value);

  // แสดง typing ให้ผู้ใช้รู้ว่ากำลังประมวลผล (ความรู้สึก "มันกำลังทำงานอยู่")
  const auth = "Bot " + BOOT.bot_token;
  await fetch("https://discord.com/api/v10/channels/" + msg.channel_id + "/typing", { method: "POST", headers: { Authorization: auth } }).catch(() => {});

  const clean = msg.content.replace(/<@!?[0-9]+>/g, "").trim();
  if (!clean) return;

  // แยกตำแหน่งจากคำนำหน้า เช่น "cto ตรวจระบบหน่อย" / ค่าเริ่มต้น ceo
  let role = "ceo";
  const m = clean.match(/^(ceo|coo|cto|cmo|chro)\b/i);
  if (m) role = m[1].toLowerCase();

  // v9.1 (ปัญหา 1 ของ owner): ส่งข้อมูลผู้ใช้ครบถ้วนให้ AI — เดิมส่งแค่ user_id ตัวเลขดิบ
  //   ทำให้โมเดลเห็น <@123456> ที่แกะไม่ได้ ไม่รู้คุยกับใคร อยู่ช่องอะไร
  //   ตอนนี้ส่ง: ชื่อแสดงผล + username + ชื่อช่อง + ประวัติข้อความล่าสุดของช่อง (บริบทบทสนทนา)
  try {
    const out = await callWorker("/internal/task", {
      role,
      question: clean.replace(/^(ceo|coo|cto|cmo|chro)\b\s*/i, ""),
      user_id: msg.author.id,
      username: msg.author.global_name || msg.author.username || "",
      channel_id: msg.channel_id,
      channel_name: msg.channel_name || "",
      message_id: msg.id,
      channel_context: await fetchChannelContext(auth, msg.channel_id, msg.id),
    });
    if (out.text) {
      // v16 (P0-1): ด่านสำรองใน gateway — worker ควรส่งข้อความที่ผ่านด่านแล้ว แต่กันไว้ก่อน
      //   ถ้ามี JSON หลุดมากับเส้นทางไหนก็ตาม (เช่น worker เวอร์ชันเก่า) ให้ตัดทิ้งก่อนโพสต์
      let safe = String(out.text);
      const fenceCut = safe.indexOf("\`\`\`");
      if (fenceCut >= 0 && safe.split("\`\`\`").length % 2 === 0) {
        // fence เปิดไม่มีคู่ปิด → ตัดตั้งแต่ fence ถึงจบข้อความ (เคสจริง 27 ธ.ค. 07:46)
        safe = safe.slice(0, fenceCut).trim();
      }
      if (/^\s*\{[\s\S]*\}\s*$/.test(safe)) safe = ""; // ก้อน JSON ล้วน → ไม่โพสต์
      const finalText = (safe || "⏳ ประมวลผลเสร็จแล้ว — รายละเอียดถูกกรองเพื่อความถูกต้อง ถ้ามีข้อสงสัยลองถามใหม่ได้เลย").slice(0, 1900);
      // v17 2A: ถ้า worker โพสต์ข้อความสถานะ "🔎 กำลังตรวจ..." รอไว้ → edit ข้อความนั้นเป็นคำตอบเลย
      //   (ประสบการณ์ผู้ใช้: เห็นข้อความเดียวที่ "อัปเดตเป็นคำตอบ" แทนข้อความใหม่ซ้อนกัน)
      //   edit ผ่าน worker (/internal/edit-status ผ่านด่านตรวจ) — gateway ไม่ถือ token worker
      let edited = false;
      if (out.status_message_id) {
        edited = await callWorker("/internal/edit-status", {
          channel_id: msg.channel_id,
          message_id: out.status_message_id,
          text: finalText,
        }).then((r) => !!r.ok).catch(() => false);
      }
      if (!edited) {
        await fetch("https://discord.com/api/v10/channels/" + msg.channel_id + "/messages", {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json" },
          body: JSON.stringify({ content: finalText, allowed_mentions: { parse: [] }, message_reference: { message_id: msg.id } }),
        });
      }
    } else {
      // v17 hotfix: โควตาหมด → worker ส่ง queue_text บอกเวลารีเซ็ตจริงมาแล้ว (ผ่านด่านตรวจแล้ว) — ใช้ข้อความนั้นเลย
      //   เดิมพิมพ์ "ไม่กี่นาที" ตายตัว ทั้งที่บางวันจริงคือรอถึงเที่ยงคืน UTC = หลอกผู้ใช้โดยไม่ตั้งใจ
      const queueText = out.queue_text ? String(out.queue_text).slice(0, 1800) : null;
      await fetch("https://discord.com/api/v10/channels/" + msg.channel_id + "/messages", {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: queue_text || "⏳ งานเข้าคิวแล้ว กำลังประมวลผลต่อ — คำตอบจะตามมาในไม่กี่นาที",
          allowed_mentions: { parse: [] },
          ...(out.status === "queued" ? {} : { message_reference: { message_id: msg.id } }), // โควตาหมดไม่ reply ซ้อน ให้เป็นข้อความแยกอ่านง่าย
        }),
      });
    }
  } catch (e) {
    console.error("[gateway] worker call failed:", e.message);
    await fetch("https://discord.com/api/v10/channels/" + msg.channel_id + "/messages", {
      method: "POST",
      headers: { Authorization: "Bot " + BOOT.bot_token, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "⚠️ ระบบขัดข้องชั่วคราว จะลองใหม่เองครับ/ค่ะ", allowed_mentions: { parse: [] } }),
    }).catch(() => {});
  }
}

// ─── วนรอบหลัก: รอ bootstrap จนได้ bot token แล้วเปิดเกตเวย์ ───
(async () => {
  WORKER_BASE = process.env.WORKER_BASE || "";
  if (!WORKER_BASE || !INTERNAL_SECRET) {
    console.error("[gateway] ต้องตั้ง WORKER_BASE และ INTERNAL_SECRET");
    process.exit(1);
  }
  for (let i = 0; i < 40; i++) {
    if (await fetchBootstrap()) break;
    await new Promise((r) => setTimeout(r, 15000));
  }
  if (!BOOT.bot_token) { console.error("[gateway] no bot token, keep retrying"); }
  connect();
  setInterval(fetchBootstrap, 6 * 3600 * 1000); // refresh ทุก 6 ชม. กัน token ใหม่/หมดอายุ
})();

process.on("unhandledRejection", (e) => console.error("[gateway] unhandled:", e.message));
`;


