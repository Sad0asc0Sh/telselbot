import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import qrcode from "qrcode-generator";
import { settings } from "../config/settings-schema";
import { pairTtl, redeemPair, startPair } from "./portal-pair";
import {
  accessWarning,
  fullWarning,
  leaseMs,
  maskedIp,
  networkHash,
} from "./device-access";
import { btn, resolveBotUsername, send } from "../telegram/api";
import { telegramAction } from "../telegram/commands";
import {
  check,
  equal,
  hex,
  hmac,
  one,
  Problem,
  query,
  random,
  rate,
  run,
  subscriptionBase,
  type App,
  type Env,
} from "../core";

const aliasPattern = /^[A-Za-z0-9_-]{11}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const SUBSCRIPTION_SESSION = -1;
const EXPIRED_SESSION_SECONDS = 15 * 60;
const MAX_COOKIE_SECONDS = 400 * 24 * 60 * 60;

interface Access {
  subscription_id: string;
  alias: string;
  session_hash: string | null;
  session_until: number;
}

export interface PortalAccess extends Access {
  user_limit: number;
  used: number;
  sub_token: string;
  telegram_id: number;
  lang: string;
  sub_status: string;
  sub_open_end: number;
  sub_expires_at: number | null;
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
  if (
    !portalPasswordEnabled(e) &&
    !(await one(
      e,
      "SELECT 1 FROM subscriptions WHERE id=? AND user_limit>0",
      id,
    ))
  )
    return null;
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
  };
}

export async function aliasAccess(e: Env, alias: string) {
  if (!shortAlias(alias)) return null;
  return one<PortalAccess>(
    e,
    `SELECT a.*,s.sub_token,s.telegram_id,s.status AS sub_status,u.lang,s.user_limit,
      (SELECT COUNT(*) FROM portal_sessions ps WHERE ps.subscription_id=s.id AND ps.expires_at>?) AS used,
      COALESCE((
        SELECT MAX(CASE
          WHEN (l.status IN ('active','pending_ip') AND l.expires_at=0)
            OR (l.status='active' AND l.expires_at<0)
          THEN 1 ELSE 0 END)
        FROM subscription_links l
        WHERE l.subscription_id=s.id AND l.status!='deleted'
      ),0) AS sub_open_end,
      (
        SELECT MAX(l.expires_at)
        FROM subscription_links l
        WHERE l.subscription_id=s.id AND l.status IN ('active','pending_ip') AND l.expires_at>0
      ) AS sub_expires_at
      FROM portal_access a JOIN subscriptions s ON a.subscription_id=s.id
      JOIN users u ON u.telegram_id=s.telegram_id
      WHERE a.alias=? AND u.banned=0 AND s.status NOT IN ('deleted','processing')`,
    Date.now(),
    alias,
  );
}

export const expirePortalSessions = (e: Env, subscriptionId: string) => [
  query(
    e,
    `UPDATE portal_access SET session_hash=NULL, session_until=0
     WHERE subscription_id=?
       AND (
         EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND status='deleted')
         OR (session_until=? AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND status='expired'))
       )`,
    subscriptionId,
    subscriptionId,
    SUBSCRIPTION_SESSION,
    subscriptionId,
  ),
  query(
    e,
    `DELETE FROM portal_sessions WHERE subscription_id=? AND EXISTS(
    SELECT 1 FROM subscriptions WHERE id=? AND status IN ('deleted','expired'))`,
    subscriptionId,
    subscriptionId,
  ),
  query(
    e,
    `DELETE FROM portal_pairings WHERE subscription_id=? AND EXISTS(
    SELECT 1 FROM subscriptions WHERE id=? AND status IN ('deleted','expired'))`,
    subscriptionId,
    subscriptionId,
  ),
  query(
    e,
    `DELETE FROM subscription_devices WHERE subscription_id=? AND EXISTS(
    SELECT 1 FROM subscriptions WHERE id=? AND (status='deleted' OR (status='expired' AND approved_at IS NULL)))`,
    subscriptionId,
    subscriptionId,
  ),
];

function subscriptionActive(a: PortalAccess, now: number) {
  if (a.sub_status === "expired") return false;
  if (a.sub_open_end) return true;
  return a.sub_expires_at !== null && a.sub_expires_at > now;
}

function sessionCookieMaxAge(
  a: PortalAccess,
  sessionUntil: number,
  now: number,
) {
  if (sessionUntil === SUBSCRIPTION_SESSION) {
    if (a.sub_open_end) return MAX_COOKIE_SECONDS;
    if (a.sub_expires_at !== null && a.sub_expires_at > now) {
      return Math.min(
        MAX_COOKIE_SECONDS,
        Math.max(1, Math.ceil((a.sub_expires_at - now) / 1000)),
      );
    }
    return 0;
  }
  return Math.min(
    MAX_COOKIE_SECONDS,
    Math.max(0, Math.ceil((sessionUntil - now) / 1000)),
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

export async function portalSession(
  c: C,
  a: PortalAccess,
  ip: string,
  options: { refresh?: boolean } = {},
) {
  const value = getCookie(c, cookie);
  if (!value) return null;
  const clear = () => {
    if (options.refresh) clearPortalSession(c, a.alias);
    return null;
  };
  if (!tokenPattern.test(value)) return clear();
  const hash = await digest(c.env, "session", value);
  const now = Date.now();
  const active = subscriptionActive(a, now);
  if (a.user_limit) {
    const age = sessionCookieMaxAge(a, SUBSCRIPTION_SESSION, now);
    if (!active || !age) return clear();
    const network = await networkHash(c.env, a.subscription_id, ip);
    const valid = await run(
      c.env,
      `UPDATE portal_sessions SET expires_at=?,ip_hash=?,ip_until=?
        WHERE subscription_id=? AND session_hash=? AND expires_at>?
          AND (ip_hash=? OR ip_until<=?)`,
      now + age * 1000,
      network,
      now + leaseMs,
      a.subscription_id,
      hash,
      now,
      network,
      now,
    );
    if (!valid) {
      const activeSession = await one<{ ip_until: number }>(
        c.env,
        "SELECT ip_until FROM portal_sessions WHERE subscription_id=? AND session_hash=? AND expires_at>?",
        a.subscription_id,
        hash,
        now,
      );
      if (activeSession)
        throw new Problem(
          "deviceIpBusy",
          429,
          Math.max(1, Math.ceil((activeSession.ip_until - now) / 1000)),
        );
      return clear();
    }
    if (options.refresh) setPortalSession(c, a.alias, value, age);
    return hash;
  }
  if (!a.session_hash || !equal(hash, a.session_hash)) return clear();
  if (a.session_until === SUBSCRIPTION_SESSION) {
    if (!active) {
      await run(
        c.env,
        "UPDATE portal_access SET session_hash=NULL, session_until=0 WHERE subscription_id=? AND session_hash=? AND session_until=?",
        a.subscription_id,
        hash,
        SUBSCRIPTION_SESSION,
      );
      return clear();
    }
    if (options.refresh) {
      const maxAge = sessionCookieMaxAge(a, SUBSCRIPTION_SESSION, now);
      if (maxAge > 0) setPortalSession(c, a.alias, value, maxAge);
    }
    return hash;
  }
  if (a.session_until <= now) {
    if (a.session_until > 0)
      await run(
        c.env,
        "UPDATE portal_access SET session_hash=NULL, session_until=0 WHERE subscription_id=? AND session_hash=? AND session_until=?",
        a.subscription_id,
        hash,
        a.session_until,
      );
    return clear();
  }
  if (active && options.refresh) {
    const promoted = await run(
      c.env,
      "UPDATE portal_access SET session_until=? WHERE subscription_id=? AND session_hash=? AND session_until=?",
      SUBSCRIPTION_SESSION,
      a.subscription_id,
      hash,
      a.session_until,
    );
    const nextUntil = promoted === 1 ? SUBSCRIPTION_SESSION : a.session_until;
    const maxAge = sessionCookieMaxAge(a, nextUntil, now);
    if (maxAge > 0) setPortalSession(c, a.alias, value, maxAge);
  }
  return hash;
}

export async function portalLoginView(
  c: C,
  alias: string,
  failed = false,
  limited = false,
) {
  const root = path(alias); // Alias is constrained to the safe route alphabet.
  const s = await settings(c.env);
  const services = telegramAction(
    await resolveBotUsername(c.env, s),
    "services",
  );
  const recovery = services?.url
    ? `<a href="${services.url}">سرویس‌های من در ربات</a> را باز کنید و در صورت نمایش دکمهٔ «شروع» روی آن بزنید.`
    : "در ربات فرمان <bdi>/services</bdi> را بفرستید.";
  return c.html(
    `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>ورود به پنل اشتراک</title>
  <style>body{font:1rem system-ui;background:#f3f6fc;color:#172338;margin:0;padding:1rem}
  main{max-width:24rem;margin:8vh auto;background:white;padding:1.5rem;border-radius:1rem}
  label,button,input{display:block;width:100%;box-sizing:border-box;margin:.6rem 0;padding:.55rem;font:inherit}
  button{background:#1748b6;color:white;border:0;border-radius:.5rem;cursor:pointer}
  input{border:1px solid #8795a9;border-radius:.5rem}p{line-height:1.6}</style></head>
  <body><main><h1>پنل اشتراک</h1><p>کد اشتراک: <bdi>${alias}</bdi></p>
  ${failed ? '<p role="alert">این درخواست معتبر نیست. دوباره از آدرس پنل شروع کنید.</p>' : ""}
  ${
    limited || portalPasswordEnabled(c.env)
      ? `<form data-pair-start action="${root}/access" method="post">
  <input type="hidden" name="mode" value="pair"><button type="submit">ورود با تأیید تلگرام</button>
  </form><p>درخواست به‌صورت خودکار به تلگرام صاحب اشتراک می‌آید. روی این دستگاه نیازی به تلگرام ندارید.</p>`
      : ""
  }
  <p>برای پیداکردن آدرس اشتراک، ${recovery}</p>
  </main><script type="module" src="/portal.js"></script></body></html>`,
    failed ? 400 : 200,
  );
}

async function pairView(c: C, a: PortalAccess, ip: string) {
  if (a.user_limit && a.used >= a.user_limit) {
    await fullWarning(c.env, { ...a, id: a.subscription_id }, false);
    return c.text(
      a.lang === "fa"
        ? "ظرفیت پنل پر است. ابتدا از یک مرورگر قبلی خارج شوید."
        : "All portal slots are full. Sign out of an existing browser first.",
      409,
    );
  }
  const s = await settings(c.env);
  const bot = await resolveBotUsername(c.env, s);
  check(bot, "setup", 503);
  const pair = await startPair(c.env, a.subscription_id, a.user_limit);
  if (!pair)
    return c.html(
      `<!doctype html><html lang="fa" dir="rtl"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>درخواست ورود فعال است</title><p>یک درخواست ورود فعال دارید. به همان تب برگردید یا در تلگرام درخواست را رد کنید و دوباره شروع کنید.</p>
    <a href="${path(a.alias)}">بازگشت به پنل</a></html>`,
      409,
    );
  const { challenge, browserSecret, code } = pair;
  const fa = a.lang === "fa";
  const platform = c.req
    .header("user-agent")
    ?.match(/Android|iPhone|iPad|Windows|Macintosh|Linux/i)?.[0];
  const delivered = await send(
    c.env,
    a.telegram_id,
    a.user_limit
      ? [
          accessWarning(fa, a.used, a.user_limit, false),
          `<code>${a.alias}</code> · ${platform ? platform + " · " : ""}IP <code>${maskedIp(ip)}</code>`,
          fa
            ? `فقط اگر درخواست را می‌شناسید و عدد روی مرورگر <code>${code}</code> است، ورود را تأیید کنید. این تأیید فقط برای پنل است.`
            : `Approve only if you recognize this request and the browser shows <code>${code}</code>. This grants portal access only.`,
        ].join("\n")
      : fa
        ? `درخواست ورود به پنل <code>${a.alias}</code>\nعدد روی مرورگر: <code>${code}</code>\nاگر خودتان درخواست دادید و عدد یکی است، تأیید کنید. در غیر این صورت «رد درخواست» را بزنید.\nبا تأیید، دسترسی این دستگاه تا پایان اشتراک فعال می‌ماند و دسترسی دستگاه قبلی باطل می‌شود.`
        : `Portal <code>${a.alias}</code> sign-in request\nBrowser number: <code>${code}</code>\nApprove only if you started this request and the number matches. Otherwise decline.\nApproving keeps this device signed in until the subscription ends and revokes any previous device.`,
    [
      [
        btn(
          fa ? "تأیید ورود" : "Approve sign-in",
          "pairOK:" + challenge,
          "success",
        ),
        btn(fa ? "رد درخواست" : "Decline", "pairNo:" + challenge, "danger"),
      ],
    ],
    undefined,
    { parse_mode: "HTML", protect_content: true },
  ).then(
    () => true,
    () => false,
  );
  const root = path(a.alias);
  const link = "https://t.me/" + bot + "?start=pair_" + challenge;
  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  const totalSeconds = Math.ceil(pairTtl / 1000);
  const initialTimer =
    `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`.replace(
      /\d/g,
      (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)],
    );
  return c.html(`<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>تأیید ورود</title>
    <noscript><style>.pair-wait{display:none}</style></noscript>
    <style>body{font:1rem system-ui;background:#f3f6fc;color:#172338;margin:0;padding:1rem}
    main{max-width:24rem;margin:6vh auto;background:white;padding:1.5rem;border-radius:1rem;text-align:center;box-shadow:0 10px 30px rgba(23,35,56,.08)}
    h1{margin:0 0 .6rem;font-size:1.55rem}
    p{line-height:1.7;margin:.5rem 0}
    strong{display:inline-block;margin:.35rem 0 .9rem;padding:.45rem .6rem .45rem 1.1rem;background:#f3f6fc;border-radius:.75rem;font-size:2rem;letter-spacing:.25em}
    .pair-wait{display:flex;flex-direction:column;align-items:center;gap:.55rem;margin:.5rem 0 1rem;padding:1rem;background:#f7f9fe;border:1px solid #e2eaf7;border-radius:.85rem}
    .pair-loader{position:relative;width:52px;height:52px;display:grid;place-items:center}
    .pair-loader::before{content:"";position:absolute;inset:0;border-radius:50%;background:rgba(23,72,182,.14);animation:pair-pulse 2s ease-out infinite}
    #portal-pair:not([data-state="waiting"]) .pair-loader::before{display:none}
    .pair-spinner,.pair-icon{position:relative;width:48px;height:48px;display:block}
    .pair-spinner{animation:pair-spin 1.6s linear infinite}
    .pair-track{stroke:#dbe5f7}
    .pair-arc{stroke:#1748b6;stroke-dasharray:14 111.66;stroke-dashoffset:0;animation:pair-dash 1.35s ease-in-out infinite}
    .pair-icon{display:none}
    #portal-pair[data-state="ready"] .pair-spinner,#portal-pair[data-state="expired"] .pair-spinner{display:none}
    #portal-pair[data-state="ready"] .pair-icon-ok{display:block;color:#16a34a}
    #portal-pair[data-state="expired"] .pair-icon-err{display:block;color:#dc2626}
    #pair-status{margin:0;font-size:.95rem;font-weight:500;color:#172338}
    #portal-pair[data-state="ready"] #pair-status{color:#15803d}
    #portal-pair[data-state="expired"] #pair-status{color:#b91c1c}
    .pair-timer{font-size:.85rem;color:#52627a}
    details{margin:.85rem 0;font-size:.95rem}
    summary{cursor:pointer;color:#1748b6}
    img{display:block;margin:1rem auto}
    a{display:block;margin:.7rem;color:#1748b6}
    .pair-back{display:inline-block;margin:.6rem 0 0;padding:.55rem 1.1rem;border-radius:.55rem;text-decoration:none;color:#1748b6;font-size:.95rem}
    .pair-back:hover{text-decoration:underline}
    #portal-pair[data-state="expired"] .pair-back{background:#1748b6;color:white;font-weight:600;text-decoration:none}
    [hidden]{display:none!important}
    @keyframes pair-spin{to{transform:rotate(360deg)}}
    @keyframes pair-dash{0%{stroke-dasharray:14 111.66;stroke-dashoffset:0}50%{stroke-dasharray:76 49.66;stroke-dashoffset:-28}100%{stroke-dasharray:14 111.66;stroke-dashoffset:-125.66}}
    @keyframes pair-pulse{0%{transform:scale(.82);opacity:.75}70%{transform:scale(1.18);opacity:0}100%{transform:scale(1.18);opacity:0}}
    @media (prefers-reduced-motion:reduce){.pair-loader::before{animation:none;opacity:0}.pair-spinner{animation-duration:2.8s}.pair-arc{animation:none;stroke-dasharray:42 84}}</style></head>
    <body><main id="portal-pair" data-challenge="${challenge}" data-browser-secret="${browserSecret}" data-action="${root}/access" data-done="${root}" data-state="waiting" data-ttl="${pairTtl}">
    <h1>تأیید ورود</h1><p>${delivered ? "درخواست به تلگرام گوشی ارسال شد. اگر عدد زیر با پیام ربات یکی است، «تأیید ورود» را بزنید." : "ارسال خودکار تأیید نشد. با گوشی کد QR را اسکن و عدد را در ربات تطبیق دهید."}</p>
    <strong dir="ltr">${code}</strong>
    <div class="pair-wait">
    <div class="pair-loader" aria-hidden="true">
    <svg class="pair-spinner" viewBox="0 0 48 48" width="48" height="48"><circle class="pair-track" cx="24" cy="24" r="20" fill="none" stroke-width="4"/><circle class="pair-arc" cx="24" cy="24" r="20" fill="none" stroke-width="4" stroke-linecap="round"/></svg>
    <svg class="pair-icon pair-icon-ok" viewBox="0 0 48 48" width="48" height="48"><circle cx="24" cy="24" r="20" fill="none" stroke="currentColor" stroke-width="4" opacity=".25"/><path d="M15 24.5l6.2 6.2L33.5 18" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <svg class="pair-icon pair-icon-err" viewBox="0 0 48 48" width="48" height="48"><circle cx="24" cy="24" r="20" fill="none" stroke="currentColor" stroke-width="4" opacity=".25"/><path d="M17.5 17.5l13 13M30.5 17.5l-13 13" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>
    </div>
    <p id="pair-status" role="status" aria-live="polite">منتظر تأیید در تلگرام… پس از تأیید به‌صورت خودکار وارد پنل می‌شوید.</p>
    <span id="pair-timer" class="pair-timer">اعتبار درخواست: <bdi id="pair-countdown" dir="ltr">${initialTimer}</bdi></span>
    </div>
    <details${delivered ? "" : " open"}><summary>اگر پیام نیامد: ورود با QR</summary>
    <img src="${qr.createDataURL(4, 16)}" alt="کد QR برای بازکردن درخواست در تلگرام">
    <a href="${link}" target="_blank" rel="noopener noreferrer">باز کردن همان درخواست در ربات</a></details>
    <a class="pair-back" href="${root}">بازگشت و شروع دوباره</a>
    <noscript>برای دریافت تأیید ورود، جاوااسکریپت مرورگر باید فعال باشد.</noscript>
    </main><script type="module" src="/portal.js"></script></body></html>`);
}

function setPortalSession(
  c: C,
  alias: string,
  session: string,
  maxAge: number,
) {
  setCookie(c, cookie, session, {
    path: path(alias),
    maxAge,
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
  });
}

function clearPortalSession(c: C, alias: string) {
  setCookie(c, cookie, "", {
    path: path(alias),
    maxAge: 0,
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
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
  const mode = body.get("mode");
  check(
    mode === "pair" ||
      mode === "pair-poll" ||
      mode === "logout" ||
      mode === "telegram",
    "invalid",
    400,
  );
  if (mode !== "pair-poll")
    await rate(e, "portal:ip:" + (await digest(e, "ip", ip)), 25, 60);
  const a = await aliasAccess(e, alias);
  if (!a) return portalLoginView(c, alias, true);
  // Refresh old portal tabs without triggering any action on the owner's behalf.
  if (mode === "telegram") {
    check(await portalSession(c, a, ip), "auth", 403);
    return c.redirect(path(alias), 303);
  }
  const now = Date.now();
  if (mode === "pair" || mode === "pair-poll") {
    check(a.user_limit || portalPasswordEnabled(e), "missing", 404);
    if (a.user_limit && !subscriptionActive(a, now))
      return c.text(
        a.lang === "fa"
          ? "برای تمدید به ربات مراجعه کنید."
          : "Renew in Telegram.",
        410,
      );
    if (mode === "pair") {
      if (a.user_limit && (await portalSession(c, a, ip)))
        return c.redirect(path(alias), 303);
      return pairView(c, a, ip);
    }
    const session = random(32);
    const active = subscriptionActive(a, now);
    const sessionUntil = active
      ? SUBSCRIPTION_SESSION
      : now + EXPIRED_SESSION_SECONDS * 1000;
    const outcome = await redeemPair(
      e,
      a.subscription_id,
      body.get("challenge") || "",
      body.get("proof") || "",
      await digest(e, "session", session),
      sessionUntil,
      now + sessionCookieMaxAge(a, sessionUntil, now) * 1000,
      a.user_limit ? await networkHash(e, a.subscription_id, ip) : "",
    );
    if (outcome === "pending") return c.json({ state: "pending" }, 202);
    if (outcome !== "ok") return c.json({ state: "expired" }, 410);
    setPortalSession(
      c,
      alias,
      session,
      sessionCookieMaxAge(a, sessionUntil, now),
    );
    return c.json({ state: "ready" });
  }
  if (mode === "logout") {
    const hash = await portalSession(c, a, ip);
    if (hash)
      await run(
        e,
        a.user_limit
          ? "DELETE FROM portal_sessions WHERE subscription_id=? AND session_hash=?"
          : "UPDATE portal_access SET session_hash=NULL, session_until=0 WHERE subscription_id=? AND session_hash=?",
        a.subscription_id,
        hash,
      );
    clearPortalSession(c, alias);
    return c.redirect(path(alias), 303);
  }
  return portalLoginView(c, alias, true);
}
