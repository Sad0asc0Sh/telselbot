import { field, integer, query, required, rows, run, type Env } from "../core";
import { send } from "../telegram/api";
export async function messages(e: Env, id: number, uid?: number) {
  await required(
    e,
    "SELECT id FROM tickets WHERE id=? AND (? IS NULL OR telegram_id=?)",
    id,
    uid ?? null,
    uid ?? null,
  );
  return (
    await rows<{ body: string; admin: number }>(
      e,
      "SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY id DESC LIMIT 30",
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
) {
  const body = field(text, 1800);
  if (!id && !admin) {
    const out = await e.DB.batch([
      query(
        e,
        "INSERT INTO tickets(telegram_id,created_at) VALUES(?,?) RETURNING id",
        uid,
        Date.now(),
      ),
      query(
        e,
        "INSERT INTO ticket_messages(ticket_id,admin,body,created_at) VALUES(last_insert_rowid(),0,?,?)",
        body,
        Date.now(),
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
      Date.now(),
    );
  }
  await send(e, admin ? uid : e.OWNER_ID, "#" + id + "\n" + body).catch(
    () => undefined,
  );
  return { id };
}
