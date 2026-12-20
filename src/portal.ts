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
    // Before first use, 3X-UI can return no traffic record and both limits default to zero.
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
        const [part, t] = await Promise.all([
          upstream(e, l, p, page || vpn.length > 1 ? "v2rayNG" : ua, pooled),
          pooled && l.external_client_id
            ? p.getClientTraffic(l.external_client_id).catch(() => null)
            : null,
        ]);
        return {
          l,
          part: t ? { ...part, ...vpnUsage(l, t) } : part,
          stats: pooled ? (t ? vpnUsage(l, t) : undefined) : part,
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
  const format = (n: number) => Number(n.toFixed(2)).toLocaleString(lang.code);
  const status = (v: string) =>
    `<span class="badge ${esc(v)}">${esc(t[v] || v)}</span>`;
  function meter(a: Stats, unit: number, link?: Link) {
    const used =
      link?.kind === "dn3-ui" && !pooled
        ? metered(link, a.down)
        : a.up + a.down;
    const expiry =
      a.expiry > 0
        ? new Date(a.expiry - 1).toLocaleDateString(lang.code) +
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
    return `<div class="meter"><div class="line">${status(a.expiry > 0 && a.expiry <= Date.now() ? "expired" : a.status)} <span>${esc(t.expires)} · ${esc(expiry)}</span></div>
 ${!pooled && on(s, "dsub_show_chart") && a.total ? `<progress max="${a.total}" value="${used}"></progress>` : ""}
 <div class="line"><span>${esc(t.used)} · ${format(used / unit)} GB</span>${pooled ? "" : `<strong>${esc(t.remaining)} · ${esc(remain)}</strong>`}</div></div>`;
  }
  function copy(title: string, value: string, qr = false) {
    return `<div class="copy"><div><small>${esc(title)}</small><code dir="ltr">${esc(value)}</code></div><button class="soft" data-copy>${esc(t.copy)}</button>${qr && on(s, "dsub_show_qr") ? '<button class="soft" data-qr>QR</button>' : ""}</div>`;
  }
  const imports = [
    ["v2rayNG", "v2rayng://install-sub?url=", "android"],
    ["Streisand", "streisand://import/", "iphone"],
    ["Hiddify", "hiddify://import/", ""],
    ["Happ", "happ://add/", ""],
    ["Sing-box", "sing-box://import-remote-profile?url=", ""],
  ];
  if (/iPad|iPhone|Macintosh/i.test(ua))
    imports.unshift(...imports.splice(1, 1));
  const vpns = items.some((l) => l.kind === "3x-ui")
    ? `<section><h2>${esc(t.vpn)}</h2>${parts.map((x) => meter(x, GiB)).join("")}
 ${parts.length < vpn.length ? status("offline") : !vpn.length ? status("expired") : ""}
 ${copy(t.subscription, url, true)}
 ${on(s, "dsub_show_apps") ? `<h3>${esc(t.import)}</h3><div class="actions">${imports.map(([name, prefix]) => `<a class="button soft" href="${prefix}${prefix.includes("?") ? encodeURIComponent(url) : url}">${name} ↗</a>`).join("")}</div>` : ""}
 ${on(s, "dsub_show_configs") ? `<details><summary>${esc(t.configs)}</summary>${[...new Set(parts.flatMap((x) => parseUris(x.raw)))].map((u, i) => copy(u.split(":")[0].toUpperCase() + " " + (i + 1), u, true)).join("")}</details>` : ""}</section>`
    : "";
  let detected = "";
  try {
    detected = ipAddress(c.req.header("CF-Connecting-IP") || "");
  } catch {
    /* No trusted client address. */
  }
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
  const dnsHtml = records
    .map(
      ({
        stats,
        l,
        ips,
        addresses,
        groups,
      }) => `<section><h2>${esc(t.dns)}</h2>${meter(stats, pooled ? GiB : GB, l)}
 <div class="actions">${groups.map((g) => `<span class="chip">${esc(g)}</span>`).join("")}</div>
 ${
   Object.entries(addresses)
     .map(([k, v]) => copy(k, v))
     .join("") || `<p>${esc(t.noDnsEndpoint)}</p>`
 }
 <h3>${esc(t.registered)}</h3><code dir="ltr">${esc(ips.join(" · ") || "—")}</code>
 ${l.ip_expires_at ? `<p>${esc(t.ipLeaseEnds)} · ${esc(new Date(l.ip_expires_at).toLocaleString(lang.code))}</p>` : ""}
 ${
   ["active", "pending_ip"].includes(l.status) &&
   (!l.expires_at || l.expires_at > Date.now())
     ? `<p>${esc(t.currentIp)} · <code dir="ltr">${esc(detected || "—")}</code></p>
 <form data-link="${l.id}"><label>${esc(t.ipLease)}<select name="hours"><option value="0">${esc(t.untilPlanEnd)}</option>${leaseOptions(l)}</select></label>
 ${on(s, "manual_ip") ? `<input name="ip" aria-label="${esc(t.manual)}" placeholder="${esc(t.manual)}" dir="ltr">` : ""}
 <button${!detected && !on(s, "manual_ip") ? " disabled" : ""}>${esc(t.activate)}</button></form>`
     : ""
 }</section>`,
    )
    .join("");
  const title = esc(s.dsub_brand || s.store_name);
  const labels = Object.fromEntries(
    [
      "copied",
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
    ].map((k) => [k, t[k]]),
  );
  return c.html(`<!doctype html><html lang="${lang.code}" dir="${lang.dir}" data-theme="${esc(s.dsub_theme)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="csrf" content="${await csrf(e, token)}"><title>${title}</title><link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/style.css"></head>
 <body class="portal" data-labels="${esc(JSON.stringify(labels))}"><main><header><strong>${s.dsub_logo_url ? `<img src="${esc(s.dsub_logo_url)}" alt="">` : '<i class="mark"></i>'}${title}</strong><select aria-label="${esc(t.language)}">${lang.languages.map((l) => `<option value="${l.code}" ${l.code === lang.code ? "selected" : ""}>${esc(l.name)}</option>`).join("")}</select></header>
 <div class="hero"><div class="line"><h1>${esc(sub.name)}</h1>${status(sub.status)}</div><p>${esc(s.dsub_notice)}</p><div class="actions">${sub.trial ? "" : `<a class="button" href="${esc(renew)}">${esc(t.renew)}</a>`}<a class="button soft" href="${esc(support)}">${esc(t.support)}</a></div></div>
 ${
   shared
     ? `<section><h2>${esc(t.sharedQuota)}</h2>${shared.status === "quotaExhausted" ? status(shared.status) : ""}
 ${on(s, "dsub_show_chart") && shared.total ? `<progress max="${shared.total}" value="${shared.up + shared.down}"></progress>` : ""}
 <div class="line"><span>${esc(t.used)} · ${format((shared.up + shared.down) / GiB)} GB</span><strong>${esc(t.remaining)} · ${shared.total ? format(Math.max(0, shared.total - shared.up - shared.down) / GiB) + " GB" : esc(t.unlimited)}</strong></div></section>`
     : ""
 }
 ${vpns}${dnsHtml}${records.length < dns.length ? `<section>${esc(t.dns)} · ${esc(t.offline)}</section>` : ""}<footer>${esc(s.dsub_footer_text)}</footer></main><dialog><div id="qr"></div><form method="dialog"><button>${esc(t.close)}</button></form></dialog><output role="status" hidden></output><script type="module" src="/portal.js"></script></body></html>`);
}
