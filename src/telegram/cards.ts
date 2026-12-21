import { rows, type Env, type User } from "../core";
import { on, type Settings } from "../config/settings-schema";
import { subscriptionSummary } from "../services/subscriptions";
import { btn, escHtml, resolveBotUsername, urlBtn, type Button } from "./api";
import { externalSupport, type SubscriptionAction } from "./commands";

export const statusDot = (s: string) =>
  ["active", "fulfilled", "healthy", "open", "approved"].includes(s)
    ? "🟢"
    : [
          "pending",
          "pending_ip",
          "review",
          "processing",
          "throttled",
          "onHold",
        ].includes(s)
      ? "🟡"
      : "🔴";

// Only an explicit payment or ticket callback can advance past this menu.
export async function subscriptionMenu(
  e: Env,
  user: User,
  s: Settings,
  t: Settings,
  action: SubscriptionAction,
  id?: string,
  allowManagement = false,
) {
  const uid = user.telegram_id;
  const sub = id
    ? await subscriptionSummary(e, uid, id, allowManagement)
    : null;
  if (id && !sub) return null;
  const title = sub ? t[action] + " — " + sub.name : t[action];
  const heading = [
    `${action === "renew" ? "🔄" : "📞"} <b>${escHtml(title)}</b>`,
  ];
  if (sub)
    heading.push(
      `🆔 ${escHtml(t.subscriptionId)}: <code>${escHtml(sub.id)}</code>`,
    );
  heading.push("┄┄┄┄┄┄┄┄┄┄┄┄┄┄");
  const nav = id
    ? [btn("⬅️ " + t.back, "service:" + id)]
    : [btn("🏠 " + t.home, "home")];
  if (action === "renew") {
    if (!sub) return null;
    const manage = sub.telegram_id !== uid;
    if (sub.trial || !sub.enabled || (!manage && !on(s, "buy_enabled")))
      return {
        text: [
          ...heading,
          escHtml(sub.trial ? t.trialNoRenew : t.renewUnavailable),
        ].join("\n"),
        buttons: [],
        nav,
      };
    const modes = [
      ["incremental", "➕ " + t.incremental],
      ["full", "🔄 " + t.full],
      ["carry", "♻️ " + t.carry],
    ];
    const volText = sub.volume_gb ? `${sub.volume_gb} GB` : t.unlimited;
    const durText = sub.duration_days
      ? `${sub.duration_days} ${t.days}`
      : t.unlimited;
    return {
      text: [
        ...heading,
        `💰 ${escHtml(t.priceLabel)}: <b>${sub.price.toLocaleString(user.lang)} ${escHtml(t.toman)}</b>`,
        `📶 ${escHtml(t.volumeLabel)}: <b>${escHtml(volText)}</b>  ·  ⏳ ${escHtml(t.durationLabel)}: <b>${escHtml(durText)}</b>`,
        ...(!manage && on(s, "wallet_enabled")
          ? [`👛 ${escHtml(t.balance)}: <b>${user.balance.toLocaleString(user.lang)} ${escHtml(t.toman)}</b>`]
          : []),
        "",
        `• <b>${escHtml(t.incremental)}</b>: ${escHtml(t.renewModeIncrementalHint)}`,
        `• <b>${escHtml(t.full)}</b>: ${escHtml(t.renewModeFullHint)}`,
        `• <b>${escHtml(t.carry)}</b>: ${escHtml(t.renewModeCarryHint)}`,
      ].join("\n"),
      buttons: modes.map(([mode, label]) => [
        btn(
          label,
          (manage ? "ar:" : "mode:") + id + ":" + mode,
          mode === "full" ? "primary" : undefined,
        ),
      ]),
      nav,
    };
  }
  const tickets = await rows<{ id: number; status: string }>(
    e,
    "SELECT id,status FROM tickets WHERE telegram_id=? ORDER BY id DESC LIMIT 12",
    uid,
  );
  const contact =
    s.dsub_support_url &&
    externalSupport(s.dsub_support_url, await resolveBotUsername(e, s));
  const buttons: Button[][] = [];
  if (on(s, "support_ticket_new_enabled")) {
    const target = id ? "ticket:0:" + id : "ticket:0";
    buttons.push([btn("🎫 " + t.newTicket, target, "primary")]);
  }
  for (const ticket of tickets) {
    const dot = statusDot(ticket.status);
    const label = `${dot} #${ticket.id} · ${t[ticket.status] || ticket.status}`;
    buttons.push([btn(label, "ticket:" + ticket.id)]);
  }
  if (contact) buttons.push([urlBtn("💬 " + t.support, contact)]);
  return {
    text: [...heading, escHtml(s.contact_text || t.supportGreeting)].join("\n"),
    buttons,
    nav,
  };
}
