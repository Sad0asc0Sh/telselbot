import {
  audit,
  check,
  one,
  query,
  random,
  required,
  run,
  type Env,
  type Plan,
} from "../core";
import { provider } from "../providers";
import { reconcileQuota } from "./quota";
import { links, lockLinks, unlockLinks } from "./subscription-links";
export { links, lockLinks, unlockLinks };

type SubscriptionSummary = Pick<
  Plan,
  "name" | "price" | "volume_gb" | "duration_days" | "trial" | "enabled"
> & { id: string; telegram_id: number };

export function subscriptionSummary(
  e: Env,
  uid: number,
  id: string,
  manage = false,
) {
  return one<SubscriptionSummary>(
    e,
    `SELECT s.id, p.name, p.price, p.volume_gb, p.duration_days, s.telegram_id,
            (p.trial=1 OR o.kind='trial') AS trial, (p.enabled AND c.enabled AND p.deleted_at IS NULL AND c.deleted_at IS NULL) AS enabled
       FROM subscriptions s JOIN orders o ON o.id=s.order_id
       JOIN plans p ON p.id=s.plan_id JOIN categories c ON c.id=p.category_id
      WHERE s.id=? AND (s.telegram_id=? OR ?=1) AND s.status NOT IN ('deleted','processing')`,
    id,
    uid,
    Number(manage),
  );
}

export async function revokeServiceAccess(
  e: Env,
  sid: string,
  actor: string,
  admin = false,
) {
  const sub = await required<{ id: string; status: string; trial: number }>(
    e,
    `SELECT s.id,s.status,(p.trial=1 OR o.kind='trial') AS trial
       FROM subscriptions s JOIN orders o ON o.id=s.order_id JOIN plans p ON p.id=s.plan_id
      WHERE s.id=?`,
    sid,
  );
  check(admin || !sub.trial, "disabled");
  check(!["deleted", "processing"].includes(sub.status), "conflict", 409);
  check(
    !(await one(
      e,
      "SELECT id FROM orders WHERE subscription_id=? AND status IN ('processing','paid','failed') LIMIT 1",
      sid,
    )),
    "busy",
    409,
  );
  check(await lockLinks(e, sid), "busy", 409);
  try {
    const ls = await links(e, sid);
    const updates: D1PreparedStatement[] = [];
    for (const l of ls) {
      if (l.kind !== "3x-ui" || !l.external_client_id || l.status === "deleted")
        continue;
      const p = await provider(e, l.panel_id, true);
      check(p.kind === "3x-ui");
      const next = await p.revokeCredentials(l.external_client_id);
      updates.push(
        query(
          e,
          "UPDATE subscription_links SET sub_id=? WHERE id=?",
          next.subId,
          l.id,
        ),
      );
    }
    const token = random(32);
    await e.DB.batch([
      ...updates,
      query(e, "UPDATE subscriptions SET sub_token=? WHERE id=?", token, sid),
      query(e, "DELETE FROM subscription_devices WHERE subscription_id=?", sid),
      query(e, "DELETE FROM portal_sessions WHERE subscription_id=?", sid),
      query(e, "DELETE FROM portal_pairings WHERE subscription_id=?", sid),
      query(
        e,
        "UPDATE portal_access SET session_hash=NULL,session_until=0 WHERE subscription_id=?",
        sid,
      ),
    ]);
    await audit(e, actor, "revoke:" + sid);
    return { sub_token: token };
  } finally {
    await unlockLinks(e, sid);
  }
}

export async function toggleServiceEnabled(
  e: Env,
  sid: string,
  enable: boolean,
  actor: string,
  admin = false,
) {
  const sub = await required<{ id: string; status: string; trial: number }>(
    e,
    `SELECT s.id,s.status,(p.trial=1 OR o.kind='trial') AS trial
       FROM subscriptions s JOIN orders o ON o.id=s.order_id JOIN plans p ON p.id=s.plan_id
      WHERE s.id=?`,
    sid,
  );
  check(admin || !sub.trial, "disabled");
  check(
    sub.status === "active" ||
      (admin && !["deleted", "processing"].includes(sub.status)),
    "conflict",
    409,
  );
  check(await lockLinks(e, sid), "busy", 409);
  try {
    const ls = await links(e, sid);
    const { quota_bytes: cap } = await required<{ quota_bytes: number | null }>(
      e,
      "SELECT quota_bytes FROM subscriptions WHERE id=?",
      sid,
    );
    if (cap) {
      check(
        !(await one(
          e,
          "SELECT 1 FROM orders WHERE subscription_id=? AND kind='renew' AND status IN ('processing','failed')",
          sid,
        )),
        "busy",
        409,
      );
    }
    const targets = ls.filter(
      (l) =>
        l.external_client_id &&
        l.status === "active" &&
        (!enable || !l.quota_paused || !!cap) &&
        (!enable || !l.ip_expires_at || l.ip_expires_at > Date.now()) &&
        (!enable || l.expires_at <= 0 || l.expires_at > Date.now()),
    );
    check(targets.length, "conflict", 409);
    if (cap && enable) {
      // A sibling may have borrowed the disabled link's entire allowance.
      const remaining = await reconcileQuota(e, sid, cap, Date.now(), {
        resume: true,
      });
      check(remaining, "quotaExhausted", 409);
    } else {
      for (const l of targets) {
        const p = await provider(e, l.panel_id, true);
        await p.setEnabled(l.external_client_id!, enable);
      }
      if (cap)
        await run(
          e,
          "UPDATE subscription_links SET quota_paused=0 WHERE subscription_id=?",
          sid,
        );
    }
    await audit(e, actor, (enable ? "enable:" : "disable:") + sid);
    return { enabled: enable };
  } finally {
    await unlockLinks(e, sid);
  }
}
