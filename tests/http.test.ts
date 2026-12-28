import { afterEach, it, expect, vi } from "vitest";
import { env } from "./env";
import { panels, seed, dnsIngress } from "./panels";
import { app } from "../src";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { service, links } from "../src/payments/fulfill";
import { DAY, hex, hmac, one, rows, run, type Env } from "../src/core";
import { initData } from "../src/auth";
import { adminWrite } from "../src/services/admin";
import { saveSettings } from "../src/config/settings-schema";
afterEach(() => vi.unstubAllGlobals());
function http(e: Env) {
  const tasks: Promise<unknown>[] = [];
  return {
    tasks,
    req: (path: string, init: RequestInit = {}) =>
      app.fetch(new Request(e.PUBLIC_URL + path, init), e, {
        waitUntil: (p: Promise<unknown>) => tasks.push(p),
      } as unknown as ExecutionContext),
  };
}
async function fixture(bundle = true) {
  const e = env(),
    mock = panels();
  await seed(e, bundle);
  await adjust(e, 1, 1000, "seed");
  const o = await checkout(e, 1, { plan: 1, method: "wallet", key: "new" });
  const path = "/s/" + (await service(e, o.id)).sub_token;
  return { e, mock, path, o, ...http(e) };
}
it("serves HTML, raw VPN app headers and registers only trusted CF-Connecting-IP on same origin", async () => {
  const { e, req, path, mock } = await fixture();
  const page = await req(path, {
    headers: { accept: "text/html", "user-agent": "Mozilla/5.0 AppleWebKit" },
  });
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('dir="rtl"');
  expect(html).toContain("vless://test");
  expect(html).toContain(dnsIngress.doh);
  expect(html).not.toContain("127.0.0.1");
  expect(html).not.toContain(":1153");
  expect(html).not.toContain("apikey");
  expect(html).not.toContain("dns.example/secret");
  const raw = await req(path, {
    headers: { "User-Agent": "v2rayNG", Accept: "text/html" },
  });
  expect(raw.headers.get("subscription-userinfo")).toMatch(
    /^upload=0; download=0; total=21474836480; expire=\d+$/,
  );
  expect(raw.headers.get("profile-title")).toMatch(/^base64:/);
  expect(raw.headers.has("announce")).toBe(false);
  expect(raw.headers.get("profile-web-page-url")).toBe(e.PUBLIC_URL + path + "?view=page");
  expect(atob(await raw.text())).toContain("vless://");
  const csrf = html.match(/name="csrf" content="([^"]+)"/)![1];
  const post = (origin: string, ip?: string) =>
    req(path + "/dns-ip", {
      method: "POST",
      headers: {
        origin,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        "CF-Connecting-IP": "198.51.100.7",
      },
      body: JSON.stringify({ link_id: 1, ip }),
    });
  expect((await post("https://bad.example")).status).toBe(403);
  expect((await post(e.PUBLIC_URL, "1.1.1.1")).status).toBe(403);
  expect((await post(e.PUBLIC_URL)).status).toBe(200);
  expect(mock.clients[0].ips).toEqual(["198.51.100.7"]);
  expect((await post(e.PUBLIC_URL)).status).toBe(200);
  expect(mock.clients.length).toBe(1);
});
it("sends the configured announcement as a base64 subscription header", async () => {
  const { e, req, path } = await fixture();
  await saveSettings(e, { dsub_notice: "Maintenance" });
  expect((await req(path)).headers.get("announce")).toBe(
    "base64:" + btoa("Maintenance"),
  );
});
it("uses the same scoped Telegram links on the portal, alias and raw profiles", async () => {
  const { e, req, path, o, mock } = await fixture();
  e.BOT_USERNAME = " @SampleBot ";
  const bot = "https://t.me/SampleBot";
  await saveSettings(e, { dsub_support_url: "https://t.me/samplebot" });
  for (const page of [path, path.replace("/s/", "/sub/smart/")]) {
    const html = await (await req(page + "?view=page")).text();
    const links = Array.from(
      html.matchAll(/href="(https:\/\/t\.me\/[^"]+)"/g),
      (m) => m[1],
    );
    expect(links.sort()).toEqual([
      ...Array(3).fill(bot + "?start=renew_" + o.id),
      ...Array(2).fill(bot + "?start=support_" + o.id),
    ]);
    for (const link of links) {
      expect(new URL(link).searchParams.get("start")).toMatch(/^(renew|support)_[A-Za-z0-9_-]+$/);
      expect(link).not.toContain(path.slice(3));
    }
    expect((await req(page)).headers.get("support-url")).toBe(
      bot + "?start=support_" + o.id,
    );
  }
  await saveSettings(e, { dsub_support_url: "https://help.example/contact" });
  expect((await req(path)).headers.get("support-url")).toBe(
    "https://help.example/contact",
  );
  expect(
    mock.calls.filter((c) => c.path.endsWith("/sendMessage")),
  ).toHaveLength(0);
});
it("can discover a missing bot username once without sending any messages", async () => {
  const { e, req, path, o, mock } = await fixture();
  delete e.BOT_USERNAME;
  const html = await (await req(path + "?view=page")).text();
  expect(html).toContain("https://t.me/samplebot?start=renew_" + o.id);
  expect((await req(path)).headers.get("support-url")).toBe(
    "https://t.me/samplebot?start=support_" + o.id,
  );
  expect(mock.calls.filter((c) => c.path.endsWith("/getMe"))).toHaveLength(1);
});
it("keeps both action IDs when Telegram cannot provide a username", async () => {
  const { e, req, path, o } = await fixture();
  delete e.BOT_USERNAME;
  e.BOT_TOKEN = "";
  const html = await (await req(path + "?view=page")).text();
  expect(html).toContain('data-copy-val="/renew ' + o.id + '"');
  expect(html).toContain('data-copy-val="/support ' + o.id + '"');
  expect(html).not.toContain("/mini?");
  expect(html).not.toContain("https://t.me/");
});
it("round-trips actual browser links through the Telegram webhook exactly once", async () => {
  const { e, req, o, mock, path, tasks } = await fixture(false);
  const page = await (await req(path + "?view=page")).text();
  const actions = new Set(
    Array.from(page.matchAll(/href="(https:\/\/t\.me\/[^"]+)"/g), (m) =>
      new URL(m[1]).searchParams.get("start"),
    ),
  );
  expect(actions.size).toBe(2);
  let update_id = 10;
  for (const payload of actions) {
    update_id++;
    const post = () =>
      req("/webhook/telegram", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": e.WEBHOOK_SECRET },
        body: JSON.stringify({
          update_id,
          message: {
            from: { id: 1 },
            chat: { id: 1 },
            text: "/start " + payload,
          },
        }),
      });
    await Promise.all([post(), post()]);
    await Promise.all(tasks.splice(0));
    const message = mock.calls.at(-1)!.body;
    expect(message.text).toContain(o.id);
    expect(message.text).toContain(
      payload?.startsWith("renew_") ? "تمدید" : "پشتیبانی",
    );
    expect(message.reply_markup.inline_keyboard[0][0].callback_data).toBe(
      payload?.startsWith("renew_") ? "mode:" + o.id + ":incremental" : "ticket:0:" + o.id,
    );
    expect(message.disable_notification).toBe(true);
  }
  expect(
    mock.calls.filter((c) => c.path.endsWith("/sendMessage")),
  ).toHaveLength(2);
});
it("returns configured public DNS in plain text and provisions nothing before activation", async () => {
  const { req, path, e, o, mock } = await fixture(false);
  expect((await links(e, o.id))[0].status).toBe("pending_ip");
  const body = await (await req(path.replace("/s/", "/sub/smart/"))).text();
  expect(body).toContain("DNS = " + dnsIngress.dns);
  expect(body).not.toContain("DoT");
  expect(mock.clients).toHaveLength(0);
});
it("explains a missing public endpoint and excludes the panel's loopback address", async () => {
  const { e, req, path } = await fixture(false);
  await run(e, "UPDATE panels SET dns_endpoints='{}' WHERE id=1");
  const response = await req(path + "?view=page&lang=en");
  const body = await response.text();
  expect(body).toContain("The public DNS endpoint has not been configured.");
  expect(body).not.toContain("127.0.0.1");
  expect(body).not.toContain("1153");
});
it("saves bare DoT hostnames and serves Private DNS format without tls://", async () => {
  const { e, req, path, mock } = await fixture(false);
  const orig = mock.api.getMockImplementation()!;
  mock.api.mockImplementation(async (input: string, options?: RequestInit) => {
    if (String(input).endsWith("/api/v1/settings"))
      return Response.json({
        general: { domain: "127.0.0.1", port: 2053, whitelist: true },
        server_ip: "127.0.0.1",
        dns: {
          listeners: [
            { proto: "udp", enabled: true, port: 1153, ip: "127.0.0.1" },
            { proto: "dot", enabled: true, port: 853 },
          ],
        },
      });
    return orig(input, options);
  });
  await adminWrite(e, "panels", {
    id: 1,
    name: "dn3-ui",
    kind: "dn3-ui",
    base_url: "https://dns.example/secret",
    dns_endpoints: { dns: dnsIngress.dns, dot: "dns.dgkkala1.ir" },
  });
  const saved = await one<{ dns_endpoints: string }>(
    e,
    "SELECT dns_endpoints FROM panels WHERE id=1",
  );
  expect(JSON.parse(saved!.dns_endpoints)).toEqual({
    dns: dnsIngress.dns,
    dot: "dns.dgkkala1.ir",
  });
  const rawBody = await (await req(path.replace("/s/", "/sub/smart/"))).text();
  expect(rawBody).toContain("DoT = dns.dgkkala1.ir");
  expect(rawBody).not.toContain("tls://");
  const html = await (await req(path + "?view=page&lang=en")).text();
  expect(html).toContain("dns.dgkkala1.ir");
  expect(html).not.toContain("tls://dns.dgkkala1.ir");
});
it("rejects missing secrets and deduplicates concurrent Telegram updates in D1", async () => {
  const e = env(),
    { calls } = panels(),
    { req, tasks } = http(e);
  const post = (secret: string) =>
    req("/webhook/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify({
        update_id: 12,
        message: { from: { id: 2 }, chat: { id: 2 }, text: "/start" },
      }),
    });
  expect((await post("")).status).toBe(403);
  await Promise.all([post(e.WEBHOOK_SECRET), post(e.WEBHOOK_SECRET)]);
  await Promise.all(tasks);
  const messages = calls.filter((x) => x.path.endsWith("sendMessage"));
  expect(messages).toHaveLength(2);
  expect(messages.filter((x) => x.body.reply_markup.keyboard)).toHaveLength(1);
  expect(messages.filter((x) => x.body.reply_markup.inline_keyboard)).toHaveLength(1);
  expect(calls.filter((x) => x.path.endsWith("setChatMenuButton"))).toHaveLength(1);
  expect(await rows(e, "SELECT * FROM users")).toHaveLength(1);
});
it("checks signed and fresh Telegram Mini App data", async () => {
  const e = env(),
    date = Math.floor(Date.now() / 1000);
  const raw = async (time: number) => {
    const user = JSON.stringify({ id: 10, first_name: "Ali" });
    const hash = hex(
      await hmac(
        await hmac("WebAppData", e.BOT_TOKEN),
        "auth_date=" + time + "\nuser=" + user,
      ),
    );
    return new URLSearchParams({
      hash,
      user,
      auth_date: String(time),
    }).toString();
  };
  const signed = await raw(date);
  expect((await initData(e, signed)).id).toBe(10);
  const { req } = http(e);
  const headers = { "X-Telegram-Init-Data": signed };
  const admin = () => req("/api/admin/session", { headers });
  expect((await req("/api/miniapp/me", { headers })).status).toBe(200);
  expect((await admin()).status).toBe(403);
  await run(e, "INSERT INTO admins VALUES(10,'admin')");
  expect((await admin()).status).toBe(200);
  await run(e, "DELETE FROM admins WHERE telegram_id=10");
  expect((await admin()).status).toBe(403);
  await expect(
    initData(e, (await raw(date)).replace("Ali", "Bob")),
  ).rejects.toThrow();
  await expect(initData(e, await raw(date - 4000))).rejects.toThrow();
});
it("requires an admin cookie and CSRF for writes, creates a plan via validated live targets", async () => {
  const e = env(),
    { req } = http(e);
  panels();
  await seed(e);
  expect((await req("/api/admin/settings")).status).toBe(401);
  const r = await req("/api/admin/login", {
    method: "POST",
    body: JSON.stringify({ password: e.ADMIN_PASSWORD }),
    headers: { origin: e.PUBLIC_URL },
  });
  const cookie = r.headers.get("Set-Cookie")!.split(";")[0],
    { csrf } = await r.json<{ csrf: string }>();
  const post = (csrf: string) =>
    req("/api/admin/categories", {
      method: "POST",
      body: JSON.stringify({ name: "new" }),
      headers: { cookie, Origin: e.PUBLIC_URL, "X-CSRF-Token": csrf },
    });
  expect((await post("")).status).toBe(403);
  expect((await post(csrf)).status).toBe(200);
  const out = await adminWrite(e, "plans", {
    category_id: 1,
    name: "A",
    price: 500,
    duration_days: 10,
    volume_gb: 4,
    targets: [
      { panel_id: 1, group_ids: [2] },
      { panel_id: 2, inbound_ids: [2] },
    ],
  });
  expect(out).toEqual({ id: 2 });
});

it("pairs a Windows browser to its Telegram owner without accepting the display code as a credential", async () => {
  const { e, req, o, mock, path } = await fixture();
  const { shortPortal } = await import("../src/services/portal-access");
  const { processUpdate } = await import("../src/telegram/bot");
  e.PORTAL_PASSWORDS = "1";
  e.PORTAL_EDGE_ORIGIN = "https://portal.example:2096";
  e.PORTAL_EDGE_SECRET = "c".repeat(64);
  const alias = new URL((await shortPortal(e, o.id))!.url).pathname;
  const edge = { "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET, "X-Telsel-Client-IP": "192.0.2.31" };
  const post = (body: Record<string, string>, origin = e.PORTAL_EDGE_ORIGIN) => req(alias + "/access", {
    method: "POST", headers: { ...edge, origin: origin! }, body: new URLSearchParams(body),
  });
  const start = async () => {
    const r = await post({ mode: "pair" });
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("data:image/gif");
    expect(html).toContain('data-state="waiting"');
    expect(html).toContain('class="pair-spinner"');
    expect(html).toContain('id="pair-status"');
    expect(html).toContain('id="pair-countdown"');
    return {
      challenge: html.match(/data-challenge="([A-Za-z0-9_-]+)"/)![1],
      proof: html.match(/data-browser-secret="([A-Za-z0-9_-]+)"/)![1],
      code: html.match(/<strong dir="ltr">(\d{4})<\/strong>/)![1],
    };
  };
  const login = await (await req(alias, { headers: edge })).text();
  expect(login).not.toContain('type="password"');
  expect((await post({ mode: "login", password: "old-password-form-removed" })).status).toBe(400);
  expect((await post({ mode: "reset" })).status).toBe(400);
  const { challenge, proof, code } = await start();
  const prompts = () => mock.calls.filter((x) => x.path.endsWith("/sendMessage") && x.body.protect_content);
  expect(prompts()).toHaveLength(1);
  expect(prompts()[0].body.chat_id).toBe(1);
  expect(prompts()[0].body).not.toHaveProperty("disable_notification");
  expect(prompts()[0].body.text).toContain("<code>" + code + "</code>");
  expect(prompts()[0].body.reply_markup.inline_keyboard[0][0].callback_data).toBe("pairOK:" + challenge);
  expect(JSON.stringify(prompts()[0])).not.toContain(proof);
  expect((await post({ mode: "pair" })).status).toBe(409);
  expect(prompts()).toHaveLength(1);
  let update_id = 300;
  const from = (id: number) => ({ id, first_name: "Test" });
  const sendStart = (id: number, value: string) => processUpdate(e, {
    update_id: ++update_id, message: { from: from(id), chat: { id }, text: "/start pair_" + value },
  });
  const approve = (id: number, value: string, action = "pairOK") => processUpdate(e, {
    update_id: ++update_id, callback_query: {
      id: String(update_id), from: from(id), data: action + ":" + value,
      message: { from: from(100), chat: { id }, message_id: 12 },
    },
  });
  const poll = { mode: "pair-poll", challenge, proof };
  expect((await post(poll, "https://untrusted.example")).status).toBe(403);
  expect((await post({ ...poll, proof: code })).status).toBe(410);
  expect((await post(poll)).status).toBe(202);
  await approve(2, challenge);
  expect((await post(poll)).status).toBe(202);
  await sendStart(1, challenge);
  const message = mock.calls.findLast((x) => x.path.endsWith("/sendMessage") && x.body.protect_content);
  expect(message?.body.text).toContain("<code>" + code + "</code>");
  expect(message?.body.reply_markup.inline_keyboard[0][0].callback_data).toBe("pairOK:" + challenge);
  expect(JSON.stringify(message)).not.toContain(proof);
  expect((await post(poll)).status).toBe(202);
  await approve(1, challenge);
  expect((await post({ ...poll, proof: code })).status).toBe(410);
  const responses = await Promise.all([post(poll), post(poll)]);
  expect(responses.map((x) => x.status).sort()).toEqual([200, 410]);
  const good = responses.find((x) => x.status === 200)!;
  const setCookieHeader = good.headers.get("Set-Cookie")!;
  const cookie = setCookieHeader.split(";")[0];
  expect(setCookieHeader).toContain("HttpOnly");
  expect(setCookieHeader).toContain("SameSite=Lax");
  const page = await req(alias, { headers: { ...edge, cookie } });
  const portalHtml = await page.text();
  expect(portalHtml).toContain("vless://test");
  expect(portalHtml).not.toContain('id="telegram-handoff"');
  expect(portalHtml).toContain('class="promo-btn primary"');
  expect(portalHtml).not.toContain("?text=");
  for (const action of ["renew", "support"]) {
    const command = "/" + action + " " + o.id;
    expect(portalHtml).toContain('href="https://t.me/samplebot?start=' + action + "_" + o.id + '"');
    expect(portalHtml).toContain('title="' + command + '"');
  }
  const before = mock.calls.length;
  const oldTab = await req(alias + "/access", {
    method: "POST",
    headers: { ...edge, Origin: e.PORTAL_EDGE_ORIGIN, Cookie: cookie },
    body: new URLSearchParams({ mode: "telegram", command: "/renew" }),
  });
  expect(oldTab.status).toBe(303);
  expect(oldTab.headers.get("Location")).toBe(alias);
  expect(mock.calls).toHaveLength(before);
  expect((await post({ mode: "telegram", command: "/support" })).status).toBe(403);
  expect((await post({ mode: "telegram" }, "https://untrusted.example")).status).toBe(403);
  expect((await req(path + "?view=page", { headers: edge })).headers.get("Location")).toBe(alias);
  const raw = await req(path + "?raw=1", { headers: edge });
  expect(atob(await raw.text())).toContain("vless://");
  const csrf = portalHtml.match(/name="csrf" content="([^"]+)"/)![1];
  const dns = (pathname: string, session: string) => req(pathname + "/dns-ip", {
    method: "POST",
    headers: { ...edge, Origin: e.PORTAL_EDGE_ORIGIN!, "Content-Type": "application/json",
      "X-CSRF-Token": csrf, Cookie: session }, body: JSON.stringify({ link_id: 1 }),
  });
  expect((await dns(path, cookie)).status).toBe(403);
  expect((await dns(alias, cookie)).status).toBe(200);
  expect(mock.clients[0].ips).toEqual(["192.0.2.31"]);
  expect(await (await req(alias, { headers: edge })).text()).not.toContain("vless://test");
  expect((await post(poll)).status).toBe(410);
  const second = await start();
  await approve(2, second.challenge, "pairNo");
  expect((await post({ mode: "pair-poll", ...second })).status).toBe(202);
  await approve(1, second.challenge, "pairNo");
  await approve(1, second.challenge);
  expect((await post({ mode: "pair-poll", ...second })).status).toBe(410);
});

it("uses Telegram deep links for signed-out browsers and the configured recovery bot", async () => {
  const { e, req, path, o } = await fixture();
  const page = await (await req(path + "?view=page")).text();
  expect(page).toContain('href="https://t.me/samplebot?start=renew_' + o.id + '"');
  expect(page).toContain('href="https://t.me/samplebot?start=support_' + o.id + '"');
  expect(page).not.toContain('فرمان‌های دستی تلگرام');
  expect(page).not.toContain('id="telegram-handoff"');
  expect(page).not.toContain("t.me/samplebot?text=");
  await run(e, "INSERT OR REPLACE INTO settings(key,value) VALUES('bot_username','customerbot')");
  await e.CACHE.delete("settings");
  e.BOT_USERNAME = "";
  const signIn = await (await req("/s/probeAbc123")).text();
  expect(signIn).toContain('href="https://t.me/customerbot?start=services"');
  expect(signIn).not.toContain("?text=");
  await saveSettings(e, { dsub_support_url: "https://support.example/help" });
  const updated = await (await req(path + "?view=page")).text();
  expect(updated).toContain("https://support.example/help");
  expect(updated).not.toContain("?start=support_");
});

it("embeds portal logos, favicon, and subscription QR inline for reverse proxies", async () => {
  const { e, req, path } = await fixture();
  const html = await (await req(path + "?view=page")).text();
  expect(html).not.toContain('src="/clidns-logo.jpg"');
  expect(html).not.toContain('src="/clivpn-mark.svg"');
  expect(html).not.toContain('href="/clivpn-mark.svg"');
  expect(html).toContain('href="data:image/svg+xml;base64,');
  expect(html).toContain('src="data:image/svg+xml;base64,');
  expect(html).toContain('src="data:image/jpeg;base64,');
  expect(html).toContain('<template id="subQrTemplate"');
  expect(html).toContain('shape-rendering="crispEdges"');
  await saveSettings(e, { dsub_logo_url: "https://blocked.example/logo.png" });
  const custom = await (await req(path + "?view=page")).text();
  expect(custom).toContain('src="https://blocked.example/logo.png" data-fallback="data:image/svg+xml;base64,');
});

it("keeps one approved device signed in until subscription end and revokes it immediately when another device is approved", async () => {
  const { e, req, o } = await fixture();
  const { shortPortal } = await import("../src/services/portal-access");
  const { approvePair, cancelPair } = await import("../src/services/portal-pair");
  const { scheduled } = await import("../src/services/cron");
  e.PORTAL_PASSWORDS = "1";
  e.PORTAL_EDGE_ORIGIN = "https://portal.example:2096";
  e.PORTAL_EDGE_SECRET = "c".repeat(64);
  const alias = new URL((await shortPortal(e, o.id))!.url).pathname;
  const edge = {
    "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET,
    "X-Telsel-Client-IP": "192.0.2.31",
  };
  const post = (body: Record<string, string>, cookieHeader?: string) =>
    req(alias + "/access", {
      method: "POST",
      headers: {
        ...edge,
        Origin: e.PORTAL_EDGE_ORIGIN!,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      body: new URLSearchParams(body),
    });
  const start = async () => {
    const r = await post({ mode: "pair" });
    expect(r.status).toBe(200);
    const html = await r.text();
    return {
      challenge: html.match(/data-challenge="([A-Za-z0-9_-]+)"/)![1],
      proof: html.match(/data-browser-secret="([A-Za-z0-9_-]+)"/)![1],
    };
  };
  const maxAge = (header: string | null) =>
    Number(header?.match(/Max-Age=(\d+)/i)?.[1] ?? -1);

  // Set fixed 30-day expiry on all links so we can verify exact remaining Max-Age.
  const startNow = Date.now();
  await run(
    e,
    "UPDATE subscription_links SET status='active', expires_at=? WHERE subscription_id=?",
    startNow + 30 * DAY,
    o.id,
  );

  // Device 1 approves and redeems: cookie lasts for the subscription (~30 days), not 12 hours.
  const d1Pair = await start();
  expect(await approvePair(e, d1Pair.challenge, 1)).toBe(true);
  const d1Redeem = await post({ mode: "pair-poll", ...d1Pair });
  expect(d1Redeem.status).toBe(200);
  const d1SetCookie = d1Redeem.headers.get("Set-Cookie")!;
  const d1Cookie = d1SetCookie.split(";")[0];
  expect(d1SetCookie).toContain("SameSite=Lax");
  expect(maxAge(d1SetCookie)).toBeGreaterThan(29 * 86400);
  expect(maxAge(d1SetCookie)).toBeLessThanOrEqual(30 * 86400 + 60);

  // Device 1 stays open well beyond 12 hours (e.g. 20 days later) without re-verification.
  const d1Page = await req(alias, { headers: { ...edge, Cookie: d1Cookie } });
  const d1Html = await d1Page.text();
  expect(d1Html).toContain("vless://test");
  const d1Csrf = d1Html.match(/name="csrf" content="([^"]+)"/)![1];
  const callDns = (cookieHeader: string, csrf: string) =>
    req(alias + "/dns-ip", {
      method: "POST",
      headers: {
        ...edge,
        Origin: e.PORTAL_EDGE_ORIGIN!,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ link_id: 1 }),
    });

  // Simulate 20 days passing (10 days left in subscription): Device 1 still works.
  await run(
    e,
    "UPDATE subscription_links SET expires_at=? WHERE subscription_id=?",
    Date.now() + 10 * DAY,
    o.id,
  );
  const d1Later = await req(alias, { headers: { ...edge, Cookie: d1Cookie } });
  expect(await d1Later.text()).toContain("vless://test");
  expect(maxAge(d1Later.headers.get("Set-Cookie"))).toBeGreaterThan(9 * 86400);
  expect(maxAge(d1Later.headers.get("Set-Cookie"))).toBeLessThanOrEqual(
    10 * 86400 + 60,
  );

  // Device 2 starts a pairing request, but before approval (and if declined), Device 1 remains valid.
  const declined = await start();
  expect(
    await (await req(alias, { headers: { ...edge, Cookie: d1Cookie } })).text(),
  ).toContain("vless://test");
  expect(await cancelPair(e, declined.challenge, 1)).toBe(true);
  expect(
    await (await req(alias, { headers: { ...edge, Cookie: d1Cookie } })).text(),
  ).toContain("vless://test");

  // Device 2 starts a new pairing request and the owner approves it:
  // Device 1 is revoked IMMEDIATELY upon approval, even before Device 2 redeems.
  const d2Pair = await start();
  expect(await approvePair(e, d2Pair.challenge, 1)).toBe(true);
  const d1AfterApprove = await req(alias, {
    headers: { ...edge, Cookie: d1Cookie },
  });
  expect(await d1AfterApprove.text()).not.toContain("vless://test");
  expect(maxAge(d1AfterApprove.headers.get("Set-Cookie"))).toBe(0);
  expect((await callDns(d1Cookie, d1Csrf)).status).toBe(403);

  // Device 2 redeems and stays authorized; Device 1's stale logout must NOT revoke Device 2.
  const d2Redeem = await post({ mode: "pair-poll", ...d2Pair });
  expect(d2Redeem.status).toBe(200);
  const d2Cookie = d2Redeem.headers.get("Set-Cookie")!.split(";")[0];
  expect(await post({ mode: "logout" }, d1Cookie)).toMatchObject({ status: 303 });
  const d2Page = await req(alias, { headers: { ...edge, Cookie: d2Cookie } });
  const d2Html = await d2Page.text();
  expect(d2Html).toContain("vless://test");
  const d2Csrf = d2Html.match(/name="csrf" content="([^"]+)"/)![1];

  // Renewing before expiry keeps Device 2 signed in and refreshes cookie Max-Age to the new end.
  await run(
    e,
    "UPDATE subscription_links SET expires_at=? WHERE subscription_id=?",
    Date.now() + 45 * DAY,
    o.id,
  );
  const d2Renewed = await req(alias, { headers: { ...edge, Cookie: d2Cookie } });
  expect(await d2Renewed.text()).toContain("vless://test");
  expect(maxAge(d2Renewed.headers.get("Set-Cookie"))).toBeGreaterThan(44 * 86400);

  // Once the subscription expires, Device 2 loses access immediately (even before cron runs)
  // and its session is cleared so a later renewal after expiry does not resurrect it.
  await run(
    e,
    "UPDATE subscription_links SET expires_at=? WHERE subscription_id=?",
    Date.now() - 1000,
    o.id,
  );
  expect((await callDns(d2Cookie, d2Csrf)).status).toBe(403);
  const d2Expired = await req(alias, { headers: { ...edge, Cookie: d2Cookie } });
  expect(await d2Expired.text()).not.toContain("vless://test");
  expect(maxAge(d2Expired.headers.get("Set-Cookie"))).toBe(0);
  expect(
    await one(e, "SELECT session_hash, session_until FROM portal_access WHERE subscription_id=?", o.id),
  ).toEqual({ session_hash: null, session_until: 0 });

  await run(
    e,
    "UPDATE subscription_links SET expires_at=? WHERE subscription_id=?",
    Date.now() + 30 * DAY,
    o.id,
  );
  expect(
    await (await req(alias, { headers: { ...edge, Cookie: d2Cookie } })).text(),
  ).not.toContain("vless://test");

  // Explicitly approving an already-expired subscription grants a short grace session (15m)
  // and promotes to subscription-bound if renewed during that grace window.
  await run(
    e,
    "UPDATE subscription_links SET status='expired', expires_at=? WHERE subscription_id=?",
    Date.now() - 1000,
    o.id,
  );
  await run(e, "UPDATE subscriptions SET status='expired' WHERE id=?", o.id);
  const expPair = await start();
  expect(await approvePair(e, expPair.challenge, 1)).toBe(true);
  const expRedeem = await post({ mode: "pair-poll", ...expPair });
  expect(expRedeem.status).toBe(200);
  const expSetCookie = expRedeem.headers.get("Set-Cookie")!;
  const expCookie = expSetCookie.split(";")[0];
  expect(maxAge(expSetCookie)).toBe(15 * 60);
  const expHtml = await (
    await req(alias, { headers: { ...edge, Cookie: expCookie } })
  ).text();
  expect(expHtml).toContain('class="sub-body"');
  expect(expHtml).toContain("خروج از پنل");

  // Renewing during the grace window promotes the session to follow the renewed subscription.
  await run(
    e,
    "UPDATE subscription_links SET status='active', expires_at=? WHERE subscription_id=?",
    Date.now() + 25 * DAY,
    o.id,
  );
  await run(e, "UPDATE subscriptions SET status='active' WHERE id=?", o.id);
  const promoted = await req(alias, { headers: { ...edge, Cookie: expCookie } });
  expect(await promoted.text()).toContain("vless://test");
  expect(maxAge(promoted.headers.get("Set-Cookie"))).toBeGreaterThan(24 * 86400);
  expect(
    await one(e, "SELECT session_until FROM portal_access WHERE subscription_id=?", o.id),
  ).toEqual({ session_until: -1 });

  // Cron expiration clears subscription-bound sessions in D1.
  await saveSettings(e, { backup_enabled: false });
  const cronNow = Math.ceil((Date.now() + 30 * DAY) / 1200000) * 1200000;
  await run(
    e,
    "UPDATE subscription_links SET status='active', expires_at=? WHERE subscription_id=?",
    cronNow - 1000,
    o.id,
  );
  await scheduled(e, cronNow);
  expect(
    await one(e, "SELECT session_hash, session_until FROM portal_access WHERE subscription_id=?", o.id),
  ).toEqual({ session_hash: null, session_until: 0 });
});

it("keeps a Smart DNS portal session open through pending IP activation and temporary IP lease expiry", async () => {
  const { e, req, o } = await fixture(false);
  const { shortPortal } = await import("../src/services/portal-access");
  const { approvePair } = await import("../src/services/portal-pair");
  const { expireIpLeases } = await import("../src/services/dns");
  e.PORTAL_PASSWORDS = "1";
  e.PORTAL_EDGE_ORIGIN = "https://portal.example:2096";
  e.PORTAL_EDGE_SECRET = "c".repeat(64);
  const alias = new URL((await shortPortal(e, o.id))!.url).pathname;
  const edge = {
    "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET,
    "X-Telsel-Client-IP": "192.0.2.44",
  };
  const post = (body: Record<string, string>) =>
    req(alias + "/access", {
      method: "POST",
      headers: { ...edge, Origin: e.PORTAL_EDGE_ORIGIN! },
      body: new URLSearchParams(body),
    });
  const maxAge = (header: string | null) =>
    Number(header?.match(/Max-Age=(\d+)/i)?.[1] ?? -1);

  // Brand-new Smart DNS plan starts as pending_ip with expires_at=0.
  const r = await post({ mode: "pair" });
  const html = await r.text();
  const challenge = html.match(/data-challenge="([A-Za-z0-9_-]+)"/)![1];
  const proof = html.match(/data-browser-secret="([A-Za-z0-9_-]+)"/)![1];
  expect(await approvePair(e, challenge, 1)).toBe(true);
  const redeem = await post({ mode: "pair-poll", challenge, proof });
  expect(redeem.status).toBe(200);
  const cookie = redeem.headers.get("Set-Cookie")!.split(";")[0];
  expect(maxAge(redeem.headers.get("Set-Cookie"))).toBe(400 * 86400);

  const page = await req(alias, { headers: { ...edge, Cookie: cookie } });
  const pageHtml = await page.text();
  expect(pageHtml).toContain(dnsIngress.doh);
  const csrf = pageHtml.match(/name="csrf" content="([^"]+)"/)![1];

  // Activate IP with a 6-hour lease (starts the 30-day subscription countdown).
  const act = await req(alias + "/dns-ip", {
    method: "POST",
    headers: {
      ...edge,
      Origin: e.PORTAL_EDGE_ORIGIN!,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
      Cookie: cookie,
    },
    body: JSON.stringify({ link_id: 1, hours: 6 }),
  });
  expect(act.status).toBe(200);

  // Reloading refreshes the cookie Max-Age from 400 days down to the 30-day plan end.
  const afterActivate = await req(alias, {
    headers: { ...edge, Cookie: cookie },
  });
  expect(await afterActivate.text()).toContain("192.0.2.44");
  expect(maxAge(afterActivate.headers.get("Set-Cookie"))).toBeGreaterThan(
    29 * 86400,
  );
  expect(maxAge(afterActivate.headers.get("Set-Cookie"))).toBeLessThanOrEqual(
    30 * 86400 + 60,
  );

  // When the 6-hour IP lease expires (link returns to pending_ip while expires_at is still 29+ days away),
  // the portal session stays open so the user can re-activate without re-verifying in Telegram.
  await run(
    e,
    "UPDATE subscription_links SET ip_expires_at=? WHERE id=1",
    Date.now() - 1000,
  );
  await expireIpLeases(e, Date.now());
  const afterLease = await req(alias, { headers: { ...edge, Cookie: cookie } });
  expect(await afterLease.text()).toContain(dnsIngress.doh);

  // Re-activate and then let the full 30-day plan expire via expireIpLeases -> session is cleared.
  const reactivateHtml = await (
    await req(alias, { headers: { ...edge, Cookie: cookie } })
  ).text();
  const reactivateCsrf = reactivateHtml.match(/name="csrf" content="([^"]+)"/)![1];
  expect(
    (
      await req(alias + "/dns-ip", {
        method: "POST",
        headers: {
          ...edge,
          Origin: e.PORTAL_EDGE_ORIGIN!,
          "Content-Type": "application/json",
          "X-CSRF-Token": reactivateCsrf,
          Cookie: cookie,
        },
        body: JSON.stringify({ link_id: 1, hours: 0 }),
      })
    ).status,
  ).toBe(200);
  await expireIpLeases(e, Date.now() + 31 * DAY);
  expect(
    await one(e, "SELECT session_hash, session_until FROM portal_access WHERE subscription_id=?", o.id),
  ).toEqual({ session_hash: null, session_until: 0 });
});

it("deletes unused plans and empty categories while soft-deleting linked plans and categories", async () => {
  const { e, req, path, o } = await fixture();
  const { receipt, review } = await import("../src/payments");
  const { subscriptionSummary } = await import("../src/services/subscriptions");
  const login = await req("/api/admin/login", {
    method: "POST",
    body: JSON.stringify({ password: e.ADMIN_PASSWORD }),
    headers: { origin: e.PUBLIC_URL },
  });
  const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
  const { csrf } = await login.json<{ csrf: string }>();
  const get = (resource: string) =>
    req("/api/admin/" + resource, {
      headers: { cookie, Origin: e.PUBLIC_URL },
    });
  const post = (resource: string, body: Record<string, unknown>) =>
    req("/api/admin/" + resource, {
      method: "POST",
      headers: {
        cookie,
        Origin: e.PUBLIC_URL,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
      },
      body: JSON.stringify(body),
    });
  const signMini = async (id: number, first_name: string) => {
    const authDate = Math.floor(Date.now() / 1000);
    const userJson = JSON.stringify({ id, first_name });
    const hash = hex(
      await hmac(
        await hmac("WebAppData", e.BOT_TOKEN),
        "auth_date=" + authDate + "\nuser=" + userJson,
      ),
    );
    return new URLSearchParams({
      hash,
      user: userJson,
      auth_date: String(authDate),
    }).toString();
  };

  // Category 1 still contains visible Plan 1 -> cannot be deleted yet.
  const blockedCat = await post("category_delete", { id: 1 });
  expect(blockedCat.status).toBe(409);
  expect(await blockedCat.json()).toEqual({ error: "categoryInUse" });

  // Unused plan + rejected-only order hard-deletes and preserves plan_name via snapshot.
  const newCat = (
    await (await post("categories", { name: "Temp Cat" })).json<{ id: number }>()
  ).id;
  const newPlan = (
    await (
      await post("plans", {
        category_id: newCat,
        name: "Temp Plan",
        price: 50,
        duration_days: 7,
        volume_gb: 5,
        targets: [{ panel_id: 2, inbound_ids: [2] }],
      })
    ).json<{ id: number }>()
  ).id;
  await run(
    e,
    `INSERT INTO orders(id,telegram_id,request_key,kind,plan_id,amount,method,status,snapshot,created_at,updated_at)
     VALUES('ord-rej',1,'rej-key','buy',?,50,'card','rejected','{"plan":{"name":"Temp Plan"}}',1,1)`,
    newPlan,
  );
  const delPlan = await post("plan_delete", { id: newPlan });
  expect(delPlan.status).toBe(200);
  expect(await delPlan.json()).toEqual({ status: "planDeleted" });
  expect(await one(e, "SELECT id FROM plans WHERE id=?", newPlan)).toBeNull();
  expect(
    await rows(e, "SELECT * FROM plan_targets WHERE plan_id=?", newPlan),
  ).toEqual([]);
  expect(
    await one(e, "SELECT plan_id FROM orders WHERE id='ord-rej'"),
  ).toEqual({ plan_id: null });
  const adminOrdersAfterHard = await (await get("orders")).json<
    Array<{ id: string; plan_name: string | null }>
  >();
  expect(
    adminOrdersAfterHard.find((x) => x.id === "ord-rej")?.plan_name,
  ).toBe("Temp Plan");
  expect((await post("plan_delete", { id: newPlan })).status).toBe(404);

  // Empty category hard-deletes cleanly.
  const delCat = await post("category_delete", { id: newCat });
  expect(delCat.status).toBe(200);
  expect(await delCat.json()).toEqual({ status: "categoryDeleted" });
  expect(
    await one(e, "SELECT id FROM categories WHERE id=?", newCat),
  ).toBeNull();
  expect((await post("category_delete", { id: newCat })).status).toBe(404);

  // Plan 1 has an active subscription from fixture() -> soft-deletes cleanly (no 409 planInUse).
  const archivedPlan = await post("plan_delete", { id: 1 });
  expect(archivedPlan.status).toBe(200);
  expect(await archivedPlan.json()).toEqual({ status: "planArchived" });
  expect(
    await (await get("plans")).json<Array<{ id: number }>>(),
  ).toEqual([]);
  const archivedPlanRow = await one<{
    enabled: number;
    deleted_at: number | null;
  }>(e, "SELECT enabled,deleted_at FROM plans WHERE id=1");
  expect(archivedPlanRow?.enabled).toBe(0);
  expect(archivedPlanRow?.deleted_at).toBeGreaterThan(0);
  expect(await rows(e, "SELECT * FROM plan_targets WHERE plan_id=1")).toEqual(
    [],
  );
  expect((await post("plan_delete", { id: 1 })).status).toBe(404);
  expect(
    (await post("plan_toggle", { id: 1, enabled: true })).status,
  ).toBe(404);
  expect(
    (
      await post("plans", {
        id: 1,
        category_id: 1,
        name: "Revive",
        price: 100,
        duration_days: 30,
        volume_gb: 20,
        targets: [{ panel_id: 2, inbound_ids: [2] }],
      })
    ).status,
  ).toBe(404);

  // Category 1 now shows plan_count=0 and soft-deletes cleanly.
  const catsAfterPlanDelete = await (await get("categories")).json<
    Array<{ id: number; plan_count: number }>
  >();
  expect(catsAfterPlanDelete).toEqual([
    expect.objectContaining({ id: 1, plan_count: 0 }),
  ]);
  const delLinkedCat = await post("category_delete", { id: 1 });
  expect(delLinkedCat.status).toBe(200);
  expect(await delLinkedCat.json()).toEqual({ status: "categoryDeleted" });
  expect(await (await get("categories")).json()).toEqual([]);
  const archivedCatRow = await one<{
    enabled: number;
    deleted_at: number | null;
  }>(e, "SELECT enabled,deleted_at FROM categories WHERE id=1");
  expect(archivedCatRow?.enabled).toBe(0);
  expect(archivedCatRow?.deleted_at).toBeGreaterThan(0);
  expect((await post("categories", { id: 1, name: "Revive Cat" })).status).toBe(
    404,
  );
  expect(
    (await post("category_toggle", { id: 1, enabled: true })).status,
  ).toBe(404);
  expect((await post("category_delete", { id: 1 })).status).toBe(404);
  expect(
    (
      await post("plans", {
        category_id: 1,
        name: "Orphan Plan",
        price: 50,
        duration_days: 7,
        volume_gb: 5,
        targets: [{ panel_id: 2, inbound_ids: [2] }],
      })
    ).status,
  ).toBe(404);

  // Customer portal still serves HTML and raw subscription payloads for the active service.
  const portalPage = await req(path + "?view=page");
  expect(portalPage.status).toBe(200);
  expect(await portalPage.text()).toContain("Plus");
  const portalRaw = await req(path + "?raw=1");
  expect(portalRaw.status).toBe(200);
  expect(atob(await portalRaw.text())).toContain("vless://");

  // Mini App hides deleted catalog entries but preserves existing subscription & order history.
  const miniHeaders = {
    "X-Telegram-Init-Data": await signMini(1, "Ali"),
  };
  const miniMe = await (
    await req("/api/miniapp/me", { headers: miniHeaders })
  ).json<{
    plans: Array<{ id: number }>;
    categories: Array<{ id: number }>;
    services: Array<{ id: string; name: string }>;
    orders: Array<{ id: string; plan_name: string }>;
  }>();
  expect(miniMe.plans).toEqual([]);
  expect(miniMe.categories).toEqual([]);
  expect(miniMe.services).toContainEqual(
    expect.objectContaining({ id: o.id, name: "Plus" }),
  );
  expect(miniMe.orders).toContainEqual(
    expect.objectContaining({ id: o.id, plan_name: "Plus" }),
  );
  const miniSvc = await req("/api/miniapp/services/" + o.id, {
    headers: miniHeaders,
  });
  expect(miniSvc.status).toBe(200);
  expect(await miniSvc.json()).toMatchObject({
    id: o.id,
    name: "Plus",
    renewable: false,
  });

  // Admin user detail keeps subscription & order history while marking it non-renewable.
  const userDetail = await (await get("user?id=1")).json<{
    services: Array<{ id: string; name: string; renewable: number }>;
    orders: Array<{ id: string; plan_name: string }>;
  }>();
  expect(userDetail.services).toContainEqual(
    expect.objectContaining({ id: o.id, name: "Plus", renewable: 0 }),
  );
  expect(userDetail.orders).toContainEqual(
    expect.objectContaining({ id: o.id, plan_name: "Plus" }),
  );

  // Renewal & new purchase of the deleted plan are blocked.
  expect(await subscriptionSummary(e, 1, o.id)).toMatchObject({
    id: o.id,
    enabled: 0,
  });
  await expect(
    checkout(e, 1, { subscription: o.id, method: "wallet", key: "renew-del" }),
  ).rejects.toMatchObject({ code: "missing", status: 404 });
  await expect(
    checkout(e, 1, { plan: 1, method: "wallet", key: "buy-del" }),
  ).rejects.toMatchObject({ code: "missing", status: 404 });

  // Plan with an in-flight pending card order soft-deletes and still fulfills cleanly when approved.
  await saveSettings(e, {
    card_to_card_enabled: "true",
    card_number: "6037997100000001",
  });
  const pendingCat = (
    await (
      await post("categories", { name: "Pending Cat" })
    ).json<{ id: number }>()
  ).id;
  const pendingPlan = (
    await (
      await post("plans", {
        category_id: pendingCat,
        name: "Pending Card Plan",
        price: 75,
        duration_days: 7,
        volume_gb: 5,
        targets: [{ panel_id: 2, inbound_ids: [2] }],
      })
    ).json<{ id: number }>()
  ).id;
  const cardOrder = await checkout(e, 1, {
    plan: pendingPlan,
    method: "card",
    key: "card-inflight",
  });
  const delPending = await post("plan_delete", { id: pendingPlan });
  expect(delPending.status).toBe(200);
  expect(await delPending.json()).toEqual({ status: "planArchived" });
  await receipt(e, 1, cardOrder.id, "ref-12345", undefined, false);
  const fulfilled = await review(e, cardOrder.id, true);
  expect(fulfilled.status).toBe("fulfilled");
  expect(
    await one(
      e,
      "SELECT plan_id,status FROM subscriptions WHERE order_id=?",
      cardOrder.id,
    ),
  ).toEqual({ plan_id: pendingPlan, status: "active" });

  // Plan with only a deleted subscription also soft-deletes cleanly.
  const onlyDeletedPlan = (
    await (
      await post("plans", {
        category_id: pendingCat,
        name: "Deleted Sub Plan",
        price: 30,
        duration_days: 7,
        volume_gb: 2,
        targets: [{ panel_id: 2, inbound_ids: [2] }],
      })
    ).json<{ id: number }>()
  ).id;
  await run(
    e,
    `INSERT INTO orders(id,telegram_id,request_key,kind,plan_id,amount,method,status,snapshot,created_at,updated_at)
     VALUES('ord-delsub',1,'delsub-key','buy',?,30,'wallet','fulfilled','{"plan":{"name":"Deleted Sub Plan"}}',1,1)`,
    onlyDeletedPlan,
  );
  await run(
    e,
    `INSERT INTO subscriptions(id,order_id,telegram_id,plan_id,sub_token,status,created_at)
     VALUES('sub-deleted','ord-delsub',1,?,'tok-deleted','deleted',1)`,
    onlyDeletedPlan,
  );
  const delOnlyDeleted = await post("plan_delete", { id: onlyDeletedPlan });
  expect(delOnlyDeleted.status).toBe(200);
  expect(await delOnlyDeleted.json()).toEqual({ status: "planArchived" });

  expect(await rows(e, "PRAGMA foreign_key_check")).toEqual([]);
});


it("exports only fresh trusted Kariz IP leases, and withdraws replacements, exhausted quotas, and disabled panels", async () => {
  const { e, req, path, o } = await fixture();
  const ingress = "8.8.4.4";
  e.PORTAL_EDGE_ORIGIN = "https://edge.example:2096";
  e.PORTAL_EDGE_SECRET = "e".repeat(64);
  const auth = { "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET };
  const url = "/api/edge/dns-leases?ingress=" + ingress;
  expect((await req(url)).status).toBe(403);
  expect((await req(url, { headers: { "X-Telsel-Edge-Key": "f".repeat(64) } })).status).toBe(403);
  expect((await req(url.replace(ingress, "127.0.0.1"), { headers: auth })).status).toBe(400);
  const feed = async () => {
    const r = await req(url, { headers: auth });
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toContain("no-store");
    return await r.json() as { issued_at: number; leases: { ip: string; until: number }[] };
  };
  const html = await (await req(path + "?view=page")).text();
  const csrf = html.match(/name="csrf" content="([^"]+)"/)![1];
  const register = (ip: string, trusted: boolean) => req(path + "/dns-ip", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "X-CSRF-Token": csrf,
      Origin: trusted ? e.PORTAL_EDGE_ORIGIN! : e.PUBLIC_URL,
      ...(trusted ? { ...auth, "X-Telsel-Client-IP": ip } : { "CF-Connecting-IP": ip }),
    },
    body: JSON.stringify({ link_id: 1, hours: 24 }),
  });
  expect((await register("9.9.9.8", false)).status).toBe(200);
  await run(e, "UPDATE panels SET dns_endpoints=? WHERE id=1", JSON.stringify({ dns: ingress, kariz: true }));
  expect((await feed()).leases).toEqual([]); // old registrations were not verified at the edge
  expect((await register("9.9.9.8", false)).status).toBe(403);
  expect((await register("2001:4860:4860::8888", true)).status).toBe(400);
  expect((await register("9.9.9.8", true)).status).toBe(200);
  let snapshot = await feed();
  expect(snapshot.leases).toEqual([{ ip: "9.9.9.8", until: snapshot.issued_at + 30000 }]);
  expect((await register("1.1.1.2", true)).status).toBe(200);
  snapshot = await feed();
  expect(snapshot.leases.map(x => x.ip)).toEqual(["1.1.1.2"]);
  await run(e, "UPDATE subscription_links SET ip_expires_at=? WHERE id=1", Date.now()-1);
  expect((await feed()).leases).toEqual([]);
  await run(e, "UPDATE subscription_links SET ip_expires_at=0,metered_bytes=? WHERE id=1", 21474836480);
  expect((await feed()).leases).toEqual([]);
  await run(e, "UPDATE subscription_links SET metered_bytes=0 WHERE id=1");
  expect((await feed()).leases).toHaveLength(1);
  await run(e, "UPDATE users SET banned=1 WHERE telegram_id=1");
  expect((await feed()).leases).toHaveLength(0);
  await run(e, "UPDATE users SET banned=0 WHERE telegram_id=1");
  await run(e, "UPDATE panels SET enabled=0 WHERE id=1");
  expect((await feed()).leases).toEqual([]);
  expect(JSON.stringify(snapshot)).not.toContain(o.id);
});

it("renders flagged multi-DNS cards in portal and raw output and keeps Kariz edge leases working with DoT/DoH", async () => {
  const { e, req, path, mock } = await fixture(false);
  const orig = mock.api.getMockImplementation()!;
  mock.api.mockImplementation(async (input: string, options?: RequestInit) => {
    if (String(input).endsWith("/api/v1/settings"))
      return Response.json({
        general: { domain: "127.0.0.1", port: 2053, whitelist: true },
        server_ip: "127.0.0.1",
        dns: {
          listeners: [
            { proto: "udp", enabled: true, port: 53, ip: "127.0.0.1" },
            { proto: "dot", enabled: true, port: 853, ip: "127.0.0.1" },
            { proto: "doh", enabled: true, port: 18445, ip: "127.0.0.1" },
          ],
        },
      });
    return orig(input, options);
  });
  const ingress = "87.107.128.233";
  e.PORTAL_EDGE_ORIGIN = "https://edge.example:2096";
  e.PORTAL_EDGE_SECRET = "a".repeat(64);
  await adminWrite(e, "panels", {
    id: 1,
    name: "dn3-ui",
    kind: "dn3-ui",
    base_url: "https://dns.example/secret",
    dns_endpoints: {
      kariz: true,
      items: [
        {
          flag: "DE",
          label: "Germany Tunnel",
          dns: ingress,
          dot: "dns.dgkkala1.ir",
          doh: "https://dns.dgkkala1.ir/dns-query",
        },
        {
          flag: "US",
          label: "USA Exit",
          dns: "13.185.20.13",
        },
      ],
    },
  });
  const saved = await one<{ dns_endpoints: string }>(
    e,
    "SELECT dns_endpoints FROM panels WHERE id=1",
  );
  expect(JSON.parse(saved!.dns_endpoints)).toEqual({
    dns: ingress,
    dot: "dns.dgkkala1.ir",
    doh: "https://dns.dgkkala1.ir/dns-query",
    kariz: true,
    items: [
      {
        flag: "DE",
        label: "Germany Tunnel",
        dns: ingress,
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
  const html = await (await req(path + "?view=page&lang=en")).text();
  expect(html).toContain("dns-server-card");
  expect(html).toContain("dns-servers-grid is-multi");
  expect(html).toContain("🇩🇪");
  expect(html).toContain("🇺🇸");
  expect(html).toContain("Germany Tunnel");
  expect(html).toContain("USA Exit");
  expect(html).toContain("dns.dgkkala1.ir");
  expect(html).toContain("https://dns.dgkkala1.ir/dns-query");
  expect(html).toContain("13.185.20.13");
  expect(html).toContain("Android Private DNS");

  const rawBody = await (await req(path.replace("/s/", "/sub/smart/"))).text();
  expect(rawBody).toContain("# 🇩🇪 Germany Tunnel");
  expect(rawBody).toContain(`DNS = ${ingress}`);
  expect(rawBody).toContain("DoT = dns.dgkkala1.ir");
  expect(rawBody).toContain("# 🇺🇸 USA Exit");
  expect(rawBody).toContain("DNS = 13.185.20.13");

  const csrf = html.match(/name="csrf" content="([^"]+)"/)![1];
  const reg = await req(path + "/dns-ip", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
      Origin: e.PORTAL_EDGE_ORIGIN,
      "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET,
      "X-Telsel-Client-IP": "9.9.9.8",
    },
    body: JSON.stringify({ link_id: 1, hours: 24 }),
  });
  expect(reg.status).toBe(200);
  const feedRes = await req("/api/edge/dns-leases?ingress=" + ingress, {
    headers: { "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET },
  });
  expect(feedRes.status).toBe(200);
  const feed = (await feedRes.json()) as { leases: { ip: string }[] };
  expect(feed.leases.map((x) => x.ip)).toEqual(["9.9.9.8"]);
});

it("retries with v2rayNG when upstream rejects an unfamiliar client UA, follows only same-origin HTTPS redirects, and falls back to getSubLinks", async () => {
  const { req, path, mock } = await fixture();
  const orig = mock.api.getMockImplementation()!;
  const subUas: string[] = [];
  mock.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "sub.example") {
      const ua = new Headers(options?.headers).get("user-agent") || "";
      subUas.push(ua);
      if (ua === "ZedSecure/1.0") {
        return new Response("<html>error</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(btoa("vless://retry@example.org:443#ok"), {
        headers: { "subscription-userinfo": "upload=1; download=2; total=100; expire=2000000000" },
      });
    }
    return orig(input, options);
  });
  const res = await req(path + "?raw=1", { headers: { "User-Agent": "ZedSecure/1.0" } });
  expect(res.status).toBe(200);
  expect(atob(await res.text())).toContain("vless://retry@example.org:443#ok");
  expect(subUas).toEqual(["ZedSecure/1.0", "v2rayNG"]);

  // Same-origin HTTPS redirect succeeds (e.g. trailing slash redirect)
  const e2 = env();
  const m2 = panels();
  await seed(e2, true);
  await adjust(e2, 1, 1000, "seed");
  const ord2 = await checkout(e2, 1, { plan: 1, method: "wallet", key: "redir" });
  const p2 = "/s/" + (await service(e2, ord2.id)).sub_token;
  const orig2 = m2.api.getMockImplementation()!;
  m2.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "sub.example" && !url.pathname.endsWith("/")) {
      return new Response(null, {
        status: 301,
        headers: { Location: url.pathname + "/" },
      });
    }
    if (url.host === "sub.example" && url.pathname.endsWith("/")) {
      return new Response(btoa("vless://redir@example.org:443#hop"));
    }
    return orig2(input, options);
  });
  const redirRes = await http(e2).req(p2 + "?raw=1", { headers: { "User-Agent": "v2rayNG" } });
  expect(redirRes.status).toBe(200);
  expect(atob(await redirRes.text())).toContain("vless://redir@example.org:443#hop");

  // Cross-origin redirect fails with 502 and does not leak to evil.example
  const e3 = env();
  const m3 = panels();
  await seed(e3, true);
  await adjust(e3, 1, 1000, "seed");
  const ord3 = await checkout(e3, 1, { plan: 1, method: "wallet", key: "cross" });
  const p3 = "/s/" + (await service(e3, ord3.id)).sub_token;
  const orig3 = m3.api.getMockImplementation()!;
  m3.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "sub.example") {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/steal" },
      });
    }
    return orig3(input, options);
  });
  const crossRes = await http(e3).req(p3 + "?raw=1", { headers: { "User-Agent": "v2rayNG" } });
  expect(crossRes.status).toBe(502);
  expect(m3.api.mock.calls.some(([u]) => String(u).includes("evil.example"))).toBe(false);

  // Automatic fallback to /clients/subLinks/:subId when sub_base_url returns 500
  const e4 = env();
  const m4 = panels();
  await seed(e4, true);
  await run(e4, "UPDATE plans SET volume_gb=0.1 WHERE id=1");
  await adjust(e4, 1, 1000, "seed");
  const ord4 = await checkout(e4, 1, { plan: 1, method: "wallet", key: "fallback" });
  const p4 = "/s/" + (await service(e4, ord4.id)).sub_token;
  const orig4 = m4.api.getMockImplementation()!;
  m4.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "sub.example") return new Response("fail", { status: 500 });
    if (url.pathname.includes("/clients/subLinks/")) {
      return Response.json({
        success: true,
        obj: ["vless://api-fallback@example.org:443#fb"],
      });
    }
    return orig4(input, options);
  });
  const fbRes = await http(e4).req(p4 + "?raw=1", { headers: { "User-Agent": "v2rayNG" } });
  expect(fbRes.status).toBe(200);
  expect(atob(await fbRes.text())).toBe("vless://api-fallback@example.org:443#fb");
  const ui = fbRes.headers.get("subscription-userinfo") || "";
  expect(ui).toMatch(/^upload=\d+; download=\d+; total=\d+; expire=\d+$/);

  // Network failure on sub_base_url breaks immediately (1 attempt) and falls back
  // from 404 /clients/subLinks/:subId to verified /clients/links/:email
  const e5 = env();
  const m5 = panels();
  await seed(e5, true);
  await adjust(e5, 1, 1000, "seed");
  const ord5 = await checkout(e5, 1, { plan: 1, method: "wallet", key: "net-err" });
  const sub5 = await service(e5, ord5.id);
  const p5 = "/s/" + sub5.sub_token;
  const link5 = (await links(e5, ord5.id)).find((x) => x.kind === "3x-ui")!;
  let netSubCalls = 0;
  let clientLinksCalls = 0;
  const orig5 = m5.api.getMockImplementation()!;
  m5.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "sub.example") {
      netSubCalls++;
      throw new TypeError("network down");
    }
    if (url.pathname.includes("/clients/subLinks/")) {
      return new Response(null, { status: 404 });
    }
    if (url.pathname.includes("/clients/get/")) {
      return Response.json({
        success: true,
        obj: { client: { ...m5.vpn(), email: link5.client_name, subId: link5.sub_id }, inboundIds: [2, 3] },
      });
    }
    if (url.pathname.includes("/clients/links/")) {
      clientLinksCalls++;
      return Response.json({
        success: true,
        obj: ["vless://client-links@example.org:443#old3xui"],
      });
    }
    return orig5(input, options);
  });
  const netRes = await http(e5).req(p5 + "?raw=1", { headers: { "User-Agent": "Happ/2.0" } });
  expect(netRes.status).toBe(200);
  expect(atob(await netRes.text())).toBe("vless://client-links@example.org:443#old3xui");
  expect(netSubCalls).toBe(1);
  expect(clientLinksCalls).toBe(1);
});

it("forwards HWID headers without caching and never bypasses explicit HWID rejections", async () => {
  const { req, path, mock } = await fixture();
  const orig = mock.api.getMockImplementation()!;
  let subCalls = 0;
  let subLinksCalls = 0;
  mock.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "sub.example") {
      subCalls++;
      const h = new Headers(options?.headers);
      if (h.get("x-hwid") === "blocked-device") {
        return new Response(null, {
          status: 404,
          headers: { "X-Hwid-Blocked": "true" },
        });
      }
      if (h.get("x-hwid") === "allowed-device") {
        expect(h.get("x-device-os")).toBe("Android");
        expect(h.get("x-ver-os")).toBe("14");
        expect(h.get("x-device-model")).toBe("Pixel");
        return new Response(btoa("vless://hwid-ok@example.org:443#ok"));
      }
    }
    if (url.pathname.includes("/clients/subLinks/")) {
      subLinksCalls++;
      return Response.json({
        success: true,
        obj: ["vless://must-not-leak@example.org:443#leak"],
      });
    }
    return orig(input, options);
  });
  const okRes = await req(path + "?raw=1", {
    headers: {
      "User-Agent": "Happ/2.0",
      "X-HWID": "allowed-device",
      "X-Device-OS": "Android",
      "X-Ver-OS": "14",
      "X-Device-Model": "Pixel",
    },
  });
  expect(okRes.status).toBe(200);
  expect(atob(await okRes.text())).toContain("vless://hwid-ok");

  // Second request with a blocked HWID must bypass cache and NOT fall back to subLinks
  const blockedRes = await req(path + "?raw=1", {
    headers: {
      "User-Agent": "Happ/2.0",
      "X-HWID": "blocked-device",
    },
  });
  expect(blockedRes.status).toBe(502);
  expect(subCalls).toBe(2);
  expect(subLinksCalls).toBe(0);
});

it("skips dn3-ui metadata on bundled raw VPN imports, preserves YAML, detects modern VPN UAs, and normalizes dual-stack edge IPs", async () => {
  const { e, req, path, mock } = await fixture();
  const orig = mock.api.getMockImplementation()!;
  const dnsPaths: string[] = [];
  mock.api.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "dns.example") {
      dnsPaths.push(url.pathname);
      return new Response("down", { status: 503 });
    }
    if (url.host === "sub.example") {
      const ua = new Headers(options?.headers).get("user-agent") || "";
      if (/clash/i.test(ua)) {
        return new Response("proxies: []\n", {
          headers: { "Content-Type": "application/yaml; charset=utf-8" },
        });
      }
      return new Response(btoa("vless://bundle@example.org:443#ok"));
    }
    return orig(input, options);
  });
  const clashRes = await req(path + "?raw=1", { headers: { "User-Agent": "Clash/1.0" } });
  expect(clashRes.status).toBe(200);
  expect(clashRes.headers.get("Content-Type")).toContain("application/yaml");
  expect(await clashRes.text()).toContain("proxies:");
  expect(dnsPaths.some((p) => p.endsWith("/settings") || p.endsWith("/groups"))).toBe(false);

  // Client UA detection without ?raw=1
  const { browser } = await import("../src/portal");
  for (const ua of ["Happ", "ZedSecure/1.0", "V2Box/1.0", "FoXray/1.0", "Loon/3.0"]) {
    expect(browser(ua, "text/html")).toBe(false);
  }
  expect(browser("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0", "text/html")).toBe(true);

  // Dual-stack IPv4-mapped IPv6 X-Telsel-Client-IP normalization
  e.PORTAL_EDGE_ORIGIN = "https://portal.example:2096";
  e.PORTAL_EDGE_SECRET = "b".repeat(64);
  const edgePage = await req(path + "?view=page", {
    headers: {
      "X-Telsel-Edge-Key": e.PORTAL_EDGE_SECRET,
      "X-Telsel-Client-IP": "::ffff:192.0.2.31",
    },
  });
  expect(edgePage.status).toBe(200);
  expect(await edgePage.text()).toContain("192.0.2.31");
});
