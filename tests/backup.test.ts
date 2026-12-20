import { it, expect } from "vitest";
import { env } from "./env";
import { guarded, restore, snapshot } from "../src/services/backup";
import { required, rows, run, open, seal } from "../src/core";
import { panels, seed } from "./panels";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { GiB } from "../src/providers/threexui";
import { vi } from "vitest";
it("round trips the complete encrypted schema including foreign keys and rejects tampering", async () => {
  const e = env();
  expect(await required(e, "PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
  await seed(e);
  await adjust(e, 1, 70, "bonus");
  const file = await snapshot(e);
  expect(file).not.toContain("Ali");
  await run(e, "UPDATE users SET balance=1");
  await restore(e, file);
  expect(await rows(e, "PRAGMA foreign_key_check")).toEqual([]);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 70,
  });
  await expect(restore(env(), file)).rejects.toThrow();
  await expect(restore(e, file.slice(0, -4) + 'AA"}')).rejects.toThrow();
  const payload = JSON.parse(
    await open(e, JSON.parse(file).encrypted, "store-snapshot-v1"),
  );
  payload.data[payload.tables.indexOf("users")] = "[]";
  await expect(
    restore(
      e,
      JSON.stringify({
        version: 1,
        encrypted: await seal(e, JSON.stringify(payload), "store-snapshot-v1"),
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 70,
  });
});
it("rejects oversize Telegram streams with and without content-length", async () => {
  expect(() =>
    guarded(new Response("a", { headers: { "content-length": "90" } }), 80),
  ).toThrow();
  await expect(
    new Response(guarded(new Response("abcd"), 3)).text(),
  ).rejects.toThrow("large");
  expect(await new Response(guarded(new Response("abc"), 3)).text()).toBe(
    "abc",
  );
});
it("restores a pre-migration snapshot and assigns one quota to a legacy bundle", async () => {
  const e = env();
  panels();
  try {
    await seed(e);
    await adjust(e, 1, 100, "start");
    const order = await checkout(e, 1, {
      plan: 1,
      method: "wallet",
      key: "legacy",
    });
    const file = await snapshot(e);
    const doc = JSON.parse(
      await open(e, JSON.parse(file).encrypted, "store-snapshot-v1"),
    );
    const removeColumns = (table: string, added: number) => {
      const i = doc.tables.indexOf(table);
      doc.schema[i] = doc.schema[i].slice(0, -added);
      doc.data[i] = JSON.stringify(
        JSON.parse(doc.data[i]).map((data: unknown[]) => data.slice(0, -added)),
      );
    };
    const restoreFixture = async () => restore(e, JSON.stringify({
      version: 1,
      encrypted: await seal(e, JSON.stringify(doc), "store-snapshot-v1"),
    }));
    removeColumns("orders", 1);
    await restoreFixture();
    expect(await required(e, "SELECT archived_at FROM orders WHERE id=?", order.id)).toEqual({ archived_at: null });
    for (const [table, added] of [
      ["panels", 1],
      ["subscriptions", 2],
      ["subscription_links", 4],
    ] as const) {
      removeColumns(table, added);
    }
    await restoreFixture();
    expect(
      await required(
        e,
        "SELECT quota_bytes FROM subscriptions WHERE id=?",
        order.id,
      ),
    ).toEqual({ quota_bytes: 20 * GiB });
    expect(
      await required(e, "SELECT dns_endpoints FROM panels WHERE id=1"),
    ).toEqual({ dns_endpoints: "{}" });
    expect(await rows(e, "PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});
