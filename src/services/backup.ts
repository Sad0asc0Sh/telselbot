import {
  check,
  encoder,
  open,
  Problem,
  query,
  random,
  rows,
  seal,
  type Env,
} from "../core";
import { provider } from "../providers";
import { locale } from "../i18n";
import { send, telegram } from "../telegram/api";
const tables = [
  "languages",
  "translations",
  "settings",
  "users",
  "admins",
  "panels",
  "categories",
  "plans",
  "plan_targets",
  "discount_codes",
  "orders",
  "transactions",
  "subscriptions",
  "subscription_links",
  "order_steps",
  "tickets",
  "ticket_messages",
  "audit_logs",
  "broadcasts",
  "jobs",
  "events",
];
const TABLE_LIMIT = 1_800_000,
  SNAPSHOT_LIMIT = 7_000_000;
export const DNS_MAX = 48 * 1024 * 1024;
export const VPN_MAX = 50 * 1024 * 1024;
async function columns(e: Env) {
  const meta = await rows<{ name: string; col: string }>(
    e,
    `SELECT m.name AS name,p.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name IN (${tables.map((t) => "'" + t + "'").join(",")}) ORDER BY m.name,p.cid`,
  );
  return tables.map((name) => {
    const cols = meta.filter((x) => x.name === name).map((x) => x.col);
    check(cols.length && cols.every((c) => /^\w+$/.test(c)), "setup");
    return cols;
  });
}
// One ordered read transaction. An overflow fails the entire snapshot instead of truncating it.
export async function snapshot(e: Env) {
  const schema = await columns(e);
  // Stop before a single D1 result row could exceed its 2 MB ceiling.
  const batch = await e.DB.batch<{ data: string | null }>(
    tables.map((t, i) =>
      query(
        e,
        `WITH records AS (SELECT json_array(${schema[i].map((c) => '"' + c + '"').join(",")}) AS item FROM "${t}")
 SELECT CASE WHEN (SELECT SUM(length(CAST(item AS BLOB))+1) FROM records)>=${TABLE_LIMIT - 2}
 THEN NULL ELSE (SELECT json_group_array(json(item)) FROM records) END AS data`,
      ),
    ),
  );
  const data = batch.map((b) => b.results[0].data);
  check(
    data.every((d) => d !== null),
    "large",
    413,
  );
  const content = JSON.stringify({
    version: 1,
    created: Date.now(),
    tables,
    schema,
    data,
  });
  check(encoder.encode(content).length < SNAPSHOT_LIMIT, "large", 413);
  return JSON.stringify({
    version: 1,
    encrypted: await seal(e, content, "store-snapshot-v1"),
  });
}
export async function restore(e: Env, file: string) {
  check(file.length <= 10000000, "large", 413);
  let doc: {
    version: number;
    schema: string[][];
    tables: string[];
    data: string[];
  };
  try {
    const envelope = JSON.parse(file);
    check(envelope.version === 1);
    doc = JSON.parse(await open(e, envelope.encrypted, "store-snapshot-v1"));
  } catch {
    throw new Problem("invalid");
  }
  const schema = await columns(e);
  check(
    doc.version === 1 &&
      JSON.stringify(doc.schema) === JSON.stringify(schema) &&
      JSON.stringify(doc.tables) === JSON.stringify(tables) &&
      doc.data.length === tables.length,
  );
  // Database identifiers come exclusively from the local schema. The file contains only bound data.
  const inserts = tables.map((t, i) => {
    const value = doc.data[i];
    check(
      typeof value === "string" &&
        value.startsWith("[") &&
        encoder.encode(value).length < TABLE_LIMIT,
    );
    return query(
      e,
      `INSERT INTO "${t}" SELECT ${schema[i].map((_, j) => `json_extract(value,'$[${j}]')`).join(",")} FROM json_each(?)`,
      value,
    );
  });
  await e.DB.batch([
    ...tables
      .slice()
      .reverse()
      .map((t) => query(e, 'DELETE FROM "' + t + '"')),
    ...inserts,
  ]);
  await Promise.all(
    ["settings", "languages"].map((k) =>
      e.CACHE.delete(k).catch(() => undefined),
    ),
  );
  return { ok: true };
}
export async function backupFile(e: Env, panel: number) {
  if (!panel)
    return {
      name: "store-" + Date.now() + ".json",
      response: new Response(await snapshot(e), {
        headers: { "Content-Type": "application/json" },
      }),
      max: 10000000,
    };
  const p = await provider(e, panel, true);
  const response = await p.downloadBackup(),
    dns = p.kind === "dn3-ui";
  check(
    response.body && !response.headers.get("Content-Type")?.includes("json"),
    "upstream",
  );
  return {
    name: dns ? "dns-" + panel + ".tar.zst" : "x-ui.db",
    max: dns ? DNS_MAX : VPN_MAX,
    response,
  };
}
export function guarded(response: Response, max: number) {
  check(
    response.body && Number(response.headers.get("content-length")) <= max,
    "large",
    413,
  );
  let size = 0;
  return response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        size += chunk.byteLength;
        check(size <= max, "large", 413);
        c.enqueue(chunk);
      },
    }),
  );
}
export async function sendBackup(e: Env, panel = 0) {
  const id = e.BACKUP_CHAT_ID || e.OWNER_ID;
  try {
    const { name, response, max } = await backupFile(e, panel);
    const boundary = "backup" + random(),
      reader = guarded(response, max).getReader();
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    let failure: unknown;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(header));
      },
      async pull(c) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            c.enqueue(encoder.encode(`\r\n--${boundary}--\r\n`));
            c.close();
          } else c.enqueue(value);
        } catch (err) {
          failure = err;
          c.error(err);
        }
      },
      cancel() {
        return reader.cancel();
      },
    });
    const r = await fetch(
      `https://api.telegram.org/bot${e.BOT_TOKEN}/sendDocument`,
      {
        method: "POST",
        headers: {
          "Content-Type": "multipart/form-data; boundary=" + boundary,
        },
        body: stream,
      },
    ).catch((err) => {
      throw failure || err;
    });
    check(r.ok && (await r.json<{ ok: boolean }>()).ok, "upstream");
    return { ok: true };
  } catch (err) {
    const { t } = await locale(e, "fa");
    await send(
      e,
      id,
      `${t.backup} #${panel}\n${err instanceof Problem && err.code === "large" ? t.large : t.error}`,
    ).catch(() => undefined);
    throw err;
  }
}
export async function restoreFile(
  e: Env,
  id: number,
  file: Blob,
  password = "",
) {
  if (!id) {
    check(file.size <= 10000000, "large", 413);
    return restore(e, await file.text());
  }
  const p = await provider(e, id, true);
  check(
    file.size > 0 && file.size <= (p.kind === "3x-ui" ? VPN_MAX : DNS_MAX),
    "large",
    413,
  );
  await p.restoreBackup(file, password);
  return { ok: true };
}
export async function restoreTelegram(e: Env, panel: number, fileId: string) {
  const { file_path } = await telegram<{ file_path: string }>(e, "getFile", {
    file_id: fileId,
  });
  check(file_path);
  const f = await fetch(
    "https://api.telegram.org/file/bot" + e.BOT_TOKEN + "/" + file_path,
    { redirect: "error" },
  );
  check(f.ok);
  return restoreFile(
    e,
    panel,
    await new Response(guarded(f, 20 * 1024 * 1024)).blob(),
  );
}
