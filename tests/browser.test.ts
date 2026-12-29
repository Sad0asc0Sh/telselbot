import { it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { env } from "./env";
import { panels, seed } from "./panels";
import { app } from "../src";
import { adjust, place } from "../src/financial";
import { hex, hmac } from "../src/core";
import { links } from "../src/payments/fulfill";
import { lockLinks, unlockLinks } from "../src/services/subscriptions";
import { required, user } from "../src/core";
import { processUpdate } from "../src/telegram/bot";
const browserPath =
  process.env.CHROME_PATH ||
  "C:/Program Files/Google/Chrome/Application/chrome.exe";
afterEach(() => vi.unstubAllGlobals());
it.skipIf(!existsSync(browserPath))(
  "shops, opens local QR, activates DNS and edits bundle in headless Chrome",
  async () => {
    const browser = await chromium.launch({
      executablePath: browserPath,
      headless: true,
    });
    const e = env(),
      mock = panels(),
      tasks: Promise<unknown>[] = [];
    try {
      await seed(e);
      await adjust(e, 1, 200, "init");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      const errors: string[] = [];
      context.on("page", (page) =>
        page.on("pageerror", (err) => errors.push(err.message)),
      );
      await context.route("**/*", async (route) => {
        const r = route.request(),
          url = new URL(r.url());
        if (url.origin !== e.PUBLIC_URL) return route.abort();
        const file = url.pathname.slice(1);
        if (
          [
            "admin",
            "mini",
            "qr.js",
            "app.js",
            "recovery.js",
            "portal.js",
            "portal.css",
            "bg-grid.js",
            "style.css",
            "fa.woff2",
            "latin.woff2",
            "mark.svg",
            "clivpn-mark.svg",
            "clidns-logo.jpg",
          ].includes(file)
        )
          return route.fulfill({
            path: "public/" + file + (file.includes(".") ? "" : ".html"),
          });
        const headers = new Headers(await r.allHeaders());
        headers.set("cf-connecting-ip", "192.0.2.1");
        const postData = r.postDataBuffer();
        if(postData && !headers.has("content-length"))headers.set("content-length",String(postData.length));
        const res = await app.fetch(
          new Request(url, { method: r.method(), headers, body: postData ? new Uint8Array(postData) : undefined }),
          e,
          {
            waitUntil: (p: Promise<unknown>) => tasks.push(p),
          } as unknown as ExecutionContext,
        );
        await route.fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        });
      });
      const p = await context.newPage();
      p.setDefaultTimeout(3500);
      const openChatMenu = async (id: number) => {
        await processUpdate(e, {
          update_id: id,
          message: { from: { id }, chat: { id }, text: "/start" },
        });
        const menu = mock.calls.findLast(
          (x) => x.path.endsWith("/setChatMenuButton") && x.body.chat_id === id,
        )!.body.menu_button;
        const user = JSON.stringify({ id, first_name: "Nika" });
        const time = Math.floor(Date.now() / 1000);
        const hash = hex(
          await hmac(
            await hmac("WebAppData", e.BOT_TOKEN),
            "auth_date=" + time + "\nuser=" + user,
          ),
        );
        const auth = new URLSearchParams({
          hash,
          user,
          auth_date: String(time),
        }).toString();
        await p.goto(menu.web_app.url + "#tgWebAppData=" + encodeURIComponent(auth));
      };
      await openChatMenu(1);
      await p.waitForSelector("#tabbar", { timeout: 3500 }).catch(async (err) => {
        console.error("ERRORS:", errors, "HTML:", await p.locator("#app").innerHTML());
        throw err;
      });
      await p.locator("#tabbar").getByText("فروشگاه", { exact: true }).click();
      await p.locator(".ma-list-row").first().click();
      await p.locator(".grid section button").click();
      await p.locator("dialog button[type=submit]").click();
      const link = p.locator("dialog a");
      await link.waitFor();
      const path = await link.getAttribute("href");
      expect(path).toContain("/s/");
      if (process.env.SCREENSHOTS) {
        mkdirSync(".local", { recursive: true });
        await p.locator("dialog .modal-head button").click();
        await p.locator("#tabbar").getByText("خانه", { exact: true }).click();
        await p.locator(".ma-greet").waitFor();
        await p.waitForTimeout(350);
        await p.screenshot({ path: ".local/mini-home.png", fullPage: true });
      }
      const serviceId = (await e.DB.prepare(
        "SELECT id FROM subscriptions",
      ).first<{ id: string }>())!.id;
      expect((await links(e, serviceId))[0].status).toBe("pending_ip");
      await p.goto(path!);
      await p.locator("[data-qr]").first().click();
      await p.locator("dialog svg").waitFor();
      await p.locator("dialog button").click();
      await p.locator("form[data-link] select").selectOption("1");
      expect(await lockLinks(e, serviceId)).toBe(true);
      await p.locator("form[data-link] button").click();
      await p.locator(".dns-feedback[data-error=false]").waitFor();
      expect(mock.clients).toHaveLength(0);
      await unlockLinks(e, serviceId);
      await p.getByText("پایان مجوز IP", { exact: false }).waitFor();
      expect(mock.clients).toHaveLength(1);
      const [dns] = await links(e, serviceId);
      expect(dns.ip_expires_at - Date.now()).toBeGreaterThan(3500000);
      expect(
        await p
          .locator("html")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      if (process.env.SCREENSHOTS) {
        mkdirSync(".local", { recursive: true });
        await p.evaluate("window.scrollTo(0, 0)");
        await p.waitForTimeout(250);
        await p.screenshot({ path: ".local/portal-mobile-view.png" });
        await p.screenshot({ path: ".local/portal-mobile.png", fullPage: true });
      }
      await p.setViewportSize({ width: 1280, height: 800 });
      await p.evaluate("window.scrollTo(0, 0)");
      await p.waitForTimeout(350);
      expect(
        await p
          .locator("html")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      if (process.env.SCREENSHOTS) {
        await p.screenshot({ path: ".local/portal-desktop.png", fullPage: true });
        await p.click('.desk-tab[data-desk-tab="apps"]');
        await p.click('[data-os-tab="android"]');
        await p.waitForTimeout(200);
        await p.locator("#screen-download").screenshot({
          path: ".local/portal-apps-android.png",
        });
        await p.click('[data-os-tab="apple"]');
        await p.waitForTimeout(150);
        await p.locator("#screen-download").screenshot({
          path: ".local/portal-apps-apple.png",
        });
        await p.click('[data-os-tab="windows"]');
        await p.waitForTimeout(150);
        await p.locator("#screen-download").screenshot({
          path: ".local/portal-apps-windows.png",
        });
        await p.click('.desk-tab[data-desk-tab="links"]');
        await p.click("#themeBtn");
        await p.waitForTimeout(250);
        await p.screenshot({
          path: ".local/portal-desktop-light.png",
          fullPage: true,
        });
        await p.click("#themeBtn");
      }
      await p.click("#langBtn");
      await p.locator("#langMenu a", { hasText: "English" }).waitFor({
        state: "visible",
      });
      await p.locator("#langMenu a", { hasText: "English" }).click();
      await p.locator('html[lang="en"][dir="ltr"]').waitFor();
      expect(await p.locator("#langBtn").innerText()).toContain("EN");
      expect(
        await p
          .locator("html")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      if (process.env.SCREENSHOTS) {
        await p.waitForTimeout(200);
        await p.screenshot({
          path: ".local/portal-desktop-en.png",
          fullPage: true,
        });
      }
      await openChatMenu(Number(e.OWNER_ID));
      await p.locator(".kpi-grid").waitFor();
      await p.evaluate(() => sessionStorage.clear());
      await p.goto(e.PUBLIC_URL + "/admin");
      await p.fill("[name=password]", e.ADMIN_PASSWORD);
      await p.click("[type=submit]");
      await p.locator("aside").waitFor();
      if (process.env.SCREENSHOTS) {
        await p.waitForSelector(".kpi-grid");
        await p.screenshot({ path: ".local/admin-fa.png", fullPage: true });
      }
      const pending = await place(e, {
        request_key: "browser-card", kind: "buy", plan_id: 1, subscription_id: null,
        method: "card", discount: null, snapshot: "{}", amount: 100, telegram_id: 1,
      });
      await p.setViewportSize({ width: 382, height: 760 });
      await p.locator("#admBurger").click();
      await p.locator("aside").getByText("سفارش‌ها", { exact: true }).click();
      const orderRow = p.locator(".orders-table tbody tr").filter({ hasText: pending.id });
      await orderRow.getByRole("button", { name: "لغو سفارش" }).click();
      await p.locator("dialog").getByRole("button", { name: "بله", exact: true }).click();
      await orderRow.getByText("رد شده", { exact: true }).waitFor();
      await orderRow.getByRole("button", { name: "حذف", exact: true }).click();
      await p.locator("dialog").getByRole("button", { name: "بله", exact: true }).click();
      await orderRow.waitFor({ state: "detached" });
      await p.getByRole("button", { name: "حذف‌شده‌ها", exact: true }).click();
      await orderRow.getByRole("button", { name: "بازیابی", exact: true }).click();
      await p.locator(".adm-main-orders .empty").waitFor();
      await p.getByRole("button", { name: "همه", exact: true }).click();
      await orderRow.getByText("رد شده", { exact: true }).waitFor();
      // Manage active fulfilled subscription directly from Orders on mobile (382px) and desktop (1280px).
      const activeOrderRow = p.locator(".orders-table tbody tr").filter({ hasText: serviceId });
      await activeOrderRow.getByRole("button", { name: "مدیریت اشتراک" }).click();
      await p.locator("dialog .sub-panel-list").waitFor();
      expect(await p.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await p.setViewportSize({ width: 1280, height: 800 });
      await p.fill('dialog [name="volume_gb"]', "35");
      await p.locator("dialog form button[type=submit]").click();
      await p.locator("dialog").waitFor({ state: "hidden" });
      expect(
        await e.DB.prepare("SELECT quota_bytes FROM subscriptions WHERE id=?").bind(serviceId).first<{ quota_bytes: number }>(),
      ).toEqual({ quota_bytes: 35 * 1024 ** 3 });
      await p.setViewportSize({ width: 382, height: 760 });
      expect(await p.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await p.setViewportSize({ width: 1280, height: 800 });
      await p.selectOption("#lang", "en");
      await p.locator("aside").getByText("Backup", { exact: true }).click();
      await p.getByText("Single-file migration", {exact:true}).waitFor();
      const upstream = mock.api.getMockImplementation()!;
      mock.api.mockImplementation(async (url,opts)=>{
        if (url.endsWith("/server/getDb")) return new Response("SQLite format 3\0demo");
        if (url.endsWith("/api/v1/backup"))
          return new Response(new Uint8Array([40,181,47,253,1]));
        return upstream(url,opts);
      });
      const createBackup = p.locator("form").filter({hasText:"Create migration file"});
      await createBackup.locator("input[name=pass]").fill("temporary-test-archive-key");
      const [download] = await Promise.all([
        p.waitForEvent("download",{timeout:6000}),
        createBackup.locator("[type=submit]").click(),
      ]);
      expect(download.suggestedFilename()).toMatch(/\.telsel$/);
      const recover = p.locator("form").filter({hasText:"Review recovery"});
      await recover.locator("input[name=pass]").fill("temporary-test-archive-key");
      await recover.locator("input[type=file]").setInputFiles(await download.path());
      await recover.locator("[type=submit]").click();
      await p.locator("dialog").getByText(/dns\.example/).waitFor();
      await p.locator("dialog").getByText("Cancel",{exact:true}).click();
      mock.api.mockImplementation(upstream);
      await p.locator("aside").getByText("Panels", { exact: true }).click();
      await p
        .getByText("dn3-ui · dn3-ui")
        .locator("../..")
        .getByText("Edit", { exact: true })
        .click();
      await p.fill('dialog [name="dns_public_dns"]', "9.9.9.10:5353");
      await p.fill('dialog [name="dns_public_dot"]', "dns.dgkkala1.ir");
      await p.locator("dialog #addDnsRowBtn").click();
      const row0 = p.locator('dialog .dns-entry-card[data-dns-row="0"]');
      const row1 = p.locator('dialog .dns-entry-card[data-dns-row="1"]');
      await row0.locator('[data-dns-field="flag"]').selectOption("DE");
      await row0.locator('[data-dns-field="label"]').fill("Germany");
      expect(await row0.locator(".dns-flag-preview").innerText()).toBe("🇩🇪");
      await row1.locator('[data-dns-field="flag"]').selectOption("US");
      await row1.locator('[data-dns-field="label"]').fill("USA");
      await row1.locator('[data-dns-field="dns"]').fill("13.185.20.13");
      expect(await row1.locator(".dns-flag-preview").innerText()).toBe("🇺🇸");
      await p.locator("dialog button[type=submit]").click();
      await p.locator("dialog").waitFor({ state: "hidden" });
      const panel = await required<{ dns_endpoints: string }>(
        e,
        "SELECT dns_endpoints FROM panels WHERE id=1",
      );
      const savedDns = JSON.parse(panel.dns_endpoints);
      expect(savedDns).toMatchObject({
        dns: "9.9.9.10:5353",
        dot: "dns.dgkkala1.ir",
      });
      expect(savedDns.items).toEqual([
        {
          flag: "DE",
          label: "Germany",
          dns: "9.9.9.10:5353",
          dot: "dns.dgkkala1.ir",
          doh: "https://dns-ingress.example.net/dns-query",
        },
        { flag: "US", label: "USA", dns: "13.185.20.13" },
      ]);
      await p.getByText("dn3-ui · dn3-ui").locator("../..").getByText("Test connection", { exact: true }).click();
      await p.locator("dialog").getByText("The panel has no enabled DoT listener.").waitFor();
      await p.locator("dialog").getByText("Close", { exact: true }).click();
      await p.locator("aside").getByText("Plans", { exact: true }).click();
      await p.getByText("Add", { exact: true }).click();
      await p.fill("dialog [name=name]", "New bundle");
      vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
        input.endsWith("/server/fail2banStatus") ? new Response("", { status: 404 }) : mock.api(input, init),
      );
      await p.fill("dialog [name=user_limit]", "2");
      await p.check("dialog [name=panel1]");
      await p.check("dialog [name=ids1]");
      await p.check("dialog [name=panel2]");
      await p.locator("dialog #ipLimit2").getByText("The Fail2ban status endpoint is unavailable.", { exact: false }).waitFor();
      expect(await p.locator("dialog #ipLimit2").innerText()).toContain("does not block purchases or renewals");
      await p.locator("dialog [name=ids2]").first().check();
      await p.locator("dialog button[type=submit]").click();
      await p.getByText("New bundle").waitFor();
      vi.stubGlobal("fetch", mock.api);
      expect(await e.DB.prepare("SELECT user_limit FROM plans WHERE name='New bundle'").first()).toEqual({ user_limit: 2 });

      // Delete the newly created unused plan from UI and verify removal from DB.
      const newPlanCard = p.locator(".grid .card").filter({ hasText: "New bundle" });
      if (process.env.SCREENSHOTS) {
        mkdirSync(".local", { recursive: true });
        await p.screenshot({ path: ".local/admin-plans.png", fullPage: true });
      }
      await newPlanCard.getByRole("button", { name: "Delete", exact: true }).click();
      await p.locator("dialog").getByRole("button", { name: "Yes", exact: true }).click();
      await newPlanCard.waitFor({ state: "detached" });
      expect(
        await e.DB.prepare("SELECT id FROM plans WHERE name='New bundle'").first(),
      ).toBeNull();

      // Soft-delete the linked "Plus" plan from UI and confirm history/subscription stay intact.
      const plusPlanCard = p.locator(".grid .card").filter({ hasText: "Plus" });
      await plusPlanCard.getByRole("button", { name: "Delete", exact: true }).click();
      const dialogText = await p.locator("dialog").innerText();
      expect(dialogText).toContain(
        "existing subscriptions and order history remain intact",
      );
      await p.locator("dialog").getByRole("button", { name: "Yes", exact: true }).click();
      await plusPlanCard.waitFor({ state: "detached" });
      const plusRow = await e.DB.prepare(
        "SELECT enabled, deleted_at FROM plans WHERE id=1",
      ).first<{ enabled: number; deleted_at: number | null }>();
      expect(plusRow?.enabled).toBe(0);
      expect(plusRow?.deleted_at).toBeGreaterThan(0);
      expect(
        await e.DB.prepare(
          "SELECT status FROM subscriptions WHERE plan_id=1 LIMIT 1",
        ).first<{ status: string }>(),
      ).toEqual({ status: "active" });

      // Create and delete an empty category from UI and verify removal from DB.
      await p.locator("aside").getByText("Categories", { exact: true }).click();
      await p.getByText("Add", { exact: true }).click();
      await p.fill("dialog [name=name]", "Temp category");
      await p.locator("dialog button[type=submit]").click();
      const tempCatRow = p.locator(".card .row").filter({ hasText: "Temp category" });
      await tempCatRow.waitFor();
      if (process.env.SCREENSHOTS)
        await p.screenshot({ path: ".local/admin-categories.png", fullPage: true });
      await tempCatRow.getByRole("button", { name: "Delete", exact: true }).click();
      await p.locator("dialog").getByRole("button", { name: "Yes", exact: true }).click();
      await tempCatRow.waitFor({ state: "detached" });
      expect(
        await e.DB.prepare("SELECT id FROM categories WHERE name='Temp category'").first(),
      ).toBeNull();

      // Verify Users section UI/UX at both mobile (382px) and desktop (1280px) with 10-digit IDs.
      await user(e, 5738074222, "Sara");
      await user(e, 5732810399, "Ali");
      await p.selectOption("#lang", "fa");
      await p.setViewportSize({ width: 382, height: 760 });
      await p.locator("#admBurger").click();
      await p.locator("aside").getByText("کاربران", { exact: true }).click();
      const saraRow = p.locator(".users-table tbody tr").filter({ hasText: "Sara" });
      await saraRow.waitFor();
      if (process.env.SCREENSHOTS)
        await p.screenshot({ path: ".local/admin-users-mobile.png", fullPage: true });
      expect(await p.locator(".seg-tabs button").nth(2).innerText()).toBe("مسدود");
      expect(
        await p
          .locator("html")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      const mobileCheck = await saraRow.evaluate((row) => {
        const rr = row.getBoundingClientRect();
        const idRect = row.querySelector(".id-pill")!.getBoundingClientRect();
        const btns = [...row.querySelectorAll(".cell-actions button")].map((b) =>
          b.getBoundingClientRect(),
        );
        return {
          idHeight: idRect.height,
          buttonsInside: btns.every(
            (b) => b.left >= rr.left - 1 && b.right <= rr.right + 1,
          ),
        };
      });
      expect(mobileCheck.idHeight).toBeLessThan(42);
      expect(mobileCheck.buttonsInside).toBe(true);
      await p.setViewportSize({ width: 1280, height: 800 });
      if (process.env.SCREENSHOTS)
        await p.screenshot({ path: ".local/admin-users-desktop.png", fullPage: true });
      expect(
        await p
          .locator("html")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      const desktopCheck = await saraRow.evaluate((row) => ({
        idHeight: row.querySelector(".id-pill")!.getBoundingClientRect().height,
      }));
      expect(desktopCheck.idHeight).toBeLessThan(42);

      // Toggle dsub_show_dns_groups off under Settings -> Branding and verify portal hides group chips.
      await p.locator("aside").getByText("تنظیمات", { exact: true }).click();
      await p.locator(".seg-tabs").getByRole("button", { name: "ظاهر اشتراک" }).click();
      const dnsGroupsToggle = p.locator('[name="dsub_show_dns_groups"]');
      await dnsGroupsToggle.waitFor();
      expect(await dnsGroupsToggle.isChecked()).toBe(true);
      await dnsGroupsToggle.uncheck();
      await p.locator(".settings-layout form button[type=submit]").click();
      await p.locator("output").getByText("ذخیره شد").waitFor();
      await p.goto(path!);
      expect(await p.locator(".dns-chips").count()).toBe(0);
      expect(await p.locator("form[data-link]").count()).toBeGreaterThan(0);
      expect(await p.locator(".dns-card-endpoints .dns-server-card").count()).toBe(2);
      expect(await p.locator("#screen-dns .dns-server-card").count()).toBe(2);
      expect(await p.locator(".dns-card-endpoints").textContent()).toContain("9.9.9.10:5353");
      expect(await p.locator(".dns-card-endpoints").textContent()).toContain("13.185.20.13");
      expect(await p.locator(".dns-card-endpoints").textContent()).toContain("🇩🇪");
      expect(await p.locator(".dns-card-endpoints").textContent()).toContain("🇺🇸");
      expect(await p.locator(".dns-card-endpoints").textContent()).toContain("dns-ingress.example.net");
      expect(await p.locator(".dns-card-endpoints").isVisible()).toBe(true);
      expect(
        await p.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await p.setViewportSize({ width: 382, height: 760 });
      expect(await p.locator(".dns-card-endpoints").isVisible()).toBe(true);
      expect(
        await p.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);

      await Promise.allSettled(tasks);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  30000,
);

it.skipIf(!existsSync(browserPath))(
  "renders the standalone portal, QR and Telegram commands even behind the proxy",
  async () => {
    const browser = await chromium.launch({
      executablePath: browserPath,
      headless: true,
    });
    const e = env();
    const mock = panels();
    try {
      await seed(e);
      await adjust(e, 1, 200, "init");
      const { checkout } = await import("../src/payments");
      const { service } = await import("../src/payments/fulfill");
      const { saveSettings } = await import("../src/config/settings-schema");
      const order = await checkout(e, 1, { plan: 1, method: "wallet", key: "proxy-assets" });
      const sub = await service(e, order.id);
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      const errors: string[] = [];
      context.on("page", (page) =>
        page.on("pageerror", (err) => errors.push(err.message)),
      );
      await context.route("**/*", async (route) => {
        const r = route.request(),
          url = new URL(r.url());
        if (url.origin !== e.PUBLIC_URL) return route.abort();
        const file = url.pathname.slice(1);
        if (["clidns-logo.jpg", "clivpn-mark.svg", "qr.js"].includes(file)) {
          return route.fulfill({ status: 404, body: "Not Found" });
        }
        if (["portal.js", "portal.css", "bg-grid.js", "fa.woff2", "latin.woff2"].includes(file)) {
          return route.fulfill({ path: "public/" + file });
        }
        const headers = new Headers(await r.allHeaders());
        headers.set("cf-connecting-ip", "192.0.2.1");
        const res = await app.fetch(
          new Request(url, { method: r.method(), headers, body: r.postData() }),
          e,
          { waitUntil: () => undefined } as unknown as ExecutionContext,
        );
        await route.fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        });
      });
      const p = await context.newPage();
      p.setDefaultTimeout(3500);
      await p.route("https://t.me/**", (r) => r.fulfill({ status: 204 }));
      await p.addInitScript(`
        Object.defineProperty(navigator, "vibrate", {
          value: () => document.documentElement.setAttribute("data-vibrated", "yes"),
        });
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (text) => document.documentElement.setAttribute("data-copied", text) },
        });
      `);
      const clickCommand = async (selector: string, action: string) => {
        const count = mock.calls.length;
        const link = p.locator(selector);
        const command = "/" + action + " " + order.id;
        expect(await link.getAttribute("title")).toBe(command);
        const [request] = await Promise.all([
          p.waitForRequest("https://t.me/**"),
          link.click(),
        ]);
        expect(request.method()).toBe("GET");
        expect(request.headers().referer).toBeUndefined();
        expect(request.url()).toBe("https://t.me/samplebot?start=" + action + "_" + order.id);
        expect(mock.calls).toHaveLength(count);
        expect(await p.locator("#command-copy code").innerText()).toBe(command);
        expect(await p.locator("#command-copy button").getAttribute("data-copy-val")).toBe(command);
        expect(await p.locator("html").getAttribute("data-vibrated")).toBeNull();
      };
      await p.goto(e.PUBLIC_URL + "/s/" + sub.sub_token + "?view=page");
      expect(await p.locator("#command-hint").innerText()).toContain("شروع");
      expect(await p.locator("#command-copy").isVisible()).toBe(false);
      await clickCommand(".action-card.renew", "renew");
      await clickCommand(".promo-btn:not(.primary)", "support");
      if (process.env.SCREENSHOTS) {
        mkdirSync(".local", { recursive: true });
        await p.locator(".promo-card").screenshot({ path: ".local/portal-commands-fa.png" });
      }
      await p.waitForFunction(
        "Array.from(document.querySelectorAll('img')).every((img) => img.complete && img.naturalWidth > 0)",
      );
      expect(await p.locator("img").count()).toBeGreaterThanOrEqual(2);
      await p.locator("[data-qr]").first().click();
      await p.locator("dialog svg").waitFor();
      expect(await p.locator("output").isVisible()).toBe(false);
      if (process.env.SCREENSHOTS) {
        mkdirSync(".local", { recursive: true });
        await p.locator("dialog button").click();
        await p.evaluate("window.scrollTo(0, 0)");
        await p.waitForTimeout(200);
        await p.screenshot({ path: ".local/portal-proxy-top.png" });
        await p.evaluate("window.scrollTo(0, document.body.scrollHeight)");
        await p.waitForTimeout(200);
        await p.screenshot({ path: ".local/portal-proxy-bottom.png" });
      }
      await saveSettings(e, { dsub_logo_url: "https://blocked.example/logo.png" });
      await p.reload();
      await p.waitForFunction(
        "Array.from(document.querySelectorAll('img')).every((img) => img.complete && img.naturalWidth > 0 && img.src.startsWith('data:image/'))",
      );
      // A paired browser has a portal cookie, but no Telegram user session.
      e.PORTAL_PASSWORDS = "1";
      const { shortPortal } = await import("../src/services/portal-access");
      const { approvePair, cancelPair } = await import("../src/services/portal-pair");
      const alias = (await shortPortal(e, order.id))!.url;
      await p.goto(alias);
      await p.locator("[data-pair-start] button").click();
      const firstChallenge = await p.locator("#portal-pair").getAttribute("data-challenge");
      expect(await p.locator("#portal-pair").getAttribute("data-state")).toBe("waiting");
      expect(await p.locator(".pair-spinner").isVisible()).toBe(true);
      expect(await p.locator(".pair-icon-ok").isVisible()).toBe(false);
      expect(await p.locator(".pair-icon-err").isVisible()).toBe(false);
      expect(await p.locator("#pair-countdown").isVisible()).toBe(true);
      expect(await cancelPair(e, firstChallenge!, 1)).toBe(true);
      await p.locator('#portal-pair[data-state="expired"]').waitFor({ timeout: 8000 });
      expect(await p.locator(".pair-spinner").isVisible()).toBe(false);
      expect(await p.locator(".pair-icon-err").isVisible()).toBe(true);
      expect(await p.locator("#pair-timer").isVisible()).toBe(false);
      await p.locator(".pair-back").click();
      await p.locator("[data-pair-start] button").click();
      expect(await p.locator(".pair-spinner").isVisible()).toBe(true);
      const challenge = await p.locator("#portal-pair").getAttribute("data-challenge");
      expect(await approvePair(e, challenge!, 1)).toBe(true);
      await p.locator(".promo-btn.primary").waitFor({ timeout: 8000 });
      await clickCommand(".promo-btn.primary", "renew");
      await clickCommand(".promo-btn:not(.primary)", "support");
      expect(await p.locator("html").getAttribute("data-copied")).toBeNull();
      await p.locator("#command-copy button").click();
      expect(await p.locator("html").getAttribute("data-copied")).toBe("/support " + order.id);
      expect(await p.locator("html").getAttribute("data-vibrated")).toBeNull();
      await p.setViewportSize({ width: 1280, height: 800 });
      await p.goto(alias + "?lang=en");
      expect(await p.locator("#command-hint").innerText()).toContain("Start");
      if (process.env.SCREENSHOTS)
        await p.locator(".promo-card").screenshot({ path: ".local/portal-commands-en.png" });
      await clickCommand(".footer-links a:first-child", "renew");
      await clickCommand(".footer-links a:last-child", "support");

      // Approving a second device immediately revokes the first browser's session.
      const secondDevice = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      try {
        secondDevice.on("page", (page) =>
          page.on("pageerror", (err) => errors.push(err.message)),
        );
        await secondDevice.route("**/*", async (route) => {
          const r = route.request(),
            url = new URL(r.url());
          if (url.origin !== e.PUBLIC_URL) return route.abort();
          const file = url.pathname.slice(1);
          if (
            ["portal.js", "portal.css", "bg-grid.js", "qr.js", "fa.woff2", "latin.woff2"].includes(file)
          )
            return route.fulfill({ path: "public/" + file });
          const headers = new Headers(await r.allHeaders());
          headers.set("cf-connecting-ip", "192.0.2.2");
          const res = await app.fetch(
            new Request(url, { method: r.method(), headers, body: r.postData() }),
            e,
            { waitUntil: () => {} } as unknown as ExecutionContext,
          );
          await route.fulfill({
            status: res.status,
            headers: Object.fromEntries(res.headers),
            body: Buffer.from(await res.arrayBuffer()),
          });
        });
        const p2 = await secondDevice.newPage();
        await p2.goto(alias);
        await p2.locator("[data-pair-start] button").click();
        const challenge2 = await p2
          .locator("#portal-pair")
          .getAttribute("data-challenge");
        expect(await approvePair(e, challenge2!, 1)).toBe(true);
        await p2.locator(".promo-btn.primary").waitFor({ timeout: 8000 });
        await p.goto(alias);
        await p.locator("[data-pair-start] button").waitFor({ timeout: 4000 });
      } finally {
        await secondDevice.close();
      }
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  30000,
);

