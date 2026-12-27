import { afterEach, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { env, migrations } from "./env";
import { seed, panels } from "./panels";
import { bootstrap } from "../src/bootstrap";
import { one, rows, run, seal } from "../src/core";
import { snapshot, recoveryPlan, restore } from "../src/services/backup";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { activate } from "../src/services/dns";
import { links } from "../src/payments/fulfill";
import { GiB } from "../src/providers/threexui";
import { pollQuotas } from "../src/services/quota";

afterEach(() => vi.unstubAllGlobals());
it("installs a new database once with the exact Wrangler migration names", async () => {
  const e = env(false);
  const names = readdirSync("migrations")
    .filter((x) => x.endsWith(".sql"))
    .sort();
  const entry = readFileSync("src/cloud.ts", "utf8");
  const list = migrations().map((sql, i): [string, string] => [names[i], sql]);
  for (const name of names) expect(entry.split(name)).toHaveLength(3);
  await bootstrap(e, list);
  await seed(e);
  await bootstrap(e, list);
  expect(await rows(e, "SELECT name FROM d1_migrations ORDER BY id")).toEqual(
    names.map((name) => ({ name })),
  );
  expect(await one(e, "SELECT name FROM users")).toEqual({ name: "Ali" });
  const other = env(false);
  await run(other, "CREATE TABLE unrelated(id INTEGER)");
  await expect(bootstrap(other, list)).rejects.toThrow("Nonempty");
});

it("recovers a metered bundle into a fresh database while retaining the new destination credentials", async () => {
  const e = env(),
    target = env(),
    mock = panels();
  await seed(e);
  await seed(target);
  await adjust(e, 1, 400, "credit");
  const o = await checkout(e, 1, {
    plan: 1,
    method: "wallet",
    key: "migration",
  });
  await activate(e, o.id, 1, "198.51.100.9");
  mock.setTraffic(GiB, 2 * GiB);
  mock.clients[0].used_bytes = GiB;
  await pollQuotas(e, Date.now());
  const snap = await snapshot(e);
  await expect(recoveryPlan(target, snap)).rejects.toThrow("invalid");
  target.ENCRYPTION_KEY = e.ENCRYPTION_KEY;
  const next = "https://dns.example/new";
  await run(
    target,
    "UPDATE panels SET base_url=?,token=? WHERE id=1",
    next,
    await seal(target, "new-key", "panel:" + next),
  );
  await run(
    target,
    "UPDATE panels SET token=? WHERE id=2",
    await seal(target, "vpn", "panel:https://vpn.example/x"),
  );
  const plan = await recoveryPlan(target, snap);
  expect(plan.preview.counts.subscriptions).toBe(1);
  expect(JSON.stringify(plan)).not.toContain("new-key");
  await expect(restore(target, snap, "[]")).rejects.toThrow("conflict");
  expect(await one(target, "SELECT balance FROM users")).toEqual({
    balance: 0,
  });
  await restore(target, snap, JSON.stringify(plan.panels));
  expect(await one(target, "SELECT balance FROM users")).toEqual({
    balance: 300,
  });
  expect(await one(target, "SELECT base_url FROM panels WHERE id=1")).toEqual({
    base_url: next,
  });
  expect((await links(target, o.id)).map((l) => l.metered_bytes)).toEqual([
    GiB,
    3 * GiB,
  ]);
  expect(await rows(target, "PRAGMA foreign_key_check")).toEqual([]);
});
