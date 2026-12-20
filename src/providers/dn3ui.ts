import { DAY, check, Problem, type Reset } from "../core";
import {
  Http,
  newLimit,
  type PanelProvider,
  type Quota,
  type Renewal,
} from "./types";
export const GB = 1e9;
export interface Listener {
  proto: "udp" | "tcp" | "dot" | "doh" | "doq";
  ip: string;
  port: number;
  path?: string;
  enabled: boolean;
}
export interface DnsSettings {
  server_ip: string;
  general: { domain: string; port: number; whitelist: boolean };
  dns: { listeners: Listener[] };
  api?: { enabled: boolean };
}
export interface Group {
  id: number;
  name: string;
  enabled: boolean;
  layer: "L4" | "L7";
  node_id: number;
  domains: string[];
  position: number;
}
interface ClientInput {
  name: string;
  enabled: boolean;
  ips: string[];
  all_groups: boolean;
  groups: number[];
  limit_gb: number;
  speed_mbps: number;
  reset: Reset;
  expires: string;
}
export interface DnsClient extends ClientInput {
  id: number;
  used_bytes: number;
  blocked: boolean;
  throttled: boolean;
  period_start: number;
}
export const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const dnsEnd = (date: string) => (date ? Date.parse(date) + DAY : 0);
export function ipAddress(value: string) {
  const ip = value.trim();
  if (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) &&
    ip.split(".").every((x) => String(+x) === x && +x <= 255)
  )
    return ip;
  if (ip.includes(":") && /^[\da-f:]+$/i.test(ip)) {
    try {
      return new URL("http://[" + ip + "]/").hostname.slice(1, -1);
    } catch {
      /* malformed IPv6 */
    }
  }
  throw new Problem("badIP");
}
function validate(d: ClientInput) {
  check(d.ips.length && d.ips.every((ip) => ip.trim()), "badIP");
  check(
    d.name.trim() &&
      d.speed_mbps >= 0 &&
      d.limit_gb >= 0 &&
      ["never", "day", "week", "month"].includes(d.reset),
  );
  check(
    !d.expires ||
      (/^\d{4}-\d\d-\d\d$/.test(d.expires) &&
        Number.isFinite(Date.parse(d.expires)) &&
        iso(Date.parse(d.expires)) === d.expires),
  );
}
type DnsCreate = Omit<ClientInput, "reset"> & { reset?: Reset };
export class Dn3UI extends Http implements PanelProvider<DnsCreate, DnsClient> {
  readonly kind = "dn3-ui";
  constructor(url: string, token: string) {
    super(url, token, "/api/v1");
  }
  async getSettings() {
    const {
      server_ip,
      general: { domain, port, whitelist },
      dns: { listeners },
      api,
    } = await this.json<DnsSettings>("/settings");
    check(whitelist && api?.enabled !== false, "whitelist");
    return {
      server_ip,
      general: { domain, port, whitelist },
      dns: { listeners },
    };
  }
  listGroups() {
    return this.json<Group[]>("/groups");
  }
  listClients() {
    return this.json<DnsClient[]>("/clients");
  }
  getClient(id: string) {
    return this.json<DnsClient>("/clients/" + encodeURIComponent(id));
  }
  async createClient(input: DnsCreate) {
    const d: ClientInput = {
      ...input,
      ips: input.ips.map(ipAddress),
      reset: input.reset ?? "never",
    };
    validate(d);
    return this.json<DnsClient>("/clients", "POST", d);
  }
  async updateClient(id: string, change: Partial<ClientInput>) {
    const d = { ...(await this.getClient(id)), ...change };
    if (change.ips !== undefined) d.ips = change.ips.map(ipAddress);
    validate(d);
    return this.json<DnsClient>("/clients/" + encodeURIComponent(id), "PUT", d);
  }
  toggleClient(id: string, enabled: boolean) {
    return this.json<DnsClient>("/clients/" + encodeURIComponent(id), "PATCH", {
      enabled,
    });
  }
  async setEnabled(id: string, enabled: boolean) {
    await this.toggleClient(id, enabled);
  }
  async deleteClient(id: string) {
    await this.json("/clients/" + encodeURIComponent(id), "DELETE");
  }
  async resetUsage(id: string) {
    await this.json("/clients/" + encodeURIComponent(id) + "/reset", "POST");
  }
  async testConnection() {
    await this.getSettings();
    return true;
  }
  async prepareRenewal(id: string, r: Renewal) {
    const d = await this.getClient(id);
    const start = Math.max(
      Date.parse(d.expires) || 0,
      Date.parse(iso(Date.now())),
    );
    const expiresAt = r.days ? start + (r.days + 1) * DAY : dnsEnd(d.expires);
    return {
      expiresAt,
      bytes: newLimit(Math.round(d.limit_gb * GB), d.used_bytes, r, GB),
    };
  }
  async applyRenewal(id: string, q: Quota) {
    await this.updateClient(id, {
      limit_gb: q.bytes / GB,
      expires: q.expiresAt ? iso(q.expiresAt - DAY) : "",
      enabled: true,
    });
  }
  async renew(id: string, r: Renewal) {
    const q = await this.prepareRenewal(id, r);
    await this.applyRenewal(id, q);
    if (r.resetUsage) await this.resetUsage(id);
    return q;
  }
  downloadBackup() {
    return this.send("/backup");
  }
  async restoreBackup(file: Blob, password = "") {
    const data = new FormData();
    data.append("file", file, "dns.tar.zst");
    if (password) data.append("password", password);
    const result = await this.json<{ ok: boolean }>("/restore", "POST", data);
    check(result.ok, "upstream");
  }
}
export function endpoints(s: DnsSettings) {
  const out = new Map<string, string>(),
    domain = s.general.domain || s.server_ip;
  for (const l of s.dns.listeners.filter((l) => l.enabled)) {
    const host = domain + (l.port ? ":" + l.port : "");
    if ((l.proto === "udp" || l.proto === "tcp") && s.server_ip) {
      const key = l.port === 53 ? "DNS IPv4" : "DNS " + l.proto.toUpperCase();
      out.set(key, s.server_ip + (l.port === 53 ? "" : ":" + l.port));
    } else if (domain && l.proto === "dot")
      out.set("DoT", "tls://" + (l.port === 853 ? domain : host));
    else if (domain && l.proto === "doq") out.set("DoQ", "quic://" + host);
    else if (domain && l.proto === "doh") {
      const port = l.port || s.general.port;
      out.set(
        "DoH",
        "https://" +
          domain +
          (port === 443 ? "" : ":" + port) +
          "/" +
          (l.path || "dns-query").replace(/^\/+/, ""),
      );
    }
  }
  return Object.fromEntries(out);
}
