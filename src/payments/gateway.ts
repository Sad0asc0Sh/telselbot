import { check, base, equal, hmac, hex, https, field, type Env } from "../core";
import { gatewaySecret, type Settings } from "../config/settings-schema";
import type { Order } from "../financial";
export interface Notification {
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  payment_id: string;
}
export interface Gateway {
  invoice(e: Env, s: Settings, o: Order): Promise<string>;
  verify(e: Env, raw: string, signature: string): Promise<Notification>;
}
export const httpGateway: Gateway = {
  async invoice(e, s, o) {
    const data = JSON.stringify({
      order_id: o.id,
      amount: o.amount,
      currency: "IRT",
      callback_url: base(e) + "/webhook/payment/custom",
    });
    const r = await fetch(https(s.gateway_url), {
      method: "POST",
      body: data,
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": o.id,
        "X-Signature": hex(await hmac(await gatewaySecret(e), data)),
      },
      signal: AbortSignal.timeout(8000),
    });
    check(r.ok, "gatewayError", 502);
    const url = new URL(
      (await r.json<{ checkout_url: string }>()).checkout_url,
    );
    check(
      url.protocol === "https:" && !url.username && !url.password,
      "gatewayError",
    );
    return url.href;
  },
  async verify(e, raw, signature) {
    check(
      equal(hex(await hmac(await gatewaySecret(e), raw)), signature),
      "auth",
      403,
    );
    const n = JSON.parse(raw) as Notification;
    check(
      n.status === "paid" &&
        n.currency === "IRT" &&
        typeof n.amount === "number" &&
        Number.isSafeInteger(n.amount) &&
        n.amount > 0,
    );
    field(n.order_id);
    field(n.payment_id);
    return n;
  },
};
