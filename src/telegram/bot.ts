import { statusDot, subscriptionMenu } from "./cards";
import { afterJoin, botUsername, commandAction } from "./commands";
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
  query,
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
  SELECT_CHOICES,
  settings,
  on,
  type Settings,
} from "../config/settings-schema";
import { dict, locale } from "../i18n";
import { cancelPendingCard, getOrder, type Order } from "../financial";
import {
  checkout,
  paymentMethods,
  receipt,
  summary,
  type Intent,
} from "../payments";
import { links, notifyOrder, service, type Snapshot } from "../payments/fulfill";
import { adminWrite, removeService } from "../services/admin";
import {
  backupAll,
  inspectTelegramRestore,
  lastBackupStatus,
  restoreTelegram,
  sendBackup,
} from "../services/backup";
import { activate } from "../services/dns";
import { ticket, messages, setTicketStatus } from "../services/tickets";
import {
  revokeServiceAccess,
  subscriptionSummary,
  toggleServiceEnabled,
} from "../services/subscriptions";
import { options, provider } from "../providers";
import { fetchSubscriptionConfigs, sharedUsage, usage } from "../portal";
import { metered } from "../services/quota";
import { portalPasswordEnabled, shortPortal } from "../services/portal-access";
import { approvePair, cancelPair, inspectPair } from "../services/portal-pair";
import { accessWarning, decideDevice } from "../services/device-access";
import { GiB } from "../providers/threexui";
import { GB, ipAddress } from "../providers/dn3ui";
import {
  formatCardNumber,
  progressBar,
  tehranDayStart,
  toJalali,
} from "../utils/jalali";
import {
  btn,
  copyBtn,
  escHtml,
  INLINE_ONE_COL_MAX,
  INLINE_TWO_COL_MAX,
  inlineLabelWidth,
  joined,
  send,
  setMenuButton,
  telegram,
  trimInlineLabel,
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
  document?: { file_id: string; mime_type?: string; file_name?: string };
}
export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: { from: Person; id: string; data: string; message: Message };
}
type State = {
  action: string;
  intent?: Intent;
  value?: string;
  subscription?: string;
  extra?: string;
};
type Item = { id: number; name: string };
const digits = (s: string) =>
  s.replace(/[۰-۹٠-٩]/g, (c) => String(c.charCodeAt(0) & 15));
const cleanNum = (s: string) => digits(s).replace(/[,٬_\s]/g, "");
const DIV = "┄┄┄┄┄┄┄┄┄┄┄┄┄┄";
const TOPUP_PRESETS = [50_000, 100_000, 200_000, 500_000];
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

function formatBytesSmart(bytes: number, unit: number, isFa: boolean) {
  if (!bytes || bytes <= 0) return isFa ? "0 مگابایت" : "0 MB";
  const gb = bytes / unit;
  if (gb >= 1) return `${gb.toFixed(2)} ${isFa ? "گیگ" : "GB"}`;
  const mbUnit = unit === GiB ? 1024 ** 2 : 1000 ** 2;
  return `${(bytes / mbUnit).toFixed(1)} ${isFa ? "مگ" : "MB"}`;
}

function formatPlanKinds(kindsJson: string | null | undefined) {
  let kinds: string[] = [];
  try {
    const parsed = JSON.parse(kindsJson || "[]");
    if (Array.isArray(parsed)) kinds = parsed;
  } catch {
    /* ignore */
  }
  const hasVpn = kinds.includes("3x-ui");
  const hasDns = kinds.includes("dn3-ui");
  if (hasVpn && hasDns) return "VPN + Smart DNS";
  if (hasDns) return "Smart DNS";
  return "VPN";
}

function formatVolume(gb: number, t: Settings) {
  return gb ? `${gb} GB` : t.unlimited;
}

function formatDuration(days: number, t: Settings) {
  return days ? `${days} ${t.days}` : t.unlimited;
}

function joinHtmlLines(header: string[], items: string[], maxLen = 4000) {
  let out = header.join("\n");
  for (let i = 0; i < items.length; i++) {
    const next = out + "\n" + items[i];
    if (next.length > maxLen) {
      out += "\n…";
      break;
    }
    out = next;
  }
  return out;
}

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
    const text = m.text?.trim() || "";
    const command =
      !cb && text.startsWith("/")
        ? commandAction(text, botUsername(e, s))
        : undefined;
    if (command === "ignoreCommand") return;
    if (!admin && !(await joined(e, s, who.id))) {
      const ch = s.force_join_channel;
      const resume = afterJoin(cb?.data || command);
      await send(
        e,
        who.id,
        `📢 <b>${escHtml(t.join)}</b>\n${DIV}\n${escHtml(ch)}`,
        [
          [urlBtn("📢 " + ch, "https://t.me/" + ch.slice(1), "primary")],
          [btn("✅ " + t.check, resume, "success")],
        ],
        undefined,
        { parse_mode: "HTML", silent: resume !== "home" },
      );
      return;
    }
    await handle(e, u, update, s, t, admin, who, command);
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
  command?: string,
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
    isFa
      ? toJalali(ms, withTime)
      : withTime
        ? new Date(ms).toLocaleString(u.lang, {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          })
        : new Date(ms).toLocaleDateString(u.lang);
  const tapped =
    text && !text.startsWith("/")
      ? await keyboardAction(e, uid, text)
      : undefined;
  const data = command || cb?.data || tapped || "";
  const [action, a, b] = data.split(":");
  const start = action === "home" && !!command;
  const syncMenu = (labels: Settings) =>
    setMenuButton(e, s, labels, { id: uid, admin, force: start }).catch(
      () => undefined,
    );
  if (action !== "language" || !a) await syncMenu(t);
  // Leaving a prompt must never turn a button label or the next message
  // into a receipt, a ticket, or an administrator's broadcast.
  if (
    data &&
    ![
      "pay",
      "discount",
      "remdisc",
      "payback",
      "bcastok",
      "restoreok",
      "noop",
    ].includes(action)
  )
    await run(e, "DELETE FROM events WHERE key=?", fsm);
  const showMainKeyboard = (message: string, onlyIfChanged = false) =>
    showKeyboard(e, uid, message, mainButtons(s, t, admin).keyboard, {
      onlyIfChanged,
    });
  if (action === "home" && !tapped && on(s, "main_menu_inline_enabled"))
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
      silent?: boolean;
    } = {},
  ) => {
    const nav = opts.nav || home;
    const rowsKb = [...buttons, nav];
    if (tapped && !opts.inline && canNavigate(rowsKb)) {
      if (nav !== home) rowsKb[rowsKb.length - 1] = [...nav, ...home];
      return showKeyboard(e, uid, message, rowsKb, { step: true });
    }
    return send(e, uid, message, rowsKb, undefined, {
      parse_mode: "HTML",
      protect_content: opts.protect_content,
      silent: opts.silent,
      edit: opts.fresh ? undefined : editId,
    });
  };
  const unavailable = () =>
    say(
      escHtml(t.subscriptionUnavailable),
      [[btn("📦 " + t.services, "services")]],
      { silent: true },
    );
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
  const readState = async () => {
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
    return { st, count: row.count };
  };
  const consumeState = async (count: number) => {
    check(
      await run(
        e,
        "DELETE FROM events WHERE key=? AND count=?",
        fsm,
        count,
      ),
      "timeout",
    );
  };
  const web = (url: string, label: string): Button => ({
    text: label,
    web_app: { url: base(e) + url },
  });
  const adminWeb = [web("/admin", "🌐 " + t.admin)];
  const perform = async (
    k: string,
    d: Record<string, unknown>,
    backTarget = "admin",
    backLabel = t.admin,
  ) => {
    check(admin, "auth");
    const result = await adminWrite(e, k, d);
    await audit(e, String(uid), k);
    const label =
      result && typeof result === "object" && "status" in result
        ? t[String(result.status)] || t.saved
        : t.saved;
    return say(`✅ <b>${escHtml(label)}</b>`, [
      adminWeb,
      backTo(backTarget, backLabel),
    ]);
  };
  const methodLabel = (mt: string) =>
    mt === "wallet"
      ? "👛 " + t.debit
      : mt === "card"
        ? "💳 " + t.card
        : "🌐 " + t.gateway;
  const orderKindLabel = (kind: string) =>
    kind === "topup"
      ? t.topup
      : kind === "renew"
        ? t.renew
        : kind === "trial"
          ? t.trial
          : t.buy;

  const renderCardPayment = async (o: Order) => {
    const [result, planRow] = await Promise.all([
      summary(e, o, s),
      o.plan_id
        ? one<{ name: string }>(e, "SELECT name FROM plans WHERE id=?", o.plan_id)
        : Promise.resolve(null),
    ]);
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
    const timeoutMin = Number(s.discount_order_expiry_minutes) || 60;
    const copyEnabled = on(s, "c2c_copy_buttons");
    const intro = [
      `🆔 ${escHtml(t.order)}: <code>${escHtml(o.id)}</code>`,
      `📌 ${escHtml(orderKindLabel(o.kind))}${planRow ? " · " + escHtml(planRow.name) : ""}`,
      ...(o.discount
        ? [`🎟 ${escHtml(t.discount)}: <code>${escHtml(o.discount)}</code>`]
        : []),
    ];
    const lines = pretty
      ? [
          `💳 <b>${isFa ? "اطلاعات واریز" : "Bank transfer details"}</b>`,
          DIV,
          ...intro,
          DIV,
          ...(on(s, "c2c_show_bank") && bank
            ? [
                `🏦 ${escHtml(t["setting.card_bank_name"] || (isFa ? "بانک" : "Bank"))}: <b>${escHtml(bank)}</b>`,
              ]
            : []),
          ...(holder
            ? [`👤 ${isFa ? "به نام" : "Holder"}: <b>${escHtml(holder)}</b>`]
            : []),
          ...(prettyNum
            ? [
                `💳 ${isFa ? "شماره کارت" : "Card"}:`,
                `<code>${escHtml(copyEnabled ? prettyNum : rawNum || prettyNum)}</code>`,
              ]
            : []),
          DIV,
          `💰 <b>${escHtml(t.finalPayable)}</b>`,
          `▫️ ${escHtml(t.toman)}: <code>${o.amount}</code> (${toman})`,
          `▫️ ${escHtml(t.rial)}: <code>${o.amount * 10}</code> (${rial})`,
          DIV,
          ...(note ? [escHtml(note), ""] : []),
          `⏳ ${escHtml(t.orderTimeoutHint)}: <b>${timeoutMin} ${escHtml(t.minutesUnit)}</b>`,
          `👇 ${escHtml(t.receipt)}`,
        ]
      : [
          `💳 <b>${escHtml(t.card)}</b>`,
          ...intro,
          `💰 ${escHtml(t.toman)}: <code>${o.amount}</code> (${toman})`,
          `💰 ${escHtml(t.rial)}: <code>${o.amount * 10}</code> (${rial})`,
          ...(prettyNum ? [`<code>${escHtml(rawNum || prettyNum)}</code>`] : []),
          ...(holder ? [escHtml(holder)] : []),
          ...(note ? [escHtml(note)] : []),
          escHtml(t.receipt),
        ];
    const buttons: Button[][] = [];
    if (copyEnabled) {
      if (rawNum) buttons.push([copyBtn("📋 " + t.copyCard, rawNum, "primary")]);
      buttons.push([
        copyBtn("📋 " + t.copyToman, String(o.amount)),
        copyBtn("📋 " + t.copyRial, String(o.amount * 10)),
      ]);
      if (on(s, "c2c_copy_holder") && holder)
        buttons.push([copyBtn("📋 " + t.copyHolder, holder)]);
    }
    return state(
      { action: "receipt", value: o.id },
      lines.join("\n"),
      buttons,
      {
        protect_content: on(s, "c2c_protect_card"),
        fresh: on(s, "c2c_protect_card"),
        nav: [btn("❌ " + t.orderCancel, "cancelorder:" + o.id, "danger")],
      },
    );
  };

  const topupMethods = async () => {
    if (!on(s, "wallet_enabled")) return [];
    return (await paymentMethods(e, s)).filter((mt) => mt !== "wallet");
  };

  const pay = async (intent: Intent) => {
    let o: Order;
    try {
      o = await checkout(e, uid, intent);
    } catch (err) {
      if (err instanceof Problem && err.code === "funds") {
        const canTopup = (await topupMethods()).length > 0;
        return say(
          [
            `⚠️ <b>${escHtml(t.insufficientBalance)}</b>`,
            DIV,
            `👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
            ...(canTopup ? [escHtml(t.topupFirst)] : []),
          ].join("\n"),
          canTopup ? [[btn("➕ " + t.topup, "topup", "success")]] : [],
          { inline: true },
        );
      }
      throw err;
    }
    if (["failed", "fulfilled"].includes(o.status)) return notifyOrder(e, o);
    if (o.method === "card") return renderCardPayment(o);
    const result = await summary(e, o, s);
    const timeoutMin = Number(s.discount_order_expiry_minutes) || 60;
    return say(
      [
        `🌐 <b>${escHtml(t.gateway)}</b>`,
        DIV,
        `💰 ${escHtml(t.finalPayable)}: <b>${o.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
        `🆔 <code>${escHtml(o.id)}</code>`,
        `⏳ ${escHtml(t.orderTimeoutHint)}: <b>${timeoutMin} ${escHtml(t.minutesUnit)}</b>`,
      ].join("\n"),
      [
        ...(result.checkout_url
          ? [[urlBtn("💳 " + t.pay, result.checkout_url, "primary")]]
          : []),
        [btn("🧾 " + t.orderDetails, "order:" + o.id)],
      ],
      { inline: true },
    );
  };

  const methods = async (i: Intent, banner = "") => {
    const topup = i.amount !== undefined;
    const available = topup ? await topupMethods() : await paymentMethods(e, s);
    if (!available.length)
      return say(
        `⚠️ ${escHtml(t[topup ? "topupUnavailable" : "paymentUnavailable"])}`,
      );
    let itemTitle = topup ? t.topup : "";
    let basePrice = i.amount ?? 0;
    if (i.plan) {
      const p = await one<{ name: string; price: number }>(
        e,
        "SELECT name,price FROM plans WHERE id=?",
        i.plan,
      );
      if (p) {
        itemTitle = p.name;
        basePrice = p.price;
      }
    } else if (i.subscription) {
      const sub = await subscriptionSummary(e, uid, i.subscription);
      if (sub) {
        itemTitle = `${sub.name} (${t[i.mode || "incremental"] || i.mode})`;
        basePrice = sub.price;
      }
    }
    let discountPercent = 0;
    let finalPrice = basePrice;
    let discountCode = i.discount;
    if (discountCode && basePrice > 0) {
      const codeRow = await one<{ code: string; percent: number }>(
        e,
        "SELECT code,percent FROM discount_codes WHERE code=? AND uses<max_uses AND (expires_at=0 OR expires_at>?)",
        discountCode.toUpperCase(),
        Date.now(),
      );
      if (codeRow) {
        discountCode = codeRow.code;
        discountPercent = codeRow.percent;
        finalPrice = Math.ceil((basePrice * (100 - discountPercent)) / 100);
      } else {
        discountCode = undefined;
      }
    }
    const normalizedIntent: Intent = { ...i, discount: discountCode };
    const saved = basePrice - finalPrice;
    const checkoutId = normalizedIntent.key.split(":").at(-1);
    const buttons: Button[][] =
      !topup && finalPrice === 0 && discountCode
        ? [
            [
              btn(
                "🎁 " + t.freeCheckout,
                "pay:wallet:" + checkoutId,
                "success",
              ),
            ],
          ]
        : available.map((mt) => [
            btn(
              mt === "wallet" && finalPrice > 0 && u.balance < finalPrice
                ? `👛 ${t.debit} (${isFa ? "موجودی ناکافی" : "low balance"})`
                : methodLabel(mt),
              "pay:" + mt + ":" + checkoutId,
              mt === "wallet" ? "success" : "primary",
            ),
          ]);
    if (normalizedIntent.plan || normalizedIntent.subscription) {
      buttons.push(
        discountCode
          ? [
              btn(
                "🎟 " + t.changeDiscount + " (" + discountCode + ")",
                "discount:" + checkoutId,
              ),
              btn("🗑 " + t.removeDiscount, "remdisc:" + checkoutId, "danger"),
            ]
          : [btn("🎟 " + t.discount, "discount:" + checkoutId)],
      );
    }
    if (
      !topup &&
      on(s, "wallet_enabled") &&
      finalPrice > 0 &&
      u.balance < finalPrice &&
      (await topupMethods()).length > 0
    ) {
      buttons.push([btn("➕ " + t.topup, "topup", "success")]);
    }
    const headerLines = [
      ...(banner ? [banner, ""] : []),
      `💳 <b>${escHtml(t.pay)}</b>`,
      DIV,
      ...(itemTitle ? [`📦 <b>${escHtml(itemTitle)}</b>`] : []),
      ...(saved > 0
        ? [
            `🏷 ${escHtml(t.basePrice)}: <s>${basePrice.toLocaleString(u.lang)}</s> ${escHtml(t.toman)}`,
            `🎟 ${escHtml(t.discountSaved)} (<code>${escHtml(discountCode)}</code> · ${discountPercent}%): -<b>${saved.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
          ]
        : []),
      `💰 ${escHtml(t.finalPayable)}: <b>${finalPrice.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      ...(on(s, "wallet_enabled")
        ? [
            `👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>` +
              (!topup && finalPrice > 0
                ? u.balance >= finalPrice
                  ? ` · ✅ ${escHtml(t.walletCovers)}`
                  : ` · ⚠️ ${escHtml(t.walletNeedMore)}: ${(finalPrice - u.balance).toLocaleString(u.lang)} ${escHtml(t.toman)}`
                : ""),
          ]
        : []),
      "",
      isFa ? "لطفاً روش پرداخت را انتخاب کنید:" : "Choose a payment method:",
    ];
    return state(
      { action: "methods", intent: normalizedIntent },
      headerLines.join("\n"),
      buttons,
      {
        nav: [
          btn(
            "❌ " + t.cancel,
            normalizedIntent.subscription
              ? "service:" + normalizedIntent.subscription
              : normalizedIntent.plan
                ? "plan:" + normalizedIntent.plan
                : "wallet",
            "danger",
          ),
        ],
      },
    );
  };

  const renderSection = (secIdx: number, banner = "") => {
    const sec = schema[secIdx];
    check(sec);
    const items = sec.fields
      .filter((f) => f.type !== "secret")
      .map((f) => {
        let prefix = "✏️ ";
        let suffix = "";
        if (f.type === "boolean") {
          prefix = on(s, f.key) ? "🟢 " : "🔴 ";
        } else if (
          Object.hasOwn(SELECT_CHOICES, f.type) ||
          f.key === "main_menu_columns"
        ) {
          const val = s[f.key] || "";
          suffix = val ? ` · ${t[val] || val}` : "";
        }
        return [
          btn(
            `${prefix}${t["setting." + f.key]}${suffix}`,
            "set:" + fields.indexOf(f),
          ),
        ];
      });
    return say(
      (banner ? banner + "\n\n" : "") +
        `⚙️ <b>${escHtml(t.settings)} · ${escHtml(t[sec.section])}</b>`,
      items,
      { nav: backTo("adm:settings", t.settings) },
    );
  };

  const renderServiceCard = async (
    sid: string,
    banner = "",
  ) => {
    const sub = await service(e, sid);
    check(sub.telegram_id === uid || admin, "auth");
    const manage = admin && sub.telegram_id !== uid;
    const ls = await links(e, sid);
    const values = await Promise.all(
      ls.map(async (l) => ({
        l,
        stats: await usage(e, l).catch(() => undefined),
      })),
    );
    const pooled = sub.quota_bytes !== null;
    const limit = (bytes: number, unit: number) =>
      bytes ? (bytes / unit).toFixed(2) : t.unlimited;
    const lines = values.map(({ l, stats: v }) => {
      if (!v) return `🔴 ${l.kind} · ${t.offline}`;
      const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
      const used =
        l.kind === "dn3-ui" || pooled ? metered(l, v.up + v.down) : v.up + v.down;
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
      const bar =
        !pooled && v.total
          ? `\n${progressBar(used, v.total)} ${Math.min(100, Math.round((used / v.total) * 100))}%`
          : "";
      const ipNote =
        l.kind === "dn3-ui" && l.client_ip
          ? `\n📡 ${t.registered}: ${l.client_ip}`
          : "";
      // Preserve exact summary format asserted by automated tests
      return `${statusDot(v.status)} ${l.kind} · ${t[v.status] || v.status} · ${(used / unit).toFixed(2)}${pooled ? "" : " / " + limit(v.total, unit)} GB · ${expires}${bar}${ipNote}`;
    });
    if (sub.quota_bytes !== null) {
      const q = sharedUsage(sub.quota_bytes, values);
      const qUsed = q.up + q.down;
      const qBar = q.total
        ? `\n${progressBar(qUsed, q.total)} ${Math.min(100, Math.round((qUsed / q.total) * 100))}%`
        : "";
      lines.unshift(
        `📊 <b>${escHtml(t.sharedQuota)}</b> · ${(qUsed / GiB).toFixed(2)} / ${limit(q.total, GiB)} GB${qBar}${q.status === "quotaExhausted" ? "\n⚠️ " + escHtml(t.quotaExhausted) : ""}`,
      );
    }
    const { raw: url, page: originalPortalUrl } = subscriptionUrls(
      e,
      sub.sub_token,
    );
    const access =
      !manage && sub.status !== "processing" ? await shortPortal(e, sub.id) : null;
    const portalUrl = access?.url || originalPortalUrl;
    const plan = await one<{ name: string; created_at?: number }>(
      e,
      "SELECT p.name, s.created_at FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.id=?",
      sub.id,
    );
    const hasVpn = ls.some((x) => x.kind === "3x-ui");
    const hasDns = ls.some((x) => x.kind === "dn3-ui");
    const hasExternalActive = ls.some(
      (x) => x.external_client_id && x.status === "active",
    );
    const anyDisabled = values.some((x) => x.stats?.status === "disabled");
    const canToggle =
      !sub.trial &&
      sub.status === "active" &&
      hasExternalActive &&
      (manage || on(s, "svc_show_toggle"));
    const canCut =
      !sub.trial &&
      hasVpn &&
      sub.status === "active" &&
      (manage || on(s, "svc_show_cut_access"));
    if (sub.user_limit) {
      const counts = await required<{ browsers: number; devices: number }>(e,
        `SELECT (SELECT COUNT(*) FROM portal_sessions WHERE subscription_id=? AND expires_at>?) browsers,
          (SELECT COUNT(*) FROM subscription_devices WHERE subscription_id=? AND approved_at IS NOT NULL) devices`,
        sid, Date.now(), sid);
      lines.push(`👥 ${isFa ? "مرورگرهای پنل" : "Browsers"} ${counts.browsers}/${sub.user_limit}` +
        (hasVpn ? ` · VPN ${counts.devices}/${sub.user_limit}` : ""));
      if (hasVpn) lines.push(escHtml(t.hwidHint));
    }
    const body = [
      ...(banner ? [banner, ""] : []),
      `${statusDot(sub.status)} <b>${escHtml(plan?.name || t.services)}</b>`,
      `🆔 <code>${escHtml(sub.id)}</code>` +
        (plan?.created_at ? ` · 🗓 ${escHtml(fmtDate(plan.created_at))}` : ""),
      `<blockquote>${lines.join("\n")}</blockquote>`,
      ...(hasVpn ? [`🔗 <code>${escHtml(url)}</code>`] : []),
    ].join("\n");
    const buttons: Button[][] = [
      [
        urlBtn("🌐 " + t.subscription, portalUrl, "primary"),
        ...(sub.trial ? [] : [btn("🔄 " + t.renew, "renew:" + sid, "success")]),
      ],
      hasVpn
        ? [
            copyBtn(isFa ? "کپی لینک اتصال VPN" : "Copy VPN import URL", url),
            btn("🔍 " + t.inquiry, "inq:" + sid),
          ]
        : [btn("🔍 " + t.inquiry, "inq:" + sid)],
      [
        btn("♻️ " + t.refresh, "svcref:" + sid),
        ...((hasVpn && !sub.user_limit) || hasDns
          ? [
              btn(
                "📋 " + (hasVpn && !sub.user_limit ? t.individualConfigs : t.dnsEndpointsShort),
                "svclinks:" + sid,
              ),
            ]
          : []),
      ],
    ];
    const controlRow: Button[] = [];
    if (canToggle) {
      controlRow.push(
        btn(
          anyDisabled ? "🟢 " + t.enable : "🔴 " + t.disable,
          "svctoggle:" + sid + ":" + (anyDisabled ? "1" : "0"),
          anyDisabled ? "success" : undefined,
        ),
      );
    }
    if (canCut) {
      controlRow.push(btn("🚫 " + t.cutAccess, "svccut:" + sid));
    }
    if (controlRow.length) buttons.push(controlRow);
    if (sub.user_limit && !manage) buttons.push([
      btn(isFa ? "خروج همه مرورگرها" : "Sign out all browsers", "signout:" + sid),
    ]);
    buttons.push([
      btn("📜 " + t.serviceHistory, "svchist:" + sid),
      ...(!manage
        ? [btn("⚠️ " + t.reportIssue, "support:" + sid)]
        : []),
    ]);
    if (hasDns) {
      const dnsRow: Button[] = [urlBtn("📡 " + t.activate, portalUrl, "success")];
      if (!manage && on(s, "manual_ip"))
        dnsRow.push(btn("✏️ " + t.manualIpBtn, "svcdns:" + sid));
      buttons.push(dnsRow);
    }
    if (access) {
      buttons.push([
        copyBtn(
          isFa ? "کپی آدرس کوتاه پنل" : "Copy short portal address",
          access.url,
        ),
      ]);
    }
    if (manage) {
      buttons.push([btn("🗑 " + t.delete, "askdel:" + sid, "danger")]);
    } else if (on(s, "svc_show_delete") && sub.status !== "processing") {
      buttons.push([btn("🗑 " + t.delete, "userdel:" + sid, "danger")]);
    }
    return say(body, buttons, {
      inline: true,
      nav: backTo(manage ? "inspect:" + sub.telegram_id : "services", t.services),
    });
  };

  if (!data) {
    const active = await readState();
    if (!active) return showMainKeyboard(escHtml(t.keyboardHint));
    const { st, count } = active;
    const v = st.value || "";
    if (st.action === "receipt") {
      const fileId = m?.photo?.at(-1)?.file_id || m?.document?.file_id;
      if (!text && !fileId) {
        return say(
          `⚠️ ${escHtml(t.receipt)}\n${escHtml(t.tryAgainOrCancel)}`,
          [],
          {
            inline: true,
            nav: [btn("❌ " + t.orderCancel, "cancelorder:" + v, "danger")],
          },
        );
      }
      await consumeState(count);
      await receipt(e, uid, v, text || m?.caption || "", fileId);
      return say(
        `✅ <b>${escHtml(t.review)}</b>\n🆔 <code>${escHtml(v)}</code>`,
        [
          [
            btn("🧾 " + t.myOrders, "orders", "primary"),
            btn("📦 " + t.services, "services"),
          ],
        ],
      );
    }
    if (st.action === "discount" && st.intent) {
      const checkoutId = st.intent.key.split(":").at(-1);
      const rawCode = text.trim().slice(0, 40).toUpperCase();
      const codeRow = rawCode
        ? await one<{ code: string; percent: number }>(
            e,
            "SELECT code,percent FROM discount_codes WHERE code=? AND uses<max_uses AND (expires_at=0 OR expires_at>?)",
            rawCode,
            Date.now(),
          )
        : null;
      if (!codeRow) {
        return say(
          `❌ <b>${escHtml(t.badDiscount)}</b>\n${escHtml(t.tryAgainOrCancel)}`,
          [[btn("⬅️ " + t.back, "payback:" + checkoutId)]],
          { inline: true, nav: [btn("❌ " + t.cancel, "home", "danger")] },
        );
      }
      await consumeState(count);
      return methods(
        { ...st.intent, discount: codeRow.code },
        `✅ <b>${escHtml(t.discountApplied)}</b> · <code>${escHtml(codeRow.code)}</code> (${codeRow.percent}%)`,
      );
    }
    if (st.action === "topup") {
      if (!(await topupMethods()).length) {
        await consumeState(count);
        return say(`⚠️ ${escHtml(t.topupUnavailable)}`);
      }
      const min = Number(s.min_amount_wallet_topup);
      const cleaned = cleanNum(text);
      const parsed = /^\d+$/.test(cleaned) ? Number(cleaned) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > 1e12) {
        const presets = TOPUP_PRESETS.filter((p) => p >= min);
        const presetRows: Button[][] = [];
        for (let i = 0; i < presets.length; i += 2) {
          presetRows.push(
            presets.slice(i, i + 2).map((amt) =>
              btn(
                `${amt.toLocaleString(u.lang)} ${t.toman}`,
                "topup:" + amt,
                "primary",
              ),
            ),
          );
        }
        return say(
          `⚠️ <b>${escHtml(t.invalid)}</b>\n${escHtml(t.minimum)}: <b>${min.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>\n${escHtml(t.tryAgainOrCancel)}`,
          presetRows,
          { inline: true, nav: backTo("wallet", t.wallet) },
        );
      }
      await consumeState(count);
      return methods({
        amount: parsed,
        method: "card",
        key,
      });
    }
    if (st.action === "ticket") {
      const tid = Number(v);
      if (!tid) check(on(s, "support_ticket_new_enabled"), "disabled");
      if (!text) {
        return say(
          `⚠️ ${escHtml(t.message)}\n${escHtml(t.tryAgainOrCancel)}`,
          [],
          { inline: true, nav: backTo(tid ? "ticket:" + tid : "support") },
        );
      }
      await consumeState(count);
      const out = await ticket(e, uid, tid, text, false, st.subscription);
      return say(
        `✅ <b>${escHtml(t.saved)}</b> · <code>#${out.id}</code>`,
        [[btn("📂 #" + out.id, "ticket:" + out.id, "primary")]],
        { nav: backTo("support", t.support) },
      );
    }
    if (st.action === "manualip") {
      const subId = st.subscription || "";
      const linkId = integer(v);
      let validIp = "";
      try {
        validIp = ipAddress(text);
      } catch {
        return say(
          `⚠️ <b>${escHtml(t.badIP)}</b>\n${escHtml(t.tryAgainOrCancel)}`,
          [],
          { inline: true, nav: backTo("service:" + subId) },
        );
      }
      check(on(s, "manual_ip"), "disabled");
      const sub = await service(e, subId);
      check(sub.telegram_id === uid, "auth");
      await consumeState(count);
      await activate(e, sub.id, linkId, validIp);
      return renderServiceCard(sub.id, `✅ <b>${escHtml(t.manualIpSaved)}</b> · <code>${escHtml(validIp)}</code>`);
    }
    check(admin, "auth");
    if (st.action === "usrsearch") {
      if (!text) {
        return say(
          `⚠️ ${escHtml(t.searchUserPrompt)}`,
          [],
          { inline: true, nav: backTo("adm:users", t.users) },
        );
      }
      await consumeState(count);
      const q = cleanNum(text);
      const like = "%" + text + "%";
      const found = await rows<User>(
        e,
        `SELECT * FROM users WHERE CAST(telegram_id AS TEXT) LIKE ? OR name LIKE ? ORDER BY rowid DESC LIMIT 20`,
        "%" + q + "%",
        like,
      );
      return say(
        found.length
          ? `🔍 <b>${escHtml(t.searchUser)}</b> · <code>${escHtml(text)}</code> (${found.length})`
          : `◌ ${escHtml(t.noResults)}`,
        found.map((x) => [
          btn(
            `${x.banned ? "🔴" : "🟢"} ${x.name} · ${x.telegram_id}`,
            "usr:" + x.telegram_id,
          ),
        ]),
        { nav: backTo("adm:users", t.users) },
      );
    }
    if (st.action === "setting") {
      const f = fields.find((x) => x.key === v);
      check(f && f.type !== "secret");
      await consumeState(count);
      const value = f.type === "number" ? cleanNum(text) : text;
      const secIdx = schema.findIndex((sec) =>
        sec.fields.some((x) => x.key === v),
      );
      return perform(
        "settings",
        { [v]: value === "-" ? "" : value },
        secIdx >= 0 ? "sec:" + secIdx : "adm:settings",
        t.settings,
      );
    }
    if (st.action === "adjust") {
      await consumeState(count);
      return perform(
        "adjust",
        { telegram_id: v, delta: cleanNum(text), key },
        "usr:" + v,
        t.user,
      );
    }
    if (st.action === "msg") {
      await consumeState(count);
      return perform(
        "message",
        { telegram_id: v, body: text },
        "usr:" + v,
        t.user,
      );
    }
    if (st.action === "broadcast") {
      const body = field(text, 3500);
      await consumeState(count);
      const total = await required<{ n: number }>(
        e,
        "SELECT COUNT(*) AS n FROM users WHERE banned=0",
      );
      return state(
        { action: "broadcast_confirm", value: body },
        [
          `📣 <b>${escHtml(t.broadcastPreviewTitle)}</b>`,
          DIV,
          `👥 ${escHtml(t.recipientsCount)}: <b>${total.n}</b>`,
          DIV,
          `<blockquote>${escHtml(body.slice(0, 1200))}</blockquote>`,
        ].join("\n"),
        [[btn("✅ " + t.confirmBroadcastBtn, "bcastok", "success")]],
        { nav: [btn("❌ " + t.cancel, "admin", "danger")] },
      );
    }
    if (st.action === "category") {
      await consumeState(count);
      return perform("categories", { name: text }, "admin", t.admin);
    }
    if (st.action === "reply") {
      await consumeState(count);
      return perform("reply", { id: v, body: text }, "aticket:" + v, "#" + v);
    }
    if (st.action === "restore") {
      check(String(uid) === e.OWNER_ID, "auth");
      const fileId = m?.document?.file_id;
      if (!fileId) {
        return say(
          `⚠️ ${escHtml(t.file)}\n${escHtml(t.tryAgainOrCancel)}`,
          [],
          { inline: true, nav: backTo("adm:restore", t.restore) },
        );
      }
      const panelId = integer(v, 0);
      let info: Awaited<ReturnType<typeof inspectTelegramRestore>>;
      try {
        info = await inspectTelegramRestore(e, panelId, fileId);
      } catch (err) {
        const msg =
          t[err instanceof Problem ? err.code : "invalid"] || t.invalid;
        return say(
          `❌ <b>${escHtml(msg)}</b>\n${escHtml(t.tryAgainOrCancel)}`,
          [],
          { inline: true, nav: backTo("adm:restore", t.restore) },
        );
      }
      await consumeState(count);
      const kbSize =
        info.size >= 1024 * 1024
          ? `${(info.size / (1024 * 1024)).toFixed(2)} MB`
          : `${(info.size / 1024).toFixed(1)} KB`;
      const previewLines = [
        `♻️ <b>${escHtml(t.restorePreviewTitle)}</b>`,
        DIV,
        `📦 ${escHtml(kbSize)}`,
        ...(info.kind === "store" && info.preview
          ? [
              ...(info.preview.created
                ? [`📅 ${escHtml(fmtDate(info.preview.created, true))}`]
                : []),
              `👥 ${escHtml(t.users)}: <b>${info.preview.counts.users}</b> · 📦 ${escHtml(t.services)}: <b>${info.preview.counts.subscriptions}</b>`,
              `🧾 ${escHtml(t.orders)}: <b>${info.preview.counts.orders}</b> · 🖥 ${escHtml(t.panels)}: <b>${info.preview.counts.panels}</b> · 🏷 ${escHtml(t.plans)}: <b>${info.preview.counts.plans}</b>`,
            ]
          : [`🖥 ${escHtml(info.kind)} · #${panelId}`]),
        DIV,
        `⚠️ ${escHtml(t.restoreHint)}`,
      ];
      return state(
        { action: "restore_confirm", value: String(panelId), extra: fileId },
        previewLines.join("\n"),
        [[btn("⚠️ " + t.confirmRestoreBtn, "restoreok:" + panelId, "danger")]],
        { nav: [btn("❌ " + t.cancel, "adm:restore")] },
      );
    }
    await consumeState(count);
    return say(t.timeout);
  }

  if (action === "noop") return;

  if (action === "home") {
    const greeting = [
      `👋 <b>${escHtml(s.store_name)}</b>`,
      DIV,
      escHtml(s.welcome_text || t.welcomeSub || t.welcome),
      ...(s.dsub_notice ? ["", `📢 ${escHtml(s.dsub_notice)}`] : []),
    ].join("\n");
    if (tapped || !on(s, "main_menu_inline_enabled"))
      return showMainKeyboard(greeting);
    const { inline } = mainButtons(s, t, admin);
    if (on(s, "miniapp_enabled"))
      inline.unshift([web("/mini", "✨ " + t.mini)]);
    return send(e, uid, greeting, inline, undefined, {
      parse_mode: "HTML",
      edit: editId,
    });
  }

  if (action === "acct") {
    const counts = await required<{
      subs: number;
      orders: number;
      pending: number;
    }>(
      e,
      `SELECT
        (SELECT COUNT(*) FROM subscriptions WHERE telegram_id=? AND status IN ('active','pending_ip')) AS subs,
        (SELECT COUNT(*) FROM orders WHERE telegram_id=? AND status='fulfilled') AS orders,
        (SELECT COUNT(*) FROM orders WHERE telegram_id=? AND status IN ('pending','review','failed')) AS pending`,
      uid,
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
        ? [
            `👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
          ]
        : []),
      `📦 ${escHtml(t.activeServicesCount)}: <b>${counts.subs}</b> · ${escHtml(t.ordersCount)}: <b>${counts.orders}</b>` +
        (counts.pending
          ? `\n⏳ ${escHtml(t.pendingOrders)}: <b>${counts.pending}</b>`
          : ""),
    ];
    return say(lines.join("\n"), [
      [
        btn(
          `📦 ${t.services}${counts.subs ? ` (${counts.subs})` : ""}`,
          "services",
          "primary",
        ),
        btn(
          `🧾 ${t.myOrders}${counts.pending ? ` (${counts.pending})` : ""}`,
          "orders",
        ),
      ],
      ...(on(s, "wallet_enabled")
        ? [
            [
              btn("👛 " + (s.btn_wallet || t.wallet), "wallet"),
              btn("➕ " + t.topup, "topup", "success"),
            ],
          ]
        : []),
      [btn("📞 " + t.support, "support"), btn("🌐 " + t.language, "language")],
    ]);
  }

  if (action === "orders") {
    const list = await rows<
      Pick<Order, "id" | "kind" | "status" | "amount" | "method" | "created_at"> & {
        plan_name: string | null;
      }
    >(
      e,
      `SELECT o.id,o.kind,o.status,o.amount,o.method,o.created_at,COALESCE(p.name, CASE WHEN json_valid(o.snapshot) THEN json_extract(o.snapshot, '$.plan.name') END) AS plan_name
         FROM orders o LEFT JOIN plans p ON p.id=o.plan_id
        WHERE o.telegram_id=? ORDER BY o.created_at DESC LIMIT 15`,
      uid,
    );
    const entries = list.map((o) => {
      const title = o.plan_name || orderKindLabel(o.kind);
      const amountText = `${o.amount.toLocaleString(u.lang)} ${t.toman}`;
      const statusText = t[o.status] || o.status;
      const fullLabel = `${statusDot(o.status)} ${title} · ${amountText} · ${statusText}`;
      return { o, title, amountText, statusText, fullLabel };
    });
    const useOrderCatalog = entries.some(
      (x) => inlineLabelWidth(x.fullLabel) > INLINE_ONE_COL_MAX,
    );
    const intro = isFa
      ? "برای مشاهده جزئیات، ارسال رسید یا لغو، یک سفارش را انتخاب کنید:"
      : "Select an order for details, receipt submission, or cancellation:";
    const body = !entries.length
      ? `◌ ${escHtml(t.nothing)}`
      : useOrderCatalog
        ? joinHtmlLines(
            [`🧾 <b>${escHtml(t.myOrders)}</b>`, DIV, intro],
            entries.map((x, i) => {
              const num = (i + 1).toLocaleString(u.lang);
              return `${statusDot(x.o.status)} <b>${num}.</b> ${escHtml(x.title)} · <b>${escHtml(x.amountText)}</b> · ${escHtml(x.statusText)}`;
            }),
          )
        : `🧾 <b>${escHtml(t.myOrders)}</b>\n${DIV}\n${intro}`;
    return say(
      body,
      entries.map((x, i) => {
        if (!useOrderCatalog) return [btn(x.fullLabel, "order:" + x.o.id)];
        const num = (i + 1).toLocaleString(u.lang);
        return [
          btn(
            trimInlineLabel(`${statusDot(x.o.status)} ${num}. ${x.title}`),
            "order:" + x.o.id,
          ),
        ];
      }),
      { inline: true, nav: backTo("acct", t.accountHub) },
    );
  }

  if (action === "order") {
    const o = await getOrder(e, a);
    check(o.telegram_id === uid || admin, "auth");
    let planRow = o.plan_id
      ? await one<{ name: string }>(
          e,
          "SELECT name FROM plans WHERE id=?",
          o.plan_id,
        )
      : null;
    if (!planRow) {
      try {
        const name = JSON.parse(o.snapshot)?.plan?.name;
        if (typeof name === "string" && name.trim()) planRow = { name: name.trim() };
      } catch {
        // Ignore malformed historical snapshots.
      }
    }
    const lines = [
      `${statusDot(o.status)} <b>${escHtml(t.orderDetails)}</b>`,
      DIV,
      `🆔 <code>${escHtml(o.id)}</code>`,
      `📌 ${escHtml(t.kind)}: <b>${escHtml(orderKindLabel(o.kind))}</b>${planRow ? " · " + escHtml(planRow.name) : ""}`,
      `💰 ${escHtml(t.priceLabel)}: <b>${o.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      ...(o.discount
        ? [`🎟 ${escHtml(t.discount)}: <code>${escHtml(o.discount)}</code>`]
        : []),
      `📊 ${escHtml(t.status)}: <b>${escHtml(t[o.status] || o.status)}</b>`,
      `🗓 ${escHtml(t.date)}: ${escHtml(fmtDate(o.created_at, true))}`,
    ];
    const buttons: Button[][] = [];
    if (o.status === "pending" && o.method === "card" && o.telegram_id === uid) {
      buttons.push([
        btn("📤 " + t.resumeReceipt, "resumereceipt:" + o.id, "primary"),
        btn("❌ " + t.orderCancel, "cancelorder:" + o.id, "danger"),
      ]);
    } else if (o.status === "pending" && o.method === "gateway" && o.checkout_url) {
      buttons.push([urlBtn("💳 " + t.pay, o.checkout_url, "primary")]);
    } else if (o.status === "fulfilled" && o.subscription_id) {
      buttons.push([
        btn("📦 " + t.viewService, "service:" + o.subscription_id, "primary"),
      ]);
    } else if (o.status === "failed" || o.status === "review") {
      buttons.push([btn("📞 " + t.support, "support")]);
    }
    return say(lines.join("\n"), buttons, {
      inline: true,
      nav: backTo("orders", t.myOrders),
    });
  }

  if (action === "resumereceipt") {
    const o = await getOrder(e, a);
    check(
      o.telegram_id === uid && o.status === "pending" && o.method === "card",
      "busy",
      409,
    );
    return renderCardPayment(o);
  }

  if (action === "cancelorder") {
    const o = await getOrder(e, a);
    check(o.telegram_id === uid || admin, "auth");
    if (o.status !== "pending" || o.method !== "card") {
      return say(
        `⚠️ <b>${escHtml(t.busy)}</b>\n🆔 <code>${escHtml(o.id)}</code>`,
        [[btn("🧾 " + t.myOrders, "orders", "primary")]],
        { inline: true },
      );
    }
    await cancelPendingCard(e, o.id);
    return say(
      `✅ <b>${escHtml(t.orderCancelled)}</b>\n🆔 <code>${escHtml(o.id)}</code>`,
      [
        [
          btn("🛒 " + t.buy, "buy", "primary"),
          btn("📦 " + t.services, "services"),
        ],
      ],
      { inline: true },
    );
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
        row.push(
          btn(`${mark}${FLAGS[x.code] || "🌐"} ${x.name}`, "language:" + x.code),
        );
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
      `SELECT c.id,c.name,(SELECT COUNT(*) FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0 AND p.deleted_at IS NULL) AS plan_count FROM categories c WHERE c.enabled=1 AND c.deleted_at IS NULL AND EXISTS
       (SELECT 1 FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0 AND p.deleted_at IS NULL)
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
    if (action === "trial") {
      const usedTrial = await one<{ id: string; subscription_id: string | null }>(
        e,
        "SELECT id,subscription_id FROM orders WHERE telegram_id=? AND kind='trial' LIMIT 1",
        uid,
      );
      if (usedTrial) {
        return say(
          `ℹ️ <b>${escHtml(t.trialUsed)}</b>`,
          [
            [
              ...(usedTrial.subscription_id
                ? [
                    btn(
                      "📦 " + t.viewService,
                      "service:" + usedTrial.subscription_id,
                    ),
                  ]
                : []),
              ...(on(s, "buy_enabled")
                ? [btn("🛒 " + t.buy, "buy", "primary")]
                : []),
            ],
          ],
          { inline: true },
        );
      }
    }
    const plans = await rows<Plan & { kinds?: string }>(
      e,
      action === "trial"
        ? `SELECT p.*,(SELECT json_group_array(pn.kind) FROM plan_targets pt JOIN panels pn ON pn.id=pt.panel_id WHERE pt.plan_id=p.id) AS kinds
             FROM plans p JOIN categories c ON c.id=p.category_id
            WHERE c.enabled=1 AND c.deleted_at IS NULL AND p.enabled=1 AND p.deleted_at IS NULL AND p.trial=1 ORDER BY p.id LIMIT 30`
        : `SELECT p.*,(SELECT json_group_array(pn.kind) FROM plan_targets pt JOIN panels pn ON pn.id=pt.panel_id WHERE pt.plan_id=p.id) AS kinds
             FROM plans p JOIN categories c ON c.id=p.category_id
            WHERE c.enabled=1 AND c.deleted_at IS NULL AND p.category_id=? AND p.enabled=1 AND p.deleted_at IS NULL AND p.trial=0 ORDER BY p.id LIMIT 30`,
      ...(action === "trial" ? [] : [integer(a)]),
    );
    const catRow =
      action === "cat"
        ? await one<{ name: string }>(
            e,
            "SELECT name FROM categories WHERE id=? AND deleted_at IS NULL",
            integer(a),
          )
        : null;
    const split = s.buy_product_layout === "split" && action !== "trial";
    const isInlineMenu = !tapped || action === "trial";
    const items = plans.map((p) => {
      const cbTarget = (p.trial ? "try:" : "plan:") + p.id;
      const spec = `${formatVolume(p.volume_gb, t)} · ${formatDuration(p.duration_days, t)}`;
      const priceLabel = p.trial
        ? `${t.free} (${spec})`
        : `${p.price.toLocaleString(u.lang)} ${t.toman}`;
      const badge = p.trial ? "🧪" : "✅";
      const limitSuffix = p.user_limit ? " · 👥 " + p.user_limit : "";
      const nameBtnText = `${badge} ${p.name}${limitSuffix}`;
      const priceBtnText = `💰 ${priceLabel}`;
      const classicBtnText = `${nameBtnText} - ${priceLabel}`;
      return {
        p,
        cbTarget,
        spec,
        priceLabel,
        badge,
        limitSuffix,
        nameBtnText,
        priceBtnText,
        classicBtnText,
      };
    });
    const useInlineCatalog =
      isInlineMenu &&
      items.length > 0 &&
      (split
        ? items.some(
            (x) =>
              inlineLabelWidth(x.nameBtnText) > INLINE_TWO_COL_MAX ||
              inlineLabelWidth(x.priceBtnText) > INLINE_TWO_COL_MAX,
          )
        : items.some(
            (x) => inlineLabelWidth(x.classicBtnText) > INLINE_ONE_COL_MAX,
          ));
    const title =
      action === "trial"
        ? `🧪 <b>${escHtml(t.trial)}</b>`
        : `📦 <b>${escHtml(catRow?.name || t.plans)}</b>`;
    const rowsKb: Button[][] = useInlineCatalog
      ? items.map((x, i) => {
          const num = (i + 1).toLocaleString(u.lang);
          const label = `${x.badge} ${num}. ${x.p.name}${x.limitSuffix}`;
          return [btn(trimInlineLabel(label), x.cbTarget)];
        })
      : items.map((x) => {
          if (split)
            return [
              btn(x.nameBtnText, x.cbTarget),
              btn(x.priceBtnText, x.cbTarget, "primary"),
            ];
          return [btn(x.classicBtnText, x.cbTarget)];
        });
    const body = !items.length
      ? `⚠️ ${escHtml(t[action === "trial" ? "noTrials" : "noPlans"])}`
      : useInlineCatalog
        ? joinHtmlLines(
            [title, DIV],
            items.map((x, i) => {
              const num = (i + 1).toLocaleString(u.lang);
              const priceIcon = x.p.trial ? "🎁" : "💰";
              return `<b>${num}.</b> ${escHtml(x.p.name)}${escHtml(x.limitSuffix)}\n   ${priceIcon} <b>${escHtml(x.priceLabel)}</b>`;
            }),
          )
        : `${title}\n${DIV}`;
    return say(body, rowsKb, {
      nav: action === "trial" ? home : backTo("buy", t.categories),
    });
  }

  if (action === "try") return pay({ plan: integer(a), method: "trial", key });

  if (action === "plan" || action === "choose") {
    check(on(s, "buy_enabled"), "disabled");
    const p = await required<Plan & { category_id: number; kinds?: string }>(
      e,
      `SELECT p.*,(SELECT json_group_array(pn.kind) FROM plan_targets pt JOIN panels pn ON pn.id=pt.panel_id WHERE pt.plan_id=p.id) AS kinds
         FROM plans p JOIN categories c ON c.id=p.category_id
        WHERE p.id=? AND p.enabled=1 AND p.deleted_at IS NULL AND p.trial=0 AND c.enabled=1 AND c.deleted_at IS NULL`,
      integer(a),
    );
    if (action === "choose")
      return methods({ plan: p.id, method: "wallet", key });
    const lines = [
      `📦 <b>${escHtml(p.name)}</b>`,
      DIV,
      `📡 ${escHtml(t.serviceType)}: <b>${escHtml(formatPlanKinds(p.kinds))}</b>`,
      ...(p.user_limit ? [`👥 ${escHtml(t.userLimit)}: <b>${p.user_limit}</b> · ${isFa ? "با تأیید تلگرام" : "Telegram approval"}`] : []),
      `💰 ${escHtml(t.priceLabel)}: <b>${p.price.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      `📶 ${escHtml(t.volumeLabel)}: <b>${escHtml(formatVolume(p.volume_gb, t))}</b>  |  ⏳ ${escHtml(t.durationLabel)}: <b>${escHtml(formatDuration(p.duration_days, t))}</b>`,
      ...(p.start_on_first_use ? [`⚡ ${escHtml(t.firstUse)}`] : []),
      ...(on(s, "wallet_enabled")
        ? [
            `👛 ${escHtml(t.balance)}: <b>${u.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>` +
              (u.balance >= p.price && p.price > 0
                ? ` · ✅ ${escHtml(t.walletCovers)}`
                : ""),
          ]
        : []),
    ];
    return say(
      lines.join("\n"),
      [[btn("✅ " + t.payNow, "choose:" + p.id, "success")]],
      { nav: backTo("cat:" + p.category_id) },
    );
  }

  if (
    action === "discount" ||
    action === "remdisc" ||
    action === "payback" ||
    action === "pay"
  ) {
    const active = await readState();
    const st = active?.st;
    const expectedAction =
      action === "payback"
        ? st?.action === "discount" || st?.action === "methods"
        : st?.action === "methods";
    check(expectedAction && st?.intent, "timeout");
    check(
      st.intent.key === "telegram:" + (action === "pay" ? b : a),
      "timeout",
    );
    const checkoutId = st.intent.key.split(":").at(-1);
    if (action === "discount")
      return state(
        { ...st, action: "discount" },
        `🎟 <b>${escHtml(t.discount)}</b>\n${DIV}\n${escHtml(t.enter)}`,
        [[btn("⬅️ " + t.back, "payback:" + checkoutId)]],
        { nav: [btn("❌ " + t.cancel, "home", "danger")] },
      );
    if (action === "remdisc")
      return methods({ ...st.intent, discount: undefined });
    if (action === "payback") return methods(st.intent);
    check(["card", "wallet", "gateway"].includes(a));
    await consumeState(active!.count);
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
      [
        ...((await topupMethods()).length
          ? [[btn("➕ " + t.topup, "topup", "success")]]
          : []),
        [btn("🧾 " + t.myOrders, "orders")],
      ],
      { nav: backTo("acct", t.accountHub) },
    );
  }

  if (action === "topup") {
    if (!(await topupMethods()).length)
      return say(`⚠️ ${escHtml(t.topupUnavailable)}`, [], {
        nav: backTo("wallet", t.wallet),
      });
    const min = Number(s.min_amount_wallet_topup);
    if (a) {
      const preset = integer(a, min, 1e12);
      return methods({ amount: preset, method: "card", key });
    }
    const presets = TOPUP_PRESETS.filter((p) => p >= min);
    const presetRows: Button[][] = [];
    for (let i = 0; i < presets.length; i += 2) {
      presetRows.push(
        presets.slice(i, i + 2).map((amt) =>
          btn(
            `${amt.toLocaleString(u.lang)} ${t.toman}`,
            "topup:" + amt,
            "primary",
          ),
        ),
      );
    }
    return state(
      { action: "topup" },
      [
        `➕ <b>${escHtml(t.topup)}</b>`,
        DIV,
        escHtml(t.amount),
        `${escHtml(t.minimum)}: <b>${min.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
      ].join("\n"),
      presetRows,
      { nav: backTo("wallet", t.wallet) },
    );
  }

  if (action === "renewHelp")
    return say(
      isFa
        ? "برای دیدن سرویس‌های قابل تمدید، فرمان /renew را بدون شناسه بفرستید."
        : "Send /renew without an ID to list renewable services.",
    );
  if (action === "renewList") {
    const services = await rows<{ id: string; name: string; status: string }>(
      e,
      `SELECT s.id,p.name,s.status FROM subscriptions s JOIN plans p ON p.id=s.plan_id
        JOIN orders o ON o.id=s.order_id
        WHERE s.telegram_id=? AND s.status NOT IN ('deleted','processing')
          AND p.trial=0 AND o.kind!='trial' ORDER BY s.created_at DESC LIMIT 35`,
      uid,
    );
    return say(
      services.length
        ? `🔄 <b>${escHtml(t.renew)}</b>\n${DIV}\n${isFa ? "کدام سرویس را تمدید می‌کنید؟" : "Which service do you want to renew?"}`
        : isFa
          ? "سرویسی برای تمدید ندارید."
          : "You have no renewable services.",
      services.map((svc) => [
        btn(
          `${statusDot(svc.status)} ${svc.name} · ${svc.id}`,
          "renew:" + svc.id,
        ),
      ]),
      { nav: backTo("services", t.services) },
    );
  }

  if (action === "unavailable") return unavailable();
  if (action === "support" || (action === "renew" && a)) {
    const menu = await subscriptionMenu(
      e,
      u,
      s,
      t,
      action,
      a,
      admin && !!cb && action === "renew",
    );
    if (!menu) return unavailable();
    return say(menu.text, menu.buttons, {
      nav: a ? menu.nav : home,
      silent: !!a,
    });
  }

  if (action === "services" || action === "inspect") {
    const person = action === "inspect" && admin ? integer(a) : uid;
    const [list, pendingCount] = await Promise.all([
      rows<{
        id: string;
        name: string;
        status: string;
        volume_gb: number;
        duration_days: number;
      }>(
        e,
        `SELECT s.id,p.name,s.status,p.volume_gb,p.duration_days
           FROM subscriptions s JOIN plans p ON s.plan_id=p.id
          WHERE s.telegram_id=? AND s.status!='deleted'
          ORDER BY s.created_at DESC LIMIT 35`,
        person,
      ),
      person === uid
        ? one<{ n: number }>(
            e,
            "SELECT COUNT(*) AS n FROM orders WHERE telegram_id=? AND status IN ('pending','review','failed')",
            uid,
          )
        : Promise.resolve(null),
    ]);
    const nameCounts = new Map<string, number>();
    for (const x of list)
      nameCounts.set(x.name, (nameCounts.get(x.name) || 0) + 1);
    const serviceItems = list.map((x) => {
      const dup = (nameCounts.get(x.name) || 0) > 1;
      const tag = dup ? ` #${x.id.slice(0, 4)}` : "";
      const statusText = t[x.status] || x.status;
      const fullLabel = `${statusDot(x.status)} ${x.name}${tag} · ${statusText}`;
      return { x, tag, statusText, fullLabel };
    });
    const useServiceCatalog =
      !tapped &&
      serviceItems.some(
        (item) => inlineLabelWidth(item.fullLabel) > INLINE_ONE_COL_MAX,
      );
    const extraButtons: Button[][] = [];
    if (person === uid && pendingCount?.n) {
      extraButtons.push([
        btn(`⏳ ${t.pendingOrders} (${pendingCount.n})`, "orders", "primary"),
      ]);
    }
    const intro = isFa
      ? "یکی از سرویس‌ها را برای مشاهده جزئیات انتخاب کنید:"
      : "Select a service to view details:";
    const body = !serviceItems.length
      ? `◌ ${escHtml(t.nothing)}`
      : useServiceCatalog
        ? joinHtmlLines(
            [`📦 <b>${escHtml(t.services)}</b>`, DIV, intro],
            serviceItems.map((item, i) => {
              const num = (i + 1).toLocaleString(u.lang);
              return `${statusDot(item.x.status)} <b>${num}.</b> ${escHtml(item.x.name)}${escHtml(item.tag)} · ${escHtml(item.statusText)}`;
            }),
          )
        : `📦 <b>${escHtml(t.services)}</b>\n${DIV}\n${intro}`;
    return say(
      body,
      [
        ...extraButtons,
        ...serviceItems.map((item, i) => {
          if (!useServiceCatalog)
            return [btn(item.fullLabel, "service:" + item.x.id)];
          const num = (i + 1).toLocaleString(u.lang);
          return [
            btn(
              trimInlineLabel(
                `${statusDot(item.x.status)} ${num}. ${item.x.name}${item.tag}`,
              ),
              "service:" + item.x.id,
            ),
          ];
        }),
      ],
      {
        nav:
          person !== uid
            ? backTo("usr:" + person)
            : backTo("acct", t.accountHub),
      },
    );
  }

  if (cb && (action === "signout" || action === "signoutOK")) {
    const sub = await service(e, a);
    check(sub.telegram_id === uid && sub.user_limit, "auth", 403);
    if (action === "signout") return say(
      isFa ? "همه مرورگرها از پنل خارج شوند؟ دستگاه‌های VPN همچنان فعال می‌مانند." :
        "Sign all browsers out of the portal? VPN devices will remain active.",
      [[btn(isFa ? "تأیید خروج" : "Confirm sign-out", "signoutOK:" + a, "danger")]],
      { inline: true, nav: backTo("service:" + a) });
    await e.DB.batch([
      query(e, "DELETE FROM portal_sessions WHERE subscription_id=?", a),
      query(e, "DELETE FROM portal_pairings WHERE subscription_id=?", a),
    ]);
    return renderServiceCard(a, isFa ? "همه مرورگرها خارج شدند." : "All browsers signed out.");
  }
  if (cb && (action === "deviceOK" || action === "deviceNo")) {
    const accept = action === "deviceOK";
    if (!await decideDevice(e, a, uid, accept))
      return say(isFa ? "درخواست نامعتبر یا منقضی است یا ظرفیت پر شده است." : "Request unavailable, expired or full.");
    return say(accept
      ? isFa ? "✅ دستگاه تأیید شد. اکنون ساب را در برنامه دوباره به‌روزرسانی کنید." : "Device approved. Refresh the subscription in the app."
      : isFa ? "درخواست دستگاه رد شد." : "Device declined.");
  }
  if (action === "pairInfo" || action === "pairOK" || action === "pairNo") {
    const pair = await inspectPair(e, a, uid);
    if (pair) check(portalPasswordEnabled(e) || pair.user_limit, "missing", 404);
    if (action === "pairInfo") {
      if (pair)
        return say(
          pair.user_limit ? [
            accessWarning(isFa, pair.used, pair.user_limit, false),
            `<code>${pair.alias}</code> · <code>${pair.display_code}</code>`,
            isFa ? "فقط اگر درخواست را می‌شناسید و عدد روی مرورگر یکی است، تأیید کنید." :
              "Approve only if you recognize this request and the browser code matches.",
          ].join("\n") : isFa
            ? `کد روی مرورگر: <code>${pair.display_code}</code>\nفقط اگر خودتان همین حالا در مرورگر درخواست دادید و کد یکی است، ورود را تأیید کنید.\nبا تأیید، دسترسی این دستگاه تا پایان اشتراک فعال می‌ماند و دسترسی دستگاه قبلی باطل می‌شود.`
            : `Browser code: <code>${pair.display_code}</code>\nApprove only if you started this login and the code matches.\nApproving keeps this device signed in until the subscription ends and revokes any previous device.`,
          [
            [
              btn(
                isFa ? "تأیید ورود" : "Approve sign-in",
                "pairOK:" + a,
                "success",
              ),
              btn(isFa ? "رد درخواست" : "Decline", "pairNo:" + a, "danger"),
            ],
          ],
          { fresh: true, protect_content: true, inline: true },
        );
    } else if (action === "pairNo" && cb && (await cancelPair(e, a, uid))) {
      return say(isFa ? "درخواست ورود رد شد." : "Sign-in declined.");
    } else if (action === "pairOK" && cb && pair && (await approvePair(e, a, uid))) {
      if (pair.user_limit) return say(isFa
        ? "✅ ورود به پنل تأیید شد. به مرورگر برگردید. دسترسی VPN نیاز به تأیید جداگانه دارد."
        : "Portal sign-in approved. Return to the browser. VPN access requires separate approval.");
      return say(
        isFa
          ? "ورود تأیید شد. به مرورگر برگردید. دسترسی دستگاه قبلی (در صورت وجود) باطل شد."
          : "Sign-in approved. Return to your browser. Any previous device session was revoked.",
      );
    }
    return say(
      isFa
        ? "درخواست برای این حساب نیست، منقضی شده یا قبلاً تأیید شده است."
        : "This request is unavailable, expired, or already approved.",
    );
  }

  if (action === "pw")
    return say(
      isFa
        ? "ورود با رمز حذف شد. از «سرویس‌های من» آدرس پنل را باز کنید."
        : "Password sign-in was removed. Open the portal from My Services.",
    );

  if (
    action === "inq" ||
    action === "service" ||
    action === "svcref" ||
    action === "mode" ||
    action === "svclinks" ||
    action === "svccut" ||
    action === "svccutok" ||
    action === "svctoggle" ||
    action === "svchist" ||
    action === "svcdns" ||
    action === "userdel" ||
    action === "userdelok"
  ) {
    const sub = await service(e, a);
    check(sub.telegram_id === uid || admin, "auth");
    const manage = admin && sub.telegram_id !== uid;

    if (action === "mode") {
      if (sub.trial)
        return say(`⚠️ ${escHtml(t.trialNoRenew)}`, [], {
          nav: backTo("service:" + a),
        });
      check(!manage, "auth");
      if (sub.status === "deleted" || sub.status === "processing")
        return unavailable();
      return methods({
        subscription: a,
        mode: b as Intent["mode"],
        method: "wallet",
        key,
      });
    }

    if (action === "service" || action === "svcref") {
      return renderServiceCard(
        a,
        action === "svcref" ? `✅ ${escHtml(t.refreshed)}` : "",
      );
    }

    if (action === "svclinks") {
      const { uris, dnsEndpoints, dnsEntries } = await fetchSubscriptionConfigs(e, sub.id);
      const blocks: string[] = [];
      const buttons: Button[][] = [];
      if (uris.length) {
        blocks.push(
          `📋 <b>${escHtml(t.individualConfigs)} (${uris.length})</b>`,
        );
        let acc = "";
        for (const uri of uris) {
          const line = `<code>${escHtml(uri)}</code>\n`;
          if (acc.length + line.length > 3200) {
            acc += "…";
            break;
          }
          acc += line;
        }
        blocks.push(acc.trim());
      }
      if (dnsEntries.length) {
        blocks.push(`📡 <b>${escHtml(t.dnsEndpointsShort)}</b>`);
        for (const entry of dnsEntries) {
          if (entry.label || dnsEntries.length > 1) {
            blocks.push(
              `${entry.emoji || "🌐"} <b>${escHtml(entry.label || t.dns)}</b>`,
            );
          }
          for (const [proto, addr] of Object.entries(entry.addresses)) {
            blocks.push(`• <b>${escHtml(proto)}</b>: <code>${escHtml(addr)}</code>`);
            const prefix = entry.emoji ? `${entry.emoji} ` : "📋 ";
            const btnLabel =
              entry.label && dnsEntries.length > 1
                ? `${prefix}${entry.label} · ${proto}`
                : `${prefix}${proto}`;
            buttons.push([copyBtn(btnLabel.slice(0, 48), addr)]);
          }
        }
      } else if (dnsEndpoints.length) {
        blocks.push(`📡 <b>${escHtml(t.dnsEndpointsShort)}</b>`);
        for (const ep of dnsEndpoints) {
          for (const [proto, addr] of Object.entries(ep)) {
            blocks.push(`• <b>${escHtml(proto)}</b>: <code>${escHtml(addr)}</code>`);
            buttons.push([copyBtn(`📋 ${proto}`, addr)]);
          }
        }
      }
      if (!blocks.length) blocks.push(`⚠️ ${escHtml(t.noIndividualConfigs)}`);
      else blocks.push("", `💡 ${escHtml(t.tapLinkToCopy)}`);
      return say(blocks.join("\n"), buttons.slice(0, 8), {
        inline: true,
        nav: backTo("service:" + a),
      });
    }

    if (action === "svccut") {
      check(!sub.trial && (manage || on(s, "svc_show_cut_access")), "disabled");
      return say(
        `🚫 <b>${escHtml(t.cutAccess)}</b>\n${DIV}\n⚠️ ${escHtml(t.cutAccessConfirm)}` +
          (sub.user_limit ? (isFa ? "\nهمهٔ دستگاه‌ها و مرورگرها باید دوباره تأیید شوند." : "\nAll devices and browsers will need approval again.") : ""),
        [[btn("⚠️ " + t.cutAccess, "svccutok:" + a, "danger")]],
        { inline: true, nav: backTo("service:" + a) },
      );
    }

    if (action === "svccutok") {
      check(!sub.trial && (manage || on(s, "svc_show_cut_access")), "disabled");
      await revokeServiceAccess(e, a, String(uid));
      return renderServiceCard(a, `✅ <b>${escHtml(t.cutAccessDone)}</b>`);
    }

    if (action === "svctoggle") {
      check(!sub.trial && (manage || on(s, "svc_show_toggle")), "disabled");
      const enable = b === "1";
      await toggleServiceEnabled(e, a, enable, String(uid));
      return renderServiceCard(
        a,
        enable
          ? `🟢 <b>${escHtml(t.serviceEnabledMsg)}</b>`
          : `🔴 <b>${escHtml(t.serviceDisabledMsg)}</b>`,
      );
    }

    if (action === "svchist") {
      const history = await rows<
        Pick<
          Order,
          "id" | "kind" | "amount" | "method" | "status" | "snapshot" | "created_at"
        >
      >(
        e,
        `SELECT id,kind,amount,method,status,snapshot,created_at
           FROM orders
          WHERE subscription_id=? OR id=?
          ORDER BY created_at DESC LIMIT 20`,
        a,
        a,
      );
      const lines = [
        `📜 <b>${escHtml(t.serviceHistory)}</b>`,
        `🆔 <code>${escHtml(a)}</code>`,
        DIV,
      ];
      if (!history.length) {
        lines.push(`◌ ${escHtml(t.noHistory)}`);
      } else {
        for (const h of history) {
          let modeTag = "";
          if (h.kind === "renew") {
            try {
              const snap = JSON.parse(h.snapshot) as Snapshot;
              if (snap.mode) modeTag = ` (${t[snap.mode] || snap.mode})`;
            } catch {
              /* ignore */
            }
          }
          lines.push(
            `${statusDot(h.status)} <b>${escHtml(orderKindLabel(h.kind))}${escHtml(modeTag)}</b> · ${h.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}`,
            `   🗓 ${escHtml(fmtDate(h.created_at, true))} · ${escHtml(t[h.status] || h.status)}`,
          );
        }
      }
      return say(lines.join("\n"), [], {
        inline: true,
        nav: backTo("service:" + a),
      });
    }

    if (action === "svcdns") {
      check(!manage && on(s, "manual_ip"), "disabled");
      const ls = await links(e, a);
      const dnsLink = ls.find(
        (x) => x.kind === "dn3-ui" && x.status !== "deleted",
      );
      check(dnsLink, "missing", 404);
      return state(
        { action: "manualip", value: String(dnsLink.id), subscription: a },
        [
          `📡 <b>${escHtml(t.manualIpBtn)}</b>`,
          DIV,
          ...(dnsLink.client_ip
            ? [`🌐 ${escHtml(t.registered)}: <code>${escHtml(dnsLink.client_ip)}</code>`]
            : []),
          escHtml(t.manualIpPrompt),
        ].join("\n"),
        [],
        { nav: backTo("service:" + a) },
      );
    }

    if (action === "userdel") {
      check(!manage && on(s, "svc_show_delete"), "disabled");
      return say(
        `🗑 <b>${escHtml(t.delete)}</b>\n${DIV}\n⚠️ ${escHtml(t.deleteServiceConfirm)}`,
        [[btn("⚠️ " + t.delete, "userdelok:" + a, "danger")]],
        { inline: true, nav: backTo("service:" + a) },
      );
    }

    if (action === "userdelok") {
      check(!manage && on(s, "svc_show_delete"), "disabled");
      await removeService(e, a);
      await audit(e, String(uid), "user-delete:" + a);
      return say(
        `✅ <b>${escHtml(t.serviceDeletedMsg)}</b>`,
        [[btn("📦 " + t.services, "services", "primary")]],
        { inline: true },
      );
    }

    // action === "inq" — Shopvpn-style 2-column live inquiry card
    const [ls, metaRow] = await Promise.all([
      links(e, a),
      one<{ name: string; created_at: number }>(
        e,
        "SELECT p.name,s.created_at FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.id=?",
        a,
      ),
    ]);
    const vpnPanels = [
      ...new Set(ls.filter((l) => l.kind === "3x-ui").map((l) => l.panel_id)),
    ];
    const [values, onlineMaps] = await Promise.all([
      Promise.all(
        ls.map(async (l) => ({
          l,
          stats: await usage(e, l).catch(() => undefined),
        })),
      ),
      Promise.all(
        vpnPanels.map(async (pid) => {
          try {
            const p = await provider(e, pid);
            if (p.kind !== "3x-ui") return [pid, null] as const;
            const list = await p.getOnlineClients();
            return [pid, new Set(list || [])] as const;
          } catch {
            return [pid, null] as const;
          }
        }),
      ),
    ]);
    const onlineByPanel = new Map(onlineMaps);
    const pooled = sub.quota_bytes !== null;
    const kb: Button[][] = [];
    const inqNotes: string[] = [];
    const pushPair = (label: string, value: string) => {
      if (
        inlineLabelWidth(label) <= INLINE_TWO_COL_MAX &&
        inlineLabelWidth(value) <= INLINE_TWO_COL_MAX
      ) {
        kb.push([btn(label, "noop"), btn(value, "noop")]);
        return;
      }
      const combined = `${label}: ${value}`;
      if (inlineLabelWidth(combined) > INLINE_ONE_COL_MAX) {
        inqNotes.push(`${escHtml(label)}: <b>${escHtml(value)}</b>`);
      }
      kb.push([btn(trimInlineLabel(combined), "noop")]);
    };
    if (metaRow) {
      pushPair("🎫 " + t.plan, metaRow.name);
      pushPair("🗓 " + t.purchaseDate, fmtDate(metaRow.created_at));
    }
    if (pooled) {
      const q = sharedUsage(sub.quota_bytes!, values);
      const qUsed = q.up + q.down;
      const qTotal = q.total
        ? formatBytesSmart(q.total, GiB, isFa)
        : t.unlimited;
      const qRem = q.total
        ? formatBytesSmart(Math.max(0, q.total - qUsed), GiB, isFa)
        : t.unlimited;
      pushPair("📊 " + t.sharedQuota, qTotal);
      pushPair("📉 " + t.used, formatBytesSmart(qUsed, GiB, isFa));
      pushPair("🪫 " + t.remaining, qRem);
    }
    for (const { l, stats: v } of values) {
      if (!v) {
        pushPair("📡 " + l.kind, "🔴 " + t.offline);
        continue;
      }
      const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
      const used =
        l.kind === "dn3-ui" || pooled ? metered(l, v.up + v.down) : v.up + v.down;
      const rem = v.total
        ? formatBytesSmart(Math.max(0, v.total - used), unit, isFa)
        : t.unlimited;
      const exp =
        v.expiry > 0
          ? `${fmtDate(v.expiry - 1)} (${Math.max(0, Math.ceil((v.expiry - Date.now()) / DAY))} ${t.days})`
          : v.expiry < 0
            ? t.onHold
            : l.kind === "dn3-ui" && l.duration_days
              ? `${l.duration_days} ${t.days} (${t.afterIp})`
              : t.unlimited;
      pushPair("⚡️ " + l.kind, `${statusDot(v.status)} ${t[v.status] || v.status}`);
      if (l.kind === "3x-ui" && l.external_client_id) {
        const onlineSet = onlineByPanel.get(l.panel_id);
        const onlineText =
          onlineSet === null || onlineSet === undefined
            ? `❔ ${t.unknownStatus}`
            : onlineSet.has(l.external_client_id)
              ? `🟢 ${t.onlineNow}`
              : `⚪️ ${t.offlineNow}`;
        pushPair("📡 " + t.liveConnection, onlineText);
      }
      if (l.kind === "dn3-ui") {
        pushPair("🌐 " + t.registered, l.client_ip || t.ipUnsetShort);
        if (l.ip_expires_at > 0) {
          pushPair("⏱ " + t.ipLeaseEnds, fmtDate(l.ip_expires_at, true));
        }
      }
      pushPair("⬆️ " + t.upload, formatBytesSmart(v.up, unit, isFa));
      pushPair("⬇️ " + t.downloadLabel, formatBytesSmart(v.down, unit, isFa));
      if (!pooled) {
        pushPair(
          "🔋 " + t.total,
          v.total ? formatBytesSmart(v.total, unit, isFa) : t.unlimited,
        );
        pushPair("🪫 " + t.remaining, rem);
      }
      pushPair("📅 " + t.expires, exp);
    }
    kb.push([btn("♻️ " + t.refresh, "inq:" + a)]);
    return say(
      inqNotes.length
        ? joinHtmlLines([`📋 <b>${escHtml(t.inquiry)}</b>`, DIV], inqNotes)
        : `📋 <b>${escHtml(t.inquiry)}</b>`,
      kb,
      {
        inline: true,
        nav: backTo("service:" + a),
      },
    );
  }

  if (action === "tclose" || action === "treopen") {
    const tid = integer(a);
    const next = action === "tclose" ? "closed" : "open";
    await setTicketStatus(e, tid, next, admin ? undefined : uid);
    return say(
      `✅ <b>${escHtml(next === "closed" ? t.closed : t.reopened)}</b> · <code>#${tid}</code>`,
      [[btn("📂 #" + tid, (admin ? "aticket:" : "ticket:") + tid, "primary")]],
      { nav: backTo(admin ? "adm:tickets" : "support") },
    );
  }

  if (action === "ticket" || (action === "aticket" && admin)) {
    const tid = integer(a, 0);
    const isAdminView = action === "aticket";
    const subscription = !tid && !isAdminView ? b : undefined;
    if (!tid) check(on(s, "support_ticket_new_enabled"), "disabled");
    if (subscription && !(await subscriptionSummary(e, uid, subscription)))
      return unavailable();
    const row = tid
      ? await one<{ status: string; telegram_id: number; created_at: number }>(
          e,
          "SELECT status,telegram_id,created_at FROM tickets WHERE id=?",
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
          ...(row?.created_at ? [`🗓 ${escHtml(fmtDate(row.created_at, true))}`] : []),
          DIV,
          ...thread.map(
            (x) =>
              `${x.admin ? "🛠 <b>" + escHtml(t.supportReply) + ":</b>" : "👤 <b>" + escHtml(isAdminView ? t.user : t.youLabel) + ":</b>"} ${escHtml(x.body)}`,
          ),
        ]
      : [
          `🎫 <b>${escHtml(t.newTicket)}</b>`,
          ...(subscription
            ? [
                `🆔 ${escHtml(t.subscriptionId)}: <code>${escHtml(subscription)}</code>`,
              ]
            : []),
        ];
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
      {
        action: isAdminView ? "reply" : "ticket",
        value: String(tid),
        subscription,
      },
      lines.join("\n") + `\n\n✍️ ${escHtml(t.message)}:`,
      extraBtns,
      {
        nav: backTo(
          isAdminView
            ? "adm:tickets"
            : subscription
              ? "support:" + subscription
              : "support",
        ),
      },
    );
  }

  check(admin, "auth");

  if (action === "admin") {
    const todayStart = tehranDayStart(Date.now());
    const counts = await required<{
      review: number;
      failed: number;
      tickets: number;
      users: number;
      subs: number;
      offline: number;
      revenueToday: number;
    }>(
      e,
      `SELECT
        (SELECT COUNT(*) FROM orders WHERE status='review') AS review,
        (SELECT COUNT(*) FROM orders WHERE status='failed') AS failed,
        (SELECT COUNT(*) FROM tickets WHERE status='open') AS tickets,
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM subscriptions WHERE status IN ('active','pending_ip')) AS subs,
        (SELECT COUNT(*) FROM panels WHERE enabled=1 AND health='offline') AS offline,
        (SELECT COALESCE(SUM(amount),0) FROM orders WHERE status IN ('paid','processing','fulfilled') AND created_at>=?) AS revenueToday`,
      todayStart,
    );
    const badge = (n: number) => (n ? ` (${n})` : "");
    return say(
      [
        `⚙️ <b>${escHtml(t.admin)}</b>`,
        DIV,
        `💰 ${escHtml(t.revenueToday)}: <b>${counts.revenueToday.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>`,
        `👥 ${escHtml(t.users)}: <b>${counts.users}</b> · 📦 ${escHtml(t.activeSubs)}: <b>${counts.subs}</b>`,
        `🔔 ${escHtml(t.pendingReview)}: <b>${counts.review}</b> · ${escHtml(t.failedOrders)}: <b>${counts.failed}</b> · ${escHtml(t.openTickets)}: <b>${counts.tickets}</b>` +
          (counts.offline
            ? `\n🔴 ${escHtml(t.offlinePanels)}: <b>${counts.offline}</b>`
            : ""),
      ].join("\n"),
      [
        adminWeb,
        [btn("━━ " + t.salesGroup + " ━━", "noop")],
        [
          btn(
            `📦 ${t.orders}${badge(counts.review + counts.failed)}`,
            "adm:orders",
            counts.review ? "primary" : undefined,
          ),
          btn(
            `🎫 ${t.tickets}${badge(counts.tickets)}`,
            "adm:tickets",
            counts.tickets ? "primary" : undefined,
          ),
        ],
        [btn("━━ " + t.catalogGroup + " ━━", "noop")],
        [
          btn(
            `🖥 ${t.panels}${badge(counts.offline)}`,
            "adm:panels",
            counts.offline ? "danger" : undefined,
          ),
          btn("📂 " + t.categories, "adm:categories"),
        ],
        [
          btn("👥 " + t.users, "adm:users"),
          btn("📣 " + t.broadcast, "adm:broadcast"),
        ],
        [btn("━━ " + t.systemGroup + " ━━", "noop")],
        [
          btn("⚙️ " + t.settings, "adm:settings"),
          btn("🌐 " + t.languages, "adm:languages"),
        ],
        [
          btn("💾 " + t.backup, "adm:backup"),
          btn("♻️ " + t.restore, "adm:restore", "danger"),
        ],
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
    if (a === "usrsearch")
      return state(
        { action: "usrsearch" },
        `🔍 <b>${escHtml(t.searchUser)}</b>\n${DIV}\n${escHtml(t.searchUserPrompt)}`,
        [],
        { nav: backTo("adm:users", t.users) },
      );
    if (a === "users") {
      const users = await rows<User>(
        e,
        "SELECT * FROM users ORDER BY rowid DESC LIMIT 20",
      );
      return say(
        `👥 <b>${escHtml(t.users)}</b>`,
        [
          [btn("🔍 " + t.searchUser, "adm:usrsearch", "primary")],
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
        `SELECT * FROM orders
          WHERE status IN ('review','failed','pending') AND archived_at IS NULL
          ORDER BY CASE status WHEN 'review' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END, updated_at DESC LIMIT 15`,
      );
      return say(
        pending.length
          ? `📦 <b>${escHtml(t.orders)}</b>`
          : `✅ ${escHtml(t.allClear)}`,
        [
          adminWeb,
          ...pending.map((o) => [
            btn(
              `${statusDot(o.status)} ${o.id} · ${o.amount.toLocaleString(u.lang)} · ${t[o.status] || o.status}`,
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
          btn(
            `${statusDot(x.status)} #${x.id} · ${t[x.status]}`,
            "aticket:" + x.id,
          ),
        ]),
        { nav: backTo("admin", t.admin) },
      );
    }
    if (a === "broadcast")
      return state(
        { action: "broadcast" },
        `📣 <b>${escHtml(t.broadcast)}</b>\n${DIV}\n${escHtml(t.enter)}`,
        [],
        { nav: backTo("admin", t.admin) },
      );
    if (a === "categories")
      return state(
        { action: "category" },
        `📂 <b>${escHtml(t.categories)}</b>\n${escHtml(t.name)}`,
        [adminWeb],
        { nav: backTo("admin", t.admin) },
      );
    if (a === "backup") {
      const [list, status] = await Promise.all([
        rows<Item & { kind: string; enabled: number }>(
          e,
          "SELECT id,name,kind,enabled FROM panels LIMIT 25",
        ),
        lastBackupStatus(e),
      ]);
      const statusLines = [
        `💾 <b>${escHtml(t.backups)}</b>`,
        DIV,
        `⏱ ${escHtml(t.backupEveryHours)}: <b>${on(s, "backup_enabled") ? `${escHtml(s.backup_interval_hours)} ${escHtml(t.hours)}` : escHtml(t.disabled)}</b>`,
        ...(s.backup_secondary_chat_id
          ? [`📨 ${escHtml(t["setting.backup_secondary_chat_id"])}: <code>${escHtml(s.backup_secondary_chat_id)}</code>`]
          : []),
        ...(status
          ? [
              `${status.ok ? "🟢" : "🔴"} ${escHtml(t.backupLastRun)}: ${escHtml(fmtDate(status.at, true))} (#${status.panel})`,
            ]
          : []),
      ];
      return say(
        statusLines.join("\n"),
        [
          [
            btn("🗄 " + t.store, "backup:0", "primary"),
            btn("📦 " + t.backupAll, "backupall", "success"),
          ],
          [btn("⏱ " + t.backupSchedule, "bkpint")],
          ...list.map((x) => [
            btn(`🖥 ${x.name} (${x.kind})`, "backup:" + x.id),
          ]),
          adminWeb,
        ],
        { nav: backTo("admin", t.admin) },
      );
    }
    if (a === "panels" || a === "restore") {
      const list = await rows<Item & { health?: string; enabled?: number }>(
        e,
        "SELECT id,name,health,enabled FROM panels LIMIT 25",
      );
      return say(
        `<b>${escHtml(t[a])}</b>`,
        [
          adminWeb,
          ...(a === "restore"
            ? [[btn("🗄 " + t.store, "restore:0", "primary")]]
            : []),
          ...list.map((x) => [
            btn(
              `${a === "panels" ? (x.enabled ? statusDot(x.health || "pending") : "⚪️") + " " : "🖥 "}${x.name}`,
              (a === "panels" ? "test" : "restore") + ":" + x.id,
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

  if (action === "bkpint") {
    const enabled = on(s, "backup_enabled");
    const cur = s.backup_interval_hours || "24";
    return say(
      [
        `⏱ <b>${escHtml(t.backupSchedule)}</b>`,
        DIV,
        `${enabled ? "🟢" : "🔴"} ${escHtml(t["setting.backup_enabled"])}: <b>${escHtml(enabled ? t.enabled : t.disabled)}</b>`,
        `⏱ ${escHtml(t.backupEveryHours)}: <b>${escHtml(cur)} ${escHtml(t.hours)}</b>`,
      ].join("\n"),
      [
        [
          btn(
            (enabled ? "🔴 " + t.disable : "🟢 " + t.enable) +
              " · " +
              t["setting.backup_enabled"],
            "bkpset:toggle",
            enabled ? "danger" : "success",
          ),
        ],
        [
          btn((cur === "6" ? "✅ " : "") + "6 " + t.hours, "bkpset:6"),
          btn((cur === "12" ? "✅ " : "") + "12 " + t.hours, "bkpset:12"),
        ],
        [
          btn((cur === "24" ? "✅ " : "") + "24 " + t.hours, "bkpset:24"),
          btn((cur === "48" ? "✅ " : "") + "48 " + t.hours, "bkpset:48"),
        ],
      ],
      { nav: backTo("adm:backup", t.backup) },
    );
  }

  if (action === "bkpset") {
    if (a === "toggle") {
      await adminWrite(e, "settings", {
        backup_enabled: !on(s, "backup_enabled"),
      });
    } else {
      const h = integer(a, 1, 720);
      await adminWrite(e, "settings", {
        backup_enabled: true,
        backup_interval_hours: h,
      });
    }
    await audit(e, String(uid), "backup-schedule");
    return say(`✅ <b>${escHtml(t.saved)}</b>`, [], {
      nav: backTo("adm:backup", t.backup),
    });
  }

  if (action === "bcastok") {
    const active = await readState();
    check(active?.st.action === "broadcast_confirm" && active.st.value, "timeout");
    await consumeState(active.count);
    return perform("broadcast", { body: active.st.value }, "admin", t.admin);
  }

  if (action === "review") {
    const o = await getOrder(e, a);
    const [buyer, planRow, stats] = await Promise.all([
      one<User>(e, "SELECT * FROM users WHERE telegram_id=?", o.telegram_id),
      o.plan_id
        ? one<{ name: string }>(
            e,
            "SELECT name FROM plans WHERE id=?",
            o.plan_id,
          )
        : Promise.resolve(null),
      one<{ subs: number; orders: number }>(
        e,
        `SELECT
          (SELECT COUNT(*) FROM subscriptions WHERE telegram_id=? AND status IN ('active','pending_ip')) AS subs,
          (SELECT COUNT(*) FROM orders WHERE telegram_id=? AND status='fulfilled') AS orders`,
        o.telegram_id,
        o.telegram_id,
      ),
    ]);
    const caption = [
      `${statusDot(o.status)} <b>${escHtml(t.order)}</b> · <code>${escHtml(o.id)}</code>`,
      DIV,
      `📌 ${escHtml(t.kind)}: <b>${escHtml(orderKindLabel(o.kind))}</b>${planRow ? " · " + escHtml(planRow.name) : ""}`,
      `👤 ${buyer ? escHtml(buyer.name) + " · " : ""}<code>${o.telegram_id}</code>`,
      ...(buyer
        ? [
            `👛 ${escHtml(t.balance)}: <b>${buyer.balance.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>` +
              (stats
                ? ` · 📦 ${stats.subs} · 🧾 ${stats.orders}`
                : ""),
          ]
        : []),
      `💰 <b>${o.amount.toLocaleString(u.lang)} ${escHtml(t.toman)}</b>` +
        (o.discount ? ` · 🎟 <code>${escHtml(o.discount)}</code>` : ""),
      `🗓 ${escHtml(fmtDate(o.created_at, true))}`,
      ...(o.receipt ? ["", escHtml(o.receipt)] : []),
    ].join("\n");
    const buttons: Button[][] =
      o.status === "failed"
        ? [[btn("🔄 " + t.retry, "retry:" + a, "primary")]]
        : o.status === "pending" && o.method === "card"
          ? [
              [btn("❌ " + t.orderCancel, "acancel:" + a, "danger")],
              [btn("👤 " + t.user, "usr:" + o.telegram_id)],
            ]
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
    buttons.push(backTo("adm:orders", t.orders));
    return send(e, uid, caption, buttons, o.photo, { parse_mode: "HTML" });
  }

  if (action === "acancel")
    return perform("order_cancel", { id: a }, "adm:orders", t.orders);

  if (action === "approve" || action === "reject" || action === "retry")
    return perform(action, { id: a }, "adm:orders", t.orders);

  if (action === "sec") return renderSection(integer(a, 0));

  if (action === "setval") {
    const idx = integer(a, 0);
    const f = fields[idx];
    check(f && f.type !== "secret");
    const allowed =
      f.key === "main_menu_columns"
        ? ["1", "2"]
        : SELECT_CHOICES[f.type];
    check(allowed && allowed.includes(b));
    await adminWrite(e, "settings", {
      [f.key]: f.key === "main_menu_columns" ? Number(b) : b,
    });
    await audit(e, String(uid), "settings");
    const fresh = await settings(e, true);
    Object.assign(s, fresh);
    const secIdx = schema.findIndex((sec) =>
      sec.fields.some((x) => x.key === f.key),
    );
    return renderSection(secIdx >= 0 ? secIdx : 0, `✅ <b>${escHtml(t.saved)}</b>`);
  }

  if (action === "set") {
    const idx = integer(a, 0);
    const f = fields[idx];
    check(f && f.type !== "secret");
    const secIdx = schema.findIndex((sec) =>
      sec.fields.some((x) => x.key === f.key),
    );
    if (f.type === "boolean") {
      await adminWrite(e, "settings", { [f.key]: !on(s, f.key) });
      await audit(e, String(uid), "settings");
      const fresh = await settings(e, true);
      Object.assign(s, fresh);
      return renderSection(secIdx >= 0 ? secIdx : 0, `✅ <b>${escHtml(t.saved)}</b>`);
    }
    const choices =
      f.key === "main_menu_columns" ? ["1", "2"] : SELECT_CHOICES[f.type];
    if (choices) {
      return say(
        `⚙️ <b>${escHtml(t["setting." + f.key])}</b>\n${DIV}\n<code>${escHtml(s[f.key] || "—")}</code>`,
        choices.map((opt) => [
          btn(
            `${s[f.key] === opt ? "✅ " : ""}${t[opt] || opt}`,
            `setval:${idx}:${opt}`,
            s[f.key] === opt ? "primary" : undefined,
          ),
        ]),
        { nav: backTo(secIdx >= 0 ? "sec:" + secIdx : "adm:settings", t.back) },
      );
    }
    return state(
      { action: "setting", value: f.key },
      `✏️ <b>${escHtml(t["setting." + f.key])}</b>\n<code>${escHtml(s[f.key] || "—")}</code>\n${escHtml(t.enter)}`,
      [],
      { nav: backTo(secIdx >= 0 ? "sec:" + secIdx : "adm:settings", t.settings) },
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

  if (action === "ban")
    return perform("ban", { telegram_id: a, banned: +b }, "usr:" + a, t.user);
  if (action === "adjust")
    return state(
      { action: "adjust", value: a },
      `💰 <b>${escHtml(t.adjust)}</b>`,
      [],
      { nav: backTo("usr:" + a) },
    );
  if (action === "msg")
    return state(
      { action: "msg", value: a },
      `✉️ <b>${escHtml(t.directMessage)}</b>\n${escHtml(t.enter)}`,
      [],
      { nav: backTo("usr:" + a) },
    );
  if (action === "ar")
    return perform("renew", { id: a, mode: b, key }, "service:" + a, t.services);
  if (action === "askdel")
    return say(
      `⚠️ <b>${escHtml(t.confirm)}</b>`,
      [[btn("🗑 " + t.delete, "delete:" + a, "danger")]],
      { nav: backTo("service:" + a) },
    );
  if (action === "delete") return perform("delete", { id: a });
  if (action === "backupall") {
    const results = await backupAll(e);
    await audit(e, String(uid), "backup-all");
    return say(
      [
        `💾 <b>${escHtml(t.backupAll)}</b>`,
        DIV,
        ...results.map(
          (r) =>
            `${r.ok ? "✅" : "❌"} ${escHtml(r.id === 0 ? t.store : r.name)}`,
        ),
      ].join("\n"),
      [],
      { nav: backTo("adm:backup", t.backup) },
    );
  }
  if (action === "backup") {
    await sendBackup(e, integer(a || 0, 0));
    return say(`✅ <b>${escHtml(t.saved)}</b>`, [], {
      nav: backTo("adm:backup", t.backup),
    });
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
  if (action === "restoreok") {
    check(e.OWNER_ID === String(uid), "auth");
    const active = await readState();
    check(
      active?.st.action === "restore_confirm" &&
        active.st.value === (a || "0") &&
        active.st.extra,
      "timeout",
    );
    await consumeState(active.count);
    const panelId = integer(active.st.value, 0);
    await restoreTelegram(e, panelId, active.st.extra, panelId === 0);
    await audit(e, String(uid), "restore:" + panelId);
    return say(`✅ <b>${escHtml(t.saved)}</b>`, [backTo("admin", t.admin)]);
  }
  return say(`⚠️ ${escHtml(t.invalid)}`);
}
