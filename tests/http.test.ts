import { afterEach, it, expect, vi } from "vitest";
import { env } from "./env";
import { panels, seed, dnsIngress } from "./panels";
import { app } from "../src";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { service, links } from "../src/payments/fulfill";
import { hex, hmac, rows, run, type Env } from "../src/core";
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
      ...Array(3).fill(bot + "?text=%2Frenew%20" + o.id),
      ...Array(2).fill(bot + "?text=%2Fsupport%20" + o.id),
    ]);
    for (const link of links) {
      expect(new URL(link).searchParams.get("text")).toMatch(/^\/(renew|support) /);
      expect(link).not.toContain(path.slice(3));
    }
    expect((await req(page)).headers.get("support-url")).toBe(
      bot + "?text=%2Fsupport%20" + o.id,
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
  expect(html).toContain("https://t.me/samplebot?text=%2Frenew%20" + o.id);
  expect((await req(path)).headers.get("support-url")).toBe(
    "https://t.me/samplebot?text=%2Fsupport%20" + o.id,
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
      new URL(m[1]).searchParams.get("text"),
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
            text: payload,
          },
        }),
      });
    await Promise.all([post(), post()]);
    await Promise.all(tasks.splice(0));
    const message = mock.calls.at(-1)!.body;
    expect(message.text).toContain(o.id);
    expect(message.text).toContain(
      payload?.startsWith("/renew ") ? "تمدید" : "پشتیبانی",
    );
    expect(message.reply_markup.inline_keyboard[0][0].callback_data).toBe(
      payload?.startsWith("/renew ") ? "mode:" + o.id + ":incremental" : "ticket:0:" + o.id,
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
  const cookie = good.headers.get("Set-Cookie")!.split(";")[0];
  expect(good.headers.get("Set-Cookie")).toContain("HttpOnly");
  const page = await req(alias, { headers: { ...edge, cookie } });
  const portalHtml = await page.text();
  expect(portalHtml).toContain("vless://test");
  expect(portalHtml).not.toContain('id="telegram-handoff"');
  expect(portalHtml).toContain('class="promo-btn primary"');
  expect(portalHtml).not.toContain("?start=");
  for (const action of ["renew", "support"]) {
    const command = "/" + action + " " + o.id;
    expect(portalHtml).toContain('href="https://t.me/samplebot?text=' + encodeURIComponent(command) + '"');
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

it("uses command drafts for signed-out browsers and the configured recovery bot", async () => {
  const { e, req, path, o } = await fixture();
  const page = await (await req(path + "?view=page")).text();
  expect(page).toContain('href="https://t.me/samplebot?text=%2Frenew%20' + o.id + '"');
  expect(page).toContain('href="https://t.me/samplebot?text=%2Fsupport%20' + o.id + '"');
  expect(page).not.toContain('فرمان‌های دستی تلگرام');
  expect(page).not.toContain('id="telegram-handoff"');
  expect(page).not.toContain("t.me/samplebot?start=");
  await run(e, "INSERT OR REPLACE INTO settings(key,value) VALUES('bot_username','customerbot')");
  await e.CACHE.delete("settings");
  e.BOT_USERNAME = "";
  const signIn = await (await req("/s/probeAbc123")).text();
  expect(signIn).toContain('href="https://t.me/customerbot?text=%2Fservices"');
  expect(signIn).toContain("<bdi>/services</bdi>");
  await saveSettings(e, { dsub_support_url: "https://support.example/help" });
  const updated = await (await req(path + "?view=page")).text();
  expect(updated).toContain("https://support.example/help");
  expect(updated).not.toContain("?text=%2Fsupport");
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

