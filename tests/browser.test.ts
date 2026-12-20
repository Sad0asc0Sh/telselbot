import { it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { env } from "./env";
import { panels, seed } from "./panels";
import { app } from "../src";
import { adjust } from "../src/financial";
import { hex, hmac } from "../src/core";
import { links } from "../src/payments/fulfill";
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
            "portal.js",
            "style.css",
            "fa.woff2",
            "latin.woff2",
          ].includes(file)
        )
          return route.fulfill({
            path: "public/" + file + (file.includes(".") ? "" : ".html"),
          });
        const headers = new Headers(await r.allHeaders());
        headers.set("cf-connecting-ip", "192.0.2.1");
        const res = await app.fetch(
          new Request(url, { method: r.method(), headers, body: r.postData() }),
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
      const user = JSON.stringify({ id: 1, first_name: "Nika" }),
        time = Math.floor(Date.now() / 1000);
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
      await p.goto(
        e.PUBLIC_URL + "/mini#tgWebAppData=" + encodeURIComponent(auth),
      );
      await p.locator(".grid section button").click();
      await p.locator("dialog button[type=submit]").click();
      const link = p.locator("dialog a");
      await link.waitFor();
      const path = await link.getAttribute("href");
      expect(path).toContain("/s/");
      const serviceId = (await e.DB.prepare(
        "SELECT id FROM subscriptions",
      ).first<{ id: string }>())!.id;
      expect((await links(e, serviceId))[0].status).toBe("pending_ip");
      await p.goto(path!);
      await p.locator("[data-qr]").first().click();
      await p.locator("dialog svg").waitFor();
      await p.locator("dialog button").click();
      await p.locator("form[data-link] button").click();
      await p.getByText("192.0.2.1").waitFor();
      expect(mock.clients).toHaveLength(1);
      expect(
        await p
          .locator("html")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      if (process.env.SCREENSHOTS) {
        mkdirSync(".local", { recursive: true });
        await p.screenshot({ path: ".local/portal.png", fullPage: true });
      }
      await p.evaluate(() => sessionStorage.clear());
      await p.goto(e.PUBLIC_URL + "/admin");
      await p.fill("[name=password]", e.ADMIN_PASSWORD);
      await p.click("[type=submit]");
      await p.locator("aside").waitFor();
      await p.selectOption("#lang", "en");
      await p.locator("aside").getByText("Plans", { exact: true }).click();
      await p.getByText("Add", { exact: true }).click();
      await p.fill("dialog [name=name]", "New bundle");
      await p.check("dialog [name=panel1]");
      await p.check("dialog [name=ids1]");
      await p.check("dialog [name=panel2]");
      await p.locator("dialog [name=ids2]").first().check();
      await p.locator("dialog button[type=submit]").click();
      await p.getByText("New bundle").waitFor();
      await Promise.allSettled(tasks);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  30000,
);
