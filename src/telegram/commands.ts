import type { Env } from "../core";
import type { Settings } from "../config/settings-schema";

const botName = /^[A-Za-z0-9_]{5,32}$/;

export function botUsername(e: Env, s: Settings) {
  for (const value of [s.bot_username, e.BOT_USERNAME]) {
    const name = value?.trim().replace(/^@/, "");
    if (name && botName.test(name)) return name;
  }
  return "";
}

export function externalSupport(url: string, bot: string) {
  // A configured link back to this bot must not drop the action or loop.
  const name = url.match(
    /^https:\/\/(?:t\.me|telegram\.me)\/@?(\w+)\/?$/i,
  )?.[1];
  return name?.toLowerCase() === bot.toLowerCase() ? "" : url;
}

const customerCommands = {
  start: ["home", "شروع و منوی اصلی", "Start & main menu"],
  buy: ["buy", "خرید سرویس", "Buy a plan"],
  services: ["services", "سرویس‌های من", "My services"],
  orders: ["orders", "سفارش‌های من", "My orders"],
  renew: ["renewList", "تمدید سرویس", "Renew a service"],
  wallet: ["wallet", "کیف پول", "Wallet"],
  support: ["support", "پشتیبانی", "Support"],
  trial: ["trial", "سرویس آزمایشی", "Trial service"],
  account: ["acct", "حساب کاربری", "My account"],
  language: ["language", "تغییر زبان", "Change language"],
} as const;
const staffCommands = {
  admin: ["admin", "پنل مدیریت"],
  backup: ["adm:backup", "پشتیبان‌گیری"],
  restore: ["adm:restore", "بازیابی"],
} as const;
type CustomerCommand = keyof typeof customerCommands;
// Leave room for mode:<id>:incremental in Telegram's 64-byte callbacks.
const ref = /^[A-Za-z0-9_-]{1,47}$/;

export function commandMenu(language: "fa" | "en", staff = false) {
  const commands: { command: string; description: string }[] = Object.entries(
    customerCommands,
  ).map(([command, definition]) => ({
    command,
    description: definition[language === "fa" ? 1 : 2],
  }));
  if (staff)
    commands.push(
      ...Object.entries(staffCommands).map(([command, def]) => ({
        command,
        description: def[1],
      })),
    );
  return commands;
}

export function telegramAction(
  bot: string | undefined,
  command: CustomerCommand,
  id?: string,
) {
  if (id !== undefined && !ref.test(id)) return null;
  const text = "/" + command + (id ? " " + id : "");
  const payload = id ? command + "_" + id : command;
  return {
    text,
    url: bot && botName.test(bot)
      ? "https://t.me/" + bot + "?start=" + payload
      : "",
  };
}

export function commandAction(text: string, bot: string | undefined) {
  const [head, arg, extra] = text.trim().split(/\s+/);
  const match = /^\/([a-z]+)(?:@([A-Za-z0-9_]+))?$/i.exec(head);
  if (!match) return "home";
  if (match[2] && match[2].toLowerCase() !== bot?.toLowerCase())
    return "ignoreCommand";
  const cmd = match[1].toLowerCase();
  if (cmd === "start") {
    // Preserve existing Telegram onboarding links and secure QR pairing.
    if (/^pair_[A-Za-z0-9_-]{24}$/.test(arg || ""))
      return "pairInfo:" + arg!.slice(5);
    // Split only the action prefix so embedded underscores remain in the ID.
    const scoped = /^(renew|support)_(.*)$/.exec(arg || "");
    if (scoped)
      return !extra && ref.test(scoped[2])
        ? scoped[1] + ":" + scoped[2]
        : "unavailable";
    const planLink = /^plan_(\d{1,10})$/.exec(arg || "");
    if (planLink && !extra) return "plan:" + planLink[1];
    if (arg === "acct") return "acct";
    if (arg && Object.hasOwn(customerCommands, arg))
      return customerCommands[arg as CustomerCommand][0];
    return "home";
  }
  if ((cmd === "renew" || cmd === "support") && arg) {
    if (!extra && ref.test(arg)) return cmd + ":" + arg;
    return cmd === "renew" ? "renewHelp" : "unavailable";
  }
  if (Object.hasOwn(customerCommands, cmd))
    return customerCommands[cmd as CustomerCommand][0];
  if (Object.hasOwn(staffCommands, cmd))
    return staffCommands[cmd as keyof typeof staffCommands][0];
  return "home";
}

export type SubscriptionAction = "renew" | "support";

export function afterJoin(data?: string) {
  if (!data) return "home";
  if (Object.values(customerCommands).some(([action]) => action === data)) return data;
  if (/^pairInfo:[A-Za-z0-9_-]{24}$/.test(data)) return data;
  const [action, id, extra] = data.split(":");
  if ((action === "renew" || action === "support") && id && !extra && ref.test(id))
    return action + ":" + id;
  return "home";
}
