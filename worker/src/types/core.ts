// core types ของ ORDIVERITH v19 — จุดเริ่มของการย้ายไป TypeScript
// ใช้เป็นข้อตกลงร่วมสำหรับโมดูลใหม่และสำหรับ contract tests ในอนาคต

export type Role = "ceo" | "coo" | "cto" | "cmo" | "chro";
export type TaskKind = "user" | "auto";
export type ProviderName = "zai" | "workers-ai" | "groq" | "openrouter" | "gemini" | "mistral";
export type PlanStatus = "planned" | "running" | "done" | "failed";

export interface Env {
  // bindings
  SCHEDULER?: DurableObjectNamespace;
  KV?: KVNamespace;
  TASK_EVENTS?: Queue<unknown>;
  AI?: Ai;
  MAINT_FLOW?: Workflow;
  AGENT_FLOW?: Workflow; // v20.2 Phase 2: AgentTaskFlow — งาน agent แบบ durable slice
  // vars / secrets (ตั้งผ่าน wrangler — บางตัวอาจยังไม่ได้ตั้ง)
  DISCORD_APP_ID?: string;
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_BOT_TOKEN?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_KEY?: string;
  INTERNAL_SECRET?: string;
  GATEWAY_URL?: string;
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
  GROQ_API_KEY?: string;
  GROQ_API_KEY_2?: string;
  GEMINI_API_KEY?: string;
  MISTRAL_API_KEY?: string;
  ZAI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  [key: string]: unknown;
}

export interface ConfigMap {
  [key: string]: unknown;
}

export interface ProviderDecision {
  order: ProviderName[];
  skipped: string[];
  kind: TaskKind;
  sensitive: boolean;
  available: { [provider: string]: boolean | undefined };
}

export interface PlanSession {
  id?: string | number;
  plan_date?: string;
  role: Role;
  goal: string;
  done_condition: string;
  /** เวลา UTC รูป HH:MM */
  slot_time?: string;
  max_calls?: number;
  status: PlanStatus;
  result?: string | null;
}

export interface ProgressNote {
  slot: string;
  role: Role;
  status: "done" | "failed";
  summary: string;
  updatedAt: string;
}

export interface QuotaUsage {
  requests: number;
  tokens: number;
  neurons: number;
  failures: number;
  user?: number;
  auto?: number;
}

export interface TaskRow {
  id: number;
  role: string;
  goal?: string;
  source?: string;
  status?: string;
  not_before?: string | null;
  locked_until?: string | null;
  created_at?: string;
  history?: unknown[];
  [key: string]: unknown;
}
