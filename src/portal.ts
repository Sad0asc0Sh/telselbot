import type { Context } from "hono";
import qrcode from "qrcode-generator";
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
  Problem,
  rate,
  required,
  seal,
  subscriptionUrls,
  type App,
  type Env,
  type Link,
  type Subscription,
} from "./core";
import { on, settings, type Settings } from "./config/settings-schema";
import { locale } from "./i18n";
import { links } from "./payments/fulfill";
import { provider, dnsMeta } from "./providers";
import {
  endpointEntries,
  endpoints,
  GB,
  ipAddress,
  type DnsClient,
  type DnsEndpointView,
} from "./providers/dn3ui";
import { GiB, type ThreeXUI } from "./providers/threexui";
import { missingRoute } from "./providers/types";
import { activate, dnsLimitReached, ipHours } from "./services/dns";
import { metered } from "./services/quota";
import { origin } from "./auth";
import { toJalali } from "./utils/jalali";
import {
  aliasAccess, legacyPortalRedirect, portalAccessPost, portalLoginView, portalSession, shortAlias, shortPortal,
} from "./services/portal-access";
import { authorizeDevice } from "./services/device-access";
import { PORTAL_LOGO_DATA_URL, PORTAL_MARK_DATA_URL } from "./portal-assets";

import { resolveBotUsername } from "./telegram/api";
import { externalSupport, telegramAction } from "./telegram/commands";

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
    !/v2ray|xray|clash|mihomo|hiddify|sing-?box|\bhapp\b|streisand|shadowrocket|nekobox|nekoray|stash|okhttp|sub-?client|vpn|zedsecure|v2box|foxray|karing|loon\/|surge\/|quantumult|\bincy\b|matsuri|exclave|mahsa|amnezia|fairvpn|wings-?x|dart\/|cfnetwork|go-http-client|curl|wget/i.test(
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
      const compact = text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
      const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
      text = new TextDecoder().decode(decode(padded));
    } catch {
      return [];
    }
  }
  return text
    .split(/\r?\n/)
    .map((v) => v.trim())
    .filter((v) =>
      /^(vless|vmess|ss|ssr|trojan|hysteria2?|hy2|tuic|wireguard|wg|vpn|masque|socks|anytls):\/\/\S+/i.test(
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

type OsGroup = "android" | "apple" | "windows";

function detectOsGroup(ua: string): OsGroup {
  if (/iPhone|iPad|iPod|Macintosh/i.test(ua)) return "apple";
  if (/Android/i.test(ua)) return "android";
  return "windows";
}

interface ClientApp {
  name: string;
  mark: string;
  subFa: string;
  subEn: string;
  scheme?: string;
  encode?: boolean;
  url?: string;
  dlLabelKey?: "googlePlay" | "appStore" | "downloadApp";
  nativeGuide?: boolean;
}

const VPN_APPS: Record<OsGroup, ClientApp[]> = {
  android: [
    {
      name: "ZedSecure",
      mark: "Z",
      subFa: "گوگل پلی • چندپروتکله و هوشمند",
      subEn: "Google Play · Multi-protocol client",
      url: "https://play.google.com/store/apps/details?id=com.zedsecure.vpn",
      dlLabelKey: "googlePlay",
    },
    {
      name: "Happ",
      mark: "H",
      subFa: "گوگل پلی • سریع و سبک",
      subEn: "Google Play · Fast Xray client",
      scheme: "happ://add/",
      url: "https://play.google.com/store/apps/details?id=su.happ.proxyutility",
      dlLabelKey: "googlePlay",
    },
    {
      name: "Hiddify",
      mark: "Hi",
      subFa: "گوگل پلی • متن‌باز و مدرن",
      subEn: "Google Play · Open-source client",
      scheme: "hiddify://import/",
      url: "https://play.google.com/store/apps/details?id=app.hiddify.com",
      dlLabelKey: "googlePlay",
    },
  ],
  apple: [
    {
      name: "Happ",
      mark: "H",
      subFa: "اپ‌استور • آیفون، آیپد و مک",
      subEn: "App Store · iPhone, iPad & Mac",
      scheme: "happ://add/",
      url: "https://apps.apple.com/app/happ-proxy-utility/id6504287215",
      dlLabelKey: "appStore",
    },
    {
      name: "Hiddify",
      mark: "Hi",
      subFa: "اپ‌استور • آیفون، آیپد و مک",
      subEn: "App Store · iPhone, iPad & Mac",
      scheme: "hiddify://import/",
      url: "https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532",
      dlLabelKey: "appStore",
    },
  ],
  windows: [
    {
      name: "Happ",
      mark: "H",
      subFa: "نسخهٔ رسمی دسکتاپ ویندوز",
      subEn: "Official Windows desktop release",
      scheme: "happ://add/",
      url: "https://github.com/Happ-proxy/happ-desktop/releases/latest",
      dlLabelKey: "downloadApp",
    },
  ],
};

const DNS_APPS: Record<OsGroup, ClientApp[]> = {
  android: [
    {
      name: "DNS Changer",
      mark: "DC",
      subFa: "گوگل پلی • تنظیم سریع DNS روی اندروید",
      subEn: "Google Play · Quick Android DNS switcher",
      url: "https://play.google.com/store/apps/details?id=com.burakgon.dnschanger",
      dlLabelKey: "googlePlay",
    },
  ],
  apple: [
    {
      name: "iOS / macOS DNS",
      mark: "NS",
      subFa: "تنظیم بومی در Wi-Fi / Network بدون نیاز به برنامه اضافی",
      subEn: "Built-in Wi-Fi / Network DNS setup without extra apps",
      nativeGuide: true,
    },
  ],
  windows: [
    {
      name: "DNS Jumper",
      mark: "DJ",
      subFa: "ابزار سبک و محبوب تغییر سریع DNS در ویندوز",
      subEn: "Lightweight Windows DNS switcher (Sordum)",
      url: "https://www.sordum.org/7952/dns-jumper-v2-3/",
      dlLabelKey: "downloadApp",
    },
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
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3 4 6.2v5.4c0 5 3.4 8.8 8 10.4 4.6-1.6 8-5.4 8-10.4V6.2z"/></svg>',
  android: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 10h12v7a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zM7 10a5 5 0 0 1 10 0M8 4l1.5 2M16 4l-1.5 2"/></svg>',
  apple: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16.5 12.6c0-2.1 1.7-3.2 1.8-3.3-1-1.5-2.6-1.7-3.1-1.7-1.3-.1-2.6.8-3.3.8-.7 0-1.8-.8-2.9-.8-1.5 0-2.9.9-3.6 2.2-1.6 2.7-.4 6.8 1.1 9 .7 1.1 1.6 2.3 2.8 2.2 1.1 0 1.6-.7 2.9-.7 1.3 0 1.7.7 2.9.7 1.2 0 2-1.1 2.7-2.2.9-1.2 1.2-2.4 1.2-2.5 0 0-2.5-1-2.5-3.7ZM14.3 5.9c.6-.8 1-1.8.9-2.9-.9 0-2 .6-2.6 1.4-.6.7-1.1 1.8-.9 2.8 1 .1 2-.5 2.6-1.3Z"/></svg>',
  windows: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 5.5 10.5 4.4v7.1H3V5.5Zm8.5-1.2L21 3v8.5h-9.5V4.3ZM3 12.5h7.5v7.1L3 18.5v-6Zm8.5 0H21V21l-9.5-1.3v-7.2Z"/></svg>',
};

type Stats = {
  up: number;
  down: number;
  total: number;
  expiry: number;
  status: string;
};

function dnsStatus(l: Link, client?: DnsClient | null) {
  const now = Date.now();
  if (l.expires_at > 0 && l.expires_at <= now) return "expired";
  if (l.ip_expires_at > 0 && l.ip_expires_at <= now) return "pending_ip";
  if (l.status !== "active" || !client) return l.status;
  if (l.quota_paused || dnsLimitReached(client)) return "blocked";
  if (!client.enabled) return "disabled";
  if (client.blocked !== false) return "blocked";
  return client.throttled ? "throttled" : l.status;
}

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
    status: dnsStatus(l, client),
  };
}

export function sharedUsage(
  total: number,
  items: { l: Link; stats?: Stats }[],
): Stats {
  let up = 0,
    used = items[0]?.l.retired_bytes ?? 0;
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
    return dnsUsage(l, await p.linkedClient(l.external_client_id, l.client_name));
  }
  const p = await provider(e, l.panel_id);
  if (l.status === "active" && l.external_client_id && p.kind === "3x-ui")
    return vpnUsage(l, await p.getClientTraffic(l.external_client_id, l.counter_bytes));
  return {
    up: 0,
    down: 0,
    total: Math.round(l.volume_gb * GiB),
    expiry: l.expires_at,
    status: l.status,
  };
}

interface Part extends Stats {
  raw: string;
  type: string;
}

interface ClientSubHeaders {
  limited?: boolean;
  hwid?: string;
  deviceOs?: string;
  verOs?: string;
  deviceModel?: string;
}

async function fetchSubscription(
  initialUrl: string,
  headers: Record<string, string>,
): Promise<Response> {
  const initialOrigin = new URL(initialUrl).origin;
  let current = initialUrl;
  for (let hop = 0; hop <= 2; hop++) {
    const r = await fetch(current, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(4500),
    });
    if (r.status >= 300 && r.status < 400) {
      const location = r.headers.get("location");
      check(location && hop < 2, "upstream", 502);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new Problem("upstream", 502);
      }
      check(
        next.protocol === "https:" && next.origin === initialOrigin,
        "upstream",
        502,
      );
      current = next.href;
      continue;
    }
    return r;
  }
  throw new Problem("upstream", 502);
}

async function upstream(
  e: Env,
  l: Link,
  p: ThreeXUI,
  ua: string,
  pooled: boolean,
  clientHeaders?: ClientSubHeaders,
): Promise<Part> {
  const profile =
    ua
      .match(
        /clash|mihomo|sing-?box|hiddify|v2rayng|v2rayn|happ|streisand|shadowrocket|loon|incy|nekobox|nekoray|stash|karing|v2box|zedsecure|foxray/i,
      )?.[0]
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
    l.inbound_ids +
    ":" +
    profile +
    (pooled ? ":pool" : "");
  const fallbackStats = async (): Promise<Stats> =>
    pooled
      ? vpnUsage(l, { up: 0, down: 0, total: 0, expiryTime: 0 })
      : await usage(e, l).catch(() => ({
          up: 0,
          down: 0,
          total: Math.round(l.volume_gb * GiB),
          expiry: l.expires_at,
          status: l.status,
        }));
  const load = async (): Promise<Part> => {
    check(l.sub_id, "upstream", 502);
    const baseHeaders: Record<string, string> = { accept: "*/*" };
    if (clientHeaders?.hwid) baseHeaders["x-hwid"] = clientHeaders.hwid;
    if (clientHeaders?.deviceOs) baseHeaders["x-device-os"] = clientHeaders.deviceOs;
    if (clientHeaders?.verOs) baseHeaders["x-ver-os"] = clientHeaders.verOs;
    if (clientHeaders?.deviceModel) baseHeaders["x-device-model"] = clientHeaders.deviceModel;
    const primaryUa = ua.slice(0, 180) || "v2rayNG";
    const attempts =
      primaryUa.toLowerCase() === "v2rayng" ? [primaryUa] : [primaryUa, "v2rayNG"];
    let hwidBlocked = false;
    let lastReason = "unknown";
    for (const attemptUa of attempts) {
      let r: Response;
      try {
        r = await fetchSubscription(p.subscriptionUrl(l.sub_id), {
          ...baseHeaders,
          "user-agent": attemptUa,
        });
      } catch (err) {
        lastReason = err instanceof Problem ? "redirect" : "fetch-error";
        // Network/TLS/timeout/redirect failures affect the URL regardless of User-Agent.
        break;
      }
      const hwidRejected = [
        "x-hwid-blocked",
        "x-hwid-not-supported",
        "x-hwid-limit",
        "x-hwid-max-devices-reached",
      ].some((h) => r.headers.get(h)?.toLowerCase() === "true");
      if (hwidRejected) hwidBlocked = true;
      if (hwidRejected) {
        lastReason = "hwid-rejected";
        break;
      }
      const type = r.headers.get("content-type") || "text/plain; charset=utf-8";
      if (!r.ok) {
        lastReason = "http-" + r.status;
        if (clientHeaders?.limited && [401,403,429].includes(r.status)) break;
        continue;
      }
      if (/html/i.test(type)) {
        lastReason = "html";
        continue;
      }
      let raw: string;
      try {
        raw = await bounded(r, 384000);
      } catch {
        lastReason = "body-error";
        continue;
      }
      if (!raw.trim() || /^\s*</.test(raw)) {
        lastReason = "empty";
        continue;
      }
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
            total: h.total ?? Math.round(l.volume_gb * GiB),
            expiry: h.expire ? h.expire * 1000 : l.expires_at,
            status: l.status,
          }
        : await fallbackStats();
      return { ...stats, raw, type };
    }
    if (!hwidBlocked && !clientHeaders?.limited) {
      let uris: string[] = [];
      try {
        uris = await p.getSubLinks(l.sub_id);
      } catch (err) {
        if (missingRoute(err) && l.external_client_id) {
          try {
            const client = await p.getClient(l.external_client_id);
            if (client.subId === l.sub_id) {
              uris = await p.getClientLinks(l.external_client_id);
            }
          } catch {
            // Fall through to 502 diagnostic log.
          }
        }
      }
      if (uris.length > 0) {
        const stats = await fallbackStats();
        return {
          ...stats,
          raw: b64(uris.join("\n")),
          type: "text/plain; charset=utf-8",
        };
      }
    }
    console.warn({
      event: "sub-upstream-failed",
      panelId: l.panel_id,
      reason: lastReason,
      hwidBlocked,
    });
    throw new Problem("upstream", 502);
  };
  if (clientHeaders?.hwid) return load();
  const sealed = await cache(
    e,
    key,
    async () => seal(e, JSON.stringify(await load()), key),
    60,
  );
  return JSON.parse(await open(e, sealed, key)) as Part;
}

export async function fetchSubscriptionConfigs(e: Env, sid: string) {
  const items = await links(e, sid);
  const sub = await required<Pick<Subscription, "quota_bytes" | "user_limit">>(
    e,
    "SELECT quota_bytes,user_limit FROM subscriptions WHERE id=?",
    sid,
  );
  const pooled = sub.quota_bytes !== null;
  const vpn = sub.user_limit ? [] : items.filter((l) => l.kind === "3x-ui" && l.status === "active" && l.sub_id);
  const dns = items.filter((l) => l.kind === "dn3-ui" && l.status !== "deleted");
  const [vpnParts, dnsParts] = await Promise.all([
    Promise.allSettled(
      vpn.map(async (l) => {
        const p = await provider(e, l.panel_id);
        check(p.kind === "3x-ui");
        return upstream(e, l, p, "v2rayNG", pooled);
      }),
    ),
    Promise.allSettled(
      dns.map(async (l) => {
        const p = await provider(e, l.panel_id);
        check(p.kind === "dn3-ui");
        const meta = await dnsMeta(e, l.panel_id, p);
        return {
          addresses: endpoints(meta.settings, p.publicEndpoints),
          entries: endpointEntries(meta.settings, p.publicEndpoints),
        };
      }),
    ),
  ]);
  const uris = [
    ...new Set(
      vpnParts.flatMap((r) => (r.status === "fulfilled" ? parseUris(r.value.raw) : [])),
    ),
  ];
  const dnsEndpoints = dnsParts.flatMap((r) =>
    r.status === "fulfilled" && Object.keys(r.value.addresses).length
      ? [r.value.addresses]
      : [],
  );
  const dnsEntries = dnsParts.flatMap((r) =>
    r.status === "fulfilled" ? r.value.entries : [],
  );
  return { uris, dnsEndpoints, dnsEntries };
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

// Only the dedicated portal ingress may assert a client IP. A partial or
// invalid assertion must not silently fall back to the proxy's own address.
function portalEdge(c: C): { ip: string; origin: string } | null {
  const key = c.req.header("X-Telsel-Edge-Key");
  const address = c.req.header("X-Telsel-Client-IP");
  if (key === undefined && address === undefined) return null;

  const env = c.env;
  const secret = env.PORTAL_EDGE_SECRET || "";
  const origin = env.PORTAL_EDGE_ORIGIN || "";
  check(
    /^[a-f0-9]{64}$/.test(secret) &&
      equal(key || "", secret) &&
      address &&
      origin.startsWith("https://") &&
      new URL(c.req.url).origin === base(env),
    "auth",
    403,
  );
  const publicUrl = new URL(origin);
  check(publicUrl.origin === origin, "auth", 403);
  return { ip: ipAddress(address), origin };
}

export async function portalAccess(c: C) {
  const edge = portalEdge(c);
  return portalAccessPost(c, edge?.origin || base(c.env),
    edge?.ip || c.req.header("CF-Connecting-IP") || "unknown");
}

export async function dnsIp(c: C) {
  const started = Date.now();
  const edge = portalEdge(c);
  if (edge) {
    check(c.req.header("Origin") === edge.origin, "auth", 403);
  } else {
    origin(c);
  }
  const e = c.env,
    token = c.req.param("token")!;
  const alias = shortAlias(token);
  const managed = alias ? await aliasAccess(e, token) : null;
  const session = managed ? await portalSession(c, managed, edge?.ip || c.req.header("CF-Connecting-IP") || "") : null;
  check(alias ? managed && session : !(await legacyPortalRedirect(e, token)), "auth", 403);
  check(
    c.req.header("Content-Type")?.includes("application/json") &&
      equal(c.req.header("X-CSRF-Token") || "", await csrf(e, session ? token + ":" + session : token)),
    "auth",
    403,
  );
  const [sub, s] = await Promise.all([subByToken(e, managed?.sub_token || token), settings(e, true)]);
  check(!sub.user_limit || session, "auth", 403);
  const body = await c.req.json<{
    link_id: number;
    ip?: string;
    hours?: number;
  }>();
  check(
    body && (body.ip === undefined || typeof body.ip === "string"),
    "badIP",
  );
  check(!body.ip || (!edge && on(s, "manual_ip")), "auth", 403);
  const requestId = crypto.randomUUID();
  c.set("dnsRequestId", requestId);
  const stages: Record<string, number> = {};
  const mark = (name: string) => { stages[name] = Date.now() - started; };
  let result = "error";
  try {
    const registered = await activate(
      e,
      sub.id,
      integer(body.link_id),
      edge?.ip || body.ip || c.req.header("CF-Connecting-IP") || "",
      body.hours === undefined ? 0 : integer(body.hours, 0, 168),
      !!edge,
      { mark, admit: () => rate(e, "dns:" + sub.id, 5, 300) },
    );
    result = "active";
    return c.json(registered, 200, { "X-DNS-Request-ID": requestId });
  } catch (err) {
    if (err instanceof Problem) result = err.code;
    throw err;
  } finally {
    // Elapsed milliseconds only. Never log bearer URLs, client IPs or panel responses.
    console.info({ event: "dns-registration", requestId, result, stages, totalMs: Date.now() - started });
  }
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
        : single && /yaml/i.test(parts[0].type)
          ? "application/yaml; charset=utf-8"
          : "text/plain; charset=utf-8",
    "subscription-userinfo": `upload=${Math.max(0, Math.round(shared?.up ?? sum("up")))}; download=${Math.max(0, Math.round(shared?.down ?? sum("down")))}; total=${Math.max(0, Math.round(shared?.total ?? (parts.some((x) => !x.total) ? 0 : sum("total"))))}; expire=${ends.length ? Math.max(0, Math.floor(Math.min(...ends) / 1000)) : 0}`,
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

function makeCompactQrSvg(value: string) {
  try {
    const q = qrcode(0, "M");
    q.addData(value);
    q.make();
    const n = q.getModuleCount();
    const m = 4;
    let d = "";
    for (let r = 0; r < n; r++) {
      let c = 0;
      while (c < n) {
        if (!q.isDark(r, c)) {
          c++;
          continue;
        }
        const s = c;
        while (c < n && q.isDark(r, c)) c++;
        d += `M${s + m} ${r + m}h${c - s}v1h-${c - s}z`;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + m * 2} ${n + m * 2}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}"/></svg>`;
  } catch {
    return "";
  }
}

function renderPortalPage(opts: {
  userLimit?: number;
  lang: Awaited<ReturnType<typeof locale>>;
  s: Settings;
  ua: string;
  subName: string;
  subStatus: string;
  subTrial: number;
  url: string;
  renew: string;
  support: string;
  renewCommand?: string;
  supportCommand?: string;
  csrfToken: string;
  shared?: Stats;
  hasVpn: boolean;
  parts: Part[];
  dnsRecords: {
    stats: Stats;
    l: Link;
    ips: string[];
    addresses: Record<string, string>;
    entries?: DnsEndpointView[];
    groups: string[];
    kariz?: boolean;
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
    renewCommand,
    supportCommand,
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
  const hasCommand = (!subTrial && renewCommand) || supportCommand;
  const hasBotLink = (!subTrial && renewCommand && renew) || (supportCommand && support);
  const commandHint = hasBotLink ? t.sendBotCommand : hasCommand ? t.copyBotCommand : "";
  const actionButton = (kind: "renew" | "support", css: string, inner: string) => {
    const command = kind === "renew" ? renewCommand : supportCommand;
    const href = kind === "renew" ? renew : support;
    const attrs = command ? ` title="${esc(command)}" aria-describedby="command-hint"` : "";
    if (command && css.startsWith("promo-btn"))
      inner += `<bdi dir="ltr">/${kind}</bdi>`;
    if (!href && command)
      return `<button type="button" class="${css}" data-copy-val="${esc(command)}"${attrs}>${inner}</button>`;
    if (!href) return `<button type="button" class="${css}" disabled>${inner}</button>`;
    return `<a href="${esc(href)}" class="${css}"${attrs}>${inner}</a>`;
  };
  const renewButton = (css: string, labelClass = "") => actionButton("renew", css, I.renew + `<span class="${labelClass}">${esc(t.renewSub)}</span>`);
  const supportButton = (css: string, labelClass = "") => actionButton("support", css, I.send + `<span class="${labelClass}">${esc(t.support)}</span>`);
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

  const showQr = on(s, "dsub_show_qr");
  const renderDnsEntries = (
    entries: DnsEndpointView[],
    kariz?: boolean,
  ) => {
    if (!entries.length) return "";
    const multi = entries.length > 1;
    return `<div class="dns-servers-grid${multi ? " is-multi" : ""}">${entries
      .map((entry, idx) => {
        const count = Object.keys(entry.addresses).length;
        const rowsHtml = Object.entries(entry.addresses)
          .map(([k, v]) => {
            const protoCls = "is-" + k.toLowerCase();
            const hint =
              k === "DoT"
                ? `<span class="ep-proto-hint">${esc(t.dnsPrivateTag)}</span>`
                : "";
            return `<div class="dns-ep-row">
              <div class="dns-ep-info">
                <div class="dns-ep-top">
                  <span class="ep-proto ${esc(protoCls)} en-font">${esc(k)}</span>
                  ${hint}
                </div>
                <div class="dns-ep-val en-font ltr">${esc(v)}</div>
              </div>
              <div class="dns-ep-actions">
                ${showQr ? `<button type="button" class="ip-copy-btn icon-only" data-qr-val="${esc(v)}" aria-label="QR">${I.qr}</button>` : ""}
                <button type="button" class="ip-copy-btn" data-copy-val="${esc(v)}">${I.copy}<span>${esc(t.copy)}</span></button>
              </div>
            </div>`;
          })
          .join("");
        return `<div class="dns-server-card">
          <div class="dns-server-head">
            <div class="dns-server-id">
              <span class="dns-flag-badge" aria-hidden="true">${esc(entry.emoji || "🌐")}</span>
              <div class="dns-server-meta">
                <div class="dns-server-title">${esc(entry.label || t.dns)}</div>
                <div class="dns-server-sub">${count.toLocaleString(lang.code)} ${esc(t.dnsEndpointsShort)}</div>
              </div>
            </div>
            <div class="dns-server-pills">
              ${idx === 0 && multi ? `<span class="dns-mini-pill is-primary">${esc(t.dnsPrimaryTag)}</span>` : ""}
              ${kariz && idx === 0 ? `<span class="dns-mini-pill is-kariz">${esc(t.karizDns)}</span>` : ""}
            </div>
          </div>
          <div class="dns-endpoint-list">${rowsHtml}</div>
        </div>`;
      })
      .join("")}</div>`;
  };

  // Native Smart DNS Live IP Cards (shown right on Dashboard for instant visibility!)
  const dnsCardsHtml = dnsRecords
    .map(({ stats, l, ips, addresses, entries, groups, kariz }) => {
      const synced = ips.length === 1 && ips[0] === l.client_ip && (!kariz || l.ip_edge_verified);
      const status = shared?.status === "quotaExhausted" ? "blocked"
        : !synced && ["active", "throttled"].includes(stats.status) ? "pending_ip"
        : stats.status;
      const matched = ["active", "throttled"].includes(status) && synced && detectedIp && ips.includes(detectedIp);
      const hasAnyIp = ips.length > 0;
      const familyChange = detectedIp && l.client_ip &&
        detectedIp.includes(":") !== l.client_ip.includes(":");
      const canActivate =
        ["active", "pending_ip"].includes(l.status) &&
        (!l.expires_at || l.expires_at > Date.now());
      const bannerCls = matched ? "" : " warn";
      const bannerText = (() => {
        if (matched) return kariz ? t.dnsEdgePending : t.ipMatched;
        if (stats.status === "offline") return t.dnsOffline;
        if (shared?.status === "quotaExhausted") return t.quotaExhausted;
        if (status === "blocked") return t.dnsBlocked;
        if (status === "disabled" || status === "expired") return t[status];
        if (stats.status === "pending_ip" && hasAnyIp) return t.dnsLeaseInactive;
        if (hasAnyIp && !synced) return t.dnsOutOfSync;
        if (!detectedIp) return t.ipNoDetect;
        if (familyChange) return t.dnsFamilyChange;
        return hasAnyIp ? t.ipMismatch : t.ipNotSet;
      })();
      const btnText = matched
        ? t.ipBtnRefresh
        : hasAnyIp
          ? t.ipBtnSwitch
          : t.ipBtnActivate;
      const cardEntries: DnsEndpointView[] =
        entries && entries.length
          ? entries
          : Object.keys(addresses).length
            ? [{ flag: "", emoji: "🌐", label: "", addresses }]
            : [];
      const endpointsMarkup = renderDnsEntries(cardEntries, kariz);
      const serverCountBadge =
        cardEntries.length > 1
          ? `<span class="dns-count-pill en-font">${cardEntries.length} ${esc(t.dnsServersCount)}</span>`
          : "";

      return `<section class="dns-hero-card${!matched && canActivate ? " needs-ip" : ""}">
        <div class="dns-head">
          <div class="dns-title">${I.dns}<span>${esc(t.dns)}</span>${serverCountBadge}</div>
          <span class="dns-state-pill ${status === "active" && matched ? "" : status === "expired" || status === "blocked" ? "alert" : "warn"}">${esc(t[status] || status)}</span>
        </div>

        <div class="ip-compare">
          <div class="ip-box current${matched ? " matched" : detectedIp ? " mismatch" : ""}">
            <small>${esc(t.browserIp)}</small>
            <code dir="ltr">${esc(detectedIp || "—")}</code>
          </div>
          <div class="ip-arrow">${I.arrow}</div>
          <div class="ip-box${hasAnyIp ? (matched ? " matched" : "") : ""}">
            <small>${esc(t.registered)}</small>
            <code dir="ltr">${esc(stats.status === "offline" ? "—" : ips.join(" · ") || t.ipUnsetShort)}</code>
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
               </form>
               <div class="dns-feedback" role="status" aria-live="polite" hidden></div>`
            : ""
        }

        ${
          l.ip_expires_at
            ? `<div class="dns-lease-meta"><span>${esc(t.ipLeaseEnds)}</span><bdi dir="ltr" class="en-font"><b>${esc(isFa ? toJalali(l.ip_expires_at, true) : new Date(l.ip_expires_at).toLocaleString(lang.code))}</b></bdi></div>`
            : ""
        }

        ${on(s, "dsub_show_dns_groups") && groups.length ? `<div class="dns-chips">${groups.map((g) => `<span class="dns-chip">${esc(g)}</span>`).join("")}</div>` : ""}

        ${
          endpointsMarkup
            ? `<div class="dns-card-endpoints">${endpointsMarkup}</div>`
            : stats.status === "offline" ? "" : `<p class="ip-hint-box">${esc(t.noDnsEndpoint)}</p>`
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
      "dnsThroughPortal", "dnsIPv4Only", "dnsBlocked", "whitelist", "setup",
      "conflict", "expired", "invalid", "dnsWaiting", "dnsSaving", "dnsSaved",
      "dnsUncertain", "dnsRetryAfter", "dnsLarge", "dnsBusy",
    ].map((k) => [k, t[k] || k]),
  );

  const deepLink = (a: ClientApp) =>
    a.scheme ? a.scheme + (a.encode ? encodeURIComponent(url) : url) : "";
  const primaryDnsValue = (() => {
    const first = dnsRecords[0]?.entries?.[0]?.addresses || dnsRecords[0]?.addresses;
    if (!first) return "";
    return first.DNS || Object.values(first)[0] || "";
  })();

  const countLabel = (n: number) =>
    `${n.toLocaleString(lang.code)} ${esc(n === 1 ? t.appsCountUnit : t.appsCountUnitPlural)}`;

  const renderAppCard = (
    a: ClientApp,
    kind: "vpn" | "dns",
    idx: number,
    total: number,
  ) => {
    const fullSpan = total === 1 || (total === 3 && idx === 0);
    const dlText = a.dlLabelKey ? t[a.dlLabelKey] : t.downloadApp;
    const primaryBtn =
      kind === "vpn" && hasVpn
        ? a.scheme
          ? `<a class="client-btn primary" href="${esc(deepLink(a))}">${esc(t.directAdd)}</a>`
          : `<button type="button" class="client-btn primary" data-copy-val="${esc(url)}">${I.copy}<span>${esc(t.copySubShort)}</span></button>`
        : kind === "dns" && primaryDnsValue
          ? `<button type="button" class="client-btn dns-primary" data-copy-val="${esc(primaryDnsValue)}">${I.copy}<span>${esc(t.copyDnsBtn)}</span></button>`
          : "";
    const secondaryBtn = a.nativeGuide
      ? hasDns
        ? `<button type="button" class="client-btn dns-soft" data-go-dns>${esc(t.viewGuide)}</button>`
        : ""
      : a.url
        ? `<a class="client-btn${kind === "dns" ? " dns-soft" : ""}" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(dlText)}</a>`
        : "";
    return `<div class="client-card-item${kind === "dns" ? " dns-app-card" : ""}${fullSpan ? " span-wide" : ""}">
      <div class="client-info-side">
        <div class="client-icon-box${kind === "dns" ? " dns-mark" : ""} en-font">${esc(a.mark)}</div>
        <div class="client-meta">
          <div class="client-title-text">${esc(a.name)}</div>
          <div class="client-subtitle-text">${esc(isFa ? a.subFa : a.subEn)}</div>
        </div>
      </div>
      <div class="client-actions">${primaryBtn}${secondaryBtn}</div>
    </div>`;
  };

  const renderAppSection = (
    kind: "vpn" | "dns",
    list: ClientApp[],
  ) => `<div class="apps-cat-block">
    <div class="apps-cat-head">
      <div class="apps-cat-title${kind === "dns" ? " is-dns" : ""}">
        ${kind === "dns" ? I.dns : I.shield}
        <span>${esc(kind === "dns" ? t.dnsAppsTitle : t.vpnAppsTitle)}</span>
      </div>
      <span class="apps-cat-pill${kind === "dns" ? " is-dns" : ""}">${list.some((a) => a.nativeGuide) ? esc(t.nativeGuideTag) : countLabel(list.length)}</span>
    </div>
    <div class="apps-grid-panel">
      ${list.map((a, idx) => renderAppCard(a, kind, idx, list.length)).join("")}
    </div>
  </div>`;

  const appsPanels = (["android", "apple", "windows"] as const)
    .map((os) => {
      const dnsFirst = !hasVpn && hasDns;
      const vpnBlock = renderAppSection("vpn", VPN_APPS[os]);
      const dnsBlock = renderAppSection("dns", DNS_APPS[os]);
      return `<div class="apps-os-panel" data-os-panel="${os}"${os === activeOs ? "" : " hidden"}>
        ${dnsFirst ? dnsBlock + vpnBlock : vpnBlock + dnsBlock}
      </div>`;
    })
    .join("");

  const defaultDeskTab = hasVpn ? "links" : hasDns ? "dns" : "apps";
  const showConfigs = on(s, "dsub_show_configs") && uniqueUris.length > 0;
  const customLogo = s.dsub_logo_url || "";
  const avatarSrc = customLogo || PORTAL_MARK_DATA_URL;
  const subQrSvg = showQr ? makeCompactQrSvg(url) : "";

  return `<!doctype html>
<html lang="${lang.code}" dir="${lang.dir}" data-theme="${esc(initTheme)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="${initTheme === "light" ? "#f2f6fc" : "#060911"}">
<meta name="csrf" content="${csrfToken}">
<title>${title} · ${esc(subName)}</title>
<link rel="icon" href="${PORTAL_MARK_DATA_URL}" type="image/svg+xml">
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
        <img src="${esc(avatarSrc)}"${customLogo ? ` data-fallback="${PORTAL_MARK_DATA_URL}"` : ""} alt="${title}">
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
      <small class="brand-sub">${title}${opts.userLimit ? " · " + esc(t.userLimit) + " " + fmt(opts.userLimit) : ""}</small>
    </div>
  </div>
  <div class="header-icons">
    ${
      isPreview
        ? ""
        : `<div class="lang-container">
             <button type="button" class="header-icon" id="langBtn" aria-haspopup="menu" aria-expanded="false">${I.globe}<span class="en-font">${esc(lang.code.toUpperCase())}</span></button>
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
    <div class="promo-text">
      ${s.dsub_notice ? esc(s.dsub_notice) : commandHint ? "" : esc(t.promoCta)}
      ${commandHint ? `<div id="command-hint">${esc(commandHint)}</div>` : ""}
      ${hasBotLink ? `<div id="command-copy" hidden>
        <code dir="ltr"></code>
        <button type="button" class="ip-copy-btn" data-copy-val="">${I.copy} ${esc(t.copy)}</button>
      </div>` : ""}
    </div>
    <div class="promo-buttons">
      ${subTrial ? "" : renewButton("promo-btn primary")}
      ${supportButton("promo-btn")}
    </div>
  </section>
  ${opts.userLimit && hasVpn ? `<p class="ip-hint-box">${I.warn}<span>${esc(t.hwidHint)}</span></p>` : ""}
  <section class="actions-grid">
    ${
      subTrial
        ? supportButton("action-card renew", "action-label")
        : renewButton("action-card renew", "action-label")
    }
    <button type="button" class="action-card link" id="btnCopySub" data-sub-url="${esc(url)}"${hasVpn ? "" : " disabled"}>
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
           <div class="guide-step"><b>${isFa ? "۱" : "1"}</b><span>${esc(t.dnsStep1)}</span></div>
           <div class="guide-step"><b>${isFa ? "۲" : "2"}</b><span>${esc(t.dnsStep2)}</span></div>
           <div class="guide-step"><b>${isFa ? "۳" : "3"}</b><span>${esc(dnsRecords.some(r => r.addresses.DoT && !r.addresses.DoT.includes(":")) ? t.dnsPrivateGuide : t.dnsStep3)}</span></div>
         </div>
         <div class="section-title">${esc(t.dnsEndpointsTitle)}</div>
         ${dnsRecords
           .map((r) => {
             const recEntries: DnsEndpointView[] =
               r.entries && r.entries.length
                 ? r.entries
                 : Object.keys(r.addresses).length
                   ? [{ flag: "", emoji: "🌐", label: "", addresses: r.addresses }]
                   : [];
             return recEntries.length
               ? `<div style="margin-bottom:12px">${renderDnsEntries(recEntries, r.kariz)}</div>`
               : `<p class="ip-hint-box">${esc(r.stats.status === "offline" ? t.dnsOffline : t.noDnsEndpoint)}</p>`;
           })
           .join("")}
       </section>`
    : ""
}

<section id="screen-download" class="app-screen">
  <div class="apps-toolbar">
    <div class="section-title" style="margin:0">${esc(t.appsTab)}</div>
    <div class="download-os-tabs">
      <button type="button" class="os-tab-btn${activeOs === "android" ? " active-tab" : ""}" data-os-tab="android">${I.android}<span>${esc(t.androidTab)}</span></button>
      <button type="button" class="os-tab-btn${activeOs === "apple" ? " active-tab" : ""}" data-os-tab="apple">${I.apple}<span>${esc(t.iosTab)}</span></button>
      <button type="button" class="os-tab-btn${activeOs === "windows" ? " active-tab" : ""}" data-os-tab="windows">${I.windows}<span>${esc(t.desktopTab)}</span></button>
    </div>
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
    <span class="clivpn-logo-badge"><img src="${PORTAL_LOGO_DATA_URL}" alt="Clidns" class="clivpn-logo"></span>
    <span>${esc(s.dsub_footer_text || s.dsub_brand || s.store_name)}</span>
  </div>
  <div class="footer-links">
    ${subTrial ? "" : renewButton("footer-action")}
    ${supportButton("footer-action")}
  </div>
</footer>
</div>

<nav class="bottom-nav">
  <button type="button" class="nav-item active" data-screen="dashboard">${I.home}<span>${esc(t.dashboardTab)}</span></button>
  ${hasDns ? `<button type="button" class="nav-item" data-screen="dns">${I.dns}<span>${esc(t.dnsTab)}</span></button>` : ""}
  <button type="button" class="nav-item" data-screen="download">${I.dl}<span>${esc(t.appsTab)}</span></button>
</nav>

${subQrSvg ? `<template id="subQrTemplate" data-qr-val="${esc(url)}">${subQrSvg}</template>` : ""}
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
  const edge = portalEdge(c);
  const e = c.env,
    token = c.req.param("token")!,
    ua = c.req.header("user-agent") || "";
  const alias = shortAlias(token);
  const managed = alias ? await aliasAccess(e, token) : null;
  const ip = edge?.ip || c.req.header("CF-Connecting-IP") || "";
  let session: string | null = null;
  if (managed) {
    try {
      session = await portalSession(c, managed, ip, { refresh: true });
    } catch (err) {
      if (!(err instanceof Problem) || err.code !== "deviceIpBusy") throw err;
      c.header("Retry-After", String(err.retryAfter));
      return c.text(managed.lang === "fa"
        ? `این نشست از شبکهٔ دیگری استفاده شده است. اگر شبکه را عوض کرده‌اید، ${err.retryAfter} ثانیه دیگر دوباره تلاش کنید.`
        : `This session was used on another network. Retry in ${err.retryAfter} seconds if you changed networks.`, 429);
    }
  }
  if (alias && !session)
    return portalLoginView(c, token, false, !!managed?.user_limit);
  const page = alias || (
    c.req.query("raw") !== "1" &&
    browser(ua, c.req.header("accept") || "", c.req.query("view"))
  );
  const legacy = !alias ? await legacyPortalRedirect(e, token) : null;
  if (page && legacy) return c.redirect("/s/" + legacy.alias, 303);
  const subToken = managed?.sub_token || token;
  const [sub, s] = await Promise.all([subByToken(e, subToken), settings(e)]);
  if (sub.user_limit && page && !session) {
    const access = await shortPortal(e, sub.id);
    check(access, "auth", 403);
    return c.redirect(new URL(access.url).pathname, 303);
  }
  const { raw: url, page: legacyUrl } = subscriptionUrls(e, subToken);
  const portalUrl = legacy ? new URL("/s/" + legacy.alias, legacyUrl).href : legacyUrl;
  const [bot, items, lang] = await Promise.all([
    resolveBotUsername(e, s),
    links(e, sub.id),
    locale(e, c.req.query("lang") || sub.lang),
  ]);
  const contact = externalSupport(s.dsub_support_url, bot);
  const supportDraft = contact ? null : telegramAction(bot, "support", sub.id);
  const renewDraft = telegramAction(bot, "renew", sub.id);
  const support = contact || supportDraft?.url || "";
  const renew = renewDraft?.url || "";
  const { t } = lang;
  const pooled = sub.quota_bytes !== null;
  const vpn = items.filter((l) => l.kind === "3x-ui" && l.status === "active" &&
    (!sub.user_limit || page || l.expires_at <= 0 || l.expires_at > Date.now()));
  const dns = items.filter(
    (l) => l.kind === "dn3-ui" && l.status !== "deleted",
  );
  const sanitizeClientHeader = (name: string) => {
    const raw = c.req.header(name);
    if (!raw) return undefined;
    const clean = raw.replace(/[\r\n]/g, "").trim().slice(0, 256);
    return clean || undefined;
  };
  const clientHeaders: ClientSubHeaders | undefined = !page
    ? {
        limited: !!sub.user_limit,
        hwid: sanitizeClientHeader("x-hwid"),
        deviceOs: sanitizeClientHeader("x-device-os"),
        verOs: sanitizeClientHeader("x-ver-os"),
        deviceModel: sanitizeClientHeader("x-device-model"),
      }
    : undefined;
  if (sub.user_limit && clientHeaders) {
    check(sub.status === "active" && vpn.length, "expired", 410);
    await authorizeDevice(e, sub, c.req.header("x-hwid"), ip,
      [clientHeaders.deviceOs, clientHeaders.deviceModel].filter(Boolean).join(" ") || ua);
  }
  const rawBundledVpn = !page && vpn.length > 0;
  const [vp, dnsResults] = await Promise.all([
    Promise.allSettled(
      vpn.map(async (l) => {
        if (sub.user_limit && page) {
          const stats = await usage(e, l);
          return { l, stats, part: { ...stats, raw: "", type: "text/plain" } };
        }
        const p = await provider(e, l.panel_id);
        check(p.kind === "3x-ui");
        if (sub.user_limit) {
          check(l.external_client_id && l.sub_id, "upstream", 502);
          await Promise.all([
            p.requireIpLimit(),
            p.verifyLimits(l.external_client_id, l.sub_id, sub.user_limit),
          ]);
        }
        const [part, tr] = await Promise.all([
          upstream(
            e,
            l,
            p,
            page || vpn.length > 1 ? "v2rayNG" : ua,
            pooled,
            clientHeaders,
          ),
          pooled && l.external_client_id
            ? p.getClientTraffic(l.external_client_id, l.counter_bytes).catch(() => null)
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
        if (rawBundledVpn) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const client = l.external_client_id
            ? await Promise.race([
                p.linkedClient(l.external_client_id, l.client_name),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => reject(new Problem("upstream", 502)), 3000);
                }),
              ]).finally(() => {
                if (timer !== undefined) clearTimeout(timer);
              })
            : null;
          check(!client || client.name === l.client_name, "upstream");
          const displayLink = !client && l.external_client_id && l.status === "active"
            ? { ...l, status: "pending_ip", ip_expires_at: 0 }
            : l;
          return {
            l: displayLink,
            kariz: p.publicEndpoints.kariz,
            stats: dnsUsage(displayLink, client),
            ips: client?.ips ?? [],
            addresses: {} as Record<string, string>,
            entries: [] as DnsEndpointView[],
            groups: [] as string[],
          };
        }
        const [meta, client] = await Promise.all([
          dnsMeta(e, l.panel_id, p),
          l.external_client_id ? p.linkedClient(l.external_client_id, l.client_name) : null,
        ]);
        check(!client || client.name === l.client_name, "upstream");
        const ids = client?.groups ?? JSON.parse(l.group_ids);
        // Preserve usage and subscription expiry; let the authenticated subscriber
        // re-register instead of hiding the DNS card when its native record is gone.
        const displayLink = !client && l.external_client_id && l.status === "active"
          ? { ...l, status: "pending_ip", ip_expires_at: 0 }
          : l;
        const stats = dnsUsage(displayLink, client);
        return {
          l: displayLink,
          kariz: p.publicEndpoints.kariz,
          stats,
          ips: client?.ips ?? [],
          addresses: endpoints(meta.settings, p.publicEndpoints),
          entries: endpointEntries(meta.settings, p.publicEndpoints, lang.code),
          groups: on(s, "dsub_show_dns_groups")
            ? meta.groups
                .filter(
                  (g) => client?.all_groups || !ids?.length || ids.includes(g.id),
                )
                .map((g) => g.name)
            : [],
        };
      }),
    ),
  ]);
  const vpnRecords = vp.flatMap((v) =>
    v.status === "fulfilled" ? [v.value] : [],
  );
  const parts = vpnRecords.map((v) => v.part);
  const records = dnsResults.flatMap((r, index) => {
    if (r.status === "fulfilled") return [r.value];
    if (!page || !(r.reason instanceof Problem) || r.reason.code !== "upstream") return [];
    // A transient panel failure must not hide the retry form or imply that the
    // last address in D1 is still allowed by a live resolver.
    const l = dns[index];
    return [{
      l, stats: { ...dnsUsage(l), status: "offline" }, ips: [],
      addresses: {}, entries: [], groups: [], kariz: undefined,
    }];
  });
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
    if (sub.user_limit) check(parts.length === vpn.length, "upstream", 502);
    check(!vpn.length || parts.length, "upstream", 502);
    check(parts.length || records.length || !dnsResults.length, "upstream", 502);
    check(parts.length || records.length, "expired", 410);
    const addresses = records.flatMap((r) => {
      const recEntries =
        r.entries && r.entries.length
          ? r.entries
          : Object.keys(r.addresses).length
            ? [{ flag: "", emoji: "", label: "", addresses: r.addresses }]
            : [];
      return recEntries.flatMap((entry) => {
        const lines = Object.entries(entry.addresses).map(([k, v]) => k + " = " + v);
        return recEntries.length > 1 && (entry.label || entry.emoji)
          ? [`# ${entry.emoji ? entry.emoji + " " : ""}${entry.label || t.dns}`.trim(), ...lines]
          : lines;
      });
    });
    if (!parts.length && !addresses.length) return c.text(t.noDnsEndpoint, 503);
    return rawResponse(parts, addresses, s, portalUrl, support || portalUrl, shared);
  }
  let detected = "";
  try {
    detected = edge?.ip || ipAddress(c.req.header("CF-Connecting-IP") || "");
  } catch {
    /* No trusted client address. */
  }
  return c.html(
    renderPortalPage({
      lang,
      s: edge ? { ...s, manual_ip: "false" } : s,
      ua,
      subName: sub.name,
      userLimit: sub.user_limit,
      subStatus: sub.status,
      subTrial: sub.trial,
      url,
      renew,
      support,
      renewCommand: renewDraft?.text,
      supportCommand: supportDraft?.text,
      csrfToken: await csrf(e, session ? token + ":" + session : token),
      shared,
      hasVpn: items.some((l) => l.kind === "3x-ui"),
      parts,
      dnsRecords: records,
      dnsTotal: dns.length,
      detectedIp: detected,
    }).replace("</footer>", session
      ? '<form method="post" action="/s/' + token + '/access"><input type="hidden" name="mode" value="logout"><button type="submit">خروج از پنل</button></form></footer>'
      : "</footer>"),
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
