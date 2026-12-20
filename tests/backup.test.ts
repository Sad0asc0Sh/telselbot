import { it, expect } from "vitest";
import { env } from "./env";
import { guarded, restore, snapshot } from "../src/services/backup";
import { required, rows, run, open, seal } from "../src/core";
import { seed } from "./panels";
import { adjust } from "../src/financial";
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
