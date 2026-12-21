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
  expect(JSON.parse(file)).toEqual({ version: 1, encrypted: expect.stringMatching(/^v1\./) });
  await run(e, "UPDATE users SET balance=1");
  await restore(e, file);
  expect(await rows(e, "PRAGMA foreign_key_check")).toEqual([]);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 70,
  });
  await expect(restore(env(), file)).rejects.toThrow();
  const tampered = JSON.parse(file);
  const segments = tampered.encrypted.split(".");
  segments[2] = (segments[2][0] === "A" ? "B" : "A") + segments[2].slice(1);
  tampered.encrypted = segments.join(".");
  await expect(restore(e, JSON.stringify(tampered))).rejects.toThrow();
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
    const accessIndex = doc.tables.indexOf("portal_access");
    for (const key of ["tables", "schema", "data"] as const) doc[key].splice(accessIndex, 1);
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

it("restores portal aliases and passwords, not reset or browser sessions", async () => {
  const e = env();
  panels();
  try {
    await seed(e);
    await adjust(e, 1, 100, "seed");
    const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "portal" });
    await run(e, `INSERT INTO portal_access(subscription_id,alias,password_salt,password_hash,
      reset_hash,reset_until,issued_at,session_hash,session_until) VALUES(?, 'abcdefghijk','salt','password-hash',
      'reset-hash',1,1,'session-hash',1)`, o.id);
    await restore(e, await snapshot(e));
    expect(await required(e, "SELECT * FROM portal_access")).toMatchObject({
      alias: "abcdefghijk", password_salt: "salt", password_hash: "password-hash",
      reset_hash: null, reset_until: 0, issued_at: 0, session_hash: null, session_until: 0,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("adds backup captions, supports secondary chat and backup status, and previews snapshots before 2-step Telegram restore", async () => {
  const { saveSettings } = await import("../src/config/settings-schema");
  const {
    inspectSnapshot,
    lastBackupStatus,
    sendBackup,
  } = await import("../src/services/backup");
  const { processUpdate } = await import("../src/telegram/bot");
  const e = env();
  const { calls, api } = panels();
  try {
    await seed(e);
    await adjust(e, 1, 250, "bkp");
    await saveSettings(e, { backup_secondary_chat_id: "-100999888" });
    await sendBackup(e, 0);
    const docs = calls.filter((c) => c.path.endsWith("/sendDocument"));
    expect(docs).toHaveLength(2);
    expect((docs[0].body as FormData).get("chat_id")).toBe(e.OWNER_ID);
    expect((docs[1].body as FormData).get("chat_id")).toBe("-100999888");
    expect(String((docs[0].body as FormData).get("caption"))).toContain("پشتیبان");
    const status = await lastBackupStatus(e);
    expect(status).toMatchObject({ ok: true, panel: 0 });

    const snap = await snapshot(e);
    const preview = await inspectSnapshot(e, snap);
    expect(preview.counts.users).toBe(1);
    expect(preview.counts.panels).toBe(2);

    // 2-step Telegram restore: upload -> preview -> confirm (sends safety backup & restores).
    await run(e, "UPDATE users SET balance=5 WHERE telegram_id=1");
    const upstream = api.getMockImplementation()!;
    api.mockImplementation((url, opts) => {
      if (url.endsWith("/getFile"))
        return Promise.resolve(
          Response.json({ ok: true, result: { file_path: "docs/store.json" } }),
        );
      if (url.includes("/file/bot"))
        return Promise.resolve(new Response(snap));
      return upstream(url, opts);
    });
    await processUpdate(e, {
      update_id: 900,
      callback_query: {
        id: "900",
        data: "restore:0",
        from: { id: 99 },
        message: { from: { id: 10 }, chat: { id: 99 }, message_id: 1 },
      },
    });
    await processUpdate(e, {
      update_id: 901,
      message: {
        from: { id: 99 },
        chat: { id: 99 },
        document: { file_id: "file-snap", file_name: "store.json" },
      },
    });
    // Still not restored before explicit confirmation!
    expect(await required(e, "SELECT balance FROM users WHERE telegram_id=1")).toEqual({
      balance: 5,
    });
    const confirmMsg = calls.at(-1)!.body;
    expect(JSON.stringify(confirmMsg.reply_markup)).toContain("restoreok:0");

    await processUpdate(e, {
      update_id: 902,
      callback_query: {
        id: "902",
        data: "restoreok:0",
        from: { id: 99 },
        message: { from: { id: 10 }, chat: { id: 99 }, message_id: 2 },
      },
    });
    expect(await required(e, "SELECT balance FROM users WHERE telegram_id=1")).toEqual({
      balance: 250,
    });
    const safetyDoc = calls.findLast((c) => c.path.endsWith("/sendDocument"));
    expect(String((safetyDoc?.body as FormData).get("caption"))).toContain("ایمنی");
  } finally {
    vi.unstubAllGlobals();
  }
});
