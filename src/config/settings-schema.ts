import {
  check,
  https,
  open,
  seal,
  query,
  rows,
  cache,
  type Env,
} from "../core";
type Field = [
  key: string,
  english: string,
  persian: string,
  initial: string | number | boolean,
  kind?: "secret" | "url" | "text" | "theme",
];
const sections: Record<string, Field[]> = {
  store: [
    ["store_name", "Store name", "نام فروشگاه", "Telsel"],
    ["welcome_text", "Welcome message", "پیام خوش‌آمد", ""],
    ["buy_text", "Purchase guide", "راهنمای خرید", ""],
    ["contact_text", "Support message", "متن پشتیبانی", ""],
    ["after_buy_text", "Card payment instructions", "راهنمای پرداخت کارتی", ""],
    [
      "force_join_channel",
      "Required channel (@name)",
      "کانال اجباری (@name)",
      "",
    ],
    ["force_join_enabled", "Require channel membership", "عضویت اجباری", false],
    ["miniapp_enabled", "Mini App", "مینی‌اپ", true],
    ["btn_buy", "Buy label", "عنوان خرید", ""],
    ["btn_wallet", "Wallet label", "عنوان کیف پول", ""],
    ["btn_my_orders", "Services label", "عنوان سرویس‌ها", ""],
    ["buy_enabled", "Purchases", "خرید", true],
    ["wallet_enabled", "Wallet", "کیف پول", true],
    ["test_enabled", "One free trial", "یک تست رایگان", false],
    ["support_ticket_new_enabled", "New support tickets", "تیکت جدید", true],
  ],
  delivery: [
    [
      "delivery_message_template_default",
      "Delivery · {name} {url} {days} {gb}",
      "پیام تحویل · {name} {url} {days} {gb}",
      "{name}\n{url}",
    ],
    ["delivery_message_template_3xui", "VPN delivery", "پیام تحویل VPN", ""],
    [
      "delivery_message_template_dn3ui",
      "Smart DNS delivery",
      "پیام تحویل DNS",
      "",
    ],
  ],
  payment: [
    ["card_to_card_enabled", "Card transfer", "کارت به کارت", true],
    ["card_holder", "Card holder", "صاحب کارت", ""],
    ["card_number", "Card number", "شماره کارت", ""],
    ["card_bank_name", "Bank", "نام بانک", ""],
    ["min_amount_wallet_topup", "Minimum top-up", "حداقل شارژ", 1000],
    [
      "discount_order_expiry_minutes",
      "Unpaid order lifetime (min)",
      "مهلت سفارش پرداخت‌نشده به دقیقه",
      60,
    ],
    ["crypto_payment_enabled", "HTTP gateway", "درگاه آنلاین", false],
    ["gateway_url", "Invoice URL", "نشانی ساخت صورتحساب", "", "url"],
    ["gateway_secret", "Signing secret", "کلید امضای درگاه", "", "secret"],
  ],
  brand: [
    ["dsub_brand", "Profile title", "نام اشتراک", ""],
    ["dsub_logo_url", "Logo URL", "نشانی لوگو", "", "url"],
    ["dsub_notice", "Announcement", "اطلاعیه", ""],
    ["dsub_support_url", "Support URL", "نشانی پشتیبانی", "", "url"],
    ["dsub_footer_text", "Footer", "پاورقی", ""],
    ["dsub_theme", "Theme", "پوسته", "auto", "theme"],
    ["dsub_show_configs", "Show configs", "نمایش کانفیگ", true],
    ["dsub_show_chart", "Usage bar", "نوار مصرف", true],
    ["dsub_show_qr", "Show QR", "نمایش QR", true],
    ["dsub_show_apps", "Show imports", "ورود به برنامه‌ها", true],
    ["manual_ip", "Allow manual IP", "اجازهٔ آی‌پی دستی", false],
  ],
  maintenance: [
    ["backup_enabled", "Scheduled backups", "پشتیبان خودکار", true],
    [
      "backup_interval_hours",
      "Backup interval (hours)",
      "فاصله پشتیبان‌گیری به ساعت",
      24,
    ],
    ["renewal_reminder_enabled", "Expiry reminder", "هشدار انقضا", true],
    ["renewal_reminder_days_before", "Days before expiry", "روز تا انقضا", 3],
    ["expired_delete_days", "Cleanup delay (days)", "تأخیر حذف به روز", 7],
    ["panel_health_enabled", "Panel health checks", "بررسی سلامت پنل", true],
    ["ai_enabled", "Workers AI translations", "ترجمه با Workers AI", false],
  ],
};
export const schema = Object.entries(sections).map(([section, list]) => ({
  section,
  fields: list.map(([key, en, fa, initial, kind]) => ({
    key,
    en,
    fa,
    initial,
    type: kind || typeof initial,
  })),
}));
export const fields = schema.flatMap((s) => s.fields);
export type Settings = Record<string, string>;
export const defaults: Settings = Object.fromEntries(
  fields.map((f) => [f.key, String(f.initial)]),
);
export const on = (s: Settings, k: string) => s[k] === "true";
export async function settings(e: Env, fresh = false) {
  const load = async () => ({
    ...defaults,
    ...Object.fromEntries(
      (
        await rows<{ key: string; value: string }>(
          e,
          "SELECT key,value FROM settings WHERE key<>'gateway_secret'",
        )
      ).map((r) => [r.key, r.value]),
    ),
  });
  return fresh ? load() : cache<Settings>(e, "settings", load, 60);
}
export async function gatewaySecret(e: Env) {
  const v = await query(
    e,
    "SELECT value FROM settings WHERE key='gateway_secret'",
  ).first<string>("value");
  check(v, "setup");
  return open(e, v, "gateway");
}
export async function saveSettings(e: Env, values: Record<string, unknown>) {
  const entries = Object.entries(values);
  check(entries.length && entries.length <= fields.length);
  const changes: Settings = {};
  for (const [k, x] of entries) {
    const f = fields.find((f) => f.key === k);
    check(f && ["string", "number", "boolean"].includes(typeof x));
    let v = String(x).trim();
    check(v.length <= 2000);
    if (f.type === "boolean") check(["true", "false"].includes(v));
    if (f.type === "number")
      check(
        /^\d{1,10}$/.test(v) &&
          Number(v) >= (k === "expired_delete_days" ? 0 : 1),
      );
    if (f.type === "theme") check(["auto", "dark", "light"].includes(v));
    if (f.type === "url" && v) v = https(v);
    if (k === "force_join_channel" && v) check(/^@[a-zA-Z0-9_]{4,32}$/.test(v));
    if (f.type === "secret") {
      if (!v) continue;
      check(v.length >= 24);
      v = await seal(e, v, "gateway");
    }
    changes[k] = v;
  }
  const next = { ...(await settings(e, true)), ...changes };
  check(
    next.store_name &&
      (!on(next, "force_join_enabled") || next.force_join_channel),
  );
  if (Object.keys(changes).length)
    await e.DB.batch(
      Object.entries(changes).map(([key, value]) =>
        query(e, "INSERT OR REPLACE INTO settings VALUES(?,?)", key, value),
      ),
    );
  await e.CACHE.delete("settings").catch(() => undefined);
}
