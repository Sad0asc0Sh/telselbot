import { afterEach, expect, it, vi } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { app } from "../src";
import { one, rows, run, type Env } from "../src/core";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { finalizePaidOrder, service } from "../src/payments/fulfill";
import { adminRead, savePlan } from "../src/services/admin";
import { decideDevice } from "../src/services/device-access";
import { shortPortal } from "../src/services/portal-access";
import { revokeServiceAccess } from "../src/services/subscriptions";
import { snapshot, restore } from "../src/services/backup";
import { processUpdate } from "../src/telegram/bot";
import { fetchSubscriptionConfigs } from "../src/portal";

afterEach(() => vi.unstubAllGlobals());

const plan = {
  category_id: 1,
  name: "Family",
  price: 100,
  duration_days: 30,
  volume_gb: 10,
  targets: [{ panel_id: 2, inbound_ids: [2, 3] }],
};

async function fixture(limit = 2) {
  const e = env();
  const mock = panels();
  await seed(e);
  await adjust(e, 1, 1000, "fund");
  const { id } = (await savePlan(e, {
    ...plan,
    user_limit: String(limit),
  })) as { id: number };
  const order = await checkout(e, 1, {
    plan: id,
    method: "wallet",
    key: "test",
  });
  expect(order.status).toBe("fulfilled");
  const sub = await service(e, order.id);
  const alias = new URL((await shortPortal(e, sub.id))!.url).pathname;
  const path = "/s/" + sub.sub_token;
  const req = async (path: string, init?: RequestInit) =>
    app.fetch(new Request(e.PUBLIC_URL + path, init), e);
  const raw = (hwid: string, ip = "192.0.2.1") =>
    req(path + "?raw=1", {
      headers: {
        "x-hwid": hwid,
        "x-device-os": "Android",
        "x-device-model": "<Pixel>",
        "CF-Connecting-IP": ip,
      },
    });
  const post = (body: Record<string, string>, cookie = "") =>
    req(alias + "/access", {
      method: "POST",
      headers: {
        Origin: e.PUBLIC_URL,
        "CF-Connecting-IP": "192.0.2.1",
        cookie,
      },
      body: new URLSearchParams(body),
    });
  const alerts = () =>
    mock.calls.filter((c) => c.body?.protect_content).map((c) => c.body);
  let update = 0;
  const click = async (data: string, uid = 1) => {
    await processUpdate(e, {
      update_id: ++update,
      callback_query: {
        data,
        id: String(update),
        from: { id: uid },
        message: { from: { id: 100 }, chat: { id: uid }, message_id: 7 },
      },
    });
  };
  return { e, mock, sub, alias, path, req, raw, post, alerts, click };
}

async function pending(e: Env) {
  const record = await one<{ challenge: string }>(
    e,
    "SELECT challenge FROM subscription_devices WHERE approved_at IS NULL",
  );
  expect(record).toBeTruthy();
  return record!.challenge;
}

it("validates the limit and keeps the purchase limit on renewal without requiring a status probe", async () => {
  const { e, sub, mock } = await fixture(17);
  expect(sub.user_limit).toBe(17);
  expect(mock.vpn()).toMatchObject({ limitIp: 17, limitHwid: 17 });
  for (const user_limit of [-1, 1.3, "", true, 2147483648])
    await expect(savePlan(e, { ...plan, user_limit })).rejects.toThrow(
      "invalid",
    );
  await savePlan(e, { ...plan, id: sub.plan_id, user_limit: 1 });
  const renewed = await checkout(e, 1, {
    subscription: sub.id,
    method: "wallet",
    key: "renew",
  });
  expect(renewed.status).toBe("fulfilled");
  expect(mock.vpn()).toMatchObject({ limitIp: 17, limitHwid: 17 });
  expect((await service(e, sub.id)).user_limit).toBe(17);
  expect(mock.calls.some((c) => c.path === "/server/fail2banStatus")).toBe(
    false,
  );
});

it("keeps a negative Fail2ban report advisory through checkout, renewal and approved downloads", async () => {
  const e = env();
  const mock = panels();
  await seed(e);
  await adjust(e, 1, 200, "fund");
  const probe = vi.fn(() =>
    Response.json({ success: true, obj: { usable: false, enabled: false } }),
  );
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
    input.endsWith("/server/fail2banStatus") ? probe() : mock.api(input, init),
  );
  const { id } = (await savePlan(e, { ...plan, user_limit: 2 })) as {
    id: number;
  };
  await savePlan(e, { ...plan, id, name: "Family edited" });
  expect(probe).not.toHaveBeenCalled();
  expect(
    await one(e, "SELECT name,user_limit,enabled FROM plans WHERE id=?", id),
  ).toEqual({ name: "Family edited", user_limit: 2, enabled: 1 });
  await expect(adminRead(e, "ip_limit_check", "2")).resolves.toEqual({
    status: "fail2banDisabled",
  });
  const order = await checkout(e, 1, {
    plan: id,
    method: "wallet",
    key: "buy",
  });
  expect(order.status).toBe("fulfilled");
  await expect(
    checkout(e, 1, { subscription: order.id, method: "wallet", key: "renew" }),
  ).resolves.toMatchObject({ status: "fulfilled" });
  expect(mock.vpn()).toMatchObject({ limitIp: 2, limitHwid: 2 });
  const sub = await service(e, order.id);
  const raw = () =>
    app.fetch(
      new Request(e.PUBLIC_URL + "/s/" + sub.sub_token + "?raw=1", {
        headers: { "x-hwid": "phone-01", "CF-Connecting-IP": "192.0.2.1" },
      }),
      e,
    );
  expect((await raw()).status).toBe(403);
  expect(await decideDevice(e, await pending(e), 1, true)).toBe(true);
  expect((await raw()).status).toBe(200);
  expect(probe).toHaveBeenCalledTimes(1);
});

it("rejects missing or disabled inbounds before reserving a discount or debiting the wallet", async () => {
  const e = env();
  panels();
  await seed(e);
  await adjust(e, 1, 200, "fund");
  const { id } = (await savePlan(e, { ...plan, user_limit: 1 })) as {
    id: number;
  };
  await run(
    e,
    "INSERT INTO discount_codes(code,percent,max_uses) VALUES('SAVE',10,1)",
  );
  for (const inbounds of [[{ id: 2 }], [{ id: 2 }, { id: 3, enable: false }]]) {
    panels({ inbounds });
    await expect(
      checkout(e, 1, {
        plan: id,
        method: "wallet",
        key: "blocked",
        discount: "SAVE",
      }),
    ).rejects.toThrow("upstream");
  }
  expect(await one(e, "SELECT balance FROM users WHERE telegram_id=1")).toEqual(
    { balance: 200 },
  );
  expect(await one(e, "SELECT uses FROM discount_codes")).toEqual({ uses: 0 });
  expect(await rows(e, "SELECT id FROM orders")).toEqual([]);
});

it("keeps mismatched client limits blocked and recovers a paid order without charging or creating twice", async () => {
  const e = env();
  const mock = panels();
  await seed(e);
  await adjust(e, 1, 100, "fund");
  await run(e, "UPDATE plans SET user_limit=1 WHERE id=1");
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const response = await mock.api(input, init);
    if (input.endsWith("/clients/add")) mock.vpn().limitIp = 0;
    return response;
  });
  const order = await checkout(e, 1, {
    plan: 1,
    method: "wallet",
    key: "bad-limit",
  });
  expect(order.status).toBe("failed");
  mock.vpn().limitIp = 1;
  expect((await finalizePaidOrder(e, order.id, true)).status).toBe("fulfilled");
  expect(mock.calls.filter((c) => c.path === "/clients/add")).toHaveLength(1);
  expect(mock.calls.some((c) => c.path === "/server/fail2banStatus")).toBe(
    false,
  );
  expect(
    await rows(e, "SELECT id FROM transactions WHERE kind='debit'"),
  ).toHaveLength(1);
});

it.each([
  [404, null, "fail2banNoRoute"],
  [403, null, "fail2banDenied"],
  [502, null, "fail2banUnknown"],
  [200, {}, "fail2banUnknown"],
  [200, { enabled: true, installed: false, usable: false }, "fail2banMissing"],
  [200, { usable: false }, "fail2banUnavailable"],
  [200, { usable: true }, "fail2banReady"],
] as const)(
  "reports the panel check result for %s / %j",
  async (status, obj, result) => {
    const e = env();
    await seed(e);
    vi.stubGlobal("fetch", async () =>
      Response.json({ success: true, obj }, { status }),
    );
    expect(await adminRead(e, "ip_limit_check", "2")).toEqual({
      status: result,
    });
  },
);

it("requires owner approval, caps HWIDs globally and refuses a second simultaneous IP on one device", async () => {
  const { e, sub, req, raw, alerts, click, mock } = await fixture();
  for (const hwid of [
    "",
    "null",
    "unknown",
    "abc",
    "invalid,duplicate",
    "x".repeat(257),
  ])
    expect((await raw(hwid)).status).toBe(403);
  expect(
    (
      await req("/sub/smart/" + sub.sub_token, {
        headers: { "x-hwid": "phone-01", "x-forwarded-for": "192.0.2.1" },
      })
    ).status,
  ).toBe(403);
  expect(alerts()).toHaveLength(0);
  expect((await raw("phone-01")).status).toBe(403);
  expect((await raw("phone-01")).status).toBe(403);
  expect(alerts()).toHaveLength(1);
  const first = await pending(e);
  const a = alerts()[0];
  expect(a.text).toContain("&lt;Pixel&gt;");
  expect(a.text).not.toContain("phone-01");
  expect(a.text).not.toContain("192.0.2.1");
  expect(a.reply_markup.inline_keyboard[0][0].callback_data).toBe(
    "deviceOK:" + first,
  );
  await click("deviceOK:" + first, 2);
  expect((await raw("phone-01")).status).toBe(403);
  await click("deviceOK:" + first);
  expect(await decideDevice(e, first, 1, true)).toBe(false);
  const allowed = await raw("phone-01");
  expect(allowed.status).toBe(200);
  expect(atob(await allowed.text())).toContain("vless://");
  expect((await raw("phone-01", "192.0.2.2")).status).toBe(429);
  await run(e, "UPDATE subscription_devices SET ip_until=0");
  expect((await raw("phone-01", "192.0.2.2")).status).toBe(200);
  expect((await raw("phone-02")).status).toBe(403);
  expect(alerts().at(-1).text).toContain("نفر دوم");
  const second = await pending(e);
  await click("deviceOK:" + second);
  expect((await raw("phone-02")).status).toBe(200);
  for (const hwid of ["phone-03", "phone-04"])
    expect(await (await raw(hwid)).json()).toEqual({ error: "deviceLimit" });
  expect(alerts().filter((a) => a.text.includes("⛔"))).toHaveLength(1);
  expect(await rows(e, "SELECT * FROM subscription_devices")).toHaveLength(2);
  expect(
    JSON.stringify(await rows(e, "SELECT * FROM subscription_devices")),
  ).not.toContain("phone-");
  expect((await fetchSubscriptionConfigs(e, sub.id)).uris).toEqual([]);
  mock.vpn().limitIp = 0;
  expect((await raw("phone-02")).status).toBe(502);
});

it("rejects stale approvals, races, panel fallback and replays after revocation", async () => {
  const { e, sub, raw, alerts, mock, req, path } = await fixture(1);
  await Promise.all([raw("phone-01"), raw("phone-02")]);
  expect(alerts()).toHaveLength(1);
  const first = await pending(e);
  expect(await decideDevice(e, first, 1, false)).toBe(true);
  expect(await decideDevice(e, first, 1, true)).toBe(false);
  await raw("phone-01");
  const stale = await pending(e);
  await run(e, "UPDATE subscription_devices SET expires_at=1");
  expect(await decideDevice(e, stale, 1, true)).toBe(false);
  await raw("phone-01");
  const next = await pending(e);
  const results = await Promise.all([
    decideDevice(e, next, 1, true),
    decideDevice(e, next, 1, true),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
    new URL(input).host === "sub.example"
      ? new Response(btoa("vless://leak"), {
          headers: { "X-Hwid-Blocked": "true" },
        })
      : mock.api(input, init),
  );
  expect((await raw("phone-01")).status).toBe(502);
  expect(mock.calls.some((c) => c.path.includes("/subLinks/"))).toBe(false);
  await revokeServiceAccess(e, sub.id, "1");
  expect(await rows(e, "SELECT * FROM subscription_devices")).toEqual([]);
  expect((await req(path + "?raw=1")).status).toBe(404);
});

it("supports two approved portal browsers without leaking individual configs or rotating the first session", async () => {
  const { e, sub, req, alias, path, post, alerts, click } = await fixture();
  expect((await req(path + "?view=page")).headers.get("location")).toBe(alias);
  expect(await (await req(alias)).text()).toContain("data-pair-start");
  const login = async () => {
    const page = await (await post({ mode: "pair" })).text();
    const challenge = page.match(/data-challenge="([^"]+)"/)![1];
    const proof = page.match(/data-browser-secret="([^"]+)"/)![1];
    await click("pairOK:" + challenge);
    const r = await post({ mode: "pair-poll", challenge, proof });
    expect(r.status).toBe(200);
    expect((await post({ mode: "pair-poll", challenge, proof })).status).toBe(
      410,
    );
    return r.headers.get("set-cookie")!.split(";")[0];
  };
  const page = async (cookie: string) =>
    (
      await req(alias, { headers: { cookie, "CF-Connecting-IP": "192.0.2.1" } })
    ).text();
  const a = await login(),
    b = await login();
  expect(
    (
      await req(alias, {
        headers: { cookie: a, "CF-Connecting-IP": "192.0.2.77" },
      })
    ).status,
  ).toBe(429);
  expect(alerts().some((x) => x.text.includes("نفر دوم"))).toBe(true);
  expect((await post({ mode: "pair" })).status).toBe(409);
  for (const cookie of [a, b]) {
    const html = await page(cookie);
    expect(html).toContain("data-sub-url");
    expect(html).not.toContain("vless://");
    expect(html).not.toContain("data-copy-all");
  }
  expect((await req(path + "?raw=1", { headers: { cookie: a } })).status).toBe(
    403,
  );
  await post({ mode: "logout" }, a);
  expect(await page(a)).toContain("data-pair-start");
  expect(await page(b)).toContain("data-sub-url");
  const c = await login();
  await click("signoutOK:" + sub.id);
  expect(await page(c)).toContain("data-pair-start");
  expect(await rows(e, "SELECT * FROM portal_sessions")).toEqual([]);
});

it("keeps approved HWIDs across restore but discards requests and browser credentials", async () => {
  const { e, raw, post, click } = await fixture();
  const html = await (await post({ mode: "pair" })).text();
  const challenge = html.match(/data-challenge="([^"]+)"/)![1];
  const proof = html.match(/data-browser-secret="([^"]+)"/)![1];
  await click("pairOK:" + challenge);
  expect((await post({ mode: "pair-poll", challenge, proof })).status).toBe(
    200,
  );
  await raw("approved-1");
  await decideDevice(e, await pending(e), 1, true);
  await raw("pending-2");
  const id = await pending(e);
  await restore(e, await snapshot(e));
  expect(await rows(e, "SELECT * FROM portal_sessions")).toEqual([]);
  expect(await rows(e, "SELECT * FROM portal_pairings")).toEqual([]);
  expect((await raw("approved-1")).status).toBe(200);
  expect(await decideDevice(e, id, 1, true)).toBe(false);
});

it("fails closed when Telegram is offline and stops serving expired links before cron runs", async () => {
  const { e, raw, mock, post } = await fixture(1);
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
    new URL(input).host === "api.telegram.org"
      ? Response.json({ ok: false }, { status: 503 })
      : mock.api(input, init),
  );
  expect((await raw("phone-01")).status).toBe(503);
  expect(await rows(e, "SELECT * FROM subscription_devices")).toEqual([]);
  vi.stubGlobal("fetch", mock.api);
  await raw("phone-01");
  await decideDevice(e, await pending(e), 1, true);
  await run(e, "UPDATE subscription_links SET expires_at=?", Date.now() - 10);
  expect((await raw("phone-01")).status).toBe(410);
  expect((await post({ mode: "pair" })).status).toBe(410);
});
