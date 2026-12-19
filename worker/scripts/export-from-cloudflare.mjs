// ดึงโค้ด Worker ที่ deploy อยู่จริงลง worker/src (ใช้ครั้งแรกเพื่อให้โค้ดบน production อยู่ใน git)
// ใช้:  CF_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/export-from-cloudflare.mjs [ชื่อ worker]
import { mkdir, writeFile } from "node:fs/promises";
const name = process.argv[2] || "ordiverith-ai-csuite";
const { CF_API_TOKEN: token, CF_ACCOUNT_ID: acc } = process.env;
if (!token || !acc) { console.error("ต้องตั้ง CF_API_TOKEN และ CF_ACCOUNT_ID"); process.exit(1); }
const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc}/workers/scripts/${name}/content/v2`, { headers: { Authorization: `Bearer ${token}` } });
if (!res.ok) { console.error("ดึงไม่สำเร็จ", res.status, await res.text()); process.exit(1); }
const form = await res.formData();
await mkdir(new URL("../src/", import.meta.url), { recursive: true });
for (const [key, file] of form.entries()) {
  const fname = file.name || key;
  await writeFile(new URL(`../src/${fname}`, import.meta.url), Buffer.from(await file.arrayBuffer()));
  console.log("เขียน src/" + fname);
}
