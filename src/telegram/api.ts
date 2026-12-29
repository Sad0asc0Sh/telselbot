import { base, cache, check, field, getKV, one, Problem, putKV, rows, run, type Env } from "../core";
import { on, settings, type Settings } from "../config/settings-schema";
import { dict } from "../i18n";
import { botUsername, commandMenu } from "./commands";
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

// Telegram inline buttons are single-line and evenly split row width, so on
// mobile (~360dp) 2-column buttons clip near ~20 visual units and full-width
// buttons fit ~38 visual units.
export const INLINE_ONE_COL_MAX = 38;
export const INLINE_TWO_COL_MAX = 19;
const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});
const ZERO_WIDTH_RE = /^[\u200B-\u200F\u2060\uFE0E\uFE0F]+$/;
const WIDE_GRAPHEME_RE =
  /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const NARROW_CHAR_RE = /^[ \t.,:;!'|()[\]{}·٬،\-/\\]$/;

export function inlineLabelWidth(text: string): number {
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (ZERO_WIDTH_RE.test(segment)) continue;
    else if (WIDE_GRAPHEME_RE.test(segment)) width += 2;
    else if (NARROW_CHAR_RE.test(segment)) width += 0.6;
    else width += 1;
  }
  return width;
}

export function trimInlineLabel(
  text: string,
  maxWidth = INLINE_ONE_COL_MAX,
): string {
  if (inlineLabelWidth(text) <= maxWidth) return text;
  const limit = Math.max(1, maxWidth - 1);
  let width = 0;
  let out = "";
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segWidth = ZERO_WIDTH_RE.test(segment)
      ? 0
      : WIDE_GRAPHEME_RE.test(segment)
        ? 2
        : NARROW_CHAR_RE.test(segment)
          ? 0.6
          : 1;
    if (width + segWidth > limit) break;
    out += segment;
    width += segWidth;
  }
  const trimmed = out.replace(/[\s·\-|/(]+$/, "") || out.trimEnd();
  return trimmed + "…";
}

export function fitInlineButtons(buttons: Button[][]): Button[][] {
  const result: Button[][] = [];
  for (const row of buttons) {
    if (row.length === 0) continue;
    if (row.length === 1) {
      result.push(row);
      continue;
    }
    const maxPerButton = Math.floor(INLINE_ONE_COL_MAX / row.length);
    if (row.every((b) => inlineLabelWidth(b.text) <= maxPerButton)) {
      result.push(row);
    } else {
      for (const b of row) result.push([b]);
    }
  }
  return result;
}

class TelegramError extends Problem {
  constructor(public description = "") {
    super("upstream", 502);
  }
}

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
  if (!out.ok) throw new TelegramError(out.description || "");
  return out.result;
}

export async function resolveBotUsername(e: Env, s: Settings) {
  const configured = botUsername(e, s);
  if (configured || !e.BOT_TOKEN) return configured;
  return cache(
    e,
    "telegram:username",
    async () => {
      const me = await telegram<{ username: string }>(e, "getMe", {});
      return botUsername(e, { bot_username: me.username });
    },
    3600,
  ).catch(() => "");
}

export interface SendOptions {
  parse_mode?: "HTML" | null;
  protect_content?: boolean;
  silent?: boolean;
  edit?: number;
  replyKeyboard?: "menu" | "step";
  threadId?: number;
}
function stripStylesOnly(buttons: Button[][]): Button[][] {
  return buttons
    .map((row) => row.map(({ style: _s, ...rest }) => rest))
    .filter((row) => row.length > 0);
}
function stripButtonExtras(buttons: Button[][]): Button[][] {
  return buttons
    .map((row) =>
      row
        .filter((b) => !b.copy_text)
        .map(({ style: _s, ...rest }) => rest),
    )
    .filter((row) => row.length > 0);
}
const isNotModified = (err: unknown) =>
  err instanceof TelegramError && /message is not modified/i.test(err.description);
const isParseError = (err: unknown) =>
  err instanceof TelegramError && /can't parse entities/i.test(err.description);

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
  ) => {
    const inlineKb = opts.replyKeyboard ? kb : fitInlineButtons(kb);
    return photo
      ? {
          chat_id: id,
          ...(opts.threadId ? { message_thread_id: opts.threadId } : {}),
          caption: text.slice(0, 1024),
          photo,
          ...(pm ? { parse_mode: pm } : {}),
          ...(opts.protect_content ? { protect_content: true } : {}),
          ...(opts.silent ? { disable_notification: true } : {}),
          reply_markup: { inline_keyboard: inlineKb },
        }
      : {
          chat_id: id,
          ...(opts.threadId && !isEdit ? { message_thread_id: opts.threadId } : {}),
          ...(isEdit ? { message_id: opts.edit } : {}),
          text: text.slice(0, 4096),
          ...(pm ? { parse_mode: pm } : {}),
          ...(opts.protect_content && !isEdit ? { protect_content: true } : {}),
          ...(opts.silent && !isEdit ? { disable_notification: true } : {}),
          link_preview_options: { is_disabled: true },
          // A reply keyboard sends visible text. URLs, web apps and
          // callback data belong only on the inline version.
          reply_markup: opts.replyKeyboard
            ? {
                keyboard: kb.map((row) =>
                  row.map(({ text, style }) =>
                    style ? { text, style } : { text },
                  ),
                ),
                resize_keyboard: true,
                one_time_keyboard: opts.replyKeyboard === "step",
              }
            : { inline_keyboard: inlineKb },
        };
  };
  if (opts.edit && !photo && !opts.replyKeyboard) {
    try {
      return await telegram(e, "editMessageText", payload(buttons, mode, true));
    } catch (err) {
      if (isNotModified(err)) return undefined;
      try {
        return await telegram(
          e,
          "editMessageText",
          payload(
            stripStylesOnly(buttons),
            isParseError(err) ? undefined : mode,
            true,
          ),
        );
      } catch (err2) {
        if (isNotModified(err2)) return undefined;
        try {
          return await telegram(
            e,
            "editMessageText",
            payload(stripButtonExtras(buttons), undefined, true),
          );
        } catch (err3) {
          if (isNotModified(err3)) return undefined;
          // Fall through to sendMessage when the message cannot be edited.
        }
      }
    }
  }
  const method = photo ? "sendPhoto" : "sendMessage";
  try {
    return await telegram(e, method, payload(buttons, mode, false));
  } catch (err) {
    try {
      return await telegram(
        e,
        method,
        payload(
          stripStylesOnly(buttons),
          isParseError(err) ? undefined : mode,
          false,
        ),
      );
    } catch {
      return telegram(
        e,
        method,
        payload(stripButtonExtras(buttons), undefined, false),
      );
    }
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
  form.append(
    "reply_markup",
    JSON.stringify({ inline_keyboard: fitInlineButtons(buttons) }),
  );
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
      JSON.stringify({
        inline_keyboard: fitInlineButtons(stripButtonExtras(buttons)),
      }),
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

export async function setMenuButton(
  e: Env,
  s: Settings,
  t: Settings,
  chat?: { id: number; admin: boolean; force?: boolean },
) {
  const menu_button =
    chat?.admin || on(s, "miniapp_enabled")
      ? {
          type: "web_app",
          text: chat?.admin ? t.adminPanel : t.userPanel,
          web_app: { url: base(e) + (chat?.admin ? "/admin" : "/mini") },
        }
      : { type: "commands" };
  const key = "menu:" + chat?.id;
  const value = JSON.stringify(menu_button);
  if (chat && !chat.force && (await getKV(e, key)) === value) return;
  await telegram(e, "setChatMenuButton", { chat_id: chat?.id, menu_button });
  if (chat) await putKV(e, key, value, 86400);
}

export async function syncCommandMenus(e: Env, force = false) {
  if (!e.BOT_TOKEN) return;
  const userFa = commandMenu("fa"), userEn = commandMenu("en"), adminCmds = commandMenu("fa", true);
  const dbAdmins = await rows<{ telegram_id: number }>(e, "SELECT telegram_id FROM admins");
  const adminIds = new Set(dbAdmins.map((x) => x.telegram_id));
  if (/^\d+$/.test(e.OWNER_ID || "")) adminIds.add(Number(e.OWNER_ID));
  const sortedAdmins = [...adminIds].sort((a, b) => a - b);
  const key = "telegram-command-menu";
  const signature = JSON.stringify([sortedAdmins, userFa, userEn, adminCmds]);
  if (!force && (await one<{ value: string }>(e, "SELECT value FROM jobs WHERE key=?", key))?.value === signature) return;
  await Promise.allSettled([
    telegram(e, "setMyCommands", { commands: userFa }),
    telegram(e, "setMyCommands", { commands: userEn, language_code: "en" }),
    ...sortedAdmins.map((chat_id) =>
      telegram(e, "setMyCommands", { commands: adminCmds, scope: { type: "chat", chat_id } }),
    ),
  ]);
  await run(e, "INSERT OR REPLACE INTO jobs(key,value) VALUES(?,?)", key, signature);
}

export async function setup(e: Env) {
  check(/^[A-Za-z0-9_-]{16,256}$/.test(field(e.WEBHOOK_SECRET, 256)), "setup");
  await telegram(e, "setWebhook", {
    url: base(e) + "/webhook/telegram",
    secret_token: e.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
  });
  const [me, s, admins] = await Promise.all([
    telegram<{ username: string }>(e, "getMe", {}),
    settings(e, true),
    rows<{ telegram_id: number }>(e, "SELECT telegram_id FROM admins"),
  ]);
  const t = dict("fa");
  await setMenuButton(e, s, t);
  const adminIds = new Set(admins.map((a) => a.telegram_id));
  if (/^\d+$/.test(e.OWNER_ID)) adminIds.add(Number(e.OWNER_ID));
  await Promise.allSettled([
    syncCommandMenus(e, true),
    // A private menu can only be set after the admin has opened the chat.
    ...Array.from(adminIds, (id) =>
      setMenuButton(e, s, t, { id, admin: true, force: true }),
    ),
  ]);
  await e.DB.prepare("INSERT OR REPLACE INTO settings VALUES('bot_username',?)")
    .bind(me.username)
    .run();
  await e.CACHE.delete("settings");
  return { ok: true, username: me.username };
}
