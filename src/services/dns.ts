import {
  check,
  DAY,
  one,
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
import { metered, meterUpdate, reconcileQuota } from "./quota";
import { expirePortalSession } from "./portal-access";
import { lockLinks, unlockLinks } from "./subscriptions";
export const ipHours = [1, 6, 24, 168];
const reclaimable = (c: DnsClient) =>
  !c.enabled || (c.blocked && c.expires && c.expires < iso(Date.now()));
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
  check(reclaimable(c), "ipConflict", 409);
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
      current.name === old.client_name &&
        current.ips.includes(ip) &&
        reclaimable(current),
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
      expirePortalSession(e, old.subscription_id),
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
) {
  const ip = ipAddress(rawIP);
  check(hours === 0 || ipHours.includes(hours), "badLease");
  // Reject unknown links before claiming the write lock for the entire bundle.
  const sql = `SELECT l.*, p.dns_endpoints AS dns_ingress FROM subscription_links l JOIN panels p ON p.id=l.panel_id
    WHERE l.id=? AND l.subscription_id=? AND l.status IN ('pending_ip','active')
    AND (l.expires_at=0 OR l.expires_at>?) AND p.kind='dn3-ui' AND p.enabled=1`;
  await required(e, sql, id, sub, Date.now());
  check(await lockLinks(e, sub), "busy", 409);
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
          "SELECT id FROM orders WHERE subscription_id=? AND kind='renew' AND status='failed' LIMIT 1",
          sub,
        )),
        "busy",
        409,
      );
    const key = `ip:${link.panel_id}:${ip}`;
    check(
      await run(
        e,
        "INSERT INTO events(key,expires_at) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at WHERE events.expires_at<?",
        key,
        now + 120000,
        now,
      ),
      "busy",
      409,
    );
    lockKey = key;
    const p = await provider(e, link.panel_id);
    check(p.kind === "dn3-ui");
    const groups = JSON.parse(link.group_ids) as number[];
    const [clients, s, allowed] = await Promise.all([
      p.listClients(),
      p.getSettings(),
      groups.length ? p.listGroups() : Promise.resolve([]),
    ]);
    check(s.general.whitelist, "whitelist");
    check(
      groups.every((g) => allowed.some((x) => x.id === g && x.enabled)),
      "setup",
    );
    const own = clients.find(
      (c) =>
        c.name === link.client_name &&
        (!link.external_client_id || String(c.id) === link.external_client_id),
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
        ...link, external_client_id: null, client_ip: null, status: "pending_ip",
        ip_expires_at: 0, counter_bytes: 0, quota_paused: 0,
      };
    }
    if (link.external_client_id)
      check(
        own &&
          (own.enabled ||
            link.quota_paused ||
            (link.ip_expires_at > 0 && link.ip_expires_at <= now)),
        "disabled",
      );
    const conflict = clients.find(
      (c) => c.id !== own?.id && c.ips.includes(ip),
    );
    if (conflict) check(reclaimable(conflict), "ipConflict", 409);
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
    const nativeBytes = quota
      ? await reconcileQuota(e, sub, quota, now, link.id)
      : quota === 0
        ? 0
        : own
          ? Math.round(own.limit_gb * GB)
          : nominalBytes
            ? nominalBytes - (metered(link, counter) - counter)
            : 0;
    if (quota === null && !own && nominalBytes)
      check(nativeBytes > 0, "quotaExhausted", 409);
    if (conflict) await reclaim(e, p, link.panel_id, conflict, ip);
    const rules = {
      ips: [ip],
      enabled: true,
      limit_gb: nativeBytes / GB,
      expires: dnsDate(dnsPanelEnd(limitEnd)),
      speed_mbps: quota ? 0 : link.speed_mbps,
      reset: quota ? ("never" as const) : link.reset_mode,
    };
    // A previous POST can have succeeded just before a transport failure. Recover by stable random name.
    const c = own
      ? await p.updateClient(String(own.id), rules, own)
      : await p.createClient({
          ...rules,
          name: link.client_name,
          all_groups: !groups.length,
          groups,
        });
    check(c.id && c.ips.includes(ip), "upstream");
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
    if (lockKey) await run(e, "DELETE FROM events WHERE key=?", lockKey);
    await unlockLinks(e, sub);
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
          expirePortalSession(e, sub),
        ]);
      } finally {
        await unlockLinks(e, sub);
      }
    }),
  );
}
