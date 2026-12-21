import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const handoffScript = readFileSync("public/portal.js", "utf8").split("const pair =")[0];

function setup(fetch: (...args: any[]) => Promise<unknown>, active = false) {
  const message = { textContent: "" };
  const open = { href: "https://t.me/samplebot", hidden: true };
  const panel = {
    hidden: true,
    querySelector: (id: string) =>
      id === "[data-handoff-message]" ? message : id === "[data-handoff-open]" ? open : { addEventListener() {} },
  };
  const handlers: Record<string, (e: unknown) => Promise<void>> = {};
  const form = {
    action: "https://portal.example/s/abcdefghijk/access",
    addEventListener: (event: string, handler: (e: unknown) => Promise<void>) => (handlers[event] = handler),
  };
  const assign = vi.fn();
  const button = { value: "/renew", dataset: { handoffTitle: "تمدید اشتراک" }, setAttribute: vi.fn(), removeAttribute: vi.fn() };
  const click = () => handlers.submit({ submitter: button, preventDefault: vi.fn() });
  runInNewContext(handoffScript, {
    document: { hidden: false, documentElement: { lang: "fa" }, querySelector: (s: string) =>
      s === "#telegram-handoff" ? form : panel },
    navigator: { userActivation: { isActive: active } }, location: { assign },
    fetch, setTimeout, clearTimeout, AbortController, URLSearchParams,
  });
  return { click, button, message, open, assign, panel };
}

it("shows a usable Telegram link and clears the busy state when Android loses the gesture", async () => {
  const request = vi.fn(async () => ({ ok: true, json: async () => ({ delivered: true }) }));
  const ui = setup(request);
  await ui.click();
  expect(request.mock.calls).toHaveLength(1);
  expect(ui.message.textContent).toContain("تمدید اشتراک · گزینه‌ها در ربات آماده‌اند");
  expect(ui.open.hidden).toBe(false);
  expect(ui.assign).not.toHaveBeenCalled();
  expect(ui.button.removeAttribute).toHaveBeenCalledWith("aria-busy");
});

it("clears the indicator on failed transport without retrying or claiming delivery", async () => {
  const request = vi.fn(async () => { throw new Error("network"); });
  const ui = setup(request, true);
  await ui.click();
  expect(request.mock.calls).toHaveLength(1);
  expect(ui.message.textContent).toContain("ارسال تأیید نشد");
  expect(ui.open.hidden).toBe(false);
  expect(ui.assign).not.toHaveBeenCalled();
  expect(ui.button.removeAttribute).toHaveBeenCalledWith("aria-busy");
});

it("continues directly when the browser still allows navigation after confirmed delivery", async () => {
  const ui = setup(async () => ({ ok: true, json: async () => ({ delivered: true }) }), true);
  await ui.click();
  expect(ui.assign).toHaveBeenCalledWith("https://t.me/samplebot");
});

it("ends the waiting state at the deadline when the Telegram request hangs", async () => {
  vi.useFakeTimers();
  try {
    const ui = setup((_url: string, init: RequestInit) => new Promise((_ok, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
    }));
    const pending = ui.click();
    expect(ui.message.textContent).toContain("در حال ارسال درخواست");
    await vi.advanceTimersByTimeAsync(18000);
    await pending;
    expect(ui.message.textContent).toContain("ارسال تأیید نشد");
    expect(ui.button.removeAttribute).toHaveBeenCalledWith("aria-busy");
  } finally {
    vi.useRealTimers();
  }
});
