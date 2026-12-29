import {
  audit,
  check,
  field,
  integer,
  one,
  required,
  rows,
  run,
  subscriptionBase,
  type Env,
  type Link,
  type Plan,
  type Target,
} from "../core";
import { settings, on, type Settings } from "../config/settings-schema";
import { getOrder, orderByKey, place, settle, type Order } from "../financial";
import { finalizePaidOrder, service, type Snapshot } from "./fulfill";
import { httpGateway } from "./gateway";
import { provider } from "../providers";
import { btn, escHtml, send } from "../telegram/api";
import { locale } from "../i18n";
import { formatCardNumber } from "../utils/jalali";
export interface Intent {
  plan?: number;
  subscription?: string;
  mode?: Snapshot["mode"];
  amount?: number;
  method: Order["method"];
  discount?: string;
  key: string;
}
export async function paymentMethods(e: Env, s: Settings) {
  const methods: ("wallet" | "card" | "gateway")[] = [];
  if (on(s, "wallet_enabled")) methods.push("wallet");
  if (on(s, "card_to_card_enabled") && s.card_number) methods.push("card");
  if (
    on(s, "crypto_payment_enabled") &&
    s.gateway_url &&
    (await one(e, "SELECT 1 FROM settings WHERE key='gateway_secret'"))
  )
    methods.push("gateway");
  return methods;
}
export async function checkout(
  e: Env,
  uid: number,
  input: Intent,
  admin = false,
) {
  const key = field(input.key, 90);
  const [s, previous] = await Promise.all([
    settings(e, true),
    orderByKey(e, uid, key),
  ]);
  if (previous) return continueOrder(e, previous, s);
  let { method, mode = "incremental" } = input;
  check(["incremental", "full", "carry"].includes(mode));
  check(
    ["wallet", "gateway", "card", "trial"].includes(method) ||
      (admin && method === "admin" && input.subscription),
    "invalid",
  );
  const sid = input.subscription ? field(input.subscription) : null;
  let planId: number | null = null,
    snapshot = "{}",
    amount = 0,
    discount: string | null = null;
  let kind: Order["kind"] = "topup";
  if (sid || input.plan || method === "trial") {
    let existingLimit: number | undefined;
    check(on(s, "buy_enabled") || admin || method === "trial", "disabled");
    if (sid) {
      const sub = await service(e, sid);
      check(
        sub.telegram_id === uid &&
          !["deleted", "processing"].includes(sub.status) &&
          method !== "trial",
        "conflict",
      );
      check(!sub.trial, "trialNoRenew", 409);
      planId = sub.plan_id;
      existingLimit = sub.user_limit;
      kind = "renew";
    } else {
      planId = integer(input.plan);
      kind = method === "trial" ? "trial" : "buy";
    }
    const plan = await required<Plan>(
      e,
      `SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE p.id=? AND p.enabled=1 AND p.deleted_at IS NULL AND c.enabled=1 AND c.deleted_at IS NULL`,
      planId,
    );
    check(
      plan.trial
        ? method === "trial" && on(s, "test_enabled")
        : method !== "trial",
      "disabled",
    );
    let targets: (Target & { enabled: number })[];
    if (sid) {
      const existing = await rows<Link & { panel_enabled: number }>(
        e,
        `SELECT l.*,p.kind,p.enabled AS panel_enabled
           FROM subscription_links l JOIN panels p ON p.id=l.panel_id
          WHERE l.subscription_id=? AND l.status!='deleted'
          ORDER BY l.id LIMIT 4`,
        sid,
      );
      check(
        existing.length >= 1 &&
          existing.length <= 3 &&
          existing.every((l) => !["deleted", "processing"].includes(l.status)),
        "conflict",
        409,
      );
      check(
        existing.every((l) => l.panel_enabled),
        "setup",
      );
      targets = existing.map((l) => ({
        panel_id: l.panel_id,
        inbound_ids: l.inbound_ids,
        group_ids: l.group_ids,
        speed_mbps: l.speed_mbps,
        reset_mode: l.reset_mode,
        kind: l.kind,
        enabled: l.panel_enabled,
      }));
    } else {
      targets = await rows<Target & { enabled: number }>(
        e,
        "SELECT t.*,p.kind,p.enabled FROM plan_targets t JOIN panels p ON p.id=t.panel_id WHERE t.plan_id=? LIMIT 4",
        planId,
      );
      check(
        targets.length &&
          targets.length <= 3 &&
          targets.every((t) => t.enabled),
        "setup",
      );
    }
    if (existingLimit !== undefined) plan.user_limit = existingLimit;
    snapshot = JSON.stringify({ plan, targets, mode });
    amount = admin || plan.trial ? 0 : plan.price;
    if (input.discount && amount) {
      discount = field(input.discount, 40).toUpperCase();
      const code = await one<{ percent: number }>(
        e,
        "SELECT percent FROM discount_codes WHERE code=? AND uses<max_uses AND (expires_at=0 OR expires_at>?)",
        discount,
        Date.now(),
      );
      check(code, "badDiscount");
      amount = Math.ceil((amount * (100 - code.percent)) / 100);
    }
    if (plan.user_limit) {
      // Check the resources we will provision before reserving a discount or
      // charging the wallet. The optional Fail2ban report is for admins only.
      await Promise.all(
        targets.map(async (target) => {
          if (target.kind !== "3x-ui") return;
          const vpn = await provider(e, target.panel_id);
          check(vpn.kind === "3x-ui", "setup");
          const ids = JSON.parse(target.inbound_ids);
          check(Array.isArray(ids) && ids.length, "setup");
          const inbounds = await vpn.listInbounds();
          check(
            Array.isArray(inbounds) &&
              ids.every((id) =>
                inbounds.some((i) => i.id === integer(id) && i.enable !== false),
              ),
            "upstream",
            502,
          );
        }),
      );
    }
  } else {
    check(
      on(s, "wallet_enabled") && (method === "card" || method === "gateway"),
      "disabled",
    );
    check(
      (await paymentMethods(e, s)).includes(method),
      "topupUnavailable",
      409,
    );
    amount = integer(input.amount, Number(s.min_amount_wallet_topup), 1e12);
  }
  if (!amount && !admin && method !== "trial") method = "wallet";
  if (method === "wallet" && amount) check(on(s, "wallet_enabled"), "disabled");
  if (kind !== "topup" && (method === "card" || method === "gateway"))
    check((await paymentMethods(e, s)).includes(method), "setup");
  const order = await place(e, {
    request_key: key,
    kind,
    plan_id: planId,
    subscription_id: sid,
    method,
    discount,
    snapshot,
    amount,
    telegram_id: uid,
  });
  return continueOrder(e, order, s);
}
async function continueOrder(e: Env, o: Order, s: Settings) {
  if (o.status === "paid") return finalizePaidOrder(e, o.id);
  if (o.status === "pending" && o.method === "gateway" && !o.checkout_url) {
    const url = await httpGateway.invoice(e, s, o);
    await run(e, "UPDATE orders SET checkout_url=? WHERE id=?", url, o.id);
    o.checkout_url = url;
  }
  return o;
}
export async function receipt(
  e: Env,
  uid: number,
  id: string,
  text: string,
  photo?: string,
  notifyOwner = true,
) {
  check(text.trim() || photo);
  const o = await one<Order>(
    e,
    `UPDATE orders SET status='review',receipt=?,photo=?,updated_at=? WHERE id=? AND telegram_id=? AND method='card' AND status='pending' RETURNING *`,
    text.slice(0, 750),
    photo || null,
    Date.now(),
    id,
    uid,
  );
  check(o, "busy", 409);
  if (notifyOwner) {
    const [owner, buyer, planRow, dbAdmins] = await Promise.all([
      one<{ lang: string }>(
        e,
        "SELECT lang FROM users WHERE telegram_id=?",
        Number(e.OWNER_ID),
      ),
      one<{ name: string; balance: number }>(
        e,
        "SELECT name,balance FROM users WHERE telegram_id=?",
        uid,
      ),
      o.plan_id
        ? one<{ name: string }>(e, "SELECT name FROM plans WHERE id=?", o.plan_id)
        : Promise.resolve(null),
      rows<{ telegram_id: number }>(e, "SELECT telegram_id FROM admins"),
    ]);
    const lang = owner?.lang || "fa";
    const { t } = await locale(e, lang);
    const kindLabel =
      o.kind === "topup"
        ? t.topup
        : o.kind === "renew"
          ? t.renew
          : t.buy;
    const caption = [
      `💳 <b>${escHtml(t.review)}</b>`,
      "┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
      `🆔 ${escHtml(t.order)}: <code>${escHtml(id)}</code>`,
      `📌 ${escHtml(t.kind)}: <b>${escHtml(kindLabel)}</b>${planRow ? " · " + escHtml(planRow.name) : ""}`,
      `👤 ${escHtml(t.user)}: ${buyer ? escHtml(buyer.name) + " · " : ""}<code>${uid}</code>`,
      `💰 <b>${o.amount.toLocaleString(lang)} ${escHtml(t.toman)}</b>${o.discount ? ` · 🎟 <code>${escHtml(o.discount)}</code>` : ""}`,
      ...(buyer
        ? [`👛 ${escHtml(t.balance)}: ${buyer.balance.toLocaleString(lang)} ${escHtml(t.toman)}`]
        : []),
      ...(text.trim() ? ["", escHtml(text.slice(0, 750))] : []),
    ].join("\n");
    const staff = new Set<string>([String(e.OWNER_ID)]);
    for (const a of dbAdmins) staff.add(String(a.telegram_id));
    const results = await Promise.allSettled(
      [...staff].map((chatId) =>
        send(
          e,
          chatId,
          caption,
          [
            [
              btn("✅ " + t.approve, "approve:" + id, "success"),
              btn("❌ " + t.reject, "reject:" + id, "danger"),
            ],
            [
              btn("👤 " + t.user, "usr:" + uid),
              btn("🚫 " + t.ban, "ban:" + uid + ":1", "danger"),
            ],
          ],
          photo,
          { parse_mode: "HTML" },
        ),
      ),
    );
    if (results.every((r) => r.status === "rejected"))
      await audit(e, "telegram", "receipt-notification-failed:" + id);
  }
  return { ok: true };
}
export async function review(e: Env, id: string, approve: boolean) {
  const o = await getOrder(e, id);
  check(
    await settle(e, id, "card", approve, o.amount, "card:" + id),
    "busy",
    409,
  );
  return approve ? finalizePaidOrder(e, id) : getOrder(e, id);
}
export async function payment(e: Env, body: string, signature: string) {
  const n = await httpGateway.verify(e, body, signature);
  const o = await getOrder(e, n.order_id);
  check(o.method === "gateway" && o.amount === n.amount, "conflict", 409);
  const won = await settle(
    e,
    o.id,
    "gateway",
    true,
    n.amount,
    "custom:" + n.payment_id,
  );
  if (!won) {
    const stored = await required<{ external_payment: string }>(
      e,
      "SELECT external_payment FROM orders WHERE id=?",
      o.id,
    );
    check(
      stored.external_payment === "custom:" + n.payment_id,
      "conflict",
      409,
    );
  }
  return won || o.status === "paid" ? finalizePaidOrder(e, o.id) : null;
}
export async function summary(e: Env, o: Order, s: Settings) {
  const result = {
    id: o.id,
    amount: o.amount,
    status: o.status,
    method: o.method,
    checkout_url: o.checkout_url,
  };
  if (o.status === "fulfilled" && o.subscription_id)
    return {
      ...result,
      url: subscriptionBase(e) + "/s/" + (await service(e, o.subscription_id)).sub_token,
    };
  if (o.status === "pending" && o.method === "card")
    return {
      ...result,
      card: [s.after_buy_text, s.card_number, s.card_bank_name, s.card_holder]
        .filter(Boolean)
        .join("\n"),
      card_number: s.card_number ? formatCardNumber(s.card_number) : "",
      card_raw: s.card_number.replace(/\D/g, ""),
      card_bank: s.card_bank_name,
      card_holder: s.card_holder,
      card_note: s.after_buy_text,
    };
  return result;
}
