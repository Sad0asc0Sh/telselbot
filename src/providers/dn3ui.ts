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
  cert?: { domain?: string; valid?: boolean };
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
export const dnsDate = (end: number) => (end ? iso(end - 1) : "");
// dn3-ui reads the end date in the server's timezone. Leave it as a fallback
// at or after the exact timestamp, which the Worker enforces separately.
export const dnsPanelEnd = (end: number) => (end ? end + 14 * 3600000 : 0);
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
  constructor(
    url: string,
    token: string,
    readonly publicEndpoints: PublicDns & { kariz?: true } = {},
  ) {
    super(url, token, "/api/v1");
  }
  private async readSettings() {
    const settings = await this.json<DnsSettings>("/settings");
    check(settings?.general && Array.isArray(settings.dns?.listeners), "upstream", 502);
    check(settings.general.whitelist && settings.api?.enabled !== false, "whitelist");
    return settings;
  }
  async getSettings() {
    const {
      server_ip,
      general: { domain, port, whitelist },
      dns: { listeners },
    } = await this.readSettings();
    return {
      server_ip,
      general: { domain, port, whitelist },
      dns: { listeners },
    };
  }
  // Admin only. The API reports a single certificate name, not every SAN.
  // Do not reject valid aliases or cache private panel settings in the portal.
  async checkIngress() {
    const [settings, groups] = await Promise.all([this.readSettings(), this.listGroups()]);
    const dot = formatDot(this.publicEndpoints.dot || "");
    const warnings: string[] = [];
    if (dot) {
      const [host, port] = dot.split(":");
      const cert = settings.cert;
      if (!settings.dns.listeners.some(l => l.enabled && l.proto === "dot"))
        warnings.push("dnsDotListenerOff");
      if (port) warnings.push("dnsDotCustomPort");
      if (cert?.valid !== true || !cert.domain) warnings.push("dnsDotCertInvalid");
      else {
        const name = cert.domain.toLowerCase();
        if (name !== host && name !== "*" + host.slice(host.indexOf(".")))
          warnings.push("dnsDotCertName");
      }
    }
    return {
      dot, warnings,
      groups: groups.filter(g => g.enabled).map(({id, name}) => ({id, name})),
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
  // A missing or reused native ID is not an outage. Treat it as missing only
  // after the authenticated client listing succeeds and confirms the name is absent.
  async linkedClient(id: string, name: string): Promise<DnsClient | null> {
    try {
      const client = await this.getClient(id);
      if (client.name === name && String(client.id) === id) return client;
    } catch {
      // Distinguish a removed client from an upstream transport failure below.
    }
    const clients = await this.listClients();
    const named = clients.filter((c) => c.name === name);
    if (!named.length) return null;
    check(named.length === 1 && String(named[0].id) === id, "conflict", 409);
    return named[0];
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
  async updateClient(
    id: string,
    change: Partial<ClientInput>,
    current?: DnsClient,
  ) {
    const d = { ...(current ?? (await this.getClient(id))), ...change };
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
      expires: dnsDate(q.expiresAt),
      enabled: q.enabled ?? true,
      ...(q.pooled ? { speed_mbps: 0, reset: "never" } : {}),
    });
  }
  async setQuota(
    id: string,
    bytes: number,
    enabled: boolean,
    current: DnsClient,
  ) {
    await this.updateClient(
      id,
      { limit_gb: bytes / GB, enabled, speed_mbps: 0, reset: "never" },
      current,
    );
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
const dnsProtocols = {
  dns: "",
  dot: "",
  doh: "https:",
  doq: "quic:",
} as const;
export type PublicDns = Partial<Record<keyof typeof dnsProtocols, string>>;
function publicDomain(host: string) {
  return (
    host.length <= 253 &&
    host.split(".").every((label) => label.length <= 63) &&
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i.test(
      host,
    ) &&
    !/\.(?:localhost|local|internal|lan|home|test|invalid|example|onion)$/i.test(
      host,
    )
  );
}
function publicHost(host: string) {
  if (/^\d+(\.\d+){3}$/.test(host)) {
    const [a, b, c] = host.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (host.startsWith("["))
    return /^\[[23][\da-f]{3}:/i.test(host) && !/^\[2001:db8:/i.test(host);
  return publicDomain(host);
}
export function formatDot(value: string) {
  return value
    .trim()
    .replace(/^tls:\/\//i, "")
    .replace(/\/$/, "")
    .replace(/:853$/, "")
    .replace(/\.(?=:|$)/, "")
    .toLowerCase();
}
function normalizeDot(raw: string) {
  const value = raw.trim();
  const stripped = value.replace(/^tls:\/\//i, "").replace(/\/$/, "");
  check(
    !/\s|\\|[?#]/.test(value) && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(stripped),
    "badDnsEndpoint",
  );
  const [rawHost, rawPort] = stripped.split(":");
  const host = rawHost.toLowerCase().replace(/\.$/, "");
  check(publicDomain(host), "badDnsEndpoint");
  if (rawPort === undefined) return host;
  const port = Number(rawPort);
  check(
    Number.isInteger(port) &&
      port >= 1 &&
      port <= 65535 &&
      String(port) === rawPort,
    "badDnsEndpoint",
  );
  return port === 853 ? host : `${host}:${port}`;
}
export function tunnelIPv4(value: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value) || !publicHost(value)) return false;
  const octets = value.split(".");
  return octets.every((x) => String(+x) === x && +x <= 255) &&
    !value.startsWith("192.0.0.") && !value.startsWith("192.88.99.");
}
export function publicDns(input: unknown): PublicDns & { kariz?: true } {
  check(
    input && typeof input === "object" && !Array.isArray(input),
    "badDnsEndpoint",
  );
  const result: PublicDns = {};
  for (const [key, protocol] of Object.entries(dnsProtocols) as [
    keyof PublicDns,
    string,
  ][]) {
    const raw = (input as Record<string, unknown>)[key];
    if (raw === undefined || raw === "") continue;
    check(typeof raw === "string" && raw.length <= 1000, "badDnsEndpoint");
    const value = raw.trim();
    if (!value) continue;
    if (key === "dot") {
      result.dot = normalizeDot(value);
      continue;
    }
    if (key === "dns" && /^[\da-f:]*:[\da-f:]*:[\da-f:]*$/i.test(value)) {
      let ip: string;
      try {
        ip = ipAddress(value);
      } catch {
        throw new Problem("badDnsEndpoint");
      }
      check(publicHost("[" + ip + "]"), "badDnsEndpoint");
      result.dns = ip;
      continue;
    }
    if (key === "dns")
      check(
        /^(?:[\da-z.-]+|\[[\da-f:]+\])(?::\d{1,5})?$/i.test(value),
        "badDnsEndpoint",
      );
    let url: URL;
    try {
      url = new URL(protocol ? value : "https://" + value);
    } catch {
      throw new Problem("badDnsEndpoint");
    }
    // Parse QUIC authorities with the standard host parser as well.
    let authority: URL;
    try {
      authority = new URL("https://" + url.host + "/");
    } catch {
      throw new Problem("badDnsEndpoint");
    }
    check(
      !/\s|\\|[?#]/.test(value) &&
        url.protocol === (protocol || "https:") &&
        !url.username &&
        !url.password &&
        authority.port !== "0" &&
        publicHost(authority.hostname) &&
        (key === "doh" || !url.pathname || url.pathname === "/"),
      "badDnsEndpoint",
    );
    result[key] =
      key === "dns"
        ? value
        : key === "doh"
          ? url.href
          : protocol + "//" + url.host;
  }
  if ((input as Record<string, unknown>).kariz === true) {
    check(result.dns && tunnelIPv4(result.dns) && !result.dot && !result.doh && !result.doq,
      "badTunnelDnsEndpoint");
    return { ...result, kariz: true };
  }
  return result;
}
export function endpoints(s: DnsSettings, ingress: PublicDns) {
  const enabled = new Set(
    s.dns.listeners.filter((l) => l.enabled).map((l) => l.proto),
  );
  const out: Record<string, string> = {};
  if (ingress.dns && (enabled.has("udp") || enabled.has("tcp")))
    out.DNS = ingress.dns;
  const dot = ingress.dot ? formatDot(ingress.dot) : "";
  if (dot && enabled.has("dot")) out.DoT = dot;
  if (ingress.doh && enabled.has("doh")) out.DoH = ingress.doh;
  if (ingress.doq && enabled.has("doq")) out.DoQ = ingress.doq;
  return out;
}
