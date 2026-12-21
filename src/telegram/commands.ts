const customerCommands = {
  start: ["home", "شروع و منوی اصلی", "Start & main menu"],
  buy: ["buy", "خرید سرویس", "Buy a plan"],
  services: ["services", "سرویس‌های من", "My services"],
  renew: ["renewList", "تمدید سرویس", "Renew a service"],
  wallet: ["wallet", "کیف پول", "Wallet"],
  support: ["support", "پشتیبانی", "Support"],
  trial: ["trial", "سرویس آزمایشی", "Trial service"],
  account: ["acct", "حساب کاربری", "My account"],
  language: ["language", "تغییر زبان", "Change language"],
} as const;
const staffCommands = {
  admin: ["admin", "پنل مدیریت"],
  backup: ["backup", "پشتیبان‌گیری"],
  restore: ["restore", "بازیابی"],
} as const;
type CustomerCommand = keyof typeof customerCommands;
const ref = /^[A-Za-z0-9_-]{1,50}$/;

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

export function telegramDraft(
  bot: string | undefined,
  command: CustomerCommand,
  id?: string,
) {
  if (!bot || !/^[A-Za-z0-9_]{5,32}$/.test(bot) || (id && !ref.test(id)))
    return null;
  const text = "/" + command + (id ? " " + id : "");
  return {
    text,
    url: "https://t.me/" + bot + "?text=" + encodeURIComponent(text),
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
    if (arg?.startsWith("renew_") && ref.test(arg.slice(6)))
      return "renew:" + arg.slice(6);
    if (arg === "acct") return "acct";
    if (arg && Object.hasOwn(customerCommands, arg))
      return customerCommands[arg as CustomerCommand][0];
    return "home";
  }
  if (cmd === "renew" && arg)
    return !extra && ref.test(arg) ? "renew:" + arg : "renewHelp";
  if (Object.hasOwn(customerCommands, cmd))
    return customerCommands[cmd as CustomerCommand][0];
  if (Object.hasOwn(staffCommands, cmd))
    return staffCommands[cmd as keyof typeof staffCommands][0];
  return "home";
}
