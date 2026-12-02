import type { ClaimedJob, ConsumerEnv } from "./types.ts";
export async function faultApplies(env: ConsumerEnv, job: ClaimedJob, stage: "before_process" | "after_output_before_commit" | "after_commit_before_ack", nowMs: number): Promise<boolean> {
  if (env.ENV_NAME !== "staging") return false;
  const rule = await env.DB.prepare(`SELECT run_id,mode,fail_until_attempt FROM fault_rules
    WHERE job_id=? AND generation=? AND stage=? AND expires_at_ms>?`)
    .bind(job.id, job.generation, stage, nowMs).first<{ run_id: string; mode: string; fail_until_attempt: number | null }>();
  const applies = Boolean(rule && (rule.mode === "always_fail" || job.attempt_count <= (rule.fail_until_attempt ?? 0)));
  if (applies) console.warn(JSON.stringify({ event: "FAULT_INJECTED", job_id: job.id, generation: job.generation, run_id: rule!.run_id, stage, attempt: job.attempt_count }));
  return applies;
}
