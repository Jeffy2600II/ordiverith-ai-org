// Discord REST client: คิว + เคารพ rate limit ของ Discord (per-route bucket + global) + retry เมื่อ 429/5xx
const API = () => process.env.DISCORD_API || "https://discord.com/api/v10";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DiscordError extends Error {
  constructor(status, method, path, body) {
    super(`discord ${status} ${method} ${path.split("?")[0]}: ${String(body).slice(0, 200)}`);
    this.status = status;
  }
}

// รวม major parameter (channels/guilds/webhooks + id) ไว้ใน key เดียวกัน id อื่นทั่วไปเป็น :id
export function routeKey(method, path) {
  const seg = path.split("?")[0].split("/").filter(Boolean);
  const out = seg.map((s, i) => (/^\d{15,25}$/.test(s) && !["channels", "guilds", "webhooks"].includes(seg[i - 1]) ? ":id" : s));
  return method + " /" + out.join("/");
}

export class DiscordRest {
  constructor(getToken, { concurrency = 4 } = {}) {
    this.getToken = getToken;
    this.concurrency = concurrency;
    this.active = 0;
    this.queue = [];
    this.buckets = new Map(); // routeKey -> { remaining, resetAt }
    this.globalUntil = 0;
  }

  request(method, path, body, reason) {
    return new Promise((resolve, reject) => {
      this.queue.push({ method, path, body, reason, resolve, reject });
      this.#pump();
    });
  }

  #pump() {
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      this.#run(job).then(job.resolve, job.reject).finally(() => { this.active--; this.#pump(); });
    }
  }

  async #waitTurn(key) {
    for (;;) {
      const now = Date.now();
      const b = this.buckets.get(key);
      const wait = Math.max(this.globalUntil - now, b && b.remaining <= 0 ? b.resetAt - now : 0);
      if (wait <= 0) break;
      await sleep(wait + 20);
    }
    const b = this.buckets.get(key);
    if (b) b.remaining--; // จองสิทธิ์ล่วงหน้า กันยิงพร้อมกันเกินโควตา
  }

  async #run({ method, path, body, reason }) {
    const key = routeKey(method, path);
    for (let attempt = 0; ; attempt++) {
      await this.#waitTurn(key);
      const headers = { Authorization: `Bot ${this.getToken()}`, "Content-Type": "application/json" };
      if (reason) headers["X-Audit-Log-Reason"] = encodeURIComponent(String(reason).slice(0, 400));
      let res;
      try {
        res = await fetch(API() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      } catch (e) {
        if (attempt < 2) { await sleep(500 * 2 ** attempt); continue; }
        throw e;
      }
      const rem = res.headers.get("x-ratelimit-remaining");
      const reset = res.headers.get("x-ratelimit-reset-after");
      if (rem !== null && reset !== null) this.buckets.set(key, { remaining: Number(rem), resetAt: Date.now() + Number(reset) * 1000 });
      const text = await res.text();
      if (res.status === 429) {
        let j = {}; try { j = JSON.parse(text); } catch {}
        const retry = (Number(j.retry_after) || Number(res.headers.get("retry-after")) || 1) * 1000;
        if (j.global || res.headers.get("x-ratelimit-global")) this.globalUntil = Date.now() + retry;
        else this.buckets.set(key, { remaining: 0, resetAt: Date.now() + retry });
        if (attempt < 5) continue;
      }
      if (res.status >= 500 && attempt < 2) { await sleep(500 * 2 ** attempt); continue; }
      if (res.status === 204) return null;
      if (!res.ok) throw new DiscordError(res.status, method, path, text);
      return text ? JSON.parse(text) : null;
    }
  }
}
