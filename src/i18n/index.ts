import { cache, check, field, query, rows, type Env } from "../core";
import { fields, on, settings } from "../config/settings-schema";
const text: Record<string, [string, string]> = {
  dashboard: ["پیشخوان", "Overview"],
  start: ["راه‌اندازی فروشگاه", "Store setup"],
  storeIntro: [
    "طرح‌ها، اشتراک‌ها و پرداخت‌های خود را مدیریت کنید.",
    "Manage plans, subscriptions and payments.",
  ],
  activePanels: ["پنل‌های فعال", "Active panels"],
  recent: ["سفارش‌های اخیر", "Recent orders"],
  pendingReview: ["رسیدهای منتظر تأیید", "Receipts to review"],
  configure: ["پیکربندی", "Configure"],
  orderId: ["شناسهٔ سفارش", "Order ID"],
  botLink: ["ورود به ربات", "Open Telegram bot"],
  bundle: ["بستهٔ ترکیبی", "Bundle"],
  testPlan: ["طرح تست", "Trial plan"],
  selectTarget: [
    "حداکثر سه پنل، با انتخاب ورودی‌ها یا گروه‌ها",
    "Choose up to three panels and their inbounds or groups",
  ],
  all: ["همه", "All"],
  helpBackup: [
    "نسخهٔ فروشگاه رمزگذاری می‌شود. کلید رمزنگاری را جدا نگه دارید.",
    "The store snapshot is encrypted. Keep your encryption key separately.",
  ],
  target: ["مقصد", "Target"],
  overviewHint: ["وضعیت فروشگاه در یک نگاه", "Store activity at a glance"],
  daysLeft: ["روز باقی‌مانده", "Days left"],
  first: ["شروع", "Get started"],
  topupHint: [
    "پس از تأیید پرداخت، مبلغ به کیف پول اضافه می‌شود.",
    "Your balance updates after payment confirmation.",
  ],
  debit: ["خرید با کیف پول", "Wallet purchase"],
  buyPlan: ["انتخاب طرح", "Select plan"],
  textReceipt: ["متن رسید یا شماره پیگیری", "Receipt or transfer reference"],
  noService: ["هنوز سرویسی ندارید.", "You have no services yet."],
  startBot: [
    "برای خرید و مدیریت اشتراک از ربات تلگرام وارد شوید.",
    "Open the Telegram bot to buy and manage services.",
  ],
  adminHint: ["برای مدیریت فروشگاه وارد شوید.", "Sign in to manage the store."],
  addLanguage: ["افزودن زبان", "Add language"],
  rtl: ["راست به چپ", "Right to left"],
  photo: ["تصویر رسید", "Receipt photo"],
  waiting: ["در انتظار", "Waiting"],
  retryHint: [
    "پس از بررسی وضعیت پنل دوباره تلاش کنید.",
    "Check the panel before retrying.",
  ],
  connection: ["ارتباط با پنل", "Panel connection"],
  expiresAt: ["تاریخ انقضا", "Expiry date"],
  backups: ["پشتیبان‌گیری و بازیابی", "Backup and restore"],
  adminRenew: ["تمدید بدون کسر از کیف پول", "Renew without a wallet charge"],
  backupDone: [
    "ارسال به تلگرام در صف قرار گرفت.",
    "Queued for Telegram delivery.",
  ],
  done: ["انجام شد", "Done"],
  guide: ["راهنما", "Guide"],
  selectCategory: ["انتخاب دسته", "Select category"],
  manualPayment: ["پرداخت دستی", "Manual payment"],
  trialOnce: ["یک بار برای هر کاربر", "Once per user"],
  welcome: ["به فروشگاه خوش آمدید", "Welcome to the store"],
  home: ["خانه", "Home"],
  store: ["فروشگاه", "Shop"],
  buy: ["خرید سرویس", "Buy service"],
  services: ["سرویس‌های من", "My services"],
  wallet: ["کیف پول", "Wallet"],
  topup: ["شارژ کیف پول", "Top up"],
  balance: ["موجودی", "Balance"],
  amount: ["مبلغ به تومان", "Amount in toman"],
  toman: ["تومان", "toman"],
  category: ["دسته", "Category"],
  categories: ["دسته‌ها", "Categories"],
  plans: ["طرح‌ها", "Plans"],
  noPlans: [
    "فعلاً طرحی برای خرید موجود نیست.",
    "No plans are available for purchase right now.",
  ],
  noTrials: [
    "فعلاً طرح آزمایشی موجود نیست.",
    "No trial plans are available right now.",
  ],
  plan: ["طرح", "Plan"],
  trial: ["تست رایگان", "Free trial"],
  discount: ["کد تخفیف", "Discount code"],
  discounts: ["تخفیف‌ها", "Discounts"],
  pay: ["پرداخت", "Pay"],
  payment: ["پرداخت‌ها", "Payments"],
  gateway: ["درگاه آنلاین", "Online checkout"],
  card: ["کارت به کارت", "Card transfer"],
  receipt: ["تصویر یا متن رسید را بفرستید", "Send a photo or text receipt"],
  review: ["در انتظار بررسی رسید", "Receipt under review"],
  pending: ["در انتظار پرداخت", "Awaiting payment"],
  paid: ["پرداخت شده", "Paid"],
  rejected: ["رد شده", "Rejected"],
  failed: ["نیاز به بررسی", "Needs review"],
  processing: ["در حال آماده‌سازی", "Processing"],
  fulfilled: ["تکمیل شد", "Completed"],
  approved: ["تأیید شد", "Approved"],
  approve: ["تأیید", "Approve"],
  reject: ["رد", "Reject"],
  retry: ["تلاش دوباره", "Retry"],
  orders: ["سفارش‌ها", "Orders"],
  order: ["سفارش", "Order"],
  transactions: ["گردش حساب", "Transactions"],
  renew: ["تمدید", "Renew"],
  trialNoRenew: [
    "طرح آزمایشی قابل تمدید نیست.",
    "Trial plans cannot be renewed.",
  ],
  topupUnavailable: [
    "شارژ کیف پول فعلاً ممکن نیست. روش پرداختی در دسترس نیست.",
    "Wallet top-ups are currently unavailable.",
  ],
  paymentUnavailable: [
    "فعلاً روش پرداختی در دسترس نیست.",
    "No payment methods are available right now.",
  ],
  sharedQuota: ["حجم مشترک VPN و DNS", "Shared VPN and DNS quota"],
  quotaExhausted: [
    "حجم سرویس تمام شده است.",
    "The data allowance is exhausted.",
  ],
  noDnsEndpoint: [
    "نشانی عمومی DNS هنوز تنظیم نشده است.",
    "The public DNS endpoint has not been configured.",
  ],
  badDnsEndpoint: [
    "نشانی عمومی DNS یا قالب آن معتبر نیست.",
    "Enter a public DNS endpoint in the correct format.",
  ],
  publicDns: ["نشانی عمومی تأییدشدهٔ DNS", "Verified public DNS ingress"],
  publicDnsHint: [
    "نشانی و پورت قابل استفاده از اینترنت را وارد کنید.",
    "Enter the address and port reachable by customers.",
  ],
  currentIp: ["آی‌پی فعلی شما", "Your current IP"],
  ipLease: ["مدت مجوز IP", "IP authorization duration"],
  ipLeaseEnds: ["پایان مجوز IP", "IP authorization ends"],
  untilPlanEnd: ["تا پایان اعتبار پلن", "Until the plan expires"],
  badLease: [
    "مدت مجوز IP نامعتبر است.",
    "Choose a valid IP authorization duration.",
  ],
  afterIp: ["از اولین ثبت IP", "from first IP registration"],
  dayUnit: ["روز", "day"],
  hour: ["ساعت", "hour"],
  hours: ["ساعت", "hours"],
  incremental: ["افزایش زمان و حجم", "Extend and add data"],
  full: ["بسته جدید و صفر کردن مصرف", "Replace quota and reset usage"],
  carry: ["بسته جدید با انتقال باقیمانده", "Reset usage and carry unused data"],
  support: ["پشتیبانی", "Support"],
  tickets: ["تیکت‌ها", "Tickets"],
  message: ["پیام", "Message"],
  reply: ["پاسخ", "Reply"],
  send: ["ارسال", "Send"],
  open: ["باز", "Open"],
  closed: ["بسته", "Closed"],
  close: ["بستن", "Close"],
  join: ["ابتدا عضو کانال شوید", "Join the channel first"],
  check: ["بررسی عضویت", "Check membership"],
  admin: ["مدیریت", "Administration"],
  login: ["ورود مدیر", "Admin login"],
  logout: ["خروج", "Sign out"],
  password: ["رمز عبور", "Password"],
  users: ["کاربران", "Users"],
  user: ["کاربر", "User"],
  panels: ["پنل‌ها", "Panels"],
  panel: ["پنل", "Panel"],
  kind: ["نوع", "Type"],
  name: ["نام", "Name"],
  price: ["قیمت به تومان", "Price in toman"],
  days: ["روز", "Days"],
  gb: ["گیگابایت", "GB"],
  limit: ["سهمیه", "Quota"],
  volume: ["حجم به گیگابایت", "Volume in GB"],
  duration: ["مدت به روز", "Duration in days"],
  firstUse: ["شروع با اولین اتصال", "Start on first use"],
  speed: ["سرعت پس از سقف (Mbps)", "After-quota speed (Mbps)"],
  reset: ["دوره بازنشانی", "Usage reset"],
  never: ["هرگز", "Never"],
  day: ["روزانه", "Daily"],
  week: ["هفتگی", "Weekly"],
  month: ["ماهانه", "Monthly"],
  groups: ["گروه‌ها", "Groups"],
  allGroups: ["همهٔ گروه‌ها", "All groups"],
  inbounds: ["ورودی‌ها", "Inbounds"],
  test: ["آزمایش اتصال", "Test connection"],
  baseUrl: ["نشانی پایه با مسیر مخفی", "Base URL with secret path"],
  subUrl: ["پایهٔ اشتراک عمومی", "Public subscription base"],
  token: ["توکن API", "API token"],
  healthy: ["متصل", "Connected"],
  offline: ["قطع", "Offline"],
  enable: ["فعال‌سازی", "Enable"],
  disable: ["غیرفعال‌سازی", "Disable"],
  enabled: ["فعال", "Enabled"],
  disabled: ["غیرفعال", "Disabled"],
  ban: ["مسدود کردن", "Ban"],
  unban: ["رفع مسدودی", "Unban"],
  adjust: [
    "تغییر موجودی با مبلغ مثبت یا منفی",
    "Adjust balance with a signed amount",
  ],
  delete: ["حذف", "Delete"],
  save: ["ذخیره", "Save"],
  saved: ["ذخیره شد", "Saved"],
  cancel: ["لغو", "Cancel"],
  edit: ["ویرایش", "Edit"],
  add: ["افزودن", "Add"],
  back: ["بازگشت", "Back"],
  next: ["بعدی", "Next"],
  previous: ["قبلی", "Previous"],
  refresh: ["تازه‌سازی", "Refresh"],
  nothing: ["موردی یافت نشد", "Nothing here yet"],
  confirm: ["ادامه می‌دهید؟", "Continue?"],
  loading: ["در حال دریافت…", "Loading…"],
  settings: ["تنظیمات", "Settings"],
  brand: ["ظاهر اشتراک", "Branding"],
  delivery: ["تحویل", "Delivery"],
  maintenance: ["نگهداری", "Maintenance"],
  languages: ["زبان‌ها", "Languages"],
  language: ["زبان", "Language"],
  translate: ["ترجمه خودکار", "Translate with AI"],
  key: ["کلید", "Key"],
  value: ["مقدار", "Value"],
  broadcast: ["پیام همگانی", "Broadcast"],
  backup: ["پشتیبان", "Backup"],
  restore: ["بازیابی", "Restore"],
  download: ["دریافت فایل", "Download"],
  telegram: ["تلگرام", "Telegram"],
  setupWebhook: ["اتصال ربات تلگرام", "Set Telegram webhook"],
  mini: ["داشبورد", "Dashboard"],
  percent: ["درصد", "Percent"],
  uses: ["سقف استفاده", "Maximum uses"],
  audit: ["رویدادها", "Audit log"],
  auto: ["خودکار", "Auto"],
  dark: ["تیره", "Dark"],
  light: ["روشن", "Light"],
  yes: ["بله", "Yes"],
  no: ["خیر", "No"],
  targets: ["مقصدهای طرح", "Plan targets"],
  active: ["فعال", "Active"],
  expired: ["منقضی", "Expired"],
  pending_ip: ["در انتظار ثبت IP", "Awaiting IP activation"],
  deleted: ["حذف شده", "Deleted"],
  blocked: ["مسدود", "Blocked"],
  throttled: ["سرعت محدود", "Throttled"],
  onHold: ["در انتظار اولین اتصال", "Starts on first use"],
  expires: ["انقضا", "Expires"],
  remaining: ["باقی‌مانده", "Remaining"],
  used: ["مصرف", "Used"],
  unlimited: ["نامحدود", "Unlimited"],
  status: ["وضعیت", "Status"],
  activate: ["ثبت یا تغییر IP فعلی", "Activate or update my IP"],
  manual: ["آی‌پی دستی (اختیاری)", "Manual IP (optional)"],
  registered: ["آی‌پی ثبت‌شده", "Registered IP"],
  subscription: ["لینک اشتراک", "Subscription link"],
  configs: ["کانفیگ‌ها", "Configurations"],
  copy: ["کپی", "Copy"],
  copied: ["کپی شد", "Copied"],
  import: ["ورود به برنامه", "Import into an app"],
  reminder: ["پایان اشتراک نزدیک است", "Your service expires soon"],
  notice: ["اطلاعیه", "Announcement"],
  select: ["انتخاب کنید", "Select"],
  details: ["جزئیات", "Details"],
  actions: ["عملیات", "Actions"],
  code: ["کد", "Code"],
  search: ["جستجو با شناسه تلگرام", "Find by Telegram ID"],
  newTicket: ["تیکت جدید", "New ticket"],
  new: ["جدید", "New"],
  free: ["رایگان", "Free"],
  enter: ["مقدار را ارسال کنید", "Send a value"],
  selectPanel: [
    "یک پنل و ورودی یا گروه را انتخاب کنید",
    "Select a panel and its inbounds or groups",
  ],
  file: ["فایل", "File"],
  secretHint: [
    "برای حفظ کلید، خالی بگذارید",
    "Leave blank to retain the secret",
  ],
  queue: ["در صف", "Queued"],
  dnsHint: [
    "با اینترنت دستگاه مقصد و بدون VPN آی‌پی را ثبت کنید.",
    "Register on the target network with your VPN off.",
  ],
  vpn: ["اتصال VPN", "VPN access"],
  dns: ["دی‌ان‌اس هوشمند", "Smart DNS"],
  loginMini: [
    "از داخل ربات تلگرام وارد شوید",
    "Open this page from the Telegram bot",
  ],
  restoreHint: [
    "بازیابی تمام اطلاعات مقصد را جایگزین می‌کند",
    "Restoring replaces all data at the destination",
  ],
  invalid: ["ورودی معتبر نیست", "Invalid input"],
  missing: ["یافت نشد", "Not found"],
  auth: ["دسترسی مجاز نیست", "Authentication required"],
  banned: ["این حساب مسدود است", "This account is suspended"],
  funds: ["موجودی کافی نیست", "Insufficient balance"],
  busy: ["در حال پردازش یا قبلاً انجام شده", "Already processed or busy"],
  slow: ["کمی بعد دوباره تلاش کنید", "Too many attempts. Try again later"],
  ipConflict: [
    "این آی‌پی در حساب دیگری ثبت شده است",
    "This IP belongs to another client",
  ],
  badIP: ["آدرس آی‌پی معتبر نیست", "Invalid IP address"],
  https: [
    "دامنهٔ HTTPS با گواهی معتبر یا Cloudflare Tunnel لازم است. از آی‌پی خام استفاده نکنید.",
    "Use a valid HTTPS domain or Cloudflare Tunnel. Raw IP URLs are unsupported.",
  ],
  whitelist: [
    "API و فهرست مجاز را در پنل DNS فعال کنید",
    "Enable API and whitelist mode on the DNS panel",
  ],
  upstream: [
    "پاسخ پنل معتبر نیست یا اتصال برقرار نشد",
    "Panel unavailable or invalid response",
  ],
  large: [
    "فایل بیش از حد بزرگ است. برای DNS از پشتیبان چندبخشی خود پنل استفاده کنید.",
    "File too large. For DNS use the panel’s multipart backup.",
  ],
  setup: ["تنظیمات کامل نیست", "Configuration incomplete"],
  error: ["درخواست انجام نشد", "Request failed"],
  badDiscount: [
    "تخفیف نامعتبر یا تمام شده است",
    "Discount invalid or exhausted",
  ],
  conflict: ["این درخواست با وضعیت فعلی سازگار نیست", "Conflicting request"],
  trialUsed: ["تست قبلاً دریافت شده است", "Trial already claimed"],
  timeout: ["مهلت تمام شد", "Expired request"],
  minimum: ["حداقل شارژ", "Minimum top-up"],
  gatewayError: ["صورتحساب آماده نشد", "Invoice unavailable"],
  orderFailed: [
    "پرداخت ثبت شده است. تحویل به بررسی مدیر نیاز دارد.",
    "Payment recorded. Delivery needs admin review.",
  ],
};
for (const f of fields) text["setting." + f.key] = [f.fa, f.en];
export const dict = (lang: string) =>
  Object.fromEntries(
    Object.entries(text).map(([k, p]) => [k, p[lang === "fa" ? 0 : 1]]),
  ) as Record<string, string>;
export interface Language {
  code: string;
  name: string;
  rtl: number;
  enabled: number;
}
export const languages = (e: Env) =>
  cache(e, "languages", () =>
    rows<Language>(e, "SELECT * FROM languages LIMIT 64"),
  );
export async function locale(e: Env, code = "fa") {
  const all = await languages(e);
  const lang =
    all.find((l) => l.enabled && l.code === code) ??
    all.find((l) => l.code === "fa")!;
  const extra = await cache(e, "i18n:" + lang.code, async () =>
    Object.fromEntries(
      (
        await rows<{ key: string; value: string }>(
          e,
          "SELECT key,value FROM translations WHERE lang=? LIMIT 600",
          lang.code,
        )
      ).map((t) => [t.key, t.value]),
    ),
  );
  return {
    code: lang.code,
    dir: lang.rtl ? "rtl" : "ltr",
    t: { ...dict(lang.code), ...extra },
    languages: all.filter((l) => l.enabled),
  };
}
export async function updateLanguage(
  e: Env,
  code: string,
  input: {
    enabled?: boolean;
    name?: string;
    rtl?: boolean;
    key?: string;
    value?: string;
    ai?: boolean;
  },
) {
  check(/^[a-z]{2,3}$/.test(code));
  if (input.key) {
    const k = input.key;
    check(Object.hasOwn(text, k));
    let value = input.value;
    if (input.ai) {
      check(e.AI && on(await settings(e, true), "ai_enabled"), "setup");
      const out = (await e.AI.run("@cf/meta/llama-3.1-8b-instruct", {
        messages: [
          {
            role: "user",
            content: `Translate this UI label into ISO language ${code}. Output the label alone. ${text[k][1]}`,
          },
        ],
      })) as { response: string };
      value = out.response;
    }
    await query(
      e,
      "INSERT OR REPLACE INTO translations VALUES(?,?,?)",
      code,
      k,
      field(value, 500),
    ).run();
    await e.CACHE.delete("i18n:" + code);
  } else {
    check(
      typeof input.enabled === "boolean" &&
        (input.enabled || !["fa", "en"].includes(code)),
    );
    await query(
      e,
      "INSERT INTO languages VALUES(?,?,?,?) ON CONFLICT(code) DO UPDATE SET enabled=excluded.enabled",
      code,
      field(input.name || code),
      Number(!!input.rtl),
      Number(input.enabled),
    ).run();
    await e.CACHE.delete("languages");
  }
}
