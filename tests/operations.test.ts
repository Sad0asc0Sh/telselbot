import { afterEach, it, expect, vi } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { DAY, rows, required, run, user } from "../src/core";
import { adjust, getOrder } from "../src/financial";
import { checkout } from "../src/payments";
import { finalizePaidOrder, links, service } from "../src/payments/fulfill";
import { activate } from "../src/services/dns";
import { fields, saveSettings, settings } from "../src/config/settings-schema";
import { scheduled } from "../src/services/cron";
import { processUpdate } from "../src/telegram/bot";
import { ThreeXUI } from "../src/providers/threexui";
import { app } from "../src";
import { restore, sendBackup } from "../src/services/backup";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function store(bundle = true) {
  const e = env(),
    mock = panels();
  await seed(e, bundle);
  await adjust(e, 1, 500, "seed");
  await saveSettings(e, { backup_enabled: false });
  return { e, ...mock };
}
it("leaves a contended renewal paid until Cron can fulfill it without a second charge", async () => {
  const { e, calls } = await store();
  const sub = await checkout(e, 1, { method: "wallet", plan: 1, key: "new" });
  const until = Date.now() + 60_000;
  await run(
    e,
    "UPDATE subscription_links SET locked_until=? WHERE panel_id=1",
    until,
  );
  const order = await checkout(e, 1, {
    method: "wallet",
    subscription: sub.id,
    key: "renew",
  });
  expect(order.status).toBe("paid");
  expect((await getOrder(e, order.id)).status).toBe("paid");
  expect(
    await required(
      e,
      "SELECT locked_until FROM subscription_links WHERE panel_id=1",
    ),
  ).toEqual({ locked_until: until });
  const updates = () =>
    calls.filter((c) => c.path.startsWith("/clients/update/"));
  expect(updates()).toHaveLength(0);
  await run(e, "UPDATE subscription_links SET locked_until=0");
  await scheduled(e, Math.floor(Date.now() / 1200000) * 1200000 + 900000);
  expect((await getOrder(e, order.id)).status).toBe("fulfilled");
  expect(updates()).toHaveLength(1);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 300,
  });
});
it("resumes after a failed reset without adding quota or extending pending DNS twice", async () => {
  const { e, calls } = await store();
  const o = await checkout(e, 1, { method: "wallet", plan: 1, key: "new" });
  const reset = vi
    .spyOn(ThreeXUI.prototype, "resetUsage")
    .mockRejectedValueOnce(new Error("offline"));
  const renewal = await checkout(e, 1, {
    method: "wallet",
    subscription: o.id,
    key: "renew",
    mode: "carry",
  });
  expect(renewal.status).toBe("failed");
  await run(
    e,
    "UPDATE subscription_links SET locked_until=?",
    Date.now() + 60_000,
  );
  expect((await finalizePaidOrder(e, renewal.id, true)).status).toBe("failed");
  expect((await getOrder(e, renewal.id)).status).toBe("failed");
  await run(e, "UPDATE subscription_links SET locked_until=0");
  expect((await finalizePaidOrder(e, renewal.id, true)).status).toBe(
    "fulfilled",
  );
  expect(reset).toHaveBeenCalledTimes(2);
  expect(calls.filter((x) => x.path.includes("/clients/update/"))).toHaveLength(
    1,
  );
  expect((await links(e, o.id))[0].duration_days).toBe(60);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 300,
  });
});
it("recovers a partially created multi-inbound client by stable subId", async () => {
  const { api, calls } = panels();
  api.mockResolvedValueOnce(
    Response.json({
      success: true,
      obj: { client: { email: "u", subId: "own" }, inboundIds: [1, 2] },
    }),
  );
  const p = new ThreeXUI(
    "https://vpn.example/x",
    "test",
    "https://sub.example",
  );
  expect(await p.recoverCreate("u", "own", [1, 2, 3])).toBe(true);
  expect(calls[0]).toMatchObject({
    path: "/clients/u/attach",
    body: { inboundIds: [3] },
  });
});
it("releases expired DNS addresses and never replays the same scheduled slot", async () => {
  const { e, clients, calls } = await store(false);
  const o = await checkout(e, 1, { method: "wallet", plan: 1, key: "new" });
  await activate(e, o.id, 1, "198.51.100.7");
  clients[0].expires = "2021-01-02";
  clients[0].blocked = true;
  await run(
    e,
    "UPDATE subscription_links SET expires_at=?",
    Date.now() - 12 * DAY,
  );
  const tick = Math.floor(Date.now() / 1200000) * 1200000;
  await scheduled(e, tick);
  await scheduled(e, tick);
  expect((await service(e, o.id)).status).toBe("deleted");
  expect(clients).toHaveLength(0);
  expect(calls.filter((x) => x.method === "DELETE")).toHaveLength(1);
});
it("chunks broadcasts with a durable cursor and checks live health", async () => {
  const { e, calls } = await store();
  for (let i = 2; i <= 11; i++) await user(e, i, "U" + i);
  await run(e, "INSERT INTO broadcasts(body) VALUES('Hello')");
  const tick = Math.floor(Date.now() / 1200000) * 1200000 + 600000;
  await scheduled(e, tick);
  expect(await required(e, "SELECT cursor FROM broadcasts")).toEqual({
    cursor: 8,
  });
  await scheduled(e, tick + 1200000);
  expect(await required(e, "SELECT status FROM broadcasts")).toEqual({
    status: "done",
  });
  expect(calls.filter((x) => x.path.endsWith("sendMessage"))).toHaveLength(11);
});
it("processes a webhook checkout across a KV cache miss and a repeated button press", async () => {
  const { e, calls } = await store();
  const cb = async (id: number, data: string) =>
    processUpdate(e, {
      update_id: id,
      callback_query: {
        data,
        from: { id: 1 },
        id: String(id),
        message: { from: { id: 99 }, chat: { id: 1 } },
      },
    });
  await cb(50, "choose:1");
  await e.CACHE.delete("fsm:1:telegram:50");
  await cb(51, "pay:wallet:49");
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(0);
  await cb(52, "pay:wallet:50");
  await cb(53, "pay:wallet:50");
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(1);
  expect(calls.filter((x) => x.path === "/clients/add")).toHaveLength(1);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 400,
  });
});
it("accepts Persian and Arabic digits in the Telegram numeric settings prompt", async () => {
  const { e } = await store();
  const id = Number(e.OWNER_ID);
  const key = "backup_interval_hours";
  const index = fields.findIndex((f) => f.key === key);
  await processUpdate(e, {
    update_id: 101,
    callback_query: {
      id: "101",
      data: "set:" + index,
      from: { id },
      message: { from: { id: 10 }, chat: { id } },
    },
  });
  await processUpdate(e, {
    update_id: 102,
    message: { chat: { id }, from: { id }, text: "۱٢" },
  });
  expect((await settings(e, true))[key]).toBe("12");
});
it("reserves one discount use atomically and rolls back the losing order", async () => {
  const { e } = await store(false);
  await run(
    e,
    "INSERT INTO discount_codes(code,percent,max_uses) VALUES('SALE',50,1)",
  );
  const orders = await Promise.allSettled(
    ["k1", "k2"].map((key) =>
      checkout(e, 1, { method: "wallet", key, plan: 1, discount: "sale" }),
    ),
  );
  expect(orders.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 450,
  });
});
it.each([
  { gb: 20, days: 30, expiry: "در انتظار اولین اتصال", quota: "20.00" },
  { gb: 0, days: 0, expiry: "نامحدود", quota: "نامحدود" },
])(
  "shows the $gb GB plan in Telegram and the portal before first traffic",
  async ({ gb, days, expiry, quota }) => {
    const { e, api, calls } = await store();
    await run(e, "DELETE FROM plan_targets WHERE panel_id=1");
    await run(
      e,
      "UPDATE plans SET start_on_first_use=1,volume_gb=?,duration_days=?",
      gb,
      days,
    );
    const o = await checkout(e, 1, { plan: 1, key: "new", method: "wallet" });
    const upstream = api.getMockImplementation()!;
    api.mockImplementation(async (url, options) => {
      if (url.includes("/clients/traffic/"))
        return Response.json({ success: true, obj: null });
      if (url.startsWith("https://sub.example/"))
        return new Response("vless://test@example.org:443#node");
      return upstream(url, options);
    });
    await processUpdate(e, {
      update_id: 100,
      callback_query: {
        id: "100",
        data: "service:" + o.id,
        from: { id: 1 },
        message: { from: { id: 99 }, chat: { id: 1 } },
      },
    });
    expect(calls.at(-1)?.body.text).toContain(`0.00 / ${quota} GB · ${expiry}`);
    const url = e.PUBLIC_URL + "/s/" + (await service(e, o.id)).sub_token;
    const page = await app.fetch(new Request(url + "?view=page"), e);
    const html = await page.text();
    expect(html).toContain("انقضا · " + expiry);
    expect(html).toContain("باقی‌مانده · " + (gb ? "۲۰ GB" : "نامحدود"));
  },
);
it("combines two subscription payloads and removes duplicate URIs", async () => {
  const { e } = await store();
  await run(e, "DELETE FROM plan_targets WHERE panel_id=1");
  await run(
    e,
    "INSERT INTO panels(id,kind,name,base_url,sub_base_url,token) SELECT 3,kind,'Second','https://vpn.example/x2',sub_base_url,token FROM panels WHERE id=2",
  );
  const { seal } = await import("../src/core");
  await run(
    e,
    "UPDATE panels SET token=? WHERE id=3",
    await seal(e, "key", "panel:https://vpn.example/x2"),
  );
  await run(
    e,
    "INSERT INTO plan_targets(plan_id,panel_id,inbound_ids) VALUES(1,3,'[3]')",
  );
  const o = await checkout(e, 1, { plan: 1, key: "combo", method: "wallet" });
  const sub = await service(e, o.id);
  const response = await app.fetch(
    new Request(e.PUBLIC_URL + "/s/" + sub.sub_token),
    e,
  );
  expect(atob(await response.text())).toBe("vless://test@example.org:443#node");
  expect(response.headers.get("subscription-userinfo")).toBe(
    "upload=8; download=12; total=40; expire=2000000000",
  );
});
it("streams the DNS archive with the exact multipart length and intact bytes", async () => {
  const { e, api } = await store();
  const archive = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 255, 13, 10]);
  api.mockResolvedValueOnce(
    new Response(archive, {
      headers: {
        "content-type": "application/zstd",
        "content-length": String(archive.byteLength),
      },
    }),
  );
  api.mockImplementationOnce(async (url, options) => {
    expect(url.endsWith("sendDocument")).toBe(true);
    expect(options?.body).toBeInstanceOf(ReadableStream);
    const headers = new Headers(options?.headers);
    const body = await new Response(options?.body).arrayBuffer();
    expect(headers.get("content-length")).toBe(String(body.byteLength));
    const form = await new Response(body, { headers }).formData();
    expect(form.get("chat_id")).toBe(e.OWNER_ID);
    const file = form.get("document") as File;
    expect(file.name).toBe("dns-1.tar.zst");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(archive);
    return Response.json({ ok: true });
  });
  await sendBackup(e, 1);
});
it.each(["2", "4"])(
  "stops a panel stream that disagrees with its declared size of %s bytes",
  async (length) => {
    const { e, api } = await store();
    api.mockResolvedValueOnce(
      new Response("abc", { headers: { "content-length": length } }),
    );
    api.mockImplementationOnce(async (_url, options) => {
      await new Response(options?.body).arrayBuffer();
      return Response.json({ ok: true });
    });
    await expect(sendBackup(e, 2)).rejects.toMatchObject({
      code: "upstream",
      status: 502,
    });
  },
);
it("rejects an oversized declared archive before upload and defaults to Persian without an owner row", async () => {
  const { e, api, calls } = await store();
  api.mockResolvedValueOnce(
    new Response("archive", {
      headers: { "content-length": String(48 * 1024 * 1024 + 1) },
    }),
  );
  await expect(sendBackup(e, 1)).rejects.toMatchObject({
    code: "large",
    status: 413,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toMatch(/sendMessage$/);
  expect(calls[0].body.text).toContain("چندبخشی");
});
it("sends the restorable encrypted D1 snapshot as JSON FormData", async () => {
  const { e, calls } = await store();
  await sendBackup(e);
  expect(calls[0].path).toMatch(/sendDocument$/);
  const form = calls[0].body as FormData;
  expect(form).toBeInstanceOf(FormData);
  expect(form.get("chat_id")).toBe(e.OWNER_ID);
  const file = form.get("document") as File;
  expect(file.name).toMatch(/^store-\d+\.json$/);
  expect(file.type).toBe("application/json");
  await run(e, "UPDATE users SET balance=0");
  await restore(e, await file.text());
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 500,
  });
});
it.each([null, "unknown"])(
  "buffers a panel backup with content-length %s as FormData",
  async (length) => {
    const { e, api, calls } = await store();
    const headers = new Headers();
    if (length) headers.set("content-length", length);
    api.mockResolvedValueOnce(new Response("database", { headers }));
    await sendBackup(e, 2);
    const form = calls[0].body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("chat_id")).toBe(e.OWNER_ID);
    const file = form.get("document") as File;
    expect(file.name).toBe("x-ui.db");
    expect(await file.text()).toBe("database");
  },
);
it("stops an unbounded archive at 24 MiB and notifies the backup chat in the owner's language", async () => {
  const { e, api, calls } = await store();
  e.BACKUP_CHAT_ID = "-100";
  await user(e, 99, "Owner");
  await run(e, "UPDATE users SET lang='en' WHERE telegram_id=99");
  api.mockResolvedValueOnce(
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(24 * 1024 * 1024 + 1));
          c.close();
        },
      }),
    ),
  );
  await expect(sendBackup(e, 1)).rejects.toMatchObject({
    code: "large",
    status: 413,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toMatch(/sendMessage$/);
  expect(calls[0].body).toMatchObject({
    chat_id: e.BACKUP_CHAT_ID,
    text: expect.stringContaining("multipart"),
  });
});
