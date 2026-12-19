// Discord Gateway: heartbeat+jitter, ตรวจ zombie connection, RESUME, reconnect ตาม close code
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]); // token ผิด / intent ไม่ได้เปิด ฯลฯ — ลองใหม่ไม่ช่วย
const RESET_SESSION = new Set([1000, 1001, 4007, 4009]);

export class DiscordGateway {
  constructor({ getToken, intents, onDispatch, log = console }) {
    Object.assign(this, { getToken, intents, onDispatch, log });
    this.sessionId = null; this.resumeUrl = null; this.seq = null; this.userId = null;
    this.ws = null; this.hb = null; this.hbJitter = null; this.acked = true; this.delay = 1000; this.stopped = false;
    this.lastEventAt = 0;
  }
  get connected() { return !!this.sessionId && this.ws?.readyState === 1; }
  start() { this.#connect(); }
  stop() { this.stopped = true; this.#clear(); try { this.ws?.close(1000); } catch {} }

  #clear() { clearInterval(this.hb); clearTimeout(this.hbJitter); }
  #send(op, d) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ op, d })); }
  #beat() {
    if (!this.acked) { this.log.warn?.("[gw] heartbeat ไม่ถูกตอบ — เชื่อมต่อใหม่"); return this.ws.close(4000); }
    this.acked = false; this.#send(1, this.seq);
  }

  #connect() {
    if (this.stopped) return;
    const base = this.resumeUrl || "wss://gateway.discord.gg";
    const ws = (this.ws = new WebSocket(`${base}/?v=10&encoding=json`));
    ws.addEventListener("open", () => { this.delay = 1000; });
    ws.addEventListener("error", (e) => this.log.error?.("[gw] ws error", e.message || e.type));
    ws.addEventListener("close", (ev) => {
      this.#clear();
      this.log.info?.("[gw] close", ev.code);
      if (RESET_SESSION.has(ev.code)) { this.sessionId = null; this.resumeUrl = null; this.seq = null; }
      if (FATAL.has(ev.code)) { this.log.error?.("[gw] fatal close", ev.code, "— ตรวจ token/intents ใน Discord Developer Portal"); return; }
      const wait = this.delay; this.delay = Math.min(this.delay * 2, 30000);
      setTimeout(() => this.#connect(), wait);
    });
    ws.addEventListener("message", (ev) => {
      let p; try { p = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
      if (p.s != null) this.seq = p.s;
      this.lastEventAt = Date.now();
      switch (p.op) {
        case 10: {
          this.acked = true;
          this.hbJitter = setTimeout(() => { this.#beat(); this.hb = setInterval(() => this.#beat(), p.d.heartbeat_interval); }, p.d.heartbeat_interval * Math.random());
          if (this.sessionId && this.seq != null) this.#send(6, { token: this.getToken(), session_id: this.sessionId, seq: this.seq });
          else this.#send(2, { token: this.getToken(), intents: this.intents, properties: { os: "linux", browser: "ordiverith", device: "ordiverith" } });
          break;
        }
        case 11: this.acked = true; break;
        case 1: this.#beat(); break;
        case 7: ws.close(4000); break;
        case 9: // invalid session
          if (!p.d) { this.sessionId = null; this.resumeUrl = null; this.seq = null; }
          setTimeout(() => ws.close(4000), 1000 + Math.random() * 4000);
          break;
        case 0:
          if (p.t === "READY") { this.sessionId = p.d.session_id; this.resumeUrl = p.d.resume_gateway_url; this.userId = p.d.user.id; this.log.info?.("[gw] READY", p.d.user.username); }
          if (p.t === "RESUMED") this.log.info?.("[gw] RESUMED");
          Promise.resolve(this.onDispatch(p.t, p.d)).catch((e) => this.log.error?.("[gw] dispatch", p.t, e.message));
          break;
      }
    });
  }
}
