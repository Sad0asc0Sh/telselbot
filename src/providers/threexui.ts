import { check, DAY, https, random } from "../core";
import {
  Http,
  missingRoute,
  newLimit,
  PanelError,
  type Renewal,
  type Quota,
  type PanelProvider,
} from "./types";
export const GiB = 1024 ** 3;
export interface Inbound {
  id: number;
  remark: string;
  protocol: string;
  enable: boolean;
  settings?: string | { clients?: Client[] };
}
interface Client {
  limitIp?: number;
  limitHwid?: number;
  email: string;
  id: string | number;
  uuid?: string;
  password?: string;
  allowedIPs?: string | string[];
  subId: string;
  totalGB: number;
  expiryTime: number;
  enable: boolean;
  reset?: number;
  resetDay?: number;
  resetWeekday?: number;
  trafficReset?: string;
}
export interface Traffic {
  up: number;
  down: number;
  total: number;
  expiryTime: number;
  enable?: boolean;
}
interface Result<T> {
  success: boolean;
  obj: T;
}
type Create = {
  userLimit?: number;
  email: string;
  days: number;
  gb: number;
  inboundIds: number[];
  firstUse?: boolean;
  subId?: string;
  expiresAt?: number;
  enabled?: boolean;
};
const segment = encodeURIComponent;
const fixedQuota = {
  reset: 0,
  resetDay: 0,
  resetWeekday: 0,
  trafficReset: "never",
};
export class ThreeXUI
  extends Http
  implements PanelProvider<Create, Client, { client: Client; url: string }>
{
  readonly kind = "3x-ui";
  constructor(
    url: string,
    token: string,
    private subBase: string,
  ) {
    super(url, token, "/panel/api");
  }
  private async api<T>(path: string, method = "GET", data?: object) {
    const r = await this.json<Result<T>>(path, method, data);
    if (r.success !== true) throw new PanelError(200);
    return r.obj;
  }
  subscriptionUrl(id: string) {
    return https(this.subBase) + "/" + segment(id);
  }
  listInbounds() {
    return this.api<Inbound[]>("/inbounds/list");
  }
  async testConnection() {
    return Array.isArray(await this.listInbounds());
  }
  async ipLimitStatus() {
    try {
      const status = await this.api<{
        usable?: boolean;
        enabled?: boolean;
        installed?: boolean;
      }>("/server/fail2banStatus");
      if (status?.enabled === false) return "fail2banDisabled";
      if (status?.installed === false) return "fail2banMissing";
      if (status?.usable === true) return "fail2banReady";
      if (status?.usable === false) return "fail2banUnavailable";
      return "fail2banUnknown";
    } catch (err) {
      if (missingRoute(err)) return "fail2banNoRoute";
      if (err instanceof PanelError && [401, 403].includes(err.http))
        return "fail2banDenied";
      return "fail2banUnknown";
    }
  }
  async requireIpLimit() {
    check((await this.ipLimitStatus()) === "fail2banReady", "ipLimitUnavailable", 503);
  }
  async verifyLimits(email: string, subId: string, limit: number) {
    const client = await this.getClient(email);
    check(client.subId === subId && client.limitIp === limit && client.limitHwid === limit,
      "clientLimitMismatch", 503);
  }
  async createClient(p: Create) {
    check(
      p.inboundIds.length &&
        p.inboundIds.every((i) => Number.isInteger(i) && i > 0) &&
        p.days >= 0 &&
        p.gb >= 0,
    );
    if (p.userLimit) await this.requireIpLimit();
    const id = crypto.randomUUID(),
      subId = p.subId || random(16);
    const expiryTime =
      p.expiresAt ??
      (p.days ? (p.firstUse ? -p.days * DAY : Date.now() + p.days * DAY) : 0);
    const client = {
      id,
      password: id,
      email: p.email,
      enable: p.enabled ?? true,
      subId,
      expiryTime,
      totalGB: Math.round(p.gb * GiB),
      limitIp: p.userLimit ?? 0,
      ...(p.userLimit ? { limitHwid: p.userLimit } : {}),
      tgId: 0,
    };
    await this.api("/clients/add", "POST", {
      inboundIds: p.inboundIds,
      client,
    });
    if (p.userLimit) await this.verifyLimits(p.email, subId, p.userLimit);
    return { client, url: this.subscriptionUrl(subId) };
  }
  async getSubLinks(subId: string) {
    const list = await this.api<string[] | null>(
      "/clients/subLinks/" + segment(subId),
    );
    return Array.isArray(list)
      ? list.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  }
  async getClientLinks(email: string) {
    const list = await this.api<string[] | null>(
      "/clients/links/" + segment(email),
    );
    return Array.isArray(list)
      ? list.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  }
  async getClient(email: string) {
    try {
      const data = await this.api<
        { client: Client; inboundIds: number[] } | (Client & { inboundIds?: number[] })
      >("/clients/get/" + segment(email));
      const client = "client" in data ? data.client : data;
      check(client?.email === email, "upstream");
      return {
        ...client,
        inboundIds: "client" in data ? data.inboundIds : "inboundIds" in data ? data.inboundIds : undefined,
      };
    } catch (err) {
      if (!missingRoute(err)) throw err;
      for (const entry of await this.listInbounds()) {
        const s =
          typeof entry.settings === "string"
            ? JSON.parse(entry.settings)
            : entry.settings;
        const c: Client | undefined = s?.clients?.find(
          (x: Client) => x.email === email,
        );
        if (c) return { ...c, inboundIds: undefined };
      }
      throw new PanelError(404);
    }
  }
  async recoverCreate(email: string, subId: string, ids: number[]) {
    const found = await this.getClient(email).catch((err) => {
      if (err instanceof PanelError && [404, 200].includes(err.http))
        return null;
      throw err;
    });
    if (!found) return false;
    check(found.subId === subId, "conflict");
    if (found.inboundIds) {
      const missing = ids.filter((id) => !found.inboundIds?.includes(id));
      if (missing.length)
        await this.api("/clients/" + segment(email) + "/attach", "POST", {
          inboundIds: missing,
        });
    }
    return true;
  }
  async getClientTraffic(email: string, previousCounter = 0) {
    const t = await this.api<Traffic | null>(
      "/clients/traffic/" + segment(email),
    );
    // A missing traffic row is normal before first use. Never interpret a
    // missing reading after use as a reset or charge the same bytes twice.
    if (t === null && previousCounter === 0)
      return { up: 0, down: 0, total: 0, expiryTime: 0, enable: true };
    check(t && Number.isSafeInteger(t.up) && t.up >= 0 &&
      Number.isSafeInteger(t.down) && t.down >= 0 &&
      Number.isSafeInteger(t.up + t.down), "upstream", 502);
    return t;
  }
  async getOnlineClients() {
    try {
      return await this.api<string[]>("/clients/onlines", "POST");
    } catch (err) {
      if (!missingRoute(err)) throw err;
      return this.api<string[]>("/inbounds/onlines", "POST");
    }
  }
  async prepareRenewal(email: string, r: Renewal) {
    const c = await this.getClient(email);
    const usage =
      r.resetUsage && r.preserveRemaining
        ? await this.getClientTraffic(email)
        : null;
    const end = Number(c.expiryTime) || 0;
    const expiresAt = !r.days
      ? end
      : end < 0
        ? end - r.days * DAY
        : Math.max(Date.now(), end) + r.days * DAY;
    return {
      expiresAt,
      bytes: newLimit(
        c.totalGB || 0,
        usage ? usage.up + usage.down : 0,
        r,
        GiB,
      ),
    };
  }
  private async updateClient(
    email: string,
    change: Partial<Client>,
    current?: Client & { inboundIds?: number[] },
  ) {
    const { inboundIds: _inboundIds, ...existing } =
      current ?? (await this.getClient(email));
    // v3 can return a database row. The update API takes the protocol UUID and an address list.
    if (typeof existing.id === "number" && typeof existing.uuid === "string")
      existing.id = existing.uuid;
    if (typeof existing.allowedIPs === "string")
      existing.allowedIPs = existing.allowedIPs
        .split(",")
        .map((ip) => ip.trim())
        .filter(Boolean);
    await this.api("/clients/update/" + segment(email), "POST", {
      ...existing,
      email,
      ...change,
    });
  }
  async applyRenewal(email: string, q: Quota, userLimit?: number) {
    await this.updateClient(email, {
      expiryTime: q.expiresAt,
      totalGB: q.bytes,
      enable: q.enabled ?? true,
      ...(userLimit ? { limitIp: userLimit, limitHwid: userLimit } : {}),
      ...(q.pooled ? fixedQuota : {}),
    });
  }
  async setQuota(
    email: string,
    bytes: number,
    enabled: boolean,
    current: Client,
  ) {
    await this.updateClient(
      email,
      { ...fixedQuota, totalGB: bytes, enable: enabled },
      current,
    );
  }
  async resetUsage(email: string, inbounds: number[]) {
    try {
      await this.api("/clients/resetTraffic/" + segment(email), "POST");
    } catch (err) {
      if (!missingRoute(err)) throw err;
      check(inbounds.length && inbounds.length <= 8);
      await Promise.all(
        inbounds.map((i) =>
          this.api(
            `/inbounds/${i}/resetClientTraffic/${segment(email)}`,
            "POST",
          ),
        ),
      );
    }
  }
  async renew(email: string, r: Renewal, ids: number[]) {
    const q = await this.prepareRenewal(email, r);
    await this.applyRenewal(email, q);
    if (r.resetUsage) await this.resetUsage(email, ids);
    return q;
  }
  async setEnabled(email: string, enable: boolean) {
    await this.updateClient(email, { enable });
  }
  async attachInbounds(email: string, inboundIds: number[]) {
    if (!inboundIds.length) return;
    await this.api("/clients/" + segment(email) + "/attach", "POST", {
      inboundIds,
    });
  }
  async detachInbounds(email: string, inboundIds: number[]) {
    if (!inboundIds.length) return;
    await this.api("/clients/" + segment(email) + "/detach", "POST", {
      inboundIds,
    });
  }
  async syncInbounds(
    email: string,
    desiredInboundIds: number[],
    fallbackCurrentIds: number[],
    current?: Client & { inboundIds?: number[] },
  ) {
    check(
      desiredInboundIds.length > 0 &&
        desiredInboundIds.every((id) => Number.isInteger(id) && id > 0),
    );
    const existingIds = current?.inboundIds ?? fallbackCurrentIds;
    const toAttach = desiredInboundIds.filter(
      (id) => !existingIds.includes(id),
    );
    const toDetach = existingIds.filter(
      (id) => !desiredInboundIds.includes(id),
    );
    // Attach new inbounds before detaching old ones so the client never drops to 0 inbounds.
    await this.attachInbounds(email, toAttach);
    await this.detachInbounds(email, toDetach);
  }
  async updateLimits(
    email: string,
    change: {
      totalGB?: number;
      expiryTime?: number;
      enable?: boolean;
      pooled?: boolean;
    },
    current?: Client & { inboundIds?: number[] },
  ) {
    const patch: Partial<Client> = {
      ...(change.pooled ? fixedQuota : {}),
    };
    if (change.totalGB !== undefined) patch.totalGB = change.totalGB;
    if (change.expiryTime !== undefined) patch.expiryTime = change.expiryTime;
    if (change.enable !== undefined) patch.enable = change.enable;
    await this.updateClient(email, patch, current);
  }
  async revokeCredentials(email: string) {
    const current = await this.getClient(email);
    const id = crypto.randomUUID();
    const subId = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    await this.updateClient(
      email,
      { id, password: id, subId },
      current,
    );
    return { subId, id, url: this.subscriptionUrl(subId) };
  }
  async deleteClient(email: string) {
    await this.api("/clients/del/" + segment(email), "POST");
  }
  downloadBackup() {
    return this.send("/server/getDb");
  }
  async restoreBackup(file: Blob) {
    const data = new FormData();
    data.append("db", file, "x-ui.db");
    await this.api("/server/importDB", "POST", data);
  }
}
