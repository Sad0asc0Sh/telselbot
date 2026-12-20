import {
  check,
  DAY,
  one,
  query,
  required,
  run,
  type Env,
  type Link,
} from "../core";
import { provider } from "../providers";
import {
  ipAddress,
  iso,
  dnsEnd,
  type DnsClient,
  type Dn3UI,
} from "../providers/dn3ui";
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
  const expired = c.expires && c.expires < iso(Date.now()) && c.blocked;
  check(!c.enabled || expired, "ipConflict", 409);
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
        (!current.enabled ||
          (current.blocked &&
            current.expires &&
            current.expires < iso(Date.now()))),
      "ipConflict",
      409,
    );
    const other = current.ips.filter((s) => s !== ip);
    if (other.length) await p.updateClient(String(c.id), { ips: other });
    else await p.deleteClient(String(c.id));
    await e.DB.batch([
      query(
        e,
        other.length
          ? "UPDATE subscription_links SET client_ip=NULL WHERE id=?"
          : "UPDATE subscription_links SET client_ip=NULL,external_client_id=NULL,status='deleted' WHERE id=?",
        old.id,
      ),
      refreshStatus(e, old.subscription_id),
    ]);
  } finally {
    await run(
      e,
      "UPDATE subscription_links SET locked_until=0 WHERE id=?",
      old.id,
    );
  }
}
export async function activate(e: Env, sub: string, id: number, rawIP: string) {
  const ip = ipAddress(rawIP);
  const link = await required<Link>(
    e,
    `UPDATE subscription_links SET locked_until=? WHERE id=? AND subscription_id=? AND status IN ('pending_ip','active') AND (expires_at=0 OR expires_at>?) AND locked_until<? AND panel_id IN (SELECT id FROM panels WHERE kind='dn3-ui' AND enabled=1) RETURNING *`,
    Date.now() + 60000,
    id,
    sub,
    Date.now(),
    Date.now(),
  );
  const key = `ip:${link.panel_id}:${ip}`;
  let locked = false;
  try {
    locked = !!(await run(
      e,
      "INSERT INTO events(key,expires_at) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at WHERE events.expires_at<?",
      key,
      Date.now() + 60000,
      Date.now(),
    ));
    check(locked, "busy", 409);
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
    if (link.external_client_id) check(own && own.enabled, "disabled");
    const conflict = clients.find(
      (c) => c.id !== own?.id && c.ips.includes(ip),
    );
    if (conflict) await reclaim(e, p, link.panel_id, conflict, ip);
    // A previous POST can have succeeded just before a transport failure. Recover by stable random name.
    const c = own
      ? await p.updateClient(String(own.id), { ips: [ip] })
      : await p.createClient({
          name: link.client_name,
          enabled: true,
          ips: [ip],
          all_groups: !groups.length,
          groups,
          limit_gb: link.volume_gb,
          speed_mbps: link.speed_mbps,
          reset: link.reset_mode,
          expires: link.duration_days
            ? iso(Date.now() + link.duration_days * DAY)
            : "",
        });
    check(c.id && c.ips.includes(ip), "upstream");
    await e.DB.batch([
      query(
        e,
        `UPDATE subscription_links SET external_client_id=?,client_ip=?,status='active',expires_at=?,locked_until=0 WHERE id=?`,
        String(c.id),
        ip,
        dnsEnd(c.expires),
        id,
      ),
      refreshStatus(e, sub),
    ]);
    return { ip, status: "active" };
  } catch (err) {
    await run(e, "UPDATE subscription_links SET locked_until=0 WHERE id=?", id);
    throw err;
  } finally {
    if (locked) await run(e, "DELETE FROM events WHERE key=?", key);
  }
}
