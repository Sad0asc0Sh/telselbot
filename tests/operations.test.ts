import { afterEach, it, expect, vi } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { DAY, rows, required, run, user } from "../src/core";
import { adjust, getOrder, place } from "../src/financial";
import { checkout, receipt } from "../src/payments";
import { finalizePaidOrder, links, service } from "../src/payments/fulfill";
import { activate, expireIpLeases } from "../src/services/dns";
import { newClientName } from "../src/services/subscription-links";
import { pollQuotas } from "../src/services/quota";
import { fields, saveSettings, settings } from "../src/config/settings-schema";
import { scheduled } from "../src/services/cron";
import { processUpdate } from "../src/telegram/bot";
import { GiB, ThreeXUI } from "../src/providers/threexui";
import { GB } from "../src/providers/dn3ui";
import worker, { app } from "../src";
import { restore, sendBackup } from "../src/services/backup";
import { adminRead, adminWrite } from "../src/services/admin";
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
it("cancels a pending card order once and archives completed orders without changing services or payments", async () => {
  const { e } = await store();
  await run(e, "INSERT INTO discount_codes(code,percent,max_uses,expires_at) VALUES('CARD',10,1,0)");
  const pending = await place(e, {
    request_key: "cancel-card", kind: "buy", plan_id: 1, subscription_id: null,
    method: "card", discount: "CARD", snapshot: "{}", amount: 90, telegram_id: 1,
  });
  await expect(adminWrite(e, "order_archive", { id: pending.id })).rejects.toThrow("orderArchiveUnavailable");
  const cancellations = await Promise.allSettled([
    adminWrite(e, "order_cancel", { id: pending.id }),
    adminWrite(e, "order_cancel", { id: pending.id }),
  ]);
  expect(cancellations.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect((await getOrder(e, pending.id)).status).toBe("rejected");
  expect(await required(e, "SELECT uses FROM discount_codes WHERE code='CARD'")).toEqual({ uses: 0 });
  await expect(receipt(e, 1, pending.id, "late receipt", undefined, false)).rejects.toThrow("busy");

  const completed = await checkout(e, 1, { method: "wallet", plan: 1, key: "archive-wallet" });
  await expect(adminWrite(e, "order_cancel", { id: completed.id })).rejects.toThrow("busy");
  // Fulfilled (registered) orders can no longer be archived/deleted.
  await expect(adminWrite(e, "order_archive", { id: completed.id })).rejects.toMatchObject({
    code: "orderArchiveUnavailable",
    status: 409,
  });
  expect(await adminRead(e, "orders", completed.id)).toEqual([
    expect.objectContaining({ id: completed.id, archived_at: null, status: "fulfilled" }),
  ]);
  expect((await service(e, completed.id)).status).toBe("active");
  expect(await rows(e, "SELECT order_id FROM transactions WHERE order_id=?", completed.id)).toEqual([{ order_id: completed.id }]);

  // Rejected orders can still be archived and restored.
  await adminWrite(e, "order_archive", { id: pending.id });
  expect(await adminRead(e, "orders", pending.id)).toEqual([]);
  expect(await adminRead(e, "orders", pending.id, 0, true)).toEqual([
    expect.objectContaining({ id: pending.id, archived_at: expect.any(Number), status: "rejected" }),
  ]);
  await adminWrite(e, "order_restore", { id: pending.id });
  expect(await adminRead(e, "orders", pending.id, 0, true)).toEqual([]);
  expect(await adminRead(e, "orders", pending.id)).toEqual([
    expect.objectContaining({ id: pending.id, archived_at: null, status: "rejected" }),
  ]);

  // Previously archived fulfilled orders remain restorable from the Deleted tab.
  await run(e, "UPDATE orders SET archived_at=? WHERE id=?", Date.now(), completed.id);
  expect(await adminRead(e, "orders", completed.id, 0, true)).toEqual([
    expect.objectContaining({ id: completed.id, archived_at: expect.any(Number), status: "fulfilled" }),
  ]);
  await adminWrite(e, "order_restore", { id: completed.id });
  expect(await adminRead(e, "orders", completed.id)).toEqual([
    expect.objectContaining({ id: completed.id, archived_at: null, status: "fulfilled" }),
  ]);
});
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
    calls.filter(
      (c) => c.path.startsWith("/clients/update/") && c.body.enable === false,
    );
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
  const { e, calls, vpn } = await store();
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
  expect(vpn().enable).toBe(false);
  expect((await service(e, o.id)).quota_bytes).toBe(20 * GiB);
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
  expect(
    calls.filter(
      (x) => x.path.includes("/clients/update/") && x.body.enable === false,
    ),
  ).toHaveLength(1);
  expect(vpn().enable).toBe(true);
  expect((await links(e, o.id))[0].duration_days).toBe(60);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 300,
  });
});
it("skips a short client name already used on the same 3X-UI panel", async () => {
  const { e } = await store();
  const order = await checkout(e, 1, { method: "wallet", plan: 1, key: "new" });
  const link = (await links(e, order.id)).find((l) => l.kind === "3x-ui")!;
  await run(
    e,
    "UPDATE subscription_links SET client_name='aaaaa', external_client_id='aaaaa' WHERE id=?",
    link.id,
  );
  vi.spyOn(crypto, "getRandomValues")
    .mockReturnValueOnce(new Uint8Array(5))
    .mockReturnValueOnce(new Uint8Array(5).fill(1));
  expect(await newClientName(e, link)).toBe("bbbbb");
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
it("redistributes one bundle allowance, includes both panels in usage, and stops both at the limit", async () => {
  const { e, vpn, setTraffic, clients } = await store();
  await run(e, "UPDATE plans SET volume_gb=1");
  const order = await checkout(e, 1, {
    plan: 1,
    key: "pool",
    method: "wallet",
  });
  expect(vpn().totalGB).toBe(GiB);
  setTraffic(0, GiB / 4);
  await activate(e, order.id, 1, "198.51.100.10");
  expect(vpn().totalGB + Math.round(clients[0].limit_gb * GB)).toBe(GiB);
  expect(clients[0].speed_mbps).toBe(0);
  setTraffic(0, vpn().totalGB);
  clients[0].used_bytes = Math.round(clients[0].limit_gb * GB);
  await pollQuotas(e, Date.now());
  expect(vpn().enable).toBe(false);
  expect(clients[0].enabled).toBe(false);
  const url = e.PUBLIC_URL + "/s/" + (await service(e, order.id)).sub_token;
  const raw = await app.fetch(new Request(url), e);
  expect(raw.headers.get("subscription-userinfo")).toMatch(
    /^upload=0; download=1073741824; total=1073741824;/,
  );
  const html = await (
    await app.fetch(new Request(url + "?view=page&lang=en"), e)
  ).text();
  expect(html).toContain("Shared VPN and DNS quota");
  expect(html).toContain("Remaining · 0 GB");
  expect(html.match(/Remaining ·/g)).toHaveLength(1);
  await expect(activate(e, order.id, 1, "198.51.100.11")).rejects.toMatchObject(
    { code: "quotaExhausted" },
  );
  expect(clients[0].ips).toEqual(["198.51.100.10"]);
});
it("recovers a missing DNS client through trusted re-registration and preserves its bundle meter", async () => {
  const { e, api, clients, vpn } = await store();
  await run(e, "UPDATE plans SET volume_gb=1");
  const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "recover-dns" });
  await activate(e, o.id, 1, "198.51.100.10");
  const before = (await links(e, o.id)).find(l => l.kind === "dn3-ui")!;
  clients[0].used_bytes = GiB / 8;
  await pollQuotas(e, Date.now());
  clients.splice(0, clients.length);
  const url = e.PUBLIC_URL + "/s/" + (await service(e, o.id)).sub_token;
  const html = await (await app.fetch(new Request(url + "?view=page&lang=en"), e)).text();
  expect(html).toContain('class="dns-form"');
  await expect(activate(e, o.id, before.id, "198.51.100.11")).rejects.toMatchObject({code: "dnsThroughPortal"});
  await activate(e, o.id, before.id, "198.51.100.11", 24, true);
  const after = (await links(e, o.id)).find(l => l.kind === "dn3-ui")!;
  expect(after.expires_at).toBe(before.expires_at);
  expect(after.metered_bytes).toBe(GiB / 8);
  expect(clients[0].ips).toEqual(["198.51.100.11"]);
  expect(vpn().totalGB + Math.round(clients[0].limit_gb * GB)).toBe(7 * GiB / 8);
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, opts) =>
    url.includes("/api/v1/clients") ? new Response(null, {status: 503}) : upstream(url, opts));
  await expect(activate(e, o.id, before.id, "198.51.100.12", 24, true)).rejects.toMatchObject({code:"upstream"});
  expect((await links(e, o.id)).find(l => l.kind === "dn3-ui")?.external_client_id).toBe(after.external_client_id);
});
it("does not change a different DNS account when a stale native id has been reused", async () => {
  const { e, clients } = await store();
  const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "reused-dns" });
  await activate(e, o.id, 1, "198.51.100.10");
  const l = (await links(e, o.id)).find(x => x.kind === "dn3-ui")!;
  const other = {...clients[0], name: "unrelated", ips: ["198.51.100.99"]};
  clients.splice(0, 1, other);
  const url = e.PUBLIC_URL + "/s/" + (await service(e, o.id)).sub_token;
  const html = await (await app.fetch(new Request(url + "?view=page&lang=en"), e)).text();
  expect(html).toContain('class="dns-form"');
  expect(html).not.toContain("198.51.100.99");
  await activate(e, o.id, l.id, "198.51.100.11", 24, true);
  expect(other.ips).toEqual(["198.51.100.99"]);
  expect(other.name).toBe("unrelated");
  expect(clients[1].ips).toEqual(["198.51.100.11"]);
  expect(clients[1].id).not.toBe(other.id);
});
it("does not grant a new DNS share until the existing VPN ceiling has been reduced", async () => {
  const { e, api, clients } = await store();
  await run(e, "UPDATE plans SET volume_gb=1");
  const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "pool" });
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, options) =>
    url.includes("/clients/update/")
      ? new Response(null, { status: 503 })
      : upstream(url, options),
  );
  await expect(activate(e, o.id, 1, "198.51.100.10")).rejects.toMatchObject({
    code: "upstream",
  });
  expect(clients).toHaveLength(0);
  expect((await links(e, o.id))[0].status).toBe("pending_ip");
});
it("accounts for traffic consumed while transferring allowance to a new DNS IP", async () => {
  const { e, api, clients, setTraffic, vpn } = await store();
  await run(e, "UPDATE plans SET volume_gb=1");
  const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "pool" });
  // The first panel read sees zero. More traffic arrives under the old cap
  // before the first reduction has taken effect.
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, options) => {
    if (url.includes("/clients/update/")) setTraffic(0, (3 * GiB) / 4);
    return upstream(url, options);
  });
  await activate(e, o.id, 1, "198.51.100.10");
  expect(vpn().totalGB + Math.round(clients[0].limit_gb * GB)).toBe(GiB);
  expect(clients[0].limit_gb).toBe(GiB / 8 / GB);
});
it.each(["incremental", "full", "carry"] as const)(
  "renews the shared limit once in %s mode",
  async (mode) => {
    const { e, vpn, setTraffic, clients } = await store();
    await run(e, "UPDATE plans SET volume_gb=1");
    const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "pool" });
    await activate(e, o.id, 1, "198.51.100.10");
    setTraffic(GiB / 8, GiB / 8);
    clients[0].used_bytes = GiB / 8;
    const intent = {
      subscription: o.id,
      method: "wallet" as const,
      mode,
      key: "renew",
    };
    expect((await checkout(e, 1, intent)).status).toBe("fulfilled");
    const bytes =
      mode === "incremental" ? 2 * GiB : mode === "full" ? GiB : (13 / 8) * GiB;
    expect((await service(e, o.id)).quota_bytes).toBe(bytes);
    expect(vpn().totalGB + Math.round(clients[0].limit_gb * GB)).toBe(bytes);
    await checkout(e, 1, intent);
    expect((await service(e, o.id)).quota_bytes).toBe(bytes);
    expect(
      await required(e, "SELECT balance FROM users WHERE telegram_id=1"),
    ).toEqual({ balance: 300 });
  },
);
it("limits DNS IP permission independently of plan time and reclaims that IP without restoring spent data", async () => {
  const { e, clients } = await store(false);
  const clock = vi.spyOn(Date, "now"),
    start = Date.parse("2027-01-01T21:00:00Z");
  clock.mockReturnValue(start);
  await run(e, "UPDATE plans SET duration_days=1");
  const o = await checkout(e, 1, { plan: 1, key: "dns", method: "wallet" });
  const url =
    e.PUBLIC_URL +
    "/s/" +
    (await service(e, o.id)).sub_token +
    "?view=page&lang=en";
  const page = await app.fetch(
    new Request(url, { headers: { "CF-Connecting-IP": "198.51.100.3" } }),
    e,
  );
  const html = await page.text();
  expect(html).toContain(
    'Your current IP · <code dir="ltr">198.51.100.3</code>',
  );
  expect(html).toContain("1 day · from first IP registration");
  expect(html).toContain('value="1">1 hour');
  expect(html).not.toContain('value="168"');
  const csrf = html.match(/name="csrf" content="([^"]+)"/)![1];
  const res = await app.fetch(
    new Request(url.split("?")[0] + "/dns-ip", {
      method: "POST",
      headers: {
        origin: e.PUBLIC_URL,
        "CF-Connecting-IP": "198.51.100.3",
        "X-CSRF-Token": csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ link_id: 1, hours: 1 }),
    }),
    e,
  );
  expect(res.status).toBe(200);
  let [link] = await links(e, o.id);
  expect(link.ip_expires_at).toBe(start + 3600000);
  expect(link.expires_at).toBe(start + DAY);
  // An inclusive local date cannot end before Jan 1 22:00 UTC, even
  // with a positive UTC offset that has already crossed midnight.
  expect(clients[0].expires).toBe("2027-01-02");
  clients[0].used_bytes = GB;
  clock.mockReturnValue(link.ip_expires_at + 1);
  await expireIpLeases(e, Date.now());
  expect(clients[0].enabled).toBe(false);
  expect((await links(e, o.id))[0].status).toBe("pending_ip");
  const other = await checkout(e, 1, {
    plan: 1,
    key: "other",
    method: "wallet",
  });
  const [otherLink] = await links(e, other.id);
  await activate(e, other.id, otherLink.id, "198.51.100.3");
  await activate(e, o.id, link.id, "198.51.100.4", 1);
  [link] = await links(e, o.id);
  expect(link.expires_at).toBe(start + DAY);
  expect(clients.find((c) => c.name === link.client_name)?.limit_gb).toBe(19);
  const tasks: Promise<unknown>[] = [];
  clock.mockReturnValue(link.expires_at + 1);
  worker.scheduled(
    { cron: "* * * * *", scheduledTime: Date.now() } as ScheduledController,
    e,
    {
      waitUntil(p: Promise<unknown>) {
        tasks.push(p);
      },
    } as ExecutionContext,
  );
  await Promise.all(tasks);
  expect((await links(e, o.id))[0].status).toBe("expired");
});
it("filters trial-only groups and explains empty catalog and disabled top-ups on stale Telegram buttons", async () => {
  const { e, calls } = await store(false);
  await saveSettings(e, {
    test_enabled: true,
    crypto_payment_enabled: true,
    gateway_url: "https://gateway.example/pay",
  });
  await run(e, "INSERT INTO categories(name) VALUES('Trial only')");
  await run(
    e,
    "INSERT INTO plans(category_id,name,price,duration_days,volume_gb,trial) VALUES(2,'Trial',0,1,1,1)",
  );
  const click = async (update_id: number, data: string) => {
    await processUpdate(e, {
      update_id,
      callback_query: {
        data,
        id: String(update_id),
        from: { id: 1 },
        message: { from: { id: 99 }, chat: { id: 1 } },
      },
    });
    return calls.at(-1)?.body;
  };
  const menu = await click(401, "buy");
  expect(JSON.stringify(menu.reply_markup)).toContain("cat:1");
  expect(JSON.stringify(menu.reply_markup)).not.toContain("cat:2");
  expect((await click(402, "cat:2")).text).toContain(
    "فعلاً طرحی برای خرید موجود نیست",
  );
  await run(e, "UPDATE plans SET enabled=0 WHERE id=1");
  expect((await click(403, "buy")).text).toContain(
    "فعلاً طرحی برای خرید موجود نیست",
  );
  expect(
    JSON.stringify((await click(404, "wallet")).reply_markup),
  ).not.toContain("topup");
  expect((await click(405, "topup")).text).toContain(
    "شارژ کیف پول فعلاً ممکن نیست",
  );
  expect(await rows(e, "SELECT * FROM events WHERE key='fsm:1'")).toHaveLength(
    0,
  );
  await saveSettings(e, { card_number: "configured" });
  expect(JSON.stringify((await click(406, "wallet")).reply_markup)).toContain(
    "topup",
  );
  expect((await click(407, "topup")).text).toContain("مبلغ");
});
it("hides trial renewal and rejects an old renewal destination consistently", async () => {
  const { e, calls } = await store(false);
  await saveSettings(e, { test_enabled: true });
  await run(e, "UPDATE plans SET trial=1, price=0");
  const o = await checkout(e, 1, { plan: 1, key: "trial", method: "trial" });
  const click = async (update_id: number, data: string) => {
    await processUpdate(e, {
      update_id,
      callback_query: {
        data,
        id: String(update_id),
        from: { id: 1 },
        message: { from: { id: 99 }, chat: { id: 1 } },
      },
    });
    return calls.at(-1)?.body;
  };
  expect(
    JSON.stringify((await click(420, "service:" + o.id)).reply_markup),
  ).not.toContain("renew:");
  expect((await click(421, "renew:" + o.id)).text).toContain(
    "طرح آزمایشی قابل تمدید نیست",
  );
  expect((await click(422, "mode:" + o.id + ":incremental")).text).toContain(
    "طرح آزمایشی قابل تمدید نیست",
  );
  await expect(
    checkout(e, 1, { subscription: o.id, key: "renew", method: "wallet" }),
  ).rejects.toMatchObject({ code: "trialNoRenew", status: 409 });
  const service_ = await service(e, o.id);
  const html = await (
    await app.fetch(
      new Request(e.PUBLIC_URL + "/s/" + service_.sub_token + "?view=page"),
      e,
    )
  ).text();
  expect(html).not.toContain("?start=renew_");
  expect(html.match(/\?start=support_/g)).toHaveLength(3);
  expect(html).toContain("?start=support_" + o.id);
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

it("alerts the owner on panel outage and recovery transitions and sends deduplicated low-volume reminders", async () => {
  const { e, api, calls, setTraffic } = await store(false);
  await run(e, "DELETE FROM plan_targets WHERE panel_id=1");
  await run(
    e,
    "INSERT INTO plan_targets(plan_id,panel_id,inbound_ids) VALUES(1,2,'[2,3]')",
  );
  await run(e, "UPDATE plans SET volume_gb=10");
  await checkout(e, 1, { plan: 1, key: "vol-alert", method: "wallet" });
  await saveSettings(e, {
    panel_health_enabled: true,
    volume_reminder_enabled: true,
    volume_reminder_percent: 80,
  });

  // Set panel 1 already healthy and simulate outage on next health slot (job === 2).
  await run(e, "UPDATE panels SET health='healthy',checked_at=0 WHERE id=1");
  await run(e, "UPDATE panels SET health='healthy',checked_at=? WHERE id=2", Date.now());
  const upstream = api.getMockImplementation()!;
  let panelDown = true;
  api.mockImplementation((url, opts) => {
    if (panelDown && url.startsWith("https://dns.example/"))
      return Promise.resolve(new Response("down", { status: 503 }));
    return upstream(url, opts);
  });
  const base = Math.floor(Date.now() / 1200000) * 1200000;
  const healthTick1 = base + 600000; // job === 2
  const beforeDown = calls.length;
  await scheduled(e, healthTick1);
  const downAlerts = calls
    .slice(beforeDown)
    .filter((c) => c.path.endsWith("/sendMessage") && c.body.chat_id === e.OWNER_ID);
  expect(downAlerts).toHaveLength(1);
  expect(downAlerts[0].body.text).toContain("🔴");

  // Recovery notifies owner with green alert.
  panelDown = false;
  await run(e, "UPDATE panels SET checked_at=0 WHERE id=1");
  const healthTick2 = base + 1200000 + 600000; // next job === 2
  const beforeUp = calls.length;
  await scheduled(e, healthTick2);
  const upAlerts = calls
    .slice(beforeUp)
    .filter((c) => c.path.endsWith("/sendMessage") && c.body.chat_id === e.OWNER_ID);
  expect(upAlerts).toHaveLength(1);
  expect(upAlerts[0].body.text).toContain("🟢");

  // Usage at 90% triggers exactly one low-volume alert across two reminder ticks (job === 1).
  setTraffic(4 * GiB, 5 * GiB);
  const remTick1 = base + 300000; // job === 1
  const beforeVol = calls.length;
  await scheduled(e, remTick1);
  const volAlerts1 = calls
    .slice(beforeVol)
    .filter((c) => c.path.endsWith("/sendMessage") && c.body.chat_id === 1);
  expect(volAlerts1).toHaveLength(1);
  expect(volAlerts1[0].body.text).toContain("📉");

  await scheduled(e, remTick1 + 1200000);
  const volAlerts2 = calls
    .slice(beforeVol)
    .filter((c) => c.path.endsWith("/sendMessage") && c.body.chat_id === 1);
  expect(volAlerts2).toHaveLength(1);
});

it("hides DNS group chips when dsub_show_dns_groups is disabled while keeping IP registration and endpoints", async () => {
  const { e } = await store(false);
  const o = await checkout(e, 1, { method: "wallet", plan: 1, key: "dns-vis" });
  const sub = await service(e, o.id);
  const fetchPortal = async () =>
    (
      await app.fetch(
        new Request(e.PUBLIC_URL + "/s/" + sub.sub_token + "?view=page", {
          headers: { "cf-connecting-ip": "192.0.2.1" },
        }),
        e,
        { waitUntil: () => undefined } as unknown as ExecutionContext,
      )
    ).text();

  const shownHtml = await fetchPortal();
  expect(shownHtml).toContain("dns-chips");
  expect(shownHtml).toContain("Media");
  expect(shownHtml).toContain("9.9.9.9");
  expect(shownHtml).toContain("dns-ingress.example.net");

  await saveSettings(e, { dsub_show_dns_groups: false });
  const hiddenHtml = await fetchPortal();
  expect(hiddenHtml).not.toContain("dns-chips");
  expect(hiddenHtml).not.toContain(">Media<");
  expect(hiddenHtml).toContain("9.9.9.9");
  expect(hiddenHtml).toContain("dns-ingress.example.net");
  expect(hiddenHtml).toContain("data-link=");
});

it("edits live subscriptions across inbounds, DNS groups, expiry, Single↔Bundle transitions, renewals, and quick actions", async () => {
  const e = env();
  const mock = panels({
    inbounds: [
      { id: 2, remark: "IN-2", enable: true },
      { id: 3, remark: "IN-3", enable: true },
      { id: 4, remark: "IN-4", enable: true },
    ],
    groups: [
      { id: 2, name: "Media", enabled: true },
      { id: 5, name: "Games", enabled: true },
    ],
  });
  await seed(e, false); // Start with DNS-only plan (panel 1)
  await adjust(e, 1, 1000, "seed");
  await saveSettings(e, { backup_enabled: false });

  const o = await checkout(e, 1, { method: "wallet", plan: 1, key: "sub-edit" });
  await activate(e, o.id, 1, "198.51.100.7");

  // Orders list exposes enriched subscription metadata
  const ordersList = (await adminRead(e, "orders", o.id)) as Array<Record<string, unknown>>;
  expect(ordersList[0]).toMatchObject({
    id: o.id,
    subscription_id: o.id,
    sub_status: "active",
    sub_token: expect.any(String),
  });

  // Read live subscription state
  const detail = (await adminRead(e, "subscription", o.id)) as {
    subscription: { id: string; status: string; quota_bytes: number | null };
    links: Array<{ panel_id: number; kind: string; live: { reachable: boolean; actual_groups?: number[] } }>;
    panels: Array<{ id: number }>;
  };
  expect(detail.links).toHaveLength(1);
  expect(detail.links[0].live).toMatchObject({
    reachable: true,
    actual_groups: [2],
  });

  // Reject editing when an order is in flight for the subscription
  await run(
    e,
    `INSERT INTO orders(id,telegram_id,request_key,kind,plan_id,subscription_id,amount,method,status,snapshot,created_at,updated_at)
     VALUES('inflight-sub',1,'inflight-k','renew',1,?,100,'card','pending','{}',1,1)`,
    o.id,
  );
  await expect(
    adminWrite(e, "subscription_update", {
      id: o.id,
      volume_gb: 30,
      expiry_mode: "keep",
      targets: [{ panel_id: 1, group_ids: [2, 5], all_groups: false, speed_mbps: 5, reset_mode: "week" }],
    }),
  ).rejects.toMatchObject({ code: "busy", status: 409 });
  await run(e, "DELETE FROM orders WHERE id='inflight-sub'");

  // Single (DNS) -> Bundle (DNS + VPN), editing DNS groups/speed/reset & adding 3X-UI panel
  await adminWrite(e, "subscription_update", {
    id: o.id,
    volume_gb: 40,
    expiry_mode: "days_from_now",
    days: 45,
    targets: [
      { panel_id: 1, group_ids: [5], all_groups: false, speed_mbps: 10, reset_mode: "month" },
      { panel_id: 2, inbound_ids: [2, 3] },
    ],
  }, "web");
  expect((await service(e, o.id)).quota_bytes).toBe(40 * GiB);
  expect(mock.vpn().email).toMatch(/^[a-z0-9]{5}$/);
  expect(mock.clients[0]).toMatchObject({
    groups: [5],
    all_groups: false,
    speed_mbps: 0, // pooled bundle zeroes speed_mbps/reset on panel
    reset: "never",
  });
  expect(await links(e, o.id)).toHaveLength(2);

  // Sync 3X-UI inbounds: verify /attach is called BEFORE /detach and portal cache busts
  const beforeSyncCalls = mock.calls.length;
  await adminWrite(e, "subscription_update", {
    id: o.id,
    volume_gb: 40,
    expiry_mode: "keep",
    targets: [
      { panel_id: 1, group_ids: [], all_groups: true, speed_mbps: 0, reset_mode: "never" },
      { panel_id: 2, inbound_ids: [3, 4] },
    ],
  }, "web");
  const syncCalls = mock.calls.slice(beforeSyncCalls);
  const attachIdx = syncCalls.findIndex((c) => c.path.endsWith("/attach"));
  const detachIdx = syncCalls.findIndex((c) => c.path.endsWith("/detach"));
  expect(attachIdx).toBeGreaterThanOrEqual(0);
  expect(detachIdx).toBeGreaterThan(attachIdx);
  expect(syncCalls[attachIdx].body).toEqual({ inboundIds: [4] });
  expect(syncCalls[detachIdx].body).toEqual({ inboundIds: [2] });
  expect(mock.vpnInbounds()).toEqual([3, 4]);
  expect(mock.clients[0].all_groups).toBe(true);
  const vpnLink = (await links(e, o.id)).find((l) => l.kind === "3x-ui")!;
  expect(JSON.parse(vpnLink.inbound_ids)).toEqual([3, 4]);

  // Renewal works seamlessly on the customized bundle
  const renewalOrder = await checkout(e, 1, {
    subscription: o.id,
    method: "wallet",
    mode: "incremental",
    key: "renew-custom-bundle",
  });
  expect(renewalOrder.status).toBe("fulfilled");

  // Quick actions: toggle disable/enable, reset usage, revoke access
  mock.setTraffic(5 * GiB, 3 * GiB);
  mock.clients[0].used_bytes = 2 * GB;
  await adminWrite(e, "subscription_toggle", { id: o.id, enabled: false }, "web");
  expect(mock.vpn().enable).toBe(false);
  expect(mock.clients[0].enabled).toBe(false);

  await adminWrite(e, "subscription_toggle", { id: o.id, enabled: true }, "web");
  expect(mock.vpn().enable).toBe(true);
  expect(mock.clients[0].enabled).toBe(true);

  await adminWrite(e, "subscription_reset", { id: o.id }, "web");
  expect(mock.clients[0].used_bytes).toBe(0);
  for (const l of await links(e, o.id)) {
    expect(l.metered_bytes).toBe(0);
    expect(l.counter_bytes).toBe(0);
  }

  const prevToken = (await service(e, o.id)).sub_token;
  await adminWrite(e, "subscription_revoke", { id: o.id }, "web");
  expect((await service(e, o.id)).sub_token).not.toBe(prevToken);

  // Bundle -> Single (remove DNS panel 1), verify deleted link hidden & panel deleted
  await adminWrite(e, "subscription_update", {
    id: o.id,
    volume_gb: 25,
    expiry_mode: "delta_days",
    days: 10,
    targets: [{ panel_id: 2, inbound_ids: [3, 4] }],
  }, "web");
  expect((await service(e, o.id)).quota_bytes).toBeNull();
  expect(mock.clients).toHaveLength(0);
  expect(await links(e, o.id)).toHaveLength(1);
  expect(await links(e, o.id, true)).toHaveLength(2);
  expect(mock.vpn().totalGB).toBe(25 * GiB);

  // Re-adding previously removed DNS panel 1 succeeds cleanly without UNIQUE conflict
  await adminWrite(e, "subscription_update", {
    id: o.id,
    volume_gb: 30,
    expiry_mode: "unlimited",
    targets: [
      { panel_id: 1, group_ids: [2], all_groups: false, speed_mbps: 0, reset_mode: "never" },
      { panel_id: 2, inbound_ids: [3, 4] },
    ],
  }, "web");
  expect((await service(e, o.id)).quota_bytes).toBe(30 * GiB);
  expect(await links(e, o.id)).toHaveLength(2);
  expect(mock.vpn().expiryTime).toBe(0);

  // Verify reviving an expired subscription via days_from_now
  await run(e, "UPDATE subscriptions SET status='expired' WHERE id=?", o.id);
  await run(
    e,
    "UPDATE subscription_links SET status='expired', expires_at=? WHERE subscription_id=? AND panel_id=2",
    Date.now() - DAY,
    o.id,
  );
  await adminWrite(e, "subscription_update", {
    id: o.id,
    volume_gb: 30,
    expiry_mode: "days_from_now",
    days: 15,
    targets: [
      { panel_id: 1, group_ids: [2], all_groups: false, speed_mbps: 0, reset_mode: "never" },
      { panel_id: 2, inbound_ids: [3, 4] },
    ],
  }, "web");
  expect((await service(e, o.id)).status).toBe("active");
  expect(mock.vpn().expiryTime).toBeGreaterThan(Date.now() + 14 * DAY);
});
