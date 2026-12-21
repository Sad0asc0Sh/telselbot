import { it, expect } from "vitest";
import { env } from "./env";
import { user, required, rows, open, seal, https, base, subscriptionUrls, type Env } from "../src/core";
import { place, settle, adjust, type Draft } from "../src/financial";
import { locale, updateLanguage, languages } from "../src/i18n";
const d: Draft = {
  telegram_id: 1,
  kind: "buy",
  method: "wallet",
  amount: 60,
  request_key: "A",
  snapshot: "{}",
  plan_id: null,
  subscription_id: null,
  discount: null,
};
it("rolls back an unaffordable competing order and replays a successful one only once", async () => {
  const e = env();
  await user(e, 1, "a");
  await adjust(e, 1, 100, "key");
  const results = await Promise.allSettled([
    place(e, d),
    place(e, { ...d, request_key: "B" }),
    place(e, d),
  ]);
  expect(results.map((x) => x.status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
  ]);
  expect(await required(e, "SELECT balance FROM users")).toMatchObject({
    balance: 40,
  });
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(1);
  expect(
    await rows(e, "SELECT id FROM transactions WHERE kind='debit'"),
  ).toHaveLength(1);
});
it("deduplicates top-up callbacks", async () => {
  const e = env();
  await user(e, 1, "a");
  const o = await place(e, { ...d, method: "gateway", kind: "topup" });
  for (const expected of [true, false])
    expect(await settle(e, o.id, "gateway", true, 60, "gw:1")).toBe(expected);
  expect(await required(e, "SELECT balance FROM users")).toMatchObject({
    balance: 60,
  });
});
it("authenticates encrypted secrets and rejects IP origins", async () => {
  const e = env(),
    s = await seal(e, "token", "panel");
  expect(await open(e, s, "panel")).toBe("token");
  await expect(open(e, s, "gateway")).rejects.toThrow();
  for (const value of [
    "https://1.1.1.1/x",
    "http://foo.bar",
    "https://[::1]",
    "https://127.0.0.1.",
  ])
    expect(() => https(value)).toThrow();
});
it("uses the 16-language catalog with RTL and fallback", async () => {
  const e = env();
  expect(await languages(e)).toHaveLength(16);
  expect((await locale(e, "missing")).dir).toBe("rtl");
  expect((await locale(e, "en")).dir).toBe("ltr");
  await updateLanguage(e, "ar", { enabled: true });
  await updateLanguage(e, "ar", { key: "buy", value: "شراء" });
  const l = await locale(e, "ar");
  expect(l.dir).toBe("rtl");
  expect(l.t.buy).toBe("شراء");
  expect(l.t.wallet).toBe("Wallet");
});


it("subscription URLs keep the explicit ingress port without changing Worker URLs", () => {
  const e = {
    PUBLIC_URL: "https://worker.example",
    PORTAL_EDGE_ORIGIN: "https://portal.example:2096",
  } as Env;
  expect(base(e)).toBe("https://worker.example");
  expect(subscriptionUrls(e, "example-token")).toEqual({
    raw: "https://portal.example:2096/s/example-token?raw=1",
    page: "https://portal.example:2096/s/example-token?view=page",
  });
  for (const value of [undefined, "http://portal.example:2096", "https://portal.example:2096/path"]) {
    expect(subscriptionUrls({ ...e, PORTAL_EDGE_ORIGIN: value }, "example-token").page)
      .toBe("https://worker.example/s/example-token?view=page");
  }
});
