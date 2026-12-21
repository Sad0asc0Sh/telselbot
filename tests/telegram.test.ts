import { afterEach, expect, it, vi } from "vitest";
import { saveSettings } from "../src/config/settings-schema";
import { required, rows, run } from "../src/core";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { adminWrite } from "../src/services/admin";
import { setup, type Button } from "../src/telegram/api";
import { processUpdate } from "../src/telegram/bot";
import { commandAction, telegramAction } from "../src/telegram/commands";
import { env } from "./env";
import { panels, seed } from "./panels";

afterEach(() => vi.unstubAllGlobals());

function chat() {
  const e = env();
  const { calls, api } = panels();
  let update = 0;
  const menus = () =>
    calls
      .filter((x) => x.path.endsWith("/setChatMenuButton"))
      .map((x) => x.body);
  const last = () => calls.at(-1)!.body;
  const keyboard = (id = 1): Button[][] =>
    calls.findLast(
      (x) => x.body?.chat_id === id && x.body.reply_markup?.keyboard,
    )?.body.reply_markup.keyboard || [];
  const send = async (text: string, id = 1) => {
    await processUpdate(e, {
      update_id: ++update,
      message: { from: { id }, chat: { id }, text },
    });
    return last();
  };
  const tap = (part: string, id = 1) => {
    const key = keyboard(id)
      .flat()
      .find((b) => b.text.includes(part));
    expect(key, "missing keyboard button " + part).toBeDefined();
    return send(key!.text, id);
  };
  const click = async (data: string, id = 1) => {
    await processUpdate(e, {
      update_id: ++update,
      callback_query: {
        from: { id },
        id: String(update),
        data,
        message: { from: { id: 100 }, chat: { id }, message_id: 90 },
      },
    });
    return last();
  };
  return { e, api, calls, menus, send, tap, click, keyboard };
}

async function subscriptions() {
  const c = chat();
  await seed(c.e, false);
  await adjust(c.e, 1, 300, "balance");
  const buy = (key: string) =>
    checkout(c.e, 1, { plan: 1, method: "wallet", key });
  const first = await buy("first");
  const second = await buy("second");
  return { ...c, first, second };
}

it("preserves mixed case, hyphens and underscores in Telegram deep links", () => {
  const id = "_A-b_Cd-e0_12345";
  const bot = "samplebot";
  for (const action of ["renew", "support"] as const) {
    const link = new URL(telegramAction(bot, action, id)!.url);
    const data = action + ":" + id;
    const payload = link.searchParams.get("start");
    expect(payload).toBe(action + "_" + id);
    expect(commandAction("/start " + payload, bot)).toBe(data);
    expect(commandAction("/" + action + " " + id, bot)).toBe(data);
    expect(commandAction("/" + action + "@SampleBot  " + id, bot)).toBe(data);
    expect(commandAction("/" + action + "@OtherBot " + id, bot)).not.toBe(data);
    expect(commandAction("/start " + action + "_" + "a".repeat(65), bot)).toBe(
      "unavailable",
    );
  }
});

it("keeps links within Telegram limits and rejects malformed subscription IDs", () => {
  const id = "a".repeat(47);
  const link = telegramAction("samplebot", "support", id)!;
  expect(new URL(link.url).searchParams.get("start")).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  for (const invalid of ["", id + "x", "bad&start=admin", "a b", "bad:mode"])
    expect(telegramAction("samplebot", "renew", invalid)).toBeNull();
  expect(commandAction("/start services", "samplebot")).toBe("services");
});

it("opens only the requested subscription and waits for a payment callback", async () => {
  const { e, first, second, send, calls, click } = await subscriptions();
  const list = await send("/renew");
  expect(JSON.stringify(list.reply_markup)).toContain("renew:" + first.id);
  expect(JSON.stringify(list.reply_markup)).toContain("renew:" + second.id);
  for (const command of [
    "/start renew_" + first.id,
    "/start@SampleBot   renew_" + first.id,
    "/renew\t" + first.id,
  ]) {
    const before = calls.length;
    const card = await send(command);
    expect(
      calls.slice(before).filter((c) => c.path.endsWith("/sendMessage")),
    ).toHaveLength(1);
    expect(card.disable_notification).toBe(true);
    expect(card.text).toContain("تمدید");
    expect(card.text).toContain(first.id);
    expect(JSON.stringify(card)).not.toContain(second.id);
    expect(card.reply_markup.inline_keyboard[0][0].callback_data).toBe(
      "mode:" + first.id + ":incremental",
    );
  }
  const methods = await click("mode:" + first.id + ":full");
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(2);
  await click(methods.reply_markup.inline_keyboard[0][0].callback_data);
  expect(
    await required(e, "SELECT subscription_id FROM orders WHERE kind='renew'"),
  ).toEqual({ subscription_id: first.id });
});

it("carries the subscription into a new ticket only after the customer writes", async () => {
  const { e, second, send, click, calls } = await subscriptions();
  await click("ticket:0");
  const card = await send("/support " + second.id);
  expect(card.text).toContain("Plus");
  expect(card.text).toContain(second.id);
  expect(card.disable_notification).toBe(true);
  expect(await rows(e, "SELECT id FROM tickets")).toEqual([]);
  const create = card.reply_markup.inline_keyboard[0][0].callback_data;
  expect((await click(create)).text).toContain(second.id);
  await send("اتصال برقرار نمی‌شود");
  const { body } = await required<{ body: string }>(
    e,
    "SELECT body FROM ticket_messages",
  );
  expect(body).toContain(second.id);
  expect(body).toContain("اتصال برقرار نمی‌شود");
  expect(
    calls.findLast((c) => c.body?.chat_id === e.OWNER_ID)?.body.text,
  ).toContain(second.id);
  expect((await send("/start support")).text).not.toContain(second.id);
});

it("keeps the requested action when the customer must first join the channel", async () => {
  const { e, first, api, send, click } = await subscriptions();
  await saveSettings(e, {
    force_join_enabled: true,
    force_join_channel: "@store",
  });
  const upstream = api.getMockImplementation()!;
  let status = "left";
  api.mockImplementation((url, opts) =>
    url.endsWith("/getChatMember")
      ? Promise.resolve(Response.json({ ok: true, result: { status } }))
      : upstream(url, opts),
  );
  const join = await send("/start renew_" + first.id);
  expect(join.text).toContain("@store");
  expect(join.text).not.toContain("Plus");
  const resume = join.reply_markup.inline_keyboard[1][0].callback_data;
  expect((await click(resume)).text).toContain("@store");
  status = "member";
  expect((await click(resume)).text).toContain(first.id);
});

it("does not disclose a subscription or run arbitrary commands from a link", async () => {
  const { e, first, send, click } = await subscriptions();
  for (const action of ["renew", "support"]) {
    for (const id of [2, 99]) {
      const other = await send("/start " + action + "_" + first.id, id);
      expect(JSON.stringify(other)).not.toContain("Plus");
      expect(JSON.stringify(other)).not.toContain(first.id);
      expect(other.reply_markup.inline_keyboard[0][0].callback_data).toBe(
        "services",
      );
    }
  }
  expect((await click("ticket:0:" + first.id, 2)).text).not.toContain("Plus");
  expect(await rows(e, "SELECT * FROM events WHERE key='fsm:2'")).toEqual([]);
  await run(
    e,
    "UPDATE subscriptions SET status='deleted' WHERE id=?",
    first.id,
  );
  for (const payload of [
    "renew_" + first.id,
    "support_" + first.id,
    "renew_",
    "renew_bad:full",
    "pay:wallet:1",
    "constructor",
  ]) {
    const result = await send("/start " + payload);
    expect(JSON.stringify(result)).not.toMatch(
      /mode:|Plus|ورودی معتبر نیست|درخواست انجام نشد/,
    );
  }
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(2);
});

it("registers the customer default and separate owner and database admin Mini Apps", async () => {
  const { e, menus, send, keyboard, tap } = chat();
  await run(e, "INSERT INTO admins VALUES(7,'admin')");
  await setup(e);
  const user = {
    type: "web_app",
    text: "پنل من",
    web_app: { url: e.PUBLIC_URL + "/mini" },
  };
  const admin = {
    type: "web_app",
    text: "پنل مدیریت",
    web_app: { url: e.PUBLIC_URL + "/admin" },
  };
  expect(menus()).toEqual(
    expect.arrayContaining([
      { menu_button: user },
      { chat_id: 7, menu_button: admin },
      { chat_id: 99, menu_button: admin },
    ]),
  );
  await send("/start", 7);
  expect(menus().at(-1)).toEqual({ chat_id: 7, menu_button: admin });
  const management = await tap("مدیریت", 7);
  expect(management.reply_markup.inline_keyboard[0][0].web_app).toEqual(
    admin.web_app,
  );
  await run(e, "DELETE FROM admins WHERE telegram_id=7");
  expect((await tap("مدیریت", 7)).text).toContain("دسترسی مجاز نیست");
  expect(menus().at(-1)).toEqual({ chat_id: 7, menu_button: user });
  await send("/start", 7);
  expect(JSON.stringify(keyboard(7))).not.toContain("مدیریت");
});

it("navigates the store by actual reply labels and pays only via the checkout callback", async () => {
  const { e, calls, menus, send, tap, click, keyboard } = chat();
  await seed(e);
  await adjust(e, 1, 200, "seed");
  await saveSettings(e, { btn_buy: "انتخاب بسته", test_enabled: true });
  const start = await send("/start");
  expect(menus()[0]).toMatchObject({
    chat_id: 1,
    menu_button: { type: "web_app", web_app: { url: e.PUBLIC_URL + "/mini" } },
  });
  expect(start.reply_markup.inline_keyboard[0][0].web_app.url).toBe(
    e.PUBLIC_URL + "/mini",
  );
  expect(
    calls.find((x) => x.body.reply_markup?.keyboard)?.body.reply_markup,
  ).toMatchObject({ resize_keyboard: true, one_time_keyboard: false });
  expect(keyboard()[0]).toEqual([{ text: "🛒 انتخاب بسته", style: "primary" }]);
  expect(keyboard().flat()).toContainEqual({
    text: "🧪 تست رایگان",
    style: "success",
  });
  expect(JSON.stringify(keyboard())).not.toMatch(
    /web_app|callback_data|مدیریت/,
  );
  await tap("انتخاب بسته");
  await tap("cat");
  await tap("Plus");
  await tap("بازگشت");
  await tap("Plus");
  const payment = await tap("ادامه پرداخت");
  const wallet = payment.reply_markup.inline_keyboard[0][0];
  expect(wallet.callback_data).toMatch(/^pay:wallet:/);
  expect(await rows(e, "SELECT id FROM orders")).toEqual([]);
  await click(wallet.callback_data);
  expect(await required(e, "SELECT status,amount FROM orders")).toEqual({
    status: "fulfilled",
    amount: 100,
  });
  await tap("خانه");
  await tap("حساب کاربری");
  await tap("سرویس‌های من");
  const details = await tap("Plus");
  expect(JSON.stringify(details.reply_markup.inline_keyboard)).toContain(
    "copy_text",
  );
  expect(menus()).toHaveLength(1);
});

it("distinguishes identical plan names and never interprets raw callback strings as taps", async () => {
  const { e, send, tap, keyboard } = chat();
  await seed(e);
  await run(
    e,
    "INSERT INTO plans(category_id,name,price,volume_gb,duration_days) VALUES(1,'Plus',100,55,30)",
  );
  await send("/start");
  await tap("خرید");
  await tap("cat");
  const [first, second] = keyboard().flat();
  expect(second.text).not.toBe(first.text);
  expect((await send(second.text)).text).toContain("55 GB");
  await send("pay:wallet:4");
  await send("approve:abc");
  expect(await rows(e, "SELECT id FROM orders")).toEqual([]);
});

it("keeps menu taps out of text prompts and accepts real ticket messages", async () => {
  const { e, send, tap } = chat();
  await send("/start");
  const support = await tap("پشتیبانی");
  expect(support.reply_markup.one_time_keyboard).toBe(true);
  await tap("تیکت جدید");
  await tap("خانه");
  expect(await rows(e, "SELECT * FROM events WHERE key='fsm:1'")).toEqual([]);
  expect(await rows(e, "SELECT * FROM tickets")).toEqual([]);
  await tap("پشتیبانی");
  await tap("تیکت جدید");
  await send("اتصال برقرار نمی‌شود");
  expect(await rows(e, "SELECT body FROM ticket_messages")).toEqual([
    { body: "اتصال برقرار نمی‌شود" },
  ]);
});

it("honors store switches, refreshes the language, and keeps text entry for top-ups", async () => {
  const { e, send, tap, keyboard, menus } = chat();
  await saveSettings(e, {
    buy_enabled: false,
    miniapp_enabled: false,
    main_menu_columns: 1,
    card_number: "configured",
    btn_wallet: "اعتبار من",
  });
  await send("/start");
  expect(menus()[0].menu_button).toEqual({ type: "commands" });
  expect(keyboard().every((row) => row.length === 1)).toBe(true);
  expect(JSON.stringify(keyboard())).not.toMatch(/خرید|تست رایگان/);
  await tap("اعتبار من");
  await tap("شارژ");
  expect(
    (await send("۲۵۰۰")).reply_markup.inline_keyboard[0][0].callback_data,
  ).toMatch(/^pay:card:/);
  await tap("خانه");
  await saveSettings(e, { miniapp_enabled: true });
  await tap("زبان");
  await tap("English");
  expect(JSON.stringify(keyboard())).toContain("My Account");
  expect(menus().at(-1).menu_button.text).toBe("My panel");
  await tap("My Account");
  expect(JSON.stringify(keyboard())).toContain("My services");
});

it("keeps inline navigation available if Telegram rejects menu configuration", async () => {
  const { api, send, tap } = chat();
  const upstream = api.getMockImplementation()!;
  api.mockImplementation((url, opts) =>
    url.endsWith("/setChatMenuButton")
      ? Promise.resolve(Response.json({ ok: false }))
      : upstream(url, opts),
  );
  const response = await send("/start");
  expect(JSON.stringify(response.reply_markup.inline_keyboard)).toContain(
    "buy",
  );
  expect((await tap("خرید")).text).toContain("فعلاً طرحی");
});

it("updates the default on a settings change and leaves the owner's admin menu usable", async () => {
  const { e, send, menus, tap } = chat();
  await send("/start");
  await adminWrite(e, "settings", { miniapp_enabled: false });
  expect(menus().at(-1)).toEqual({ menu_button: { type: "commands" } });
  await tap("خرید");
  expect(menus().at(-1)).toEqual({
    chat_id: 1,
    menu_button: { type: "commands" },
  });
  await send("/start", 99);
  expect(menus().at(-1).menu_button.web_app.url).toBe(e.PUBLIC_URL + "/admin");
  await adminWrite(e, "settings", { miniapp_enabled: true });
  expect(menus().at(-1).menu_button.web_app.url).toBe(e.PUBLIC_URL + "/mini");
});

it("keeps the reply keyboard behind the membership check, including deep links", async () => {
  const { e, api, keyboard, send, click, tap } = chat();
  await saveSettings(e, {
    force_join_enabled: true,
    force_join_channel: "@store",
  });
  const upstream = api.getMockImplementation()!;
  let status = "left";
  api.mockImplementation((url, opts) =>
    url.endsWith("/getChatMember")
      ? Promise.resolve(Response.json({ ok: true, result: { status } }))
      : upstream(url, opts),
  );
  expect((await send("/start buy")).text).toContain("@store");
  expect(keyboard()).toHaveLength(0);
  status = "member";
  await click("home");
  expect(keyboard().flat()[0].text).toContain("خرید");
  status = "left";
  expect((await tap("خرید")).text).toContain("@store");
});

it("never submits a menu key as a receipt or a broadcast", async () => {
  const { e, send, click, tap } = chat();
  await saveSettings(e, { card_number: "configured" });
  await send("/start");
  await tap("کیف پول");
  await tap("شارژ");
  const methods = await send("۵۰۰۰");
  await click(methods.reply_markup.inline_keyboard[0][0].callback_data);
  expect(await required(e, "SELECT status FROM orders")).toEqual({
    status: "pending",
  });
  await tap("خانه");
  expect(await required(e, "SELECT status,receipt FROM orders")).toEqual({
    status: "pending",
    receipt: null,
  });
  await send("/start", 99);
  await click("adm:broadcast", 99);
  await tap("حساب کاربری", 99);
  await send("test", 99);
  expect(await rows(e, "SELECT * FROM broadcasts")).toEqual([]);
});

it("separates the short browser address from the VPN import URL and retires the old password button", async () => {
  const { e, click } = chat();
  await seed(e);
  await adjust(e, 1, 200, "seed");
  const { checkout } = await import("../src/payments");
  const order = await checkout(e, 1, { plan: 1, method: "wallet", key: "portal-tg" });
  e.PORTAL_PASSWORDS = "1";
  e.PORTAL_EDGE_ORIGIN = "https://portal.example:2096";
  const service = await click("service:" + order.id);
  const buttons = service.reply_markup.inline_keyboard.flat();
  expect(buttons).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: "کپی آدرس کوتاه پنل",
      copy_text: { text: expect.stringMatching(/^https:\/\/portal\.example:2096\/s\/[A-Za-z0-9_-]{11}$/) } }),
    expect.objectContaining({ text: "کپی لینک اتصال VPN", copy_text: { text: expect.stringContaining("?raw=1") } }),
  ]));
  expect(JSON.stringify(buttons)).not.toContain('"pw:');
  expect((await click("pw:" + order.id)).text).toContain("ورود با رمز حذف شد");
});

it("uses explicit commands for renewal and still accepts previously sent start links", async () => {
  const { e, send, calls } = chat();
  const { checkout } = await import("../src/payments");
  await seed(e);
  await adjust(e, 1, 200, "renew-fixture");
  const order = await checkout(e, 1, { plan: 1, method: "wallet", key: "renew-command" });
  const opts = (message: any) => (message.reply_markup?.inline_keyboard || [])
    .flat().map((item: Button) => item.callback_data).filter((item: string) => item?.startsWith("mode:"));
  const typed = await send("/renew " + order.id);
  expect(opts(typed)).toEqual(["incremental", "full", "carry"].map((mode) => "mode:" + order.id + ":" + mode));
  expect(opts(await send("/start renew_" + order.id))).toEqual(opts(typed));
  expect(opts(await send("/renew@samplebot   " + order.id))).toEqual(opts(typed));
  expect(opts(await send("/renew " + order.id, 2))).toEqual([]);
  const listed = await send("/renew");
  expect(listed.reply_markup.inline_keyboard.flat()).toEqual(expect.arrayContaining([
    expect.objectContaining({ callback_data: "renew:" + order.id }),
  ]));
  expect((await send("/renew bad:argument")).text).toContain("/renew");
  const count = calls.length;
  await send("/renew@anotherbot " + order.id);
  expect(calls.slice(count).filter((entry) => entry.path.endsWith("/sendMessage"))).toHaveLength(0);
});

it("refreshes only command menus once and does not reset the Telegram webhook", async () => {
  const { e, calls } = chat();
  const { syncCommandMenus } = await import("../src/telegram/api");
  await syncCommandMenus(e);
  await syncCommandMenus(e);
  const changes = calls.filter((x) => x.path.endsWith("/setMyCommands"));
  expect(changes).toHaveLength(3);
  for (const change of changes)
    expect(change.body.commands.map((x: { command: string }) => x.command)).toContain("renew");
  expect(calls.some((x) => x.path.endsWith("/setWebhook"))).toBe(false);
});
