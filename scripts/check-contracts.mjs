import SwaggerParser from "@apidevtools/swagger-parser";
import { readFile } from "node:fs/promises";
import YAML from "yaml";
const path = new URL("../docs/openapi.yaml", import.meta.url);
const document = YAML.parse(await readFile(path, "utf8"));
await SwaggerParser.validate(document);
const endpoints = Object.values(document.paths).reduce((n, p) => n + Object.keys(p).filter(m => ["get", "post", "put", "delete", "patch"].includes(m)).length, 0);
const statusText = await readFile(new URL("../packages/core/src/index.ts", import.meta.url), "utf8");
for (const status of document.components.schemas.Job.properties.status.enum) {
  if (!statusText.includes(`"${status}"`)) throw new Error(`Missing shared status ${status}`);
}
if (document.components.schemas.CreateJob.properties.currency.enum[0] !== "GBP") throw new Error("Currency drift");
if (!document.paths["/api/jobs/{id}/source"].put.parameters.some(p => (p.$ref?.endsWith("/Generation") || (p.name === "X-Job-Generation" && p.in === "header" && p.required === true)))) throw new Error("Missing generation precondition");
console.log(`PASS OpenAPI 3.0.3: ${endpoints} operations; local references, status set and generation precondition validated.`);
