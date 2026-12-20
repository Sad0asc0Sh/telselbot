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
const cleanHex = (v: string | undefined, fallback: string) =>
  v && /^#?[0-9a-f]{6}$/i.test(v) ? v.replace(/^#/, "").toLowerCase() : fallback;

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

function detectOs(ua: string): "ios" | "android" | "windows" | "mac" | "linux" {
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  if (/Macintosh|Mac OS X/i.test(ua)) return "mac";
  if (/Windows/i.test(ua)) return "windows";
  return "linux";
}

interface AppEntry {
  os: "ios" | "android" | "windows" | "mac" | "linux";
  name: string;
  descFa: string;
  descEn: string;
  scheme: string;
  encode?: boolean;
  store: string;
  rec?: boolean;
}

const APP_CATALOG: AppEntry[] = [
  { os: "ios", name: "Streisand", descFa: "ساده و پرسرعت برای آیفون", descEn: "Simple and fast for iOS", scheme: "streisand://import/", store: "https://apps.apple.com/app/streisand/id6450534064", rec: true },
  { os: "ios", name: "V2Box", descFa: "پشتیبانی کامل از پروتکل‌های جدید", descEn: "Full support for modern protocols", scheme: "v2box://install-sub?url=", encode: true, store: "https://apps.apple.com/app/v2box-v2ray-client/id6446814690" },
  { os: "ios", name: "Happ", descFa: "رابط کاربری سبک و سریع", descEn: "Lightweight and clean client", scheme: "happ://add/", store: "https://apps.apple.com/app/happ-proxy-utility/id6504287215" },
  { os: "ios", name: "Hiddify", descFa: "متن‌باز و هوشمند", descEn: "Open-source cross-platform", scheme: "hiddify://import/", store: "https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532" },
  { os: "android", name: "v2rayNG", descFa: "محبوب‌ترین کلاینت اندروید", descEn: "Most popular Android client", scheme: "v2rayng://install-sub?url=", encode: true, store: "https://github.com/2dust/v2rayNG/releases", rec: true },
  { os: "android", name: "Hiddify", descFa: "تنظیم خودکار و رابط مدرن", descEn: "Smart routing & modern UI", scheme: "hiddify://import/", store: "https://play.google.com/store/apps/details?id=app.hiddify.com" },
  { os: "android", name: "Happ", descFa: "سریع و کم‌مصرف", descEn: "Fast and lightweight", scheme: "happ://add/", store: "https://play.google.com/store/apps/details?id=com.happproxy" },
  { os: "android", name: "Sing-box", descFa: "هسته قدرتمند و به‌روز", descEn: "Powerful modern core", scheme: "sing-box://import-remote-profile?url=", encode: true, store: "https://play.google.com/store/apps/details?id=io.nekohasekai.sfa" },
  { os: "windows", name: "Hiddify", descFa: "ساده با پشتیبانی کامل", descEn: "Easy setup for Windows", scheme: "hiddify://import/", store: "https://github.com/hiddify/hiddify-app/releases", rec: true },
  { os: "windows", name: "v2rayN", descFa: "حرفه‌ای و پرطرفدار", descEn: "Popular Windows power client", scheme: "v2rayng://install-sub?url=", encode: true, store: "https://github.com/2dust/v2rayN/releases" },
  { os: "mac", name: "Streisand", descFa: "سازگار با Apple Silicon", descEn: "Great on Apple Silicon", scheme: "streisand://import/", store: "https://apps.apple.com/app/streisand/id6450534064", rec: true },
  { os: "mac", name: "Hiddify", descFa: "رابط ساده و زیبا", descEn: "Clean macOS interface", scheme: "hiddify://import/", store: "https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532" },
  { os: "linux", name: "Hiddify", descFa: "پشتیبانی کامل لینوکس", descEn: "Full Linux desktop app", scheme: "hiddify://import/", store: "https://github.com/hiddify/hiddify-app/releases", rec: true },
  { os: "linux", name: "Sing-box", descFa: "سبک و پایدار", descEn: "Stable and flexible core", scheme: "sing-box://import-remote-profile?url=", encode: true, store: "https://sing-box.sagernet.org/" },
];

const OS_LABELS: Record<string, [string, string]> = {
  ios: ["iOS", "iOS"],
  android: ["اندروید", "Android"],
  windows: ["ویندوز", "Windows"],
  mac: ["مک", "macOS"],
  linux: ["لینوکس", "Linux"],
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
  vpnCount: number;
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
    vpnCount,
    parts,
    dnsRecords,
    dnsTotal,
    detectedIp,
    isPreview,
  } = opts;
  const { t } = lang;
  const isFa = lang.code === "fa";
  const pooled = !!shared;
  const format = (n: number) => Number(n.toFixed(2)).toLocaleString(lang.code);
  const fmtDate = (ms: number) =>
    isFa ? toJalali(ms) : new Date(ms).toLocaleDateString(lang.code);
  const statusPill = (v: string) =>
    `<span class="sp-pill ${esc(v)}"><i class="sp-dot"></i>${esc(t[v] || v)}</span>`;
  const deepLink = (a: AppEntry) =>
    a.scheme + (a.encode ? encodeURIComponent(url) : url);

  const detectedOs = detectOs(ua);
  const primaryApp =
    APP_CATALOG.find((a) => a.os === detectedOs && a.rec) ||
    APP_CATALOG.find((a) => a.os === detectedOs) ||
    APP_CATALOG[0];

  // Primary summary stats for the sticky hero panel
  const primaryStats: Stats | undefined =
    shared ||
    parts[0] ||
    dnsRecords[0]?.stats;
  const primaryUnit = pooled || parts.length ? GiB : GB;
  const primaryUsed = primaryStats
    ? !pooled && !parts.length && dnsRecords[0]
      ? metered(dnsRecords[0].l, primaryStats.down)
      : primaryStats.up + primaryStats.down
    : 0;
  const primaryTotal = primaryStats?.total ?? 0;
  const primaryRemain = primaryTotal ? Math.max(0, primaryTotal - primaryUsed) : 0;
  const allExpiries = [
    ...parts.map((p) => p.expiry),
    ...dnsRecords.map((r) => r.stats.expiry),
  ].filter((x) => x > 0);
  const heroExpiry = allExpiries.length
    ? Math.min(...allExpiries)
    : primaryStats?.expiry ?? 0;
  const heroDaysLeft =
    heroExpiry > 0 ? Math.max(0, Math.ceil((heroExpiry - Date.now()) / DAY)) : null;
  const heroExpiryText =
    heroExpiry > 0
      ? fmtDate(heroExpiry - 1)
      : heroExpiry < 0
        ? t.onHold
        : dnsRecords[0]?.l.duration_days && !parts.length
          ? `${format(dnsRecords[0].l.duration_days)} ${dnsRecords[0].l.duration_days === 1 ? t.dayUnit : t.days.toLocaleLowerCase(lang.code)} · ${t.afterIp}`
          : t.unlimited;
  const heroPct = primaryTotal ? Math.min(100, Math.round((primaryUsed / primaryTotal) * 100)) : 0;
  const heroStatus =
    shared?.status === "quotaExhausted"
      ? "quotaExhausted"
      : heroExpiry > 0 && heroExpiry <= Date.now()
        ? "expired"
        : subStatus;

  const copyRow = (title: string, value: string, qr = false, tag = "") =>
    `<div class="sp-copy-row">
      <div class="sp-copy-meta">
        <div class="sp-copy-title">${tag ? `<span class="sp-tag">${esc(tag)}</span>` : ""}<small>${esc(title)}</small></div>
        <code dir="ltr">${esc(value)}</code>
      </div>
      <div class="sp-copy-btns">
        <button type="button" class="sp-btn-sm primary" data-copy>${esc(t.copy)}</button>
        ${qr && on(s, "dsub_show_qr") ? `<button type="button" class="sp-btn-sm" data-qr>QR</button>` : ""}
      </div>
    </div>`;

  const meterCard = (a: Stats, unit: number, link?: Link) => {
    const used =
      link?.kind === "dn3-ui" && !pooled
        ? metered(link, a.down)
        : a.up + a.down;
    const expiry =
      a.expiry > 0
        ? fmtDate(a.expiry - 1) +
          " · " +
          Math.max(0, Math.ceil((a.expiry - Date.now()) / DAY)) +
          " " +
          t.days
        : a.expiry < 0
          ? t.onHold
          : link?.kind === "dn3-ui" && link.duration_days
            ? format(link.duration_days) +
              " " +
              (link.duration_days === 1
                ? t.dayUnit
                : t.days.toLocaleLowerCase(lang.code)) +
              " · " +
              t.afterIp
            : t.unlimited;
    const remain = a.total
      ? format(Math.max(0, a.total - used) / unit) + " GB"
      : t.unlimited;
    const pct = a.total ? Math.min(100, Math.round((used / a.total) * 100)) : 0;
    return `<div class="sp-meter">
      <div class="sp-line">${statusPill(a.expiry > 0 && a.expiry <= Date.now() ? "expired" : a.status)}<span class="sp-muted">${esc(t.expires)} · ${esc(expiry)}</span></div>
      ${!pooled && on(s, "dsub_show_chart") && a.total ? `<div class="sp-bar"><div class="sp-bar-fill" style="width:${pct}%"></div></div>` : ""}
      <div class="sp-line"><span>${esc(t.used)} · ${format(used / unit)} GB</span>${pooled ? "" : `<strong>${esc(t.remaining)} · ${esc(remain)}</strong>`}</div>
    </div>`;
  };

  const uniqueUris = [...new Set(parts.flatMap((x) => parseUris(x.raw)))];
  const osList: ("ios" | "android" | "windows" | "mac" | "linux")[] = [
    detectedOs,
    ...(["ios", "android", "windows", "mac", "linux"] as const).filter(
      (x) => x !== detectedOs,
    ),
  ];

  const vpnHtml = hasVpn
    ? `<section class="sp-card">
        <div class="sp-sec-head"><h2>${esc(t.vpn)}</h2>${parts.length < vpnCount ? statusPill("offline") : !vpnCount ? statusPill("expired") : ""}</div>
        ${parts.map((x) => meterCard(x, GiB)).join("")}
        ${copyRow(t.subscription, url, true)}
        <div class="sp-quick-actions">
          <a class="sp-cta" href="${esc(deepLink(primaryApp))}">${esc(t.openApp)} ${esc(primaryApp.name)} ↗</a>
          <button type="button" class="sp-btn-sm" data-share="${esc(url)}">${esc(t.share)}</button>
        </div>
        <div class="sp-steps">
          <span>${esc(t.buyGuideStep1)}</span>
          <span>${esc(t.buyGuideStep2)}</span>
          <span>${esc(t.buyGuideStep3)}</span>
        </div>
        ${
          on(s, "dsub_show_apps")
            ? `<div class="sp-apps">
                <h3>${esc(t.import)}</h3>
                <div class="sp-os-tabs" role="tablist">
                  ${osList
                    .map(
                      (os) =>
                        `<button type="button" role="tab" data-os-tab="${os}" class="sp-os-tab${os === detectedOs ? " active" : ""}">${esc(OS_LABELS[os][isFa ? 0 : 1])}${os === detectedOs ? ` <em class="sp-you">${esc(t.yourDevice)}</em>` : ""}</button>`,
                    )
                    .join("")}
                </div>
                ${osList
                  .map(
                    (os) =>
                      `<div class="sp-app-grid" data-os-panel="${os}"${os === detectedOs ? "" : " hidden"}>
                        ${APP_CATALOG.filter((a) => a.os === os)
                          .map(
                            (a) => `<div class="sp-app-card">
                              <div class="sp-app-top">
                                <strong>${esc(a.name)}</strong>
                                ${a.rec ? `<span class="sp-rec">${esc(t.recommended)}</span>` : ""}
                              </div>
                              <small>${esc(isFa ? a.descFa : a.descEn)}</small>
                              <div class="sp-app-actions">
                                <a class="sp-btn-sm primary" href="${esc(deepLink(a))}">${esc(t.openApp)}</a>
                                <a class="sp-btn-sm" href="${esc(a.store)}" target="_blank" rel="noopener noreferrer">${esc(t.downloadApp)} ↗</a>
                              </div>
                            </div>`,
                          )
                          .join("")}
                      </div>`,
                  )
                  .join("")}
              </div>`
            : ""
        }
        ${
          on(s, "dsub_show_configs") && uniqueUris.length
            ? `<details class="sp-configs"><summary><span>${esc(t.configs)} (${uniqueUris.length})</span><button type="button" class="sp-btn-sm" data-copy-all="${esc(uniqueUris.join("\n"))}">${esc(t.copyAll)}</button></summary>
                <div class="sp-cfg-list">
                  ${uniqueUris
                    .map((u, i) => {
                      const proto = u.split(":")[0].toUpperCase();
                      const hashIdx = u.lastIndexOf("#");
                      let label = proto + " " + (i + 1);
                      if (hashIdx > -1) {
                        try {
                          label = decodeURIComponent(u.slice(hashIdx + 1)).slice(0, 48) || label;
                        } catch {
                          /* keep fallback */
                        }
                      }
                      return copyRow(label, u, true, proto);
                    })
                    .join("")}
                </div>
              </details>`
            : ""
        }
      </section>`
    : "";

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
          `<option value="${h}">${format(h)} ${esc(h === 1 ? t.hour : t.hours)}</option>`,
      )
      .join("");
  };

  const dnsHtml = dnsRecords
    .map(
      ({ stats, l, ips, addresses, groups }) => `<section class="sp-card sp-dns-card">
        <div class="sp-sec-head"><h2>${esc(t.dns)}</h2>${statusPill(stats.status)}</div>
        ${meterCard(stats, pooled ? GiB : GB, l)}
        ${groups.length ? `<div class="sp-chips">${groups.map((g) => `<span class="sp-chip">${esc(g)}</span>`).join("")}</div>` : ""}
        <div class="sp-dns-endpoints">
          ${
            Object.entries(addresses)
              .map(([k, v]) => copyRow(k, v, false, k.replace(/\s.*/, "").toUpperCase()))
              .join("") || `<p class="sp-empty-note">${esc(t.noDnsEndpoint)}</p>`
          }
        </div>
        <div class="sp-ip-status">
          <div><small>${esc(t.registered)}</small><code dir="ltr">${esc(ips.join(" · ") || "—")}</code></div>
          ${l.ip_expires_at ? `<div class="sp-lease-note">${esc(t.ipLeaseEnds)} · <bdi dir="ltr"><b>${esc(isFa ? toJalali(l.ip_expires_at, true) : new Date(l.ip_expires_at).toLocaleString(lang.code))}</b></bdi></div>` : ""}
        </div>
        ${
          ["active", "pending_ip"].includes(l.status) &&
          (!l.expires_at || l.expires_at > Date.now())
            ? `<div class="sp-ip-box">
                <p class="sp-current-ip">${esc(t.currentIp)} · <code dir="ltr">${esc(detectedIp || "—")}</code></p>
                <p class="sp-hint">${esc(t.dnsHint)}</p>
                <form data-link="${l.id}">
                  <label>${esc(t.ipLease)}<select name="hours"><option value="0">${esc(t.untilPlanEnd)}</option>${leaseOptions(l)}</select></label>
                  ${on(s, "manual_ip") ? `<input name="ip" aria-label="${esc(t.manual)}" placeholder="${esc(t.manual)}" dir="ltr">` : ""}
                  <button type="submit"${!detectedIp && !on(s, "manual_ip") ? " disabled" : ""}>${esc(t.activate)}</button>
                </form>
              </div>`
            : ""
        }
      </section>`,
    )
    .join("");

  const faqItems =
    on(s, "dsub_show_faq") && s.dsub_faq
      ? s.dsub_faq
          .split(/\r?\n/)
          .map((line) => line.split("|").map((p) => p.trim()))
          .filter(([q, a]) => q && a)
      : [];
  const faqHtml = faqItems.length
    ? `<section class="sp-card"><h2>${esc(t.faq)}</h2><div class="sp-faq">${faqItems
        .map(
          ([q, a]) =>
            `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`,
        )
        .join("")}</div></section>`
    : "";

  const accent = cleanHex(s.dsub_accent_color, "6366f1");
  const secondary = cleanHex(s.dsub_secondary_color, "06b6d4");
  const title = esc(s.dsub_brand || s.store_name);
  const style = s.dsub_style || "modern";
  const cards = s.dsub_card_style || "rounded";
  const density = s.dsub_density || "comfortable";
  const theme = style === "cyberpunk" ? "dark" : s.dsub_theme || "auto";

  const labels = Object.fromEntries(
    [
      "copied",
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
      "copiedShort",
    ].map((k) => [k, t[k] || k]),
  );

  // Note: When using `sp-bar-fill` width, CSP `default-src 'self'` allows `<link href="/api/theme.css">` and `<progress>` without inline style!
  // Let's replace the inline `style="width:..."` inside sp-bar with a native `<progress>` bar so strict CSP has zero inline styles!
  const cleanVpnHtml = vpnHtml.replace(
    /<div class="sp-bar"><div class="sp-bar-fill" style="width:(\d+)%"><\/div><\/div>/g,
    '<progress class="sp-progress" max="100" value="$1"></progress>',
  );
  const cleanDnsHtml = dnsHtml.replace(
    /<div class="sp-bar"><div class="sp-bar-fill" style="width:(\d+)%"><\/div><\/div>/g,
    '<progress class="sp-progress" max="100" value="$1"></progress>',
  );

  return `<!doctype html>
<html lang="${lang.code}" dir="${lang.dir}" data-theme="${esc(theme)}" data-style="${esc(style)}" data-cards="${esc(cards)}" data-density="${esc(density)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#${accent}">
<meta name="csrf" content="${csrfToken}">
<title>${title}</title>
<link rel="icon" href="/mark.svg">
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/api/theme.css?a=${accent}&amp;b=${secondary}">
</head>
<body class="portal" data-labels="${esc(JSON.stringify(labels))}">
<div class="sp-bg" aria-hidden="true"></div>
<main class="sp-wrap">
  <header class="sp-head">
    <div class="sp-brand">
      ${s.dsub_logo_url ? `<img src="${esc(s.dsub_logo_url)}" alt="">` : '<i class="mark"></i>'}
      <div><strong>${title}</strong><small>${esc(subName)}</small></div>
    </div>
    <div class="sp-head-actions">
      ${style !== "cyberpunk" ? `<button type="button" class="sp-icon-btn" id="spThemeToggle" aria-label="${esc(t.changeTheme)}" title="${esc(t.changeTheme)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>` : ""}
      ${isPreview ? "" : `<select aria-label="${esc(t.language)}" id="spLang">${lang.languages.map((l) => `<option value="${l.code}" ${l.code === lang.code ? "selected" : ""}>${esc(l.name)}</option>`).join("")}</select>`}
    </div>
  </header>

  ${s.dsub_notice ? `<div class="sp-note"><span>🔔</span><p>${esc(s.dsub_notice)}</p></div>` : ""}

  <div class="sp-layout">
    <div class="sp-left">
      <div class="sp-hero">
        <div class="sp-hero-top">
          <h1>${esc(subName)}</h1>
          ${statusPill(heroStatus)}
        </div>
        <div class="sp-big-wrap">
          <div class="sp-big" data-countup="${(primaryUsed / primaryUnit).toFixed(2)}">${format(primaryUsed / primaryUnit)}</div>
          <div class="sp-big-unit"><bdi>GB</bdi> · <span>${esc(t.used)}</span></div>
        </div>
        ${
          on(s, "dsub_show_chart") && primaryTotal
            ? `<progress class="sp-hero-progress" max="${primaryTotal}" value="${primaryUsed}"></progress>
               <div class="sp-hero-sub"><span>${heroPct}%</span><span>${format(primaryTotal / primaryUnit)} GB</span></div>`
            : ""
        }
        <div class="sp-hero-actions">
          ${subTrial ? "" : `<a class="sp-hero-btn primary" href="${esc(renew)}">${esc(t.renew)}</a>`}
          <a class="sp-hero-btn" href="${esc(support)}">${esc(t.support)}</a>
        </div>
      </div>

      <div class="sp-tiles">
        <div class="sp-tile">
          <small>${esc(t.total)}</small>
          <b>${primaryTotal ? format(primaryTotal / primaryUnit) + " GB" : esc(t.unlimited)}</b>
        </div>
        <div class="sp-tile">
          <small>${esc(t.remaining)}</small>
          <b>${primaryTotal ? format(primaryRemain / primaryUnit) + " GB" : esc(t.unlimited)}</b>
        </div>
        <div class="sp-tile">
          <small>${esc(t.expires)}</small>
          <b>${esc(heroExpiryText)}</b>
        </div>
        <div class="sp-tile">
          <small>${heroDaysLeft !== null ? esc(t.daysLeft) : esc(t.upload) + " / " + esc(t.downloadLabel)}</small>
          <b>${heroDaysLeft !== null ? format(heroDaysLeft) + " " + esc(t.days) : primaryStats ? `${format(primaryStats.up / primaryUnit)} / ${format(primaryStats.down / primaryUnit)} GB` : "—"}</b>
        </div>
      </div>
    </div>

    <div class="sp-right">
      ${
        shared
          ? `<section class="sp-card">
              <div class="sp-sec-head"><h2>${esc(t.sharedQuota)}</h2>${shared.status === "quotaExhausted" ? statusPill(shared.status) : ""}</div>
              ${on(s, "dsub_show_chart") && shared.total ? `<progress class="sp-progress" max="${shared.total}" value="${shared.up + shared.down}"></progress>` : ""}
              <div class="sp-line"><span>${esc(t.used)} · ${format((shared.up + shared.down) / GiB)} GB</span><strong>${esc(t.remaining)} · ${shared.total ? format(Math.max(0, shared.total - shared.up - shared.down) / GiB) + " GB" : esc(t.unlimited)}</strong></div>
            </section>`
          : ""
      }
      ${cleanVpnHtml}
      ${cleanDnsHtml}
      ${dnsRecords.length < dnsTotal ? `<section class="sp-card">${esc(t.dns)} · ${statusPill("offline")}</section>` : ""}
      ${faqHtml}
    </div>
  </div>

  <footer class="sp-foot">
    ${s.dsub_footer_text ? `<p>${esc(s.dsub_footer_text)}</p>` : ""}
    <a href="${esc(support)}">${esc(t.support)}</a>
  </footer>
</main>

${
  hasVpn
    ? `<div class="sp-dock" aria-hidden="true"><a class="sp-cta" href="${esc(deepLink(primaryApp))}">${esc(t.openApp)} ${esc(primaryApp.name)} ↗</a></div>`
    : ""
}

<dialog><div id="qr"></div><form method="dialog"><button type="submit">${esc(t.close)}</button></form></dialog>
<output role="status" hidden></output>
<script type="module" src="/portal.js"></script>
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
      vpnCount: vpn.length,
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
    dsub_style: q("style") || saved.dsub_style,
    dsub_accent_color: q("accent") || saved.dsub_accent_color,
    dsub_secondary_color: q("secondary") || saved.dsub_secondary_color,
    dsub_card_style: q("cards") || saved.dsub_card_style,
    dsub_density: q("density") || saved.dsub_density,
    dsub_brand: q("brand") ?? saved.dsub_brand,
    dsub_notice: q("notice") ?? (saved.dsub_notice || "نمونه اطلاعیه بالای صفحه اشتراک"),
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
    vpnCount: 1,
    parts: [
      {
        up: 2.1 * GiB,
        down: 14.4 * GiB,
        total: 50 * GiB,
        expiry: Date.now() + 18 * DAY,
        status: "active",
        raw: "vless://00000000-0000-0000-0000-000000000000@demo.example:443#Germany-VIP\ntrojan://demo@demo.example:443#Netherlands-Fast",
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
        "default-src 'self'; img-src 'self' https: data:; script-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'",
    },
  });
}
