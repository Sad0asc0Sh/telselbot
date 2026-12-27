import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const env = process.env;
const {
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: token,
  WORKER_NAME: name,
} = env;
if (
  !token ||
  !/^[a-f0-9]{32}$/i.test(account) ||
  !/^[a-z][a-z0-9-]{0,47}$/.test(name || "")
)
  throw Error("Check Cloudflare credentials and Worker name");
let secrets;
try {
  secrets = JSON.parse(env.TELSEL_SECRETS);
} catch {
  throw Error("Missing or invalid TELSEL_SECRETS JSON");
}
delete env.TELSEL_SECRETS;
const validOrigin = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.origin === value;
  } catch {
    return false;
  }
};
if (
  !secrets ||
  Object.values(secrets).some((x) => typeof x !== "string") ||
  !secrets.BOT_TOKEN ||
  !/^\d+$/.test(secrets.OWNER_ID || "") ||
  !(secrets.ADMIN_PASSWORD?.length >= 12) ||
  !/^[a-zA-Z0-9_-]{32,256}$/.test(secrets.WEBHOOK_SECRET || "") ||
  !/^[a-zA-Z0-9+/]{43}=$/.test(secrets.ENCRYPTION_KEY || "") ||
  !validOrigin(secrets.PUBLIC_URL) ||
  ((secrets.PORTAL_EDGE_ORIGIN || secrets.PORTAL_EDGE_SECRET) &&
    (!validOrigin(secrets.PORTAL_EDGE_ORIGIN) ||
      secrets.PUBLIC_URL === secrets.PORTAL_EDGE_ORIGIN ||
      !/^[0-9a-f]{64}$/.test(secrets.PORTAL_EDGE_SECRET || "")))
)
  throw Error("Invalid deployment settings. See docs/deployment-fa.md");
async function cf(path, body) {
  const res = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + account + path,
    {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    },
  );
  const data = await res.json();
  if (!res.ok || !data.success)
    throw Error(
      "Cloudflare " + path.split("?")[0] + " failed (" + res.status + ")",
    );
  return data;
}
async function provision(path, property, title) {
  for (let page = 1; page <= 100; page++) {
    const { result, result_info: info } = await cf(
      path + "?per_page=100&page=" + page,
    );
    const existing = result.find((x) => x[property] === title);
    if (existing) return existing;
    if (result.length < 100 || page >= info?.total_pages)
      return (await cf(path, { [property]: title })).result;
  }
  throw Error("Specify resource IDs for large accounts");
}
if (!env.D1_ID)
  env.D1_ID = (await provision("/d1/database", "name", name)).uuid;
if (!env.KV_ID)
  env.KV_ID = (
    await provision("/storage/kv/namespaces", "title", name + "-cache")
  ).id;
if (!env.D1_ID || !env.KV_ID) throw Error("Missing bindings");
await import("./config.mjs");
const temp = mkdtempSync(join(tmpdir(), "telsel-"));
const file = join(temp, "secrets.json");
const run = (...args) =>
  execFileSync(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      ...args,
      "--config",
      "wrangler.deployment.json",
    ],
    { stdio: "inherit" },
  );
try {
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  run("d1", "migrations", "apply", "DB", "--remote");
  run("deploy", "--secrets-file", file);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
