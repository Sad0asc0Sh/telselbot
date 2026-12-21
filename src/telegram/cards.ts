import { required, rows, type Env, type Plan } from "../core";
import { on, type Settings } from "../config/settings-schema";
import { btn, escHtml, urlBtn } from "./api";

const div = "┄┄┄┄┄┄┄┄┄┄┄";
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

export async function renewalCard(
  e: Env,
  id: string,
  plan: number,
  lang: string,
  t: Settings,
  admin = false,
) {
  const p = await required<Plan>(
    e,
    "SELECT name,price,volume_gb,duration_days FROM plans WHERE id=?",
    plan,
  );
  const prefix = admin ? "ar:" : "mode:";
  return {
    text: `🔄 <b>${escHtml(t.renewSub)} — ${escHtml(p.name)}</b>\n${div}\n💰 <b>${p.price.toLocaleString(lang)} ${escHtml(t.toman)}</b>\n📶 ${p.volume_gb || t.unlimited} GB · ⏳ ${p.duration_days || t.unlimited} ${escHtml(t.days)}`,
    buttons: [
      [btn("➕ " + t.incremental, prefix + id + ":incremental")],
      [btn("🔄 " + t.full, prefix + id + ":full", "primary")],
      [btn("♻️ " + t.carry, prefix + id + ":carry")],
    ],
  };
}

export async function supportCard(
  e: Env,
  uid: number,
  s: Settings,
  t: Settings,
  isFa: boolean,
) {
  const tickets = await rows<{ id: number; status: string }>(
    e,
    "SELECT id,status FROM tickets WHERE telegram_id=? ORDER BY id DESC LIMIT 12",
    uid,
  );
  return {
    text: `📞 <b>${escHtml(t.support)}</b>\n${div}\n${escHtml(s.contact_text || (isFa ? "چطور می‌توانیم کمکتان کنیم؟" : "How can we help you?"))}`,
    buttons: [
      ...(on(s, "support_ticket_new_enabled")
        ? [[btn("🎫 " + t.newTicket, "ticket:0", "primary")]]
        : []),
      ...tickets.map((l) => [
        btn(
          `${statusDot(l.status)} #${l.id} · ${t[l.status] || l.status}`,
          "ticket:" + l.id,
        ),
      ]),
      ...(s.dsub_support_url
        ? [[urlBtn("💬 " + t.support, s.dsub_support_url)]]
        : []),
    ],
  };
}
