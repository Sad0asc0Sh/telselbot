import { readFileSync, writeFileSync } from "node:fs";
const cfg = JSON.parse(
  readFileSync("wrangler.jsonc", "utf8")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1"),
);
const env = process.env;
if (env.WORKER_NAME) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(env.WORKER_NAME))
    throw Error("Invalid Worker name");
  cfg.name = env.WORKER_NAME;
  cfg.d1_databases[0].database_name = env.WORKER_NAME;
}
if (env.D1_ID) cfg.d1_databases[0].database_id = env.D1_ID;
if (env.KV_ID) cfg.kv_namespaces[0].id = env.KV_ID;
writeFileSync("wrangler.deployment.json", JSON.stringify(cfg, null, 2) + "\n");
