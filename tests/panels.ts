import { vi } from "vitest";
import { run, seal, user, encode, encoder, type Env } from "../src/core";
export const dnsIngress = {
  dns: "9.9.9.9",
  doh: "https://dns-ingress.example.net/dns-query",
};
export async function seed(e: Env, bundle = true) {
  await user(e, 1, "Ali");
  for (const [id, kind, base] of [
    [1, "dn3-ui", "https://dns.example/secret"],
    [2, "3x-ui", "https://vpn.example/x"],
  ] as const) {
    await run(
      e,
      "INSERT INTO panels(id,kind,name,base_url,sub_base_url,token,dns_endpoints) VALUES(?,?,?,?,'https://sub.example/sub',?,?)",
      id,
      kind,
      kind,
      base,
      await seal(e, "apikey", "panel:" + base),
      JSON.stringify(id === 1 ? dnsIngress : {}),
    );
  }
  await run(e, "INSERT INTO categories(name) VALUES('cat')");
  await run(
    e,
    "INSERT INTO plans(category_id,name,price,volume_gb,duration_days) VALUES(1,'Plus',100,20,30)",
  );
  await run(
    e,
    "INSERT INTO plan_targets(plan_id,panel_id,group_ids) VALUES(1,1,'[2]')",
  );
  if (bundle)
    await run(
      e,
      "INSERT INTO plan_targets(plan_id,panel_id,inbound_ids) VALUES(1,2,'[2,3]')",
    );
}
export const dnsClient = {
  id: 12,
  ips: ["192.0.2.1"],
  enabled: true,
  name: "d",
  limit_gb: 10,
  used_bytes: 1230000000,
  speed_mbps: 3,
  groups: [2],
  all_groups: false,
  expires: "2035-01-01",
  reset: "never" as const,
  blocked: false,
  throttled: false,
};
export const vpnClient = {
  email: "a",
  totalGB: 10 * 1024 ** 3,
  expiryTime: -86400000,
  id: "32d08426-5f05-4dfb-a7ff-921c53db7368",
  password: "test-password",
  subId: "existing-sub",
  enable: true,
  limitIp: 3,
  tgId: 42,
  comment: "keep me",
};
export function panels(opts?: {
  inbounds?: { id: number; remark?: string; enable?: boolean }[];
  groups?: { id: number; name: string; enabled: boolean }[];
}) {
  const calls: {
    method: string;
    path: string;
    body: any;
    token: string | null;
  }[] = [];
  let clients: any[] = [];
  let vpn = { ...vpnClient };
  let vpnInbounds = [2, 3];
  let traffic = { up: 2 * 1024 ** 3, down: 1 * 1024 ** 3 };
  const inboundsList = opts?.inbounds ?? [{ id: 2 }, { id: 3 }];
  const groupsList = opts?.groups ?? [{ id: 2, name: "Media", enabled: true }];
  const api = vi.fn(async (input: string, options: RequestInit = {}) => {
    const url = new URL(input),
      path = url.pathname.replace(/^.*\/(api\/v1|panel\/api)/, ""),
      method = options.method || "GET";
    const body =
      typeof options.body === "string"
        ? JSON.parse(options.body)
        : options.body;
    calls.push({
      path,
      method,
      body,
      token: new Headers(options.headers).get("authorization"),
    });
    if (url.host === "sub.example")
      return new Response(
        encode(encoder.encode("vless://test@example.org:443#node")),
        {
          headers: {
            "subscription-userinfo":
              "upload=4; download=6; total=20; expire=2000000000",
          },
        },
      );
    if (url.host === "api.telegram.org")
      return Response.json({
        ok: true,
        result: path.endsWith("/getMe") ? { username: "samplebot" } : {},
      });
    if (url.host === "vpn.example") {
      if (path === "/server/fail2banStatus")
        return Response.json({ success: true, obj: { usable: true } });
      if (path === "/clients/add") {
        vpn = body.client;
        vpnInbounds = Array.isArray(body.inboundIds) ? [...body.inboundIds] : [2, 3];
        traffic = { up: 0, down: 0 };
      }
      if (path.endsWith("/attach") && Array.isArray(body?.inboundIds)) {
        vpnInbounds = [...new Set([...vpnInbounds, ...body.inboundIds])];
      }
      if (path.endsWith("/detach") && Array.isArray(body?.inboundIds)) {
        vpnInbounds = vpnInbounds.filter((id) => !body.inboundIds.includes(id));
      }
      if (path.startsWith("/clients/resetTraffic/"))
        traffic = { up: 0, down: 0 };
      if (path.startsWith("/clients/update/")) {
        const required = [
          "id",
          "password",
          "subId",
          "email",
          "totalGB",
          "expiryTime",
          "enable",
        ];
        if (
          !body ||
          required.some((k) => !Object.hasOwn(body, k)) ||
          "inboundIds" in body
        )
          return Response.json({ success: false }, { status: 400 });
        vpn = body;
      }
      return Response.json({
        success: true,
        obj: path.includes("/clients/get/")
          ? { client: vpn, inboundIds: [...vpnInbounds] }
          : path.includes("traffic/")
            ? {
                ...traffic,
                total: vpn.totalGB,
                expiryTime: vpn.expiryTime,
                enable: vpn.enable,
              }
            : path.endsWith("/list")
              ? inboundsList
              : null,
      });
    }
    if (path === "/settings")
      return Response.json({
        general: { domain: "127.0.0.1", port: 2053, whitelist: true },
        server_ip: "127.0.0.1",
        dns: {
          listeners: [
            { proto: "udp", enabled: true, port: 1153, ip: "127.0.0.1" },
            { proto: "doh", enabled: true, port: 0, path: "/resolve" },
            { proto: "dot", enabled: false, port: 853 },
          ],
        },
      });
    if (path === "/groups")
      return Response.json(groupsList);
    if (path === "/clients" && method === "GET") return Response.json(clients);
    if (path === "/clients" && method === "POST") {
      const c = {
        ...dnsClient,
        ...body,
        id: clients.length + 100,
        used_bytes: 0,
      };
      clients.push(c);
      return Response.json(c);
    }
    const id = Number(path.split("/")[2]),
      c = clients.find((x) => x.id === id);
    if (!c) return Response.json({}, { status: 404 });
    if (method === "PUT" || method === "PATCH") Object.assign(c, body);
    if (method === "DELETE") clients.splice(clients.indexOf(c), 1);
    if (path.endsWith("/reset")) c.used_bytes = 0;
    return Response.json(c);
  });
  vi.stubGlobal("fetch", api);
  return {
    calls,
    clients,
    api,
    vpn: () => vpn,
    vpnInbounds: () => [...vpnInbounds],
    setTraffic: (up: number, down: number) => {
      traffic = { up, down };
    },
  };
}
