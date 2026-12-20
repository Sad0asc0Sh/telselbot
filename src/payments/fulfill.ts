import {
  check,
  DAY,
  Problem,
  query,
  required,
  rows,
  run,
  random,
  base,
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
import type { Quota } from "../providers/types";
import { refreshStatus } from "../services/dns";
import { send } from "../telegram/api";
import { locale } from "../i18n";
export interface Snapshot {
  plan: Plan;
  targets: Target[];
  mode: "incremental" | "full" | "carry";
}
export const service = (e: Env, id: string) =>
  required<Subscription>(e, "SELECT * FROM subscriptions WHERE id=?", id);
export const links = (e: Env, id: string) =>
  rows<Link>(
    e,
    `SELECT l.*,p.kind FROM subscription_links l JOIN panels p ON p.id=l.panel_id WHERE l.subscription_id=? ORDER BY l.id LIMIT 4`,
    id,
  );
async function initialize(e: Env, o: Order, s: Snapshot) {
  const { plan } = s,
    now = Date.now();
  const inserts = [
    query(
      e,
      `INSERT OR IGNORE INTO subscriptions VALUES(?,?,?,?,?,'processing',?)`,
      o.id,
      o.id,
      o.telegram_id,
      plan.id,
      random(32),
      now,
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
        "u" + crypto.randomUUID().replaceAll("-", "").slice(0, 22),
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
    if (!exists)
      await p.createClient({
        email: l.client_name,
        days: l.duration_days,
        gb: l.volume_gb,
        inboundIds,
        subId: l.sub_id,
        expiresAt: l.expires_at,
      });
    await run(
      e,
      `UPDATE subscription_links SET external_client_id=client_name,status='active' WHERE id=?`,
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
  const reset = s.mode !== "incremental";
  const done = query(
    e,
    `INSERT OR REPLACE INTO order_steps VALUES(?,?,'{}','done')`,
    o.id,
    l.id,
  );
  if (l.status === "pending_ip") {
    const gb =
      reset && s.mode !== "carry"
        ? s.plan.volume_gb
        : l.volume_gb + s.plan.volume_gb;
    await e.DB.batch([
      query(
        e,
        "UPDATE subscription_links SET duration_days=duration_days+?,volume_gb=? WHERE id=?",
        s.plan.duration_days,
        s.plan.volume_gb ? gb : 0,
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
  const q: Quota = step
    ? JSON.parse(step.payload)
    : await p.prepareRenewal(id, {
        days: s.plan.duration_days,
        gb: s.plan.volume_gb,
        resetUsage: reset,
        preserveRemaining: s.mode === "carry",
      });
  if (!step)
    await run(
      e,
      `INSERT INTO order_steps VALUES(?,?,?,'prepared')`,
      o.id,
      l.id,
      JSON.stringify(q),
    );
  if (step?.status !== "updated") {
    await p.applyRenewal(id, q);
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
      `UPDATE subscription_links SET status='active',expires_at=?,reminded_at=0,volume_gb=? WHERE id=?`,
      q.expiresAt,
      q.bytes / (p.kind === "3x-ui" ? 1024 ** 3 : 1e9),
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
  try {
    if (sid) {
      const s = JSON.parse(o.snapshot) as Snapshot;
      if (o.kind !== "renew") await initialize(e, o, s);
      if (o.kind === "renew") {
        const time = Date.now();
        held = !!(await run(
          e,
          `UPDATE subscription_links SET locked_until=? WHERE subscription_id=? AND NOT EXISTS(SELECT 1 FROM subscription_links WHERE subscription_id=? AND locked_until>?)`,
          time + 120000,
          sid,
          sid,
          time,
        ));
        check(held, "busy", 409);
      }
      const targets = await links(e, sid);
      check(targets.length === s.targets.length && targets.length <= 3);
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
    ]);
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
    if (held)
      await run(
        e,
        "UPDATE subscription_links SET locked_until=0 WHERE subscription_id=?",
        sid,
      );
  }
}
export async function notifyOrder(e: Env, o: Order) {
  const [s, u] = await Promise.all([
    settings(e),
    required<{ lang: string }>(
      e,
      "SELECT lang FROM users WHERE telegram_id=?",
      o.telegram_id,
    ),
  ]);
  const { t } = await locale(e, u.lang);
  let body = t[o.status] + " · " + o.id;
  if (o.status === "failed") {
    body = t.orderFailed + " · " + o.id;
    await send(e, e.OWNER_ID, body).catch(() => undefined);
  }
  if (o.status === "fulfilled" && o.subscription_id) {
    const { plan, targets } = JSON.parse(o.snapshot) as Snapshot;
    const sub = await service(e, o.subscription_id);
    const url = base(e) + "/s/" + sub.sub_token;
    const values: Record<string, string> = {
      url,
      name: plan.name,
      gb: String(plan.volume_gb),
      days: String(plan.duration_days),
    };
    const texts = [
      ...new Set(
        targets
          .map(
            (target) =>
              s["delivery_message_template_" + target.kind.replace("-", "")],
          )
          .filter(Boolean),
      ),
    ];
    const template = texts.join("\n") || s.delivery_message_template_default;
    body +=
      "\n" + template.replace(/\{(name|url|days|gb)\}/g, (_, k) => values[k]);
    if (!body.includes(url)) body += "\n" + url;
    if (targets.some((x) => x.kind === "dn3-ui")) body += "\n" + t.dnsHint;
  }
  return send(e, o.telegram_id, body);
}
