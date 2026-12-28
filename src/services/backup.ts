import {
  audit,
  check,
  encoder,
  one,
  open,
  Problem,
  query,
  random,
  rows,
  run,
  seal,
  type Env,
  type Panel,
} from "../core";
import { settings } from "../config/settings-schema";
import { provider } from "../providers";
import { locale } from "../i18n";
import { send, telegram } from "../telegram/api";
import { toJalali } from "../utils/jalali";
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
  "subscription_devices",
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
function snapshotTables(names: string[]) {
  const known = [tables, tables.filter(t => t !== "subscription_devices")];
  const match = [...known, ...known.map(list => list.filter(t => t !== "portal_access"))]
    .find(list => JSON.stringify(list) === JSON.stringify(names));
  check(match);
  return match;
}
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
        `WITH records AS (SELECT json_array(${schema[i].map((c) => '"' + c + '"').join(",")}) AS item FROM "${t}"${t === "subscription_devices" ? " WHERE approved_at IS NOT NULL" : ""})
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
function matchSnapshotSchema(
  schema: string[][],
  savedTables: string[],
  docSchema: string[][],
) {
  const expectedSchema = savedTables.map((t) => {
    const cols = schema[tables.indexOf(t)];
    return savedTables.includes("subscription_devices") ? cols : cols.filter(c => c !== "user_limit");
  });
  const omit = (base: string[][], colsByTable: Record<string, string[]>) =>
    base.map((cols, i) => {
      const drop = colsByTable[savedTables[i]];
      return drop ? cols.filter((col) => !drop.includes(col)) : cols;
    });
  const stripLegacy = (base: string[][]) =>
    base.map((cols, i) =>
      cols.slice(0, cols.length - (addedColumns[savedTables[i]] || 0)),
    );
  const beforeSoftDelete = omit(expectedSchema, {
    plans: ["deleted_at"],
    categories: ["deleted_at"],
  });
  const beforeEdgeVerified = omit(beforeSoftDelete, {
    subscription_links: ["ip_edge_verified"],
  });
  const beforeArchive = omit(expectedSchema, { orders: ["archived_at"] });
  const beforeArchivePre0008 = omit(beforeSoftDelete, {
    orders: ["archived_at"],
  });
  const beforeArchivePre0007 = omit(beforeEdgeVerified, {
    orders: ["archived_at"],
  });
  const candidates = [
    { cols: expectedSchema, legacy: false },
    { cols: beforeSoftDelete, legacy: false },
    { cols: beforeEdgeVerified, legacy: false },
    { cols: beforeArchive, legacy: false },
    { cols: beforeArchivePre0008, legacy: false },
    { cols: beforeArchivePre0007, legacy: false },
    { cols: stripLegacy(beforeArchive), legacy: true },
    { cols: stripLegacy(beforeArchivePre0008), legacy: true },
    { cols: stripLegacy(beforeArchivePre0007), legacy: true },
  ];
  const savedSchema = JSON.stringify(docSchema);
  return (
    candidates.find(
      (candidate) => JSON.stringify(candidate.cols) === savedSchema,
    ) ?? null
  );
}
export async function restore(e: Env, file: string, mapping?: string) {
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
  const savedTables = snapshotTables(doc.tables);
  const matched = matchSnapshotSchema(schema, savedTables, doc.schema);
  check(
    doc.version === 1 &&
      matched &&
      doc.data.length === savedTables.length,
  );
  const { cols: match, legacy } = matched;
  if (mapping !== undefined) {
    const index = savedTables.indexOf("panels");
    const cols = match[index];
    const records = JSON.parse(doc.data[index]) as unknown[][];
    const targets = await recoveryTargets(e, cols, records);
    check(targets.every(t => t.destination) &&
      JSON.stringify(targets.map(t => t.info)) === mapping, "conflict", 409);
    for (const [i, target] of targets.entries()) {
      const destination = target.destination!;
      const panel = await provider(e, destination.id, true);
      check(await panel.testConnection(), "upstream", 502);
      for (const col of ["base_url","sub_base_url","token","dns_endpoints"] as const)
        if (cols.includes(col)) records[i][cols.indexOf(col)] = destination[col];
    }
    doc.data[index] = JSON.stringify(records);
  }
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
  const restored = await rows<{id:number}>(e,"SELECT id FROM panels");
  await Promise.all(
    ["settings", "languages", ...restored.flatMap(p=>["dns:"+p.id,"options:"+p.id])].map((k) =>
      e.CACHE.delete(k).catch(() => undefined),
    ),
  );
  return { ok: true };
}

async function recoveryTargets(e:Env, cols:string[], records:unknown[][]) {
  const panels = await rows<Panel>(e,"SELECT * FROM panels");
  const used = new Set<number>();
  return records.map(row=>{
    const source=Object.fromEntries(cols.map((col,i)=>[col,row[i]]));
    check(typeof source.id==="number" && Number.isSafeInteger(source.id) &&
      typeof source.name==="string" && ["3x-ui","dn3-ui"].includes(String(source.kind)));
    const matches=panels.filter(p=>p.name===source.name && p.kind===source.kind);
    const destination=matches.length===1 ? matches[0] : undefined;
    if(destination) {
      check(!used.has(destination.id),"conflict",409);
      used.add(destination.id);
    }
    return {destination,info:{id:source.id,name:source.name,kind:source.kind,
      target:destination?.id || null,host:destination ? new URL(destination.base_url).host : null}};
  });
}

export async function recoveryPlan(e:Env,file:string) {
  const preview=await inspectSnapshot(e,file);
  const doc=JSON.parse(await open(e,JSON.parse(file).encrypted,"store-snapshot-v1"));
  const i=doc.tables.indexOf("panels");
  const targets=await recoveryTargets(e,doc.schema[i],JSON.parse(doc.data[i]));
  return {preview,panels:targets.map(t=>t.info)};
}
export interface SnapshotPreview {
  created: number;
  counts: {
    users: number;
    subscriptions: number;
    orders: number;
    panels: number;
    plans: number;
  };
}

export async function inspectSnapshot(
  e: Env,
  file: string,
): Promise<SnapshotPreview> {
  check(file.length <= 10000000, "large", 413);
  let doc: {
    version: number;
    created?: number;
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
  const savedTables = snapshotTables(doc.tables);
  const matched = matchSnapshotSchema(schema, savedTables, doc.schema);
  check(
    doc.version === 1 && matched && doc.data.length === savedTables.length,
  );
  const countOf = (name: string) => {
    const idx = savedTables.indexOf(name);
    if (idx < 0) return 0;
    try {
      const parsed = JSON.parse(doc.data[idx]);
      return Array.isArray(parsed) ? parsed.length : 0;
    } catch {
      return 0;
    }
  };
  return {
    created: Number(doc.created) || 0,
    counts: {
      users: countOf("users"),
      subscriptions: countOf("subscriptions"),
      orders: countOf("orders"),
      panels: countOf("panels"),
      plans: countOf("plans"),
    },
  };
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
function documentForm(
  id: string,
  name: string,
  file: Blob,
  caption = "",
  threadId?: number,
) {
  const body = new FormData();
  body.append("chat_id", id);
  if (threadId) body.append("message_thread_id", String(threadId));
  if (caption) body.append("caption", caption.slice(0, 1024));
  body.append("document", file, name);
  return { body };
}
function formatBackupSize(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
async function backupCaption(
  e: Env,
  panel: number,
  bytes?: number | null,
  customLabel?: string,
) {
  const owner = await one<{ lang: string }>(
    e,
    "SELECT lang FROM users WHERE telegram_id=?",
    Number(e.OWNER_ID),
  );
  const lang = owner?.lang || "fa";
  const isFa = lang === "fa";
  const { t } = await locale(e, lang);
  const nowStr = isFa ? toJalali(Date.now(), true) : new Date().toISOString().slice(0, 16).replace("T", " ");
  if (!panel) {
    const counts = await one<{ users: number; subs: number; orders: number; panels: number }>(
      e,
      `SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM subscriptions WHERE status IN ('active','pending_ip')) AS subs,
        (SELECT COUNT(*) FROM orders) AS orders,
        (SELECT COUNT(*) FROM panels) AS panels`,
    );
    const lines = [
      `🗄 ${customLabel || `${t.backup} · ${t.store}`}`,
      `📅 ${nowStr}`,
      ...(bytes ? [`📦 ${formatBackupSize(bytes)}`] : []),
      ...(counts
        ? [
            `👥 ${counts.users} · 📦 ${counts.subs} · 🧾 ${counts.orders} · 🖥 ${counts.panels}`,
          ]
        : []),
    ];
    return lines.join("\n");
  }
  const panelInfo = await one<{ name: string; kind: string }>(
    e,
    "SELECT name,kind FROM panels WHERE id=?",
    panel,
  );
  const lines = [
    `🖥 ${customLabel || `${t.backup} · ${panelInfo ? `${panelInfo.name} (${panelInfo.kind})` : "#" + panel}`}`,
    `📅 ${nowStr}`,
    ...(bytes ? [`📦 ${formatBackupSize(bytes)}`] : []),
  ];
  return lines.join("\n");
}
async function backupUpload(
  e: Env,
  panel: number,
  id: string,
  opts: { caption?: string; threadId?: number } = {},
): Promise<{ init: RequestInit; size: number | null }> {
  if (!panel) {
    const raw = await snapshot(e);
    const bytes = encoder.encode(raw).byteLength;
    const caption = opts.caption ?? (await backupCaption(e, 0, bytes));
    return {
      init: documentForm(
        id,
        storeFilename(),
        new Blob([raw], { type: "application/json" }),
        caption,
        opts.threadId,
      ),
      size: bytes,
    };
  }
  const { name, response, max } = await backupFile(e, panel);
  const length = contentLength(response);
  if (length === null) {
    const file = await new Response(
      guarded(response, Math.min(max, BUFFER_MAX)),
    ).blob();
    const caption = opts.caption ?? (await backupCaption(e, panel, file.size));
    return {
      init: documentForm(id, name, file, caption, opts.threadId),
      size: file.size,
    };
  }
  check(response.body && length <= max, "large", 413);
  const caption = opts.caption ?? (await backupCaption(e, panel, length));
  const boundary = "backup" + random();
  let headStr = `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${id}\r\n`;
  if (opts.threadId)
    headStr += `--${boundary}\r\nContent-Disposition: form-data; name="message_thread_id"\r\n\r\n${opts.threadId}\r\n`;
  if (caption)
    headStr += `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption.slice(0, 1024)}\r\n`;
  headStr += `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const header = encoder.encode(headStr);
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
    init: {
      headers: {
        "Content-Type": "multipart/form-data; boundary=" + boundary,
        "Content-Length": String(size),
      },
      // Workers derives Content-Length from the body, ignoring a manually set header.
      body:
        typeof FixedLengthStream === "undefined"
          ? stream
          : stream.pipeThrough(new FixedLengthStream(size)),
    },
    size: length,
  };
}
export interface BackupStatus {
  ok: boolean;
  panel: number;
  at: number;
  size?: number | null;
  error?: string;
}
export async function lastBackupStatus(e: Env): Promise<BackupStatus | null> {
  const row = await one<{ value: string }>(
    e,
    "SELECT value FROM jobs WHERE key='backup_status'",
  );
  if (!row) return null;
  try {
    return JSON.parse(row.value) as BackupStatus;
  } catch {
    return null;
  }
}
export async function sendBackup(
  e: Env,
  panel = 0,
  opts: { label?: string; skipSecondary?: boolean } = {},
) {
  const id = e.BACKUP_CHAT_ID || e.OWNER_ID;
  const s = await settings(e).catch(() => ({} as Record<string, string>));
  const rawTopic = s.backup_topic_id?.trim() || "";
  const threadId =
    rawTopic && /^\d+$/.test(rawTopic) && id.startsWith("-")
      ? Number(rawTopic)
      : undefined;
  try {
    const customCaption = opts.label
      ? await backupCaption(e, panel, undefined, opts.label)
      : undefined;
    const { init, size } = await backupUpload(e, panel, id, {
      caption: customCaption,
      threadId,
    });
    const r = await fetch(
      `https://api.telegram.org/bot${e.BOT_TOKEN}/sendDocument`,
      { method: "POST", ...init },
    );
    check(r.ok && (await r.json<{ ok: boolean }>()).ok, "upstream");
    await run(
      e,
      "INSERT OR REPLACE INTO jobs VALUES('backup_status',?)",
      JSON.stringify({ ok: true, panel, at: Date.now(), size }),
    ).catch(() => undefined);
    const secondary = !opts.skipSecondary
      ? (s.backup_secondary_chat_id || "").trim()
      : "";
    if (secondary && secondary !== String(id)) {
      try {
        const sec = await backupUpload(e, panel, secondary, {
          caption: customCaption,
        });
        const sr = await fetch(
          `https://api.telegram.org/bot${e.BOT_TOKEN}/sendDocument`,
          { method: "POST", ...sec.init },
        );
        if (!sr.ok || !(await sr.json<{ ok: boolean }>()).ok)
          await audit(e, "backup", "secondary-failed:" + panel);
      } catch {
        await audit(e, "backup", "secondary-failed:" + panel);
      }
    }
    return { ok: true, size };
  } catch (err) {
    const code = err instanceof Problem ? err.code : "error";
    await run(
      e,
      "INSERT OR REPLACE INTO jobs VALUES('backup_status',?)",
      JSON.stringify({ ok: false, panel, at: Date.now(), error: code }),
    ).catch(() => undefined);
    const owner = await one<{ lang: string }>(
      e,
      "SELECT lang FROM users WHERE telegram_id=?",
      Number(e.OWNER_ID),
    );
    const { t } = await locale(e, owner?.lang || "fa");
    await send(
      e,
      id,
      `${t.backup} #${panel}\n${code === "large" ? t.large : t.error}`,
      [],
      undefined,
      { threadId },
    ).catch(() => undefined);
    throw err;
  }
}
export async function backupAll(e: Env) {
  const panels = await rows<{ id: number; name: string }>(
    e,
    "SELECT id,name FROM panels WHERE enabled=1 ORDER BY id LIMIT 25",
  );
  const targets = [{ id: 0, name: "store" }, ...panels];
  const results: { id: number; name: string; ok: boolean }[] = [];
  for (const target of targets) {
    try {
      await sendBackup(e, target.id);
      results.push({ ...target, ok: true });
    } catch {
      results.push({ ...target, ok: false });
    }
  }
  return results;
}
export async function restoreFile(
  e: Env,
  id: number,
  file: Blob,
  password = "",
  mapping?: string,
) {
  if (!id) {
    check(file.size <= 10000000, "large", 413);
    return restore(e, await file.text(), mapping);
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
async function downloadTelegramFile(e: Env, fileId: string) {
  const { file_path } = await telegram<{ file_path: string }>(e, "getFile", {
    file_id: fileId,
  });
  check(file_path);
  const f = await fetch(
    "https://api.telegram.org/file/bot" + e.BOT_TOKEN + "/" + file_path,
    { redirect: "error" },
  );
  check(f.ok);
  return new Response(guarded(f, 20 * 1024 * 1024)).blob();
}
export async function inspectTelegramRestore(
  e: Env,
  panel: number,
  fileId: string,
) {
  const blob = await downloadTelegramFile(e, fileId);
  if (!panel) {
    const preview = await inspectSnapshot(e, await blob.text());
    return { kind: "store" as const, size: blob.size, preview };
  }
  const p = await provider(e, panel, true);
  const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  if (p.kind === "3x-ui") {
    const magic = new TextDecoder().decode(head);
    check(magic.startsWith("SQLite format 3"), "invalid");
  } else {
    // zstd frame magic: 0x28 0xB5 0x2F 0xFD
    check(
      head.length >= 4 &&
        head[0] === 0x28 &&
        head[1] === 0xb5 &&
        head[2] === 0x2f &&
        head[3] === 0xfd,
      "invalid",
    );
  }
  return { kind: p.kind, size: blob.size };
}
export async function restoreTelegram(
  e: Env,
  panel: number,
  fileId: string,
  safetyBackup = false,
) {
  const blob = await downloadTelegramFile(e, fileId);
  if (!panel) {
    const text = await blob.text();
    await inspectSnapshot(e, text);
    if (safetyBackup) {
      const owner = await one<{ lang: string }>(
        e,
        "SELECT lang FROM users WHERE telegram_id=?",
        Number(e.OWNER_ID),
      );
      const { t } = await locale(e, owner?.lang || "fa");
      await sendBackup(e, 0, {
        label: t.backupPreRestore,
        skipSecondary: true,
      }).catch(() => undefined);
    }
    return restore(e, text);
  }
  return restoreFile(e, panel, blob);
}
