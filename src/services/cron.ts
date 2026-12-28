import {
  audit,
  DAY,
  one,
  query,
  rows,
  run,
  subscriptionUrls,
  type Env,
  type Link,
} from "../core";
import { on, settings, type Settings } from "../config/settings-schema";
import { provider } from "../providers";
import { GB } from "../providers/dn3ui";
import { GiB } from "../providers/threexui";
import { btn, escHtml, send, urlBtn } from "../telegram/api";
import { locale } from "../i18n";
import { toJalali } from "../utils/jalali";
import { refreshStatus } from "./dns";
import { metered, meterUpdate } from "./quota";
import { sendBackup } from "./backup";
import { expirePortalSessions, shortPortal } from "./portal-access";
import { cancelPendingCard, getOrder, settle } from "../financial";
import { finalizePaidOrder, notifyOrder } from "../payments/fulfill";
async function saveCursor(e: Env, key: string, value: object) {
  await run(
    e,
    "INSERT OR REPLACE INTO jobs VALUES(?,?)",
    key,
    JSON.stringify(value),
  );
}
async function backups(e: Env, s: Settings, now: number) {
  if (!on(s, "backup_enabled")) return false;
  const row = await one<{ value: string }>(
    e,
    "SELECT value FROM jobs WHERE key='backup'",
  );
  const cursor: { time: number; last: number } = row
    ? JSON.parse(row.value)
    : { time: 0, last: -1 };
  if (
    cursor.last < 0 &&
    now - cursor.time < Number(s.backup_interval_hours) * 3600000
  )
    return false;
  const next =
    cursor.last < 0
      ? { id: 0 }
      : await one<{ id: number }>(
          e,
          "SELECT id FROM panels WHERE id>? AND enabled=1 ORDER BY id LIMIT 1",
          cursor.last,
        );
  if (!next) {
    await saveCursor(e, "backup", { time: now, last: -1 });
    return false;
  }
  try {
    await sendBackup(e, next.id);
  } catch {
    await audit(e, "cron", "backup-failed:" + next.id);
  }
  await saveCursor(e, "backup", { time: now, last: next.id });
  return true;
}
async function broadcast(e: Env) {
  const job = await one<{ id: number; body: string; cursor: number }>(
    e,
    "SELECT * FROM broadcasts WHERE status='pending' ORDER BY id LIMIT 1",
  );
  if (!job) return;
  const list = await rows<{ telegram_id: number }>(
    e,
    "SELECT telegram_id FROM users WHERE banned=0 AND telegram_id>? ORDER BY telegram_id LIMIT 8",
    job.cursor,
  );
  const out = await Promise.allSettled(
    list.map((x) => send(e, x.telegram_id, job.body)),
  );
  await run(
    e,
    "UPDATE broadcasts SET cursor=?,status=?,failed=failed+? WHERE id=?",
    list.at(-1)?.telegram_id ?? job.cursor,
    list.length < 8 ? "done" : "pending",
    out.filter((x) => x.status === "rejected").length,
    job.id,
  );
}
async function health(e: Env, s: Settings, now: number) {
  if (!on(s, "panel_health_enabled")) return;
  const panel = await one<{
    id: number;
    name: string;
    kind: string;
    health: string | null;
  }>(
    e,
    "SELECT id,name,kind,health FROM panels WHERE enabled=1 AND checked_at<? ORDER BY checked_at LIMIT 1",
    now - 900000,
  );
  if (panel) {
    const ok = await (
      await provider(e, panel.id)
    )
      .testConnection()
      .catch(() => false);
    const next = ok ? "healthy" : "offline";
    await run(
      e,
      "UPDATE panels SET health=?,checked_at=? WHERE id=?",
      next,
      now,
      panel.id,
    );
    if (
      (panel.health === "healthy" && next === "offline") ||
      (panel.health === "offline" && next === "healthy")
    ) {
      const owner = await one<{ lang: string }>(
        e,
        "SELECT lang FROM users WHERE telegram_id=?",
        Number(e.OWNER_ID),
      );
      const { t } = await locale(e, owner?.lang || "fa");
      const icon = next === "offline" ? "🔴" : "🟢";
      const title =
        next === "offline" ? t.panelDownAlert : t.panelUpAlert;
      await send(
        e,
        e.OWNER_ID,
        `${icon} <b>${escHtml(title)}</b>\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n🖥 ${escHtml(panel.name)} (<code>${escHtml(panel.kind)}</code>)`,
        [[btn("🖥 " + t.panels, "adm:panels", "primary")]],
        undefined,
        { parse_mode: "HTML" },
      ).catch(() => undefined);
    }
  }
}
type Row = Link & {
  telegram_id: number;
  sub_token: string;
  lang: string;
  plan_name: string;
  quota_bytes: number | null;
};
const candidates = `SELECT l.*,s.telegram_id,s.sub_token,s.quota_bytes,u.lang,p.name AS plan_name FROM subscription_links l JOIN subscriptions s ON s.id=l.subscription_id JOIN users u ON u.telegram_id=s.telegram_id JOIN plans p ON p.id=s.plan_id WHERE l.locked_until<? `;
async function lifetime(e: Env, s: Settings, now: number) {
  const delay = Number(s.expired_delete_days) * DAY;
  const expired = await rows<Row>(
    e,
    candidates +
      `AND ((l.status IN ('active','pending_ip') AND l.expires_at>0 AND l.expires_at<=?) OR (l.status='expired' AND l.expires_at<=?)) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.subscription_id=l.subscription_id AND o.status IN ('review','pending','processing','paid','failed')) ORDER BY l.expires_at LIMIT 2`,
    now,
    now,
    now - delay,
  );
  await Promise.allSettled(
    expired.map(async (l) => {
      if (
        !(await run(
          e,
          "UPDATE subscription_links SET locked_until=? WHERE id=? AND locked_until<? AND expires_at=?",
          now + 60000,
          l.id,
          Date.now(),
          l.expires_at,
        ))
      )
        return;
      try {
        const remove = now >= l.expires_at + delay;
        let meter: D1PreparedStatement | undefined;
        if (l.external_client_id) {
          const p = await provider(e, l.panel_id, true);
          if (p.kind === "dn3-ui") {
            const dns = await p.getClient(l.external_client_id);
            if (dns.name !== l.client_name) return;
            meter = meterUpdate(e, l, dns.used_bytes, remove);
          } else if (l.quota_bytes !== null) {
            const vpn = await p.getClientTraffic(l.external_client_id, l.counter_bytes);
            meter = meterUpdate(e, l, vpn.up + vpn.down, remove);
          }
          if (remove) await p.deleteClient(l.external_client_id);
          else await p.setEnabled(l.external_client_id, false);
        }
        await e.DB.batch([
          ...(meter ? [meter] : []),
          query(
            e,
            remove
              ? "UPDATE subscription_links SET status='deleted',external_client_id=NULL,client_ip=NULL WHERE id=?"
              : "UPDATE subscription_links SET status='expired' WHERE id=?",
            l.id,
          ),
          refreshStatus(e, l.subscription_id),
          ...expirePortalSessions(e, l.subscription_id),
        ]);
      } finally {
        await run(
          e,
          "UPDATE subscription_links SET locked_until=0 WHERE id=?",
          l.id,
        );
      }
    }),
  );
}
async function reminders(e: Env, s: Settings, now: number) {
  const held = await one<Link>(
    e,
    `SELECT * FROM subscription_links WHERE status='active' AND expires_at<0 AND locked_until<? ORDER BY checked_at LIMIT 1`,
    now,
  );
  if (held?.external_client_id) {
    const p = await provider(e, held.panel_id);
    if (p.kind === "3x-ui") {
      const info = await p
        .getClientTraffic(held.external_client_id)
        .catch(() => null);
      await run(
        e,
        "UPDATE subscription_links SET checked_at=?,expires_at=? WHERE id=? AND expires_at=?",
        now,
        info?.expiryTime || held.expires_at,
        held.id,
        held.expires_at,
      );
    }
  }
  if (on(s, "renewal_reminder_enabled")) {
    const list = await rows<Row>(
      e,
      candidates +
        `AND l.status='active' AND l.expires_at BETWEEN ? AND ? AND l.reminded_at=0 ORDER BY l.expires_at LIMIT 3`,
      now,
      now,
      now + Number(s.renewal_reminder_days_before) * DAY,
    );
    await Promise.allSettled(
      list.map(async (l) => {
        const { t } = await locale(e, l.lang);
        const left = Math.max(0, Math.ceil((l.expires_at - now) / DAY));
        const { raw: url, page } = subscriptionUrls(e, l.sub_token);
        const access = await shortPortal(e, l.subscription_id).catch(() => null);
        const portalUrl = access?.url || page;
        const expDate =
          l.lang === "fa"
            ? toJalali(l.expires_at)
            : new Date(l.expires_at).toLocaleDateString(l.lang);
        const msg = [
          `⏰ <b>${escHtml(t.reminder)}</b>`,
          "┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
          `📦 <b>${escHtml(l.plan_name)}</b>`,
          `📅 ${escHtml(t.expires)}: <b>${escHtml(expDate)}</b>`,
          `⏳ ${escHtml(t.daysLeft)}: <b>${left}</b>`,
          `🔗 <code>${escHtml(url)}</code>`,
        ].join("\n");
        await send(
          e,
          l.telegram_id,
          msg,
          [
            [btn("🔄 " + t.renew, "renew:" + l.subscription_id, "primary")],
            [urlBtn("🌐 " + t.subscription, portalUrl)],
          ],
          undefined,
          { parse_mode: "HTML" },
        );
        await run(
          e,
          "UPDATE subscription_links SET reminded_at=? WHERE id=? AND expires_at=?",
          now,
          l.id,
          l.expires_at,
        );
      }),
    );
  }
  if (on(s, "volume_reminder_enabled")) {
    const threshold = Math.max(1, Math.min(99, Number(s.volume_reminder_percent) || 85));
    const volList = await rows<Row & { kind: string }>(
      e,
      `SELECT l.*,pn.kind,s.telegram_id,s.sub_token,s.quota_bytes,u.lang,p.name AS plan_name
         FROM subscription_links l
         JOIN panels pn ON pn.id=l.panel_id
         JOIN subscriptions s ON s.id=l.subscription_id
         JOIN users u ON u.telegram_id=s.telegram_id
         JOIN plans p ON p.id=s.plan_id
        WHERE l.locked_until<? AND l.status='active' AND l.external_client_id IS NOT NULL
          AND l.volume_gb>0 AND s.quota_bytes IS NULL AND p.trial=0
        ORDER BY l.checked_at, l.id LIMIT 2`,
      now,
    );
    await Promise.allSettled(
      volList.map(async (l) => {
        await run(
          e,
          "UPDATE subscription_links SET checked_at=? WHERE id=?",
          now,
          l.id,
        );
        const dedupKey = `volrem:${l.id}:${l.expires_at}:${l.volume_gb}`;
        if (await one(e, "SELECT 1 FROM events WHERE key=? AND expires_at>?", dedupKey, now))
          return;
        const p = await provider(e, l.panel_id);
        let used = 0;
        let total = 0;
        const unit = p.kind === "3x-ui" ? GiB : GB;
        if (p.kind === "3x-ui") {
          const tr = await p.getClientTraffic(l.external_client_id!);
          used = tr.up + tr.down;
          total = tr.total || Math.round(l.volume_gb * GiB);
        } else {
          const c = await p.getClient(l.external_client_id!);
          used = metered(l, c.used_bytes);
          total = Math.round(l.volume_gb * GB);
        }
        if (total <= 0) return;
        const pct = Math.min(100, (used / total) * 100);
        if (pct < threshold) return;
        const inserted = await run(
          e,
          "INSERT OR IGNORE INTO events(key,expires_at) VALUES(?,?)",
          dedupKey,
          now + 30 * DAY,
        );
        if (!inserted) return;
        const { t } = await locale(e, l.lang);
        const remGb = Math.max(0, (total - used) / unit).toFixed(2);
        const { page } = subscriptionUrls(e, l.sub_token);
        const access = await shortPortal(e, l.subscription_id).catch(() => null);
        await send(
          e,
          l.telegram_id,
          [
            `📉 <b>${escHtml(t.volumeReminderTitle)}</b>`,
            "┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
            `📦 <b>${escHtml(l.plan_name)}</b>`,
            `🪫 ${escHtml(t.remaining)}: <b>${remGb} GB</b> (${Math.max(0, 100 - Math.round(pct))}%)`,
          ].join("\n"),
          [
            [btn("🔄 " + t.renew, "renew:" + l.subscription_id, "primary")],
            [urlBtn("🌐 " + t.subscription, access?.url || page)],
          ],
          undefined,
          { parse_mode: "HTML" },
        );
      }),
    );
    const bundledList = await rows<{
      id: string;
      telegram_id: number;
      sub_token: string;
      quota_bytes: number;
      used_bytes: number;
      lang: string;
      plan_name: string;
      max_exp: number;
    }>(
      e,
      `SELECT s.id,s.telegram_id,s.sub_token,s.quota_bytes,u.lang,p.name AS plan_name,
              COALESCE(SUM(l.metered_bytes),0) AS used_bytes,
              COALESCE(MAX(CASE WHEN l.status!='deleted' THEN l.expires_at END),0) AS max_exp
         FROM subscriptions s
         JOIN subscription_links l ON l.subscription_id=s.id
         JOIN users u ON u.telegram_id=s.telegram_id
         JOIN plans p ON p.id=s.plan_id
        WHERE s.status='active' AND s.quota_bytes>0 AND p.trial=0
        GROUP BY s.id
       HAVING used_bytes*100 >= s.quota_bytes*?
        LIMIT 2`,
      threshold,
    );
    await Promise.allSettled(
      bundledList.map(async (b) => {
        const dedupKey = `volrem:bundle:${b.id}:${b.max_exp}:${b.quota_bytes}`;
        const inserted = await run(
          e,
          "INSERT OR IGNORE INTO events(key,expires_at) VALUES(?,?)",
          dedupKey,
          now + 30 * DAY,
        );
        if (!inserted) return;
        const pct = Math.min(100, (b.used_bytes / b.quota_bytes) * 100);
        const remGb = Math.max(0, (b.quota_bytes - b.used_bytes) / GiB).toFixed(2);
        const { t } = await locale(e, b.lang);
        const { page } = subscriptionUrls(e, b.sub_token);
        const access = await shortPortal(e, b.id).catch(() => null);
        await send(
          e,
          b.telegram_id,
          [
            `📉 <b>${escHtml(t.volumeReminderTitle)}</b>`,
            "┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
            `📦 <b>${escHtml(b.plan_name)}</b>`,
            `🪫 ${escHtml(t.remaining)}: <b>${remGb} GB</b> (${Math.max(0, 100 - Math.round(pct))}%)`,
          ].join("\n"),
          [
            [btn("🔄 " + t.renew, "renew:" + b.id, "primary")],
            [urlBtn("🌐 " + t.subscription, access?.url || page)],
          ],
          undefined,
          { parse_mode: "HTML" },
        );
      }),
    );
  }
}
async function pending(e: Env, s: Settings, now: number) {
  await run(
    e,
    `UPDATE orders SET status='failed' WHERE id IN (SELECT id FROM orders WHERE status='processing' AND updated_at<? LIMIT 5)`,
    now - 600000,
  );
  const paid = await one<{ id: string }>(
    e,
    "SELECT id FROM orders WHERE status='paid' ORDER BY updated_at LIMIT 1",
  );
  if (paid) {
    await notifyOrder(e, await finalizePaidOrder(e, paid.id));
    return;
  }
  const list = await rows<{ id: string }>(
    e,
    "SELECT id FROM orders WHERE status='pending' AND updated_at<? ORDER BY updated_at LIMIT 3",
    now - Number(s.discount_order_expiry_minutes) * 60000,
  );
  for (const row of list) {
    const o = await getOrder(e, row.id);
    if (o.method === "gateway")
      await settle(e, o.id, "gateway", false, o.amount, "timeout:" + o.id);
    if (o.method === "card") await cancelPendingCard(e, o.id, now);
  }
}
export async function scheduled(e: Env, now: number) {
  if (
    !(await run(
      e,
      `INSERT OR IGNORE INTO events(key,expires_at) VALUES(?,?)`,
      "cron:" + Math.floor(now / 300000),
      now + DAY,
    ))
  )
    return;
  await run(
    e,
    "DELETE FROM events WHERE key IN (SELECT key FROM events WHERE expires_at<? ORDER BY expires_at LIMIT 100)",
    now,
  );
  await run(e, "DELETE FROM portal_pairings WHERE id IN (SELECT id FROM portal_pairings WHERE expires_at<=? ORDER BY expires_at LIMIT 200)", now);
  await run(e, "DELETE FROM portal_sessions WHERE rowid IN (SELECT rowid FROM portal_sessions WHERE expires_at<=? ORDER BY expires_at LIMIT 200)", now);
  await run(e, "DELETE FROM subscription_devices WHERE challenge IN (SELECT challenge FROM subscription_devices WHERE approved_at IS NULL AND expires_at<=? ORDER BY expires_at LIMIT 200)", now);
  const s = await settings(e);
  if (await backups(e, s, now)) return;
  const job = Math.floor(now / 300000) % 4;
  if (job === 0) await lifetime(e, s, now);
  if (job === 1) await reminders(e, s, now);
  if (job === 2) {
    await health(e, s, now);
    await broadcast(e);
  }
  if (job === 3) await pending(e, s, now);
}
