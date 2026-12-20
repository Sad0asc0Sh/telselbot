import {
  check,
  integer,
  one,
  Problem,
  query,
  random,
  required,
  type Env,
} from "./core";
export interface Order {
  id: string;
  telegram_id: number;
  request_key: string;
  kind: "buy" | "renew" | "trial" | "topup";
  method: "wallet" | "card" | "gateway" | "trial" | "admin";
  plan_id: number | null;
  subscription_id: string | null;
  amount: number;
  status: string;
  snapshot: string;
  discount: string | null;
  checkout_url?: string;
  receipt?: string;
  photo?: string;
  created_at: number;
}
export type Draft = Omit<Order, "id" | "status" | "created_at">;
export const orderByKey = (e: Env, id: number, key: string) =>
  one<Order>(
    e,
    "SELECT * FROM orders WHERE telegram_id=? AND request_key=?",
    id,
    key,
  );
export const getOrder = (e: Env, id: string) =>
  required<Order>(e, "SELECT * FROM orders WHERE id=?", id);
export async function place(e: Env, d: Draft) {
  const id = random(12),
    now = Date.now(),
    uid = integer(d.telegram_id),
    amount = integer(d.amount, 0);
  const debit = d.method === "wallet",
    paid = debit || d.method === "trial" || d.method === "admin" || !amount;
  check(
    d.request_key.length > 0 &&
      d.request_key.length <= 100 &&
      !(d.kind === "topup" && paid),
  );
  const batch = [
    query(
      e,
      `INSERT INTO orders(id,telegram_id,request_key,kind,plan_id,subscription_id,amount,method,status,snapshot,discount,created_at,updated_at)
 VALUES(?,(SELECT telegram_id FROM users WHERE telegram_id=? AND banned=0),?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      uid,
      d.request_key,
      d.kind,
      d.plan_id,
      d.subscription_id,
      amount,
      d.method,
      paid ? "paid" : "pending",
      d.snapshot,
      d.discount,
      now,
      now,
    ),
  ];
  if (d.discount)
    batch.push(
      query(
        e,
        `UPDATE discount_codes SET uses=uses+1 WHERE code=?`,
        d.discount,
      ),
    );
  if (debit) {
    // The CHECK on balance aborts the whole D1 batch, including the order and discount reservation.
    batch.push(
      query(
        e,
        "UPDATE users SET balance=balance-? WHERE telegram_id=?",
        amount,
        uid,
      ),
      query(
        e,
        "INSERT INTO transactions VALUES(?,?,?,?,?,?)",
        id,
        uid,
        id,
        -amount,
        "debit",
        now,
      ),
    );
  }
  try {
    await e.DB.batch(batch);
  } catch (error) {
    const previous = await orderByKey(e, uid, d.request_key);
    if (previous) return previous;
    if (String(error).includes("balance")) throw new Problem("funds", 409);
    if (String(error).includes("uses")) throw new Problem("badDiscount");
    if (String(error).includes("UNIQUE"))
      throw new Problem(d.kind === "trial" ? "trialUsed" : "busy", 409);
    throw error;
  }
  return getOrder(e, id);
}
export async function adjust(e: Env, uid: number, delta: number, key: string) {
  integer(uid);
  integer(delta, -1e12, 1e12);
  check(delta && key);
  try {
    await e.DB.batch([
      query(
        e,
        "INSERT INTO transactions VALUES(?,?,NULL,?,?,?)",
        "manual:" + key,
        uid,
        delta,
        "adjust",
        Date.now(),
      ),
      query(
        e,
        "UPDATE users SET balance=balance+? WHERE telegram_id=?",
        delta,
        uid,
      ),
    ]);
  } catch (err) {
    throw new Problem(
      String(err).includes("balance") ? "funds" : "conflict",
      409,
    );
  }
}
export async function cancelPendingCard(e: Env, id: string, now = Date.now()) {
  const [result] = await e.DB.batch([
    query(
      e,
      "UPDATE orders SET status='rejected',updated_at=? WHERE id=? AND status='pending' AND method='card'",
      now,
      id,
    ),
    query(
      e,
      "UPDATE discount_codes SET uses=uses-1 WHERE code=(SELECT discount FROM orders WHERE id=?) AND changes()=1",
      id,
    ),
  ]);
  return result.meta.changes === 1;
}

export async function settle(
  e: Env,
  id: string,
  method: "card" | "gateway",
  approve: boolean,
  amount: number,
  reference: string,
) {
  const expected = method === "card" ? "review" : "pending";
  const now = Date.now();
  // Only the winning transition sets this unique event id. Replays cannot credit twice.
  const event = random();
  const statements = [
    query(
      e,
      "UPDATE orders SET status=?,external_payment=?,updated_at=? WHERE id=? AND status=? AND method=? AND amount=?",
      approve ? "paid" : "rejected",
      reference,
      now,
      id,
      expected,
      method,
      integer(amount, 0),
    ),
  ];
  if (approve) {
    statements.push(
      query(
        e,
        `INSERT INTO transactions SELECT ?,telegram_id,id,amount,CASE WHEN kind='topup' THEN 'topup' ELSE 'payment' END,? FROM orders WHERE id=? AND changes()=1`,
        event,
        now,
        id,
      ),
      query(
        e,
        `UPDATE users SET balance=balance+? WHERE telegram_id=(SELECT telegram_id FROM transactions WHERE id=? AND kind='topup')`,
        amount,
        event,
      ),
    );
  } else
    statements.push(
      query(
        e,
        "UPDATE discount_codes SET uses=uses-1 WHERE code=(SELECT discount FROM orders WHERE id=?) AND changes()=1",
        id,
      ),
    );
  const [result] = await e.DB.batch(statements);
  return result.meta.changes === 1;
}
