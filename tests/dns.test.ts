import { afterEach, expect, it, vi } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { app } from "../src";
import { run, rows } from "../src/core";
import { checkout } from "../src/payments";
import { adjust } from "../src/financial";
import { service, links } from "../src/payments/fulfill";
import { activate } from "../src/services/dns";
import { adminRead, savePanel } from "../src/services/admin";
import { pollQuotas } from "../src/services/quota";
import { lockLinks, unlockLinks } from "../src/services/subscriptions";
import { GB, publicDns } from "../src/providers/dn3ui";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const first = "198.51.100.5",
  second = "198.51.100.6";
async function fixture(bundle = false) {
  const e = env(),
    mock = panels();
  await seed(e, bundle);
  await adjust(e, 1, 500, "seed");
  const { id } = await checkout(e, 1, {
    plan: 1,
    method: "wallet",
    key: "dns",
  });
  const url = e.PUBLIC_URL + "/s/" + (await service(e, id)).sub_token;
  const page = async (ip = first) =>
    (
      await app.fetch(
        new Request(url + "?view=page&lang=en", {
          headers: { "CF-Connecting-IP": ip },
        }),
        e,
      )
    ).text();
  const csrf = (await page()).match(/name="csrf" content="([^"]+)"/)![1];
  const post = (ip = first, hours = 0) =>
    app.fetch(
      new Request(url + "/dns-ip", {
        method: "POST",
        headers: {
          Origin: e.PUBLIC_URL,
          "CF-Connecting-IP": ip,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({ link_id: 1, hours }),
      }),
      e,
    );
  const link = async () => (await links(e, id))[0];
  mock.calls.length = 0;
  return { e, id, url, post, page, link, ...mock };
}

it("counts only admitted requests and marks pre-write lock refusals as retryable", async () => {
  const { e, id, post, calls } = await fixture();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T00:02:00Z"));
  vi.spyOn(console, "info").mockImplementation(() => {});
  expect(await lockLinks(e, id)).toBe(true);
  for (let i = 0; i < 5; i++) {
    const response = await post();
    expect(response.status).toBe(409);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toEqual({ error: "busy" });
  }
  await unlockLinks(e, id);
  await run(
    e,
    "INSERT INTO events(key,expires_at) VALUES(?,?)",
    "ip:1:" + first,
    Date.now() + 2000,
  );
  expect((await post()).status).toBe(409);
  expect(
    await rows(e, "SELECT count FROM events WHERE key LIKE 'rate:dns:%'"),
  ).toEqual([]);
  expect(calls).toHaveLength(0);
  await run(e, "DELETE FROM events WHERE key=?", "ip:1:" + first);
  for (let i = 0; i < 5; i++) expect((await post()).status).toBe(200);
  expect(calls.filter((x) => x.method !== "GET")).toHaveLength(1);
  const limited = await post();
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("180");
  expect(await rows(e, "SELECT * FROM events WHERE key LIKE 'ip:%'")).toEqual(
    [],
  );
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(
    first,
  );
});

it("retains the existing capped DNS share while VPN is offline, then requires reconciliation when exhausted", async () => {
  const { e, id, api, clients, vpn, link } = await fixture(true);
  await activate(e, id, 1, first);
  const original = clients[0].limit_gb;
  const previousVPN = vpn().totalGB;
  const upstream = api.getMockImplementation()!;
  api
    .mockClear()
    .mockImplementation(async (input, options) =>
      input.includes("vpn.example")
        ? new Response("{}", { status: 503 })
        : upstream(input, options),
    );
  await activate(e, id, 1, second);
  expect(api.mock.calls.some(([url]) => url.includes("vpn.example"))).toBe(
    false,
  );
  expect(clients[0].limit_gb).toBe(original);
  expect(vpn().totalGB).toBe(previousVPN);
  expect((await link()).client_ip).toBe(second);
  clients[0].used_bytes = Math.round(original * GB);
  await expect(activate(e, id, 1, first)).rejects.toMatchObject({
    code: "upstream",
  });
  expect(clients[0].ips).toEqual([second]);
});

it("meters small changes without rewriting either panel, but rebalances large changes and enforces the total", async () => {
  const { e, id, clients, calls, link, vpn } = await fixture(true);
  await activate(e, id, 1, first);
  const total = (await service(e, id)).quota_bytes;
  calls.length = 0;
  clients[0].used_bytes = 5000000;
  await pollQuotas(e, Date.now());
  expect((await link()).metered_bytes).toBe(5000000);
  expect(calls.filter((x) => x.method !== "GET")).toEqual([]);
  clients[0].used_bytes = 100000000;
  await pollQuotas(e, Date.now() + 60000);
  expect(calls.some((x) => x.method === "PUT")).toBe(true);
  expect(vpn().totalGB + Math.round(clients[0].limit_gb * GB)).toBe(total);
  clients[0].limit_gb += 0.0001;
  await pollQuotas(e, Date.now() + 120000);
  expect(vpn().totalGB + Math.round(clients[0].limit_gb * GB)).toBe(total);
});

it("recovers lost create/update responses by reading back once, never replaying writes", async () => {
  const { e, id, api, clients, link, calls } = await fixture();
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, opts) => {
    const r = await upstream(url, opts);
    if (opts?.method === "POST" || opts?.method === "PUT")
      throw new TypeError("lost reply");
    return r;
  });
  await activate(e, id, 1, first);
  clients[0].used_bytes = 4000;
  await activate(e, id, 1, second, 1);
  expect(await link()).toMatchObject({
    status: "active",
    client_ip: second,
    metered_bytes: 4000,
  });
  expect(clients).toHaveLength(1);
  expect(calls.filter((x) => x.method !== "GET").map((x) => x.method)).toEqual([
    "POST",
    "PUT",
  ]);
});

it("does not accept an uncertain write when the IP, lease or identity can't be verified", async () => {
  const { e, id, api, link, clients, page } = await fixture();
  await activate(e, id, 1, first);
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, opts) => {
    if (opts?.method === "PUT") throw new TypeError("lost request");
    if (url.endsWith("/clients/100"))
      return Response.json({
        ...clients[0],
        ips: [second],
        name: "another-account",
      });
    return upstream(url, opts);
  });
  await expect(activate(e, id, 1, second)).rejects.toMatchObject({
    code: "upstream",
  });
  expect((await link()).client_ip).toBe(first);
  clients[0].ips = [second];
  const html = await page(second);
  expect(html).not.toContain("ip-box current matched");
  expect(html).toContain("The panel and subscription do not agree");
});

it("never presents a blocked, exhausted or expired lease as a matched IP", async () => {
  const { e, id, api, link, clients, page } = await fixture();
  await activate(e, id, 1, first, 1);
  const old = await link();
  clients[0].used_bytes = clients[0].limit_gb * GB;
  await expect(activate(e, id, 1, second)).rejects.toMatchObject({
    code: "quotaExhausted",
  });
  expect(clients[0].ips).toEqual([first]);
  expect(await page()).not.toContain("ip-box current matched");
  clients[0].used_bytes = 0;
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (url, opts) => {
    const r = await upstream(url, opts);
    if (opts?.method === "PUT") {
      clients[0].blocked = true;
      return Response.json(clients[0]);
    }
    return r;
  });
  await expect(activate(e, id, 1, second)).rejects.toMatchObject({
    code: "dnsBlocked",
  });
  expect((await link()).client_ip).toBe(first);
  expect(await page(second)).not.toContain("ip-box current matched");
  Object.assign(clients[0], { blocked: false, ips: [first] });
  vi.spyOn(Date, "now").mockReturnValue(old.ip_expires_at + 10);
  expect(await page()).not.toContain("ip-box current matched");
});

it("reclaims an expired store lease before cron without taking a live IP or discarding usage", async () => {
  const { e, id, clients, link } = await fixture();
  await activate(e, id, 1, first, 1);
  const other = await checkout(e, 1, {
    plan: 1,
    method: "wallet",
    key: "other",
  });
  const next = (await links(e, other.id))[0];
  clients[0].used_bytes = GB;
  await expect(activate(e, other.id, next.id, first)).rejects.toMatchObject({
    code: "ipConflict",
  });
  const expiry = (await link()).ip_expires_at;
  vi.spyOn(Date, "now").mockReturnValue(expiry + 1);
  await activate(e, other.id, next.id, first);
  expect(await link()).toMatchObject({
    status: "pending_ip",
    client_ip: null,
    metered_bytes: GB,
  });
  expect(clients).toHaveLength(1);
  expect(clients[0].name).toBe(next.client_name);
});

it("shows a retry form on a temporary DNS outage and returns upstream, not expired, to raw clients", async () => {
  const { e, id, url, api, page } = await fixture();
  await activate(e, id, 1, first);
  api.mockImplementation(async () => new Response("{}", { status: 503 }));
  const html = await page();
  expect(html).toContain('class="dns-form"');
  expect(html).toContain("Cannot verify your IP");
  expect(html).not.toContain("ip-box current matched");
  expect((await app.fetch(new Request(url + "?raw=1"), e)).status).toBe(502);
});

it("normalizes an absolute DNS name or stray trailing slash without accepting URLs or paths", () => {
  for (const dot of [
    "DNS.Example.Net./",
    "dns.example.net/",
    "tls://dns.example.net.:853/",
  ])
    expect(publicDns({ dot })).toEqual({ dot: "dns.example.net" });
  for (const dot of [
    "https://dns.example.net/",
    "dns.example.net..",
    "dns.example.net//",
    "dns.example.net/bad",
  ])
    expect(() => publicDns({ dot })).toThrow("badDnsEndpoint");
});

it("withdraws the old edge lease if the panel cannot confirm a change", async () => {
  const { e, id, api, link } = await fixture();
  await run(
    e,
    "UPDATE panels SET dns_endpoints=? WHERE id=1",
    JSON.stringify({ dns: "8.8.4.4", kariz: true }),
  );
  await activate(e, id, 1, "9.9.9.8", 1, true);
  expect((await link()).ip_edge_verified).toBe(1);
  const upstream = api.getMockImplementation()!;
  api.mockImplementation(async (input, opts) => {
    const res = await upstream(input, opts);
    if (opts?.method === "PUT" || input.endsWith("/clients/100"))
      throw new Error("connection lost");
    return res;
  });
  await expect(activate(e, id, 1, "1.1.1.2", 1, true)).rejects.toMatchObject({
    code: "upstream",
  });
  expect((await link()).ip_edge_verified).toBe(0);
  api.mockImplementation(upstream);
  await activate(e, id, 1, "1.1.1.2", 1, true);
  expect(await link()).toMatchObject({
    ip_edge_verified: 1,
    client_ip: "1.1.1.2",
  });
});

it("does not overwrite a disabled or administratively blocked client", async () => {
  const { e, id, clients, link, calls } = await fixture();
  await activate(e, id, 1, first);
  calls.length = 0;
  clients[0].enabled = false;
  await expect(activate(e, id, 1, second)).rejects.toMatchObject({
    code: "disabled",
  });
  Object.assign(clients[0], { enabled: true, blocked: true });
  await expect(activate(e, id, 1, second)).rejects.toMatchObject({
    code: "dnsBlocked",
  });
  expect((await link()).client_ip).toBe(first);
  expect(calls.every((c) => c.method === "GET")).toBe(true);
});

it("rechecks IP ownership under contention with a quota poll", async () => {
  const { e, id, api, clients, post, link } = await fixture(true);
  await activate(e, id, 1, first);
  clients[0].used_bytes = 100000000;
  const upstream = api.getMockImplementation()!;
  let release!: () => void, entered!: () => void;
  const request = new Promise<void>((res) => {
    entered = res;
  });
  const hold = new Promise<void>((res) => {
    release = res;
  });
  api.mockImplementation(async (input, opts) => {
    if (input.includes("dns.example") && opts?.method === "PUT") {
      entered();
      await hold;
    }
    return upstream(input, opts);
  });
  const poll = pollQuotas(e, Date.now());
  try {
    await Promise.race([
      request,
      poll.then(() => {
        throw Error("Expected a quota update");
      }),
    ]);
    const busy = await post(second);
    expect(busy.status).toBe(409);
    expect(busy.headers.get("Retry-After")).toBe("1");
    expect((await link()).client_ip).toBe(first);
  } finally {
    release();
    await poll;
  }
  expect((await post(second)).status).toBe(200);
  expect(clients[0].ips).toEqual([second]);
  expect((await link()).client_ip).toBe(second);
});

it("warns before an IPv6 switch and permits a single registered address", async () => {
  const { e, id, page, clients } = await fixture();
  await activate(e, id, 1, first);
  const ipv6 = "2001:db8::8";
  expect(await page(ipv6)).toContain("Your IP family changed");
  await activate(e, id, 1, ipv6);
  expect(clients[0].ips).toEqual([ipv6]);
  expect(await page(ipv6)).toContain("ip-box current matched");
});

it("keeps DoT diagnostics admin-only, without rejecting SAN aliases or disclosing private settings", async () => {
  const { e, api, page } = await fixture();
  await savePanel(e, {
    id: 1,
    kind: "dn3-ui",
    name: "dns",
    base_url: "https://dns.example/secret",
    dns_endpoints: { dot: "tls://DNS.Example.Net.:853/" },
  });
  const original = api.getMockImplementation()!;
  const settings = {
    general: { whitelist: true, domain: "admin.example.net", port: 2053 },
    cert: { domain: "admin.example.net", valid: true },
    dns: {
      listeners: [{ enabled: true, proto: "dot", port: 853, ip: "127.0.0.1" }],
    },
    api: { enabled: true, token: "not-for-display" },
  };
  api.mockImplementation(async (input, opt) =>
    input.endsWith("/settings")
      ? Response.json(settings)
      : original(input, opt),
  );
  const check = () => adminRead(e, "dns_check", "1");
  expect(await check()).toEqual({
    dot: "dns.example.net",
    warnings: ["dnsDotCertName"],
    groups: [{ id: 2, name: "Media" }],
  });
  const html = await page();
  expect(html).toContain("dns.example.net");
  expect(html).not.toContain("admin.example.net");
  expect(html).not.toContain("not-for-display");
  settings.cert.domain = "*.example.net";
  expect(await check()).toMatchObject({ warnings: [] });
  settings.cert.valid = false;
  settings.dns.listeners[0].enabled = false;
  expect(await check()).toMatchObject({
    warnings: ["dnsDotListenerOff", "dnsDotCertInvalid"],
  });
});
