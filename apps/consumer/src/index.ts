import { APP_VERSION } from "@salesflow/core";
interface Env { ENV_NAME: string; DB: D1Database; FILES: R2Bucket; }
export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    return Response.json({ service: "salesflow-consumer", version: APP_VERSION, environment: env.ENV_NAME, milestone: "M1", pipeline_ready: false }, { headers: { "Cache-Control": "no-store" } });
  },
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    console.warn(JSON.stringify({ event: "M1_CONSUMER_NOT_IMPLEMENTED", queue: batch.queue, environment: env.ENV_NAME, count: batch.messages.length }));
    for (const message of batch.messages) message.retry({ delaySeconds: 60 });
  },
} satisfies ExportedHandler<Env>;
