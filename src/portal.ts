import type { Context } from "hono";
import {
  base,
  bounded,
  cache,
  check,
  DAY,
  decode,
  encode,
  encoder,
  equal,
  hex,
  hmac,
  integer,
  open,
  rate,
  required,
  seal,
  type App,
  type Env,
  type Link,
  type Subscription,
} from "./core";
import { on, settings, type Settings } from "./config/settings-schema";
import { locale } from "./i18n";
import { links } from "./payments/fulfill";
import { provider, dnsMeta } from "./providers";
import { endpoints, GB, ipAddress, type DnsClient } from "./providers/dn3ui";
import { GiB, type ThreeXUI } from "./providers/threexui";
import { activate, ipHours } from "./services/dns";
import { metered } from "./services/quota";
import { origin } from "./auth";
import { toJalali } from "./utils/jalali";

type C = Context<App>;
const b64 = (value: string) => encode(encoder.encode(value));
const esc = (value: unknown) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export function browser(ua: string, accept: string, view?: string) {
  if (view === "page" || view === "1") return true;
  return (
    !/v2ray|xray|clash|mihomo|hiddify|sing-?box|happ\/|streisand|shadowrocket|nekobox|stash|okhttp|sub-?client|vpn/i.test(
      ua,
    ) &&
    (/text\/html/i.test(accept) ||
      /Mozilla\/\d.*(?:AppleWebKit|Gecko\/|Trident)/i.test(ua))
  );
}

export function parseUris(raw: string) {
  let text = raw.trim();
  if (!text.includes("://")) {
    try {
      text = new TextDecoder().decode(
        decode(text.replace(/-/g, "+").replace(/_/g, "/")),
      );
    } catch {
      return [];
    }
  }
  return text
    .split(/\r?\n/)
    .map((v) => v.trim())
    .filter((v) =>
      /^(vless|vmess|ss|ssr|trojan|hysteria2?|hy2|tuic|wireguard|socks|anytls):\/\/\S+/i.test(
        v,
      ),
    )
    .slice(0, 150);
}

function parseUriMeta(uri: string) {
  let proto = "config";
  let remark = "";
  let parts: string[] = [];
  let flag = "🌐";
  try {
    const scheme = uri.match(/^([a-z0-9]+):\/\//i)?.[1].toLowerCase() || "cfg";
    proto = scheme;
    if (scheme === "vmess") {
      const json = JSON.parse(
        new TextDecoder().decode(
          decode(uri.slice(8).replace(/-/g, "+").replace(/_/g, "/")),
        ),
      ) as { ps?: string; add?: string; net?: string; tls?: string };
      remark = json.ps || json.add || "VMess";
      parts = [scheme, json.net || "tcp", json.tls || "none"];
    } else {
      const u = new URL(uri);
      remark = decodeURIComponent((u.hash || "").replace(/^#/, "")) || u.hostname;
      if (scheme === "vless" || scheme === "trojan") {
        parts = [
          scheme,
          u.searchParams.get("type") || "tcp",
          u.searchParams.get("security") || "none",
        ];
      } else {
        parts = [scheme];
      }
    }
    const f = remark.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
    if (f) flag = f[0];
  } catch {
    parts = [proto];
  }
  return { remark: remark || proto.toUpperCase(), parts, flag };
}

function formatBytesSmart(bytes: number, unit: number, langCode: string) {
  if (!bytes || bytes <= 0) return "0 B";
  const gb = bytes / unit;
  if (gb >= 1) return `${Number(gb.toFixed(2)).toLocaleString(langCode)} GB`;
  const mb = bytes / (unit === GiB ? 1024 ** 2 : 1000 ** 2);
  if (mb >= 1) return `${Number(mb.toFixed(1)).toLocaleString(langCode)} MB`;
  const kb = bytes / (unit === GiB ? 1024 : 1000);
  return `${Number(kb.toFixed(0)).toLocaleString(langCode)} KB`;
}

function detectOsGroup(ua: string): "android" | "ios" | "desktop" {
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "desktop";
}

interface ClientApp {
  name: string;
  subFa: string;
  subEn: string;
  scheme: string;
  encode?: boolean;
  url: string;
}

const APPS: Record<"android" | "ios" | "desktop", ClientApp[]> = {
  android: [
    { name: "v2rayNG", subFa: "محبوب‌ترین کلاینت اندروید", subEn: "Most popular Android client", scheme: "v2rayng://install-sub?url=", encode: true, url: "https://github.com/2dust/v2rayNG/releases" },
    { name: "Hiddify Next", subFa: "تنظیم خودکار و رابط مدرن", subEn: "Modern smart client", scheme: "hiddify://import/", url: "https://play.google.com/store/apps/details?id=app.hiddify.com" },
    { name: "sing-box", subFa: "هسته قدرتمند و سبک", subEn: "Fast modern core", scheme: "sing-box://import-remote-profile?url=", encode: true, url: "https://play.google.com/store/apps/details?id=io.nekohasekai.sfa" },
  ],
  ios: [
    { name: "Streisand", subFa: "ساده و پرسرعت برای آیفون", subEn: "Simple and fast on iOS", scheme: "streisand://import/", url: "https://apps.apple.com/app/streisand/id6450534064" },
    { name: "V2Box", subFa: "پشتیبانی کامل پروتکل‌های جدید", subEn: "Full protocol support", scheme: "v2box://install-sub?url=", encode: true, url: "https://apps.apple.com/app/v2box-v2ray-client/id6446814690" },
    { name: "Hiddify Next", subFa: "متن‌باز و هوشمند", subEn: "Open-source cross-platform", scheme: "hiddify://import/", url: "https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532" },
  ],
  desktop: [
    { name: "v2rayN (Windows)", subFa: "حرفه‌ای و پرطرفدار ویندوز", subEn: "Popular Windows client", scheme: "v2rayng://install-sub?url=", encode: true, url: "https://github.com/2dust/v2rayN/releases" },
    { name: "Hiddify (Win / Mac)", subFa: "ساده با پشتیبانی کامل", subEn: "Easy setup for Win/Mac/Linux", scheme: "hiddify://import/", url: "https://github.com/hiddify/hiddify-app/releases" },
    { name: "sing-box (Desktop)", subFa: "پایدار و به‌روز", subEn: "Stable desktop core", scheme: "sing-box://import-remote-profile?url=", encode: true, url: "https://sing-box.sagernet.org/" },
  ],
};

// Minimal crisp SVG icons (zero external CDN)
const I = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M5 12l5 5L20 7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M6 6l12 12M18 6L6 18" stroke-linecap="round"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  db: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>',
  pie: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 3a9 9 0 1 0 9 9h-9z"/><path d="M15 3.6A9 9 0 0 1 20.4 9H15z"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v14m0 0-5-5m5 5 5-5"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 20V6m0 0-5 5m5-5 5 5"/></svg>',
  renew: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.1 0l2.8-2.8a5 5 0 0 0-7.1-7.1L11 4.9M14 11a5 5 0 0 0-7.1 0l-2.8 2.8a5 5 0 0 0 7.1 7.1L13 19.1"/></svg>',
  qr: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM18 18h3v3h-3zM14 20h1M20 14v1"/></svg>',
  cfg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 16l4-4-4-4M10 18h10"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  dns: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
  dl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 19h16"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3 2 20h20zM12 9v4M12 17h.01"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 16l-4-4 4-4M17 8l4 4-4 4M3 12h18"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/></svg>',
  avatar: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4.4 0-8 2-8 4.5V20h16v-1.5c0-2.5-3.6-4.5-8-4.5Z"/></svg>',
  zap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M13 2 3 14h8l-1 8 10-12h-8z"/></svg>',
};

type Stats = {
  up: number;
  down: number;
  total: number;
  expiry: number;
  status: string;
};

function dnsUsage(l: Link, client?: DnsClient | null): Stats {
  const total = client
    ? client.limit_gb
      ? Math.round(client.limit_gb * GB) +
        metered(l, client.used_bytes) -
        client.used_bytes
      : 0
    : Math.round(l.volume_gb * GB);
  return {
    up: 0,
    down: client?.used_bytes ?? l.counter_bytes,
    total,
    expiry: l.expires_at,
    status:
      l.status === "pending_ip" || !client
        ? l.status
        : client.blocked
          ? "blocked"
          : client.throttled
            ? "throttled"
            : l.status,
  };
}

export function sharedUsage(
  total: number,
  items: { l: Link; stats?: Stats }[],
): Stats {
  let up = 0,
    used = 0;
  for (const { l, stats } of items) {
    if (stats) up += stats.up;
    used +=
      stats && l.external_client_id
        ? metered(l, stats.up + stats.down)
        : l.metered_bytes;
  }
  return {
    up,
    down: Math.max(0, used - up),
    total,
    expiry: 0,
    status: total && used >= total ? "quotaExhausted" : "active",
  };
}

function vpnUsage(
  l: Link,
  t: Awaited<ReturnType<ThreeXUI["getClientTraffic"]>>,
): Stats {
  return {
    up: t.up,
    down: t.down,
    total: t.total || Math.round(l.volume_gb * GiB),
    expiry: t.expiryTime || l.expires_at,
    status: t.enable === false || l.quota_paused ? "disabled" : "active",
  };
}

export async function usage(e: Env, l: Link): Promise<Stats> {
  if (l.kind === "dn3-ui") {
    if (!l.external_client_id) return dnsUsage(l);
    const p = await provider(e, l.panel_id);
    check(p.kind === "dn3-ui");
    return dnsUsage(l, await p.getClient(l.external_client_id));
  }
  const p = await provider(e, l.panel_id);
  if (l.status === "active" && l.external_client_id && p.kind === "3x-ui")
    return vpnUsage(l, await p.getClientTraffic(l.external_client_id));
  return {
    up: 0,
    down: 0,
    total: l.volume_gb * GiB,
    expiry: l.expires_at,
    status: l.status,
  };
}

interface Part extends Stats {
  raw: string;
  type: string;
}

async function upstream(
  e: Env,
  l: Link,
  p: ThreeXUI,
  ua: string,
  pooled: boolean,
): Promise<Part> {
  const profile =
    ua
      .match(/clash|mihomo|sing-?box|hiddify|v2rayng|happ|streisand/i)?.[0]
      .toLowerCase() || "default";
  const key =
    "up:" +
    l.id +
    ":" +
    l.sub_id +
    ":" +
    l.expires_at +
    ":" +
    l.volume_gb +
    ":" +
    profile +
    (pooled ? ":pool" : "");
  const sealed = await cache(
    e,
    key,
    async () => {
      const r = await fetch(p.subscriptionUrl(l.sub_id!), {
        headers: { "user-agent": ua.slice(0, 180) || "v2rayNG", accept: "*/*" },
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      });
      const type = r.headers.get("content-type") || "text/plain; charset=utf-8";
      check(r.ok && !/html/i.test(type), "upstream", 502);
      const raw = await bounded(r, 384000);
      check(raw.trim() && !/^\s*</.test(raw), "upstream", 502);
      const h = Object.fromEntries(
        Array.from(
          (r.headers.get("subscription-userinfo") || "").matchAll(
            /(upload|download|total|expire)\s*=\s*(\d+)/gi,
          ),
          (m) => [m[1].toLowerCase(), Number(m[2])],
        ),
      );
      const stats: Stats = Object.keys(h).length
        ? {
            up: h.upload || 0,
            down: h.download || 0,
            total: h.total ?? l.volume_gb * GiB,
            expiry: h.expire ? h.expire * 1000 : l.expires_at,
            status: l.status,
          }
        : pooled
          ? vpnUsage(l, { up: 0, down: 0, total: 0, expiryTime: 0 })
          : await usage(e, l);
      return seal(e, JSON.stringify({ ...stats, raw, type }), key);
    },
    60,
  );
  return JSON.parse(await open(e, sealed, key)) as Part;
}

const subByToken = (e: Env, token: string) =>
  required<Subscription & { lang: string; name: string; trial: number }>(
    e,
    `SELECT s.*,u.lang,p.name,(p.trial=1 OR o.kind='trial') AS trial FROM subscriptions s
     JOIN users u ON s.telegram_id=u.telegram_id JOIN plans p ON p.id=s.plan_id JOIN orders o ON o.id=s.order_id
     WHERE s.sub_token=? AND u.banned=0 AND s.status NOT IN ('deleted','processing')`,
    token,
  );

const csrf = async (e: Env, token: string) =>
  hex(await hmac(e.ENCRYPTION_KEY, "dns:" + token));

export async function dnsIp(c: C) {
  origin(c);
  const e = c.env,
    token = c.req.param("token")!;
  check(
    c.req.header("Content-Type")?.includes("application/json") &&
      equal(c.req.header("X-CSRF-Token") || "", await csrf(e, token)),
    "auth",
    403,
  );
  const [sub, s] = await Promise.all([subByToken(e, token), settings(e, true)]);
  await rate(e, "dns:" + sub.id, 5, 300);
  const body = await c.req.json<{
    link_id: number;
    ip?: string;
    hours?: number;
  }>();
  check(
    body && (body.ip === undefined || typeof body.ip === "string"),
    "badIP",
  );
  check(!body.ip || on(s, "manual_ip"), "auth", 403);
  return c.json(
    await activate(
      e,
      sub.id,
      integer(body.link_id),
      body.ip || c.req.header("CF-Connecting-IP") || "",
      body.hours === undefined ? 0 : integer(body.hours, 0, 168),
    ),
  );
}

function rawResponse(
  parts: Part[],
  dns: string[],
  s: Settings,
  url: string,
  support: string,
  shared?: Stats,
) {
  const uris = [...new Set(parts.flatMap((x) => parseUris(x.raw)))];
  const sum = (k: "total" | "up" | "down") =>
    parts.reduce((a, b) => a + b[k], 0);
  const ends = parts.map((p) => p.expiry).filter((v) => v > 0);
  const single = parts.length === 1;
  const headers: Record<string, string> = {
    "Content-Type":
      single && parts[0].type.includes("application/json")
        ? "application/json"
        : "text/plain; charset=utf-8",
    "subscription-userinfo": `upload=${shared?.up ?? sum("up")}; download=${shared?.down ?? sum("down")}; total=${shared?.total ?? (parts.some((x) => !x.total) ? 0 : sum("total"))}; expire=${ends.length ? Math.floor(Math.min(...ends) / 1000) : 0}`,
    "profile-title": "base64:" + b64(s.dsub_brand || s.store_name),
    "profile-web-page-url": url,
    "support-url": support,
    "profile-update-interval": "6",
  };
  if (s.dsub_notice) headers.announce = "base64:" + b64(s.dsub_notice);
  if (parts.length > 1) check(uris.length, "upstream", 502);
  return new Response(
    single
      ? parts[0].raw
      : parts.length
        ? b64(uris.join("\n"))
        : dns.join("\n"),
    { headers },
  );
}

function buildProtocolBadge(parts: string[]) {
  return parts
    .slice(0, 3)
    .map(
      (part, i) =>
        `<span class="proto-part-${i + 1}">${esc(part)}</span>`,
    )
    .join('<span class="proto-sep">+</span>');
}

function renderPortalPage(opts: {
  lang: Awaited<ReturnType<typeof locale>>;
  s: Settings;
  ua: string;
  subName: string;
  subStatus: string;
  subTrial: number;
  url: string;
  renew: string;
  support: string;
  csrfToken: string;
  shared?: Stats;
  hasVpn: boolean;
  parts: Part[];
  dnsRecords: {
    stats: Stats;
    l: Link;
    ips: string[];
    addresses: Record<string, string>;
    groups: string[];
  }[];
  dnsTotal: number;
  detectedIp: string;
  isPreview?: boolean;
}) {
  const {
    lang,
    s,
    ua,
    subName,
    subStatus,
    subTrial,
    url,
    renew,
    support,
    csrfToken,
    shared,
    hasVpn,
    parts,
    dnsRecords,
    dnsTotal,
    detectedIp,
    isPreview,
  } = opts;
  const { t } = lang;
  const isFa = lang.code === "fa";
  const pooled = !!shared;
  const fmt = (n: number) => Number(n.toFixed(2)).toLocaleString(lang.code);
  const fmtDate = (ms: number) =>
    isFa ? toJalali(ms) : new Date(ms).toLocaleDateString(lang.code);

  // Unified hero figures
  const primaryStats: Stats | undefined =
    shared ||
    parts[0] ||
    dnsRecords[0]?.stats;
  const primaryUnit = pooled || parts.length ? GiB : GB;
  const upBytes = primaryStats?.up ?? 0;
  const downBytes = primaryStats?.down ?? 0;
  const usedBytes = primaryStats
    ? !pooled && !parts.length && dnsRecords[0]
      ? metered(dnsRecords[0].l, downBytes)
      : upBytes + downBytes
    : 0;
  const totalBytes = primaryStats?.total ?? 0;
  const remainBytes = totalBytes ? Math.max(0, totalBytes - usedBytes) : 0;
  const remainPct = totalBytes
    ? Math.max(0, Math.min(100, Math.round((remainBytes / totalBytes) * 100)))
    : 100;

  const allExpiries = [
    ...parts.map((p) => p.expiry),
    ...dnsRecords.map((r) => r.stats.expiry),
  ].filter((x) => x > 0);
  const heroExpiry = allExpiries.length
    ? Math.min(...allExpiries)
    : primaryStats?.expiry ?? 0;
  const isExpired = heroExpiry > 0 && heroExpiry <= Date.now();
  const daysLeft =
    heroExpiry > 0 ? Math.max(0, Math.ceil((heroExpiry - Date.now()) / DAY)) : null;

  const dnsOnlyLink = !parts.length ? dnsRecords[0]?.l : undefined;
  const expiryText =
    heroExpiry > 0
      ? fmtDate(heroExpiry - 1)
      : heroExpiry < 0
        ? t.onHold
        : dnsOnlyLink?.duration_days
          ? `${fmt(dnsOnlyLink.duration_days)} ${dnsOnlyLink.duration_days === 1 ? t.dayUnit : t.days.toLocaleLowerCase(lang.code)} · ${t.afterIp}`
          : t.unlimited;

  const effectiveStatus =
    shared?.status === "quotaExhausted"
      ? "quotaExhausted"
      : isExpired
        ? "expired"
        : subStatus;
  const isBad = ["expired", "offline", "blocked", "disabled", "quotaExhausted"].includes(
    effectiveStatus,
  );
  const isWarn = effectiveStatus === "pending_ip" || effectiveStatus === "throttled";
  const heroCls = isBad ? " disconnected" : isWarn ? " pending_ip" : "";
  const stateCls = isBad ? "alert" : isWarn ? "warn" : "online";
  const ringColor = isBad
    ? "#F43F5E"
    : remainPct >= 50
      ? "brand"
      : remainPct >= 25
        ? "#F59E0B"
        : "#F43F5E";

  const heroMainHtml = isExpired
    ? `<span>${esc(t.expired)}</span>`
    : daysLeft !== null
      ? `${daysLeft} <span>${esc(t.days)}</span>`
      : heroExpiry < 0
        ? `<span>${esc(t.onHold)}</span>`
        : dnsOnlyLink?.duration_days
          ? `${fmt(dnsOnlyLink.duration_days)} <span>${esc(t.days)}</span>`
          : `<span>${esc(t.unlimited)}</span>`;

  const uniqueUris = [...new Set(parts.flatMap((x) => parseUris(x.raw)))];
  const cfgRowsHtml = uniqueUris
    .map((uri) => {
      const m = parseUriMeta(uri);
      return `<div class="ip-row-item">
        <div class="ip-details-left">
          <div class="action-mini-flag">${esc(m.flag)}</div>
          <div class="ip-meta-block">
            <div class="ip-address-text en-font">${esc(m.remark)}</div>
            <span class="ip-protocol-badge-box en-font">${buildProtocolBadge(m.parts)}</span>
          </div>
        </div>
        <div class="ip-row-btns">
          <button type="button" class="ip-copy-btn icon-only" data-qr-val="${esc(uri)}" aria-label="QR">${I.qr}</button>
          <button type="button" class="ip-copy-btn" data-copy-val="${esc(uri)}">${I.copy} ${esc(t.copy)}</button>
        </div>
      </div>`;
    })
    .join("");

  const leaseOptions = (l: Link) => {
    const remaining = l.expires_at
      ? l.expires_at - Date.now()
      : l.duration_days
        ? l.duration_days * DAY
        : Infinity;
    return ipHours
      .filter((h) => remaining >= h * 3600000)
      .map(
        (h) =>
          `<option value="${h}">${fmt(h)} ${esc(h === 1 ? t.hour : t.hours)}</option>`,
      )
      .join("");
  };

  // Native Smart DNS Live IP Cards (shown right on Dashboard for instant visibility!)
  const dnsCardsHtml = dnsRecords
    .map(({ stats, l, ips, addresses, groups }) => {
      const matched = detectedIp && ips.includes(detectedIp);
      const hasAnyIp = ips.length > 0;
      const canActivate =
        ["active", "pending_ip"].includes(l.status) &&
        (!l.expires_at || l.expires_at > Date.now());
      const bannerCls = matched ? "" : hasAnyIp || !detectedIp ? " warn" : " warn";
      const bannerText = matched
        ? t.ipMatched
        : hasAnyIp && detectedIp
          ? t.ipMismatch
          : !detectedIp
            ? t.ipNoDetect
            : t.ipNotSet;
      const btnText = matched
        ? t.ipBtnRefresh
        : hasAnyIp
          ? t.ipBtnSwitch
          : t.ipBtnActivate;
      const endpointRows = Object.entries(addresses)
        .map(
          ([k, v]) => `<div class="ip-row-item">
            <div class="ip-details-left">
              <div class="ip-meta-block">
                <span class="ip-protocol-badge-box en-font">${buildProtocolBadge([k])}</span>
                <div class="ip-address-text en-font ltr">${esc(v)}</div>
              </div>
            </div>
            <button type="button" class="ip-copy-btn" data-copy-val="${esc(v)}">${I.copy} ${esc(t.copy)}</button>
          </div>`,
        )
        .join("");

      return `<section class="dns-hero-card${!matched && canActivate ? " needs-ip" : ""}">
        <div class="dns-head">
          <div class="dns-title">${I.dns}<span>${esc(t.dns)}</span></div>
          <span class="dns-state-pill ${stats.status === "active" && matched ? "" : stats.status === "expired" || stats.status === "blocked" ? "alert" : "warn"}">${esc(t[stats.status] || stats.status)}</span>
        </div>

        <div class="ip-compare">
          <div class="ip-box current${matched ? " matched" : detectedIp ? " mismatch" : ""}">
            <small>${esc(t.browserIp)}</small>
            <code dir="ltr">${esc(detectedIp || "—")}</code>
          </div>
          <div class="ip-arrow">${I.arrow}</div>
          <div class="ip-box${hasAnyIp ? (matched ? " matched" : "") : ""}">
            <small>${esc(t.registered)}</small>
            <code dir="ltr">${esc(ips.join(" · ") || t.ipUnsetShort)}</code>
          </div>
        </div>

        <div class="ip-status-banner${bannerCls}">
          ${matched ? I.check : I.warn}
          <span>${esc(bannerText)}</span>
        </div>

        ${
          canActivate
            ? `<div class="ip-hint-box">${I.warn}<span>${esc(t.currentIp)} · <code dir="ltr">${esc(detectedIp || "—")}</code> — ${esc(t.ipWarningOffVpn)}</span></div>
               <form class="dns-form" data-link="${l.id}">
                 <label>${esc(t.ipLease)}
                   <select name="hours">
                     <option value="0">${esc(t.untilPlanEnd)}</option>
                     ${leaseOptions(l)}
                   </select>
                 </label>
                 ${on(s, "manual_ip") ? `<input name="ip" aria-label="${esc(t.manual)}" placeholder="${esc(t.manual)}" dir="ltr">` : ""}
                 <button type="submit" class="dns-submit-btn${!matched && hasAnyIp ? " warn" : ""}"${!detectedIp && !on(s, "manual_ip") ? " disabled" : ""}>
                   ${I.zap}<span>${esc(btnText)}</span>
                 </button>
               </form>`
            : ""
        }

        ${
          l.ip_expires_at
            ? `<div class="dns-lease-meta"><span>${esc(t.ipLeaseEnds)}</span><bdi dir="ltr" class="en-font"><b>${esc(isFa ? toJalali(l.ip_expires_at, true) : new Date(l.ip_expires_at).toLocaleString(lang.code))}</b></bdi></div>`
            : ""
        }

        ${groups.length ? `<div class="dns-chips">${groups.map((g) => `<span class="dns-chip">${esc(g)}</span>`).join("")}</div>` : ""}

        ${
          endpointRows
            ? `<div class="action-dropdown-menu dns-card-endpoints">${endpointRows}</div>`
            : `<p class="ip-hint-box">${esc(t.noDnsEndpoint)}</p>`
        }
      </section>`;
    })
    .join("");

  const hasDns = dnsRecords.length > 0;
  const activeOs = detectOsGroup(ua);
  const title = esc(s.dsub_brand || s.store_name);
  const faqItems =
    on(s, "dsub_show_faq") && s.dsub_faq
      ? s.dsub_faq
          .split(/\r?\n/)
          .map((line) => line.split("|").map((p) => p.trim()))
          .filter(([q, a]) => q && a)
      : [];

  // Default dark mode (user's template), respecting light/auto preference
  const initTheme = s.dsub_theme === "light" ? "light" : "dark";
  const labels = Object.fromEntries(
    [
      "copied",
      "copiedShort",
      "allCopied",
      "slow",
      "badIP",
      "ipConflict",
      "busy",
      "upstream",
      "auth",
      "error",
      "missing",
      "disabled",
      "badLease",
      "quotaExhausted",
    ].map((k) => [k, t[k] || k]),
  );

  const deepLink = (a: ClientApp) =>
    a.scheme + (a.encode ? encodeURIComponent(url) : url);

  const appsPanels = (["android", "ios", "desktop"] as const)
    .map(
      (os) => `<div class="apps-grid-panel" data-os-panel="${os}"${os === activeOs ? "" : " hidden"}>
        ${APPS[os]
          .map(
            (a) => `<div class="client-card-item">
              <div class="client-info-side">
                <div class="client-icon-box">${I.dl}</div>
                <div style="min-width:0">
                  <div class="client-title-text">${esc(a.name)}</div>
                  <div class="client-subtitle-text">${esc(isFa ? a.subFa : a.subEn)}</div>
                </div>
              </div>
              <div class="client-actions">
                ${hasVpn ? `<a class="client-btn primary" href="${esc(deepLink(a))}">${esc(t.directAdd)}</a>` : ""}
                <a class="client-btn" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(t.downloadApp)}</a>
              </div>
            </div>`,
          )
          .join("")}
      </div>`,
    )
    .join("");

  const defaultDeskTab = hasVpn ? "links" : hasDns ? "dns" : "apps";
  const showConfigs = on(s, "dsub_show_configs") && uniqueUris.length > 0;
  const showQr = on(s, "dsub_show_qr");
  const avatarSrc = s.dsub_logo_url || "/clivpn-mark.svg";

  return `<!doctype html>
<html lang="${lang.code}" dir="${lang.dir}" data-theme="${esc(initTheme)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="${initTheme === "light" ? "#f2f6fc" : "#060911"}">
<meta name="csrf" content="${csrfToken}">
<title>${title} · ${esc(subName)}</title>
<link rel="icon" href="/clivpn-mark.svg" type="image/svg+xml">
<link rel="stylesheet" href="/portal.css">
</head>
<body class="sub-body" data-desk-tab="${esc(defaultDeskTab)}" data-mob-screen="dashboard" data-labels="${esc(JSON.stringify(labels))}">
<canvas id="bg-grid" aria-hidden="true"></canvas>

<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <defs>
    <linearGradient id="clivpnWave" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#00B4FF"/>
      <stop offset="52%" stop-color="#2563EB"/>
      <stop offset="100%" stop-color="#7C3AED"/>
    </linearGradient>
  </defs>
</svg>

<div class="sub-shell">
<header class="sub-header">
  <div class="profile-container">
    <div class="profile-img-wrapper">
      <div class="profile-img ${stateCls}">
        <img src="${esc(avatarSrc)}" alt="${title}">
      </div>
      <span class="online-dot ${stateCls}"></span>
      <span class="online-status-text ${stateCls}">${esc(t[effectiveStatus] || effectiveStatus)}</span>
    </div>
    <div class="user-info">
      <div class="user-name">
        <span class="wave-icon"><svg viewBox="0 0 24 24"><path d="M7 23h7.5c2.2 0 4-1.8 4-4v-7.5c0-.8-.7-1.5-1.5-1.5s-1.5.7-1.5 1.5V11h-.5V4.5c0-.8-.7-1.5-1.5-1.5S12 3.7 12 4.5V11h-.5V2.5c0-.8-.7-1.5-1.5-1.5S8.5 1.7 8.5 2.5V11h-.5V5.5c0-.8-.7-1.5-1.5-1.5S5 4.7 5 5.5v10.3c-.6-.7-1.5-1.1-2.4-.9-.9.2-1.5 1.1-1.4 2 .2 1.9 2 4.2 3.8 5.4C5.7 22.7 6.3 23 7 23z" fill="url(#clivpnWave)"/></svg></span>
        <span>${esc(t.greeting)}</span>
        <span class="username-text">${esc(subName)}</span>
      </div>
      <small class="brand-sub">${title}</small>
    </div>
  </div>
  <div class="header-icons">
    ${
      isPreview
        ? ""
        : `<div class="lang-container">
             <button type="button" class="header-icon" id="langBtn">${I.globe}<span class="en-font">${esc(lang.code.toUpperCase())}</span></button>
             <div class="lang-dropdown" id="langMenu">
               ${lang.languages.map((l) => `<a href="?view=page&amp;lang=${encodeURIComponent(l.code)}" class="${l.code === lang.code ? "active" : ""}">${esc(l.name)}</a>`).join("")}
             </div>
           </div>`
    }
    <button type="button" class="header-icon" id="themeBtn" aria-label="${esc(t.changeTheme)}">${I.moon}</button>
  </div>
</header>

<main id="screen-dashboard" class="app-screen active-screen">
  <div class="sub-hero">
    <section class="subscription-card${heroCls}">
      <div class="status-right">
        <div class="active-badge">
          <span class="status-dot-ring">${isBad ? I.x : I.check}</span>
          <span>${esc(t[effectiveStatus] || effectiveStatus)}</span>
        </div>
        <div class="days-left en-font">${heroMainHtml}</div>
        <div class="expire-date">${esc(t.expires)} · ${esc(expiryText)}</div>
      </div>
      <div class="progress-circle" data-pct="${remainPct}" data-color="${ringColor}">
        <div class="radar-sweep"></div>
        <div class="progress-text">
          <span class="percent en-font">${remainPct}%</span>
          <span class="label">${esc(t.remaining)}</span>
        </div>
      </div>
    </section>

    <div class="hero-stats-grid">
      <section class="stats-card">
        <div class="stat-item">
          <div class="stat-header-row">
            <span class="stat-icon-wrapper c-blue">${I.db}</span>
            <span class="stat-title">${esc(t.totalVolume)}</span>
          </div>
          <div class="stat-value accent en-font ltr">${totalBytes ? formatBytesSmart(totalBytes, primaryUnit, lang.code) : esc(t.unlimited)}</div>
        </div>
        <div class="stat-divider"></div>
        <div class="stat-item">
          <div class="stat-header-row">
            <span class="stat-icon-wrapper c-cyan">${I.pie}</span>
            <span class="stat-title">${esc(t.totalUsage)}</span>
          </div>
          <div class="stat-value en-font ltr">${formatBytesSmart(usedBytes, primaryUnit, lang.code)}</div>
        </div>
        <div class="stat-divider"></div>
        <div class="stat-item">
          <div class="stat-header-row">
            <span class="stat-icon-wrapper c-violet">${I.down}</span>
            <span class="stat-title">${esc(t.downloadLabel)}</span>
          </div>
          <div class="stat-value en-font ltr">${formatBytesSmart(downBytes, primaryUnit, lang.code)}</div>
        </div>
        <div class="stat-divider"></div>
        <div class="stat-item">
          <div class="stat-header-row">
            <span class="stat-icon-wrapper c-amber">${I.up}</span>
            <span class="stat-title">${esc(t.upload)}</span>
          </div>
          <div class="stat-value en-font ltr">${formatBytesSmart(upBytes, primaryUnit, lang.code)}</div>
        </div>
      </section>

      <section class="details-grid">
        <div class="detail-card dup-used-tile">
          <span class="label">${esc(t.totalUsage)}</span>
          <span class="value en-font ltr">${formatBytesSmart(usedBytes, primaryUnit, lang.code)}</span>
        </div>
        <div class="detail-card dup-used-tile">
          <span class="label">${esc(t.remaining)}</span>
          <span class="value accent-value en-font ltr">${totalBytes ? remainPct + "%" : "∞"}</span>
        </div>
        <div class="detail-card">
          <span class="label">${esc(t.remainingVolume)}</span>
          <span class="value${isBad ? " alert-value" : ""}">${pooled ? (totalBytes ? `<span class="ltr">${fmt(remainBytes / primaryUnit)} GB</span>` : esc(t.unlimited)) : `${esc(t.remaining)} · ${totalBytes ? fmt(remainBytes / primaryUnit) + " GB" : esc(t.unlimited)}`}</span>
        </div>
        <div class="detail-card">
          <span class="label">${esc(t.daysLeft)}</span>
          <span class="value en-font">${daysLeft !== null ? `${daysLeft} ${esc(t.days)}` : "—"}</span>
        </div>
      </section>
    </div>
  </div>

  ${
    shared
      ? `<section class="shared-strip">
           <div class="shared-head"><span>${esc(t.sharedQuota)}</span><span>${shared.total ? Math.min(100, Math.round(((shared.up + shared.down) / shared.total) * 100)) + "%" : "∞"}</span></div>
           ${on(s, "dsub_show_chart") && shared.total ? `<progress class="shared-bar" max="${shared.total}" value="${shared.up + shared.down}"></progress>` : ""}
           <div class="shared-meta">
             <span>${esc(t.used)} · ${fmt((shared.up + shared.down) / GiB)} GB</span>
             <strong>${esc(t.remaining)} · ${shared.total ? fmt(Math.max(0, shared.total - shared.up - shared.down) / GiB) + " GB" : esc(t.unlimited)}</strong>
           </div>
         </section>`
      : ""
  }

  ${dnsCardsHtml}
  ${dnsRecords.length < dnsTotal ? `<div class="ip-status-banner alert">${I.warn}<span>${esc(t.dns)} · ${esc(t.offline)}</span></div>` : ""}

  <section class="promo-card">
    <div class="promo-text">${s.dsub_notice ? esc(s.dsub_notice) : esc(t.promoCta)}</div>
    <div class="promo-buttons">
      ${subTrial ? "" : `<a href="${esc(renew)}" class="promo-btn primary">${I.renew}<span>${esc(t.renewSub)}</span></a>`}
      <a href="${esc(support)}" class="promo-btn">${I.send}<span>${esc(t.support)}</span></a>
    </div>
  </section>

  <section class="actions-grid">
    ${
      subTrial
        ? `<a class="action-card renew" href="${esc(support)}">${I.send}<span class="action-label">${esc(t.support)}</span></a>`
        : `<a class="action-card renew" href="${esc(renew)}">${I.renew}<span class="action-label">${esc(t.renewSub)}</span></a>`
    }
    <button type="button" class="action-card link" id="btnCopySub" data-sub-url="${esc(url)}">
      ${I.link}<span class="action-label" id="lblCopySub">${esc(t.copySubLink)}</span>
    </button>
    ${
      showQr
        ? `<button type="button" class="action-card qr" data-qr data-qr-val="${esc(url)}">${I.qr}<span class="action-label">${esc(t.qrCodeLabel)}</span></button>`
        : `<button type="button" class="action-card qr" disabled>${I.qr}<span class="action-label">${esc(t.qrCodeLabel)}</span></button>`
    }
    <button type="button" class="action-card config" id="btnToggleCfg"${showConfigs ? "" : " disabled"}>
      ${I.cfg}<span class="action-label">${esc(t.copyConfig)}</span>
    </button>
  </section>

  <nav class="desk-tabs" role="tablist" aria-label="${esc(t.dashboardTab)}">
    ${hasVpn ? `<button type="button" class="desk-tab${defaultDeskTab === "links" ? " active" : ""}" data-desk-tab="links" role="tab">${I.link}<span>${esc(t.linksTab)}</span></button>` : ""}
    ${hasDns ? `<button type="button" class="desk-tab${defaultDeskTab === "dns" ? " active" : ""}" data-desk-tab="dns" role="tab">${I.dns}<span>${esc(t.dnsTab)}</span></button>` : ""}
    <button type="button" class="desk-tab${defaultDeskTab === "apps" ? " active" : ""}" data-desk-tab="apps" role="tab">${I.dl}<span>${esc(t.appsTab)}</span></button>
    ${showConfigs ? `<button type="button" class="desk-tab" data-desk-tab="configs" role="tab">${I.cfg}<span>${esc(t.configs)}</span><span class="sub-tab-count en-font">${uniqueUris.length}</span></button>` : ""}
  </nav>

  ${
    hasVpn
      ? `<section class="desk-links-panel" id="desk-panel-links">
           <div class="ip-row-item">
             <span class="sub-tag-pill en-font">SUB</span>
             <div class="ip-meta-block">
               <div class="ip-address-text">${esc(t.subscription)}</div>
               <div class="ip-row-suburl en-font" title="${esc(url)}">${esc(url)}</div>
             </div>
             <div class="ip-row-btns">
               <button type="button" class="ip-copy-btn" data-copy-val="${esc(url)}">${I.copy} ${esc(t.copy)}</button>
               ${showQr ? `<button type="button" class="ip-copy-btn icon-only" data-qr-val="${esc(url)}" aria-label="QR">${I.qr}</button>` : ""}
             </div>
           </div>
           ${
             showQr
               ? `<div class="sub-qr-card">
                    <div class="sub-qr-code" id="inlineSubQr" data-qr-val="${esc(url)}" aria-label="QR Code"></div>
                    <div class="sub-qr-body">
                      <div class="sub-qr-title">${esc(t.scanTitle)}</div>
                      <div class="sub-qr-hint">${esc(t.scanHint)}</div>
                    </div>
                  </div>`
               : ""
           }
         </section>`
      : ""
  }

  ${
    showConfigs
      ? `<div class="action-dropdown-container" id="cfgDropdown">
           <div class="action-dropdown-menu">
             <button type="button" class="copy-all-btn" data-copy-all="${esc(uniqueUris.join("\n"))}">${I.copy}<span>${esc(t.copyAll)} (${uniqueUris.length})</span></button>
             ${cfgRowsHtml}
           </div>
         </div>`
      : ""
  }
</main>

${
  hasDns
    ? `<section id="screen-dns" class="app-screen">
         <div class="section-title">${esc(t.dnsSetupGuide)}</div>
         <div class="guide-card">
           <div class="guide-step"><b>۱</b><span>${esc(t.dnsStep1)}</span></div>
           <div class="guide-step"><b>۲</b><span>${esc(t.dnsStep2)}</span></div>
           <div class="guide-step"><b>۳</b><span>${esc(t.dnsStep3)}</span></div>
         </div>
         <div class="section-title">${esc(t.dnsEndpointsTitle)}</div>
         ${dnsRecords
           .map(
             (r) => `<div class="action-dropdown-menu" style="margin-bottom:12px">${
               Object.entries(r.addresses)
                 .map(
                   ([k, v]) => `<div class="ip-row-item">
                     <div class="ip-details-left"><div class="ip-meta-block"><span class="ip-protocol-badge-box en-font">${buildProtocolBadge([k])}</span><div class="ip-address-text en-font ltr">${esc(v)}</div></div></div>
                     <button type="button" class="ip-copy-btn" data-copy-val="${esc(v)}">${I.copy} ${esc(t.copy)}</button>
                   </div>`,
                 )
                 .join("") || `<p class="ip-hint-box">${esc(t.noDnsEndpoint)}</p>`
             }</div>`,
           )
           .join("")}
       </section>`
    : ""
}

<section id="screen-download" class="app-screen">
  <div class="section-title">${esc(t.appsTab)}</div>
  <div class="download-os-tabs">
    <button type="button" class="os-tab-btn${activeOs === "android" ? " active-tab" : ""}" data-os-tab="android">${esc(t.androidTab)}</button>
    <button type="button" class="os-tab-btn${activeOs === "ios" ? " active-tab" : ""}" data-os-tab="ios">${esc(t.iosTab)}</button>
    <button type="button" class="os-tab-btn${activeOs === "desktop" ? " active-tab" : ""}" data-os-tab="desktop">${esc(t.desktopTab)}</button>
  </div>
  ${appsPanels}
</section>

${
  faqItems.length
    ? `<div class="faq-card"><div class="section-title" style="margin-top:4px">${esc(t.faq)}</div>${faqItems.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("")}</div>`
    : ""
}

<footer class="sub-footer">
  <div class="footer-brand">
    <span class="clivpn-logo-badge"><img src="/clivpn-logo.jpg" alt="Clivpn" class="clivpn-logo"></span>
    <span>${esc(s.dsub_footer_text || s.dsub_brand || s.store_name)}</span>
  </div>
  <div class="footer-links">
    ${subTrial ? "" : `<a href="${esc(renew)}">${I.renew}<span>${esc(t.renewSub)}</span></a>`}
    <a href="${esc(support)}">${I.send}<span>${esc(t.support)}</span></a>
  </div>
</footer>
</div>

<nav class="bottom-nav">
  <button type="button" class="nav-item active" data-screen="dashboard">${I.home}<span>${esc(t.dashboardTab)}</span></button>
  ${hasDns ? `<button type="button" class="nav-item" data-screen="dns">${I.dns}<span>${esc(t.dnsTab)}</span></button>` : ""}
  <button type="button" class="nav-item" data-screen="download">${I.dl}<span>${esc(t.appsTab)}</span></button>
</nav>

<dialog>
  <div id="qr"></div>
  <p class="qr-caption" id="qrCaption"></p>
  <form method="dialog"><button type="submit">${esc(t.close)}</button></form>
</dialog>
<output role="status" hidden></output>
<script type="module" src="/portal.js"></script>
<script src="/bg-grid.js" defer></script>
</body>
</html>`;
}

export async function portal(c: C) {
  const e = c.env,
    token = c.req.param("token")!,
    ua = c.req.header("user-agent") || "";
  const page =
    c.req.query("raw") !== "1" &&
    browser(ua, c.req.header("accept") || "", c.req.query("view"));
  const [sub, s] = await Promise.all([subByToken(e, token), settings(e)]);
  const url = base(e) + "/s/" + token,
    bot = s.bot_username || e.BOT_USERNAME;
  const support =
    s.dsub_support_url ||
    (bot ? "https://t.me/" + bot + "?start=support" : base(e));
  const renew = bot
    ? "https://t.me/" + bot + "?start=renew_" + sub.id
    : base(e) + "/mini?renew=" + sub.id;
  const [items, lang] = await Promise.all([
    links(e, sub.id),
    locale(e, c.req.query("lang") || sub.lang),
  ]);
  const { t } = lang;
  const pooled = sub.quota_bytes !== null;
  const vpn = items.filter((l) => l.kind === "3x-ui" && l.status === "active");
  const dns = items.filter(
    (l) => l.kind === "dn3-ui" && l.status !== "deleted",
  );
  const [vp, dnsResults] = await Promise.all([
    Promise.allSettled(
      vpn.map(async (l) => {
        const p = await provider(e, l.panel_id);
        check(p.kind === "3x-ui");
        const [part, tr] = await Promise.all([
          upstream(e, l, p, page || vpn.length > 1 ? "v2rayNG" : ua, pooled),
          pooled && l.external_client_id
            ? p.getClientTraffic(l.external_client_id).catch(() => null)
            : null,
        ]);
        return {
          l,
          part: tr ? { ...part, ...vpnUsage(l, tr) } : part,
          stats: pooled ? (tr ? vpnUsage(l, tr) : undefined) : part,
        };
      }),
    ),
    Promise.allSettled(
      (page || !vpn.length || pooled ? dns : []).map(async (l) => {
        const p = await provider(e, l.panel_id);
        check(p.kind === "dn3-ui");
        const [meta, client] = await Promise.all([
          dnsMeta(e, l.panel_id, p),
          l.external_client_id ? p.getClient(l.external_client_id) : null,
        ]);
        check(!client || client.name === l.client_name, "upstream");
        const ids = client?.groups ?? JSON.parse(l.group_ids);
        const stats = dnsUsage(l, client);
        return {
          l,
          stats,
          ips: client?.ips ?? [],
          addresses: endpoints(meta.settings, p.publicEndpoints),
          groups: meta.groups
            .filter(
              (g) => client?.all_groups || !ids?.length || ids.includes(g.id),
            )
            .map((g) => g.name),
        };
      }),
    ),
  ]);
  const vpnRecords = vp.flatMap((v) =>
    v.status === "fulfilled" ? [v.value] : [],
  );
  const parts = vpnRecords.map((v) => v.part);
  const records = dnsResults.flatMap((r) =>
    r.status === "fulfilled" ? [r.value] : [],
  );
  const measured = new Map(
    [...vpnRecords, ...records].map((x) => [x.l.id, x.stats]),
  );
  const shared =
    sub.quota_bytes === null
      ? undefined
      : sharedUsage(
          sub.quota_bytes,
          items.map((l) => ({ l, stats: measured.get(l.id) })),
        );
  if (!page) {
    check(!vpn.length || parts.length, "upstream", 502);
    check(parts.length || records.length, "expired", 410);
    const addresses = records.flatMap((r) =>
      Object.entries(r.addresses).map(([k, v]) => k + " = " + v),
    );
    if (!parts.length && !addresses.length) return c.text(t.noDnsEndpoint, 503);
    return rawResponse(parts, addresses, s, url, support, shared);
  }
  let detected = "";
  try {
    detected = ipAddress(c.req.header("CF-Connecting-IP") || "");
  } catch {
    /* No trusted client address. */
  }
  return c.html(
    renderPortalPage({
      lang,
      s,
      ua,
      subName: sub.name,
      subStatus: sub.status,
      subTrial: sub.trial,
      url,
      renew,
      support,
      csrfToken: await csrf(e, token),
      shared,
      hasVpn: items.some((l) => l.kind === "3x-ui"),
      parts,
      dnsRecords: records,
      dnsTotal: dns.length,
      detectedIp: detected,
    }),
  );
}

export async function portalPreview(c: C) {
  const e = c.env;
  const saved = await settings(e, true);
  const q = (k: string) => c.req.query(k);
  const s: Settings = {
    ...saved,
    dsub_theme: q("theme") || saved.dsub_theme,
    dsub_brand: q("brand") ?? saved.dsub_brand,
    dsub_notice: q("notice") ?? saved.dsub_notice,
    dsub_footer_text: q("footer") ?? saved.dsub_footer_text,
    dsub_show_chart: "true",
    dsub_show_apps: "true",
    dsub_show_qr: "true",
    dsub_show_configs: "true",
  };
  const lang = await locale(e, q("lang") || "fa");
  const sampleUrl = base(e) + "/s/preview-sample-token";
  const html = renderPortalPage({
    lang,
    s,
    ua: c.req.header("user-agent") || "Android",
    subName: lang.code === "fa" ? "طرح پلاس (پیش‌نمایش)" : "Plus Plan (Preview)",
    subStatus: "active",
    subTrial: 0,
    url: sampleUrl,
    renew: "#",
    support: "#",
    csrfToken: "preview",
    hasVpn: true,
    parts: [
      {
        up: 2.1 * GiB,
        down: 14.4 * GiB,
        total: 50 * GiB,
        expiry: Date.now() + 18 * DAY,
        status: "active",
        raw: "vless://00000000-0000-0000-0000-000000000000@demo.example:443?type=ws&security=tls#🇩🇪 Germany-VIP",
        type: "text/plain",
      },
    ],
    dnsRecords: [],
    dnsTotal: 0,
    detectedIp: "198.51.100.1",
    isPreview: true,
  });
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; script-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'",
    },
  });
}
