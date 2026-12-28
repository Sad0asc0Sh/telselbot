import {
  check,
  DAY,
  one,
  Problem,
  query,
  required,
  rows,
  run,
  type Env,
  type Link,
  type Subscription,
} from "../core";
import { provider } from "../providers";
import {
  ipAddress,
  tunnelIPv4,
  iso,
  dnsDate,
  dnsPanelEnd,
  GB,
  type DnsClient,
  type Dn3UI,
} from "../providers/dn3ui";
import {
  metered,
  meterUpdate,
  reconcileQuota,
  reusableDnsLimit,
} from "./quota";
import { PanelError } from "../providers/types";
import { expirePortalSessions } from "./portal-access";
import { lockLinks, unlockLinks } from "./subscriptions";
export const ipHours = [1, 6, 24, 168];
const reclaimable = (c: DnsClient) =>
  !c.enabled || (c.blocked && c.expires && c.expires < iso(Date.now()));
const leaseEnded = (l: Link, now: number) =>
  (l.ip_expires_at > 0 && l.ip_expires_at <= now) ||
  (l.expires_at > 0 && l.expires_at <= now);

export const dnsLimitReached = (c: DnsClient) =>
  c.limit_gb > 0 &&
  c.speed_mbps === 0 &&
  c.used_bytes >= Math.round(c.limit_gb * GB);

// Only a pre-write lock conflict is safe for the browser to retry automatically.
function requireLock(held: boolean | number) {
  if (!held) throw new Problem("busy", 409, 1);
}

type DnsRules = Pick<
  DnsClient,
  "ips" | "enabled" | "limit_gb" | "expires" | "speed_mbps" | "reset"
>;
function sameRules(c: DnsClient, rules: DnsRules) {
  return (
    c.ips?.length === 1 &&
    c.ips[0] === rules.ips[0] &&
    c.enabled === rules.enabled &&
    c.expires === rules.expires &&
    c.speed_mbps === rules.speed_mbps &&
    c.reset === rules.reset &&
    Math.round(c.limit_gb * GB) === Math.round(rules.limit_gb * GB)
  );
}

async function saveDnsClient(
  p: Dn3UI,
  own: DnsClient | undefined,
  name: string,
  groups: number[],
  rules: DnsRules,
) {
  try {
    return own
      ? await p.updateClient(String(own.id), rules, own)
      : await p.createClient({
          ...rules,
          name,
          all_groups: !groups.length,
          groups,
        });
  } catch (err) {
    // A timeout or broken response can follow a committed mutation. Read back
    // the exact desired state under the same locks. Never replay the write.
    if (err instanceof PanelError && err.http > 0 && err.http < 500) throw err;
    if (err instanceof Problem && !["upstream", "large"].includes(err.code))
      throw err;
    const candidates = await (
      own
        ? p.getClient(String(own.id)).then((c) => [c])
        : p.listClients().then((cs) => cs.filter((c) => c.name === name))
    ).catch(() => []);
    const c = candidates[0];
    if (
      candidates.length !== 1 ||
      !c ||
      c.name !== name ||
      (own && c.id !== own.id) ||
      !sameRules(c, rules) ||
      (!own &&
        (c.all_groups !== !groups.length ||
          (groups.length &&
            (!c.groups ||
              c.groups.length !== groups.length ||
              !groups.every((g) => c.groups.includes(g))))))
    )
      throw err;
    return c;
  }
}
export const refreshStatus = (e: Env, id: string) =>
  query(
    e,
    `UPDATE subscriptions SET status=COALESCE((SELECT status FROM subscription_links WHERE subscription_id=? ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'pending_ip' THEN 2 WHEN 'processing' THEN 3 WHEN 'expired' THEN 4 ELSE 5 END LIMIT 1),'deleted') WHERE id=?`,
    id,
    id,
  );
async function reclaim(
  e: Env,
  p: Dn3UI,
  panel: number,
  c: DnsClient,
  ip: string,
) {
  const old = await one<Link>(
    e,
    `UPDATE subscription_links SET locked_until=? WHERE panel_id=? AND external_client_id=? AND client_name=? AND client_ip=? AND locked_until<? RETURNING *`,
    Date.now() + 60000,
    panel,
    String(c.id),
    c.name,
    ip,
    Date.now(),
  );
  check(old, "ipConflict", 409);
  try {
    const current = await p.getClient(String(c.id));
    check(
      current.id === c.id &&
        current.name === old.client_name &&
        current.ips.includes(ip) &&
        (reclaimable(current) || leaseEnded(old, Date.now())),
      "ipConflict",
      409,
    );
    const other = current.ips.filter((s) => s !== ip);
    if (other.length)
      await p.updateClient(String(c.id), { ips: other }, current);
    else await p.deleteClient(String(c.id));
    const now = Date.now();
    const canRegisterAgain =
      (old.quota_paused ||
        (old.ip_expires_at > 0 && old.ip_expires_at <= now)) &&
      (!old.expires_at || old.expires_at > now);
    await e.DB.batch([
      meterUpdate(e, old, current.used_bytes, !other.length),
      other.length
        ? query(
            e,
            "UPDATE subscription_links SET client_ip=NULL WHERE id=?",
            old.id,
          )
        : query(
            e,
            "UPDATE subscription_links SET client_ip=NULL,external_client_id=NULL,status=?,quota_paused=0 WHERE id=?",
            canRegisterAgain ? "pending_ip" : "deleted",
            old.id,
          ),
      refreshStatus(e, old.subscription_id),
      ...expirePortalSessions(e, old.subscription_id),
    ]);
  } finally {
    await run(
      e,
      "UPDATE subscription_links SET locked_until=0 WHERE id=?",
      old.id,
    );
  }
}
export async function activate(
  e: Env,
  sub: string,
  id: number,
  rawIP: string,
  hours = 0,
  trustedIngress = false,
  portal?: { admit: () => Promise<void>; mark: (stage: string) => void },
) {
  const ip = ipAddress(rawIP);
  check(hours === 0 || ipHours.includes(hours), "badLease");
  // Reject unknown links before claiming the write lock for the entire bundle.
  const sql = `SELECT l.*, p.dns_endpoints AS dns_ingress FROM subscription_links l JOIN panels p ON p.id=l.panel_id
    WHERE l.id=? AND l.subscription_id=? AND l.status IN ('pending_ip','active')
    AND (l.expires_at=0 OR l.expires_at>?) AND p.kind='dn3-ui' AND p.enabled=1`;
  await required(e, sql, id, sub, Date.now());
  portal?.mark("lock");
  requireLock(await lockLinks(e, sub));
  let lockKey: string | undefined;
  try {
    const now = Date.now();
    let [link, account] = await Promise.all([
      required<Link & { dns_ingress: string }>(e, sql, id, sub, now),
      required<Subscription>(e, "SELECT * FROM subscriptions WHERE id=?", sub),
    ]);
    if (JSON.parse(link.dns_ingress).kariz === true) {
      check(trustedIngress, "dnsThroughPortal", 403);
      check(tunnelIPv4(ip), "dnsIPv4Only");
    }
    if (account.quota_bytes)
      check(
        !(await one(
          e,
          "SELECT id FROM orders WHERE subscription_id=? AND kind='renew' AND status IN ('processing','failed') LIMIT 1",
          sub,
        )),
        "busy",
        409,
      );
    const key = `ip:${link.panel_id}:${ip}`;
    requireLock(
      await run(
        e,
        "INSERT INTO events(key,expires_at) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at WHERE events.expires_at<?",
        key,
        now + 120000,
        now,
      ),
    );
    lockKey = key;
    portal?.mark("rate");
    await portal?.admit();
    portal?.mark("panel");
    const p = await provider(e, link.panel_id);
    check(p.kind === "dn3-ui");
    const groups = JSON.parse(link.group_ids) as number[];
    const [clients, s, allowed, reserved] = await Promise.all([
      p.listClients(),
      p.getSettings(),
      groups.length ? p.listGroups() : Promise.resolve([]),
      one<Link>(
        e,
        "SELECT * FROM subscription_links WHERE panel_id=? AND client_ip=? AND id!=?",
        link.panel_id,
        ip,
        id,
      ),
    ]);
    check(s.general.whitelist, "whitelist");
    check(
      Array.isArray(clients) && clients.every((c) => c && Array.isArray(c.ips)),
      "upstream",
      502,
    );
    check(
      groups.every((g) => allowed.some((x) => x.id === g && x.enabled)),
      "setup",
    );
    const named = clients.filter((c) => c.name === link.client_name);
    check(named.length <= 1, "conflict", 409);
    const own = named.find(
      (c) =>
        !link.external_client_id || String(c.id) === link.external_client_id,
    );
    if (link.external_client_id && !own) {
      // Never attach to a different client's ID or silently replace a disabled
      // existing client. Only detach an identity confirmed absent by listClients.
      check(!clients.some((c) => c.name === link.client_name), "conflict", 409);
      check(trustedIngress, "dnsThroughPortal", 403);
      await e.DB.batch([
        query(
          e,
          "UPDATE subscription_links SET external_client_id=NULL,client_ip=NULL,status='pending_ip',ip_expires_at=0,ip_edge_verified=0,counter_bytes=0,quota_paused=0 WHERE id=?",
          link.id,
        ),
        refreshStatus(e, sub),
      ]);
      // The cumulative meter and original plan expiry are intentionally retained.
      link = {
        ...link,
        external_client_id: null,
        client_ip: null,
        status: "pending_ip",
        ip_expires_at: 0,
        counter_bytes: 0,
        quota_paused: 0,
      };
    }
    if (own) {
      check(
        Number.isSafeInteger(own.used_bytes) &&
          own.used_bytes >= 0 &&
          Number.isFinite(own.limit_gb) &&
          own.limit_gb >= 0,
        "upstream",
        502,
      );
      check(
        own.enabled || link.quota_paused || leaseEnded(link, now),
        "disabled",
      );
      if (
        own.blocked &&
        !leaseEnded(link, now) &&
        !link.quota_paused &&
        !dnsLimitReached(own)
      )
        throw new Problem("dnsBlocked", 409);
    }
    const conflict = clients.find(
      (c) => c.id !== own?.id && c.ips.includes(ip),
    );
    // Check the unique D1 reservation before writing to the panel. A short
    // lease may have expired before the minute worker reached this record.
    if (conflict || reserved) {
      check(
        conflict &&
          reserved &&
          reserved.external_client_id === String(conflict.id) &&
          reserved.client_name === conflict.name &&
          (reclaimable(conflict) || leaseEnded(reserved, now)),
        "ipConflict",
        409,
      );
    }
    const endsAt =
      link.expires_at ||
      (link.duration_days && !link.external_client_id
        ? now + link.duration_days * DAY
        : 0);
    const ipExpiresAt = hours
      ? Math.min(now + hours * 3600000, endsAt || Infinity)
      : 0;
    const limitEnd = ipExpiresAt || endsAt;
    const quota = account.quota_bytes;
    const counter = own?.used_bytes ?? 0;
    const nominalBytes = Math.round(link.volume_gb * GB);
    portal?.mark("quota");
    const existingLimit =
      quota && own ? await reusableDnsLimit(e, link, own, quota, now) : null;
    const nativeBytes = quota
      ? (existingLimit ?? (await reconcileQuota(e, sub, quota, now, { activating: link.id })))
      : quota === 0
        ? 0
        : own
          ? Math.round(own.limit_gb * GB)
          : nominalBytes
            ? nominalBytes - (metered(link, counter) - counter)
            : 0;
    if (quota === null && !own && nominalBytes)
      check(nativeBytes > 0, "quotaExhausted", 409);
    if (quota === null && own && link.speed_mbps === 0 && nativeBytes > 0)
      check(counter < nativeBytes, "quotaExhausted", 409);
    portal?.mark("write");
    check(!limitEnd || limitEnd > Date.now(), "expired", 410);
    if (conflict) await reclaim(e, p, link.panel_id, conflict, ip);
    const rules = {
      ips: [ip],
      enabled: true,
      limit_gb: nativeBytes / GB,
      expires: dnsDate(dnsPanelEnd(limitEnd)),
      speed_mbps: quota ? 0 : link.speed_mbps,
      reset: quota ? ("never" as const) : link.reset_mode,
    };
    // A shared rebalance can have changed the panel since the initial read.
    const unchanged =
      own &&
      !own.blocked &&
      (!quota || existingLimit !== null) &&
      sameRules(own, rules);
    if (!unchanged && link.ip_edge_verified && p.publicEndpoints.kariz) {
      // An uncertain write must never let the edge keep refreshing a superseded grant.
      await run(
        e,
        "UPDATE subscription_links SET ip_edge_verified=0 WHERE id=?",
        id,
      );
    }
    const c = unchanged
      ? own
      : await saveDnsClient(p, own, link.client_name, groups, rules);
    portal?.mark("verify");
    check(
      c &&
        Number.isSafeInteger(c.id) &&
        c.id > 0 &&
        c.name === link.client_name &&
        (!own || c.id === own.id) &&
        Number.isSafeInteger(c.used_bytes) &&
        c.used_bytes >= 0,
      "upstream",
      502,
    );
    check(c.enabled, "disabled", 409);
    check(!dnsLimitReached(c), "quotaExhausted", 409);
    check(c.blocked === false, "dnsBlocked", 409);
    check(sameRules(c, rules), "upstream", 502);
    check(!limitEnd || limitEnd > Date.now(), "expired", 410);
    portal?.mark("commit");
    await e.DB.batch([
      query(
        e,
        `UPDATE subscription_links SET external_client_id=?,client_ip=?,status='active',expires_at=?,ip_expires_at=?,ip_edge_verified=?,quota_paused=0 WHERE id=?`,
        String(c.id),
        ip,
        endsAt,
        ipExpiresAt,
        Number(trustedIngress),
        id,
      ),
      meterUpdate(e, link, c.used_bytes),
      refreshStatus(e, sub),
    ]);
    return { ip, status: "active", ip_expires_at: limitEnd };
  } finally {
    try {
      if (lockKey) await run(e, "DELETE FROM events WHERE key=?", lockKey);
    } finally {
      await unlockLinks(e, sub);
    }
  }
}
export async function expireIpLeases(e: Env, now: number) {
  const expired =
    "((ip_expires_at>0 AND ip_expires_at<=?) OR (expires_at>0 AND expires_at<=?))";
  const due = await rows<Pick<Link, "id" | "subscription_id">>(
    e,
    `SELECT l.id,l.subscription_id FROM subscription_links l JOIN panels p ON p.id=l.panel_id
     WHERE p.kind='dn3-ui' AND l.status='active' AND ${expired} AND l.locked_until<?
     ORDER BY l.checked_at,l.id LIMIT 2`,
    now,
    now,
    Date.now(),
  );
  await Promise.allSettled(
    due.map(async ({ id, subscription_id: sub }) => {
      if (!(await lockLinks(e, sub))) return;
      try {
        const l = await one<Link>(
          e,
          `UPDATE subscription_links SET checked_at=? WHERE id=? AND status='active' AND ${expired} RETURNING *`,
          now,
          id,
          now,
          now,
        );
        if (!l?.external_client_id) return;
        const p = await provider(e, l.panel_id, true);
        check(p.kind === "dn3-ui");
        const c = await p.getClient(l.external_client_id);
        check(c.name === l.client_name, "conflict", 409);
        if (c.enabled) await p.setEnabled(l.external_client_id, false);
        await e.DB.batch([
          meterUpdate(e, l, c.used_bytes),
          query(
            e,
            "UPDATE subscription_links SET status=CASE WHEN expires_at>0 AND expires_at<=? THEN 'expired' ELSE 'pending_ip' END WHERE id=?",
            now,
            id,
          ),
          refreshStatus(e, sub),
          ...expirePortalSessions(e, sub),
        ]);
      } finally {
        await unlockLinks(e, sub);
      }
    }),
  );
}
