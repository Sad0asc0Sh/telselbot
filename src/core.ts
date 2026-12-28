export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  ASSETS: Fetcher;
  BOT_TOKEN: string;
  OWNER_ID: string;
  WEBHOOK_SECRET: string;
  ADMIN_PASSWORD: string;
  ENCRYPTION_KEY: string;
  PUBLIC_URL: string;
  PORTAL_EDGE_ORIGIN?: string;
  PORTAL_PASSWORDS?: string;
  PORTAL_EDGE_SECRET?: string;
  BOT_USERNAME?: string;
  BACKUP_CHAT_ID?: string;
  AI?: {
    run(model: string, options: Record<string, unknown>): Promise<unknown>;
  };
}
export type App = {
  Bindings: Env;
  Variables: { user: User; actor: string; csrf: string; dnsRequestId?: string };
};
export interface User {
  telegram_id: number;
  name: string;
  lang: string;
  balance: number;
  banned: number;
}
export type Kind = "3x-ui" | "dn3-ui";
export interface Panel {
  id: number;
  name: string;
  kind: Kind;
  base_url: string;
  sub_base_url: string;
  token: string;
  dns_endpoints: string;
  enabled: number;
}
export interface Plan {
  user_limit: number;
  id: number;
  name: string;
  price: number;
  duration_days: number;
  volume_gb: number;
  start_on_first_use: number;
  trial: number;
  enabled: number;
  deleted_at?: number | null;
}
export type Reset = "never" | "week" | "day" | "month";
export interface Target {
  panel_id: number;
  inbound_ids: string;
  group_ids: string;
  speed_mbps: number;
  reset_mode: Reset;
  kind: Kind;
}
export interface Link extends Target {
  id: number;
  subscription_id: string;
  external_client_id: string | null;
  client_ip: string | null;
  client_name: string;
  status: string;
  sub_id: string | null;
  expires_at: number;
  duration_days: number;
  volume_gb: number;
  ip_expires_at: number;
  metered_bytes: number;
  // Subscription-wide total repeated on live rows returned by links().
  retired_bytes?: number;
  counter_bytes: number;
  quota_paused: number;
  ip_edge_verified?: number;
}
export interface Subscription {
  user_limit: number;
  id: string;
  telegram_id: number;
  plan_id: number;
  status: string;
  sub_token: string;
  quota_bytes: number | null;
}
export const DAY = 86400000;
export class Problem extends Error {
  constructor(
    public code: string,
    public status = 400,
    public retryAfter?: number,
  ) {
    super(code);
  }
}
export function check(
  value: unknown,
  code = "invalid",
  status = 400,
): asserts value {
  if (!value) throw new Problem(code, status);
}
export function integer(x: unknown, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(x);
  check(
    (typeof x === "number" || (typeof x === "string" && /^-?\d+$/.test(x))) &&
      Number.isSafeInteger(n) &&
      n >= min &&
      n <= max,
  );
  return n;
}
export function field(x: unknown, max = 120) {
  check(typeof x === "string" && x.trim() && x.length <= max);
  return x.trim();
}
export function https(value: string) {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Problem("https");
  }
  check(
    u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(u.hostname) &&
      !u.hostname.endsWith(".localhost"),
    "https",
  );
  return u.href.replace(/\/+$/, "");
}
export function base(e: Env) {
  return https(e.PUBLIC_URL);
}
// Subscription links may use the Iran ingress; app and webhook URLs must
// continue using base(e). Invalid optional configuration keeps old URLs alive.
export function subscriptionBase(e: Env) {
  try {
    const edge = https(e.PORTAL_EDGE_ORIGIN || "");
    if (new URL(edge).origin === edge) return edge;
  } catch {
    // No valid separate HTTPS origin.
  }
  return base(e);
}
export function subscriptionUrls(e: Env, token: string) {
  const url = subscriptionBase(e) + "/s/" + encodeURIComponent(token);
  return { raw: url + "?raw=1", page: url + "?view=page" };
}
export function query(e: Env, sql: string, ...values: unknown[]) {
  return values.length ? e.DB.prepare(sql).bind(...values) : e.DB.prepare(sql);
}
export function one<T>(e: Env, sql: string, ...p: unknown[]) {
  return query(e, sql, ...p).first<T>();
}
export async function required<T>(e: Env, sql: string, ...p: unknown[]) {
  const row = await one<T>(e, sql, ...p);
  check(row, "missing", 404);
  return row;
}
export async function rows<T>(e: Env, sql: string, ...p: unknown[]) {
  return (await query(e, sql, ...p).all<T>()).results;
}
export async function run(e: Env, sql: string, ...p: unknown[]) {
  return (await query(e, sql, ...p).run()).meta.changes;
}
export function audit(e: Env, actor: string, action: string) {
  return run(
    e,
    "INSERT INTO audit_logs(actor,action,created_at) VALUES(?,?,?)",
    actor,
    action,
    Date.now(),
  );
}
export async function user(e: Env, id: number, name: string) {
  integer(id);
  const found = await one<User>(
    e,
    "SELECT * FROM users WHERE telegram_id=?",
    id,
  );
  const u =
    found?.name === name.slice(0, 100)
      ? found
      : await required<User>(
          e,
          "INSERT INTO users(telegram_id,name,created_at) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET name=excluded.name RETURNING *",
          id,
          name.slice(0, 100),
          Date.now(),
        );
  check(!u.banned, "banned", 403);
  return u;
}
export async function getKV<T>(e: Env, key: string) {
  return e.CACHE.get<T>(key, "json").catch(() => null);
}
export async function putKV(e: Env, key: string, value: unknown, ttl = 90) {
  await e.CACHE.put(key, JSON.stringify(value), {
    expirationTtl: Math.max(ttl, 60),
  }).catch(() => undefined);
}
export async function cache<T>(
  e: Env,
  key: string,
  load: () => Promise<T>,
  ttl = 90,
) {
  const hit = await getKV<T>(e, key);
  if (hit !== null) return hit;
  const data = await load();
  await putKV(e, key, data, ttl);
  return data;
}
export async function rate(e: Env, key: string, max: number, seconds = 60) {
  const window = Math.floor(Date.now() / (1000 * seconds));
  const k = "rate:" + key + ":" + window;
  const limited = () => new Problem("slow", 429,
    Math.max(1, (window + 1) * seconds - Math.floor(Date.now() / 1000)));
  if (((await getKV<number>(e, k)) ?? 0) >= max) throw limited();
  const { count } = await required<{ count: number }>(
    e,
    "INSERT INTO events(key,expires_at) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count",
    k,
    Date.now() + seconds * 2000,
  );
  if (count === max) await putKV(e, k, count, seconds);
  if (count > max) throw limited();
}
export const encoder = new TextEncoder();
export function encode(data: Uint8Array) {
  if (typeof data.toBase64 === "function") return data.toBase64();
  let raw = "";
  for (let i = 0; i < data.length; i += 8192)
    raw += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(raw);
}
export function decode(v: string) {
  return typeof Uint8Array.fromBase64 === "function"
    ? Uint8Array.fromBase64(v)
    : Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
}
export function random(n = 18) {
  return encode(crypto.getRandomValues(new Uint8Array(n)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function equal(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
export async function hmac(k: string | ArrayBuffer, s: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    typeof k === "string" ? encoder.encode(k) : k,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, encoder.encode(s));
}
export function hex(x: ArrayBuffer) {
  return Array.from(new Uint8Array(x), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
async function aes(e: Env) {
  const bytes = decode(e.ENCRYPTION_KEY);
  check(bytes.length === 32, "setup", 503);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
export async function seal(e: Env, value: string, context: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    await aes(e),
    encoder.encode(value),
  );
  return "v1." + encode(iv) + "." + encode(new Uint8Array(out));
}
export async function open(e: Env, value: string, context: string) {
  const [v, i, c, ...extra] = value.split(".");
  check(v === "v1" && i && c && !extra.length, "invalid");
  return new TextDecoder().decode(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: decode(i),
        additionalData: encoder.encode(context),
      },
      await aes(e),
      decode(c),
    ),
  );
}
export async function bounded(r: Response, size = 2_000_000) {
  const len = r.headers.get("content-length");
  check(r.body && (!len || Number(len) <= size), "large", 413);
  let total = 0;
  const body = r.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(buf, c) {
        total += buf.length;
        check(total <= size, "large", 413);
        c.enqueue(buf);
      },
    }),
  );
  return new Response(body).text();
}
