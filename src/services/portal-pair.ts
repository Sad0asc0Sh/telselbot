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

export async function startPair(e: Env, id: string) {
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
  await rate(e, "portal:pair-start:" + id, 6, 1800);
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

export async function inspectPair(e: Env, challenge: string, uid: number) {
  check(idPattern.test(challenge), "missing", 404);
  return one<{ display_code: string }>(
    e,
    `SELECT display_code FROM portal_pairings
     WHERE id=? AND expires_at>? AND approved_at IS NULL AND redeemed_by IS NULL
       AND ${ownedSubscription}`,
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
      AND ${ownedSubscription}`,
      now,
      challenge,
      now,
      uid,
    ),
    query(
      e,
      `UPDATE portal_access SET session_hash=NULL, session_until=0
    WHERE subscription_id=(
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
  const [consumed, loggedIn] = await e.DB.batch([
    query(
      e,
      `UPDATE portal_pairings SET redeemed_by=? WHERE id=? AND subscription_id=?
      AND browser_hash=? AND expires_at>? AND approved_at IS NOT NULL AND redeemed_by IS NULL`,
      session,
      challenge,
      id,
      record.browser_hash,
      Date.now(),
    ),
    query(
      e,
      `UPDATE portal_access SET session_hash=?, session_until=? WHERE subscription_id=?
      AND EXISTS(SELECT 1 FROM portal_pairings WHERE id=? AND subscription_id=? AND redeemed_by=?)`,
      session,
      sessionUntil,
      id,
      challenge,
      id,
      session,
    ),
  ]);
  return consumed.meta.changes === 1 && loggedIn.meta.changes === 1
    ? "ok"
    : "invalid";
}
