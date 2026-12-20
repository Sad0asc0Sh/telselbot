import { base, check, field, type Env } from "../core";
import { on, type Settings } from "../config/settings-schema";
export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
}
export const btn = (text: string, callback_data: string): Button => ({
  text,
  callback_data,
});
export const urlBtn = (text: string, url: string): Button => ({ text, url });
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
  const out = await r.json<{ ok: boolean; result: T }>();
  check(out.ok, "upstream", 502);
  return out.result;
}
export const send = (
  e: Env,
  id: number | string,
  text: string,
  buttons: Button[][] = [],
  photo?: string,
) =>
  telegram(e, photo ? "sendPhoto" : "sendMessage", {
    chat_id: id,
    ...(photo
      ? { caption: text.slice(0, 1024), photo }
      : {
          text: text.slice(0, 4096),
          link_preview_options: { is_disabled: true },
        }),
    reply_markup: { inline_keyboard: buttons },
  });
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
  await e.DB.prepare("INSERT OR REPLACE INTO settings VALUES('bot_username',?)")
    .bind(me.username)
    .run();
  await e.CACHE.delete("settings");
  return { ok: true, username: me.username };
}
