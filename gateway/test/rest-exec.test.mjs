import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DiscordRest, routeKey } from "../src/rest.js";
import { runActions } from "../src/exec.js";
import { GuildCache } from "../src/cache.js";

function mock(handler) {
  return new Promise((res) => {
    const calls = [];
    const s = http.createServer((req, rsp) => { calls.push(req.method + " " + req.url); handler(req, rsp, calls); });
    s.listen(0, () => { process.env.DISCORD_API = `http://127.0.0.1:${s.address().port}`; res({ s, calls }); });
  });
}
const G = "111111111111111111", C1 = "222222222222222221", C2 = "222222222222222222";

test("routeKey รวม major param และแทน id อื่น", () => {
  assert.equal(routeKey("DELETE", `/channels/${C1}`), `DELETE /channels/${C1}`);
  assert.equal(routeKey("PUT", `/guilds/${G}/members/${C2}/roles/${C1}`), `PUT /guilds/${G}/members/:id/roles/:id`);
});

test("429 → รอตาม retry_after แล้วลองใหม่สำเร็จ ไม่ throw", async () => {
  let n = 0;
  const { s, calls } = await mock((req, rsp) => {
    if (n++ === 0) { rsp.writeHead(429, { "Content-Type": "application/json" }); return rsp.end(JSON.stringify({ retry_after: 0.2, global: false })); }
    rsp.writeHead(200, { "Content-Type": "application/json" }); rsp.end('{"id":"1"}');
  });
  const rest = new DiscordRest(() => "t");
  const t0 = Date.now();
  const r = await rest.request("POST", `/channels/${C1}/messages`, { content: "x" });
  assert.equal(r.id, "1"); assert.equal(calls.length, 2); assert.ok(Date.now() - t0 >= 180);
  s.close();
});

test("ลบหลายช่องเป็นชุด: ตัวที่พังไม่ล้มทั้งชุด + ช่องที่ป้องกันถูกปฏิเสธ", async () => {
  const { s, calls } = await mock((req, rsp) => { rsp.writeHead(204); rsp.end(); });
  const cache = new GuildCache();
  cache.apply("GUILD_CREATE", { id: G, name: "g", channels: [{ id: C1, name: "old-a", type: 0 }, { id: C2, name: "staff", type: 0 }], roles: [] });
  const ctx = { rest: new DiscordRest(() => "t"), cache, guildId: G, protectedIds: new Set([C2]) };
  const out = await runActions(ctx, [
    { op: "delete_channel", args: { channel: "old-a" } },
    { op: "delete_channel", args: { channel: "staff" } },
    { op: "delete_channel", args: { channel: "ไม่มีช่องนี้" } },
  ]);
  assert.deepEqual(out.map((o) => o.ok), [true, false, false]);
  assert.match(out[1].error, /ป้องกัน/); assert.match(out[2].error, /ไม่พบช่อง/);
  assert.deepEqual(calls, [`DELETE /channels/${C1}`]);
  s.close();
});

test("ยิงพร้อมกัน 8 คำขอ: ใช้ concurrency ที่กำหนด ไม่เกิน 4", async () => {
  let live = 0, peak = 0;
  const { s } = await mock((req, rsp) => { live++; peak = Math.max(peak, live); setTimeout(() => { live--; rsp.writeHead(200, { "Content-Type": "application/json" }); rsp.end("{}"); }, 30); });
  const rest = new DiscordRest(() => "t", { concurrency: 4 });
  await Promise.all(Array.from({ length: 8 }, (_, i) => rest.request("GET", `/guilds/${G}/roles?x=${i}`)));
  assert.ok(peak <= 4, "peak=" + peak);
  s.close();
});
