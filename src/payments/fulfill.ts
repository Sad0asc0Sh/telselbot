import {
  check,
  DAY,
  Problem,
  query,
  required,
  rows,
  run,
  random,
  subscriptionUrls,
  type Env,
  type Link,
  type Plan,
  type Target,
  type Subscription,
  one,
} from "../core";
import { settings } from "../config/settings-schema";
import { getOrder, type Order } from "../financial";
import { provider } from "../providers";
import { newLimit, type Quota } from "../providers/types";
import { GB, dnsPanelEnd } from "../providers/dn3ui";
import { GiB } from "../providers/threexui";
import {
  bundled,
  bundleBytes,
  byteShare,
  measureQuota,
  measuredTotal,
  metered,
  reconcileQuota,
} from "../services/quota";
import {
  links,
  lockLinks,
  newClientName,
  resetRetiredMeters,
  unlockLinks,
} from "../services/subscription-links";
import { refreshStatus } from "../services/dns";
import { shortPortal } from "../services/portal-access";
import { btn, copyBtn, escHtml, send, urlBtn, type Button } from "../telegram/api";
import { locale } from "../i18n";
import { progressBar, toJalali } from "../utils/jalali";
export interface Snapshot {
  plan: Plan;
  targets: Target[];
  mode: "incremental" | "full" | "carry";
  shared?: { bytes: number };
}
export const service = (e: Env, id: string) =>
  required<Subscription & { trial: number }>(
    e,
    `SELECT s.*,(p.trial=1 OR o.kind='trial') AS trial
     FROM subscriptions s JOIN orders o ON o.id=s.order_id JOIN plans p ON p.id=s.plan_id WHERE s.id=?`,
    id,
  );
export { links };
async function initialize(e: Env, o: Order, s: Snapshot) {
  const { plan } = s,
    now = Date.now();
  const inserts = [
    query(
      e,
      `INSERT OR IGNORE INTO subscriptions(id,order_id,telegram_id,plan_id,sub_token,status,created_at,quota_bytes,user_limit)
       VALUES(?,?,?,?,?,'processing',?,?,?)`,
      o.id,
      o.id,
      o.telegram_id,
      plan.id,
      random(32),
      now,
      bundled(s.targets) ? bundleBytes(plan.volume_gb) : null,
      plan.user_limit ?? 0,
    ),
  ];
  for (const t of s.targets) {
    const dns = t.kind === "dn3-ui";
    const expires =
      dns || !plan.duration_days
        ? 0
        : plan.start_on_first_use
          ? -plan.duration_days * DAY
          : now + plan.duration_days * DAY;
    inserts.push(
      query(
        e,
        `INSERT OR IGNORE INTO subscription_links(subscription_id,panel_id,client_name,sub_id,status,duration_days,volume_gb,inbound_ids,group_ids,speed_mbps,reset_mode,expires_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        o.id,
        t.panel_id,
        await newClientName(e, t),
        dns ? null : crypto.randomUUID().replaceAll("-", "").slice(0, 24),
        dns ? "pending_ip" : "processing",
        plan.duration_days,
        plan.volume_gb,
        t.inbound_ids,
        t.group_ids,
        t.speed_mbps,
        t.reset_mode,
        expires,
      ),
    );
  }
  await e.DB.batch(inserts);
}
type RenewalStep = Quota & {
  endsAt?: number;
  nominalBytes?: number;
  quotaPaused?: boolean;
};
const renewal = (s: Snapshot) => ({
  days: s.plan.duration_days,
  gb: s.plan.volume_gb,
  resetUsage: s.mode !== "incremental",
  preserveRemaining: s.mode === "carry",
});
async function provision(
  e: Env,
  o: Order,
  l: Link,
  s: Snapshot,
  retry: boolean,
) {
  if (o.kind !== "renew") {
    if (l.status !== "processing") return;
    const p = await provider(e, l.panel_id);
    check(p.kind === "3x-ui" && l.sub_id);
    const inboundIds = JSON.parse(l.inbound_ids);
    const exists =
      retry && (await p.recoverCreate(l.client_name, l.sub_id, inboundIds));
    const vpn = s.targets.filter((t) => t.kind === "3x-ui");
    const bytes = bundled(s.targets) ? bundleBytes(l.volume_gb) : 0;
    const grant = bytes
      ? byteShare(
          bytes,
          vpn.length,
          vpn.findIndex((t) => t.panel_id === l.panel_id),
        )
      : 0;
    const enabled = !bytes || grant > 0;
    if (!exists)
      await p.createClient({
        email: l.client_name,
        userLimit: s.plan.user_limit,
        days: l.duration_days,
        gb: bytes ? Math.max(1, grant) / GiB : l.volume_gb,
        enabled,
        inboundIds,
        subId: l.sub_id,
        expiresAt: l.expires_at,
      });
    if (exists && s.plan.user_limit) {
      await p.requireIpLimit();
      await p.verifyLimits(l.client_name, l.sub_id, s.plan.user_limit);
    }
    await run(
      e,
      `UPDATE subscription_links SET external_client_id=client_name,status='active',quota_paused=? WHERE id=?`,
      Number(!enabled),
      l.id,
    );
    return;
  }
  const step = await one<{ payload: string; status: string }>(
    e,
    "SELECT * FROM order_steps WHERE order_id=? AND link_id=?",
    o.id,
    l.id,
  );
  if (step?.status === "done") return;
  check(l.status !== "deleted" && l.status !== "processing", "conflict");
  const r = renewal(s),
    reset = r.resetUsage;
  const done = query(
    e,
    `INSERT OR REPLACE INTO order_steps VALUES(?,?,'{}','done')`,
    o.id,
    l.id,
  );
  if (l.status === "pending_ip" && !l.external_client_id) {
    const bytes =
      s.shared?.bytes ??
      newLimit(Math.round(l.volume_gb * GB), l.metered_bytes, r, GB);
    await e.DB.batch([
      query(
        e,
        `UPDATE subscription_links SET duration_days=duration_days+?,volume_gb=?,
         expires_at=?,metered_bytes=?,counter_bytes=0 WHERE id=?`,
        r.days,
        bytes / (s.shared ? GiB : GB),
        l.expires_at > 0 && r.days
          ? Math.max(l.expires_at, Date.now()) + r.days * DAY
          : l.expires_at,
        reset ? 0 : l.metered_bytes,
        l.id,
      ),
      done,
    ]);
    return;
  }
  const p = await provider(e, l.panel_id);
  check(l.external_client_id, "conflict");
  const id = l.external_client_id;
  // Persist absolute limits before contacting an upstream. A retry replays the same values.
  let q: RenewalStep;
  if (step) q = JSON.parse(step.payload);
  else {
    if (p.kind === "dn3-ui") {
      const c = await p.getClient(id);
      check(c.name === l.client_name, "conflict", 409);
      const endsAt = r.days
        ? Math.max(l.expires_at, Date.now()) + r.days * DAY
        : l.expires_at;
      const expiresAt =
        l.ip_expires_at && endsAt
          ? Math.min(l.ip_expires_at, endsAt)
          : l.ip_expires_at || endsAt;
      const nominalBytes = newLimit(
        Math.round(l.volume_gb * GB),
        metered(l, c.used_bytes),
        r,
        GB,
      );
      q = {
        endsAt,
        expiresAt: dnsPanelEnd(expiresAt),
        nominalBytes,
        bytes:
          !nominalBytes || reset
            ? nominalBytes
            : Math.max(
                1,
                nominalBytes - (metered(l, c.used_bytes) - c.used_bytes),
              ),
        enabled:
          l.status !== "pending_ip" && (!expiresAt || expiresAt > Date.now()),
      };
    } else {
      // A shared renewal calculates carry-over once for the whole subscription.
      q = await p.prepareRenewal(
        id,
        s.shared ? { ...r, preserveRemaining: false } : r,
      );
    }
    if (s.shared) {
      // A finite shared renewal cannot grant traffic before all targets finish.
      // A disabled 3X-UI client with a zero limit also stays off during reset.
      q.bytes = 0;
      q.nominalBytes = s.shared.bytes;
      q.pooled = s.shared.bytes > 0;
      q.quotaPaused = q.pooled && (q.enabled ?? true);
      q.enabled = (q.enabled ?? true) && !q.quotaPaused;
    }
  }
  if (!step)
    await run(
      e,
      `INSERT INTO order_steps VALUES(?,?,?,'prepared')`,
      o.id,
      l.id,
      JSON.stringify(q),
    );
  if (step?.status !== "updated") {
    if (p.kind === "3x-ui" && s.plan.user_limit) {
      check(l.sub_id, "conflict");
      await p.requireIpLimit();
      await p.applyRenewal(id, q, s.plan.user_limit);
      await p.verifyLimits(id, l.sub_id, s.plan.user_limit);
    } else await p.applyRenewal(id, q);
    if (reset)
      await run(
        e,
        `UPDATE order_steps SET status='updated' WHERE order_id=? AND link_id=?`,
        o.id,
        l.id,
      );
  }
  if (reset) await p.resetUsage(id, JSON.parse(l.inbound_ids));
  await e.DB.batch([
    query(
      e,
      `UPDATE subscription_links SET status=?,expires_at=?,reminded_at=0,volume_gb=?,
       quota_paused=?,metered_bytes=CASE WHEN ? THEN 0 ELSE metered_bytes END,
       counter_bytes=CASE WHEN ? THEN 0 ELSE counter_bytes END WHERE id=?`,
      p.kind === "dn3-ui" && l.status === "pending_ip"
        ? "pending_ip"
        : "active",
      q.endsAt ?? q.expiresAt,
      (q.nominalBytes ?? q.bytes) /
        (q.pooled || s.shared || p.kind === "3x-ui" ? GiB : GB),
      Number(!!q.quotaPaused),
      Number(reset),
      Number(reset),
      l.id,
    ),
    done,
  ]);
}
export async function finalizePaidOrder(e: Env, id: string, retry = false) {
  const previous = retry ? "failed" : "paid";
  const o = await one<Order>(
    e,
    "UPDATE orders SET status='processing',updated_at=? WHERE id=? AND status=? RETURNING *",
    Date.now(),
    id,
    previous,
  );
  if (!o) return getOrder(e, id);
  const sid = o.kind === "topup" ? null : o.subscription_id || id;
  let held = false;
  let shared: Snapshot["shared"];
  let resetRetired = false;
  try {
    if (sid) {
      const s = JSON.parse(o.snapshot) as Snapshot;
      if (o.kind !== "renew") await initialize(e, o, s);
      if (o.kind === "renew") {
        held = await lockLinks(e, sid);
        check(held, "busy", 409);
      }
      const targets = await links(e, sid);
      check(targets.length === s.targets.length && targets.length <= 3);
      const current = o.kind === "renew" && !s.shared ? await service(e, sid) : null;
      if (current && (current.quota_bytes !== null || bundled(targets))) {
        const readings = await measureQuota(e, targets);
        const used = measuredTotal(readings);
        const r = renewal(s);
        const rawBytes = newLimit(
          current.quota_bytes ?? bundleBytes(s.plan.volume_gb),
          used,
          r,
          GiB,
        );
        const bytes = r.gb ? Math.max(1, rawBytes) : 0;
        check(Number.isSafeInteger(bytes), "invalid");
        s.shared = { bytes };
        await run(
          e,
          "UPDATE orders SET snapshot=? WHERE id=?",
          JSON.stringify(s),
          id,
        );
      }
      shared = s.shared;
      resetRetired = !!shared && s.mode !== "incremental";
      const results = await Promise.allSettled(
        targets.map((l) => provision(e, o, l, s, retry)),
      );
      check(
        results.every((r) => r.status === "fulfilled"),
        "orderFailed",
        502,
      );
    }
    await e.DB.batch([
      query(
        e,
        `UPDATE orders SET subscription_id=?,status='fulfilled',updated_at=? WHERE id=?`,
        sid,
        Date.now(),
        id,
      ),
      ...(sid ? [refreshStatus(e, sid)] : []),
      ...(resetRetired && sid ? [resetRetiredMeters(e, sid)] : []),
      ...(shared
        ? [
            query(
              e,
              "UPDATE subscriptions SET quota_bytes=?,quota_checked_at=0 WHERE id=?",
              shared.bytes,
              sid,
            ),
          ]
        : []),
    ]);
    if (held && sid && shared?.bytes) {
      // The new allowance is committed. The scheduled poll also retries
      // activation if a panel becomes unavailable after the commit.
      await reconcileQuota(e, sid, shared.bytes, Date.now()).catch(
        () => undefined,
      );
    }
    return { ...o, status: "fulfilled", subscription_id: sid };
  } catch (err) {
    const contended =
      o.kind === "renew" &&
      !held &&
      err instanceof Problem &&
      err.code === "busy";
    const status = contended ? previous : "failed";
    await run(
      e,
      "UPDATE orders SET status=?,updated_at=? WHERE id=?",
      status,
      Date.now(),
      id,
    );
    return { ...o, status };
  } finally {
    if (held && sid) await unlockLinks(e, sid);
  }
}
export async function notifyOrder(e: Env, o: Order) {
  const [s, u] = await Promise.all([
    settings(e),
    required<{ lang: string; balance: number }>(
      e,
      "SELECT lang,balance FROM users WHERE telegram_id=?",
      o.telegram_id,
    ),
  ]);
  const { t } = await locale(e, u.lang);
  const isFa = u.lang === "fa";
  const fmtDate = (ms: number) =>
    isFa ? toJalali(ms) : new Date(ms).toLocaleDateString(u.lang);
  if (o.status === "failed") {
    const body = `⚠️ <b>${escHtml(t.orderFailed)}</b>\n🆔 <code>${escHtml(o.id)}</code>`;
    const dbAdmins = await rows<{ telegram_id: number }>(
      e,
      "SELECT telegram_id FROM admins",
    );
    const staff = new Set<string>([String(e.OWNER_ID)]);
    for (const a of dbAdmins) staff.add(String(a.telegram_id));
    await Promise.allSettled(
      [...staff].map((chatId) =>
        send(
          e,
          chatId,
          body,
          [[btn("📦 " + t.orders, "adm:orders", "primary")]],
          undefined,
          { parse_mode: "HTML" },
        ),
      ),
    );
    return send(e, o.telegram_id, body, [[btn("🏠 " + t.home, "home")]], undefined, {
      parse_mode: "HTML",
    });
  }
  if (o.status === "fulfilled" && o.kind === "topup") {
    const body = [
      `✅ <b>${escHtml(t.topupCredited)}</b>`,
      "┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
      `💰 +<b>${o.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      `👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      `🆔 <code>${escHtml(o.id)}</code>`,
    ].join("\n");
    return send(
      e,
      o.telegram_id,
      body,
      [
        [btn("👛 " + t.wallet, "wallet", "primary"), btn("🛒 " + t.buy, "buy", "success")],
        [btn("🏠 " + t.home, "home")],
      ],
      undefined,
      { parse_mode: "HTML" },
    );
  }
  if (o.status !== "fulfilled" || !o.subscription_id) {
    const icon = o.status === "rejected" ? "❌" : o.status === "fulfilled" ? "✅" : "⏳";
    return send(
      e,
      o.telegram_id,
      `${icon} <b>${escHtml(t[o.status] || o.status)}</b>\n🆔 <code>${escHtml(o.id)}</code>`,
      [[btn("🧾 " + t.myOrders, "orders"), btn("🏠 " + t.home, "home")]],
      undefined,
      { parse_mode: "HTML" },
    );
  }
  const { plan, targets, mode } = JSON.parse(o.snapshot) as Snapshot;
  const sub = await service(e, o.subscription_id);
  const { raw: url, page: originalPortalUrl } = subscriptionUrls(e, sub.sub_token);
  const access = await shortPortal(e, sub.id);
  const portalUrl = access?.url || originalPortalUrl;
  const hasDns = targets.some((x) => x.kind === "dn3-ui");
  const hasVpn = targets.some((x) => x.kind === "3x-ui");
  const isRenew = o.kind === "renew";
  const protoLabel =
    hasVpn && hasDns ? "VPN + Smart DNS" : hasDns ? "Smart DNS" : "VPN";
  const volLabel = plan.volume_gb ? `${plan.volume_gb} GB` : t.unlimited;
  const durLabel = plan.duration_days
    ? `${plan.duration_days} ${t.days}`
    : t.unlimited;
  const expText =
    hasDns && !hasVpn
      ? `${durLabel} (${t.afterIp})`
      : plan.start_on_first_use && !isRenew
        ? t.onHold
        : plan.duration_days
          ? fmtDate(Date.now() + plan.duration_days * DAY)
          : t.unlimited;
  const customTemplates = [
    ...new Set(
      targets
        .map(
          (target) =>
            s["delivery_message_template_" + target.kind.replace("-", "")],
        )
        .filter(Boolean),
    ),
  ];
  const defaultCustom =
    s.delivery_message_template_default &&
    s.delivery_message_template_default.trim() !== "{name}\n{url}"
      ? s.delivery_message_template_default.trim()
      : "";
  const effectiveTemplates = customTemplates.length
    ? customTemplates
    : defaultCustom
      ? [defaultCustom]
      : [];
  const values: Record<string, string> = {
    url: hasVpn ? url : portalUrl,
    name: plan.name,
    gb: String(plan.volume_gb),
    days: String(plan.duration_days),
  };
  const readyTitle = isRenew
    ? `${t.renewCompleted} ✨`
    : isFa
      ? "سفارش شما آماده است ✨"
      : "Your order is ready ✨";
  const linkLine = hasVpn ? url : portalUrl;
  let body = "";
  if (effectiveTemplates.length) {
    const template = effectiveTemplates.join("\n");
    body = `✅ <b>${escHtml(isRenew ? t.renewCompleted : t.fulfilled)}</b> · <code>${escHtml(o.id)}</code>\n${escHtml(
      template.replace(/\{(name|url|days|gb)\}/g, (_, k) => values[k]),
    )}`;
    if (!body.includes(linkLine)) body += `\n\n🌐 <code>${escHtml(linkLine)}</code>`;
  } else {
    const style = s.delivery_style || "classic";
    const renewLine = isRenew && mode ? `🔄 ${escHtml(t[mode] || mode)}` : "";
    if (style === "compact") {
      body = `✅ <b>${escHtml(plan.name)}</b>${renewLine ? "\n" + renewLine : ""}\n🔋 ${escHtml(volLabel)}  •  ⏰ ${escHtml(durLabel)}\n\n🌐 <code>${escHtml(linkLine)}</code>`;
    } else if (style === "link_only") {
      body = `🔗 <b>${escHtml(t.subscription)}</b>\n📦 ${escHtml(plan.name)}\n\n<code>${escHtml(linkLine)}</code>\n\n💡 ${escHtml(t.tapLinkToCopy)}`;
    } else if (style === "status") {
      body = [
        `✅ <b>${escHtml(readyTitle)}</b>`,
        `${escHtml(t.status)}: ${hasDns && !hasVpn ? "🟡 " + escHtml(t.pending_ip) : "🟢 " + escHtml(t.active)}`,
        `📋 <b>${escHtml(plan.name)}</b>`,
        ...(renewLine ? [renewLine] : []),
        `📡 ${escHtml(protoLabel)}`,
        `🌐 ${escHtml(t.volumeLabel)}: ${escHtml(volLabel)}`,
        `⏳ ${escHtml(t.expires)}: ${escHtml(expText)}`,
        "",
        `🔗 <code>${escHtml(linkLine)}</code>`,
      ].join("\n");
    } else if (style === "usage") {
      const bar = plan.volume_gb ? progressBar(0, plan.volume_gb) : "";
      body = [
        `✅ <b>${escHtml(plan.name)}</b>`,
        ...(renewLine ? [renewLine] : []),
        ...(bar ? [`📊 ${escHtml(t.used)}: ${bar} 0%`] : []),
        `🔋 ${escHtml(t.remaining)}: ${escHtml(volLabel)}`,
        `⏰ ${escHtml(t.durationLabel)}: ${escHtml(durLabel)}`,
        `📅 ${escHtml(t.expires)}: ${escHtml(expText)}`,
        "",
        `<blockquote>🔗 <b>${escHtml(t.subscription)}</b>\n<code>${escHtml(linkLine)}</code></blockquote>`,
        escHtml(t.tapLinkToCopy),
      ].join("\n");
    } else if (style === "detailed") {
      body = [
        "━━━━━━━━━━━━━━",
        `✅ <b>${escHtml(isRenew ? t.renewCompleted : t.fulfilled)}</b> · <code>${escHtml(o.id)}</code>`,
        "━━━━━━━━━━━━━━",
        `<blockquote><b>${isFa ? "مشخصات سرویس" : "Service specs"}</b>`,
        `📦 ${escHtml(t.plan)}: ${escHtml(plan.name)}`,
        ...(renewLine ? [renewLine] : []),
        `📡 ${escHtml(t.serviceType)}: ${escHtml(protoLabel)}`,
        `🔋 ${escHtml(t.volumeLabel)}: ${escHtml(volLabel)}`,
        `⏰ ${escHtml(t.durationLabel)}: ${escHtml(durLabel)}`,
        `📅 ${escHtml(t.expires)}: ${escHtml(expText)}</blockquote>`,
        "",
        `<blockquote><b>${isFa ? "لینک اتصال" : "Connection link"}</b>`,
        `🌐 <code>${escHtml(linkLine)}</code></blockquote>`,
        escHtml(t.tapLinkToCopy),
      ].join("\n");
    } else {
      // classic (Shopvpn default)
      body = [
        `<b>${escHtml(readyTitle)}</b>`,
        "",
        `<blockquote><b>${isFa ? "اطلاعات سرویس" : "Service info"}</b>`,
        `📡 ${escHtml(t.serviceType)}: ${escHtml(protoLabel)}`,
        `🔮 ${escHtml(t.plan)}: ${escHtml(plan.name)}`,
        ...(renewLine ? [renewLine] : []),
        `🔋 ${escHtml(t.volumeLabel)}: ${escHtml(volLabel)}`,
        `⏰ ${escHtml(t.durationLabel)}: ${escHtml(durLabel)}`,
        `📅 ${escHtml(t.expires)}: ${escHtml(expText)}</blockquote>`,
        "",
        `<blockquote><b>${isFa ? "لینک اتصال" : "Connection link"}</b>`,
        `🌐 <code>${escHtml(linkLine)}</code></blockquote>`,
        escHtml(t.tapLinkToCopy),
      ].join("\n");
    }
  }
  if (hasDns) body += `\n\n📡 ${escHtml(t.dnsHint)}`;
  if (sub.user_limit) {
    body += `\n\n👥 ${escHtml(t.userLimit)}: ${sub.user_limit}`;
    if (hasVpn) body += "\n" + escHtml(t.hwidHint);
  }
  const buttons: Button[][] = [
    [urlBtn("🌐 " + t.subscription, portalUrl, "primary")],
    hasVpn
      ? [
          copyBtn(isFa ? "کپی لینک اتصال VPN" : "Copy VPN import URL", url),
          btn("📦 " + t.viewService, "service:" + sub.id),
        ]
      : [btn("📦 " + t.viewService, "service:" + sub.id, "primary")],
  ];
  if (access)
    buttons.push([copyBtn(isFa ? "کپی آدرس کوتاه پنل" : "Copy short portal address", access.url)]);
  if (hasDns)
    buttons.push([urlBtn("📡 " + t.activate, portalUrl, "success")]);
  return send(e, o.telegram_id, body, buttons, undefined, {
    parse_mode: "HTML",
  });
}
