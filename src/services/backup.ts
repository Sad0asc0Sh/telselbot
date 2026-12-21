import {
  check,
  encoder,
  one,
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
  "portal_access",
  "subscription_links",
  "order_steps",
  "tickets",
  "ticket_messages",
  "audit_logs",
  "broadcasts",
  "jobs",
  "events",
];
const portalDurableColumns = ["subscription_id", "alias", "password_salt", "password_hash"];
const addedColumns: Record<string, number> = {
  panels: 1,
  subscriptions: 2,
  subscription_links: 4,
};
const TABLE_LIMIT = 1_800_000,
  SNAPSHOT_LIMIT = 7_000_000;
export const DNS_MAX = 48 * 1024 * 1024;
export const VPN_MAX = 50 * 1024 * 1024;
const BUFFER_MAX = 24 * 1024 * 1024;
const storeFilename = () => "store-" + Date.now() + ".json";
async function columns(e: Env) {
  const meta = await rows<{ name: string; col: string }>(
    e,
    `SELECT m.name AS name,p.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name IN (${tables.map((t) => "'" + t + "'").join(",")}) ORDER BY m.name,p.cid`,
  );
  return tables.map((name) => {
    const cols = meta.filter((x) => x.name === name).map((x) => x.col);
    check(cols.length && cols.every((c) => /^\w+$/.test(c)), "setup");
    return name === "portal_access" ? cols.filter((col) => portalDurableColumns.includes(col)) : cols;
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
  const previousTables = tables.filter((t) => t !== "portal_access");
  const tableNames = JSON.stringify(doc.tables);
  check(tableNames === JSON.stringify(tables) || tableNames === JSON.stringify(previousTables));
  const savedTables = tableNames === JSON.stringify(tables) ? tables : previousTables;
  const expectedSchema = savedTables.map((t) => schema[tables.indexOf(t)]);
  const beforeArchive = expectedSchema.map((cols, i) =>
    savedTables[i] === "orders" ? cols.filter((col) => col !== "archived_at") : cols,
  );
  const oldSchema = beforeArchive.map((cols, i) =>
    cols.slice(0, cols.length - (addedColumns[savedTables[i]] || 0)),
  );
  const savedSchema = JSON.stringify(doc.schema);
  const legacy = savedSchema === JSON.stringify(oldSchema);
  const match = [expectedSchema, beforeArchive, oldSchema].find(
    (candidate) => savedSchema === JSON.stringify(candidate),
  );
  check(
    doc.version === 1 &&
      match &&
      doc.data.length === savedTables.length,
  );
  // Database identifiers come exclusively from the local schema. The file contains only bound data.
  const inserts = savedTables.map((t, i) => {
    const value = doc.data[i];
    const cols = match[i];
    check(
      typeof value === "string" &&
        value.startsWith("[") &&
        encoder.encode(value).length < TABLE_LIMIT,
    );
    return query(
      e,
      `INSERT INTO "${t}" (${cols.map((c) => '"' + c + '"').join(",")}) SELECT ${cols.map((_, j) => `json_extract(value,'$[${j}]')`).join(",")} FROM json_each(?)`,
      value,
    );
  });
  await e.DB.batch([
    ...tables
      .slice()
      .reverse()
      .map((t) => query(e, 'DELETE FROM "' + t + '"')),
    ...inserts,
    ...(legacy
      ? [
          query(
            e,
            `UPDATE subscriptions SET quota_bytes=(
      SELECT CAST(ROUND(MAX(l.volume_gb)*1073741824) AS INTEGER) FROM subscription_links l WHERE l.subscription_id=subscriptions.id
    ) WHERE (SELECT COUNT(DISTINCT p.kind) FROM subscription_links l JOIN panels p ON p.id=l.panel_id WHERE l.subscription_id=subscriptions.id)=2`,
          ),
        ]
      : []),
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
      name: storeFilename(),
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
function contentLength(response: Response) {
  const value = response.headers.get("content-length");
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}
export function guarded(response: Response, max: number) {
  check(response.body && (contentLength(response) ?? 0) <= max, "large", 413);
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
function documentForm(id: string, name: string, file: Blob) {
  const body = new FormData();
  body.append("chat_id", id);
  body.append("document", file, name);
  return { body };
}
async function backupUpload(
  e: Env,
  panel: number,
  id: string,
): Promise<RequestInit> {
  if (!panel) {
    const raw = await snapshot(e);
    return documentForm(
      id,
      storeFilename(),
      new Blob([raw], { type: "application/json" }),
    );
  }
  const { name, response, max } = await backupFile(e, panel);
  const length = contentLength(response);
  if (length === null) {
    const file = await new Response(
      guarded(response, Math.min(max, BUFFER_MAX)),
    ).blob();
    return documentForm(id, name, file);
  }
  check(response.body && length <= max, "large", 413);
  const boundary = "backup" + random();
  const header = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const footer = encoder.encode(`\r\n--${boundary}--\r\n`);
  const size = header.byteLength + length + footer.byteLength;
  let written = 0;
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        c.enqueue(header);
      },
      transform(chunk, c) {
        written += chunk.byteLength;
        check(written <= length, "upstream", 502);
        c.enqueue(chunk);
      },
      flush(c) {
        check(written === length, "upstream", 502);
        c.enqueue(footer);
      },
    }),
  );
  return {
    headers: {
      "Content-Type": "multipart/form-data; boundary=" + boundary,
      "Content-Length": String(size),
    },
    // Workers derives Content-Length from the body, ignoring a manually set header.
    body:
      typeof FixedLengthStream === "undefined"
        ? stream
        : stream.pipeThrough(new FixedLengthStream(size)),
  };
}
export async function sendBackup(e: Env, panel = 0) {
  const id = e.BACKUP_CHAT_ID || e.OWNER_ID;
  try {
    const r = await fetch(
      `https://api.telegram.org/bot${e.BOT_TOKEN}/sendDocument`,
      { method: "POST", ...(await backupUpload(e, panel, id)) },
    );
    check(r.ok && (await r.json<{ ok: boolean }>()).ok, "upstream");
    return { ok: true };
  } catch (err) {
    const owner = await one<{ lang: string }>(
      e,
      "SELECT lang FROM users WHERE telegram_id=?",
      Number(e.OWNER_ID),
    );
    const { t } = await locale(e, owner?.lang || "fa");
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
