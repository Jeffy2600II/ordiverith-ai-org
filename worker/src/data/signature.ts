// worker/src/data/signature.ts — ตรวจลายเซ็น Ed25519 ของ Discord interaction
// v19: ย้ายจาก signature.js เป็น TypeScript แบบ strict
import { hexToUint8 } from "./text.ts";

export async function verifyDiscordSignature(publicKey: string | undefined, signature: string | null, timestamp: string | null, rawBody: string): Promise<boolean> {
  if (!publicKey || !signature || !timestamp) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hexToUint8(publicKey), { name: "Ed25519" } as unknown as { name: string }, false, ["verify"]);
    const payload = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify("Ed25519", key, hexToUint8(signature), payload);
  } catch (e) {
    console.error("signature verify failed:", (e as Error).message);
    return false;
  }
}
