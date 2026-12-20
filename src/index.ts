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
  Problem,
  required,
  rows,
  run,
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
import { pollQuotas } from "./services/quota";
import { dnsIp, portal } from "./portal";
import { adminRead, adminWrite } from "./services/admin";
import {
  backupFile,
  guarded,
  restoreFile,
  sendBackup,
} from "./services/backup";
import { scheduled } from "./services/cron";
import { messages, ticket } from "./services/tickets";
import { setup, telegram } from "./telegram/api";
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
  return new Response(JSON.stringify({ error: issue.code }), {
    status: issue.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
});
const smallBody = bodyLimit({
  maxSize: 128000,
  onError: () => {
    throw new Problem("large", 413);
  },
});
app.use("*", async (c, next) => {
  if (c.req.method === "POST" && c.req.path !== "/api/admin/restore")
    return smallBody(c, next);
  return next();
});
app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Robots-Tag", "noindex,nofollow");
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' https: data:; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
});
app.get("/s/:token", portal);
app.get("/sub/smart/:token", portal);
app.post("/s/:token/dns-ip", dnsIp);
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
app.get("/api/store", async (c) => {
  const s = await settings(c.env);
  return c.json({
    name: s.store_name,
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
    ),
  ),
);
app.post("/api/admin/:resource", async (c) =>
  c.json(
    (await adminWrite(
      c.env,
      c.req.param("resource"),
      await c.req.json<Record<string, unknown>>(),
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
  const [categories, plans, services, orders, tickets, transactions, methods] =
    await Promise.all([
      rows(
        e,
        `SELECT c.id,c.name FROM categories c WHERE c.enabled=1 AND EXISTS
        (SELECT 1 FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0) ORDER BY c.id LIMIT 100`,
      ),
      rows(
        e,
        "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE p.enabled=1 AND c.enabled=1 AND (p.trial=0 OR ?=1) LIMIT 150",
        +on(s, "test_enabled"),
      ),
      rows(
        e,
        `SELECT s.id,s.status,s.sub_token,p.name,p.price,(p.trial=1 OR o.kind='trial') AS trial FROM subscriptions s
         JOIN plans p ON p.id=s.plan_id JOIN orders o ON o.id=s.order_id WHERE s.telegram_id=? AND s.status!='deleted'
         ORDER BY s.created_at DESC LIMIT 30 OFFSET ?`,
        u.telegram_id,
        page * 30,
      ),
      rows(
        e,
        "SELECT id,status,amount,method,checkout_url FROM orders WHERE telegram_id=? ORDER BY created_at DESC LIMIT 20",
        u.telegram_id,
      ),
      rows(
        e,
        "SELECT * FROM tickets WHERE telegram_id=? ORDER BY id DESC LIMIT 20",
        u.telegram_id,
      ),
      rows(
        e,
        "SELECT kind,amount,created_at FROM transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT 20",
        u.telegram_id,
      ),
      paymentMethods(e, s),
    ]);
  return c.json({
    user: u,
    store: s.store_name,
    welcome: s.welcome_text,
    contact: s.contact_text,
    guide: s.buy_text,
    base: base(e),
    min: +s.min_amount_wallet_topup,
    methods,
    buy: on(s, "buy_enabled"),
    support: on(s, "support_ticket_new_enabled"),
    categories,
    plans,
    services,
    orders,
    tickets,
    transactions,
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
  const body = await c.req.json<{ id: string; text: string }>();
  return c.json(
    await receipt(
      c.env,
      c.get("user").telegram_id,
      field(body.id),
      field(body.text, 750),
    ),
  );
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
  check(on(await settings(c.env), "support_ticket_new_enabled"), "disabled");
  const d = await c.req.json<{ id?: number; body: string }>();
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
    } else ctx.waitUntil(scheduled(e, ctrl.scheduledTime));
  },
};
