import { it, expect } from "vitest";
import { getPlatformProxy } from "wrangler";
import { env, migrations } from "./env";
import { required, rows, user, run } from "../src/core";
import { place, adjust, settle, type Draft } from "../src/financial";
import { snapshot, restore } from "../src/services/backup";
import { messages, ticket } from "../src/services/tickets";
import { adminWrite } from "../src/services/admin";
import { decideDevice } from "../src/services/device-access";
it("uses Wrangler D1 for contention, rollback, callback replay and atomic restore", async () => {
  const proxy = await getPlatformProxy({
    persist: false,
    configPath: "wrangler.jsonc",
  });
  try {
    const e = {
      ...env(),
      DB: proxy.env.DB as D1Database,
      CACHE: proxy.env.CACHE as KVNamespace,
      BOT_TOKEN: "",
    };
    const sql = migrations()
      .join("\n")
      .replace(/^--.*$/gm, "");
    await e.DB.batch(
      sql
        .split(";")
        .map((v) => v.trim())
        .filter(Boolean)
        .map((s) => e.DB.prepare(s)),
    );
    await user(e, 100, "test");
    await adjust(e, 100, 100, "initial");
    const intent: Draft = {
      telegram_id: 100,
      kind: "buy",
      method: "wallet",
      amount: 60,
      request_key: "A",
      snapshot: "{}",
      plan_id: null,
      subscription_id: null,
      discount: null,
    };
    const out = await Promise.allSettled(
      ["A", "B", "C", "D"].map((request_key) =>
        place(e, { ...intent, request_key }),
      ),
    );
    expect(out.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await required(e, "SELECT balance FROM users")).toEqual({
      balance: 40,
    });
    expect(await rows(e, "SELECT * FROM orders")).toHaveLength(1);
    const o = await place(e, {
      ...intent,
      request_key: "topup",
      kind: "topup",
      method: "gateway",
    });
    await Promise.all([
      settle(e, o.id, "gateway", true, 60, "p1"),
      settle(e, o.id, "gateway", true, 60, "p1"),
    ]);
    expect(await required(e, "SELECT balance FROM users")).toEqual({
      balance: 100,
    });
    await run(e, "INSERT INTO categories(name) VALUES('VPN')");
    await run(e, "INSERT INTO plans(category_id,name,price,duration_days,volume_gb,user_limit) VALUES(1,'Solo',60,1,1,1)");
    await run(e, `INSERT INTO subscriptions(id,order_id,telegram_id,plan_id,sub_token,status,created_at,user_limit)
      SELECT 'solo',id,100,1,'test','active',0,1 FROM orders WHERE kind='buy'`);
    const attempts = ["a".repeat(24), "b".repeat(24)];
    for (const id of attempts)
      await run(e, `INSERT INTO subscription_devices(subscription_id,hwid_hash,challenge,expires_at,ip_hash,ip_until)
        VALUES('solo',?,?,?,'network',0)`, id, id, Date.now()+60_000);
    const approvals = await Promise.all(attempts.map(id => decideDevice(e, id, 100, true)));
    expect(approvals.filter(Boolean)).toHaveLength(1);
    const t = await ticket(e, 100, 0, "hello");
    expect((await messages(e, t.id, 100))[0].body).toBe("hello");
    const discount = { code: "SAVE", percent: 20, max_uses: 3 };
    await adminWrite(e, "discounts", discount);
    await run(e, "UPDATE discount_codes SET uses=2 WHERE code='SAVE'");
    await expect(
      adminWrite(e, "discounts", { ...discount, max_uses: 1 }),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(
      await required(
        e,
        "SELECT uses,max_uses FROM discount_codes WHERE code='SAVE'",
      ),
    ).toEqual({ uses: 2, max_uses: 3 });
    const file = await snapshot(e);
    await run(e, "UPDATE users SET balance=15");
    await restore(e, file);
    expect(await rows(e, "PRAGMA foreign_key_check")).toEqual([]);
    expect(await required(e, "SELECT balance FROM users")).toEqual({
      balance: 100,
    });
  } finally {
    await proxy.dispose();
  }
}, 30000);
