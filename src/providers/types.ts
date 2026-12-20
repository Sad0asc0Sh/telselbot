import { bounded, check, https, Problem, type Kind } from "../core";
export interface Renewal {
  days: number;
  gb: number;
  resetUsage: boolean;
  preserveRemaining: boolean;
}
export interface Quota {
  expiresAt: number;
  bytes: number;
  enabled?: boolean;
  pooled?: boolean;
}
export interface PanelProvider<Input, Client, Created = Client> {
  readonly kind: Kind;
  createClient(input: Input): Promise<Created>;
  getClient(id: string): Promise<Client>;
  testConnection(): Promise<boolean>;
  prepareRenewal(id: string, r: Renewal): Promise<Quota>;
  applyRenewal(id: string, quota: Quota): Promise<void>;
  resetUsage(id: string, inbounds: number[]): Promise<void>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  deleteClient(id: string): Promise<void>;
  downloadBackup(): Promise<Response>;
  restoreBackup(file: Blob, password?: string): Promise<void>;
}
export class PanelError extends Problem {
  constructor(
    public http: number,
    code = "upstream",
  ) {
    super(code, code === "ipConflict" ? 409 : 502);
  }
}
export abstract class Http {
  private url: string;
  constructor(
    base: string,
    private bearer: string,
    path: string,
  ) {
    this.url = https(base) + path;
    check(bearer, "setup");
  }
  protected async send(path: string, method = "GET", data?: object) {
    const headers = new Headers({
      Authorization: "Bearer " + this.bearer,
      Accept: "application/json",
    });
    let body: BodyInit | undefined;
    if (data instanceof FormData) body = data;
    else if (data) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(data);
    }
    const r = await fetch(this.url + path, {
      headers,
      method,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(
        path.includes("backup") ||
          path.includes("getDb") ||
          data instanceof FormData
          ? 25000
          : 8000,
      ),
    }).catch(() => {
      throw new PanelError(0);
    });
    if (!r.ok) {
      const conflict =
        r.status === 400 &&
        (await bounded(r, 8192)).includes("already belongs to");
      throw new PanelError(r.status, conflict ? "ipConflict" : "upstream");
    }
    check(
      !r.headers.get("content-type")?.includes("text/html"),
      "upstream",
      502,
    );
    return r;
  }
  protected async json<T>(
    path: string,
    method = "GET",
    body?: object,
  ): Promise<T> {
    const raw = await bounded(await this.send(path, method, body), 4_000_000);
    try {
      return JSON.parse(raw);
    } catch {
      throw new PanelError(502);
    }
  }
}
export const missingRoute = (e: unknown) =>
  e instanceof PanelError && [404, 405].includes(e.http);
export function newLimit(
  current: number,
  used: number,
  r: Renewal,
  unit: number,
) {
  if (!r.gb) return 0;
  const extra = r.resetUsage
    ? r.preserveRemaining
      ? Math.max(0, current - used)
      : 0
    : current;
  return Math.round(r.gb * unit) + extra;
}
