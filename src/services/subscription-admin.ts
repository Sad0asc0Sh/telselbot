import {
  audit,
  check,
  DAY,
  integer,
  one,
  query,
  required,
  rows,
  run,
  subscriptionUrls,
  type Env,
  type Kind,
  type Link,
  type Panel,
  type Reset,
  type Subscription,
} from "../core";
import { options, provider } from "../providers";
import { dnsDate, dnsPanelEnd, GB } from "../providers/dn3ui";
import { GiB } from "../providers/threexui";
import { sharedUsage } from "../portal";
import { refreshStatus } from "./dns";
import { bundleBytes, metered, meterUpdate, reconcileQuota } from "./quota";
import {
  links,
  lockLinks,
  newClientName,
  resetRetiredMeters,
  unlockLinks,
} from "./subscription-links";

type ExpiryMode = "keep" | "days_from_now" | "delta_days" | "date" | "unlimited";

interface ValidatedTarget {
  panel_id: number;
  kind: Kind;
  inbound_ids: number[];
  group_ids: number[];
  all_groups: boolean;
  speed_mbps: number;
  reset_mode: Reset;
}

interface LiveLinkInfo {
  reachable: boolean;
  enabled: boolean | null;
  up: number;
  down: number;
  used: number;
  total: number;
  unit: number;
  expiry: number;
  status: string;
  ips?: string[];
  actual_inbound_ids?: number[];
  actual_groups?: number[];
  actual_all_groups?: boolean;
  actual_speed_mbps?: number;
  actual_reset?: Reset;
}

const pendingOrderSql =
  "SELECT id FROM orders WHERE (subscription_id=? OR id=?) AND status IN ('pending','review','processing','paid','failed') LIMIT 1";

function parseDecimals(x: unknown) {
  const n = Number(x);
  check(Number.isFinite(n) && n >= 0 && n <= 1e6);
  return n;
}

function parseJsonIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is number => Number.isInteger(v))
      : [];
  } catch {
    return [];
  }
}

export async function getAdminSubscription(e: Env, sid: string) {
  const sub = await required<{
    id: string;
    order_id: string;
    telegram_id: number;
    user_name: string;
    plan_id: number;
    plan_name: string;
    status: string;
    sub_token: string;
    created_at: number;
    quota_bytes: number | null;
    trial: number;
    renewable: number;
    portal_alias: string | null;
  }>(
    e,
    `SELECT s.id, s.order_id, s.telegram_id, u.name AS user_name, s.plan_id,
            p.name AS plan_name, s.status, s.sub_token, s.created_at, s.quota_bytes, s.user_limit,
            (p.trial=1 OR o.kind='trial') AS trial,
            (p.enabled AND c.enabled AND p.deleted_at IS NULL AND c.deleted_at IS NULL) AS renewable,
            pa.alias AS portal_alias
       FROM subscriptions s
       JOIN users u ON u.telegram_id=s.telegram_id
       JOIN plans p ON p.id=s.plan_id
       JOIN categories c ON c.id=p.category_id
       JOIN orders o ON o.id=s.order_id
  LEFT JOIN portal_access pa ON pa.subscription_id=s.id
      WHERE s.id=?`,
    sid,
  );
  const [activeLinks, pendingRow] = await Promise.all([
    links(e, sid),
    one(e, pendingOrderSql, sid, sid),
  ]);
  const attachedIds = activeLinks.map((l) => l.panel_id);
  const panelList = await rows<{
    id: number;
    name: string;
    kind: Kind;
    enabled: number;
  }>(
    e,
    attachedIds.length
      ? `SELECT id,name,kind,enabled FROM panels WHERE enabled=1 OR id IN (${attachedIds.map(() => "?").join(",")}) ORDER BY id DESC`
      : "SELECT id,name,kind,enabled FROM panels WHERE enabled=1 ORDER BY id DESC",
    ...attachedIds,
  );
  const panelMap = new Map(panelList.map((p) => [p.id, p]));
  const pooled = sub.quota_bytes !== null;

  const enriched = await Promise.all(
    activeLinks.map(async (l) => {
      const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
      const fallback: LiveLinkInfo = {
        reachable: false,
        enabled: null,
        up: 0,
        down: l.counter_bytes,
        used: l.metered_bytes,
        total: Math.round(l.volume_gb * unit),
        unit,
        expiry: l.expires_at,
        status: l.status,
      };
      let live: LiveLinkInfo = fallback;
      try {
        if (l.kind === "3x-ui") {
          if (!l.external_client_id) {
            live = { ...fallback, reachable: true, enabled: null };
          } else {
            const p = await provider(e, l.panel_id, true);
            check(p.kind === "3x-ui");
            const [c, tr] = await Promise.all([
              p.getClient(l.external_client_id),
              p.getClientTraffic(l.external_client_id, l.counter_bytes),
            ]);
            check(c.subId === l.sub_id, "conflict", 409);
            live = {
              reachable: true,
              enabled: c.enable,
              up: tr.up,
              down: tr.down,
              used: pooled ? metered(l, tr.up + tr.down) : tr.up + tr.down,
              total: tr.total || Math.round(l.volume_gb * unit),
              unit,
              expiry: tr.expiryTime || l.expires_at,
              status:
                c.enable === false || l.quota_paused ? "disabled" : l.status,
              actual_inbound_ids: c.inboundIds,
            };
          }
        } else {
          if (!l.external_client_id) {
            live = {
              ...fallback,
              reachable: true,
              enabled: null,
              up: 0,
              down: 0,
              used: l.metered_bytes,
              total: Math.round(l.volume_gb * unit),
              ips: [],
            };
          } else {
            const p = await provider(e, l.panel_id, true);
            check(p.kind === "dn3-ui");
            const c = await p.linkedClient(l.external_client_id, l.client_name);
            if (!c) {
              live = {
                ...fallback,
                reachable: true,
                enabled: null,
                up: 0,
                down: 0,
                used: l.metered_bytes,
                total: Math.round(l.volume_gb * unit),
                status: "pending_ip",
                ips: [],
              };
            } else {
              const total = c.limit_gb
                ? Math.round(c.limit_gb * GB) +
                  metered(l, c.used_bytes) -
                  c.used_bytes
                : Math.round(l.volume_gb * GB);
              live = {
                reachable: true,
                enabled: c.enabled,
                up: 0,
                down: c.used_bytes,
                used: metered(l, c.used_bytes),
                total,
                unit,
                expiry: l.expires_at,
                status: c.blocked
                  ? "blocked"
                  : !c.enabled
                    ? "disabled"
                    : c.throttled
                      ? "throttled"
                      : l.status,
                ips: c.ips,
                actual_groups: c.groups,
                actual_all_groups: c.all_groups,
                actual_speed_mbps: c.speed_mbps,
                actual_reset: c.reset,
              };
            }
          }
        }
      } catch {
        live = fallback;
      }
      const pInfo = panelMap.get(l.panel_id);
      return {
        ...l,
        panel_name: pInfo?.name || "#" + l.panel_id,
        panel_enabled: pInfo?.enabled ?? 0,
        inbound_ids: parseJsonIds(l.inbound_ids),
        group_ids: parseJsonIds(l.group_ids),
        live,
      };
    }),
  );

  const shared = pooled
    ? sharedUsage(
        sub.quota_bytes!,
        activeLinks.map((l, i) => {
          const lv = enriched[i].live;
          return {
            l,
            stats: lv.reachable
              ? {
                  up: lv.up,
                  down: lv.down,
                  total: lv.total,
                  expiry: lv.expiry,
                  status: lv.status,
                }
              : undefined,
          };
        }),
      )
    : null;

  const { raw: raw_url } = subscriptionUrls(e, sub.sub_token);
  const portal_path =
    "/s/" + (sub.portal_alias || sub.sub_token + "?view=page");

  return {
    subscription: {
      ...sub,
      trial: Boolean(sub.trial),
      renewable: Boolean(sub.renewable),
      pending_order: Boolean(pendingRow),
      raw_url,
      portal_path,
    },
    shared,
    links: enriched,
    panels: panelList,
  };
}

export async function resetServiceUsage(e: Env, sid: string, actor: string) {
  check(await lockLinks(e, sid), "busy", 409);
  try {
    const sub = await required<Subscription>(
      e,
      "SELECT * FROM subscriptions WHERE id=?",
      sid,
    );
    check(!["deleted", "processing"].includes(sub.status), "conflict", 409);
    check(!(await one(e, pendingOrderSql, sid, sid)), "busy", 409);
    const activeLinks = await links(e, sid);
    for (const l of activeLinks) {
      if (l.external_client_id) {
        const p = await provider(e, l.panel_id, true);
        if (p.kind === "3x-ui") {
          const c = await p.getClient(l.external_client_id);
          check(c.subId === l.sub_id, "conflict", 409);
          await p.resetUsage(l.external_client_id, parseJsonIds(l.inbound_ids));
        } else {
          const c = await p.linkedClient(l.external_client_id, l.client_name);
          if (c) {
            await p.resetUsage(String(c.id));
            if (
              sub.quota_bytes === null &&
              l.volume_gb > 0 &&
              (c.limit_gb !== l.volume_gb || c.blocked || c.throttled)
            ) {
              const refreshed = await p.getClient(String(c.id));
              await p.updateClient(
                String(c.id),
                {
                  limit_gb: l.volume_gb,
                  enabled: c.enabled || (c.blocked && !c.throttled ? true : c.enabled),
                },
                refreshed,
              );
            }
          }
        }
      }
      await run(
        e,
        "UPDATE subscription_links SET metered_bytes=0,counter_bytes=0 WHERE id=?",
        l.id,
      );
    }
    if (sub.quota_bytes !== null) await resetRetiredMeters(e, sid).run();
    if (sub.quota_bytes && sub.quota_bytes > 0) {
      await reconcileQuota(e, sid, sub.quota_bytes, Date.now());
    }
    await audit(e, actor, "reset-usage:" + sid);
    return { status: "usageResetDone" as const };
  } finally {
    await unlockLinks(e, sid);
  }
}

export async function updateSubscription(
  e: Env,
  sid: string,
  d: Record<string, unknown>,
  actor: string,
) {
  const initialSub = await required<Subscription>(
    e,
    "SELECT * FROM subscriptions WHERE id=?",
    sid,
  );
  check(
    !["deleted", "processing"].includes(initialSub.status),
    "conflict",
    409,
  );
  check(!(await one(e, pendingOrderSql, sid, sid)), "busy", 409);

  const volumeGb = parseDecimals(d.volume_gb ?? 0);
  const expiryMode = String(d.expiry_mode || "keep") as ExpiryMode;
  check(
    ["keep", "days_from_now", "delta_days", "date", "unlimited"].includes(
      expiryMode,
    ),
  );
  let expiryDays = 0;
  let expiryDateEnd = 0;
  if (expiryMode === "days_from_now") {
    expiryDays = integer(d.days, 1, 36500);
  } else if (expiryMode === "delta_days") {
    expiryDays = integer(d.days, -36500, 36500);
    check(expiryDays !== 0);
  } else if (expiryMode === "date") {
    const rawDate = String(d.date || "").trim();
    check(/^\d{4}-\d{2}-\d{2}$/.test(rawDate));
    expiryDateEnd = Date.parse(rawDate + "T23:59:59.999Z");
    check(Number.isFinite(expiryDateEnd) && expiryDateEnd > Date.now());
  }

  check(Array.isArray(d.targets) && d.targets.length >= 1 && d.targets.length <= 3);
  const existingBeforeLock = await links(e, sid);
  const existingPanelIds = new Set(existingBeforeLock.map((l) => l.panel_id));

  const validatedTargets: ValidatedTarget[] = [];
  const seenPanels = new Set<number>();
  let totalVpnInbounds = 0;
  for (const raw of d.targets as Record<string, unknown>[]) {
    check(raw && typeof raw === "object");
    const panelId = integer(raw.panel_id);
    check(!seenPanels.has(panelId));
    seenPanels.add(panelId);
    const panel = await required<Panel>(
      e,
      "SELECT * FROM panels WHERE id=?",
      panelId,
    );
    if (!existingPanelIds.has(panelId)) check(panel.enabled === 1, "disabled");
    const available = await options(e, panelId);
    if (panel.kind === "3x-ui") {
      const ids = raw.inbound_ids;
      check(Array.isArray(ids) && ids.length >= 1 && ids.length <= 8);
      const parsedIds = ids.map((v) => integer(v));
      check(
        new Set(parsedIds).size === parsedIds.length &&
          parsedIds.every((id) => available.some((a) => a.id === id)),
        "invalid",
      );
      totalVpnInbounds += parsedIds.length;
      validatedTargets.push({
        panel_id: panelId,
        kind: "3x-ui",
        inbound_ids: parsedIds,
        group_ids: [],
        all_groups: false,
        speed_mbps: 0,
        reset_mode: "never",
      });
    } else {
      const allGroups = raw.all_groups === true;
      const ids = raw.group_ids;
      check(
        Array.isArray(ids) &&
          ids.length <= 64 &&
          (ids.length > 0 || allGroups),
      );
      const parsedIds = allGroups ? [] : ids.map((v) => integer(v));
      check(
        new Set(parsedIds).size === parsedIds.length &&
          parsedIds.every((id) => available.some((a) => a.id === id)),
        "invalid",
      );
      const mode = String(raw.reset_mode || "never") as Reset;
      check(["never", "day", "week", "month"].includes(mode));
      validatedTargets.push({
        panel_id: panelId,
        kind: "dn3-ui",
        inbound_ids: [],
        group_ids: parsedIds,
        all_groups: allGroups,
        speed_mbps: parseDecimals(raw.speed_mbps ?? 0),
        reset_mode: mode,
      });
    }
  }
  check(totalVpnInbounds <= 8);

  check(await lockLinks(e, sid), "busy", 409);
  try {
    const now = Date.now();
    const sub = await required<Subscription>(
      e,
      "SELECT * FROM subscriptions WHERE id=?",
      sid,
    );
    check(!["deleted", "processing"].includes(sub.status), "conflict", 409);
    check(!(await one(e, pendingOrderSql, sid, sid)), "busy", 409);
    const currentLinks = await links(e, sid);

    const wasBundled = sub.quota_bytes !== null;
    const willBeBundled =
      new Set(validatedTargets.map((t) => t.kind)).size === 2;
    const nextQuotaBytes = willBeBundled ? bundleBytes(volumeGb) : null;

    const finiteExpiries = currentLinks
      .map((l) => l.expires_at)
      .filter((x) => x > 0);
    const heldExpiries = currentLinks
      .map((l) => l.expires_at)
      .filter((x) => x < 0);
    const refExpiry = finiteExpiries.length
      ? Math.min(...finiteExpiries)
      : heldExpiries.length
        ? Math.min(...heldExpiries)
        : 0;
    const refDurationDays = Math.max(
      0,
      ...currentLinks.map((l) => l.duration_days || 0),
    );

    const computeRefForNew = (kind: Kind): { expiresAt: number; durationDays: number } => {
      if (expiryMode === "unlimited") return { expiresAt: 0, durationDays: 0 };
      if (expiryMode === "days_from_now")
        return { expiresAt: now + expiryDays * DAY, durationDays: expiryDays };
      if (expiryMode === "date")
        return {
          expiresAt: expiryDateEnd,
          durationDays: Math.max(1, Math.ceil((expiryDateEnd - now) / DAY)),
        };
      if (expiryMode === "delta_days") {
        if (refExpiry > 0) {
          const next = Math.max(refExpiry, now) + expiryDays * DAY;
          check(next > now, "invalid");
          return {
            expiresAt: next,
            durationDays: Math.max(1, Math.ceil((next - now) / DAY)),
          };
        }
        if (refExpiry < 0) {
          const nextHeld = refExpiry - expiryDays * DAY;
          check(nextHeld < 0, "invalid");
          return {
            expiresAt: kind === "dn3-ui" ? 0 : nextHeld,
            durationDays: Math.max(1, Math.round(-nextHeld / DAY)),
          };
        }
        if (expiryDays > 0)
          return { expiresAt: now + expiryDays * DAY, durationDays: expiryDays };
        check(false, "invalid");
      }
      // keep
      if (kind === "dn3-ui") {
        if (refExpiry > now)
          return { expiresAt: refExpiry, durationDays: refDurationDays };
        return { expiresAt: 0, durationDays: refDurationDays };
      }
      if (refExpiry > 0 || refExpiry < 0)
        return { expiresAt: refExpiry, durationDays: refDurationDays };
      return {
        expiresAt: refDurationDays > 0 ? now + refDurationDays * DAY : 0,
        durationDays: refDurationDays,
      };
    };

    const resolveExpiry = (
      existing: Link | null,
      kind: Kind,
    ): { expiresAt: number; durationDays: number } => {
      if (!existing) return computeRefForNew(kind);
      if (expiryMode === "keep")
        return {
          expiresAt: existing.expires_at,
          durationDays: existing.duration_days,
        };
      if (expiryMode === "unlimited") return { expiresAt: 0, durationDays: 0 };
      if (expiryMode === "days_from_now")
        return { expiresAt: now + expiryDays * DAY, durationDays: expiryDays };
      if (expiryMode === "date")
        return {
          expiresAt: expiryDateEnd,
          durationDays: Math.max(1, Math.ceil((expiryDateEnd - now) / DAY)),
        };
      // delta_days
      if (existing.expires_at < 0) {
        const nextHeld = existing.expires_at - expiryDays * DAY;
        check(nextHeld < 0, "invalid");
        return {
          expiresAt: nextHeld,
          durationDays: Math.max(1, Math.round(-nextHeld / DAY)),
        };
      }
      if (existing.kind === "dn3-ui" && existing.expires_at === 0 && !existing.external_client_id) {
        const nextDur = existing.duration_days + expiryDays;
        check(nextDur >= 1, "invalid");
        return { expiresAt: 0, durationDays: nextDur };
      }
      const baseTs =
        existing.expires_at > 0 ? Math.max(existing.expires_at, now) : now;
      const next = baseTs + expiryDays * DAY;
      check(next > now, "invalid");
      return {
        expiresAt: next,
        durationDays: Math.max(1, Math.ceil((next - now) / DAY)),
      };
    };

    const targetMap = new Map(validatedTargets.map((t) => [t.panel_id, t]));
    const currentMap = new Map(currentLinks.map((l) => [l.panel_id, l]));
    const keptLinks = currentLinks.filter((l) => targetMap.has(l.panel_id));
    const addedTargets = validatedTargets.filter(
      (t) => !currentMap.has(t.panel_id),
    );
    const removedLinks = currentLinks.filter((l) => !targetMap.has(l.panel_id));

    // Phase A: Update kept links (persist each link in D1 immediately after its panel succeeds)
    for (const l of keptLinks) {
      const t = targetMap.get(l.panel_id)!;
      const { expiresAt: nextExp, durationDays: nextDur } = resolveExpiry(
        l,
        t.kind,
      );
      const revive = l.status === "expired" && (nextExp === 0 || nextExp > now);
      const unpauseToUnlimited =
        willBeBundled && nextQuotaBytes === 0 && Boolean(l.quota_paused);
      const unpauseToSingle =
        wasBundled && !willBeBundled && Boolean(l.quota_paused);

      if (t.kind === "3x-ui") {
        if (l.external_client_id) {
          const p = await provider(e, l.panel_id, true);
          check(p.kind === "3x-ui");
          const current = await p.getClient(l.external_client_id);
          check(current.subId === l.sub_id, "conflict", 409);
          const transitionToBundle = !wasBundled && willBeBundled;
          const tr = transitionToBundle
            ? await p.getClientTraffic(l.external_client_id)
            : null;
          await p.syncInbounds(
            l.external_client_id,
            t.inbound_ids,
            parseJsonIds(l.inbound_ids),
            current,
          );
          const nextEnable = revive
            ? willBeBundled && nextQuotaBytes! > 0
              ? false
              : true
            : unpauseToUnlimited || unpauseToSingle
              ? true
              : current.enable;
          const nextTotalGB =
            willBeBundled && nextQuotaBytes! > 0
              ? revive
                ? 0
                : current.totalGB
              : willBeBundled && nextQuotaBytes === 0
                ? 0
                : Math.round(volumeGb * GiB);
          await p.updateLimits(
            l.external_client_id,
            {
              totalGB: nextTotalGB,
              expiryTime: nextExp,
              enable: nextEnable,
              pooled: willBeBundled && nextQuotaBytes! > 0,
            },
            current,
          );
          const nextQuotaPaused =
            revive && willBeBundled && nextQuotaBytes! > 0
              ? 1
              : unpauseToUnlimited || unpauseToSingle
                ? 0
                : l.quota_paused;
          await e.DB.batch([
            ...(tr ? [meterUpdate(e, l, tr.up + tr.down)] : []),
            query(
              e,
              `UPDATE subscription_links
                  SET inbound_ids=?, volume_gb=?, duration_days=?, expires_at=?,
                      status=?, quota_paused=?, reminded_at=CASE WHEN ?!=expires_at THEN 0 ELSE reminded_at END
                WHERE id=?`,
              JSON.stringify(t.inbound_ids),
              volumeGb,
              nextDur,
              nextExp,
              revive ? "active" : l.status,
              nextQuotaPaused,
              nextExp,
              l.id,
            ),
          ]);
        } else {
          await run(
            e,
            `UPDATE subscription_links
                SET inbound_ids=?, volume_gb=?, duration_days=?, expires_at=?,
                    status=?, quota_paused=?, reminded_at=CASE WHEN ?!=expires_at THEN 0 ELSE reminded_at END
              WHERE id=?`,
            JSON.stringify(t.inbound_ids),
            volumeGb,
            nextDur,
            nextExp,
            revive ? "active" : l.status,
            0,
            nextExp,
            l.id,
          );
        }
      } else {
        const groups = t.all_groups ? [] : t.group_ids;
        const nextIpExp =
          l.ip_expires_at && nextExp > 0
            ? Math.min(l.ip_expires_at, nextExp)
            : l.ip_expires_at;
        if (l.external_client_id) {
          const p = await provider(e, l.panel_id, true);
          check(p.kind === "dn3-ui");
          const c = await p.linkedClient(l.external_client_id, l.client_name);
          if (c) {
            const limitEnd = nextIpExp || nextExp;
            const canBeActive = Boolean(
              l.client_ip && (!nextIpExp || nextIpExp > now),
            );
            const nextEnabled = revive
              ? willBeBundled && nextQuotaBytes! > 0
                ? false
                : canBeActive
              : unpauseToUnlimited || unpauseToSingle
                ? canBeActive
                : c.enabled;
            const nominal = Math.round(volumeGb * GB);
            const limitGb =
              willBeBundled && nextQuotaBytes! > 0
                ? c.limit_gb
                : willBeBundled && nextQuotaBytes === 0
                  ? 0
                  : nominal
                    ? Math.max(
                        1,
                        nominal - (metered(l, c.used_bytes) - c.used_bytes),
                      ) / GB
                    : 0;
            await p.updateClient(
              String(c.id),
              {
                all_groups: !groups.length,
                groups,
                limit_gb: limitGb,
                speed_mbps: willBeBundled ? 0 : t.speed_mbps,
                reset: willBeBundled ? "never" : t.reset_mode,
                expires: dnsDate(dnsPanelEnd(limitEnd)),
                enabled: nextEnabled,
              },
              c,
            );
            const nextStatus = revive
              ? canBeActive
                ? "active"
                : "pending_ip"
              : l.status;
            const nextQuotaPaused =
              revive && canBeActive && willBeBundled && nextQuotaBytes! > 0
                ? 1
                : unpauseToUnlimited || unpauseToSingle
                  ? 0
                  : l.quota_paused;
            await e.DB.batch([
              meterUpdate(e, l, c.used_bytes),
              query(
                e,
                `UPDATE subscription_links
                    SET group_ids=?, speed_mbps=?, reset_mode=?, volume_gb=?, duration_days=?,
                        expires_at=?, ip_expires_at=?, status=?, quota_paused=?,
                        reminded_at=CASE WHEN ?!=expires_at THEN 0 ELSE reminded_at END
                  WHERE id=?`,
                JSON.stringify(groups),
                t.speed_mbps,
                t.reset_mode,
                volumeGb,
                nextDur,
                nextExp,
                nextIpExp,
                nextStatus,
                nextQuotaPaused,
                nextExp,
                l.id,
              ),
            ]);
          } else {
            await run(
              e,
              `UPDATE subscription_links
                  SET external_client_id=NULL, client_ip=NULL, status='pending_ip',
                      ip_expires_at=0, ip_edge_verified=0, counter_bytes=0, quota_paused=0,
                      group_ids=?, speed_mbps=?, reset_mode=?, volume_gb=?, duration_days=?,
                      expires_at=?, reminded_at=CASE WHEN ?!=expires_at THEN 0 ELSE reminded_at END
                WHERE id=?`,
              JSON.stringify(groups),
              t.speed_mbps,
              t.reset_mode,
              volumeGb,
              nextDur,
              nextExp,
              nextExp,
              l.id,
            );
          }
        } else {
          await run(
            e,
            `UPDATE subscription_links
                SET group_ids=?, speed_mbps=?, reset_mode=?, volume_gb=?, duration_days=?,
                    expires_at=?, ip_expires_at=?, status=?, quota_paused=0,
                    reminded_at=CASE WHEN ?!=expires_at THEN 0 ELSE reminded_at END
              WHERE id=?`,
            JSON.stringify(groups),
            t.speed_mbps,
            t.reset_mode,
            volumeGb,
            nextDur,
            nextExp,
            nextIpExp,
            revive ? "pending_ip" : l.status,
            nextExp,
            l.id,
          );
        }
      }
    }

    // Phase B: Add new panels (upsert cleanly handles previously deleted panel rows)
    const lockUntil = now + 120000;
    for (const t of addedTargets) {
      const { expiresAt: newExp, durationDays: newDur } = resolveExpiry(
        null,
        t.kind,
      );
      const clientName = await newClientName(e, t);
      if (t.kind === "dn3-ui") {
        const groups = t.all_groups ? [] : t.group_ids;
        await run(
          e,
          `INSERT INTO subscription_links(subscription_id,panel_id,external_client_id,client_name,sub_id,client_ip,status,duration_days,volume_gb,inbound_ids,group_ids,speed_mbps,reset_mode,expires_at,reminded_at,locked_until,checked_at,ip_expires_at,ip_edge_verified,metered_bytes,counter_bytes,quota_paused)
           VALUES(?,?,NULL,?,NULL,NULL,'pending_ip',?,?,'[]',?,?,?,?,0,?,0,0,0,0,0,0)
           ON CONFLICT(subscription_id,panel_id) DO UPDATE SET
             external_client_id=NULL,client_name=excluded.client_name,sub_id=NULL,client_ip=NULL,
             status='pending_ip',duration_days=excluded.duration_days,volume_gb=excluded.volume_gb,
             inbound_ids='[]',group_ids=excluded.group_ids,speed_mbps=excluded.speed_mbps,
             reset_mode=excluded.reset_mode,expires_at=excluded.expires_at,reminded_at=0,
             locked_until=excluded.locked_until,checked_at=0,ip_expires_at=0,ip_edge_verified=0,
             metered_bytes=CASE WHEN ? THEN metered_bytes ELSE 0 END,counter_bytes=0,quota_paused=0`,
          sid,
          t.panel_id,
          clientName,
          newDur,
          volumeGb,
          JSON.stringify(groups),
          t.speed_mbps,
          t.reset_mode,
          newExp,
          lockUntil,
          Number(wasBundled && willBeBundled),
        );
      } else {
        const p = await provider(e, t.panel_id);
        check(p.kind === "3x-ui");
        const subId = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
        const pooledFinite = willBeBundled && nextQuotaBytes! > 0;
        await p.createClient({
          email: clientName,
          userLimit: sub.user_limit,
          days: newDur,
          gb: pooledFinite ? 1 / GiB : volumeGb,
          enabled: !pooledFinite,
          inboundIds: t.inbound_ids,
          subId,
          expiresAt: newExp,
        });
        await run(
          e,
          `INSERT INTO subscription_links(subscription_id,panel_id,external_client_id,client_name,sub_id,client_ip,status,duration_days,volume_gb,inbound_ids,group_ids,speed_mbps,reset_mode,expires_at,reminded_at,locked_until,checked_at,ip_expires_at,ip_edge_verified,metered_bytes,counter_bytes,quota_paused)
           VALUES(?,?,?,?,?,NULL,'active',?,?,?,'[]',0,'never',?,0,?,0,0,0,0,0,?)
           ON CONFLICT(subscription_id,panel_id) DO UPDATE SET
             external_client_id=excluded.external_client_id,client_name=excluded.client_name,
             sub_id=excluded.sub_id,client_ip=NULL,status='active',duration_days=excluded.duration_days,
             volume_gb=excluded.volume_gb,inbound_ids=excluded.inbound_ids,group_ids='[]',
             speed_mbps=0,reset_mode='never',expires_at=excluded.expires_at,reminded_at=0,
             locked_until=excluded.locked_until,checked_at=0,ip_expires_at=0,ip_edge_verified=0,
             metered_bytes=CASE WHEN ? THEN metered_bytes ELSE 0 END,counter_bytes=0,quota_paused=excluded.quota_paused`,
          sid,
          t.panel_id,
          clientName,
          clientName,
          subId,
          newDur,
          volumeGb,
          JSON.stringify(t.inbound_ids),
          newExp,
          lockUntil,
          Number(pooledFinite),
          Number(wasBundled && willBeBundled),
        );
      }
    }

    // Phase C: Delete removed panels only after A & B succeed
    for (const l of removedLinks) {
      let spent = l.metered_bytes;
      if (l.external_client_id) {
        const p = await provider(e, l.panel_id, true);
        if (p.kind === "dn3-ui") {
          const c = await p.linkedClient(l.external_client_id, l.client_name);
          if (c) {
            spent = metered(l, c.used_bytes);
            await p.deleteClient(String(c.id));
          }
        } else {
          const c = await p.getClient(l.external_client_id);
          check(c.subId === l.sub_id, "conflict", 409);
          if (wasBundled && willBeBundled) {
            const t = await p.getClientTraffic(l.external_client_id, l.counter_bytes);
            spent = metered(l, t.up + t.down);
          }
          await p.deleteClient(l.external_client_id);
        }
      }
      await run(
        e,
        `UPDATE subscription_links
            SET status='deleted',external_client_id=NULL,client_ip=NULL,
                ip_expires_at=0,ip_edge_verified=0,metered_bytes=?,counter_bytes=0,quota_paused=0
          WHERE id=?`,
        wasBundled && willBeBundled ? spent : 0,
        l.id,
      );
    }

    // Phase D: Finalize subscription quota & status
    await e.DB.batch([
      ...(!willBeBundled ? [resetRetiredMeters(e, sid)] : []),
      query(
        e,
        "UPDATE subscriptions SET quota_bytes=?,quota_checked_at=0 WHERE id=?",
        nextQuotaBytes,
        sid,
      ),
      refreshStatus(e, sid),
    ]);
    if (willBeBundled && nextQuotaBytes! > 0) {
      await reconcileQuota(e, sid, nextQuotaBytes!, now);
    }
    await audit(e, actor, "edit-sub:" + sid);
    return { status: "subUpdated" as const };
  } finally {
    await unlockLinks(e, sid);
  }
}
