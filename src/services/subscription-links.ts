import {
  one,
  Problem,
  query,
  rows,
  run,
  type Env,
  type Link,
  type Target,
} from "../core";

const clientAlphabet = "abcdefghijkmnpqrstuvwxyz23456789";

export async function newClientName(
  e: Env,
  target: Pick<Target, "kind" | "panel_id">,
) {
  // DNS activation uses the name to identify an existing client.
  if (target.kind === "dn3-ui")
    return "u" + crypto.randomUUID().replaceAll("-", "").slice(0, 22);

  for (let attempt = 0; attempt < 5; attempt++) {
    const name = Array.from(
      crypto.getRandomValues(new Uint8Array(5)),
      (byte) => clientAlphabet[byte % clientAlphabet.length],
    ).join("");
    const taken = await one(
      e,
      `SELECT 1 FROM subscription_links WHERE panel_id=? AND external_client_id=?
       UNION ALL
       SELECT 1 FROM subscription_links WHERE panel_id=? AND status='processing' AND client_name=?
       LIMIT 1`,
      target.panel_id,
      name,
      target.panel_id,
      name,
    );
    if (!taken) return name;
  }
  throw new Problem("conflict", 409);
}

export const links = (e: Env, id: string, includeDeleted = false) =>
  rows<Link>(
    e,
    includeDeleted
      ? `SELECT l.*,p.kind FROM subscription_links l JOIN panels p ON p.id=l.panel_id
         WHERE l.subscription_id=? ORDER BY l.id`
      : `SELECT l.*,p.kind,
           (SELECT COALESCE(SUM(x.metered_bytes),0) FROM subscription_links x
            WHERE x.subscription_id=l.subscription_id AND x.status='deleted') AS retired_bytes
         FROM subscription_links l JOIN panels p ON p.id=l.panel_id
         WHERE l.subscription_id=? AND l.status!='deleted' ORDER BY l.id LIMIT 4`,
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

export const resetRetiredMeters = (e: Env, sid: string) =>
  query(
    e,
    "UPDATE subscription_links SET metered_bytes=0,counter_bytes=0 WHERE subscription_id=? AND status='deleted'",
    sid,
  );
