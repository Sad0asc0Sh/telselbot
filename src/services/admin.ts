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
import { adjust } from "../financial";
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
import { languages, updateLanguage } from "../i18n";
import { ticket, messages } from "./tickets";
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
  const targets = await Promise.all(d.targets.map((x) => target(e, x)));
  check(new Set(targets.map((t) => t[0])).size === targets.length);
  check(targets.reduce((n, t) => n + JSON.parse(String(t[1])).length, 0) <= 8);
  const id = d.id ? integer(d.id) : null;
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
    `INSERT INTO plans(id,category_id,name,price,duration_days,volume_gb,start_on_first_use,trial,enabled) VALUES(?,?,?,?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET category_id=excluded.category_id,name=excluded.name,price=excluded.price,duration_days=excluded.duration_days,volume_gb=excluded.volume_gb,start_on_first_use=excluded.start_on_first_use,trial=excluded.trial,enabled=excluded.enabled RETURNING id`,
    id,
    integer(d.category_id),
    field(d.name),
    integer(d.price, 0, 1e12),
    integer(d.duration_days, 0, 36500),
    decimals(d.volume_gb),
    enabled(d.start_on_first_use),
    enabled(d.trial),
    enabled(d.enabled ?? true),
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
const lists: Record<string, string> = {
  panels:
    "SELECT id,name,kind,base_url,sub_base_url,enabled,health,checked_at,dns_endpoints FROM panels ORDER BY id DESC",
  categories: "SELECT * FROM categories ORDER BY id DESC",
  plans: `SELECT p.*,(SELECT json_group_array(json_object('panel_id',panel_id,'inbound_ids',json(inbound_ids),'group_ids',json(group_ids),'speed_mbps',speed_mbps,'reset_mode',reset_mode)) FROM plan_targets WHERE plan_id=p.id) targets FROM plans p ORDER BY id DESC`,
  users: "SELECT * FROM users ORDER BY telegram_id DESC",
  orders:
    "SELECT id,telegram_id,kind,amount,method,status,receipt,photo,created_at,subscription_id FROM orders ORDER BY created_at DESC",
  tickets: "SELECT * FROM tickets ORDER BY id DESC",
  discounts: "SELECT * FROM discount_codes ORDER BY rowid DESC",
  audit: "SELECT * FROM audit_logs ORDER BY id DESC",
  broadcast: "SELECT * FROM broadcasts ORDER BY id DESC",
};
export async function adminRead(e: Env, key: string, id?: string, page = 0) {
  if (key === "stats")
    return required(
      e,
      "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM panels WHERE enabled=1) AS activePanels,(SELECT count(*) FROM orders WHERE status='review') AS pendingReview",
    );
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
  if (key === "messages") return messages(e, integer(id));
  if (key === "services")
    return rows(
      e,
      "SELECT s.*,p.name,(p.trial=1 OR o.kind='trial') AS trial FROM subscriptions s JOIN plans p ON p.id=s.plan_id JOIN orders o ON o.id=s.order_id WHERE s.telegram_id=? ORDER BY s.created_at DESC LIMIT 40 OFFSET ?",
      integer(id),
      page * 40,
    );
  if (key === "users" && id)
    return rows(e, "SELECT * FROM users WHERE telegram_id=?", integer(id));
  if (key === "orders" && id === "review")
    return rows(
      e,
      "SELECT id,telegram_id,kind,amount,method,status,receipt,photo,created_at FROM orders WHERE status='review' ORDER BY updated_at LIMIT 40 OFFSET ?",
      page * 40,
    );
  check(Object.hasOwn(lists, key), "missing", 404);
  return rows(
    e,
    lists[key] + " LIMIT 40 OFFSET ?",
    integer(page, 0, 10000) * 40,
  );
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
    await run(e, "UPDATE subscriptions SET status='deleted' WHERE id=?", sid);
  } finally {
    await run(
      e,
      "UPDATE subscription_links SET locked_until=0 WHERE subscription_id=?",
      sid,
    );
  }
}
export async function adminWrite(e: Env, key: string, d: Data) {
  switch (key) {
    case "settings":
      await saveSettings(e, d);
      break;
    case "languages":
      await updateLanguage(e, field(d.code), d);
      break;
    case "panels":
      return savePanel(e, d);
    case "plans":
      return savePlan(e, d);
    case "categories":
      return required(
        e,
        "INSERT INTO categories(id,name,enabled) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,enabled=excluded.enabled RETURNING id",
        d.id ? integer(d.id) : null,
        field(d.name),
        enabled(d.enabled ?? true),
      );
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
    case "reply":
      return ticket(e, 0, integer(d.id), field(d.body, 1800), true);
    case "close":
      await run(
        e,
        "UPDATE tickets SET status='closed' WHERE id=?",
        integer(d.id),
      );
      break;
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
