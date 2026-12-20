// worker/src/supabase.js — เหลือเฉพาะ keep-alive (ai_logs เลิกใช้แล้ว — ระบบความจำใหม่ใช้ agent_tasks + agent_memory)
async function pingSupabase(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/agent_config?select=key&limit=1`, {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        ...(String(env.SUPABASE_SERVICE_KEY).startsWith("eyJ") ? { Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` } : {}),
      },
    });
  } catch (e) {
    console.error("supabase ping failed:", e.message);
  }
}

export { pingSupabase };
