# Telselbot

[فارسی](#فارسی) · [Architecture and limits](ARCHITECTURE.md) · [Admin preview](docs/admin-fa.png) · [Mobile subscription preview](docs/subscription-mobile.png)

One TypeScript Worker serves a Telegram store, **/admin**, **/mini**, payment callbacks and **/s/:token**. D1 owns the ledger and subscriptions. KV is a cache. Only 3X-UI and dn3-ui are supported. The Worker needs no separate application VPS. You still supply reachable VPN and DNS servers. Use a new D1 database. The Python store's SQLite files have a different schema.

## English

1. Use Node 24 or 26 and npm. Install, verify and create the resources.

```sh
npm ci
npm run check
npx vitest run
npx wrangler deploy --dry-run
npx wrangler login
npx wrangler d1 create telselbot
npx wrangler kv namespace create CACHE
```

2. Set `database_id` on the existing `DB` entry and `id` on `CACHE` in `wrangler.jsonc` using the returned IDs. Keep one entry per binding. Apply the migration. Wrangler can create the Worker when you first upload a secret.

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put BOT_TOKEN
npx wrangler secret put OWNER_ID
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ENCRYPTION_KEY
npx wrangler secret put PUBLIC_URL
npx wrangler deploy
```

3. Enter the BotFather token and your numeric Telegram user ID. Use a unique long admin password (minimum 12 characters) and an independent 32-byte random base64url webhook secret. For `ENCRYPTION_KEY` generate 32 random bytes in standard Base64 and keep a separate offline copy. For `PUBLIC_URL` use the final HTTPS origin without a path. Optionally set `BACKUP_CHAT_ID` and `BOT_USERNAME` without @. Start a private chat with the bot first.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

4. Sign in at `/admin` and choose **Set Telegram webhook**. This calls `POST /api/admin/telegram/setup-webhook` using the signed session and CSRF token. Send `/start`. The bot opens the Mini App and the admin Web App with signed Telegram init data. Use `/admin` in chat for quick actions. Make the bot a channel admin before enabling required membership.
5. Add panels using the **Panel setup** table below. Test each connection. Create a category and a plan, select targets, then set prices in whole toman. A DNS purchase waits for the buyer to open the link and register their current IP. Disable a VPN first. Set card details before accepting transfers. Online payment requires a gateway implementing the [signed HTTP contract](ARCHITECTURE.md#gateway).
6. Under **Backup**, download and test a snapshot against an isolated store using the same key before enabling sales. Restore replaces the selected destination. The store snapshot is encrypted. Panel files may contain private keys and are sent in the panel's original format. Use a private backup chat. For large DNS archives use dn3-ui's multipart Telegram backup.

## Panel setup

| Panel | Base URL | Additional setup |
| --- | --- | --- |
| 3X-UI | `https://panel.example.com:2053/secret` | API bearer token, public subscription base such as `https://sub.example.com/sub` and enabled inbound IDs. Allow server backup/import operations if used. |
| dn3-ui | `https://dns-admin.example.com/secret` | Turn on API and whitelist mode. Enable the DNS listeners and select groups. Under **Verified public DNS ingress**, enter the customer-facing addresses you have verified from a client network. For DoH, enter the complete public URL. |

Use a valid public certificate or Cloudflare Tunnel for the management HTTP API. Raw IP base URLs, login redirects, self-signed certificates and interactive access challenges are unsupported. The resolver and VPN endpoints must be reachable by customers separately.

For an existing installation, apply `npx wrangler d1 migrations apply DB --remote` before deploying this version. Set public ingress for each DNS panel in **Admin → Panels**. The portal displays only configured public endpoints for enabled protocols.

Customers can authorize their IP for an offered duration or through the end of the plan. The first IP registration starts a DNS-only plan's validity. A shorter IP authorization leaves the remaining plan time and previously recorded usage available for a later registration.

A capped VPN and DNS bundle uses one quota in D1. The Worker assigns native byte ceilings from that allowance and periodically redistributes unused capacity. The minute trigger handles two bundles per invocation. Transfer counters and cutoff timing depend on each panel and the number of bundles waiting for reconciliation.

For local work copy `.dev.vars.example` to `.dev.vars`, fill test values, then run `npm run migrate` and `npm run dev`. Keep `PUBLIC_URL` an HTTPS origin. Only connect Telegram to a publicly reachable HTTPS deployment. Set `CHROME_PATH` for the browser test if Chrome is outside the default Windows location. Panel and Telegram responses in tests are simulated. For optional translation, enable the commented `AI` binding, deploy and enable AI translation in Settings.

## فارسی

فروشگاه، ربات، مدیریت و صفحهٔ اشتراک روی یک Worker اجرا می‌شوند. سرورهای VPN و DNS باید از قبل در دسترس باشند. پایگاه دادهٔ جدید D1 برای این پروژه لازم است. فایل SQLite فروشگاه پایتونی مستقیماً قابل بازیابی نیست.

۱. با Node نسخهٔ ۲۴ یا ۲۶، بلوک اول دستورهای بالا را اجرا کنید. شناسهٔ D1 را در `database_id` مربوط به `DB` و شناسهٔ KV را در `id` مربوط به `CACHE` داخل `wrangler.jsonc` بگذارید. برای هر اتصال فقط یک ورودی داشته باشید.

۲. بلوک دوم، مهاجرت D1، ثبت کلیدها و استقرار را انجام می‌دهد. `BOT_TOKEN` توکن BotFather و `OWNER_ID` شناسهٔ عددی شماست. رمز مدیر حداقل ۱۲ نویسه باشد. از دو دستور تولید کلید، اولی برای `WEBHOOK_SECRET` و دومی برای `ENCRYPTION_KEY` است. کلید دوم را جداگانه نگه دارید. `PUBLIC_URL` باید نشانی نهایی HTTPS بدون مسیر باشد. `BACKUP_CHAT_ID` اختیاری است و در نبود آن فایل‌ها برای مالک ارسال می‌شوند.

۳. ابتدا در گفت‌وگوی خصوصی ربات `/start` بزنید. در `/admin` وارد شوید و **اتصال ربات تلگرام** را انتخاب کنید. دوباره `/start` بزنید. از داخل ربات می‌توانید مینی‌اپ و مدیریت را باز کنید. برای عضویت اجباری، ربات دسترسی مدیریت کانال لازم دارد.

۴. در بخش پنل‌ها، دامنهٔ HTTPS با گواهی معتبر یا Cloudflare Tunnel و مسیر مخفی پنل را مطابق جدول بالا ثبت کنید. آی‌پی خام و گواهی خودامضا پذیرفته نمی‌شوند. برای 3X-UI توکن API و پایهٔ لینک عمومی اشتراک را وارد کنید. در dn3-ui گزینه‌های API و Whitelist و شنونده‌های موردنظر را فعال کنید. بعد از آزمایش اتصال، دسته و طرح بسازید و ورودی‌ها یا گروه‌ها را انتخاب کنید. مبلغ‌ها به تومان هستند.

۵. اطلاعات کارت و در صورت نیاز [درگاه سفارشی](ARCHITECTURE.md#gateway) را تنظیم کنید. مشتری برای VPN و DNS یک لینک دریافت می‌کند. ساخت حساب DNS با اولین ثبت IP در همان صفحه انجام می‌شود. مشتری باید VPN را خاموش کند و از اینترنت دستگاه مقصد استفاده کند.

برای ارتقای نسخهٔ موجود، پیش از استقرار `npx wrangler d1 migrations apply DB --remote` را اجرا کنید. در **مدیریت ← پنل‌ها**، نشانی عمومی هر ورودی DNS را که از شبکهٔ مشتری بررسی کرده‌اید وارد کنید. برای DoH نشانی کامل را بنویسید. صفحهٔ اشتراک فقط ورودی‌های تنظیم‌شده برای پروتکل‌های فعال را نشان می‌دهد.

اعتبار DNS از اولین ثبت IP آغاز می‌شود. مشتری می‌تواند مجوز IP کوتاه‌تری انتخاب کند. بعد از پایان مجوز، زمان و مصرف ثبت‌شدهٔ پلن برای ثبت دوباره محفوظ می‌ماند. بستهٔ ترکیبی یک حجم مشترک دارد و Worker سقف مصرف هر پنل را از همان حجم تعیین می‌کند. زمان اعمال تغییرات به گزارش مصرف پنل‌ها و صف بررسی دوره‌ای بستگی دارد.

۶. بازیابی، اطلاعات مقصد را جایگزین می‌کند. ابتدا آن را روی محیط آزمایشی با همان کلید امتحان کنید. نسخهٔ D1 رمزگذاری می‌شود. فایل‌های پنل با قالب اصلی ارسال می‌شوند و ممکن است کلید خصوصی داشته باشند. برای آرشیو بزرگ DNS از پشتیبان چندبخشی خود پنل استفاده کنید.

**محدودیت‌ها** — هر بسته تا ۳ پنل و در مجموع ۸ ورودی VPN دارد. سقف فایل DNS برابر ۴۸ MiB است. پشتیبان D1 برای فروشگاه کوچک طراحی شده و حد آن کمتر از ۱٫۸ مگابایت دادهٔ JSON در هر جدول و کمتر از ۷ مگابایت در کل است. اگر از این حد عبور کند، کار متوقف می‌شود و هشدار می‌گیرید. استفادهٔ رایگان به ترافیک و [سقف‌های Cloudflare](https://developers.cloudflare.com/workers/platform/limits/) بستگی دارد.
