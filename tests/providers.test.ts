import { it, expect, afterEach, vi } from "vitest";
import { panels, dnsClient, dnsIngress, vpnClient, seed } from "./panels";
import { env } from "./env";
import { ThreeXUI, GiB } from "../src/providers/threexui";
import {
  Dn3UI,
  endpointEntries,
  endpoints,
  ipAddress,
  publicDns,
} from "../src/providers/dn3ui";
import { parseUris } from "../src/portal";
import { DAY, run, required } from "../src/core";
import { activate } from "../src/services/dns";
afterEach(() => {
  vi.unstubAllGlobals();
});
const x = new ThreeXUI(
  "https://vpn.example/x",
  "token",
  "https://sub.example/sub",
);
const d = new Dn3UI("https://dns.example/secret", "token");
const increment = {
  days: 5,
  gb: 4,
  resetUsage: false,
  preserveRemaining: false,
};
it("sends both credentials, hold time and multiple inbounds with Bearer", async () => {
  const { calls } = panels();
  const { client, url } = await x.createClient({
    days: 10,
    gb: 2,
    email: "a",
    firstUse: true,
    inboundIds: [2, 4],
  });
  expect(client.password).toBe(client.id);
  expect(client.expiryTime).toBe(-10 * DAY);
  expect(client.totalGB).toBe(2 * GiB);
  expect(url).toContain("/sub/" + client.subId);
  expect(calls[0]).toMatchObject({
    method: "POST",
    path: "/clients/add",
    body: { inboundIds: [2, 4] },
    token: "Bearer token",
  });
});
it("extends negative expiry, updates a flat client and resets preserved bytes", async () => {
  const { calls } = panels();
  const a = await x.renew("a", increment, [2]);
  expect(a).toEqual({ expiresAt: -6 * DAY, bytes: 14 * GiB });
  expect(calls.at(-1)?.body).toEqual({
    ...vpnClient,
    totalGB: 14 * GiB,
    expiryTime: -6 * DAY,
  });
  const b = await x.renew(
    "a",
    { ...increment, resetUsage: true, preserveRemaining: true },
    [2],
  );
  expect(b.bytes).toEqual(15 * GiB);
  expect(calls.at(-1)?.path).toBe("/clients/resetTraffic/a");
  expect(
    (await x.renew("a", { ...increment, resetUsage: true }, [2])).bytes,
  ).toEqual(4 * GiB);
});
it("round trips the entire 3X-UI client without posting inbound IDs on disable, renewal and enable", async () => {
  const { calls } = panels();
  await x.setEnabled("a", false);
  const q = { expiresAt: Date.now() + DAY, bytes: 20 * GiB };
  await x.applyRenewal("a", q);
  await x.setEnabled("a", false);
  await x.setEnabled("a", true);
  const renewed = { ...vpnClient, totalGB: q.bytes, expiryTime: q.expiresAt };
  const posted = calls.filter((c) => c.method === "POST");
  expect(posted.map((c) => c.body)).toEqual([
    { ...vpnClient, enable: false },
    renewed,
    { ...renewed, enable: false },
    renewed,
  ]);
  expect(calls.map((c) => c.path)).toEqual(
    posted.flatMap(() => ["/clients/get/a", "/clients/update/a"]),
  );
  expect(await x.getClient("a")).toMatchObject(renewed);
});
it("serializes a v3 database record using the panel's client UUID and address list", async () => {
  const { api, calls } = panels();
  api.mockResolvedValueOnce(
    Response.json({
      success: true,
      obj: {
        client: {
          ...vpnClient,
          id: 123,
          uuid: vpnClient.id,
          allowedIPs: "10.0.0.2/32, fd00::2/128",
        },
        inboundIds: [2],
      },
    }),
  );
  await x.setEnabled("a", false);
  expect(calls[0].body).toMatchObject({
    ...vpnClient,
    enable: false,
    allowedIPs: ["10.0.0.2/32", "fd00::2/128"],
  });
  expect(calls[0].body).not.toHaveProperty("inboundIds");
});
it("accepts null traffic before first use but rejects malformed traffic", async () => {
  const { api } = panels();
  api.mockResolvedValueOnce(Response.json({ success: true, obj: null }));
  expect(await x.getClientTraffic("a")).toEqual({
    up: 0,
    down: 0,
    total: 0,
    expiryTime: 0,
    enable: true,
  });
  api.mockResolvedValueOnce(Response.json({ success: true, obj: { up: 1 } }));
  await expect(x.getClientTraffic("a")).rejects.toThrow("upstream");
});
it("falls back only for unsupported reset routes", async () => {
  const { api, calls } = panels();
  api.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await x.resetUsage("a", [3, 4]);
  expect(calls.map((c) => c.path)).toEqual([
    "/inbounds/3/resetClientTraffic/a",
    "/inbounds/4/resetClientTraffic/a",
  ]);
});
it("preserves DNS fields on PUT and uses decimal quotas and enabled listeners", async () => {
  const { clients, calls } = panels();
  clients.push({ ...dnsClient });
  await expect(d.createClient({ ...dnsClient, ips: [] })).rejects.toThrow(
    "badIP",
  );
  const created = await d.createClient({ ...dnsClient, reset: undefined });
  expect(created.reset).toBe("never");
  await d.renew("12", increment);
  expect(calls.at(-1)?.body).toMatchObject({
    ...dnsClient,
    limit_gb: 14,
    expires: "2035-01-06",
  });
  await d.renew("12", {
    ...increment,
    resetUsage: true,
    preserveRemaining: true,
  });
  expect(clients[0].limit_gb).toBeCloseTo(16.77);
  expect(clients[0].used_bytes).toBe(0);
  expect(endpoints(await d.getSettings(), dnsIngress)).toEqual({
    DNS: dnsIngress.dns,
    DoH: dnsIngress.doh,
  });
});
it("normalizes changed DNS addresses, rejects invalid IPs and encodes ID path segments", async () => {
  const { clients, calls, api } = panels();
  clients.push({ ...dnsClient });
  await d.updateClient("12", { ips: [" 2001:0db8::0001 ", " 192.0.2.2 "] });
  expect(clients[0].ips).toEqual(["2001:db8::1", "192.0.2.2"]);
  await expect(d.updateClient("12", { ips: ["not-an-ip"] })).rejects.toThrow(
    "badIP",
  );
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  api.mockImplementation(async () => Response.json({ ok: true }));
  const id = "12/a?#";
  await d.toggleClient(id, false);
  await d.deleteClient(id);
  await d.resetUsage(id);
  const url = "https://dns.example/secret/api/v1/clients/12%2Fa%3F%23";
  expect(api.mock.calls.slice(-3).map(([u]) => u)).toEqual([
    url,
    url,
    url + "/reset",
  ]);
});
it("rejects an active or unmanaged IP owner then reclaims only a matching inactive store link", async () => {
  const e = env(),
    { clients } = panels();
  await seed(e);
  for (const [id, status] of [
    ["a", "active"],
    ["b", "pending_ip"],
  ]) {
    await run(
      e,
      "INSERT INTO orders(id,telegram_id,request_key,kind,amount,method,status,snapshot,created_at,updated_at) VALUES(?,1,?,'buy',0,'wallet','fulfilled','{}',0,0)",
      id,
      id,
    );
    await run(
      e,
      "INSERT INTO subscriptions(id,order_id,telegram_id,plan_id,sub_token,status,created_at) VALUES(?,?,1,1,?,?,0)",
      id,
      id,
      id,
      status,
    );
    await run(
      e,
      "INSERT INTO subscription_links(subscription_id,panel_id,client_name,status,duration_days,volume_gb,inbound_ids,group_ids,speed_mbps,reset_mode) VALUES(?,1,?,?,2,10,'[]','[2]',0,'never')",
      id,
      id === "a" ? "d" : "new",
      status,
    );
  }
  clients.push({ ...dnsClient });
  const ip = dnsClient.ips[0];
  await expect(activate(e, "b", 2, ip)).rejects.toThrow("ipConflict");
  clients[0].enabled = false;
  await expect(activate(e, "b", 2, ip)).rejects.toThrow("ipConflict");
  await run(
    e,
    "UPDATE subscription_links SET external_client_id='12',client_ip=? WHERE id=1",
    ip,
  );
  await activate(e, "b", 2, ip);
  expect(clients).toHaveLength(1);
  expect(clients[0].name).toBe("new");
  expect(clients[0].expires).toMatch(/^\d{4}-\d\d-\d\d$/);
  expect(
    await required(e, "SELECT status FROM subscription_links WHERE id=1"),
  ).toEqual({ status: "deleted" });
});
it("sends the panel-specific multipart restore fields and bearer token", async () => {
  const { api } = panels();
  const blob = new Blob(["fixture"]);
  api
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  await x.restoreBackup(blob);
  await d.restoreBackup(blob, "archive password");
  const [[vpn, opts], [dns, dnsOpts]] = api.mock.calls;
  expect(vpn).toBe("https://vpn.example/x/panel/api/server/importDB");
  expect(dns).toBe("https://dns.example/secret/api/v1/restore");
  for (const o of [opts, dnsOpts]) {
    expect(o?.method).toBe("POST");
    expect(new Headers(o?.headers).get("Authorization")).toBe("Bearer token");
  }
  expect((opts!.body as FormData).get("db")).toBeInstanceOf(Blob);
  expect((dnsOpts!.body as FormData).get("file")).toBeInstanceOf(Blob);
  expect((dnsOpts!.body as FormData).get("password")).toBe("archive password");
});
it("extends a future epoch date, restarts expired packages and preserves unlimited quotas", async () => {
  panels();
  const future = Date.now() + DAY;
  await x.createClient({
    days: 1,
    gb: 1,
    email: "a",
    expiresAt: future,
    inboundIds: [5],
  });
  expect((await x.renew("a", increment, [5])).expiresAt).toBe(future + 5 * DAY);
  const now = Date.now();
  await x.createClient({
    days: 1,
    gb: 1,
    email: "a",
    expiresAt: now - DAY,
    inboundIds: [5],
  });
  const replaced = await x.renew(
    "a",
    { ...increment, gb: 0, resetUsage: true },
    [5],
  );
  expect(replaced.expiresAt).toBeGreaterThanOrEqual(now + 5 * DAY);
  expect(replaced.bytes).toBe(0);
});
it("requires DNS enforcement and preserves disabled listener privacy", async () => {
  const { api } = panels();
  api.mockResolvedValueOnce(
    Response.json({
      general: { port: 443, domain: "resolver.example", whitelist: false },
      dns: { listeners: [] },
    }),
  );
  await expect(d.testConnection()).rejects.toThrow("whitelist");
  expect(
    endpoints(
      {
        server_ip: "192.0.2.2",
        general: { domain: "dns.example", port: 443, whitelist: true },
        dns: {
          listeners: [
            { ip: "0.0.0.0", port: 853, proto: "dot", enabled: true },
            { ip: "0.0.0.0", port: 853, proto: "doq", enabled: true },
            { ip: "0.0.0.0", port: 53, proto: "tcp", enabled: false },
          ],
        },
      },
      {
        dns: dnsIngress.dns,
        dot: "tls://dns.example.net",
        doq: "quic://dns.example.net:853",
      },
    ),
  ).toEqual({
    DoT: "dns.example.net",
    DoQ: "quic://dns.example.net:853",
  });
});
it("accepts only public ingress addresses and never reads listener addresses for customers", async () => {
  for (const dns of [
    "127.0.0.1:1153",
    "10.0.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "[::1]",
    "[fd00::1]",
    "localhost",
    "test.lan",
    "1.1.1.1:0",
  ])
    expect(() => publicDns({ dns })).toThrow("badDnsEndpoint");
  for (const dot of [
    "https://dns.example.net",
    "http://dns.example.net",
    "quic://dns.example.net",
    "tls://tls://dns.example.net",
    "tls://",
    "tls://user:secret@dns.example.net",
    "dns.example.net/dns-query",
    "dns.example.net?a=1",
    "dns.example.net#frag",
    "dns.example.net:0",
    "dns.example.net:65536",
    "dns.example.net:0853",
    "1.1.1.1",
    "tls://1.1.1.1",
    "127.0.0.1",
    "[2606:4700:4700::1111]",
    "localhost",
    "dns.lan",
    "dns.example",
  ])
    expect(() => publicDns({ dot })).toThrow("badDnsEndpoint");
  for (const doh of [
    "https://127.0.0.1/dns-query",
    "https://user:secret@resolver.example.net/dns-query",
    "http://resolver.example.net/dns-query",
  ])
    expect(() => publicDns({ doh })).toThrow("badDnsEndpoint");
  expect(
    publicDns({
      ...dnsIngress,
      dns: "9.9.9.9:5353",
      dot: "dns.dgkkala1.ir",
      doq: "quic://dns.example.net:8853",
    }),
  ).toEqual({
    dns: "9.9.9.9:5353",
    doh: dnsIngress.doh,
    dot: "dns.dgkkala1.ir",
    doq: "quic://dns.example.net:8853",
  });
  expect(publicDns({ dot: "DNS.Example.Net" })).toEqual({
    dot: "dns.example.net",
  });
  expect(publicDns({ dot: "tls://dns.example.net" })).toEqual({
    dot: "dns.example.net",
  });
  expect(publicDns({ dot: "TLS://dns.example.net:853/" })).toEqual({
    dot: "dns.example.net",
  });
  expect(publicDns({ dot: "dns.example.net:853" })).toEqual({
    dot: "dns.example.net",
  });
  expect(publicDns({ dot: "tls://dns.example.net:8853" })).toEqual({
    dot: "dns.example.net:8853",
  });
  expect(publicDns({ dot: "dns.example.net:443" })).toEqual({
    dot: "dns.example.net:443",
  });
  panels();
  expect(endpoints(await d.getSettings(), {})).toEqual({});
});

it("supports dynamic multi-DNS entries with flags, labels, and Kariz mode alongside DoT/DoH", async () => {
  const multi = publicDns({
    kariz: true,
    items: [
      {
        flag: "de",
        label: "Germany Tunnel",
        dns: "87.107.128.233",
        dot: "tls://dns.dgkkala1.ir:853",
        doh: "https://dns.dgkkala1.ir/dns-query",
      },
      {
        flag: "🇺🇸",
        label: "USA Exit",
        dns: "13.185.20.13",
      },
      { flag: "", label: "", dns: "", dot: "", doh: "", doq: "" },
    ],
  });
  expect(multi).toEqual({
    dns: "87.107.128.233",
    dot: "dns.dgkkala1.ir",
    doh: "https://dns.dgkkala1.ir/dns-query",
    kariz: true,
    items: [
      {
        flag: "DE",
        label: "Germany Tunnel",
        dns: "87.107.128.233",
        dot: "dns.dgkkala1.ir",
        doh: "https://dns.dgkkala1.ir/dns-query",
      },
      {
        flag: "US",
        label: "USA Exit",
        dns: "13.185.20.13",
      },
    ],
  });

  // Single unflagged/unlabeled row stays compact for backward compatibility.
  expect(
    publicDns({
      items: [{ dns: "9.9.9.9:5353", dot: "dns.example.net" }],
    }),
  ).toEqual({ dns: "9.9.9.9:5353", dot: "dns.example.net" });

  // Kariz mode still requires a bare public IPv4 in primary DNS.
  expect(() => publicDns({ kariz: true, dot: "dns.dgkkala1.ir" })).toThrow(
    "badTunnelDnsEndpoint",
  );
  expect(() =>
    publicDns({ kariz: true, dns: "87.107.128.233:53" }),
  ).toThrow("badTunnelDnsEndpoint");

  // Invalid flag or too many rows rejected.
  expect(() =>
    publicDns({ items: [{ flag: "XX", dns: "9.9.9.9" }] }),
  ).toThrow("badDnsEndpoint");
  expect(() =>
    publicDns({
      items: Array.from({ length: 13 }, (_, i) => ({
        dns: `1.1.1.${i + 1}`,
      })),
    }),
  ).toThrow("badDnsEndpoint");

  const s = {
    server_ip: "127.0.0.1",
    general: { domain: "panel.example", port: 8443, whitelist: true },
    dns: {
      listeners: [
        { proto: "udp" as const, ip: "127.0.0.1", port: 53, enabled: true },
        { proto: "dot" as const, ip: "127.0.0.1", port: 853, enabled: true },
        { proto: "doh" as const, ip: "127.0.0.1", port: 443, enabled: false },
      ],
    },
  };
  expect(endpointEntries(s, multi, "en")).toEqual([
    {
      flag: "DE",
      emoji: "🇩🇪",
      label: "Germany Tunnel",
      addresses: { DNS: "87.107.128.233", DoT: "dns.dgkkala1.ir" },
    },
    {
      flag: "US",
      emoji: "🇺🇸",
      label: "USA Exit",
      addresses: { DNS: "13.185.20.13" },
    },
  ]);
  expect(
    endpointEntries(s, { flag: "NL", dns: "9.9.9.9" }, "fa"),
  ).toEqual([
    {
      flag: "NL",
      emoji: "🇳🇱",
      label: "هلند",
      addresses: { DNS: "9.9.9.9" },
    },
  ]);
});

it("normalizes IPv4-mapped IPv6 addresses and parses vpn/masque/unpadded base64 URIs", () => {
  expect(ipAddress("::ffff:198.51.100.7")).toBe("198.51.100.7");
  expect(ipAddress(" ::FFFF:192.0.2.31 ")).toBe("192.0.2.31");
  expect(() => ipAddress("::ffff:999.1.1.1")).toThrow("badIP");
  expect(ipAddress("2001:0db8::0001")).toBe("2001:db8::1");

  const payload = "vless://a@example.org:443#one\nvpn://amnezia-config\nmasque://m@example.org:443#two\nwg://k@example.org:51820#three";
  const unpaddedMultiline = btoa(payload).replace(/=+$/, "").match(/.{1,16}/g)!.join("\n");
  expect(parseUris(unpaddedMultiline)).toEqual([
    "vless://a@example.org:443#one",
    "vpn://amnezia-config",
    "masque://m@example.org:443#two",
    "wg://k@example.org:51820#three",
  ]);
});
