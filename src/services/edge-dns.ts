import type { Context } from "hono";
import { base, check, equal, rows, type App } from "../core";
import { GB, tunnelIPv4 } from "../providers/dn3ui";

// A snapshot never grants more than 30 seconds; the ingress refreshes it
// independently of DNS packets. No user IDs, credentials, or usage are exposed.
export async function edgeDnsLeases(c: Context<App>) {
  const e = c.env;
  const secret = e.PORTAL_EDGE_SECRET || "";
  check(
    /^[a-f0-9]{64}$/.test(secret) && !!e.PORTAL_EDGE_ORIGIN &&
      equal(c.req.header("X-Telsel-Edge-Key") || "", secret) &&
      new URL(c.req.url).origin === base(e),
    "auth", 403,
  );
  const ingress = c.req.query("ingress") || "";
  check(tunnelIPv4(ingress), "badTunnelDnsEndpoint");
  const now = Date.now();
  const candidates = await rows<{ client_ip: string; expires_at: number; ip_expires_at: number }>(e,
    `SELECT l.client_ip,l.expires_at,l.ip_expires_at FROM subscription_links l
      JOIN panels p ON p.id=l.panel_id JOIN subscriptions s ON s.id=l.subscription_id
      JOIN users u ON u.telegram_id=s.telegram_id
      WHERE p.kind='dn3-ui' AND p.enabled=1
        AND json_extract(p.dns_endpoints,'$.kariz')=1
        AND json_extract(p.dns_endpoints,'$.dns')=?
        AND s.status='active' AND l.status='active' AND u.banned=0
        AND l.client_ip IS NOT NULL AND l.external_client_id IS NOT NULL
        AND l.ip_edge_verified=1 AND l.quota_paused=0
        AND (l.expires_at=0 OR l.expires_at>?)
        AND (l.ip_expires_at=0 OR l.ip_expires_at>?)
        AND (s.quota_bytes IS NULL OR s.quota_bytes=0 OR
          s.quota_bytes>(SELECT COALESCE(SUM(x.metered_bytes),0)
            FROM subscription_links x WHERE x.subscription_id=s.id AND x.status!='deleted'))
        AND (s.quota_bytes IS NOT NULL OR l.volume_gb=0 OR l.metered_bytes<l.volume_gb*?)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.subscription_id=s.id
          AND o.kind='renew' AND o.status IN ('processing','failed'))
      LIMIT 10001`, ingress, now, now, GB);
  check(candidates.length <= 10000, "edgeTooManyLeases", 503);
  const leases = new Map<string, number>();
  for (const l of candidates) if (tunnelIPv4(l.client_ip)) {
    const until = Math.min(now + 30000, l.expires_at || Infinity, l.ip_expires_at || Infinity);
    leases.set(l.client_ip, Math.max(leases.get(l.client_ip) || 0, until));
  }
  return c.json({ version: 1, ingress, issued_at: now,
    leases: [...leases].map(([ip, until]) => ({ ip, until })) });
}
