import {
  audit,
  base,
  check,
  DAY,
  field,
  getKV,
  integer,
  Problem,
  putKV,
  required,
  rows,
  run,
  user,
  type Env,
  type User,
  type Plan,
} from "../core";
import { isAdmin } from "../auth";
import {
  fields,
  schema,
  settings,
  on,
  type Settings,
} from "../config/settings-schema";
import { dict, locale } from "../i18n";
import { getOrder, type Order } from "../financial";
import {
  checkout,
  paymentMethods,
  receipt,
  summary,
  type Intent,
} from "../payments";
import { links, notifyOrder, service } from "../payments/fulfill";
import { adminWrite } from "../services/admin";
import { restoreTelegram, sendBackup } from "../services/backup";
import { ticket, messages } from "../services/tickets";
import { options } from "../providers";
import { sharedUsage, usage } from "../portal";
import { metered } from "../services/quota";
import { GiB } from "../providers/threexui";
import { GB } from "../providers/dn3ui";
import { btn, joined, send, telegram, urlBtn, type Button } from "./api";
interface Person {
  id: number;
  first_name?: string;
  username?: string;
}
interface Message {
  from: Person;
  chat: { id: number; type?: string };
  text?: string;
  photo?: { file_id: string }[];
  caption?: string;
  document?: { file_id: string };
}
export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: { from: Person; id: string; data: string; message: Message };
}
type State = { action: string; intent?: Intent; value?: string };
type Item = { id: number; name: string };
const digits = (s: string) =>
  s.replace(/[۰-۹٠-٩]/g, (c) => String(c.charCodeAt(0) & 15));
export async function processUpdate(e: Env, update: Update) {
  const cb = update.callback_query,
    m = cb?.message || update.message,
    who = cb?.from || m?.from;
  if (
    !m ||
    !who ||
    m.chat.id !== who.id ||
    !Number.isSafeInteger(update.update_id)
  )
    return;
  const key = "tg:" + update.update_id;
  if (await getKV(e, key)) return;
  if (
    !(await run(
      e,
      "INSERT OR IGNORE INTO events(key,expires_at) VALUES(?,?)",
      key,
      Date.now() + 2 * DAY,
    ))
  )
    return;
  const ack = cb
    ? telegram(e, "answerCallbackQuery", { callback_query_id: cb.id }).catch(
        () => undefined,
      )
    : Promise.resolve();
  let t = dict("fa");
  try {
    const [u, s, admin] = await Promise.all([
      user(e, who.id, who.first_name || who.username || String(who.id)),
      settings(e),
      isAdmin(e, who.id),
      ack,
      putKV(e, key, 1, DAY / 1000),
    ]);
    const l = await locale(e, u.lang);
    t = l.t;
    if (!admin && !(await joined(e, s, who.id))) {
      await send(e, who.id, t.join, [
        [
          urlBtn(
            s.force_join_channel,
            "https://t.me/" + s.force_join_channel.slice(1),
          ),
        ],
        [btn(t.check, "home")],
      ]);
      return;
    }
    await handle(e, u, update, s, t, admin);
  } catch (err) {
    await send(
      e,
      who.id,
      t[err instanceof Problem ? err.code : "error"] || t.error,
      [[btn(t.home, "home")]],
    ).catch(() => undefined);
  }
}
async function handle(
  e: Env,
  u: User,
  update: Update,
  s: Settings,
  t: Settings,
  admin: boolean,
) {
  const uid = u.telegram_id,
    cb = update.callback_query,
    m = update.message,
    text = m?.text?.trim() || "",
    fsm = "fsm:" + uid;
  const key = "telegram:" + update.update_id;
  let data = cb?.data || "";
  if (text.startsWith("/")) {
    const [command, arg] = text.split(" ");
    data =
      command === "/start" && arg?.startsWith("renew_")
        ? "renew:" + arg.slice(6)
        : arg === "support"
          ? "support"
          : (
              {
                "/admin": "admin",
                "/buy": "buy",
                "/services": "services",
                "/language": "language",
                "/wallet": "wallet",
                "/support": "support",
                "/backup": "backup",
                "/restore": "restore",
              } as Record<string, string>
            )[command] || "home";
  }
  const [action, a, b] = data.split(":");
  const home = [btn(t.home, "home")];
  const say = (message: string, buttons: Button[][] = []) =>
    send(e, uid, message, [...buttons, home]);
  // A versioned cache key avoids KV's one-write-per-second limit. D1 arbitrates stale prompts.
  const state = async (
    state: State,
    prompt: string,
    buttons: Button[][] = [],
  ) => {
    await Promise.all([
      putKV(e, fsm + ":" + key, state, 900),
      run(
        e,
        "INSERT OR REPLACE INTO events(key,expires_at,count,payload) VALUES(?,?,?,?)",
        fsm,
        Date.now() + 900000,
        update.update_id,
        JSON.stringify(state),
      ),
    ]);
    return say(prompt, buttons);
  };
  const web = (url: string, label: string): Button => ({
    text: label,
    web_app: { url: base(e) + url },
  });
  const adminWeb = [web("/admin", t.admin)];
  const perform = async (k: string, d: Record<string, unknown>) => {
    check(admin, "auth");
    const result = await adminWrite(e, k, d);
    await audit(e, String(uid), k);
    return say(
      result && typeof result === "object" && "status" in result
        ? t[String(result.status)] || t.saved
        : t.saved,
      [adminWeb],
    );
  };
  const pay = async (intent: Intent) => {
    const o = await checkout(e, uid, intent);
    if (["failed", "fulfilled"].includes(o.status)) return notifyOrder(e, o);
    const result = await summary(e, o, s);
    const line = o.amount.toLocaleString(u.lang) + " " + t.toman;
    if ("card" in result)
      return state(
        { action: "receipt", value: o.id },
        line + "\n" + result.card + "\n" + t.receipt,
      );
    return say(
      line,
      result.checkout_url ? [[urlBtn(t.pay, result.checkout_url)]] : [],
    );
  };
  const topupMethods = async () => {
    if (!on(s, "wallet_enabled")) return [];
    return (await paymentMethods(e, s)).filter((m) => m !== "wallet");
  };
  const methods = async (i: Intent) => {
    const topup = i.amount !== undefined;
    const available = topup ? await topupMethods() : await paymentMethods(e, s);
    if (!available.length)
      return say(t[topup ? "topupUnavailable" : "paymentUnavailable"]);
    // An old message must never be able to authorize a different basket.
    const checkoutId = i.key.split(":").at(-1);
    const buttons = available.map((m) => [
      btn(t[m], "pay:" + m + ":" + checkoutId),
    ]);
    if (i.plan || i.subscription)
      buttons.push([
        btn(
          t.discount + (i.discount ? " · " + i.discount : ""),
          "discount:" + checkoutId,
        ),
      ]);
    return state(
      { action: "methods", intent: i },
      t.pay +
        " · " +
        t.balance +
        " " +
        u.balance.toLocaleString(u.lang) +
        " " +
        t.toman,
      buttons,
    );
  };
  const current = async () => {
    const row = await required<{ count: number; payload: string }>(
      e,
      "SELECT count,payload FROM events WHERE key=? AND expires_at>?",
      fsm,
      Date.now(),
    );
    const st =
      (await getKV<State>(e, fsm + ":telegram:" + row.count)) ??
      (JSON.parse(row.payload) as State);
    if (!data)
      check(
        await run(
          e,
          "DELETE FROM events WHERE key=? AND count=?",
          fsm,
          row.count,
        ),
        "timeout",
      );
    return st;
  };
  if (!data) {
    const st = await current(),
      v = st.value || "";
    if (st.action === "receipt") {
      check(text || m?.photo?.length);
      await receipt(
        e,
        uid,
        v,
        text || m?.caption || "",
        m?.photo?.at(-1)?.file_id,
      );
      return say(t.review);
    }
    if (st.action === "discount" && st.intent)
      return methods({ ...st.intent, discount: field(text, 40) });
    if (st.action === "topup") {
      if (!(await topupMethods()).length) return say(t.topupUnavailable);
      return methods({
        amount: integer(digits(text), +s.min_amount_wallet_topup),
        method: "card",
        key,
      });
    }
    if (st.action === "ticket") {
      check(on(s, "support_ticket_new_enabled"));
      const out = await ticket(e, uid, Number(v), text);
      return say(t.saved + " #" + out.id);
    }
    check(admin, "auth");
    if (st.action === "setting") {
      const f = fields.find((x) => x.key === v);
      check(f && f.type !== "secret");
      const value = f.type === "number" ? digits(text) : text;
      return perform("settings", { [v]: value === "-" ? "" : value });
    }
    if (st.action === "adjust")
      return perform("adjust", { telegram_id: v, delta: digits(text), key });
    if (st.action === "broadcast") return perform("broadcast", { body: text });
    if (st.action === "category") return perform("categories", { name: text });
    if (st.action === "reply") return perform("reply", { id: v, body: text });
    if (st.action === "restore") {
      check(String(uid) === e.OWNER_ID && m?.document?.file_id, "auth");
      await restoreTelegram(e, integer(v, 0), m.document.file_id);
      return say(t.saved);
    }
    return say(t.timeout);
  }
  if (action === "home") {
    await run(e, "DELETE FROM events WHERE key=?", fsm);
    const buttons: Button[][] = [];
    if (on(s, "buy_enabled")) buttons.push([btn(s.btn_buy || t.buy, "buy")]);
    buttons.push([
      btn(s.btn_my_orders || t.services, "services"),
      ...(on(s, "wallet_enabled")
        ? [btn(s.btn_wallet || t.wallet, "wallet")]
        : []),
    ]);
    if (on(s, "test_enabled")) buttons.push([btn(t.trial, "trial")]);
    buttons.push([btn(t.support, "support"), btn(t.language, "language")]);
    if (on(s, "miniapp_enabled")) buttons.push([web("/mini", t.mini)]);
    if (admin) buttons.push([btn(t.admin, "admin")]);
    return send(
      e,
      uid,
      s.store_name + "\n" + (s.welcome_text || t.welcome),
      buttons,
    );
  }
  if (action === "language") {
    const l = await locale(e, u.lang);
    if (a) {
      check(l.languages.some((x) => x.code === a));
      await run(e, "UPDATE users SET lang=? WHERE telegram_id=?", a, uid);
      const next = (await locale(e, a)).t;
      return send(e, uid, next.saved, [[btn(next.home, "home")]]);
    }
    return say(
      t.language,
      l.languages.map((x) => [btn(x.name, "language:" + x.code)]),
    );
  }
  if (action === "buy") {
    check(on(s, "buy_enabled"), "disabled");
    const cats = await rows<Item>(
      e,
      `SELECT c.id,c.name FROM categories c WHERE c.enabled=1 AND EXISTS
       (SELECT 1 FROM plans p WHERE p.category_id=c.id AND p.enabled=1 AND p.trial=0)
       ORDER BY c.id LIMIT 35`,
    );
    return say(
      cats.length ? s.buy_text || t.category : t.noPlans,
      cats.map((c) => [btn(c.name, "cat:" + c.id)]),
    );
  }
  if (action === "cat" || action === "trial") {
    check(
      on(s, action === "trial" ? "test_enabled" : "buy_enabled"),
      "disabled",
    );
    const plans = await rows<Plan>(
      e,
      action === "trial"
        ? "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE c.enabled=1 AND p.enabled=1 AND p.trial=1 ORDER BY p.id LIMIT 30"
        : "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE c.enabled=1 AND p.category_id=? AND p.enabled=1 AND p.trial=0 ORDER BY p.id LIMIT 30",
      ...(action === "trial" ? [] : [integer(a)]),
    );
    return say(
      plans.length ? t.plans : t[action === "trial" ? "noTrials" : "noPlans"],
      plans.map((p) => [
        btn(
          p.name +
            " · " +
            (p.trial ? t.free : p.price.toLocaleString(u.lang) + " " + t.toman),
          (p.trial ? "try:" : "plan:") + p.id,
        ),
      ]),
    );
  }
  if (action === "try") return pay({ plan: integer(a), method: "trial", key });
  if (action === "plan" || action === "choose") {
    check(on(s, "buy_enabled"), "disabled");
    const p = await required<Plan>(
      e,
      "SELECT p.* FROM plans p JOIN categories c ON c.id=p.category_id WHERE p.id=? AND p.enabled=1 AND p.trial=0 AND c.enabled=1",
      integer(a),
    );
    if (action === "choose")
      return methods({ plan: p.id, method: "wallet", key });
    return say(
      `${p.name} · ${p.price} ${t.toman}\n${p.volume_gb || t.unlimited} GB · ${p.duration_days || t.unlimited} ${t.days}`,
      [[btn(t.pay, "choose:" + p.id)]],
    );
  }
  if (action === "discount" || action === "pay") {
    const st = await current();
    check(st.action === "methods" && st.intent, "timeout");
    check(
      st.intent.key === "telegram:" + (action === "pay" ? b : a),
      "timeout",
    );
    if (action === "discount")
      return state({ ...st, action: "discount" }, t.discount);
    check(["card", "wallet", "gateway"].includes(a));
    return pay({ ...st.intent, method: a as Intent["method"] });
  }
  if (action === "wallet")
    return say(
      t.balance + " · " + u.balance.toLocaleString(u.lang) + " " + t.toman,
      (await topupMethods()).length ? [[btn(t.topup, "topup")]] : [],
    );
  if (action === "topup") {
    if (!(await topupMethods()).length) return say(t.topupUnavailable);
    return state(
      { action: "topup" },
      t.amount + "\n" + t.minimum + " " + s.min_amount_wallet_topup,
    );
  }
  if (action === "services" || action === "inspect") {
    const person = action === "inspect" && admin ? integer(a) : uid;
    const list = await rows<{ id: string; name: string; status: string }>(
      e,
      `SELECT s.id,p.name,s.status FROM subscriptions s JOIN plans p ON s.plan_id=p.id WHERE s.telegram_id=? AND s.status!='deleted' ORDER BY s.created_at DESC LIMIT 35`,
      person,
    );
    return say(
      list.length ? t.services : t.nothing,
      list.map((x) => [btn(x.name + " · " + t[x.status], "service:" + x.id)]),
    );
  }
  if (action === "service" || action === "renew" || action === "mode") {
    const sub = await service(e, a);
    check(sub.telegram_id === uid || admin, "auth");
    const manage = admin && sub.telegram_id !== uid;
    if (action !== "service" && sub.trial) return say(t.trialNoRenew);
    if (action === "mode") {
      check(!manage, "auth");
      return methods({
        subscription: a,
        mode: b as Intent["mode"],
        method: "wallet",
        key,
      });
    }
    if (action === "renew") {
      const p = await required<Plan>(
        e,
        "SELECT price FROM plans WHERE id=?",
        sub.plan_id,
      );
      const modes = ["incremental", "full", "carry"];
      return say(
        t.renew + " · " + p.price + " " + t.toman,
        modes.map((x) => [btn(t[x], (manage ? "ar:" : "mode:") + a + ":" + x)]),
      );
    }
    const ls = await links(e, a);
    const values = await Promise.all(
      ls.map(async (l) => ({
        l,
        stats: await usage(e, l).catch(() => undefined),
      })),
    );
    const pooled = sub.quota_bytes !== null;
    const limit = (bytes: number, unit: number) =>
      bytes ? (bytes / unit).toFixed(2) : t.unlimited;
    const lines = values.map(({ l, stats: v }) => {
      if (!v) return l.kind + " · " + t.offline;
      const unit = l.kind === "3x-ui" || pooled ? GiB : GB;
      const used =
        l.kind === "dn3-ui" && !pooled ? metered(l, v.down) : v.up + v.down;
      const expires =
        v.expiry > 0
          ? new Date(v.expiry - 1).toLocaleDateString(u.lang)
          : v.expiry < 0
            ? t.onHold
            : l.kind === "dn3-ui" && l.duration_days
              ? l.duration_days +
                " " +
                (l.duration_days === 1
                  ? t.dayUnit
                  : t.days.toLocaleLowerCase(u.lang)) +
                " · " +
                t.afterIp
              : t.unlimited;
      return `${l.kind} · ${t[v.status]} · ${(used / unit).toFixed(2)}${pooled ? "" : " / " + limit(v.total, unit)} GB · ${expires}`;
    });
    if (sub.quota_bytes !== null) {
      const q = sharedUsage(sub.quota_bytes, values);
      lines.unshift(
        `${t.sharedQuota} · ${((q.up + q.down) / GiB).toFixed(2)} / ${limit(q.total, GiB)} GB${q.status === "quotaExhausted" ? "\n" + t.quotaExhausted : ""}`,
      );
    }
    const url = base(e) + "/s/" + sub.sub_token;
    return say(lines.join("\n") + "\n" + url, [
      [
        urlBtn(t.subscription, url + "?view=page"),
        ...(sub.trial ? [] : [btn(t.renew, "renew:" + a)]),
      ],
      ...(ls.some((x) => x.kind === "dn3-ui")
        ? [[urlBtn(t.activate, url + "?view=page")]]
        : []),
      ...(manage ? [[btn(t.delete, "askdel:" + a)]] : []),
    ]);
  }
  if (action === "support") {
    const list = await rows<{ id: number }>(
      e,
      "SELECT id FROM tickets WHERE telegram_id=? AND status='open' ORDER BY id DESC LIMIT 12",
      uid,
    );
    return say(s.contact_text || t.support, [
      ...(on(s, "support_ticket_new_enabled")
        ? [[btn(t.newTicket, "ticket:0")]]
        : []),
      ...list.map((l) => [btn("#" + l.id, "ticket:" + l.id)]),
      ...(s.dsub_support_url ? [[urlBtn(t.support, s.dsub_support_url)]] : []),
    ]);
  }
  if (action === "ticket" || (action === "aticket" && admin)) {
    const thread = +a
      ? await messages(e, integer(a), action === "ticket" ? uid : undefined)
      : [];
    return state(
      { action: action === "ticket" ? "ticket" : "reply", value: a },
      thread
        .map((x) => x.body)
        .join("\n")
        .slice(-3000) +
        "\n" +
        t.message,
    );
  }
  check(admin, "auth");
  if (action === "admin") {
    const items = [
      "panels",
      "categories",
      "plans",
      "users",
      "orders",
      "settings",
      "languages",
      "tickets",
      "broadcast",
      "backup",
      "restore",
    ];
    return say(t.admin, [
      adminWeb,
      ...items.map((x) => [btn(t[x], "adm:" + x)]),
    ]);
  }
  if (action === "adm") {
    if (a === "settings")
      return say(
        t.settings,
        schema.map((x, i) => [btn(t[x.section], "sec:" + i)]),
      );
    if (a === "users") {
      const users = await rows<User>(
        e,
        "SELECT * FROM users ORDER BY rowid DESC LIMIT 20",
      );
      return say(t.users, [
        adminWeb,
        ...users.map((x) => [
          btn(x.name + " · " + x.telegram_id, "usr:" + x.telegram_id),
        ]),
      ]);
    }
    if (a === "orders") {
      const pending = await rows<Order>(
        e,
        "SELECT * FROM orders WHERE status='review' LIMIT 12",
      );
      return say(t.orders, [
        adminWeb,
        ...pending.map((o) => [btn(o.id + " · " + o.amount, "review:" + o.id)]),
      ]);
    }
    if (a === "tickets") {
      const list = await rows<Item>(
        e,
        "SELECT id FROM tickets WHERE status='open' ORDER BY id DESC LIMIT 20",
      );
      return say(
        t.tickets,
        list.map((x) => [btn("#" + x.id, "aticket:" + x.id)]),
      );
    }
    if (a === "broadcast") return state({ action: "broadcast" }, t.broadcast);
    if (a === "categories")
      return state({ action: "category" }, t.name, [adminWeb]);
    if (a === "panels" || a === "backup" || a === "restore") {
      const list = await rows<Item>(e, "SELECT id,name FROM panels LIMIT 25");
      return say(t[a], [
        adminWeb,
        ...(a !== "panels" ? [[btn(t.store, a + ":0")]] : []),
        ...list.map((x) => [
          btn(x.name, (a === "panels" ? "test" : a) + ":" + x.id),
        ]),
      ]);
    }
    return say(t[a], [[web("/admin?view=" + a, t[a])]]);
  }
  if (action === "review") {
    const o = await getOrder(e, a);
    return send(
      e,
      uid,
      o.amount + " " + t.toman + "\n" + (o.receipt || ""),
      [[btn(t.approve, "approve:" + a), btn(t.reject, "reject:" + a)]],
      o.photo,
    );
  }
  if (action === "approve" || action === "reject")
    return perform(action, { id: a });
  if (action === "sec")
    return say(
      t.settings,
      schema[integer(a, 0)].fields
        .filter((f) => f.type !== "secret")
        .map((f) => [btn(t["setting." + f.key], "set:" + fields.indexOf(f))]),
    );
  if (action === "set") {
    const f = fields[integer(a, 0)];
    check(f && f.type !== "secret");
    if (f.type === "boolean")
      return perform("settings", { [f.key]: !on(s, f.key) });
    return state(
      { action: "setting", value: f.key },
      t["setting." + f.key] + "\n" + s[f.key] + "\n" + t.enter,
    );
  }
  if (action === "test")
    return say(
      t.healthy +
        "\n" +
        (await options(e, integer(a), true))
          .map((x) => x.id + " · " + x.name)
          .join("\n"),
      [adminWeb],
    );
  if (action === "usr") {
    const x = await required<User>(
      e,
      "SELECT * FROM users WHERE telegram_id=?",
      integer(a),
    );
    return say(x.name + " · " + x.balance, [
      [
        btn(t.adjust, "adjust:" + a),
        btn(
          t[x.banned ? "unban" : "ban"],
          "ban:" + a + ":" + Number(!x.banned),
        ),
      ],
      [btn(t.services, "inspect:" + a)],
    ]);
  }
  if (action === "ban") return perform("ban", { telegram_id: a, banned: +b });
  if (action === "adjust")
    return state({ action: "adjust", value: a }, t.adjust);
  if (action === "ar") return perform("renew", { id: a, mode: b, key });
  if (action === "askdel")
    return say(t.confirm, [[btn(t.delete, "delete:" + a)]]);
  if (action === "delete") return perform("delete", { id: a });
  if (action === "backup") {
    await sendBackup(e, integer(a || 0, 0));
    return say(t.saved);
  }
  if (action === "restore") {
    check(e.OWNER_ID === String(uid), "auth");
    return state(
      { action: "restore", value: a || "0" },
      t.restoreHint + "\n" + t.file,
    );
  }
  return say(t.invalid);
}
