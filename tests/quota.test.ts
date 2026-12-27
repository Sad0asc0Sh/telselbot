import { afterEach, expect, it, vi } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { run } from "../src/core";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { links, service } from "../src/payments/fulfill";
import { GB } from "../src/providers/dn3ui";
import { GiB } from "../src/providers/threexui";
import { activate } from "../src/services/dns";
import { pollQuotas } from "../src/services/quota";
import { adminWrite } from "../src/services/admin";
import { scheduled } from "../src/services/cron";
import { saveSettings } from "../src/config/settings-schema";
import { app } from "../src";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function bundle(activateDns = true) {
  const e = env(),
    mock = panels();
  await seed(e);
  await adjust(e, 1, 500, "seed");
  const { id } = await checkout(e, 1, {
    plan: 1,
    method: "wallet",
    key: "shared",
  });
  const register = () => activate(e, id, 1, "198.51.100.10");
  if (activateDns) await register();
  const url = e.PUBLIC_URL + "/s/" + (await service(e, id)).sub_token;
  const header = async () =>
    (await app.fetch(new Request(url), e)).headers.get("subscription-userinfo");
  let now = Date.now();
  const poll = () => pollQuotas(e, (now += 60000));
  const dnsLimit = () => Math.round(mock.clients[0].limit_gb * GB);
  return { ...mock, e, id, register, header, poll, dnsLimit };
}

it("restores a 3X-UI client auto-disabled at its share, preserving DNS traffic", async () => {
  const { vpn, setTraffic, clients, poll, dnsLimit } = await bundle();
  setTraffic(3 * GiB, 7 * GiB);
  vpn().enable = false;
  clients[0].used_bytes = 2 * GiB;
  await poll();
  expect(vpn().enable).toBe(true);
  expect(vpn().totalGB).toBe(14 * GiB);
  expect(dnsLimit()).toBe(6 * GiB);
});

it("keeps an operator-disabled client off below its share and rebalances on explicit resume", async () => {
  const { e, id, vpn, setTraffic, poll, dnsLimit } = await bundle();
  setTraffic(0, GiB);
  vpn().enable = false;
  await poll();
  expect(vpn().enable).toBe(false);
  expect(dnsLimit()).toBe(19 * GiB);
  await adminWrite(e, "subscription_toggle", { id, enabled: true }, "web");
  expect(vpn().enable).toBe(true);
  expect(vpn().totalGB + dnsLimit()).toBe(20 * GiB);
});

it("restores both quota-paused panels after an admin reset", async () => {
  const { e, id, vpn, clients, setTraffic, poll, dnsLimit } = await bundle();
  setTraffic(0, 10 * GiB);
  clients[0].used_bytes = 10 * GiB;
  await poll();
  expect(vpn().enable || clients[0].enabled).toBe(false);
  await adminWrite(e, "subscription_reset", { id }, "web");
  expect(vpn().enable && clients[0].enabled).toBe(true);
  expect(vpn().totalGB + dnsLimit()).toBe(20 * GiB);
  expect(
    (await links(e, id)).every((l) => !l.metered_bytes && !l.quota_paused),
  ).toBe(true);
});

it("does not transfer a share when a panel reports success but retains the old ceiling", async () => {
  const { api, register, clients } = await bundle(false);
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, options) =>
    url.includes("/clients/update/")
      ? Response.json({ success: true, obj: null })
      : upstream(url, options),
  );
  await expect(register()).rejects.toMatchObject({ code: "upstream" });
  expect(clients).toHaveLength(0);
});

it("retains usage after the earlier-expiring VPN link is removed", async () => {
  const { e, id, clients, setTraffic, poll, dnsLimit, header } = await bundle();
  setTraffic(2 * GiB, 5 * GiB);
  clients[0].used_bytes = GiB;
  await poll();
  await saveSettings(e, { backup_enabled: false, expired_delete_days: 1 });
  await run(
    e,
    "UPDATE subscription_links SET expires_at=1 WHERE subscription_id=? AND panel_id=2",
    id,
  );
  await scheduled(e, Math.floor(Date.now() / 1200000) * 1200000);
  expect(await links(e, id)).toHaveLength(1);
  await poll();
  expect(dnsLimit()).toBe(13 * GiB);
  expect(await header()).toContain(`download=${8 * GiB}; total=${20 * GiB}`);
  await adminWrite(e, "subscription_reset", { id }, "web");
  expect(dnsLimit()).toBe(20 * GiB);
  expect(await header()).toContain("download=0;");
});

it("charges both counters once across repeated polls, IP changes and a native counter reset", async () => {
  const { e, id, vpn, clients, setTraffic, poll, dnsLimit, header } =
    await bundle();
  setTraffic(GiB, 2 * GiB);
  clients[0].used_bytes = 4 * GiB;
  await poll();
  await poll();
  await activate(e, id, 1, "198.51.100.20");
  clients[0].used_bytes = GiB;
  setTraffic(2 * GiB, 3 * GiB);
  await poll();
  await poll();
  expect(vpn().totalGB + dnsLimit()).toBe(16 * GiB);
  expect(await header()).toContain(
    `upload=${2 * GiB}; download=${8 * GiB}; total=${20 * GiB}`,
  );
  const ls = await links(e, id);
  expect(ls.map((l) => l.metered_bytes)).toEqual([5 * GiB, 5 * GiB]);
});

it("does not invent a VPN reset on a null reading and still records healthy DNS usage", async () => {
  const { e, id, api, setTraffic, clients, poll, calls } = await bundle();
  setTraffic(GiB, 4 * GiB);
  await poll();
  calls.length = 0;
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, options) =>
    url.includes("/clients/traffic/")
      ? Response.json({ success: true, obj: null })
      : upstream(url, options),
  );
  clients[0].used_bytes = 2 * GiB;
  await poll();
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  expect((await links(e, id)).map((l) => l.counter_bytes)).toEqual([
    2 * GiB,
    5 * GiB,
  ]);
  api.mockImplementation(upstream);
  setTraffic(GiB, 5 * GiB);
  await poll();
  expect((await links(e, id)).map((l) => l.metered_bytes)).toEqual([
    2 * GiB,
    6 * GiB,
  ]);
});

it.each(["carry", "incremental", "full"] as const)(
  "renews after one panel retired in %s mode",
  async (mode) => {
    const { e, id, setTraffic, clients, poll, dnsLimit, header } =
      await bundle();
    setTraffic(GiB, 6 * GiB);
    clients[0].used_bytes = GiB;
    await poll();
    await run(
      e,
      "UPDATE subscription_links SET status='deleted',external_client_id=NULL,counter_bytes=0 WHERE subscription_id=? AND panel_id=2",
      id,
    );
    const order = await checkout(e, 1, {
      subscription: id,
      method: "wallet",
      mode,
      key: "next",
    });
    expect(order.status).toBe("fulfilled");
    const cap =
      (mode === "carry" ? 32 : mode === "incremental" ? 40 : 20) * GiB;
    expect((await service(e, id)).quota_bytes).toBe(cap);
    expect(dnsLimit()).toBe(mode === "incremental" ? 33 * GiB : cap);
    expect(await header()).toContain(
      `download=${mode === "incremental" ? 8 * GiB : 0}; total=${cap}`,
    );
  },
);

it("does not undo an explicit suspension even when the VPN had reached its share", async () => {
  const { e, id, setTraffic, clients, poll, vpn } = await bundle();
  setTraffic(0, 10 * GiB);
  await adminWrite(e, "subscription_toggle", { id, enabled: false }, "web");
  await poll();
  expect(vpn().enable || clients[0].enabled).toBe(false);
});

it("deducts native overrun from the other panel, then stops both at the shared cap", async () => {
  const { e, id, vpn, setTraffic, clients, poll, dnsLimit } = await bundle();
  setTraffic(2 * GiB, 10 * GiB);
  clients[0].used_bytes = 7 * GiB;
  await poll();
  expect(dnsLimit()).toBe(7.5 * GiB);
  expect(vpn().totalGB).toBe(12.5 * GiB);
  setTraffic(3 * GiB, 10 * GiB);
  await poll();
  expect(vpn().enable || clients[0].enabled).toBe(false);
  await expect(
    adminWrite(e, "subscription_toggle", { id, enabled: true }, "web"),
  ).rejects.toMatchObject({ code: "quotaExhausted" });
  expect(vpn().enable || clients[0].enabled).toBe(false);
});
