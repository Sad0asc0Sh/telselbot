import {
  check,
  field,
  https,
  integer,
  one,
  Problem,
  query,
  required,
  rows,
  run,
  seal,
  type Env,
  type Panel,
  type Target,
} from "../core";
import { adjust, cancelPendingCard, getOrder } from "../financial";
import { options, provider } from "../providers";
import { publicDns } from "../providers/dn3ui";
import {
  service,
  links,
  finalizePaidOrder,
  notifyOrder,
} from "../payments/fulfill";
import { checkout, review } from "../payments";
import { saveSettings, settings, schema } from "../config/settings-schema";
import { dict, languages, updateLanguage } from "../i18n";
import { setMenuButton } from "../telegram/api";
import { expirePortalSessions } from "./portal-access";
import {
  getAdminSubscription,
  resetServiceUsage,
  updateSubscription,
} from "./subscription-admin";
import {
  revokeServiceAccess,
  toggleServiceEnabled,
} from "./subscriptions";
import { ticket, messages, setTicketStatus } from "./tickets";
import { toJalaliMonthDay, tehranDayStart } from "../utils/jalali";
import { DAY } from "../core";
type Data = Record<string, unknown>;
const enabled = (b: unknown) => Number(b === true || b === 1);
export async function savePanel(e: Env, d: Data) {
  const id = d.id ? integer(d.id) : null;
  const name = field(d.name),
    kind = d.kind;
  check(kind === "3x-ui" || kind === "dn3-ui");
  const base = https(field(d.base_url, 1000)).replace(
    kind === "dn3-ui" ? /\/api\/v1$/i : /\/panel\/api$/i,
    "",
  );
  const sub = kind === "3x-ui" ? https(field(d.sub_base_url, 1000)) : "";
  const old = id
    ? await required<Panel>(e, "SELECT * FROM panels WHERE id=?", id)
    : null;
  if (old) check(old.kind === kind, "conflict");
  const token = d.token
    ? await seal(e, field(d.token, 2048), "panel:" + base)
    : old?.base_url === base
      ? old.token
      : null;
  check(token, "setup");
  const dnsEndpoints =
    kind === "dn3-ui"
      ? d.dns_endpoints === undefined
        ? (old?.dns_endpoints ?? "{}")
        : JSON.stringify(publicDns(d.dns_endpoints))
      : "{}";
  const p = await required<{ id: number }>(
    e,
    `INSERT INTO panels(id,name,kind,base_url,sub_base_url,token,enabled,dns_endpoints) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,base_url=excluded.base_url,sub_base_url=excluded.sub_base_url,token=excluded.token,enabled=excluded.enabled,dns_endpoints=excluded.dns_endpoints RETURNING id`,
    id,
    name,
    kind,
    base,
    sub,
    token,
    enabled(d.enabled ?? true),
    dnsEndpoints,
  );
  await Promise.all(
    ["options:", "dns:"].map((k) =>
      e.CACHE.delete(k + p.id).catch(() => undefined),
    ),
  );
  return p;
}
function decimals(x: unknown) {
  const n = Number(x);
  check(Number.isFinite(n) && n >= 0 && n <= 1e6);
  return n;
}
async function target(e: Env, x: Data) {
  const id = integer(x.panel_id),
    p = await required<Panel>(
      e,
      "SELECT kind FROM panels WHERE id=? AND enabled=1",
      id,
    );
  const ids = p.kind === "3x-ui" ? x.inbound_ids : x.group_ids;
  check(
    Array.isArray(ids) &&
      ids.length <= 8 &&
      (ids.length || (p.kind === "dn3-ui" && x.all_groups === true)),
  );
  const available = await options(e, id);
  check(
    ids.every((v) => available.some((a) => a.id === integer(v))) &&
      new Set(ids).size === ids.length,
    "invalid",
  );
  const mode = String(x.reset_mode || "never");
  check(["never", "day", "week", "month"].includes(mode));
  return [
    id,
    JSON.stringify(p.kind === "3x-ui" ? ids : []),
    JSON.stringify(p.kind === "dn3-ui" ? ids : []),
    decimals(x.speed_mbps ?? 0),
    mode,
  ];
}
export async function savePlan(e: Env, d: Data) {
  check(Array.isArray(d.targets) && d.targets.length && d.targets.length <= 3);
  const id = d.id ? integer(d.id) : null;
  const prior = id ? await required<{ user_limit: number }>(
    e, "SELECT user_limit FROM plans WHERE id=? AND deleted_at IS NULL", id,
  ) : null;
  const limit = d.user_limit === undefined ? prior?.user_limit ?? 0 : integer(d.user_limit, 0, 2147483647);
  const targets = await Promise.all(d.targets.map((x) => target(e, x)));
  check(new Set(targets.map((t) => t[0])).size === targets.length);
  check(targets.reduce((n, t) => n + JSON.parse(String(t[1])).length, 0) <= 8);
  const categoryId = integer(d.category_id);
  await required(
    e,
    "SELECT id FROM categories WHERE id=? AND deleted_at IS NULL",
    categoryId,
  );
  if (
    id &&
    (await one(e, "SELECT id FROM orders WHERE plan_id=? LIMIT 1", id))
  ) {
    const old = await rows<Target>(
      e,
      "SELECT * FROM plan_targets WHERE plan_id=? ORDER BY panel_id",
      id,
    );
    check(
      old
        .map((x) => x.panel_id)
        .sort()
        .join() ===
        targets
          .map((x) => x[0])
          .sort()
          .join(),
      "conflict",
    );
  }
  const q = query(
    e,
    `INSERT INTO plans(id,category_id,name,price,duration_days,volume_gb,start_on_first_use,trial,enabled,user_limit) VALUES(?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET category_id=excluded.category_id,name=excluded.name,price=excluded.price,duration_days=excluded.duration_days,volume_gb=excluded.volume_gb,start_on_first_use=excluded.start_on_first_use,trial=excluded.trial,enabled=excluded.enabled,user_limit=excluded.user_limit RETURNING id`,
    id,
    categoryId,
    field(d.name),
    integer(d.price, 0, 1e12),
    integer(d.duration_days, 0, 36500),
    decimals(d.volume_gb),
    enabled(d.start_on_first_use),
    enabled(d.trial),
    enabled(d.enabled ?? true),
    limit,
  );
  // D1 serializes the batch. For a new plan, MAX(id) is the just-inserted autoincrement key.
  const result = await e.DB.batch([
    q,
    ...(id ? [query(e, "DELETE FROM plan_targets WHERE plan_id=?", id)] : []),
    ...targets.map((t) =>
      query(
        e,
        "INSERT INTO plan_targets VALUES(COALESCE(?,(SELECT MAX(id) FROM plans)),?,?,?,?,?)",
        id,
        ...t,
      ),
    ),
  ]);
  return result[0].results[0];
}
export async function deletePlan(e: Env, id: number) {
  await required(
    e,
    "SELECT id FROM plans WHERE id=? AND deleted_at IS NULL",
    id,
  );
  const archive = async () => {
    const [, updated] = await e.DB.batch([
      query(e, "DELETE FROM plan_targets WHERE plan_id=?", id),
      query(
        e,
        "UPDATE plans SET enabled=0,deleted_at=? WHERE id=? AND deleted_at IS NULL",
        Date.now(),
        id,
      ),
    ]);
    check(updated.meta.changes === 1, "missing", 404);
    return { status: "planArchived" as const };
  };
  const inUse =
    Boolean(
      await one(e, "SELECT id FROM subscriptions WHERE plan_id=? LIMIT 1", id),
    ) ||
    Boolean(
      await one(
        e,
        "SELECT id FROM orders WHERE plan_id=? AND status!='rejected' LIMIT 1",
        id,
      ),
    );
  if (inUse) return archive();
  try {
    const [, , removed] = await e.DB.batch([
      query(
        e,
        "UPDATE orders SET plan_id=NULL WHERE plan_id=? AND status='rejected'",
        id,
      ),
      query(e, "DELETE FROM plan_targets WHERE plan_id=?", id),
      query(e, "DELETE FROM plans WHERE id=? AND deleted_at IS NULL", id),
    ]);
    check(removed.meta.changes === 1, "missing", 404);
    return { status: "planDeleted" as const };
  } catch (err) {
    if (/FOREIGN KEY constraint failed/i.test(String(err))) return archive();
    throw err;
  }
}
export async function deleteCategory(e: Env, id: number) {
  await required(
    e,
    "SELECT id FROM categories WHERE id=? AND deleted_at IS NULL",
    id,
  );
  check(
    !(await one(
      e,
      "SELECT id FROM plans WHERE category_id=? AND deleted_at IS NULL LIMIT 1",
      id,
    )),
    "categoryInUse",
    409,
  );
  const archive = async () => {
    const updated = await run(
      e,
      "UPDATE categories SET enabled=0,deleted_at=? WHERE id=? AND deleted_at IS NULL",
      Date.now(),
      id,
    );
    check(updated === 1, "missing", 404);
  };
  if (await one(e, "SELECT id FROM plans WHERE category_id=? LIMIT 1", id)) {
    await archive();
    return;
  }
  try {
    const removed = await run(
      e,
      "DELETE FROM categories WHERE id=? AND deleted_at IS NULL",
      id,
    );
    check(removed === 1, "missing", 404);
  } catch (err) {
    if (/FOREIGN KEY constraint failed/i.test(String(err))) {
      check(
        !(await one(
          e,
          "SELECT id FROM plans WHERE category_id=? AND deleted_at IS NULL LIMIT 1",
          id,
        )),
        "categoryInUse",
        409,
      );
      await archive();
      return;
    }
    throw err;
  }
}
const lists: Record<string, string> = {
  panels:
    "SELECT id,name,kind,base_url,sub_base_url,enabled,health,checked_at,dns_endpoints FROM panels ORDER BY id DESC",
  categories:
    "SELECT c.*,(SELECT COUNT(*) FROM plans p WHERE p.category_id=c.id AND p.deleted_at IS NULL) AS plan_count FROM categories c WHERE c.deleted_at IS NULL ORDER BY c.id DESC",
  plans: `SELECT p.*,c.name AS category_name,
    (SELECT COUNT(*) FROM subscriptions s WHERE s.plan_id=p.id AND s.status NOT IN ('deleted','expired')) AS active_subs,
    (SELECT COUNT(*) FROM subscriptions s WHERE s.plan_id=p.id) AS total_subs,
    (SELECT COUNT(*) FROM orders o WHERE o.plan_id=p.id AND o.status!='rejected') AS linked_orders,
    (SELECT json_group_array(json_object('panel_id',panel_id,'inbound_ids',json(inbound_ids),'group_ids',json(group_ids),'speed_mbps',speed_mbps,'reset_mode',reset_mode)) FROM plan_targets WHERE plan_id=p.id) targets
  FROM plans p LEFT JOIN categories c ON c.id=p.category_id
  WHERE p.deleted_at IS NULL
  ORDER BY p.id DESC`,
  users: `SELECT u.*,(SELECT COUNT(*) FROM subscriptions s WHERE s.telegram_id=u.telegram_id AND s.status IN ('active','pending_ip')) AS active_subs,(SELECT COUNT(*) FROM orders o WHERE o.telegram_id=u.telegram_id AND o.status='fulfilled') AS orders_count FROM users u ORDER BY u.telegram_id DESC`,
  tickets: `SELECT t.*,u.name AS user_name,(SELECT body FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_body,(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id=t.id) AS msg_count FROM tickets t LEFT JOIN users u ON u.telegram_id=t.telegram_id ORDER BY t.id DESC`,
  discounts: "SELECT * FROM discount_codes ORDER BY rowid DESC",
  audit: "SELECT * FROM audit_logs ORDER BY id DESC",
  broadcast: "SELECT * FROM broadcasts ORDER BY id DESC",
};
export async function adminRead(e: Env, key: string, id?: string, page = 0, archived = false) {
  const offset = integer(page, 0, 10000) * 40;
  if (key === "stats") {
    const now = Date.now();
    const todayStart = tehranDayStart(now);
    const weekStart = todayStart - 6 * DAY;
    const prevWeekStart = weekStart - 7 * DAY;
    const monthStart = todayStart - 29 * DAY;
    const [counts, revenue, dailyRows] = await Promise.all([
      required<Record<string, number>>(
        e,
        `SELECT
          (SELECT count(*) FROM users) AS users,
          (SELECT count(*) FROM panels WHERE enabled=1) AS activePanels,
          (SELECT count(*) FROM panels WHERE enabled=1 AND health='offline') AS offlinePanels,
          (SELECT count(*) FROM orders WHERE status='review') AS pendingReview,
          (SELECT count(*) FROM orders WHERE status='failed') AS failedOrders,
          (SELECT count(*) FROM tickets WHERE status='open') AS openTickets,
          (SELECT count(*) FROM subscriptions WHERE status IN ('active','pending_ip')) AS activeSubs`,
      ),
      required<Record<string, number>>(
        e,
        `SELECT
          COALESCE(SUM(CASE WHEN status IN ('paid','processing','fulfilled') AND created_at>=? THEN amount ELSE 0 END),0) AS revenueToday,
          COALESCE(SUM(CASE WHEN status IN ('paid','processing','fulfilled') AND created_at>=? THEN amount ELSE 0 END),0) AS revenueMonth,
          COALESCE(SUM(CASE WHEN status IN ('paid','processing','fulfilled') AND created_at>=? AND created_at<? THEN amount ELSE 0 END),0) AS revenuePrevWeek,
          COALESCE(SUM(CASE WHEN status IN ('paid','processing','fulfilled') AND kind='topup' AND created_at>=? THEN amount ELSE 0 END),0) AS topupTotal,
          COALESCE(SUM(CASE WHEN status IN ('paid','processing','fulfilled') AND kind!='topup' AND created_at>=? THEN amount ELSE 0 END),0) AS orderTotal
        FROM orders`,
        todayStart,
        monthStart,
        prevWeekStart,
        weekStart,
        monthStart,
        monthStart,
      ),
      rows<{ day_idx: number; orders: number; topups: number; count: number }>(
        e,
        `SELECT CAST((created_at - ?) / 86400000 AS INTEGER) AS day_idx,
          COALESCE(SUM(CASE WHEN kind!='topup' THEN amount ELSE 0 END),0) AS orders,
          COALESCE(SUM(CASE WHEN kind='topup' THEN amount ELSE 0 END),0) AS topups,
          COUNT(*) AS count
         FROM orders
         WHERE status IN ('paid','processing','fulfilled') AND created_at>=?
         GROUP BY day_idx`,
        weekStart,
        weekStart,
      ),
    ]);
    const daily = Array.from({ length: 7 }, (_, i) => {
      const ts = weekStart + i * DAY;
      const r = dailyRows.find((d) => d.day_idx === i);
      const orders = r?.orders ?? 0;
      const topups = r?.topups ?? 0;
      return {
        label: toJalaliMonthDay(ts),
        orders,
        topups,
        total: orders + topups,
        count: r?.count ?? 0,
      };
    });
    return { ...counts, ...revenue, daily };
  }
  if (key === "settings") return settings(e, true);
  if (key === "schema") return schema;
  if (key === "languages") return languages(e);
  if (key === "translations")
    return rows(
      e,
      "SELECT key,value FROM translations WHERE lang=? LIMIT 600",
      id,
    );
  if (key === "options") return options(e, integer(id), true);
  if (key === "ip_limit_check") {
    const panel = await provider(e, integer(id), true);
    check(panel.kind === "3x-ui");
    return { status: await panel.ipLimitStatus() };
  }
  if (key === "dns_check") {
    const panel = await provider(e, integer(id), true);
    check(panel.kind === "dn3-ui");
    return panel.checkIngress();
  }
  if (key === "messages") return messages(e, integer(id));
  if (key === "subscription") return getAdminSubscription(e, field(id));
  if (key === "user") {
    const uid = integer(id);
    const [profile, servicesList, ordersList, txs] = await Promise.all([
      required(
        e,
        `SELECT u.*,(SELECT COUNT(*) FROM subscriptions s WHERE s.telegram_id=u.telegram_id AND s.status IN ('active','pending_ip')) AS active_subs,(SELECT COUNT(*) FROM orders o WHERE o.telegram_id=u.telegram_id AND o.status='fulfilled') AS orders_count,(SELECT COALESCE(SUM(amount),0) FROM orders o WHERE o.telegram_id=u.telegram_id AND o.status IN ('paid','processing','fulfilled') AND o.kind!='topup') AS total_spent,(SELECT COALESCE(SUM(amount),0) FROM orders o WHERE o.telegram_id=u.telegram_id AND o.status IN ('paid','processing','fulfilled') AND o.kind='topup') AS total_topup FROM users u WHERE u.telegram_id=?`,
        uid,
      ),
      rows(
        e,
        "SELECT s.*,p.name,(p.trial=1 OR o.kind='trial') AS trial,(p.enabled AND c.enabled AND p.deleted_at IS NULL AND c.deleted_at IS NULL) AS renewable FROM subscriptions s JOIN plans p ON p.id=s.plan_id JOIN categories c ON c.id=p.category_id JOIN orders o ON o.id=s.order_id WHERE s.telegram_id=? AND s.status!='deleted' ORDER BY s.created_at DESC LIMIT 30",
        uid,
      ),
      rows(
        e,
        "SELECT o.id,o.kind,COALESCE(p.name, CASE WHEN json_valid(o.snapshot) THEN json_extract(o.snapshot, '$.plan.name') END) AS plan_name,o.amount,o.method,o.status,o.created_at FROM orders o LEFT JOIN plans p ON p.id=o.plan_id WHERE o.telegram_id=? ORDER BY o.created_at DESC LIMIT 20",
        uid,
      ),
      rows(
        e,
        "SELECT kind,amount,created_at FROM transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT 20",
        uid,
      ),
    ]);
    return {
      user: profile,
      services: servicesList,
      orders: ordersList,
      transactions: txs,
    };
  }
  if (key === "services")
    return rows(
      e,
      "SELECT s.*,p.name,(p.trial=1 OR o.kind='trial') AS trial FROM subscriptions s JOIN plans p ON p.id=s.plan_id JOIN orders o ON o.id=s.order_id WHERE s.telegram_id=? ORDER BY s.created_at DESC LIMIT 40 OFFSET ?",
      integer(id),
      offset,
    );
  if (key === "users" && id) {
    const q = id.trim();
    if (q === "active" || q === "banned")
      return rows(
        e,
        `SELECT u.*,(SELECT COUNT(*) FROM subscriptions s WHERE s.telegram_id=u.telegram_id AND s.status IN ('active','pending_ip')) AS active_subs,(SELECT COUNT(*) FROM orders o WHERE o.telegram_id=u.telegram_id AND o.status='fulfilled') AS orders_count FROM users u WHERE u.banned=? ORDER BY u.telegram_id DESC LIMIT 40 OFFSET ?`,
        q === "banned" ? 1 : 0,
        offset,
      );
    const like = "%" + q + "%";
    return rows(
      e,
      `SELECT u.*,(SELECT COUNT(*) FROM subscriptions s WHERE s.telegram_id=u.telegram_id AND s.status IN ('active','pending_ip')) AS active_subs,(SELECT COUNT(*) FROM orders o WHERE o.telegram_id=u.telegram_id AND o.status='fulfilled') AS orders_count FROM users u WHERE CAST(u.telegram_id AS TEXT) LIKE ? OR u.name LIKE ? ORDER BY u.telegram_id DESC LIMIT 40 OFFSET ?`,
      like,
      like,
      offset,
    );
  }
  if (key === "orders") {
    const q = id?.trim();
    const select = `SELECT o.id,o.telegram_id,u.name AS user_name,o.kind,COALESCE(p.name, CASE WHEN json_valid(o.snapshot) THEN json_extract(o.snapshot, '$.plan.name') END) AS plan_name,o.amount,o.method,o.status,o.receipt,o.photo,o.created_at,o.subscription_id,o.archived_at,s.status AS sub_status,s.sub_token AS sub_token,pa.alias AS portal_alias FROM orders o LEFT JOIN users u ON u.telegram_id=o.telegram_id LEFT JOIN plans p ON p.id=o.plan_id LEFT JOIN subscriptions s ON s.id=o.subscription_id LEFT JOIN portal_access pa ON pa.subscription_id=s.id WHERE o.archived_at IS ${archived ? "NOT " : ""}NULL`;
    if (!q)
      return rows(e, `${select} ORDER BY ${archived ? "o.archived_at" : "o.created_at"} DESC,o.id DESC LIMIT 40 OFFSET ?`, offset);
    if (
      !archived &&
      [
        "pending",
        "review",
        "paid",
        "processing",
        "fulfilled",
        "rejected",
        "failed",
      ].includes(q)
    )
      return rows(
        e,
        `${select} AND o.status=? ORDER BY o.updated_at DESC,o.id DESC LIMIT 40 OFFSET ?`,
        q,
        offset,
      );
    const like = "%" + q + "%";
    return rows(
      e,
      `${select} AND (o.id LIKE ? OR CAST(o.telegram_id AS TEXT) LIKE ? OR u.name LIKE ?) ORDER BY o.created_at DESC,o.id DESC LIMIT 40 OFFSET ?`,
      like,
      like,
      like,
      offset,
    );
  }
  if (key === "tickets" && id && ["open", "closed"].includes(id))
    return rows(
      e,
      `SELECT t.*,u.name AS user_name,(SELECT body FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_body,(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id=t.id) AS msg_count FROM tickets t LEFT JOIN users u ON u.telegram_id=t.telegram_id WHERE t.status=? ORDER BY t.id DESC LIMIT 40 OFFSET ?`,
      id,
      offset,
    );
  if (key === "audit" && id) {
    const like = "%" + id.trim() + "%";
    return rows(
      e,
      "SELECT * FROM audit_logs WHERE actor LIKE ? OR action LIKE ? ORDER BY id DESC LIMIT 40 OFFSET ?",
      like,
      like,
      offset,
    );
  }
  if (key === "broadcast") {
    const [jobs, totalRow] = await Promise.all([
      rows<Record<string, unknown>>(
        e,
        lists.broadcast + " LIMIT 40 OFFSET ?",
        offset,
      ),
      required<{ total: number }>(
        e,
        "SELECT COUNT(*) AS total FROM users WHERE banned=0",
      ),
    ]);
    return jobs.map((j) => ({ ...j, total_users: totalRow.total }));
  }
  check(Object.hasOwn(lists, key), "missing", 404);
  return rows(e, lists[key] + " LIMIT 40 OFFSET ?", offset);
}
export async function removeService(e: Env, sid: string) {
  check(
    !(await one(
      e,
      `SELECT id FROM orders WHERE (subscription_id=? OR id=?) AND status IN ('pending','review','processing','paid','failed') LIMIT 1`,
      sid,
      sid,
    )),
    "busy",
  );
  const now = Date.now();
  check(
    await run(
      e,
      `UPDATE subscription_links SET locked_until=? WHERE subscription_id=? AND NOT EXISTS(SELECT 1 FROM subscription_links WHERE subscription_id=? AND locked_until>?)`,
      now + 90000,
      sid,
      sid,
      now,
    ),
    "busy",
  );
  try {
    const current = await links(e, sid);
    for (const l of current) {
      if (l.status === "deleted") continue;
      if (l.external_client_id) {
        const p = await provider(e, l.panel_id, true);
        if (p.kind === "dn3-ui")
          check(
            (await p.getClient(l.external_client_id)).name === l.client_name,
            "conflict",
          );
        else
          check(
            (await p.getClient(l.external_client_id)).subId === l.sub_id,
            "conflict",
          );
        await p.deleteClient(l.external_client_id);
      }
      await run(
        e,
        "UPDATE subscription_links SET status='deleted',external_client_id=NULL,client_ip=NULL WHERE id=?",
        l.id,
      );
    }
    await e.DB.batch([
      query(e, "UPDATE subscriptions SET status='deleted' WHERE id=?", sid),
      ...expirePortalSessions(e, sid),
    ]);
  } finally {
    await run(
      e,
      "UPDATE subscription_links SET locked_until=0 WHERE subscription_id=?",
      sid,
    );
  }
}
export async function adminWrite(
  e: Env,
  key: string,
  d: Data,
  actor = "admin",
) {
  switch (key) {
    case "settings": {
      const previous = Object.hasOwn(d, "miniapp_enabled")
        ? (await settings(e, true)).miniapp_enabled
        : undefined;
      await saveSettings(e, d);
      if (previous !== undefined && previous !== String(d.miniapp_enabled))
        await setMenuButton(e, await settings(e, true), dict("fa")).catch(
          () => undefined,
        );
      break;
    }
    case "languages":
      await updateLanguage(e, field(d.code), d);
      break;
    case "panels":
      return savePanel(e, d);
    case "plans":
      return savePlan(e, d);
    case "categories": {
      const id = d.id ? integer(d.id) : null;
      if (id)
        await required(
          e,
          "SELECT id FROM categories WHERE id=? AND deleted_at IS NULL",
          id,
        );
      return required(
        e,
        "INSERT INTO categories(id,name,enabled) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,enabled=excluded.enabled RETURNING id",
        id,
        field(d.name),
        enabled(d.enabled ?? true),
      );
    }
    case "discounts":
      try {
        await run(
          e,
          "INSERT INTO discount_codes(code,percent,max_uses,expires_at) VALUES(?,?,?,?) ON CONFLICT(code) DO UPDATE SET percent=excluded.percent,max_uses=excluded.max_uses,expires_at=excluded.expires_at",
          field(d.code, 40).toUpperCase(),
          integer(d.percent, 1, 100),
          integer(d.max_uses),
          integer(d.expires_at ?? 0, 0),
        );
      } catch (err) {
        if (/CHECK constraint failed/i.test(String(err)))
          throw new Problem("conflict", 409);
        throw err;
      }
      break;
    case "broadcast":
      await run(
        e,
        "INSERT INTO broadcasts(body) VALUES(?)",
        field(d.body, 3500),
      );
      break;
    case "ban":
      await run(
        e,
        "UPDATE users SET banned=? WHERE telegram_id=?",
        enabled(d.banned),
        integer(d.telegram_id),
      );
      break;
    case "adjust":
      await adjust(
        e,
        integer(d.telegram_id),
        integer(d.delta, -1e12, 1e12),
        field(d.key),
      );
      break;
    case "delete":
      await removeService(e, field(d.id));
      break;
    case "subscription_update":
      return updateSubscription(e, field(d.id), d, actor);
    case "subscription_toggle": {
      const enable = Boolean(d.enabled);
      await toggleServiceEnabled(e, field(d.id), enable, actor, true);
      return {
        status: enable ? "serviceEnabledMsg" : "serviceDisabledMsg",
      };
    }
    case "subscription_reset":
      return resetServiceUsage(e, field(d.id), actor);
    case "subscription_revoke": {
      const res = await revokeServiceAccess(e, field(d.id), actor, true);
      return { ...res, status: "cutAccessDone" };
    }
    case "reply":
      return ticket(e, 0, integer(d.id), field(d.body, 1800), true);
    case "close":
      await setTicketStatus(e, integer(d.id), "closed");
      break;
    case "reopen":
      await setTicketStatus(e, integer(d.id), "open");
      break;
    case "panel_toggle":
      await run(
        e,
        "UPDATE panels SET enabled=? WHERE id=?",
        enabled(d.enabled),
        integer(d.id),
      );
      break;
    case "plan_toggle":
      check(
        await run(
          e,
          "UPDATE plans SET enabled=? WHERE id=? AND deleted_at IS NULL",
          enabled(d.enabled),
          integer(d.id),
        ),
        "missing",
        404,
      );
      break;
    case "plan_delete":
      return deletePlan(e, integer(d.id));
    case "category_toggle":
      check(
        await run(
          e,
          "UPDATE categories SET enabled=? WHERE id=? AND deleted_at IS NULL",
          enabled(d.enabled),
          integer(d.id),
        ),
        "missing",
        404,
      );
      break;
    case "category_delete":
      await deleteCategory(e, integer(d.id));
      return { status: "categoryDeleted" };
    case "message": {
      const { send, escHtml } = await import("../telegram/api");
      const { locale } = await import("../i18n");
      const targetId = integer(d.telegram_id);
      const targetUser = await one<{ lang: string }>(
        e,
        "SELECT lang FROM users WHERE telegram_id=?",
        targetId,
      );
      const { t } = await locale(e, targetUser?.lang || "fa");
      await send(
        e,
        targetId,
        `✉️ <b>${escHtml(t.supportReply)}</b>\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n${escHtml(field(d.body, 3000))}`,
        [],
        undefined,
        { parse_mode: "HTML" },
      );
      return { status: "messageSent" };
    }
    case "order_cancel": {
      const id = field(d.id);
      check(await cancelPendingCard(e, id), "busy", 409);
      await notifyOrder(e, await getOrder(e, id)).catch(() => undefined);
      return { status: "orderCancelled" };
    }
    case "order_archive": {
      check(
        await run(
          e,
          "UPDATE orders SET archived_at=COALESCE(archived_at,?) WHERE id=? AND status='rejected'",
          Date.now(),
          field(d.id),
        ),
        "orderArchiveUnavailable",
        409,
      );
      return { status: "orderArchived" };
    }
    case "order_restore": {
      check(
        await run(
          e,
          "UPDATE orders SET archived_at=NULL WHERE id=? AND archived_at IS NOT NULL AND status IN ('fulfilled','rejected')",
          field(d.id),
        ),
        "orderArchiveUnavailable",
        409,
      );
      return { status: "orderRestored" };
    }
    case "approve":
    case "reject":
    case "retry":
    case "renew": {
      const id = field(d.id);
      const o =
        key === "renew"
          ? await checkout(
              e,
              (await service(e, id)).telegram_id,
              {
                key: field(d.key),
                subscription: id,
                mode:
                  d.mode === "carry"
                    ? "carry"
                    : d.mode === "full"
                      ? "full"
                      : "incremental",
                method: "admin",
              },
              true,
            )
          : key === "retry"
            ? await finalizePaidOrder(e, id, true)
            : await review(e, id, key === "approve");
      await notifyOrder(e, o).catch(() => undefined);
      return { status: o.status };
    }
    default:
      check(false, "missing", 404);
  }
  return { ok: true };
}
