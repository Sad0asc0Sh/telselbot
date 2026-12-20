import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  base,
  check,
  equal,
  hex,
  hmac,
  integer,
  one,
  random,
  rate,
  user,
  type App,
  type Env,
} from "./core";
import { on, settings } from "./config/settings-schema";
import { joined } from "./telegram/api";
type C = Context<App>;
export function origin(c: C) {
  const url = new URL(c.req.url);
  check(
    c.req.header("Origin") === url.origin &&
      (url.origin === base(c.env) ||
        ["localhost", "127.0.0.1"].includes(url.hostname)),
    "auth",
    403,
  );
}
export async function initData(e: Env, raw: string) {
  check(raw && raw.length < 10000 && e.BOT_TOKEN, "auth", 401);
  const p = new URLSearchParams(raw),
    hash = p.get("hash") || "";
  p.delete("hash");
  const entries = [...p.keys()];
  check(new Set(entries).size === entries.length, "auth", 401);
  const data = entries
    .sort()
    .map((k) => k + "=" + p.get(k))
    .join("\n");
  const signed = hex(await hmac(await hmac("WebAppData", e.BOT_TOKEN), data));
  check(equal(signed, hash), "auth", 401);
  const age = Date.now() / 1000 - Number(p.get("auth_date"));
  check(age >= -30 && age <= 3600, "timeout", 401);
  const who = JSON.parse(p.get("user") || "{}");
  return {
    id: integer(who.id),
    name: String(who.first_name || who.username || who.id),
  };
}
export async function isAdmin(e: Env, id: number) {
  return (
    String(id) === e.OWNER_ID ||
    !!(await one(e, "SELECT role FROM admins WHERE telegram_id=?", id))
  );
}
const cookie = "__Host-telsel";
const sign = async (e: Env, body: string) =>
  hex(await hmac(e.ENCRYPTION_KEY, "admin|" + e.ADMIN_PASSWORD + "|" + body));
export async function login(c: C) {
  origin(c);
  const e = c.env;
  await rate(
    e,
    "login:" + (c.req.header("cf-connecting-ip") || "local"),
    6,
    300,
  );
  const { password } = await c.req.json<{ password: string }>();
  check(
    e.ADMIN_PASSWORD?.length >= 12 &&
      e.ENCRYPTION_KEY &&
      typeof password === "string" &&
      equal(e.ADMIN_PASSWORD, password),
    "auth",
    401,
  );
  const csrf = random(24),
    payload = csrf + "." + (Date.now() + 28800000);
  setCookie(c, cookie, payload + "." + (await sign(e, payload)), {
    httpOnly: true,
    sameSite: "Strict",
    secure: true,
    path: "/",
    maxAge: 28800,
  });
  return c.json({ csrf });
}
export async function adminAuth(c: C) {
  const e = c.env;
  if (c.req.method !== "GET") origin(c);
  const raw = c.req.header("X-Telegram-Init-Data");
  if (raw) {
    const u = await initData(e, raw);
    check(await isAdmin(e, u.id), "auth", 403);
    c.set("actor", String(u.id));
    c.set("csrf", "telegram");
    return;
  }
  const [csrf, time, sig] = (getCookie(c, cookie) || "").split(".");
  check(
    csrf &&
      +time > Date.now() &&
      sig &&
      e.ADMIN_PASSWORD &&
      e.ENCRYPTION_KEY &&
      equal(sig, await sign(e, csrf + "." + time)),
    "auth",
    401,
  );
  if (c.req.method !== "GET")
    check(equal(csrf, c.req.header("X-CSRF-Token") || ""), "auth", 403);
  c.set("actor", "web");
  c.set("csrf", csrf);
}
export async function miniAuth(c: C) {
  if (c.req.method !== "GET") origin(c);
  const u = await initData(c.env, c.req.header("X-Telegram-Init-Data") || "");
  const s = await settings(c.env);
  check(on(s, "miniapp_enabled"), "disabled", 403);
  check(await joined(c.env, s, u.id), "join", 403);
  c.set("user", await user(c.env, u.id, u.name));
}
export function logout(c: C) {
  setCookie(c, cookie, "", {
    secure: true,
    httpOnly: true,
    path: "/",
    maxAge: 0,
  });
  return c.json({ ok: true });
}
