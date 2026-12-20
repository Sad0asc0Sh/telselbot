import { base, check, field, type Env } from "../core";
import { on, type Settings } from "../config/settings-schema";
export type ButtonStyle = "primary" | "success" | "danger";
export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
  copy_text?: { text: string };
  style?: ButtonStyle;
}
export const btn = (
  text: string,
  callback_data: string,
  style?: ButtonStyle,
): Button => ({
  text,
  callback_data,
  ...(style ? { style } : {}),
});
export const urlBtn = (
  text: string,
  url: string,
  style?: ButtonStyle,
): Button => ({ text, url, ...(style ? { style } : {}) });
export const copyBtn = (
  text: string,
  copyText: string,
  style?: ButtonStyle,
): Button => ({
  text,
  copy_text: { text: copyText.slice(0, 256) },
  ...(style ? { style } : {}),
});
export const escHtml = (value: unknown) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export async function telegram<T = unknown>(
  e: Env,
  method: string,
  payload: object,
) {
  check(e.BOT_TOKEN, "setup", 503);
  const r = await fetch(
    "https://api.telegram.org/bot" + e.BOT_TOKEN + "/" + method,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    },
  );
  const out = await r.json<{ ok: boolean; result: T; description?: string }>();
  check(out.ok, "upstream", 502);
  return out.result;
}
export interface SendOptions {
  parse_mode?: "HTML" | null;
  protect_content?: boolean;
  edit?: number;
}
function stripButtonExtras(buttons: Button[][]): Button[][] {
  return buttons.map((row) =>
    row
      .filter((b) => !b.copy_text)
      .map(({ style: _s, ...rest }) => rest),
  );
}
export async function send(
  e: Env,
  id: number | string,
  text: string,
  buttons: Button[][] = [],
  photo?: string,
  opts: SendOptions = {},
) {
  const mode = opts.parse_mode === undefined ? undefined : opts.parse_mode;
  const payload = (
    kb: Button[][],
    pm: "HTML" | null | undefined,
    isEdit: boolean,
  ) =>
    photo
      ? {
          chat_id: id,
          caption: text.slice(0, 1024),
          photo,
          ...(pm ? { parse_mode: pm } : {}),
          ...(opts.protect_content ? { protect_content: true } : {}),
          reply_markup: { inline_keyboard: kb },
        }
      : {
          chat_id: id,
          ...(isEdit ? { message_id: opts.edit } : {}),
          text: text.slice(0, 4096),
          ...(pm ? { parse_mode: pm } : {}),
          ...(opts.protect_content && !isEdit ? { protect_content: true } : {}),
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: kb },
        };
  if (opts.edit && !photo) {
    try {
      return await telegram(e, "editMessageText", payload(buttons, mode, true));
    } catch {
      try {
        return await telegram(
          e,
          "editMessageText",
          payload(stripButtonExtras(buttons), undefined, true),
        );
      } catch {
        // Fall through to sendMessage when the message cannot be edited.
      }
    }
  }
  const method = photo ? "sendPhoto" : "sendMessage";
  try {
    return await telegram(e, method, payload(buttons, mode, false));
  } catch {
    return telegram(
      e,
      method,
      payload(stripButtonExtras(buttons), undefined, false),
    );
  }
}
export async function sendPhotoUpload(
  e: Env,
  chatId: number | string,
  file: Blob,
  caption: string,
  buttons: Button[][] = [],
): Promise<{ file_id?: string }> {
  check(e.BOT_TOKEN, "setup", 503);
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("photo", file, "receipt.jpg");
  form.append("caption", caption.slice(0, 1024));
  form.append("parse_mode", "HTML");
  form.append("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
  let r = await fetch(
    "https://api.telegram.org/bot" + e.BOT_TOKEN + "/sendPhoto",
    { method: "POST", body: form, signal: AbortSignal.timeout(15000) },
  );
  let out = await r.json<{
    ok: boolean;
    result?: { photo?: { file_id: string }[] };
  }>();
  if (!out.ok) {
    form.delete("parse_mode");
    form.set(
      "reply_markup",
      JSON.stringify({ inline_keyboard: stripButtonExtras(buttons) }),
    );
    r = await fetch(
      "https://api.telegram.org/bot" + e.BOT_TOKEN + "/sendPhoto",
      { method: "POST", body: form, signal: AbortSignal.timeout(15000) },
    );
    out = await r.json();
  }
  check(out.ok, "upstream", 502);
  return { file_id: out.result?.photo?.at(-1)?.file_id };
}
export async function joined(e: Env, s: Settings, id: number) {
  if (!on(s, "force_join_enabled") || String(id) === e.OWNER_ID) return true;
  const m = await telegram<{ status: string; is_member?: boolean }>(
    e,
    "getChatMember",
    { user_id: id, chat_id: s.force_join_channel },
  );
  return (
    ["creator", "administrator", "member"].includes(m.status) || !!m.is_member
  );
}
export async function setup(e: Env) {
  check(/^[A-Za-z0-9_-]{16,256}$/.test(field(e.WEBHOOK_SECRET, 256)), "setup");
  await telegram(e, "setWebhook", {
    url: base(e) + "/webhook/telegram",
    secret_token: e.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
  });
  const me = await telegram<{ username: string }>(e, "getMe", {});
  const userFa = [
    { command: "start", description: "شروع و منوی اصلی" },
    { command: "buy", description: "خرید سرویس" },
    { command: "services", description: "سرویس‌های من" },
    { command: "wallet", description: "کیف پول" },
    { command: "support", description: "پشتیبانی" },
    { command: "language", description: "تغییر زبان" },
  ];
  const userEn = [
    { command: "start", description: "Start & main menu" },
    { command: "buy", description: "Buy a plan" },
    { command: "services", description: "My services" },
    { command: "wallet", description: "Wallet" },
    { command: "support", description: "Support" },
    { command: "language", description: "Change language" },
  ];
  const adminCmds = [
    ...userFa,
    { command: "admin", description: "پنل مدیریت" },
    { command: "backup", description: "پشتیبان‌گیری" },
    { command: "restore", description: "بازیابی" },
  ];
  await Promise.allSettled([
    telegram(e, "setMyCommands", { commands: userFa }),
    telegram(e, "setMyCommands", { commands: userEn, language_code: "en" }),
    ...(e.OWNER_ID && /^\d+$/.test(e.OWNER_ID)
      ? [
          telegram(e, "setMyCommands", {
            commands: adminCmds,
            scope: { type: "chat", chat_id: Number(e.OWNER_ID) },
          }),
        ]
      : []),
  ]);
  await e.DB.prepare("INSERT OR REPLACE INTO settings VALUES('bot_username',?)")
    .bind(me.username)
    .run();
  await e.CACHE.delete("settings");
  return { ok: true, username: me.username };
}
