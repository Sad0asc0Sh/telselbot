import { one, rows, run, type Env, type Link, type Plan } from "../core";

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
            (p.trial=1 OR o.kind='trial') AS trial, (p.enabled AND c.enabled) AS enabled
       FROM subscriptions s JOIN orders o ON o.id=s.order_id
       JOIN plans p ON p.id=s.plan_id JOIN categories c ON c.id=p.category_id
      WHERE s.id=? AND (s.telegram_id=? OR ?=1) AND s.status NOT IN ('deleted','processing')`,
    id,
    uid,
    Number(manage),
  );
}

export const links = (e: Env, id: string) =>
  rows<Link>(
    e,
    `SELECT l.*,p.kind FROM subscription_links l JOIN panels p ON p.id=l.panel_id
     WHERE l.subscription_id=? ORDER BY l.id LIMIT 4`,
    id,
  );

export async function lockLinks(e: Env, id: string) {
  const now = Date.now();
  return !!(await run(
    e,
    `UPDATE subscription_links SET locked_until=? WHERE subscription_id=?
     AND NOT EXISTS(SELECT 1 FROM subscription_links WHERE subscription_id=? AND locked_until>?)`,
    now + 120000,
    id,
    id,
    now,
  ));
}
export const unlockLinks = (e: Env, id: string) =>
  run(
    e,
    "UPDATE subscription_links SET locked_until=0 WHERE subscription_id=?",
    id,
  );
