import {
  audit,
  base,
  DAY,
  one,
  query,
  rows,
  run,
  type Env,
  type Link,
} from "../core";
import { on, settings, type Settings } from "../config/settings-schema";
import { provider } from "../providers";
import { btn, escHtml, send, urlBtn } from "../telegram/api";
import { locale } from "../i18n";
import { toJalali } from "../utils/jalali";
import { refreshStatus } from "./dns";
import { meterUpdate } from "./quota";
import { sendBackup } from "./backup";
import { getOrder, settle } from "../financial";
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
  const panel = await one<{ id: number }>(
    e,
    "SELECT id FROM panels WHERE enabled=1 AND checked_at<? ORDER BY checked_at LIMIT 1",
    now - 900000,
  );
  if (panel) {
    const ok = await (
      await provider(e, panel.id)
    )
      .testConnection()
      .catch(() => false);
    await run(
      e,
      "UPDATE panels SET health=?,checked_at=? WHERE id=?",
      ok ? "healthy" : "offline",
      now,
      panel.id,
    );
  }
}
type Row = Link & {
  telegram_id: number;
  sub_token: string;
  lang: string;
  quota_bytes: number | null;
};
const candidates = `SELECT l.*,s.telegram_id,s.sub_token,s.quota_bytes,u.lang FROM subscription_links l JOIN subscriptions s ON s.id=l.subscription_id JOIN users u ON u.telegram_id=s.telegram_id WHERE l.locked_until<? `;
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
            const vpn = await p.getClientTraffic(l.external_client_id);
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
  if (!on(s, "renewal_reminder_enabled")) return;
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
      const url = base(e) + "/s/" + l.sub_token;
      const msg = [
        `⏰ <b>${escHtml(t.reminder)}</b>`,
        "┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
        `📅 ${escHtml(t.expires)}: <b>${toJalali(l.expires_at)}</b>`,
        `⏳ ${escHtml(t.daysLeft)}: <b>${left}</b>`,
        `🔗 <code>${escHtml(url)}</code>`,
      ].join("\n");
      await send(
        e,
        l.telegram_id,
        msg,
        [
          [btn("🔄 " + t.renew, "renew:" + l.subscription_id, "primary")],
          [urlBtn("🌐 " + t.subscription, url + "?view=page")],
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
    if (o.method === "card")
      await e.DB.batch([
        query(
          e,
          "UPDATE orders SET status='rejected',updated_at=? WHERE id=? AND status='pending'",
          now,
          o.id,
        ),
        query(
          e,
          "UPDATE discount_codes SET uses=uses-1 WHERE code=? AND changes()=1",
          o.discount,
        ),
      ]);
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
