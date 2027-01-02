// worker/src/types/workflows-shim.d.ts — v20.2: เติม export ที่ workers-types ยังไม่ประกาศ
// workers-types ของ "cloudflare:workflows" ประกาศแค่ NonRetryableError ทั้งที่ runtime
//   จริง export WorkflowEntrypoint ด้วย (docs: import { WorkflowEntrypoint } from
//   "cloudflare:workflows") — ไฟล์นี้เติม declaration ให้ typecheck ผ่านโดยไม่แตะ
//   node_modules (declaration merging กับ module declaration เดิม)
declare module "cloudflare:workflows" {
  export abstract class WorkflowEntrypoint<Env = unknown, T = unknown> {
    protected ctx: ExecutionContext;
    protected env: Env;
    constructor(ctx: ExecutionContext, env: Env);
    run(event: Readonly<{ payload: T; instanceId: string; timestamp: Date }>, step: unknown): Promise<unknown>;
  }
}
