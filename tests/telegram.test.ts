import { afterEach, expect, it, vi } from "vitest";
import { saveSettings } from "../src/config/settings-schema";
import { required, rows, run } from "../src/core";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { adminWrite } from "../src/services/admin";
import {
  btn,
  fitInlineButtons,
  INLINE_ONE_COL_MAX,
  inlineLabelWidth,
  setup,
  trimInlineLabel,
  type Button,
} from "../src/telegram/api";
import { processUpdate } from "../src/telegram/bot";
import { commandAction, telegramAction } from "../src/telegram/commands";
import { env } from "./env";
import { panels, seed } from "./panels";

afterEach(() => vi.unstubAllGlobals());

function chat() {
  const e = env();
  const { calls, api, vpn, clients } = panels();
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
  return { e, api, calls, vpn, clients, menus, send, tap, click, keyboard };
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

it("includes services and wallet in the inline main menu and ignores not-modified edit errors cleanly", async () => {
  const { e, api, calls, send, click } = chat();
  await seed(e);
  const start = await send("/start");
  const inlineCallbacks = start.reply_markup.inline_keyboard
    .flat()
    .map((b: Button) => b.callback_data);
  expect(inlineCallbacks).toEqual(
    expect.arrayContaining(["buy", "acct", "services", "wallet", "support", "language"]),
  );

  // Simulate Telegram returning "message is not modified" on editMessageText.
  const upstream = api.getMockImplementation()!;
  let editAttempts = 0;
  api.mockImplementation((url, opts) => {
    if (url.endsWith("/editMessageText")) {
      editAttempts++;
      return Promise.resolve(
        Response.json({
          ok: false,
          description: "Bad Request: message is not modified",
        }),
      );
    }
    return upstream(url, opts);
  });
  const before = calls.length;
  await click("home");
  // Must NOT retry with stripped HTML/copy buttons or fall through to sendMessage.
  expect(editAttempts).toBe(1);
  expect(
    calls.slice(before).filter((c) => c.path.endsWith("/sendMessage")),
  ).toHaveLength(0);
});

it("completes a one-user card purchase with an empty wallet and no Fail2ban status endpoint", async () => {
  const { e, click, send, api, vpn } = chat();
  await seed(e);
  await saveSettings(e, { card_number: "6037991122334455" });
  await run(e, "UPDATE plans SET user_limit=1,price=34000 WHERE id=1");
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
    input.endsWith("/server/fail2banStatus")
      ? new Response("", { status: 404 })
      : api(input, init),
  );
  const methods = await click("choose:1");
  const card = methods.reply_markup.inline_keyboard.flat()
    .find((b: Button) => b.callback_data?.startsWith("pay:card:"));
  const message = await click(card.callback_data);
  expect(message.text).toContain("۳۴٬۰۰۰");
  const order = await required<{ id: string; status: string }>(e, "SELECT id,status FROM orders WHERE method='card'");
  expect(order.status).toBe("pending");
  await send("ref-123");
  await click("approve:" + order.id, 99);
  expect(await required(e, "SELECT status FROM orders WHERE id=?", order.id)).toEqual({ status: "fulfilled" });
  expect(vpn()).toMatchObject({ limitIp: 1, limitHwid: 1 });
  expect(await required(e, "SELECT balance FROM users WHERE telegram_id=1")).toEqual({ balance: 0 });
});

it("validates discount codes interactively, keeps FSM on error, supports removal, and cancels pending card orders", async () => {
  const { e, send, click } = chat();
  await seed(e);
  await saveSettings(e, { card_number: "6037991122334455", card_holder: "Ali" });
  await run(
    e,
    "INSERT INTO discount_codes(code,percent,max_uses) VALUES('SAVE40',40,1)",
  );
  const planView = await click("plan:1");
  expect(planView.text).toContain("VPN + Smart DNS");
  expect(planView.text).not.toContain("قیمت به تومان");

  const methodView = await click("choose:1");
  expect(methodView.text).toContain("۱۰۰");
  const discCb = methodView.reply_markup.inline_keyboard
    .flat()
    .find((b: Button) => b.callback_data?.startsWith("discount:"))!.callback_data!;
  await click(discCb);

  // Invalid code keeps FSM alive so the user can retry immediately.
  const bad = await send("NOPE");
  expect(bad.text).toContain("تخفیف نامعتبر");
  const good = await send("save40");
  expect(good.text).toContain("SAVE40");
  expect(good.text).toContain("۶۰");

  // Pay via card -> pending order reserves SAVE40.
  const cardBtn = good.reply_markup.inline_keyboard
    .flat()
    .find((b: Button) => b.callback_data?.startsWith("pay:card:"))!.callback_data!;
  const cardMsg = await click(cardBtn);
  expect(cardMsg.text).toContain("۶۰");
  expect(cardMsg.text).toContain("۶۰۰");
  expect(
    await required(e, "SELECT uses FROM discount_codes WHERE code='SAVE40'"),
  ).toEqual({ uses: 1 });

  // Order appears in My Orders and explicit cancellation releases the discount code.
  const ordersList = await click("orders");
  const orderBtn = ordersList.reply_markup.inline_keyboard
    .flat()
    .find((b: Button) => b.callback_data?.startsWith("order:"))!.callback_data!;
  const orderCard = await click(orderBtn);
  const cancelBtn = orderCard.reply_markup.inline_keyboard
    .flat()
    .find((b: Button) => b.callback_data?.startsWith("cancelorder:"))!.callback_data!;
  const cancelled = await click(cancelBtn);
  expect(cancelled.text).toContain("سفارش لغو شد");
  expect(
    await required(e, "SELECT uses FROM discount_codes WHERE code='SAVE40'"),
  ).toEqual({ uses: 0 });
});

it("supports live inquiry with online status, individual configs, revoke access, toggle, history, and self-delete", async () => {
  const { e, api, vpn, click } = chat();
  await seed(e, true);
  await adjust(e, 1, 500, "seed");
  await saveSettings(e, { svc_show_delete: true });
  const order = await checkout(e, 1, { plan: 1, method: "wallet", key: "svc-ops" });
  const beforeSub = await required<{ sub_token: string }>(
    e,
    "SELECT sub_token FROM subscriptions WHERE id=?",
    order.id,
  );
  const upstream = api.getMockImplementation()!;
  api.mockImplementation((url, opts) => {
    if (url.endsWith("/clients/onlines"))
      return Promise.resolve(
        Response.json({ success: true, obj: [vpn().email] }),
      );
    return upstream(url, opts);
  });

  // Live inquiry shows shared quota and live online indicator.
  const inq = await click("inq:" + order.id);
  const inqJson = JSON.stringify(inq.reply_markup);
  expect(inqJson).toContain("حجم مشترک");
  expect(inqJson).toContain("آنلاین");

  // Individual configs & DNS endpoints view.
  const cfgs = await click("svclinks:" + order.id);
  expect(cfgs.text).toContain("vless://test@example.org:443#node");
  expect(cfgs.text).toContain("9.9.9.9");

  // Toggle disable then re-enable.
  await click("svctoggle:" + order.id + ":0");
  expect(vpn().enable).toBe(false);
  await click("svctoggle:" + order.id + ":1");
  expect(vpn().enable).toBe(true);

  // Revoke credentials rotates sub_token and 3X-UI subId/UUID.
  const oldSubId = vpn().subId;
  const oldUuid = vpn().id;
  await click("svccut:" + order.id);
  await click("svccutok:" + order.id);
  const afterSub = await required<{ sub_token: string }>(
    e,
    "SELECT sub_token FROM subscriptions WHERE id=?",
    order.id,
  );
  expect(afterSub.sub_token).not.toBe(beforeSub.sub_token);
  expect(vpn().subId).not.toBe(oldSubId);
  expect(vpn().id).not.toBe(oldUuid);

  // Service history displays purchase order.
  const hist = await click("svchist:" + order.id);
  expect(hist.text).toContain("۱۰۰");

  // Self-delete removes subscription cleanly.
  await click("userdel:" + order.id);
  await click("userdelok:" + order.id);
  expect(
    await required(e, "SELECT status FROM subscriptions WHERE id=?", order.id),
  ).toEqual({ status: "deleted" });
});

it("notifies wallet top-up approval with a checkmark and lets users reply to existing tickets when new tickets are disabled", async () => {
  const { e, calls, send, click } = chat();
  await saveSettings(e, { card_number: "6037991122334455" });
  await click("topup");
  // Below minimum keeps FSM alive; comma-formatted Persian digits work on retry.
  const low = await send("500");
  expect(low.text).toContain("حداقل شارژ");
  const methods = await send("۵۰٬۰۰۰");
  const cardBtn = methods.reply_markup.inline_keyboard[0][0].callback_data;
  await click(cardBtn);
  await send("ref-123");
  const { id: topupId } = await required<{ id: string }>(
    e,
    "SELECT id FROM orders WHERE kind='topup'",
  );
  await adminWrite(e, "approve", { id: topupId });
  const topupNotice = calls.findLast(
    (c) => c.path.endsWith("/sendMessage") && c.body.chat_id === 1,
  )?.body;
  expect(topupNotice.text).toContain("✅");
  expect(topupNotice.text).not.toContain("⏳");
  expect(topupNotice.text).toContain("۵۰٬۰۰۰");

  // Open ticket, then disable new tickets, and verify reply still succeeds.
  await click("ticket:0");
  await send("initial message");
  await saveSettings(e, { support_ticket_new_enabled: false });
  await click("ticket:1");
  await send("follow-up reply");
  const msgs = await rows<{ body: string }>(
    e,
    "SELECT body FROM ticket_messages WHERE ticket_id=1 ORDER BY id",
  );
  expect(msgs.map((m) => m.body)).toEqual(["initial message", "follow-up reply"]);
});

it("supports admin user search, clickable select settings, and 2-step broadcast confirmation", async () => {
  const { e, send, click } = chat();
  await seed(e);
  await click("adm:usrsearch", 99);
  const found = await send("Ali", 99);
  expect(JSON.stringify(found.reply_markup)).toContain("usr:1");

  // Enum setting renders clickable choices and saves on tap.
  const { fields } = await import("../src/config/settings-schema");
  const idx = fields.findIndex((f) => f.key === "delivery_style");
  const picker = await click("set:" + idx, 99);
  expect(JSON.stringify(picker.reply_markup)).toContain(`setval:${idx}:compact`);
  await click(`setval:${idx}:compact`, 99);
  const { settings } = await import("../src/config/settings-schema");
  expect((await settings(e, true)).delivery_style).toBe("compact");

  // Broadcast requires explicit confirmation step.
  await click("adm:broadcast", 99);
  const preview = await send("Hello everyone!", 99);
  expect(JSON.stringify(preview.reply_markup)).toContain("bcastok");
  expect(await rows(e, "SELECT * FROM broadcasts")).toEqual([]);
  await click("bcastok", 99);
  expect(await rows(e, "SELECT body FROM broadcasts")).toEqual([
    { body: "Hello everyone!" },
  ]);
});

it("measures grapheme widths, trims cleanly, and expands only overflowing inline rows", () => {
  // ZWNJ contributes zero width; emoji contributes 2 units.
  expect(inlineLabelWidth("سرویس\u200cهای")).toBe(inlineLabelWidth("سرویسهای"));
  expect(inlineLabelWidth("🛒")).toBe(2);
  expect(inlineLabelWidth("🛒 A")).toBe(3.6);

  // Leading numbering is preserved and emoji surrogate pairs are never split.
  const longWithEmoji = "✅ ۱. " + "سرویس ویژه پرسرعت ".repeat(4) + "🚀🔥";
  const trimmed = trimInlineLabel(longWithEmoji, 20);
  expect(trimmed.startsWith("✅ ۱.")).toBe(true);
  expect(trimmed.endsWith("…")).toBe(true);
  expect(inlineLabelWidth(trimmed)).toBeLessThanOrEqual(20);
  expect(() => encodeURIComponent(trimmed)).not.toThrow();

  // Short 2-column rows stay 2-column; overflowing 2-column rows expand to 1-column.
  const fitted = fitInlineButtons([
    [btn("🌐 لینک اشتراک", "a"), btn("🔄 تمدید", "b")],
    [
      btn("🚫 قطع دسترسی و لینک جدید", "c"),
      btn("🔴 غیرفعال‌سازی", "d"),
    ],
    [btn("یک دکمه تک", "e")],
  ]);
  expect(fitted).toHaveLength(4);
  expect(fitted[0]).toHaveLength(2);
  expect(fitted[1]).toHaveLength(1);
  expect(fitted[1][0].callback_data).toBe("c");
  expect(fitted[2]).toHaveLength(1);
  expect(fitted[2][0].callback_data).toBe("d");
  expect(fitted[3]).toHaveLength(1);
});

it("renders full inline plan catalogs when split or classic labels overflow while preserving reply keyboards", async () => {
  const { e, send, tap, click, keyboard } = chat();
  await seed(e);
  await saveSettings(e, { buy_product_layout: "split" });

  // Short plan names in split mode remain 2-column inline buttons with no duplicated catalog.
  const shortInline = await click("cat:1");
  const shortRows: Button[][] = shortInline.reply_markup.inline_keyboard;
  expect(shortRows[0]).toHaveLength(2);
  expect(shortRows[0][0].text).toContain("Plus");
  expect(shortInline.text).not.toContain("<b>1.</b>");
  expect(shortInline.text).not.toContain("<b>۱.</b>");

  // Seed plans matching the screenshot (long Persian labels + user_limit = 1).
  await run(e, "DELETE FROM plan_targets");
  await run(e, "DELETE FROM plans");
  const screenshotPlans = [
    ["یک ماهه (20 گیگ|1 کاربره)", 340000, 20],
    ["یک ماهه (50 گیگ|1 کاربره)", 650000, 50],
    ["یک ماهه(100 گیگ|1 کاربره)", 799000, 100],
  ] as const;
  for (const [name, price, vol] of screenshotPlans) {
    const info = await e.DB.prepare(
      "INSERT INTO plans(category_id,name,price,volume_gb,duration_days,user_limit) VALUES(1,?,?,?,30,1) RETURNING id",
    )
      .bind(name, price, vol)
      .first<{ id: number }>();
    await run(
      e,
      "INSERT INTO plan_targets(plan_id,panel_id,inbound_ids) VALUES(?,2,'[2]')",
      info!.id,
    );
  }

  // Inline split catalog lists full names, limits, and prices in message body with 1 full-width button per plan.
  const inlineCat = await click("cat:1");
  const inlineRows: Button[][] = inlineCat.reply_markup.inline_keyboard;
  for (const [name, price] of screenshotPlans) {
    expect(inlineCat.text).toContain(name);
    expect(inlineCat.text).toContain(price.toLocaleString("fa"));
  }
  expect(inlineCat.text).toContain("👥 1");
  const planRows = inlineRows.slice(0, 3);
  expect(planRows.every((r) => r.length === 1)).toBe(true);
  for (let i = 0; i < screenshotPlans.length; i++) {
    expect(planRows[i][0].text).toContain(screenshotPlans[i][0]);
    expect(planRows[i][0].text).not.toContain("…");
  }
  for (const b of inlineRows.flat()) {
    expect(inlineLabelWidth(b.text)).toBeLessThanOrEqual(INLINE_ONE_COL_MAX);
  }

  // Bottom reply keyboard navigation keeps the 2-column split layout untouched.
  await send("/start");
  await tap("خرید");
  await tap("cat");
  const kb = keyboard();
  expect(kb[0]).toHaveLength(2);
  expect(kb[0][0].text).toContain(screenshotPlans[0][0]);
  expect(kb[0][1].text).toContain(screenshotPlans[0][1].toLocaleString("fa"));

  // Classic mode with a long plan name + price (> 38 units) uses the numbered catalog inline,
  // and ultra-long names (60+ chars) show unabbreviated in message text while button is trimmed.
  await saveSettings(e, { buy_product_layout: "classic" });
  const ultraLong =
    "سرویس ویژه یک ماهه پرسرعت مخصوص گیم و استریم با پشتیبانی شبانه روزی";
  expect(ultraLong.length).toBeGreaterThan(60);
  const ultra = await e.DB.prepare(
    "INSERT INTO plans(category_id,name,price,volume_gb,duration_days,user_limit) VALUES(1,?,990000,200,30,1) RETURNING id",
  )
    .bind(ultraLong)
    .first<{ id: number }>();
  await run(
    e,
    "INSERT INTO plan_targets(plan_id,panel_id,inbound_ids) VALUES(?,2,'[2]')",
    ultra!.id,
  );
  const classicInline = await click("cat:1");
  expect(classicInline.text).toContain(ultraLong);
  const ultraBtn = classicInline.reply_markup.inline_keyboard
    .flat()
    .find((b: Button) => b.callback_data === "plan:" + ultra!.id)!;
  expect(ultraBtn.text).toContain("…");
  expect(inlineLabelWidth(ultraBtn.text)).toBeLessThanOrEqual(
    INLINE_ONE_COL_MAX,
  );
});

it("expands overflowing service card rows and combines wide live inquiry pairs into full-width rows", async () => {
  const { e, click } = chat();
  await seed(e, true);
  const longPlanName = "یک ماهه (100 گیگ|1 کاربره) ویژه";
  await run(
    e,
    "UPDATE plans SET name=? WHERE id=1",
    longPlanName,
  );
  await adjust(e, 1, 500, "seed");
  const order = await checkout(e, 1, {
    plan: 1,
    method: "wallet",
    key: "wide-card",
  });

  // Service card keeps short 2-column rows side-by-side and expands overflowing rows.
  const card = await click("service:" + order.id);
  const cardRows: Button[][] = card.reply_markup.inline_keyboard;
  const topRow = cardRows.find((r) =>
    r.some((b) => b.text.includes("لینک اشتراک")),
  )!;
  expect(topRow).toHaveLength(2);
  const cutRow = cardRows.find((r) =>
    r.some((b) => b.text.includes("قطع دسترسی و لینک جدید")),
  )!;
  expect(cutRow).toHaveLength(1);
  const reportRow = cardRows.find((r) =>
    r.some((b) => b.text.includes("گزارش اختلال / پشتیبانی")),
  )!;
  expect(reportRow).toHaveLength(1);

  // Live inquiry combines the overflowing plan row into a single full-width button.
  const inq = await click("inq:" + order.id);
  const inqRows: Button[][] = inq.reply_markup.inline_keyboard;
  const planRow = inqRows.find((r) =>
    r.some((b) => b.text.includes(longPlanName)),
  )!;
  expect(planRow).toHaveLength(1);
  expect(planRow[0].text).toContain(longPlanName);
  expect(planRow[0].text).toContain("طرح");
});
