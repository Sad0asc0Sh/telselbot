import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { adminAuth, login, logout, miniAuth } from "./auth";
import {
  audit,
  base,
  check,
  equal,
  field,
  integer,
  one,
  Problem,
  required,
  rows,
  run,
  subscriptionBase,
  subscriptionUrls,
  type App,
  type Env,
} from "./core";
import { settings, on } from "./config/settings-schema";
import { locale } from "./i18n";
import {
  checkout,
  payment,
  paymentMethods,
  receipt,
  summary,
  type Intent,
} from "./payments";
import { notifyOrder } from "./payments/fulfill";
import { expireIpLeases } from "./services/dns";
import { edgeDnsLeases } from "./services/edge-dns";
import { pollQuotas } from "./services/quota";
import { shortPortal } from "./services/portal-access";
import { dnsIp, portal, portalAccess, portalPreview, sharedUsage, usage } from "./portal";
import { links, service } from "./payments/fulfill";
import { dnsMeta, provider } from "./providers";
import { endpointEntries, endpoints, GB } from "./providers/dn3ui";
import { GiB } from "./providers/threexui";
import { metered } from "./services/quota";
import { adminRead, adminWrite } from "./services/admin";
import {
  backupFile,
  recoveryPlan,
  guarded,
  restoreFile,
  sendBackup,
} from "./services/backup";
import { scheduled } from "./services/cron";
import { messages, setTicketStatus, ticket } from "./services/tickets";
import { btn, sendPhotoUpload, setup, syncCommandMenus, telegram } from "./telegram/api";
import { processUpdate, type Update } from "./telegram/bot";
export const app = new Hono<App>();
app.onError((err, c) => {
  const issue =
    err instanceof Problem
      ? err
      : new Problem(
          err instanceof SyntaxError ? "invalid" : "error",
          err instanceof SyntaxError ? 400 : 500,
        );
  const requestId = c.get("dnsRequestId");
  return new Response(JSON.stringify({ error: issue.code }), {
    status: issue.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(issue.retryAfter ? { "Retry-After": String(issue.retryAfter) } : {}),
      ...(requestId ? { "X-DNS-Request-ID": requestId } : {}),
    },
  });
});
const smallBody = bodyLimit({
  maxSize: 128000,
  onError: () => {
    throw new Problem("large", 413);
  },
});
const receiptBody = bodyLimit({
  maxSize: 6 * 1024 * 1024,
  onError: () => {
    throw new Problem("large", 413);
  },
});
app.use("*", async (c, next) => {
  if (c.req.method === "POST") {
    if (c.req.path === "/api/miniapp/receipt") return receiptBody(c, next);
    if (!["/api/admin/restore","/api/admin/recovery-plan"].includes(c.req.path)) return smallBody(c, next);
  }
  return next();
});
app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
  // The short alias is public. Keep Origin on same-origin HTML form submits,
  // while never sending the alias to a third-party destination as a referrer.
  c.header("Referrer-Policy", /^\/s\/[A-Za-z0-9_-]{11}(?:\/access)?$/.test(c.req.path) ? "same-origin" : "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Robots-Tag", "noindex,nofollow");
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
});
app.get("/s/:token", portal);
app.get("/sub/smart/:token", portal);
app.post("/s/:token/dns-ip", dnsIp);
app.get("/api/edge/dns-leases", edgeDnsLeases);
app.post("/s/:token/access", portalAccess);
app.post("/webhook/telegram", async (c) => {
  check(
    equal(
      c.env.WEBHOOK_SECRET,
      c.req.header("X-Telegram-Bot-Api-Secret-Token") || "",
    ),
    "auth",
    403,
  );
  const update = await c.req.json<Update>();
  check(Number.isSafeInteger(update?.update_id));
  c.executionCtx.waitUntil(
    processUpdate(c.env, update).catch(() =>
      audit(c.env, "telegram", "update-failed"),
    ),
  );
  return c.json({ ok: true });
});
app.post("/webhook/payment/:gateway", async (c) => {
  check(c.req.param("gateway") === "custom", "missing", 404);
  const o = await payment(
    c.env,
    await c.req.text(),
    c.req.header("X-Signature") || "",
  );
  if (o) c.executionCtx.waitUntil(notifyOrder(c.env, o).catch(() => undefined));
  return c.json({ ok: true });
});
app.get("/api/locale/:lang", async (c) =>
  c.json(await locale(c.env, c.req.param("lang"))),
);
app.get("/api/theme.css", (c) => {
  const hexColor = (v: string | undefined, fallback: string) =>
    v && /^[0-9a-f]{6}$/i.test(v) ? "#" + v.toLowerCase() : fallback;
  const a = hexColor(c.req.query("a"), "#6366f1");
  const b = hexColor(c.req.query("b"), "#06b6d4");
  const css = `:root{--p-accent:${a};--p-accent2:${b};--accent:${a};--accent2:${b};}`;
  return new Response(css, {
    headers: {
      "Content-Type": "text/css; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
});
app.get("/api/store", async (c) => {
  const s = await settings(c.env);
  return c.json({
    name: s.store_name,
    welcome: s.welcome_text,
    notice: s.dsub_notice,
    theme: s.miniapp_theme || "clean-light",
    bot: s.bot_username || c.env.BOT_USERNAME || "",
    channel: on(s, "force_join_enabled") ? s.force_join_channel : "",
  });
});
app.post("/api/admin/login", login);
app.use("/api/admin/*", async (c, next) => {
  await adminAuth(c);
  await next();
  if (c.req.method === "POST")
    c.executionCtx.waitUntil(
      audit(c.env, c.get("actor"), c.req.path.split("/").at(-1)!),
    );
});
app.post("/api/admin/logout", logout);
app.get("/api/admin/session", (c) => c.json({ csrf: c.get("csrf") }));
app.get("/api/admin/sub-preview", portalPreview);
app.get("/api/admin/settings/schema", async (c) =>
  c.json(await adminRead(c.env, "schema")),
);
app.post("/api/admin/telegram/setup-webhook", async (c) =>
  c.json(await setup(c.env)),
);
app.get("/api/admin/backup", async (c) => {
  const f = await backupFile(c.env, integer(c.req.query("panel") || 0, 0));
  return new Response(guarded(f.response, f.max), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="' + f.name + '"',
    },
  });
});
app.post("/api/admin/backup", async (c) => {
  const id = integer(c.req.query("panel") || 0, 0);
  c.executionCtx.waitUntil(
    sendBackup(c.env, id).catch(() => audit(c.env, "admin", "backup-failed")),
  );
  return c.json({ ok: true });
});
app.post("/api/admin/recovery-plan", async (c) => {
  check(["web", c.env.OWNER_ID].includes(c.get("actor")), "auth", 403);
  const size = Number(c.req.header("content-length"));
  check(size>0 && size<10100000,"large",413);
  const file=(await c.req.formData()).get("file");
  check(file instanceof Blob && file.size<=10000000);
  return c.json(await recoveryPlan(c.env,await file.text()));
});
app.post("/api/admin/restore", async (c) => {
  check(
    c.req.header("X-Confirm-Restore") === "replace" &&
      ["web", c.env.OWNER_ID].includes(c.get("actor")),
    "auth",
    403,
  );
  check(
    Number(c.req.header("content-length")) > 0 &&
      Number(c.req.header("content-length")) < 51 * 1024 * 1024,
    "large",
    413,
  );
  const data = await c.req.formData(),
    file = data.get("file");
  check(file instanceof Blob);
  return c.json(
    await restoreFile(
      c.env,
      integer(c.req.query("panel") || 0, 0),
      file,
      String(data.get("password") || ""),
      data.has("mapping") ? String(data.get("mapping")) : undefined,
    ),
  );
});
app.get("/api/admin/photo/:id", async (c) => {
  const row = await required<{ photo: string }>(
    c.env,
    "SELECT photo FROM orders WHERE id=?",
    c.req.param("id"),
  );
  check(row.photo);
  const { file_path } = await telegram<{ file_path: string }>(
    c.env,
    "getFile",
    { file_id: row.photo },
  );
  const r = await fetch(
    "https://api.telegram.org/file/bot" + c.env.BOT_TOKEN + "/" + file_path,
    { redirect: "error" },
  );
  check(r.ok, "upstream");
  return new Response(r.body, { headers: { "Content-Type": "image/jpeg" } });
});
app.get("/api/admin/:resource", async (c) =>
  c.json(
    await adminRead(
      c.env,
      c.req.param("resource"),
      c.req.query("id"),
      integer(c.req.query("page") || 0, 0, 10000),
      c.req.query("archived") === "1",
    ),
  ),
);
app.post("/api/admin/:resource", async (c) =>
  c.json(
    (await adminWrite(
      c.env,
      c.req.param("resource"),
      await c.req.json<Record<string, unknown>>(),
      c.get("actor"),
    )) ?? { ok: true },
  ),
);
app.use("/api/miniapp/*", async (c, next) => {
  await miniAuth(c);
  await next();
});
app.get("/api/miniapp/me", async (c) => {
  const e = c.env,
    u = c.get("user"),
    s = await settings(e);
  const page = integer(c.req.query("page") || 0, 0, 10000);
  const [
    categories,
    plans,
    services,
    orders,
    tickets,
    transactions,
    methods,
    trialRow,
  ] = await Promise.all([
    rows(
      e,
      `SELECT c.id,c.name,(SELECT COUNT(*) FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0 AND p.deleted_at IS NULL) AS plan_count FROM categories c WHERE c.enabled=1 AND c.deleted_at IS NULL AND EXISTS
        (SELECT 1 FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0 AND p.deleted_at IS NULL) ORDER BY c.id LIMIT 100`,
    ),
    rows(
      e,
      `SELECT p.*,(SELECT json_group_array(pn.kind) FROM plan_targets pt JOIN panels pn ON pn.id=pt.panel_id WHERE pt.plan_id=p.id) AS kinds FROM plans p JOIN categories c ON c.id=p.category_id WHERE p.enabled=1 AND p.deleted_at IS NULL AND c.enabled=1 AND c.deleted_at IS NULL AND (p.trial=0 OR ?=1) LIMIT 150`,
      +on(s, "test_enabled"),
    ),
    rows(
      e,
      `SELECT s.id,s.status,s.sub_token,s.quota_bytes,p.name,p.price,p.volume_gb,p.duration_days,(p.trial=1 OR o.kind='trial') AS trial,
         (SELECT MIN(NULLIF(l.expires_at,0)) FROM subscription_links l WHERE l.subscription_id=s.id AND l.status!='deleted' AND l.expires_at>0) AS expires_at,
         (SELECT MAX(CASE WHEN pn.kind='dn3-ui' THEN 1 ELSE 0 END) FROM subscription_links l JOIN panels pn ON pn.id=l.panel_id WHERE l.subscription_id=s.id AND l.status!='deleted') AS has_dns,
         (SELECT MAX(CASE WHEN pn.kind='3x-ui' THEN 1 ELSE 0 END) FROM subscription_links l JOIN panels pn ON pn.id=l.panel_id WHERE l.subscription_id=s.id AND l.status!='deleted') AS has_vpn
         FROM subscriptions s
         JOIN plans p ON p.id=s.plan_id JOIN orders o ON o.id=s.order_id WHERE s.telegram_id=? AND s.status!='deleted'
         ORDER BY s.created_at DESC LIMIT 30 OFFSET ?`,
      u.telegram_id,
      page * 30,
    ),
    rows(
      e,
      `SELECT o.id,o.status,o.kind,o.amount,o.method,o.checkout_url,o.created_at,o.subscription_id,COALESCE(p.name, CASE WHEN json_valid(o.snapshot) THEN json_extract(o.snapshot, '$.plan.name') END) AS plan_name,
         (SELECT s.sub_token FROM subscriptions s WHERE s.id=o.subscription_id) AS sub_token,
         (SELECT a.alias FROM portal_access a WHERE a.subscription_id=o.subscription_id) AS portal_alias
         FROM orders o LEFT JOIN plans p ON p.id=o.plan_id WHERE o.telegram_id=? ORDER BY o.created_at DESC LIMIT 30`,
      u.telegram_id,
    ),
    rows(
      e,
      `SELECT t.*,(SELECT body FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_body,(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id=t.id) AS msg_count FROM tickets t WHERE t.telegram_id=? ORDER BY t.id DESC LIMIT 20`,
      u.telegram_id,
    ),
    rows(
      e,
      "SELECT kind,amount,created_at FROM transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT 25",
      u.telegram_id,
    ),
    paymentMethods(e, s),
    one(e, "SELECT 1 AS ok FROM orders WHERE telegram_id=? AND kind='trial' LIMIT 1", u.telegram_id),
  ]);
  const card =
    on(s, "card_to_card_enabled") && s.card_number
      ? {
          card_number: s.card_number.replace(/\D/g, "").replace(/(.{4})/g, "$1 ").trim(),
          card_raw: s.card_number.replace(/\D/g, ""),
          card_bank: s.card_bank_name,
          card_holder: s.card_holder,
          card_note: s.after_buy_text,
          card: [s.after_buy_text, s.card_number, s.card_bank_name, s.card_holder]
            .filter(Boolean)
            .join("\n"),
        }
      : null;
  return c.json({
    user: u,
    store: s.store_name,
    welcome: s.welcome_text,
    contact: s.contact_text,
    guide: s.buy_text,
    notice: s.dsub_notice,
    theme: s.miniapp_theme || "clean-light",
    terms: on(s, "terms_enabled") ? s.terms_text : "",
    base: base(e),
    subscription_base: subscriptionBase(e),
    min: +s.min_amount_wallet_topup,
    methods,
    card,
    buy: on(s, "buy_enabled"),
    wallet: on(s, "wallet_enabled"),
    trialEnabled: on(s, "test_enabled"),
    trialUsed: !!trialRow,
    support: on(s, "support_ticket_new_enabled"),
    categories,
    plans,
    services,
    orders,
    tickets,
    transactions,
  });
});
app.get("/api/miniapp/services/:id", async (c) => {
  const e = c.env,
    u = c.get("user"),
    id = field(c.req.param("id"));
  const sub = await service(e, id);
  check(sub.telegram_id === u.telegram_id, "auth", 403);
  const plan = await required<{
    name: string;
    price: number;
    volume_gb: number;
    duration_days: number;
    plan_active: number;
  }>(
    e,
    "SELECT p.name,p.price,p.volume_gb,p.duration_days,(p.enabled AND c.enabled AND p.deleted_at IS NULL AND c.deleted_at IS NULL) AS plan_active FROM plans p JOIN categories c ON c.id=p.category_id WHERE p.id=?",
    sub.plan_id,
  );
  const ls = await links(e, id);
  const pooled = sub.quota_bytes !== null;
  const details = await Promise.all(
    ls.map(async (l) => {
      const stats = await usage(e, l).catch(() => undefined);
      let addresses: Record<string, string> = {};
      let dns_entries: ReturnType<typeof endpointEntries> = [];
      if (l.kind === "dn3-ui") {
        const p = await provider(e, l.panel_id).catch(() => null);
        if (p?.kind === "dn3-ui") {
          const meta = await dnsMeta(e, l.panel_id, p).catch(() => null);
          if (meta) {
            addresses = endpoints(meta.settings, p.publicEndpoints);
            dns_entries = endpointEntries(meta.settings, p.publicEndpoints, u.lang);
          }
        }
      }
      const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
      const used =
        stats
          ? l.kind === "dn3-ui" || pooled
            ? metered(l, stats.up + stats.down)
            : stats.up + stats.down
          : l.metered_bytes;
      return {
        id: l.id,
        kind: l.kind,
        status: stats?.status || l.status,
        used,
        up: stats?.up ?? 0,
        down: stats?.down ?? l.counter_bytes,
        total: stats?.total ?? Math.round(l.volume_gb * unit),
        unit,
        expiry: stats?.expiry ?? l.expires_at,
        ip: l.client_ip,
        ip_expires_at: l.ip_expires_at,
        duration_days: l.duration_days,
        addresses,
        dns_entries,
      };
    }),
  );
  const shared = pooled
    ? sharedUsage(
        sub.quota_bytes!,
        ls.map((l, i) => ({
          l,
          stats: {
            up: details[i].up,
            down: details[i].down,
            total: details[i].total,
            expiry: details[i].expiry,
            status: details[i].status,
          },
        })),
      )
    : null;
  return c.json({
    id: sub.id,
    name: plan.name,
    user_limit: sub.user_limit,
    price: plan.price,
    status: sub.status,
    trial: !!sub.trial,
    renewable: !sub.trial && Boolean(plan.plan_active),
    url: sub.user_limit && !details.some(l => l.kind === "3x-ui")
      ? subscriptionUrls(e, sub.sub_token).page
      : subscriptionUrls(e, sub.sub_token).raw,
    portal_url: (sub.status !== "processing" && (await shortPortal(e, sub.id))?.url) || subscriptionUrls(e, sub.sub_token).page,
    shared,
    links: details,
  });
});
app.post("/api/miniapp/language", async (c) => {
  const { code } = await c.req.json<{ code: string }>();
  check((await locale(c.env, code)).code === code);
  await run(
    c.env,
    "UPDATE users SET lang=? WHERE telegram_id=?",
    code,
    c.get("user").telegram_id,
  );
  return c.json({ ok: true });
});
app.post("/api/miniapp/orders", async (c) => {
  const e = c.env,
    o = await checkout(
      e,
      c.get("user").telegram_id,
      await c.req.json<Intent>(),
    );
  if (["fulfilled", "failed"].includes(o.status))
    c.executionCtx.waitUntil(notifyOrder(e, o).catch(() => undefined));
  return c.json(await summary(e, o, await settings(e, true)));
});
app.post("/api/miniapp/receipt", async (c) => {
  const ct = c.req.header("Content-Type") || "";
  const uid = c.get("user").telegram_id;
  if (ct.includes("multipart/form-data")) {
    const fd = await c.req.formData();
    const id = field(String(fd.get("id") || ""));
    const text = String(fd.get("text") || "").trim().slice(0, 750);
    const file = fd.get("photo");
    let photoId: string | undefined;
    if (file instanceof Blob && file.size > 0) {
      check(file.size <= 5 * 1024 * 1024, "large", 413);
      check(file.type.startsWith("image/"), "invalid");
      const orderRow = await required<{ amount: number }>(
        c.env,
        "SELECT amount FROM orders WHERE id=? AND telegram_id=? AND method='card' AND status='pending'",
        id,
        uid,
      );
      const up = await sendPhotoUpload(
        c.env,
        c.env.OWNER_ID,
        file,
        `💳 <b>رسید جدید (مینی‌اپ)</b>\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n🆔 سفارش: <code>${id}</code>\n👤 کاربر: <code>${uid}</code>\n💰 ${orderRow.amount.toLocaleString("fa")} تومان${text ? "\n\n" + text : ""}`,
        [
          [
            btn("✅ تأیید", "approve:" + id, "success"),
            btn("❌ رد", "reject:" + id, "danger"),
          ],
          [
            btn("👤 کاربر", "usr:" + uid),
            btn("🚫 مسدود", "ban:" + uid + ":1", "danger"),
          ],
        ],
      );
      photoId = up.file_id;
      return c.json(await receipt(c.env, uid, id, text, photoId, false));
    }
    return c.json(await receipt(c.env, uid, id, text));
  }
  const body = await c.req.json<{ id: string; text: string }>();
  return c.json(
    await receipt(c.env, uid, field(body.id), field(body.text, 750)),
  );
});
app.post("/api/miniapp/tickets/:id/close", async (c) => {
  check(
    await setTicketStatus(
      c.env,
      integer(c.req.param("id")),
      "closed",
      c.get("user").telegram_id,
    ),
    "missing",
    404,
  );
  return c.json({ ok: true });
});
app.post("/api/miniapp/tickets/:id/reopen", async (c) => {
  check(
    await setTicketStatus(
      c.env,
      integer(c.req.param("id")),
      "open",
      c.get("user").telegram_id,
    ),
    "missing",
    404,
  );
  return c.json({ ok: true });
});
app.get("/api/miniapp/tickets/:id", async (c) =>
  c.json(
    await messages(
      c.env,
      integer(c.req.param("id")),
      c.get("user").telegram_id,
    ),
  ),
);
app.post("/api/miniapp/tickets", async (c) => {
  const d = await c.req.json<{ id?: number; body: string }>();
  if (!d.id)
    check(on(await settings(c.env), "support_ticket_new_enabled"), "disabled");
  return c.json(
    await ticket(c.env, c.get("user").telegram_id, d.id || 0, d.body),
  );
});
export default {
  fetch: app.fetch,
  scheduled(ctrl: ScheduledController, e: Env, ctx: ExecutionContext) {
    if (ctrl.cron === "* * * * *") {
      ctx.waitUntil(expireIpLeases(e, ctrl.scheduledTime));
      ctx.waitUntil(pollQuotas(e, ctrl.scheduledTime));
      if (Math.floor(ctrl.scheduledTime / 60000) % 5 === 0) ctx.waitUntil(syncCommandMenus(e));
    } else ctx.waitUntil(scheduled(e, ctrl.scheduledTime));
  },
};
