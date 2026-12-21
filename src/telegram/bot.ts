import {
  audit,
  base,
  check,
  DAY,
  field,
  getKV,
  integer,
  one,
  Problem,
  putKV,
  required,
  rows,
  run,
  subscriptionUrls,
  user,
  type Env,
  type User,
  type Plan,
} from "../core";
import { isAdmin } from "../auth";
import {
  fields,
  schema,
  settings,
  on,
  type Settings,
} from "../config/settings-schema";
import { dict, locale } from "../i18n";
import { getOrder, type Order } from "../financial";
import {
  checkout,
  paymentMethods,
  receipt,
  summary,
  type Intent,
} from "../payments";
import { links, notifyOrder, service } from "../payments/fulfill";
import { adminWrite } from "../services/admin";
import { restoreTelegram, sendBackup } from "../services/backup";
import { ticket, messages, setTicketStatus } from "../services/tickets";
import { options } from "../providers";
import { sharedUsage, usage } from "../portal";
import { metered } from "../services/quota";
import { issuePortalLink, portalPasswordEnabled, shortPortal } from "../services/portal-access";
import { approvePair, inspectPair } from "../services/portal-pair";
import { GiB } from "../providers/threexui";
import { GB } from "../providers/dn3ui";
import {
  formatCardNumber,
  progressBar,
  toJalali,
} from "../utils/jalali";
import {
  btn,
  copyBtn,
  escHtml,
  joined,
  send,
  setMenuButton,
  telegram,
  urlBtn,
  type Button,
} from "./api";
import {
  canNavigate,
  keyboardAction,
  mainButtons,
  showKeyboard,
} from "./keyboard";

interface Person {
  id: number;
  first_name?: string;
  username?: string;
}
interface Message {
  message_id?: number;
  from: Person;
  chat: { id: number; type?: string };
  text?: string;
  photo?: { file_id: string }[];
  caption?: string;
  document?: { file_id: string; mime_type?: string };
}
export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: { from: Person; id: string; data: string; message: Message };
}
type State = { action: string; intent?: Intent; value?: string };
type Item = { id: number; name: string };
const digits = (s: string) =>
  s.replace(/[۰-۹٠-٩]/g, (c) => String(c.charCodeAt(0) & 15));
const DIV = "┄┄┄┄┄┄┄┄┄┄┄┄┄┄";
const FLAGS: Record<string, string> = {
  fa: "🇮🇷",
  en: "🇬🇧",
  tr: "🇹🇷",
  ar: "🇸🇦",
  ru: "🇷🇺",
  de: "🇩🇪",
  fr: "🇫🇷",
  es: "🇪🇸",
  it: "🇮🇹",
  pt: "🇵🇹",
  zh: "🇨🇳",
  ja: "🇯🇵",
  ko: "🇰🇷",
  nl: "🇳🇱",
  pl: "🇵🇱",
  uk: "🇺🇦",
};
const statusDot = (s: string) =>
  ["active", "fulfilled", "healthy", "open", "approved"].includes(s)
    ? "🟢"
    : ["pending", "pending_ip", "review", "processing", "throttled", "onHold"].includes(s)
      ? "🟡"
      : "🔴";

export async function processUpdate(e: Env, update: Update) {
  const cb = update.callback_query,
    m = cb?.message || update.message,
    who = cb?.from || m?.from;
  if (
    !m ||
    !who ||
    m.chat.id !== who.id ||
    !Number.isSafeInteger(update.update_id)
  )
    return;
  const key = "tg:" + update.update_id;
  if (await getKV(e, key)) return;
  if (
    !(await run(
      e,
      "INSERT OR IGNORE INTO events(key,expires_at) VALUES(?,?)",
      key,
      Date.now() + 2 * DAY,
    ))
  )
    return;
  const ack = cb
    ? telegram(e, "answerCallbackQuery", { callback_query_id: cb.id }).catch(
        () => undefined,
      )
    : Promise.resolve();
  let t = dict("fa");
  try {
    const [u, s, admin] = await Promise.all([
      user(e, who.id, who.first_name || who.username || String(who.id)),
      settings(e),
      isAdmin(e, who.id),
      ack,
      putKV(e, key, 1, DAY / 1000),
    ]);
    const l = await locale(e, u.lang);
    t = l.t;
    if (!admin && !(await joined(e, s, who.id))) {
      const ch = s.force_join_channel;
      await send(
        e,
        who.id,
        `📢 <b>${escHtml(t.join)}</b>\n${DIV}\n${escHtml(ch)}`,
        [
          [urlBtn("📢 " + ch, "https://t.me/" + ch.slice(1), "primary")],
          [btn("✅ " + t.check, "home", "success")],
        ],
        undefined,
        { parse_mode: "HTML" },
      );
      return;
    }
    await handle(e, u, update, s, t, admin, who);
  } catch (err) {
    await send(
      e,
      who.id,
      `⚠️ ${escHtml(t[err instanceof Problem ? err.code : "error"] || t.error)}`,
      [[btn("🏠 " + t.home, "home")]],
      undefined,
      { parse_mode: "HTML" },
    ).catch(() => undefined);
  }
}

async function handle(
  e: Env,
  u: User,
  update: Update,
  s: Settings,
  t: Settings,
  admin: boolean,
  who: Person,
) {
  const uid = u.telegram_id,
    cb = update.callback_query,
    m = update.message,
    text = m?.text?.trim() || "",
    fsm = "fsm:" + uid,
    editId = cb?.message?.photo ? undefined : cb?.message?.message_id;
  const key = "telegram:" + update.update_id;
  const isFa = u.lang === "fa";
  const fmtDate = (ms: number, withTime = false) =>
    isFa ? toJalali(ms, withTime) : new Date(ms).toLocaleDateString(u.lang);
  const tapped =
    text && !text.startsWith("/")
      ? await keyboardAction(e, uid, text)
      : undefined;
  let data = cb?.data || tapped || "";
  if (text.startsWith("/")) {
    const [command, arg] = text.split(" ");
    data =
      command === "/start" && /^pair_[A-Za-z0-9_-]{24}$/.test(arg || "")
        ? "pairInfo:" + arg!.slice(5)
        : command === "/start" && arg?.startsWith("renew_")
        ? "renew:" + arg.slice(6)
        : command === "/start" && arg
          ? (
              {
                support: "support",
                buy: "buy",
                services: "services",
                wallet: "wallet",
                trial: "trial",
                language: "language",
                acct: "acct",
              } as Record<string, string>
            )[arg] || "home"
          : (
              {
                "/admin": "admin",
                "/buy": "buy",
                "/services": "services",
                "/language": "language",
                "/wallet": "wallet",
                "/support": "support",
                "/backup": "backup",
                "/restore": "restore",
                "/account": "acct",
              } as Record<string, string>
            )[command] || "home";
  }
  const [action, a, b] = data.split(":");
  const start = /^\/start(?:\s|$)/.test(text);
  const syncMenu = (labels: Settings) =>
    setMenuButton(e, s, labels, { id: uid, admin, force: start }).catch(
      () => undefined,
    );
  if (action !== "language" || !a) await syncMenu(t);
  // Leaving a prompt must never turn a button label or the next message
  // into a receipt, a ticket, or an administrator's broadcast.
  if (data && !["pay", "discount", "noop"].includes(action))
    await run(e, "DELETE FROM events WHERE key=?", fsm);
  const showMainKeyboard = (message: string, onlyIfChanged = false) =>
    showKeyboard(e, uid, message, mainButtons(s, t, admin).keyboard, {
      onlyIfChanged,
    });
  if (start || (action === "home" && !tapped))
    await showMainKeyboard(escHtml(t.keyboardHint), !!cb).catch(() => undefined);
  const home = [btn("🏠 " + t.home, "home")];
  const backTo = (target: string, label = t.back) => [
    btn("⬅️ " + label, target),
  ];
  const say = (
    message: string,
    buttons: Button[][] = [],
    opts: {
      protect_content?: boolean;
      fresh?: boolean;
      nav?: Button[];
      inline?: boolean;
    } = {},
  ) => {
    const nav = opts.nav || home;
    const rows = [...buttons, nav];
    if (tapped && !opts.inline && canNavigate(rows)) {
      if (nav !== home) rows[rows.length - 1] = [...nav, ...home];
      return showKeyboard(e, uid, message, rows, { step: true });
    }
    return send(
      e,
      uid,
      message,
      rows,
      undefined,
      {
        parse_mode: "HTML",
        protect_content: opts.protect_content,
        edit: opts.fresh ? undefined : editId,
      },
    );
  };
  const state = async (
    st: State,
    prompt: string,
    buttons: Button[][] = [],
    opts: { protect_content?: boolean; fresh?: boolean; nav?: Button[] } = {},
  ) => {
    await Promise.all([
      putKV(e, fsm + ":" + key, st, 900),
      run(
        e,
        "INSERT OR REPLACE INTO events(key,expires_at,count,payload) VALUES(?,?,?,?)",
        fsm,
        Date.now() + 900000,
        update.update_id,
        JSON.stringify(st),
      ),
    ]);
    return say(prompt, buttons, { ...opts, inline: true });
  };
  const web = (url: string, label: string): Button => ({
    text: label,
    web_app: { url: base(e) + url },
  });
  const adminWeb = [web("/admin", "🌐 " + t.admin)];
  const perform = async (k: string, d: Record<string, unknown>) => {
    check(admin, "auth");
    const result = await adminWrite(e, k, d);
    await audit(e, String(uid), k);
    const label =
      result && typeof result === "object" && "status" in result
        ? t[String(result.status)] || t.saved
        : t.saved;
    return say(`✅ <b>${escHtml(label)}</b>`, [adminWeb, backTo("admin", t.admin)]);
  };
  const methodLabel = (mt: string) =>
    mt === "wallet"
      ? "👛 " + t.debit
      : mt === "card"
        ? "💳 " + t.card
        : "🌐 " + t.gateway;
  const renderCardPayment = async (o: Order) => {
    const result = await summary(e, o, s);
    const rawNum =
      ("card_raw" in result && result.card_raw) ||
      s.card_number.replace(/\D/g, "");
    const prettyNum =
      ("card_number" in result && result.card_number) ||
      formatCardNumber(s.card_number);
    const bank = ("card_bank" in result && result.card_bank) || s.card_bank_name;
    const holder =
      ("card_holder" in result && result.card_holder) || s.card_holder;
    const note = ("card_note" in result && result.card_note) || s.after_buy_text;
    const toman = o.amount.toLocaleString(u.lang);
    const rial = (o.amount * 10).toLocaleString(u.lang);
    const pretty = s.c2c_message_style !== "classic";
    const lines = pretty
      ? [
          `💳 <b>${isFa ? "اطلاعات واریز" : "Bank transfer details"}</b>`,
          DIV,
          ...(on(s, "c2c_show_bank") && bank
            ? [`🏦 ${escHtml(t.card_bank_name || (isFa ? "بانک" : "Bank"))}: <b>${escHtml(bank)}</b>`]
            : []),
          ...(holder
            ? [`👤 ${isFa ? "به نام" : "Holder"}: <b>${escHtml(holder)}</b>`]
            : []),
          ...(prettyNum
            ? [`💳 ${isFa ? "شماره کارت" : "Card"}:`, `<code>${escHtml(prettyNum)}</code>`]
            : []),
          DIV,
          `💰 <b>${escHtml(t.finalPayable)}</b>`,
          `▫️ ${escHtml(t.toman)}: <code>${toman}</code>`,
          `▫️ ${escHtml(t.rial)}: <code>${rial}</code>`,
          DIV,
          ...(note ? [escHtml(note), ""] : []),
          `👇 ${escHtml(t.receipt)}`,
        ]
      : [
          `💳 <b>${escHtml(t.card)}</b>`,
          `${toman} ${escHtml(t.toman)} (${rial} ${escHtml(t.rial)})`,
          ...(prettyNum ? [`<code>${escHtml(prettyNum)}</code>`] : []),
          ...(holder ? [escHtml(holder)] : []),
          ...(note ? [escHtml(note)] : []),
          escHtml(t.receipt),
        ];
    const buttons: Button[][] = [];
    if (rawNum) buttons.push([copyBtn("📋 " + t.copyCard, rawNum, "primary")]);
    buttons.push([
      copyBtn("📋 " + t.copyToman, String(o.amount)),
      copyBtn("📋 " + t.copyRial, String(o.amount * 10)),
    ]);
    if (on(s, "c2c_copy_holder") && holder)
      buttons.push([copyBtn("📋 " + t.copyHolder, holder)]);
    return state(
      { action: "receipt", value: o.id },
      lines.join("\n"),
      buttons,
      {
        protect_content: on(s, "c2c_protect_card"),
        fresh: on(s, "c2c_protect_card"),
        nav: [btn("❌ " + t.cancel, "home", "danger")],
      },
    );
  };
  const pay = async (intent: Intent) => {
    const o = await checkout(e, uid, intent);
    if (["failed", "fulfilled"].includes(o.status)) return notifyOrder(e, o);
    if (o.method === "card") return renderCardPayment(o);
    const result = await summary(e, o, s);
    return say(
      `🌐 <b>${escHtml(t.gateway)}</b>\n${DIV}\n💰 ${escHtml(t.finalPayable)}: <b>${o.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>\n🆔 <code>${escHtml(o.id)}</code>`,
      result.checkout_url
        ? [[urlBtn("💳 " + t.pay, result.checkout_url, "primary")]]
        : [],
    );
  };
  const topupMethods = async () => {
    if (!on(s, "wallet_enabled")) return [];
    return (await paymentMethods(e, s)).filter((mt) => mt !== "wallet");
  };
  const methods = async (i: Intent) => {
    const topup = i.amount !== undefined;
    const available = topup ? await topupMethods() : await paymentMethods(e, s);
    if (!available.length)
      return say(`⚠️ ${escHtml(t[topup ? "topupUnavailable" : "paymentUnavailable"])}`);
    const checkoutId = i.key.split(":").at(-1);
    const buttons: Button[][] = available.map((mt) => [
      btn(
        methodLabel(mt),
        "pay:" + mt + ":" + checkoutId,
        mt === "wallet" ? "success" : "primary",
      ),
    ]);
    if (i.plan || i.subscription)
      buttons.push([
        btn(
          "🎟 " + t.discount + (i.discount ? " · " + i.discount : ""),
          "discount:" + checkoutId,
        ),
      ]);
    const header = [
      `💳 <b>${escHtml(t.pay)}</b>`,
      DIV,
      ...(i.amount !== undefined
        ? [`💰 ${escHtml(t.amount)}: <b>${i.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`]
        : []),
      `👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      ...(i.discount
        ? [`🎟 ${escHtml(t.discount)}: <code>${escHtml(i.discount)}</code>`]
        : []),
      "",
      isFa ? "لطفاً روش پرداخت را انتخاب کنید:" : "Choose a payment method:",
    ].join("\n");
    return state({ action: "methods", intent: i }, header, buttons, {
      nav: [btn("❌ " + t.cancel, "home", "danger")],
    });
  };
  const current = async () => {
    const row = await one<{ count: number; payload: string }>(
      e,
      "SELECT count,payload FROM events WHERE key=? AND expires_at>?",
      fsm,
      Date.now(),
    );
    if (!row) return null;
    const st =
      (await getKV<State>(e, fsm + ":telegram:" + row.count)) ??
      (JSON.parse(row.payload) as State);
    if (!data)
      check(
        await run(
          e,
          "DELETE FROM events WHERE key=? AND count=?",
          fsm,
          row.count,
        ),
        "timeout",
      );
    return st;
  };

  if (!data) {
    const st = await current();
    if (!st) return showMainKeyboard(escHtml(t.keyboardHint));
    const v = st.value || "";
    if (st.action === "receipt") {
      const fileId = m?.photo?.at(-1)?.file_id || m?.document?.file_id;
      check(text || fileId);
      await receipt(e, uid, v, text || m?.caption || "", fileId);
      return say(
        `✅ <b>${escHtml(t.review)}</b>\n🆔 <code>${escHtml(v)}</code>`,
        [[btn("📦 " + t.services, "services")]],
      );
    }
    if (st.action === "discount" && st.intent)
      return methods({ ...st.intent, discount: field(text, 40) });
    if (st.action === "topup") {
      if (!(await topupMethods()).length) return say(t.topupUnavailable);
      return methods({
        amount: integer(digits(text), +s.min_amount_wallet_topup),
        method: "card",
        key,
      });
    }
    if (st.action === "ticket") {
      check(on(s, "support_ticket_new_enabled"));
      const out = await ticket(e, uid, Number(v), text);
      return say(
        `✅ <b>${escHtml(t.saved)}</b> · <code>#${out.id}</code>`,
        [[btn("📂 #" + out.id, "ticket:" + out.id)]],
      );
    }
    check(admin, "auth");
    if (st.action === "setting") {
      const f = fields.find((x) => x.key === v);
      check(f && f.type !== "secret");
      const value = f.type === "number" ? digits(text) : text;
      return perform("settings", { [v]: value === "-" ? "" : value });
    }
    if (st.action === "adjust")
      return perform("adjust", { telegram_id: v, delta: digits(text), key });
    if (st.action === "msg")
      return perform("message", { telegram_id: v, body: text });
    if (st.action === "broadcast") return perform("broadcast", { body: text });
    if (st.action === "category") return perform("categories", { name: text });
    if (st.action === "reply") return perform("reply", { id: v, body: text });
    if (st.action === "restore") {
      check(String(uid) === e.OWNER_ID && m?.document?.file_id, "auth");
      await restoreTelegram(e, integer(v, 0), m.document.file_id);
      return say(`✅ <b>${escHtml(t.saved)}</b>`, [backTo("admin", t.admin)]);
    }
    return say(t.timeout);
  }

  if (action === "noop") return;

  if (action === "home") {
    const greeting = [
      `👋 <b>${escHtml(s.store_name)}</b>`,
      DIV,
      escHtml(s.welcome_text || t.welcomeSub || t.welcome),
    ].join("\n");
    if (tapped) return showMainKeyboard(greeting);
    const { inline } = mainButtons(s, t, admin);
    if (on(s, "miniapp_enabled"))
      inline.unshift([web("/mini", "✨ " + t.mini)]);
    return send(e, uid, greeting, inline, undefined, {
      parse_mode: "HTML",
      edit: editId,
    });
  }

  if (action === "acct") {
    const counts = await required<{ subs: number; orders: number }>(
      e,
      `SELECT (SELECT COUNT(*) FROM subscriptions WHERE telegram_id=? AND status IN ('active','pending_ip')) AS subs,
              (SELECT COUNT(*) FROM orders WHERE telegram_id=? AND status='fulfilled') AS orders`,
      uid,
      uid,
    );
    const lines = [
      `🧾 <b>${escHtml(t.accountHub)}</b>`,
      DIV,
      `🆔 ${escHtml(t.telegramId)}: <code>${uid}</code>`,
      ...(who.username
        ? [`👤 @${escHtml(who.username)}`]
        : [`👤 ${escHtml(u.name)}`]),
      ...(on(s, "wallet_enabled")
        ? [`👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`]
        : []),
      `📦 ${escHtml(t.activeServicesCount)}: <b>${counts.subs}</b> · ${escHtml(t.ordersCount)}: <b>${counts.orders}</b>`,
    ];
    return say(lines.join("\n"), [
      [btn("📦 " + t.services, "services", "primary")],
      ...(on(s, "wallet_enabled")
        ? [[btn("👛 " + (s.btn_wallet || t.wallet), "wallet"), btn("➕ " + t.topup, "topup", "success")]]
        : []),
      [btn("📞 " + t.support, "support"), btn("🌐 " + t.language, "language")],
    ]);
  }

  if (action === "language") {
    const l = await locale(e, u.lang);
    if (a) {
      check(l.languages.some((x) => x.code === a));
      await run(e, "UPDATE users SET lang=? WHERE telegram_id=?", a, uid);
      const next = (await locale(e, a)).t;
      await syncMenu(next);
      return showKeyboard(
        e,
        uid,
        `✅ <b>${escHtml(next.saved)}</b>`,
        mainButtons(s, next, admin).keyboard,
      );
    }
    const grid: Button[][] = [];
    for (let i = 0; i < l.languages.length; i += 2) {
      const row: Button[] = [];
      for (const x of l.languages.slice(i, i + 2)) {
        const mark = x.code === u.lang ? "✅ " : "";
        row.push(btn(`${mark}${FLAGS[x.code] || "🌐"} ${x.name}`, "language:" + x.code));
      }
      grid.push(row);
    }
    return say(
      `🌐 <b>${escHtml(t.language)}</b>\n${isFa ? "لطفاً زبان خود را انتخاب کنید:" : "Choose your language:"}`,
      grid,
    );
  }

  if (action === "buy") {
    check(on(s, "buy_enabled"), "disabled");
    const cats = await rows<Item & { plan_count: number }>(
      e,
      `SELECT c.id,c.name,(SELECT COUNT(*) FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0) AS plan_count FROM categories c WHERE c.enabled=1 AND EXISTS
       (SELECT 1 FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0)
       ORDER BY c.id LIMIT 35`,
    );
    return say(
      cats.length
        ? `🛒 <b>${escHtml(t.buy)}</b>\n${DIV}\n${escHtml(s.buy_text || t.selectCategory)}`
        : `⚠️ ${escHtml(t.noPlans)}`,
      cats.map((c) => [
        btn(`📂 ${c.name} (${c.plan_count})`, "cat:" + c.id, "primary"),
      ]),
    );
  }

  if (action === "cat" || action === "trial") {
    check(
      on(s, action === "trial" ? "test_enabled" : "buy_enabled"),
      "disabled",
    );
    const plans = await rows<Plan>(
      e,
      action === "trial"
        ? "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE c.enabled=1 AND p.enabled=1 AND p.trial=1 ORDER BY p.id LIMIT 30"
        : "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE c.enabled=1 AND p.category_id=? AND p.enabled=1 AND p.trial=0 ORDER BY p.id LIMIT 30",
      ...(action === "trial" ? [] : [integer(a)]),
    );
    const split = s.buy_product_layout === "split" && action !== "trial";
    const rowsKb: Button[][] = plans.map((p) => {
      const cbTarget = (p.trial ? "try:" : "plan:") + p.id;
      const priceLabel = p.trial
        ? t.free
        : `${p.price.toLocaleString(u.lang)} ${t.toman}`;
      if (split)
        return [btn(`✅ ${p.name}`, cbTarget), btn(`💰 ${priceLabel}`, cbTarget, "primary")];
      return [
        btn(
          `${p.trial ? "🧪" : "✅"} ${p.name} - ${priceLabel}`,
          cbTarget,
        ),
      ];
    });
    return say(
      plans.length
        ? `${action === "trial" ? "🧪" : "📦"} <b>${escHtml(action === "trial" ? t.trial : t.plans)}</b>\n${DIV}`
        : `⚠️ ${escHtml(t[action === "trial" ? "noTrials" : "noPlans"])}`,
      rowsKb,
      { nav: action === "trial" ? home : backTo("buy", t.categories) },
    );
  }

  if (action === "try") return pay({ plan: integer(a), method: "trial", key });

  if (action === "plan" || action === "choose") {
    check(on(s, "buy_enabled"), "disabled");
    const p = await required<Plan & { category_id: number }>(
      e,
      "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE p.id=? AND p.enabled=1 AND p.trial=0 AND c.enabled=1",
      integer(a),
    );
    if (action === "choose")
      return methods({ plan: p.id, method: "wallet", key });
    const lines = [
      `📦 <b>${escHtml(p.name)}</b>`,
      DIV,
      `💰 ${escHtml(t.price)}: <b>${p.price.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      `📶 ${escHtml(t.limit)}: <b>${p.volume_gb || t.unlimited} GB</b>  |  ⏳ ${escHtml(t.duration)}: <b>${p.duration_days || t.unlimited} ${escHtml(t.days)}</b>`,
      ...(p.start_on_first_use ? [`⚡ ${escHtml(t.firstUse)}`] : []),
      ...(on(s, "wallet_enabled")
        ? [`👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`]
        : []),
    ];
    return say(
      lines.join("\n"),
      [[btn("✅ " + t.payNow, "choose:" + p.id, "success")]],
      { nav: backTo("cat:" + p.category_id) },
    );
  }

  if (action === "discount" || action === "pay") {
    const st = await current();
    check(st?.action === "methods" && st.intent, "timeout");
    check(
      st.intent.key === "telegram:" + (action === "pay" ? b : a),
      "timeout",
    );
    if (action === "discount")
      return state({ ...st, action: "discount" }, `🎟 <b>${escHtml(t.discount)}</b>\n${escHtml(t.enter)}`);
    check(["card", "wallet", "gateway"].includes(a));
    return pay({ ...st.intent, method: a as Intent["method"] });
  }

  if (action === "wallet") {
    const txs = await rows<{ kind: string; amount: number; created_at: number }>(
      e,
      "SELECT kind,amount,created_at FROM transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT 8",
      uid,
    );
    const txBlock = txs.length
      ? [
          "",
          `📜 <b>${escHtml(t.transactions)}</b>`,
          ...txs.map((x) => {
            const dot = x.amount >= 0 ? "🟢" : "🔴";
            const sign = x.amount >= 0 ? "+" : "";
            return `${dot} ${escHtml(t[x.kind] || x.kind)}: <code>${sign}${x.amount.toLocaleString(u.lang)}</code> · ${fmtDate(x.created_at)}`;
          }),
        ]
      : [];
    const lines = [
      `👛 <b>${escHtml(t.wallet)}</b>`,
      DIV,
      `💰 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      ...txBlock,
    ];
    return say(
      lines.join("\n"),
      (await topupMethods()).length
        ? [[btn("➕ " + t.topup, "topup", "success")]]
        : [],
      { nav: backTo("acct", t.accountHub) },
    );
  }

  if (action === "topup") {
    if (!(await topupMethods()).length)
      return say(`⚠️ ${escHtml(t.topupUnavailable)}`, [], {
        nav: backTo("wallet", t.wallet),
      });
    return state(
      { action: "topup" },
      `➕ <b>${escHtml(t.topup)}</b>\n${DIV}\n${escHtml(t.amount)}\n${escHtml(t.minimum)}: <b>${Number(s.min_amount_wallet_topup).toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      [],
      { nav: backTo("wallet", t.wallet) },
    );
  }

  if (action === "services" || action === "inspect") {
    const person = action === "inspect" && admin ? integer(a) : uid;
    const list = await rows<{ id: string; name: string; status: string }>(
      e,
      `SELECT s.id,p.name,s.status FROM subscriptions s JOIN plans p ON s.plan_id=p.id WHERE s.telegram_id=? AND s.status!='deleted' ORDER BY s.created_at DESC LIMIT 35`,
      person,
    );
    return say(
      list.length
        ? `📦 <b>${escHtml(t.services)}</b>\n${DIV}\n${isFa ? "یکی از سرویس‌ها را برای مشاهده جزئیات انتخاب کنید:" : "Select a service to view details:"}`
        : `◌ ${escHtml(t.nothing)}`,
      list.map((x) => [
        btn(`${statusDot(x.status)} ${x.name} · ${t[x.status] || x.status}`, "service:" + x.id),
      ]),
      { nav: person !== uid ? backTo("usr:" + person) : backTo("acct", t.accountHub) },
    );
  }

  if (action === "pairInfo" || action === "pairOK") {
    check(portalPasswordEnabled(e), "missing", 404);
    if (action === "pairInfo") {
      const pair = await inspectPair(e, a, uid);
      if (pair) return say(
        isFa
          ? `کد روی مرورگر: <code>${pair.display_code}</code>\nفقط اگر خودتان همین حالا در مرورگر درخواست دادید و کد یکی است، ورود را تأیید کنید.`
          : `Browser code: <code>${pair.display_code}</code>\nApprove only if you started this login and the code matches.`,
        [[btn(isFa ? "تأیید ورود" : "Approve sign-in", "pairOK:" + a, "success")]],
        { fresh: true, protect_content: true, inline: true },
      );
    } else if (cb && (await approvePair(e, a, uid))) {
      return say(isFa ? "ورود تأیید شد. به مرورگر برگردید." : "Sign-in approved. Return to your browser.");
    }
    return say(isFa
      ? "درخواست برای این حساب نیست، منقضی شده یا قبلاً تأیید شده است."
      : "This request is unavailable, expired, or already approved.");
  }

  if (action === "pw") {
    const link = await issuePortalLink(e, a, uid);
    return say(
      isFa
        ? "🔑 این لینک فعال‌سازی یا بازیابی تا ۱۵ دقیقه معتبر است و فقط یک بار کار می‌کند."
        : "🔑 This setup or recovery link expires in 15 minutes and can be used once.",
      [[urlBtn(isFa ? "تنظیم رمز پنل" : "Set portal password", link, "primary")]],
      { nav: backTo("service:" + a), fresh: true, protect_content: true, inline: true },
    );
  }

  if (action === "inq" || action === "service" || action === "renew" || action === "mode") {
    const sub = await service(e, a);
    check(sub.telegram_id === uid || admin, "auth");
    const manage = admin && sub.telegram_id !== uid;
    if ((action === "renew" || action === "mode") && sub.trial)
      return say(`⚠️ ${escHtml(t.trialNoRenew)}`, [], {
        nav: backTo("service:" + a),
      });
    if (action === "mode") {
      check(!manage, "auth");
      return methods({
        subscription: a,
        mode: b as Intent["mode"],
        method: "wallet",
        key,
      });
    }
    if (action === "renew") {
      const p = await required<Plan>(
        e,
        "SELECT name,price,volume_gb,duration_days FROM plans WHERE id=?",
        sub.plan_id,
      );
      const modes: [string, string][] = [
        ["incremental", "➕ " + t.incremental],
        ["full", "🔄 " + t.full],
        ["carry", "♻️ " + t.carry],
      ];
      return say(
        `🔄 <b>${escHtml(t.renew)} — ${escHtml(p.name)}</b>\n${DIV}\n💰 <b>${p.price.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>\n📶 ${p.volume_gb || t.unlimited} GB · ⏳ ${p.duration_days || t.unlimited} ${escHtml(t.days)}`,
        modes.map(([x, lbl]) => [
          btn(lbl, (manage ? "ar:" : "mode:") + a + ":" + x, x === "full" ? "primary" : undefined),
        ]),
        { nav: backTo("service:" + a) },
      );
    }
    const ls = await links(e, a);
    const values = await Promise.all(
      ls.map(async (l) => ({
        l,
        stats: await usage(e, l).catch(() => undefined),
      })),
    );
    const pooled = sub.quota_bytes !== null;
    const limit = (bytes: number, unit: number) =>
      bytes ? (bytes / unit).toFixed(2) : t.unlimited;
    if (action === "inq") {
      // Shopvpn-style 2-column inline inquiry table card
      const kb: Button[][] = [];
      for (const { l, stats: v } of values) {
        if (!v) {
          kb.push([btn("📡 " + l.kind, "noop"), btn("🔴 " + t.offline, "noop")]);
          continue;
        }
        const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
        const used = l.kind === "dn3-ui" && !pooled ? metered(l, v.down) : v.up + v.down;
        const rem = v.total ? `${Math.max(0, (v.total - used) / unit).toFixed(2)} GB` : t.unlimited;
        const exp =
          v.expiry > 0
            ? `${fmtDate(v.expiry - 1)} (${Math.max(0, Math.ceil((v.expiry - Date.now()) / DAY))} ${t.days})`
            : v.expiry < 0
              ? t.onHold
              : l.kind === "dn3-ui" && l.duration_days
                ? `${l.duration_days} ${t.days} (${t.afterIp})`
                : t.unlimited;
        kb.push(
          [btn("⚡️ " + l.kind, "noop"), btn(`${statusDot(v.status)} ${t[v.status] || v.status}`, "noop")],
          [btn("⬆️ " + t.upload, "noop"), btn(`${(v.up / unit).toFixed(2)} GB`, "noop")],
          [btn("⬇️ " + t.downloadLabel, "noop"), btn(`${(v.down / unit).toFixed(2)} GB`, "noop")],
          ...(!pooled
            ? [
                [btn("🔋 " + t.total, "noop"), btn(`${limit(v.total, unit)}${v.total ? " GB" : ""}`, "noop")],
                [btn("🪫 " + t.remaining, "noop"), btn(rem, "noop")],
              ]
            : []),
          [btn("📅 " + t.expires, "noop"), btn(exp, "noop")],
        );
      }
      return say(`📋 <b>${escHtml(t.inquiry)}</b>`, kb, {
        nav: backTo("service:" + a),
      });
    }
    const lines = values.map(({ l, stats: v }) => {
      if (!v) return `🔴 ${l.kind} · ${t.offline}`;
      const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
      const used =
        l.kind === "dn3-ui" && !pooled ? metered(l, v.down) : v.up + v.down;
      const expires =
        v.expiry > 0
          ? fmtDate(v.expiry - 1)
          : v.expiry < 0
            ? t.onHold
            : l.kind === "dn3-ui" && l.duration_days
              ? l.duration_days +
                " " +
                (l.duration_days === 1
                  ? t.dayUnit
                  : t.days.toLocaleLowerCase(u.lang)) +
                " · " +
                t.afterIp
              : t.unlimited;
      const bar = !pooled && v.total ? `\n${progressBar(used, v.total)} ${Math.min(100, Math.round((used / v.total) * 100))}%` : "";
      // Preserve exact summary format asserted by automated tests
      return `${statusDot(v.status)} ${l.kind} · ${t[v.status] || v.status} · ${(used / unit).toFixed(2)}${pooled ? "" : " / " + limit(v.total, unit)} GB · ${expires}${bar}`;
    });
    if (sub.quota_bytes !== null) {
      const q = sharedUsage(sub.quota_bytes, values);
      const qUsed = q.up + q.down;
      const qBar = q.total ? `\n${progressBar(qUsed, q.total)} ${Math.min(100, Math.round((qUsed / q.total) * 100))}%` : "";
      lines.unshift(
        `📊 <b>${escHtml(t.sharedQuota)}</b> · ${(qUsed / GiB).toFixed(2)} / ${limit(q.total, GiB)} GB${qBar}${q.status === "quotaExhausted" ? "\n⚠️ " + escHtml(t.quotaExhausted) : ""}`,
      );
    }
    const { raw: url, page: originalPortalUrl } = subscriptionUrls(e, sub.sub_token);
    const access = !manage && sub.status !== "processing" ? await shortPortal(e, sub.id) : null;
    const portalUrl = access?.url || originalPortalUrl;
    const plan = await one<{ name: string }>(
      e,
      "SELECT name FROM plans WHERE id=?",
      sub.plan_id,
    );
    const body = [
      `${statusDot(sub.status)} <b>${escHtml(plan?.name || t.services)}</b>`,
      `<blockquote>${lines.join("\n")}</blockquote>`,
      `🔗 <code>${escHtml(url)}</code>`,
    ].join("\n");
    const buttons: Button[][] = [
      [
        urlBtn("🌐 " + t.subscription, portalUrl, "primary"),
        ...(sub.trial ? [] : [btn("🔄 " + t.renew, "renew:" + a, "success")]),
      ],
      [
        copyBtn("📋 " + t.copy, url),
        btn("🔍 " + t.inquiry, "inq:" + a),
      ],
      ...(ls.some((x) => x.kind === "dn3-ui")
        ? [[urlBtn("📡 " + t.activate, portalUrl, "success")]]
        : []),
      ...(access ? [[btn(isFa ? "فعال‌سازی یا بازیابی رمز" : "Set or reset portal password", "pw:" + sub.id)]] : []),
      ...(manage ? [[btn("🗑 " + t.delete, "askdel:" + a, "danger")]] : []),
    ];
    return say(body, buttons, {
      nav: backTo(manage ? "inspect:" + sub.telegram_id : "services", t.services),
    });
  }

  if (action === "support") {
    const list = await rows<{ id: number; status: string }>(
      e,
      "SELECT id,status FROM tickets WHERE telegram_id=? ORDER BY id DESC LIMIT 12",
      uid,
    );
    return say(
      `📞 <b>${escHtml(t.support)}</b>\n${DIV}\n${escHtml(s.contact_text || (isFa ? "چطور می‌توانیم کمکتان کنیم؟" : "How can we help you?"))}`,
      [
        ...(on(s, "support_ticket_new_enabled")
          ? [[btn("🎫 " + t.newTicket, "ticket:0", "primary")]]
          : []),
        ...list.map((l) => [
          btn(`${statusDot(l.status)} #${l.id} · ${t[l.status] || l.status}`, "ticket:" + l.id),
        ]),
        ...(s.dsub_support_url
          ? [[urlBtn("💬 " + t.support, s.dsub_support_url)]]
          : []),
      ],
    );
  }

  if (action === "tclose" || action === "treopen") {
    const tid = integer(a);
    const next = action === "tclose" ? "closed" : "open";
    await setTicketStatus(e, tid, next, admin ? undefined : uid);
    return say(
      `✅ <b>${escHtml(next === "closed" ? t.closed : t.reopened)}</b> · <code>#${tid}</code>`,
      [[btn("📂 #" + tid, (admin ? "aticket:" : "ticket:") + tid)]],
    );
  }

  if (action === "ticket" || (action === "aticket" && admin)) {
    const tid = integer(a, 0);
    const isAdminView = action === "aticket";
    const row = tid
      ? await one<{ status: string; telegram_id: number }>(
          e,
          "SELECT status,telegram_id FROM tickets WHERE id=?",
          tid,
        )
      : null;
    const thread = tid
      ? await messages(e, tid, isAdminView ? undefined : uid)
      : [];
    const lines = tid
      ? [
          `🎫 <b>${escHtml(t.tickets)} #${tid}</b> · ${statusDot(row?.status || "open")} ${escHtml(t[row?.status || "open"])}`,
          ...(isAdminView && row ? [`👤 <code>${row.telegram_id}</code>`] : []),
          DIV,
          ...thread.map((x) =>
            `${x.admin ? "🛠 <b>" + escHtml(t.supportReply) + ":</b>" : "👤 <b>" + escHtml(isAdminView ? t.user : t.youLabel) + ":</b>"} ${escHtml(x.body)}`,
          ),
        ]
      : [`🎫 <b>${escHtml(t.newTicket)}</b>`];
    const extraBtns: Button[][] = tid
      ? [
          [
            row?.status === "open"
              ? btn("🔒 " + t.closeTicket, "tclose:" + tid, "danger")
              : btn("🔓 " + t.reopen, "treopen:" + tid, "success"),
          ],
        ]
      : [];
    if (tid && row?.status !== "open") {
      return say(lines.join("\n"), extraBtns, {
        nav: backTo(isAdminView ? "adm:tickets" : "support"),
      });
    }
    return state(
      { action: isAdminView ? "reply" : "ticket", value: String(tid) },
      lines.join("\n") + `\n\n✍️ ${escHtml(t.message)}:`,
      extraBtns,
      { nav: backTo(isAdminView ? "adm:tickets" : "support") },
    );
  }

  check(admin, "auth");

  if (action === "admin") {
    const counts = await required<{ review: number; failed: number; tickets: number }>(
      e,
      `SELECT
        (SELECT COUNT(*) FROM orders WHERE status='review') AS review,
        (SELECT COUNT(*) FROM orders WHERE status='failed') AS failed,
        (SELECT COUNT(*) FROM tickets WHERE status='open') AS tickets`,
    );
    const badge = (n: number) => (n ? ` (${n})` : "");
    return say(
      `⚙️ <b>${escHtml(t.admin)}</b>\n${DIV}\n` +
        `🔔 ${escHtml(t.pendingReview)}: <b>${counts.review}</b> · ${escHtml(t.failedOrders)}: <b>${counts.failed}</b> · ${escHtml(t.openTickets)}: <b>${counts.tickets}</b>`,
      [
        adminWeb,
        [btn("━━ " + t.salesGroup + " ━━", "noop")],
        [
          btn(`📦 ${t.orders}${badge(counts.review + counts.failed)}`, "adm:orders", counts.review ? "primary" : undefined),
          btn(`🎫 ${t.tickets}${badge(counts.tickets)}`, "adm:tickets", counts.tickets ? "primary" : undefined),
        ],
        [btn("━━ " + t.catalogGroup + " ━━", "noop")],
        [
          btn("🖥 " + t.panels, "adm:panels"),
          btn("📂 " + t.categories, "adm:categories"),
        ],
        [btn("👥 " + t.users, "adm:users"), btn("📣 " + t.broadcast, "adm:broadcast")],
        [btn("━━ " + t.systemGroup + " ━━", "noop")],
        [btn("⚙️ " + t.settings, "adm:settings"), btn("🌐 " + t.languages, "adm:languages")],
        [btn("💾 " + t.backup, "adm:backup"), btn("♻️ " + t.restore, "adm:restore", "danger")],
      ],
    );
  }

  if (action === "adm") {
    if (a === "settings")
      return say(
        `⚙️ <b>${escHtml(t.settings)}</b>`,
        schema.map((x, i) => [btn("📁 " + t[x.section], "sec:" + i)]),
        { nav: backTo("admin", t.admin) },
      );
    if (a === "users") {
      const users = await rows<User>(
        e,
        "SELECT * FROM users ORDER BY rowid DESC LIMIT 20",
      );
      return say(
        `👥 <b>${escHtml(t.users)}</b>`,
        [
          adminWeb,
          ...users.map((x) => [
            btn(
              `${x.banned ? "🔴" : "🟢"} ${x.name} · ${x.telegram_id}`,
              "usr:" + x.telegram_id,
            ),
          ]),
        ],
        { nav: backTo("admin", t.admin) },
      );
    }
    if (a === "orders") {
      const pending = await rows<Order>(
        e,
        "SELECT * FROM orders WHERE status IN ('review','failed') ORDER BY updated_at DESC LIMIT 15",
      );
      return say(
        pending.length
          ? `📦 <b>${escHtml(t.orders)}</b>`
          : `✅ ${escHtml(t.allClear)}`,
        [
          adminWeb,
          ...pending.map((o) => [
            btn(
              `${statusDot(o.status)} ${o.id} · ${o.amount.toLocaleString(u.lang)}`,
              "review:" + o.id,
            ),
          ]),
        ],
        { nav: backTo("admin", t.admin) },
      );
    }
    if (a === "tickets") {
      const list = await rows<{ id: number; status: string }>(
        e,
        "SELECT id,status FROM tickets ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, id DESC LIMIT 20",
      );
      return say(
        `🎫 <b>${escHtml(t.tickets)}</b>`,
        list.map((x) => [
          btn(`${statusDot(x.status)} #${x.id} · ${t[x.status]}`, "aticket:" + x.id),
        ]),
        { nav: backTo("admin", t.admin) },
      );
    }
    if (a === "broadcast")
      return state({ action: "broadcast" }, `📣 <b>${escHtml(t.broadcast)}</b>\n${escHtml(t.enter)}`, [], {
        nav: backTo("admin", t.admin),
      });
    if (a === "categories")
      return state({ action: "category" }, `📂 <b>${escHtml(t.categories)}</b>\n${escHtml(t.name)}`, [adminWeb], {
        nav: backTo("admin", t.admin),
      });
    if (a === "panels" || a === "backup" || a === "restore") {
      const list = await rows<Item & { health?: string; enabled?: number }>(
        e,
        "SELECT id,name,health,enabled FROM panels LIMIT 25",
      );
      return say(
        `<b>${escHtml(t[a])}</b>`,
        [
          adminWeb,
          ...(a !== "panels" ? [[btn("🗄 " + t.store, a + ":0", "primary")]] : []),
          ...list.map((x) => [
            btn(
              `${a === "panels" ? (x.enabled ? statusDot(x.health || "pending") : "⚪️") + " " : "🖥 "}${x.name}`,
              (a === "panels" ? "test" : a) + ":" + x.id,
            ),
          ]),
        ],
        { nav: backTo("admin", t.admin) },
      );
    }
    return say(escHtml(t[a]), [[web("/admin?view=" + a, "🌐 " + t[a])]], {
      nav: backTo("admin", t.admin),
    });
  }

  if (action === "review") {
    const o = await getOrder(e, a);
    const caption = [
      `${statusDot(o.status)} <b>${escHtml(t.order)}</b> · <code>${escHtml(o.id)}</code>`,
      DIV,
      `👤 <code>${o.telegram_id}</code>`,
      `💰 <b>${o.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      ...(o.receipt ? ["", escHtml(o.receipt)] : []),
    ].join("\n");
    const buttons: Button[][] =
      o.status === "failed"
        ? [[btn("🔄 " + t.retry, "retry:" + a, "primary")]]
        : [
            [
              btn("✅ " + t.approve, "approve:" + a, "success"),
              btn("❌ " + t.reject, "reject:" + a, "danger"),
            ],
            [
              btn("👤 " + t.user, "usr:" + o.telegram_id),
              btn("🚫 " + t.ban, "ban:" + o.telegram_id + ":1", "danger"),
            ],
          ];
    return send(e, uid, caption, buttons, o.photo, { parse_mode: "HTML" });
  }

  if (action === "approve" || action === "reject" || action === "retry")
    return perform(action, { id: a });

  if (action === "sec")
    return say(
      `⚙️ <b>${escHtml(t.settings)}</b>`,
      schema[integer(a, 0)].fields
        .filter((f) => f.type !== "secret")
        .map((f) => [
          btn(
            `${f.type === "boolean" ? (on(s, f.key) ? "🟢 " : "🔴 ") : "✏️ "}${t["setting." + f.key]}`,
            "set:" + fields.indexOf(f),
          ),
        ]),
      { nav: backTo("adm:settings", t.settings) },
    );

  if (action === "set") {
    const f = fields[integer(a, 0)];
    check(f && f.type !== "secret");
    if (f.type === "boolean")
      return perform("settings", { [f.key]: !on(s, f.key) });
    return state(
      { action: "setting", value: f.key },
      `✏️ <b>${escHtml(t["setting." + f.key])}</b>\n<code>${escHtml(s[f.key] || "—")}</code>\n${escHtml(t.enter)}`,
      [],
      { nav: backTo("adm:settings", t.settings) },
    );
  }

  if (action === "test")
    return say(
      `🟢 <b>${escHtml(t.healthy)}</b>\n${DIV}\n` +
        (await options(e, integer(a), true))
          .map((x) => `• <code>${x.id}</code> — ${escHtml(x.name)}`)
          .join("\n"),
      [adminWeb, [btn("💾 " + t.backup, "backup:" + a)]],
      { nav: backTo("adm:panels", t.panels) },
    );

  if (action === "usr") {
    const x = await required<User>(
      e,
      "SELECT * FROM users WHERE telegram_id=?",
      integer(a),
    );
    const stats = await required<{ subs: number; orders: number }>(
      e,
      `SELECT (SELECT COUNT(*) FROM subscriptions WHERE telegram_id=? AND status IN ('active','pending_ip')) AS subs,
              (SELECT COUNT(*) FROM orders WHERE telegram_id=? AND status='fulfilled') AS orders`,
      x.telegram_id,
      x.telegram_id,
    );
    return say(
      [
        `${x.banned ? "🔴" : "🟢"} <b>${escHtml(x.name)}</b>`,
        DIV,
        `🆔 <code>${x.telegram_id}</code>`,
        `💰 ${escHtml(t.balance)}: <b>${x.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
        `📦 ${escHtml(t.activeServicesCount)}: <b>${stats.subs}</b> · ${escHtml(t.ordersCount)}: <b>${stats.orders}</b>`,
      ].join("\n"),
      [
        [
          btn("💰 " + t.adjust, "adjust:" + a, "primary"),
          btn("✉️ " + t.directMessage, "msg:" + a),
        ],
        [
          btn("📦 " + t.services, "inspect:" + a),
          btn(
            (x.banned ? "✅ " : "🚫 ") + t[x.banned ? "unban" : "ban"],
            "ban:" + a + ":" + Number(!x.banned),
            x.banned ? "success" : "danger",
          ),
        ],
      ],
      { nav: backTo("adm:users", t.users) },
    );
  }

  if (action === "ban") return perform("ban", { telegram_id: a, banned: +b });
  if (action === "adjust")
    return state({ action: "adjust", value: a }, `💰 <b>${escHtml(t.adjust)}</b>`, [], {
      nav: backTo("usr:" + a),
    });
  if (action === "msg")
    return state({ action: "msg", value: a }, `✉️ <b>${escHtml(t.directMessage)}</b>\n${escHtml(t.enter)}`, [], {
      nav: backTo("usr:" + a),
    });
  if (action === "ar") return perform("renew", { id: a, mode: b, key });
  if (action === "askdel")
    return say(`⚠️ <b>${escHtml(t.confirm)}</b>`, [[btn("🗑 " + t.delete, "delete:" + a, "danger")]], {
      nav: backTo("service:" + a),
    });
  if (action === "delete") return perform("delete", { id: a });
  if (action === "backup") {
    await sendBackup(e, integer(a || 0, 0));
    return say(`✅ <b>${escHtml(t.saved)}</b>`, [], { nav: backTo("adm:backup", t.backup) });
  }
  if (action === "restore") {
    check(e.OWNER_ID === String(uid), "auth");
    return state(
      { action: "restore", value: a || "0" },
      `⚠️ <b>${escHtml(t.restoreHint)}</b>\n${escHtml(t.file)}`,
      [],
      { nav: backTo("adm:restore", t.restore) },
    );
  }
  return say(`⚠️ ${escHtml(t.invalid)}`);
}
