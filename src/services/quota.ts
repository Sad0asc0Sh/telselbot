import {
  check,
  query,
  one,
  rows,
  run,
  type Env,
  type Link,
  type Target,
} from "../core";
import { provider } from "../providers";
import { GiB } from "../providers/threexui";
import { GB, type DnsClient } from "../providers/dn3ui";
import { links, lockLinks, unlockLinks } from "./subscription-links";

export const bundled = (targets: Target[]) =>
  new Set(targets.map((t) => t.kind)).size === 2;
export const bundleBytes = (gb: number) =>
  gb ? Math.max(1, Math.round(gb * GiB)) : 0;

// Keep previously observed bytes when a panel resets or a DNS client is replaced.
export function metered(link: Link, counter?: number) {
  return (
    link.metered_bytes +
    (counter === undefined
      ? 0
      : counter >= link.counter_bytes
        ? counter - link.counter_bytes
        : counter)
  );
}

export const meterUpdate = (
  e: Env,
  l: Link,
  counter: number,
  detached = false,
) =>
  query(
    e,
    "UPDATE subscription_links SET metered_bytes=?,counter_bytes=? WHERE id=?",
    metered(l, counter),
    detached ? 0 : counter,
    l.id,
  );

export function byteShare(bytes: number, count: number, index: number) {
  return Math.floor(bytes / count) + Number(index < bytes % count);
}

interface Reading {
  link: Link;
  counter: number;
  used: number;
  current?: {
    limit: number;
    enabled: boolean;
    depleted?: boolean;
    fixed: boolean;
    apply: (bytes: number, enabled: boolean) => Promise<void>;
  };
}

async function read(e: Env, l: Link): Promise<Reading> {
  const id = l.external_client_id;
  if (!id || l.status === "deleted")
    return { link: l, counter: 0, used: l.metered_bytes };
  const p = await provider(e, l.panel_id, true);
  let counter: number, current: Reading["current"];
  if (p.kind === "3x-ui") {
    const [c, t] = await Promise.all([
      p.getClient(id),
      p.getClientTraffic(id, l.counter_bytes),
    ]);
    check(c.subId === l.sub_id, "conflict", 409);
    counter = t.up + t.down;
    current = {
      limit: c.totalGB,
      enabled: c.enable,
      // 3X-UI switches enable off when traffic reaches the native cap.
      // Require matching limits and an unexpired account before reviving it.
      depleted:
        !c.enable &&
        t.enable === false &&
        c.totalGB > 0 &&
        t.total === c.totalGB &&
        counter >= c.totalGB &&
        (c.expiryTime <= 0 || c.expiryTime > Date.now()) &&
        (t.expiryTime <= 0 || t.expiryTime > Date.now()),
      fixed: !(
        c.reset ||
        c.resetDay ||
        c.resetWeekday ||
        (c.trafficReset && c.trafficReset !== "never")
      ),
      apply: (bytes, enabled) => p.setQuota(id, bytes, enabled, c),
    };
  } else {
    const c = await p.getClient(id);
    check(c.name === l.client_name && String(c.id) === id, "conflict", 409);
    counter = c.used_bytes;
    current = {
      limit: Math.round(c.limit_gb * GB),
      enabled: c.enabled,
      fixed: c.speed_mbps === 0 && c.reset === "never",
      apply: (bytes, enabled) => p.setQuota(id, bytes, enabled, c),
    };
  }
  check(
    Number.isSafeInteger(counter) &&
      counter >= 0 &&
      Number.isSafeInteger(current.limit) &&
      current.limit >= 0 &&
      typeof current.enabled === "boolean",
    "upstream",
    502,
  );
  return { link: l, counter, used: metered(l, counter), current };
}

export async function measureQuota(e: Env, targets: Link[]) {
  // Preserve healthy counters on a partial outage, but never transfer bytes
  // or calculate a renewal from an incomplete set of readings.
  const results = await Promise.allSettled(targets.map((l) => read(e, l)));
  const readings = results.flatMap((r) =>
    r.status === "fulfilled" ? [r.value] : [],
  );
  const writes = readings
    .filter(
      (r) =>
        r.current &&
        (r.counter !== r.link.counter_bytes || r.used !== r.link.metered_bytes),
    )
    .map((r) => meterUpdate(e, r.link, r.counter));
  if (writes.length) await e.DB.batch(writes);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  return readings;
}

function active(l: Link, now: number) {
  return (
    l.status === "active" &&
    (l.expires_at <= 0 || l.expires_at > now) &&
    (!l.ip_expires_at || l.ip_expires_at > now)
  );
}

// A live, fixed DNS allocation can move to another address without borrowing
// a single byte from a sibling. Never use it to resume or expand an allocation.
export async function reusableDnsLimit(
  e: Env,
  l: Link,
  c: DnsClient,
  cap: number,
  now: number,
) {
  const limit = Math.round(c.limit_gb * GB);
  if (
    !l.external_client_id ||
    !l.client_ip ||
    c.ips.length !== 1 ||
    c.ips[0] !== l.client_ip ||
    !active(l, now) ||
    l.quota_paused ||
    !c.enabled ||
    c.blocked ||
    c.throttled ||
    c.reset !== "never" ||
    c.speed_mbps !== 0 ||
    !Number.isSafeInteger(limit) ||
    c.used_bytes < l.counter_bytes ||
    limit <= c.used_bytes
  )
    return null;
  const other = await one<{ used: number }>(
    e,
    "SELECT COALESCE(SUM(metered_bytes),0) AS used FROM subscription_links WHERE subscription_id=? AND id!=?",
    l.subscription_id,
    l.id,
  );
  return other && other.used + l.metered_bytes - l.counter_bytes + limit <= cap
    ? limit
    : null;
}

// Deleting an expired link does not refund bytes spent in this billing cycle.
export function measuredTotal(readings: Reading[]) {
  return readings.reduce(
    (sum, r) => sum + r.used,
    readings[0]?.link.retired_bytes ?? 0,
  );
}

interface AllocationOptions {
  activating?: number;
  periodic?: boolean;
  resume?: boolean;
}

function allocations(
  readings: Reading[],
  cap: number,
  now: number,
  { activating, periodic, resume }: AllocationOptions,
) {
  const remaining = Math.max(0, cap - measuredTotal(readings));
  const running = readings.some(
    ({ link, current }) =>
      active(link, now) && (current?.enabled || link.quota_paused),
  );
  const eligible = readings.filter(
    ({ link, current }) =>
      link.id === activating ||
      (active(link, now) &&
        current &&
        (resume ||
          current.enabled ||
          link.quota_paused ||
          (running && current.depleted && current.fixed))),
  );
  const allowances = new Map(
    eligible.map((r, i) => [
      r.link.id,
      byteShare(remaining, eligible.length, i),
    ]),
  );
  // Only defer a small *transfer* between healthy, already capped clients.
  // The total outstanding allowance must still match the shared budget exactly.
  // Any pause, expiry, reset, exhausted share or changed total forces a rebalance.
  if (
    periodic &&
    remaining > 0 &&
    eligible.length === readings.length &&
    readings.every(({ link, current, counter }) => {
      const share = allowances.get(link.id)!;
      return (
        current?.fixed &&
        current.enabled &&
        !link.quota_paused &&
        current.limit > counter &&
        counter >= link.counter_bytes &&
        Math.abs(current.limit - counter - share) <=
          Math.min(16 * 1024 ** 2, share / 10)
      );
    }) &&
    readings.reduce((n, r) => n + r.current!.limit - r.counter, 0) === remaining
  ) {
    return { remaining, allowances, changes: [] };
  }
  const changes = readings.flatMap((r) => {
    const { link, current, counter } = r;
    if (!current) return [];
    const allowance = allowances.get(link.id) || 0;
    const enabled = allowance > 0;
    const bytes = Math.max(1, counter + allowance);
    const paused = Number(!enabled && allowances.has(link.id));
    const adjusting =
      bytes !== current.limit || enabled !== current.enabled || !current.fixed;
    const reducing =
      !enabled ||
      ((current.limit === 0 || bytes <= current.limit) && current.enabled);
    if (link.id === activating && (!current.enabled || !reducing)) return [];
    if (
      (!allowances.has(link.id) && !current.enabled) ||
      (!adjusting && paused === link.quota_paused)
    )
      return [];
    return [
      {
        id: link.id,
        bytes,
        enabled,
        reducing,
        adjusting,
        async apply(e: Env) {
          if (paused && paused !== link.quota_paused)
            await run(
              e,
              "UPDATE subscription_links SET quota_paused=1 WHERE id=?",
              link.id,
            );
          if (adjusting) await current.apply(bytes, enabled);
          if (!paused && link.quota_paused)
            await run(
              e,
              "UPDATE subscription_links SET quota_paused=? WHERE id=?",
              paused,
              link.id,
            );
        },
      },
    ];
  });
  return { remaining, allowances, changes };
}

// The caller holds the subscription lock. Reduce existing ceilings before
// releasing any of the resulting allowance to a sibling or a new DNS IP.
export async function reconcileQuota(
  e: Env,
  id: string,
  cap: number,
  now: number,
  options: AllocationOptions = {},
) {
  const { activating } = options;
  let readings = await measureQuota(e, await links(e, id));
  let plan = allocations(readings, cap, now, options);
  async function apply(reducing: boolean) {
    const out = await Promise.allSettled(
      plan.changes
        .filter((c) => c.reducing === reducing)
        .map((c) => c.apply(e)),
    );
    check(
      out.every((r) => r.status === "fulfilled"),
      "upstream",
      502,
    );
  }
  for (let pass = 0; pass < 2; pass++) {
    await apply(true);
    const donors = plan.changes.filter((c) => c.reducing && c.adjusting);
    if (
      !donors.length ||
      (activating === undefined && !plan.changes.some((c) => !c.reducing))
    )
      break;
    // A successful HTTP reply does not prove the smaller limit took effect.
    const observed = await measureQuota(e, await links(e, id));
    for (const donor of donors) {
      const actual = observed.find((r) => r.link.id === donor.id)?.current;
      check(
        actual &&
          (!actual.enabled ||
            (donor.enabled && actual.fixed && actual.limit === donor.bytes)),
        "upstream",
        502,
      );
    }
    if (!pass) {
      readings = observed;
      plan = allocations(readings, cap, now, { ...options, periodic: false });
    } else {
      // Do not keep chasing a moving split. Check the absolute ceilings against
      // the latest counters, including a possible overshoot during the last PUT.
      const outstanding = observed.reduce((sum, r, i) => {
        const share = plan.allowances.get(r.link.id) ?? 0;
        const target = readings[i].counter + share;
        return sum + (share ? Math.max(0, target - r.counter) : 0);
      }, 0);
      check(measuredTotal(observed) + outstanding <= cap, "upstream", 502);
    }
  }
  await apply(false);
  if (activating !== undefined) {
    const amount = plan.allowances.get(activating) || 0;
    check(amount, "quotaExhausted", 409);
    return (
      (readings.find((r) => r.link.id === activating)?.counter ?? 0) + amount
    );
  }
  return plan.remaining;
}

export async function pollQuotas(e: Env, now: number) {
  const batch = await rows<{ id: string; quota_bytes: number }>(
    e,
    `SELECT id,quota_bytes FROM subscriptions s WHERE s.quota_bytes>0 AND s.status='active'
     AND s.quota_checked_at<? AND NOT EXISTS (SELECT 1 FROM subscription_links l
       WHERE l.subscription_id=s.id AND l.locked_until>?)
     AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.subscription_id=s.id
       AND o.kind='renew' AND o.status IN ('processing','failed'))
     ORDER BY s.quota_checked_at,s.id LIMIT 2`,
    now - 45000,
    Date.now(),
  );
  for (const s of batch) {
    if (!(await lockLinks(e, s.id))) continue;
    try {
      // Re-read after locking. A renewal may have changed the allowance.
      const current = await one<{ quota_bytes: number }>(
        e,
        `UPDATE subscriptions SET quota_checked_at=? WHERE id=? AND status='active'
         AND NOT EXISTS (SELECT 1 FROM orders WHERE subscription_id=subscriptions.id
           AND kind='renew' AND status IN ('processing','failed')) RETURNING quota_bytes`,
        now,
        s.id,
      );
      if (current?.quota_bytes)
        await reconcileQuota(e, s.id, current.quota_bytes, now, {
          periodic: true,
        });
    } catch {
      console.warn(
        "shared-quota: reconciliation failed, retained last confirmed counters",
      );
    } finally {
      await unlockLinks(e, s.id);
    }
  }
}
