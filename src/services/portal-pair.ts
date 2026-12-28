import {
  check,
  equal,
  hex,
  hmac,
  one,
  query,
  random,
  rate,
  run,
  type Env,
} from "../core";
import { leaseMs } from "./device-access";

const idPattern = /^[A-Za-z0-9_-]{24}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
export const pairTtl = 5 * 60_000;
const displayCode = () => {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  return String(value[0] % 10_000).padStart(4, "0");
};
const hash = async (e: Env, id: string, secret: string) =>
  hex(await hmac(e.ENCRYPTION_KEY, "portal:pair:" + id + ":" + secret));

export async function startPair(e: Env, id: string, limit = 0) {
  const now = Date.now();
  if (
    await one(
      e,
      "SELECT id FROM portal_pairings WHERE subscription_id=? AND expires_at>? AND redeemed_by IS NULL",
      id,
      now,
    )
  )
    return null;
  await rate(e, "portal:pair-start:" + id, Math.max(6, limit * 2), 1800);
  const challenge = random(18),
    browserSecret = random(32);
  const prior = await one<{ display_code: string }>(
    e,
    "SELECT display_code FROM portal_pairings WHERE subscription_id=? ORDER BY expires_at DESC LIMIT 1",
    id,
  );
  let code = displayCode();
  if (code === prior?.display_code)
    code = String((Number(code) + 1) % 10_000).padStart(4, "0");
  const changed = await run(
    e,
    `INSERT INTO portal_pairings(id,subscription_id,browser_hash,display_code,expires_at)
    SELECT ?,?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM portal_pairings WHERE subscription_id=? AND expires_at>? AND redeemed_by IS NULL
    )`,
    challenge,
    id,
    await hash(e, challenge, browserSecret),
    code,
    now + pairTtl,
    id,
    now,
  );
  return changed === 1 ? { challenge, browserSecret, code } : null;
}

const ownedSubscription = `EXISTS (
  SELECT 1 FROM subscriptions s JOIN users u ON u.telegram_id=s.telegram_id
  WHERE s.id=portal_pairings.subscription_id AND s.telegram_id=? AND u.banned=0
    AND s.status NOT IN ('deleted','processing')
)`;

const capacity = `EXISTS (
  SELECT 1 FROM subscriptions s WHERE s.id=portal_pairings.subscription_id
    AND (s.user_limit=0 OR s.user_limit>(
      SELECT COUNT(*) FROM portal_sessions ps WHERE ps.subscription_id=s.id AND ps.expires_at>?
    ))
)`;

export async function inspectPair(e: Env, challenge: string, uid: number) {
  check(idPattern.test(challenge), "missing", 404);
  return one<{
    display_code: string;
    user_limit: number;
    used: number;
    alias: string;
  }>(
    e,
    `SELECT display_code,s.user_limit,a.alias,
       (SELECT COUNT(*) FROM portal_sessions ps WHERE ps.subscription_id=s.id AND ps.expires_at>?) AS used
     FROM portal_pairings JOIN subscriptions s ON s.id=portal_pairings.subscription_id
     JOIN portal_access a ON a.subscription_id=s.id
     WHERE portal_pairings.id=? AND expires_at>? AND approved_at IS NULL AND redeemed_by IS NULL
       AND ${ownedSubscription}`,
    Date.now(),
    challenge,
    Date.now(),
    uid,
  );
}

export async function approvePair(e: Env, challenge: string, uid: number) {
  check(idPattern.test(challenge), "missing", 404);
  const now = Date.now();
  const [approved] = await e.DB.batch([
    query(
      e,
      `UPDATE portal_pairings SET approved_at=?
    WHERE id=? AND expires_at>? AND approved_at IS NULL AND redeemed_by IS NULL
      AND ${ownedSubscription} AND ${capacity}`,
      now,
      challenge,
      now,
      uid,
      now,
    ),
    query(
      e,
      `UPDATE portal_access SET session_hash=NULL, session_until=0
    WHERE subscription_id IN (SELECT id FROM subscriptions WHERE user_limit=0) AND subscription_id=(
      SELECT subscription_id FROM portal_pairings
      WHERE id=? AND approved_at=? AND redeemed_by IS NULL
        AND ${ownedSubscription}
    )`,
      challenge,
      now,
      uid,
    ),
  ]);
  return approved.meta.changes === 1;
}

export async function cancelPair(e: Env, challenge: string, uid: number) {
  check(idPattern.test(challenge), "missing", 404);
  return (
    (await run(
      e,
      `UPDATE portal_pairings SET expires_at=0
    WHERE id=? AND expires_at>? AND approved_at IS NULL AND redeemed_by IS NULL
      AND ${ownedSubscription}`,
      challenge,
      Date.now(),
      uid,
    )) === 1
  );
}

export async function redeemPair(
  e: Env,
  id: string,
  challenge: string,
  secret: string,
  session: string,
  sessionUntil: number,
  browserExpiry: number,
  network: string,
): Promise<"invalid" | "pending" | "ok"> {
  if (!idPattern.test(challenge) || !secretPattern.test(secret))
    return "invalid";
  const record = await one<{
    browser_hash: string;
    approved_at: number | null;
  }>(
    e,
    `SELECT browser_hash,approved_at FROM portal_pairings WHERE id=? AND subscription_id=?
      AND expires_at>? AND redeemed_by IS NULL`,
    challenge,
    id,
    Date.now(),
  );
  if (!record || !equal(record.browser_hash, await hash(e, challenge, secret)))
    return "invalid";
  if (record.approved_at === null) return "pending";
  const now = Date.now();
  const [consumed, loggedIn, added] = await e.DB.batch([
    query(
      e,
      `UPDATE portal_pairings SET redeemed_by=? WHERE id=? AND subscription_id=?
      AND browser_hash=? AND expires_at>? AND approved_at IS NOT NULL AND redeemed_by IS NULL
      AND ${capacity}`,
      session,
      challenge,
      id,
      record.browser_hash,
      now,
      now,
    ),
    query(
      e,
      `UPDATE portal_access SET session_hash=?, session_until=? WHERE subscription_id=?
      AND subscription_id IN (SELECT id FROM subscriptions WHERE user_limit=0)
      AND EXISTS(SELECT 1 FROM portal_pairings WHERE id=? AND subscription_id=? AND redeemed_by=?)`,
      session,
      sessionUntil,
      id,
      challenge,
      id,
      session,
    ),
    query(
      e,
      `INSERT INTO portal_sessions(subscription_id,session_hash,expires_at,ip_hash,ip_until)
      SELECT s.id,?,?,?,? FROM subscriptions s JOIN portal_pairings pp ON pp.subscription_id=s.id
      WHERE s.id=? AND s.user_limit>0 AND pp.id=? AND pp.redeemed_by=?`,
      session,
      browserExpiry,
      network,
      now + leaseMs,
      id,
      challenge,
      session,
    ),
  ]);
  return consumed.meta.changes === 1 &&
    (loggedIn.meta.changes === 1 || added.meta.changes === 1)
    ? "ok"
    : "invalid";
}
