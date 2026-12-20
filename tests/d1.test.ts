import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { getPlatformProxy } from "wrangler";
import { env } from "./env";
import { required, rows, user, run } from "../src/core";
import { place, adjust, settle, type Draft } from "../src/financial";
import { snapshot, restore } from "../src/services/backup";
import { messages, ticket } from "../src/services/tickets";
import { adminWrite } from "../src/services/admin";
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
    const sql = readFileSync("migrations/0001_init.sql", "utf8").replace(
      /^--.*$/gm,
      "",
    );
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
