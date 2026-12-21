import {
  check,
  field,
  integer,
  one,
  query,
  required,
  rows,
  run,
  type Env,
} from "../core";
import { locale } from "../i18n";
import { btn, escHtml, send } from "../telegram/api";
import { subscriptionSummary } from "./subscriptions";
export async function messages(e: Env, id: number, uid?: number) {
  await required(
    e,
    "SELECT id FROM tickets WHERE id=? AND (? IS NULL OR telegram_id=?)",
    id,
    uid ?? null,
    uid ?? null,
  );
  return (
    await rows<{ id: number; body: string; admin: number; created_at: number }>(
      e,
      "SELECT id,body,admin,created_at FROM ticket_messages WHERE ticket_id=? ORDER BY id DESC LIMIT 40",
      id,
    )
  ).reverse();
}
export async function ticket(
  e: Env,
  uid: number,
  id: number,
  text: string,
  admin = false,
  subscription?: string,
) {
  let body = field(text, 1800);
  const now = Date.now();
  if (!id && !admin) {
    if (subscription) {
      const sub = await subscriptionSummary(e, uid, subscription);
      check(sub, "missing", 404);
      body = `📦 ${sub.name} · 🆔 ${sub.id}\n${body}`;
    }
    const out = await e.DB.batch([
      query(
        e,
        "INSERT INTO tickets(telegram_id,created_at) VALUES(?,?) RETURNING id",
        uid,
        now,
      ),
      query(
        e,
        "INSERT INTO ticket_messages(ticket_id,admin,body,created_at) VALUES(last_insert_rowid(),0,?,?)",
        body,
        now,
      ),
    ]);
    id = Number((out[0].results[0] as { id: number }).id);
  } else {
    const t = await required<{ telegram_id: number }>(
      e,
      `SELECT telegram_id FROM tickets WHERE id=? AND status='open' AND (?=1 OR telegram_id=?)`,
      integer(id),
      Number(admin),
      uid,
    );
    uid = t.telegram_id;
    await run(
      e,
      "INSERT INTO ticket_messages(ticket_id,admin,body,created_at) VALUES(?,?,?,?)",
      id,
      +admin,
      body,
      now,
    );
  }
  if (admin) {
    const targetUser = await one<{ lang: string }>(
      e,
      "SELECT lang FROM users WHERE telegram_id=?",
      uid,
    );
    const { t } = await locale(e, targetUser?.lang || "fa");
    await send(
      e,
      uid,
      `🛠 <b>${escHtml(t.supportReply)} — ${escHtml(t.tickets)} #${id}</b>\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n${escHtml(body)}`,
      [[btn("📂 " + t.details + " #" + id, "ticket:" + id, "primary")]],
      undefined,
      { parse_mode: "HTML" },
    ).catch(() => undefined);
  } else {
    const [ownerRow, dbAdmins] = await Promise.all([
      one<{ lang: string }>(
        e,
        "SELECT lang FROM users WHERE telegram_id=?",
        Number(e.OWNER_ID),
      ),
      rows<{ telegram_id: number }>(e, "SELECT telegram_id FROM admins"),
    ]);
    const { t } = await locale(e, ownerRow?.lang || "fa");
    const staff = new Set<string>([String(e.OWNER_ID)]);
    for (const a of dbAdmins) staff.add(String(a.telegram_id));
    const msg = `🎫 <b>${escHtml(t.tickets)} #${id}</b>\n👤 ${escHtml(t.user)}: <code>${uid}</code>\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n${escHtml(body)}`;
    await Promise.allSettled(
      [...staff].map((chatId) =>
        send(
          e,
          chatId,
          msg,
          [[btn("↩️ " + t.reply, "aticket:" + id, "primary")]],
          undefined,
          { parse_mode: "HTML" },
        ),
      ),
    );
  }
  return { id };
}
export async function setTicketStatus(
  e: Env,
  id: number,
  status: "open" | "closed",
  uid?: number,
) {
  const changed = await run(
    e,
    "UPDATE tickets SET status=? WHERE id=? AND (? IS NULL OR telegram_id=?)",
    status,
    integer(id),
    uid ?? null,
    uid ?? null,
  );
  return changed > 0;
}
