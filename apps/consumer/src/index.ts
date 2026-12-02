import { APP_VERSION } from "@salesflow/core";
import { processImport } from "./process.ts";
import { processDeadLetter } from "./dlq.ts";
import type { ConsumerEnv } from "./types.ts";
export default {
  async fetch(_request: Request, env: ConsumerEnv): Promise<Response> {
    return Response.json({ service: "salesflow-consumer", version: APP_VERSION, environment: env.ENV_NAME, milestone: "M4", pipeline_ready: true }, { headers: { "Cache-Control": "no-store" } });
  },
  async queue(batch: MessageBatch<unknown>, env: ConsumerEnv): Promise<void> {
    for (const message of batch.messages) {
      console.info(JSON.stringify({ event: "QUEUE_DELIVERY", queue: batch.queue, queue_message_id: message.id, delivery_attempt: message.attempts }));
      if (env.DLQ_QUEUE_NAME && batch.queue === env.DLQ_QUEUE_NAME) {
        const disposition = await processDeadLetter(env, message.body, message.id, Date.now());
        if (disposition === "ack") message.ack();
        else message.retry({ delaySeconds: 60 });
        continue;
      }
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
