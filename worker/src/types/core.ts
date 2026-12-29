// core types ของ ORDIVERITH v19 — จุดเริ่มของการย้ายไป TypeScript
// ใช้เป็นข้อตกลงร่วมสำหรับโมดูลใหม่และสำหรับ contract tests ในอนาคต

export type Role = "ceo" | "coo" | "cto" | "cmo" | "chro";
export type TaskKind = "user" | "auto";
export type ProviderName = "zai" | "workers-ai" | "groq" | "openrouter" | "gemini" | "mistral";

export interface ProviderDecision {
  order: ProviderName[];
  skipped: string[];
  kind: TaskKind;
  sensitive: boolean;
}

export interface PlanSession {
  id?: string | number;
  planDate: string;
  role: Role;
  goal: string;
  doneCondition: string;
  /** เวลา UTC รูป HH:MM */
  slotTime: string;
  maxCalls: number;
  status: "planned" | "running" | "done" | "failed";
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
}
