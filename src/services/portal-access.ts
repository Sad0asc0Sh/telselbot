import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import qrcode from "qrcode-generator";
import { settings } from "../config/settings-schema";
import { redeemPair, startPair } from "./portal-pair";
import {
  check,
  encoder,
  equal,
  hex,
  hmac,
  one,
  random,
  rate,
  run,
  subscriptionBase,
  type App,
  type Env,
} from "../core";

const aliasPattern = /^[A-Za-z0-9_-]{11}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const sessionSeconds = 12 * 60 * 60;

interface Access {
  subscription_id: string;
  alias: string;
  password_salt: string | null;
  password_hash: string | null;
  reset_hash: string | null;
  reset_until: number;
  session_hash: string | null;
  session_until: number;
}

type C = Context<App>;
export const shortAlias = (value: string) => aliasPattern.test(value);
export const portalPasswordEnabled = (e: Env) => e.PORTAL_PASSWORDS === "1";
const path = (alias: string) => "/s/" + alias;
const cookie = "__Secure-telsel-portal";
const getById = (e: Env, id: string) =>
  one<Access>(e, "SELECT * FROM portal_access WHERE subscription_id=?", id);
const digest = async (e: Env, purpose: string, value: string) =>
  hex(await hmac(e.ENCRYPTION_KEY, "portal:" + purpose + ":" + value));

export async function shortPortal(e: Env, id: string) {
  if (!portalPasswordEnabled(e)) return null;
  let a = await getById(e, id);
  for (let attempt = 0; !a && attempt < 3; attempt++) {
    await run(
      e,
      "INSERT OR IGNORE INTO portal_access(subscription_id, alias) VALUES(?,?)",
      id,
      random(8),
    );
    a = await getById(e, id);
  }
  check(a, "portal_unavailable", 503);
  return {
    url: subscriptionBase(e) + path(a.alias),
    configured: !!a.password_hash,
  };
}

export async function issuePortalLink(e: Env, id: string, uid: number) {
  const owner = await one<{ id: string }>(
    e,
    `SELECT s.id FROM subscriptions s JOIN users u ON u.telegram_id=s.telegram_id
      WHERE s.id=? AND s.telegram_id=? AND u.banned=0 AND s.status NOT IN ('deleted','processing')`,
    id,
    uid,
  );
  check(owner, "missing", 404);
  const a = await shortPortal(e, id);
  check(a, "missing", 404);
  const token = random(32),
    now = Date.now();
  const changed = await run(
    e,
    "UPDATE portal_access SET reset_hash=?, reset_until=?, issued_at=? WHERE subscription_id=? AND issued_at<=?",
    await digest(e, "reset", token),
    now + 15 * 60_000,
    now,
    id,
    now - 60_000,
  );
  check(changed === 1, "slow", 429);
  return a.url + "?recover=1#reset=" + token;
}

export async function aliasAccess(e: Env, alias: string) {
  if (!shortAlias(alias)) return null;
  return one<Access & { sub_token: string }>(
    e,
    `SELECT a.*,s.sub_token FROM portal_access a JOIN subscriptions s ON a.subscription_id=s.id
      JOIN users u ON u.telegram_id=s.telegram_id
      WHERE a.alias=? AND u.banned=0 AND s.status NOT IN ('deleted','processing')`,
    alias,
  );
}

export async function legacyPortalRedirect(e: Env, token: string) {
  if (!tokenPattern.test(token)) return null;
  return one<{ alias: string }>(
    e,
    "SELECT a.alias FROM portal_access a JOIN subscriptions s ON s.id=a.subscription_id WHERE s.sub_token=?",
    token,
  );
}

export async function portalSession(c: C, a: Access) {
  const value = getCookie(c, cookie);
  if (!value || !tokenPattern.test(value) || a.session_until <= Date.now())
    return null;
  const hash = await digest(c.env, "session", value);
  return equal(hash, a.session_hash || "") ? hash : null;
}

async function passwordHash(e: Env, password: string, salt: string) {
  const secret = await hmac(e.ENCRYPTION_KEY, "portal:password:" + password);
  const key = await crypto.subtle.importKey("raw", secret, "PBKDF2", false, [
    "deriveBits",
  ]);
  return hex(
    await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt: encoder.encode(salt),
        iterations: 100_000,
      },
      key,
      256,
    ),
  );
}

export function portalLoginView(c: C, alias: string, failed = false) {
  const root = path(alias); // Alias is constrained to the safe route alphabet.
  const bot = c.env.BOT_USERNAME;
  const recovery =
    bot && /^[A-Za-z0-9_]+$/.test(bot)
      ? `<a href="https://t.me/${bot}?start=services">سرویس‌های من در ربات</a>`
      : "«سرویس‌های من» در ربات";
  return c.html(
    `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>ورود به پنل اشتراک</title>
  <style>body{font:1rem system-ui;background:#f3f6fc;color:#172338;margin:0;padding:1rem}
  main{max-width:24rem;margin:8vh auto;background:white;padding:1.5rem;border-radius:1rem}
  label,button,input{display:block;width:100%;box-sizing:border-box;margin:.6rem 0;padding:.55rem;font:inherit}
  button{background:#1748b6;color:white;border:0;border-radius:.5rem;cursor:pointer}
  input{border:1px solid #8795a9;border-radius:.5rem}p{line-height:1.6}</style></head>
  <body><main><h1>پنل اشتراک</h1><p>کد اشتراک: <bdi>${alias}</bdi></p>
  ${failed ? '<p role="alert">ورود انجام نشد. رمز را بررسی کنید یا از ربات لینک تازه بگیرید.</p>' : ""}
  ${
    portalPasswordEnabled(c.env)
      ? `<form action="${root}/access" method="post">
  <input type="hidden" name="mode" value="pair"><button type="submit">ورود با تأیید تلگرام</button>
  </form>`
      : ""
  }
  <form id="portal-sign-in" action="${root}/access" method="post">
  <input type="hidden" name="mode" value="login">
  <label>رمز پنل <input type="password" name="password" required maxlength="128" autocomplete="current-password"></label>
  <button type="submit">ورود</button></form>
  <form id="portal-reset" hidden action="${root}/access" method="post">
  <input type="hidden" name="mode" value="reset"><input type="hidden" name="token">
  <label>رمز جدید، حداقل ۱۵ کاراکتر <input type="password" name="password" required minlength="15" maxlength="128" autocomplete="new-password"></label>
  <label>تکرار رمز <input type="password" name="confirm" required minlength="15" maxlength="128" autocomplete="new-password"></label>
  <button type="submit">ذخیرهٔ رمز جدید</button></form>
  <p>اگر ورود با رمز را ترجیح می‌دهید، در ${recovery} سرویس را باز کنید و «فعال‌سازی یا بازیابی رمز» را بزنید.</p>
  </main><script type="module" src="/portal.js"></script></body></html>`,
    failed ? 400 : 200,
  );
}

async function pairView(c: C, a: Access) {
  const s = await settings(c.env);
  const bot = s.bot_username || c.env.BOT_USERNAME || "";
  check(/^[A-Za-z0-9_]{5,32}$/.test(bot), "setup", 503);
  const { challenge, browserSecret, code } = await startPair(
    c.env,
    a.subscription_id,
  );
  const root = path(a.alias);
  const link = "https://t.me/" + bot + "?start=pair_" + challenge;
  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  return c.html(`<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>تأیید ورود</title>
    <style>body{font:1rem system-ui;background:#f3f6fc;color:#172338;margin:0;padding:1rem}
    main{max-width:24rem;margin:6vh auto;background:white;padding:1.5rem;border-radius:1rem;text-align:center}
    p{line-height:1.7}strong{font-size:2rem;letter-spacing:.25em}
    img{display:block;margin:1rem auto}a{display:block;margin:.7rem} [hidden]{display:none}</style></head>
    <body><main id="portal-pair" data-challenge="${challenge}" data-browser-secret="${browserSecret}" data-action="${root}/access" data-done="${root}">
    <h1>تأیید ورود</h1><p>با گوشی کد QR را اسکن کنید. در ربات بررسی کنید عدد زیر یکی است، بعد «تأیید ورود» را بزنید.</p>
    <strong dir="ltr">${code}</strong><img src="${qr.createDataURL(4, 16)}" alt="کد QR برای بازکردن درخواست در تلگرام">
    <a href="${link}" target="_blank" rel="noopener noreferrer">باز کردن ربات (اگر روی همین دستگاه است)</a>
    <p id="pair-status" aria-live="polite">منتظر تأیید در تلگرام… این درخواست ۵ دقیقه اعتبار دارد.</p>
    <a href="${root}">بازگشت و شروع دوباره</a>
    <noscript>برای دریافت تأیید ورود، جاوااسکریپت مرورگر باید فعال باشد.</noscript>
    </main><script type="module" src="/portal.js"></script></body></html>`);
}

function setPortalSession(c: C, alias: string, session: string) {
  setCookie(c, cookie, session, {
    path: path(alias),
    maxAge: sessionSeconds,
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
  });
}

export async function portalAccessPost(
  c: C,
  expectedOrigin: string,
  ip: string,
) {
  const alias = c.req.param("token") || "",
    e = c.env;
  check(shortAlias(alias), "missing", 404);
  check(c.req.header("Origin") === expectedOrigin, "auth", 403);
  check(
    c.req.header("Content-Type")?.split(";")[0] ===
      "application/x-www-form-urlencoded",
    "invalid",
    400,
  );
  const raw = await c.req.text();
  check(raw.length <= 4096, "large", 413);
  const body = new URLSearchParams(raw);
  const mode = body.get("mode"),
    password = body.get("password") || "";
  if (mode !== "pair-poll")
    await rate(e, "portal:ip:" + (await digest(e, "ip", ip)), 25, 60);
  const a = await aliasAccess(e, alias);
  if (!a) return portalLoginView(c, alias, true);
  const now = Date.now();
  if (mode === "pair" || mode === "pair-poll") {
    check(portalPasswordEnabled(e), "missing", 404);
    if (mode === "pair") return pairView(c, a);
    const session = random(32);
    const outcome = await redeemPair(
      e,
      a.subscription_id,
      body.get("challenge") || "",
      body.get("proof") || "",
      await digest(e, "session", session),
      now + sessionSeconds * 1000,
    );
    if (outcome === "pending") return c.json({ state: "pending" }, 202);
    if (outcome !== "ok") return c.json({ state: "expired" }, 410);
    setPortalSession(c, alias, session);
    return c.json({ state: "ready" });
  }
  if (mode === "logout") {
    const hash = await portalSession(c, a);
    if (hash)
      await run(
        e,
        "UPDATE portal_access SET session_hash=NULL, session_until=0 WHERE subscription_id=? AND session_hash=?",
        a.subscription_id,
        hash,
      );
    setCookie(c, cookie, "", {
      path: path(alias),
      maxAge: 0,
      secure: true,
      httpOnly: true,
      sameSite: "Strict",
    });
    return c.redirect(path(alias), 303);
  }
  if (password.length < 15 || password.length > 128)
    return portalLoginView(c, alias, true);
  const session = random(32),
    sessionHash = await digest(e, "session", session);
  let changed = 0;
  if (mode === "reset") {
    const token = body.get("token") || "";
    if (
      body.get("confirm") !== password ||
      !tokenPattern.test(token) ||
      a.reset_until <= now ||
      !equal(await digest(e, "reset", token), a.reset_hash || "")
    )
      return portalLoginView(c, alias, true);
    const salt = random(18),
      hash = await passwordHash(e, password, salt);
    changed = await run(
      e,
      `UPDATE portal_access
      SET password_salt=?, password_hash=?, reset_hash=NULL, reset_until=0, session_hash=?, session_until=?
      WHERE subscription_id=? AND reset_hash=? AND reset_until>?`,
      salt,
      hash,
      sessionHash,
      now + sessionSeconds * 1000,
      a.subscription_id,
      a.reset_hash,
      Date.now(),
    );
  } else if (mode === "login") {
    await rate(e, "portal:account:" + a.subscription_id, 12, 900);
    if (
      !a.password_salt ||
      !equal(
        await passwordHash(e, password, a.password_salt),
        a.password_hash || "",
      )
    )
      return portalLoginView(c, alias, true);
    changed = await run(
      e,
      `UPDATE portal_access SET session_hash=?, session_until=?
      WHERE subscription_id=? AND password_salt=? AND password_hash=?`,
      sessionHash,
      now + sessionSeconds * 1000,
      a.subscription_id,
      a.password_salt,
      a.password_hash,
    );
  }
  if (changed !== 1) return portalLoginView(c, alias, true);
  setPortalSession(c, alias, session);
  return c.redirect(path(alias), 303);
}
