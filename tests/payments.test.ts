import { it, vi, afterEach, expect } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { checkout, payment, review, receipt } from "../src/payments";
import { links, finalizePaidOrder } from "../src/payments/fulfill";
import { adjust, place } from "../src/financial";
import { hex, hmac, required } from "../src/core";
import { saveSettings } from "../src/config/settings-schema";
import { ticket, messages } from "../src/services/tickets";
afterEach(() => vi.unstubAllGlobals());
it("purchases a bundle, defers DNS until activation, then renews once", async () => {
  const e = env();
  const { calls, vpn } = panels();
  await seed(e);
  await adjust(e, 1, 500, "start");
  const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "buy" });
  expect(o.status).toBe("fulfilled");
  expect((await links(e, o.id)).map((l) => l.status)).toEqual([
    "pending_ip",
    "active",
  ]);
  expect(calls.map((x) => x.path)).toEqual(["/clients/add"]);
  const { email, subId } = vpn();
  expect(email).toMatch(/^[a-z0-9]{5}$/);
  expect(subId).toMatch(/^[a-f0-9]{24}$/);
  expect((await links(e, o.id))[1]).toMatchObject({
    client_name: email,
    external_client_id: email,
    sub_id: subId,
  });
  const renewed = await checkout(e, 1, {
    subscription: o.id,
    method: "wallet",
    mode: "carry",
    key: "ren",
  });
  expect(renewed.status).toBe("fulfilled");
  expect(vpn().email).toBe(email);
  await finalizePaidOrder(e, renewed.id);
  expect((await links(e, o.id))[0].duration_days).toBe(60);
  expect(
    calls.filter(
      (x) => x.path.includes("/clients/update/") && x.body.enable === false,
    ),
  ).toHaveLength(1);
  expect(vpn().enable).toBe(true);
});
it("approves only submitted card receipts once and isolates tickets", async () => {
  const e = env();
  panels();
  await seed(e);
  await saveSettings(e, { card_number: "example" });
  const o = await checkout(e, 1, {
    amount: 10000,
    method: "card",
    key: "card",
  });
  await expect(review(e, o.id, true)).rejects.toThrow();
  await receipt(e, 1, o.id, "receipt");
  expect((await review(e, o.id, true)).status).toBe("fulfilled");
  await expect(review(e, o.id, true)).rejects.toThrow();
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 10000,
  });
  const t = await ticket(e, 1, 0, "test");
  await expect(messages(e, t.id, 2)).rejects.toThrow();
  expect((await messages(e, t.id, 1))[0].body).toBe("test");
});
it("requires a valid gateway signature and exact amount and payment reference", async () => {
  const e = env();
  await seed(e);
  const secret = crypto.randomUUID();
  await saveSettings(e, { gateway_secret: secret });
  const o = await place(e, {
    kind: "topup",
    amount: 100,
    method: "gateway",
    plan_id: null,
    subscription_id: null,
    request_key: "gw",
    telegram_id: 1,
    discount: null,
    snapshot: "{}",
  });
  const data = JSON.stringify({
    amount: 100,
    payment_id: "p1",
    status: "paid",
    currency: "IRT",
    order_id: o.id,
  });
  await expect(payment(e, data, "fake")).rejects.toThrow();
  const sig = hex(await hmac(secret, data));
  expect((await payment(e, data, sig))?.status).toBe("fulfilled");
  expect(await payment(e, data, sig)).toBeNull();
});
