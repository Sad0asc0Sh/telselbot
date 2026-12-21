import { DAY, one, run, type Env } from "../core";
import { on, type Settings } from "../config/settings-schema";
import { btn, send, type Button } from "./api";

// Both menus use the same labels, layout and feature switches. The Mini App
// itself is launched by Telegram's menu button or an inline web_app button.
export function mainButtons(s: Settings, t: Settings, admin: boolean) {
  const top: Button[][] = [];
  const single = s.main_menu_columns === "1";
  const account = btn("🧾 " + (s.btn_my_orders || t.accountHub), "acct");
  const trial = btn("🧪 " + t.trial, "trial", "success");
  const support = btn("📞 " + t.support, "support");
  const language = btn("🌐 " + t.language, "language");
  const wallet = on(s, "wallet_enabled")
    ? [btn("👛 " + (s.btn_wallet || t.wallet), "wallet")]
    : [];
  const services = btn("📦 " + t.services, "services");
  if (on(s, "buy_enabled"))
    top.push([btn("🛒 " + (s.btn_buy || t.buy), "buy", "primary")]);
  if (on(s, "test_enabled")) {
    if (single) top.push([trial], [account]);
    else top.push([trial, account]);
  } else top.push([account]);
  const middle: Button[][] = single
    ? [[services], ...(wallet.length ? [wallet] : [])]
    : [[services, ...wallet]];
  const bottom: Button[][] = single
    ? [[support], [language]]
    : [[support, language]];
  if (admin) bottom.push([btn("⚙️ " + t.admin, "admin", "danger")]);
  const menu = [...top, ...middle, ...bottom];
  return {
    inline: menu,
    keyboard: menu,
  };
}

// Only expose navigation via text. Checkout, trial activation, admin writes,
// links and copy buttons stay attached to their original inline message.
const navigation = new Set([
  "home",
  "buy",
  "cat",
  "plan",
  "choose",
  "trial",
  "acct",
  "services",
  "service",
  "orders",
  "wallet",
  "topup",
  "support",
  "ticket",
  "language",
  "admin",
]);

export function canNavigate(buttons: Button[][]) {
  return buttons.every((row) =>
    row.every(
      (b) => b.callback_data && navigation.has(b.callback_data.split(":")[0]),
    ),
  );
}

type Choices = [string, string][];
async function choices(e: Env, uid: number): Promise<Choices> {
  const row = await one<{ payload: string }>(
    e,
    "SELECT payload FROM events WHERE key=? AND expires_at>?",
    "keyboard:" + uid,
    Date.now(),
  );
  return row ? JSON.parse(row.payload) : [];
}

export async function keyboardAction(e: Env, uid: number, text: string) {
  return (await choices(e, uid)).find(([label]) => label === text)?.[1];
}

export async function showKeyboard(
  e: Env,
  uid: number,
  message: string,
  buttons: Button[][],
  options: { onlyIfChanged?: boolean; step?: boolean } = {},
) {
  // Telegram sends back just the label. Duplicate plan names, prices and
  // subscriptions must still select the exact item the customer saw.
  const targets = new Map<string, string>();
  const keyboard = buttons.map((row) =>
    row.map((button) => {
      const label = Array.from(button.text.replace(/\s+/g, " ").trim())
        .slice(0, 60)
        .join("");
      let text = label;
      for (let i = 2; targets.has(text); i++) text = label + " · " + i;
      targets.set(text, button.callback_data!);
      return { ...button, text };
    }),
  );
  const payload = JSON.stringify([...targets]);
  if (
    options.onlyIfChanged &&
    JSON.stringify(await choices(e, uid)) === payload
  )
    return;
  await send(e, uid, message, keyboard, undefined, {
    parse_mode: "HTML",
    // Hide the previous step when a tap opens a prompt or inline controls.
    replyKeyboard: options.step ? "step" : "menu",
  });
  // The next tap may land in another PoP before a KV write propagates.
  await run(
    e,
    "INSERT OR REPLACE INTO events(key,expires_at,payload) VALUES(?,?,?)",
    "keyboard:" + uid,
    Date.now() + 30 * DAY,
    payload,
  );
}
