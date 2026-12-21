import {
  check,
  field,
  integer,
  query,
  required,
  rows,
  run,
  type Env,
} from "../core";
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
  const header = admin
    ? `🛠 <b>پاسخ پشتیبانی — تیکت #${id}</b>`
    : `🎫 <b>تیکت #${id}</b>\n👤 کاربر: <code>${uid}</code>`;
  await send(
    e,
    admin ? uid : e.OWNER_ID,
    `${header}\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n${escHtml(body)}`,
    [
      [
        btn(
          admin ? "📂 مشاهده تیکت" : "↩️ پاسخ به تیکت",
          (admin ? "ticket:" : "aticket:") + id,
          "primary",
        ),
      ],
    ],
    undefined,
    { parse_mode: "HTML" },
  ).catch(() => undefined);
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
