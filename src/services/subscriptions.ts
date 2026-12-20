import { rows, run, type Env, type Link } from "../core";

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
