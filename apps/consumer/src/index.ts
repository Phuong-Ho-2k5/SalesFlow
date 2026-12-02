import { APP_VERSION } from "@salesflow/core";
import { processImport } from "./process.ts";
import type { ConsumerEnv } from "./types.ts";
export default {
  async fetch(_request: Request, env: ConsumerEnv): Promise<Response> {
    return Response.json({ service: "salesflow-consumer", version: APP_VERSION, environment: env.ENV_NAME, milestone: "M4", pipeline_ready: true }, { headers: { "Cache-Control": "no-store" } });
  },
  async queue(batch: MessageBatch<unknown>, env: ConsumerEnv): Promise<void> {
    for (const message of batch.messages) {
      if (!env.IMPORT_QUEUE_NAME || batch.queue !== env.IMPORT_QUEUE_NAME) {
        console.warn(JSON.stringify({ event: "UNSUPPORTED_QUEUE", environment: env.ENV_NAME }));
        message.retry({ delaySeconds: 5 });
        continue;
      }
      const disposition = await processImport(env, message.body, message.id);
      if (disposition === "ack") message.ack();
      else message.retry({ delaySeconds: 5 });
    }
  },
} satisfies ExportedHandler<ConsumerEnv>;
