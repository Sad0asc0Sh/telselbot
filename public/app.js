const mode = document.body.dataset.mode;
const $ = (s) => document.querySelector(s);
const app = $("#app"),
  modal = $("#modal"),
  out = $("output");
let init =
  new URLSearchParams(location.hash.slice(1)).get("tgWebAppData") ||
  sessionStorage.getItem("init") ||
  "";
if (init) sessionStorage.setItem("init", init);
let code = localStorage.getItem("lang") || "fa",
  t = {},
  langs = [],
  csrf = "",
  me,
  section = new URLSearchParams(location.search).get("view") || "dashboard",
  page = 0,
  filter = "",
  timer;
const icons = {
  dashboard: "M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z",
  panels: "M3 4h18v6H3z M3 14h18v6H3z M6 7h2 M6 17h2",
  categories: "M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z",
  plans: "M12 3 2 8l10 5 10-5z M2 12l10 5 10-5 M2 16l10 5 10-5",
  users:
    "M14 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M3 21v-2q0-5 7-5t7 5v2 M18 4q5 4 0 7 M19 15q3 1 3 5",
  orders: "M5 3h14v18l-4-2-3 2-3-2-4 2z M9 8h6 M9 12h4",
  wallet: "M20 8H5a2 2 0 0 1 0-4h12v4 M3 6v12q0 2 2 2h15V8 M21 12h-6v4h6z",
  tickets: "M3 4h18v13H9l-6 4z M7 9h10 M7 13h5",
  discounts: "M4 4h7l10 10-7 7L4 11z M8 8h.1",
  languages:
    "M2 5h12 M8 3v2 M4 9l7 7 M12 5Q11 13 3 17 M12 21l5-12 5 12 M14 17h6",
  broadcast: "M3 9h6l10-5v16l-10-5H3z M6 15l1 6h4l-2-6 M22 10v4",
  settings:
    "M4 6h7 M15 6h5 M4 18h5 M13 18h7 M4 12h2 M10 12h10 M15 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M10 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M13 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  backup: "M3 5h18v15H3z M8 5v5h8V5 M8 20v-6h8v6",
  audit: "M4 3h16v18H4z M8 8h8 M8 12h8 M8 16h5",
  refresh: "M20 10a8 8 0 1 0-1 7 M20 4v6h-6",
  buy: "M2 4h3l3 12h11l3-9H6 M10 20h.1 M18 20h.1",
  services: "M12 3 3 7v5c0 5 5 8 9 10 4-2 9-5 9-10V7z M8 12l3 3 5-6",
  support:
    "M4 15V9a8 8 0 1 1 16 0v6 M4 10h3v7H4z M17 10h3v7h-3z M20 17q0 4-8 4",
};
const icon = (k) =>
  icons[k]
    ? `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[k]}"/></svg>`
    : "";
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const label = (k) => esc(Object.hasOwn(t, k) ? t[k] : k);
const money = (n) => Number(n).toLocaleString(code) + " " + label("toman");
const status = (k) => `<span class="badge ${esc(k)}">${label(k)}</span>`;
const key = () => crypto.randomUUID();
const acts = new Map();
function attr(fn) {
  const id = key();
  acts.set(id, fn);
  return 'data-action="' + id + '"';
}
const btn = (name, fn, cls = "soft", image = "") =>
  `<button type="button" class="${cls}" ${attr(fn)}>${icon(image)}${label(name)}</button>`;
const link = (name, href) =>
  `<a class="button" target="_blank" rel="noopener noreferrer" href="${esc(href)}">${label(name)} ↗</a>`;
function input(
  name,
  title,
  value = "",
  type = "text",
  required = false,
  extra = "",
) {
  if (type === "checkbox")
    return `<label class="check"><input type="checkbox" name="${name}" ${value ? "checked" : ""}>${label(title)}</label>`;
  const props = `name="${name}" ${required ? "required" : ""} ${extra}`;
  return `<label>${label(title)}${type === "textarea" ? `<textarea ${props}>${esc(value)}</textarea>` : `<input ${props} type="${type}" value="${esc(value)}">`}</label>`;
}
const opts = (list, value) =>
  list
    .map((x) => {
      const [id, n] = Array.isArray(x) ? x : [x, t[x] || x];
      return `<option value="${esc(id)}" ${String(value) === String(id) ? "selected" : ""}>${esc(n)}</option>`;
    })
    .join("");
const select = (name, title, list, value) =>
  `<label>${label(title)}<select name="${name}" required>${opts(list, value)}</select></label>`;
const form = (html, fn, title = "save") =>
  `<form ${attr(fn)}>${html}<button type="submit">${label(title)}</button></form>`;
const empty = (k = "nothing") => `<div class="empty">${label(k)}</div>`;
const card = (title, content) =>
  `<section><div class="title">${icon(title)}${label(title)}</div>${content}</section>`;
const row = (name, desc, actions = "") =>
  `<div class="row"><div><strong>${name}</strong><p>${desc}</p></div><div class="actions">${actions}</div></div>`;
const grid = (content) => `<div class="grid">${content}</div>`;
function notice(k) {
  const error = modal.open ? modal.querySelector(".error") : null;
  if (error) {
    error.textContent = t[k] || t.error;
    return;
  }
  clearTimeout(timer);
  out.textContent = t[k] || t.error;
  out.hidden = false;
  timer = setTimeout(() => (out.hidden = true), 3500);
}
function show(title, html) {
  modal.innerHTML = `<div class="line"><h2>${label(title)}</h2>${btn("close", () => modal.close())}</div>${html}<p class="error" role="alert"></p>`;
  if (!modal.open) modal.showModal();
}
async function dispatch(el) {
  const fn = acts.get(el.dataset.action);
  if (!fn) return;
  const button = el.tagName === "FORM" ? el.querySelector("[type=submit]") : el;
  if (button.disabled) return;
  const body =
    el.tagName === "FORM" ? Object.fromEntries(new FormData(el)) : {};
  button.disabled = true;
  try {
    await fn(body, el);
  } catch (e) {
    notice(e.message);
  } finally {
    button.disabled = false;
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-action]");
  if (b) dispatch(b);
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  dispatch(e.target);
});
document.addEventListener("change", async (e) => {
  if (e.target.id !== "lang") return;
  code = e.target.value;
  localStorage.setItem("lang", code);
  try {
    if (mode === "mini" && me) await api("language", { code });
    await boot();
  } catch (err) {
    notice(err.message);
  }
});
async function api(path, body, blob = false, extra = {}) {
  const headers = { "X-CSRF-Token": csrf, ...extra };
  if (init && path !== "login") headers["X-Telegram-Init-Data"] = init;
  const options = { headers };
  if (body !== undefined) {
    options.method = "POST";
    if (body instanceof FormData) options.body = body;
    else {
      options.body = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
  }
  const url = path.startsWith("/")
    ? path
    : "/api/" + (mode === "mini" ? "miniapp" : "admin") + "/" + path;
  const r = await fetch(url, options);
  if (!r.ok)
    throw new Error((await r.json().catch(() => ({}))).error || "error");
  return blob ? r : await r.json();
}
const langPicker = () =>
  `<select aria-label="${label("language")}" id="lang">${opts(
    langs.map((l) => [l.code, l.name]),
    code,
  )}</select>`;
const brand = (name = "Telsel") =>
  `<div class="brand"><i class="mark"></i>${esc(name)}</div>`;
async function landing() {
  const login = form(
    input(
      "password",
      "password",
      "",
      "password",
      true,
      'autocomplete="current-password"',
    ),
    async (d) => {
      csrf = (await api("login", d)).csrf;
      await renderAdmin();
    },
    "login",
  );
  const admin = mode === "admin";
  const store = admin ? {} : await api("/api/store");
  const actions = `<div class="actions">${store.bot ? link("botLink", "https://t.me/" + store.bot) : label("loginMini")}${store.channel ? link("join", "https://t.me/" + store.channel.slice(1)) : ""}${mode === "index" ? link("login", "/admin") : ""}</div>`;
  app.innerHTML = `<div class="landing"><div class="login"><div class="cover"><div class="line">${brand(store.name)}${langPicker()}</div><h1>${label(admin ? "admin" : "store")}</h1><p>${label(admin ? "adminHint" : "startBot")}</p></div><section>${admin ? login : actions}</section></div></div>`;
}
async function boot() {
  const l = await api("/api/locale/" + code);
  t = l.t;
  langs = l.languages;
  code = l.code;
  document.documentElement.dir = l.dir;
  document.documentElement.lang = l.code;
  if (mode === "index" || (mode === "mini" && !init)) {
    landing();
    return;
  }
  if (mode === "admin") {
    try {
      csrf = (await api("session")).csrf;
    } catch {
      sessionStorage.removeItem("init");
      init = "";
      landing();
      return;
    }
    await renderAdmin();
  } else await renderMini();
}
function go(k) {
  section = k;
  filter = "";
  page = 0;
  return mode === "mini" ? renderMini() : renderAdmin();
}
async function write(path, data, refresh = true) {
  const result = await api(path, data);
  modal.close();
  if (refresh) await renderAdmin();
  notice(result.status || "saved");
  return result;
}
const navItems = [
  "dashboard",
  "orders",
  "users",
  "panels",
  "categories",
  "plans",
  "discounts",
  "tickets",
  "broadcast",
  "languages",
  "settings",
  "backup",
  "audit",
];
async function renderAdmin() {
  acts.clear();
  if (!navItems.includes(section)) section = "dashboard";
  document.title = t[section] + " · Telsel";
  const nav = navItems
    .map((k) => btn(k, () => go(k), section === k ? "selected" : "", k))
    .join("");
  app.innerHTML = `<div class="shell"><aside>${brand()}<nav>${nav}</nav><hr>${
    !init
      ? btn("logout", async () => {
          await api("logout", {});
          landing();
        })
      : ""
  }</aside><main><header><h1>${label(section)}</h1><div class="inline">${langPicker()}${btn("refresh", () => renderAdmin(), "soft", "refresh")}</div></header><div id="content"><div class="loading"></div></div></main></div>`;
  const target = $("#content");
  try {
    target.innerHTML = await adminBody();
  } catch (err) {
    target.innerHTML = empty(err.message);
    if (err.message === "auth") landing();
  }
}
async function adminBody() {
  const k = section;
  if (k === "dashboard") {
    const [stats, orders, s] = await Promise.all([
      api("stats"),
      api("orders"),
      api("settings"),
    ]);
    return (
      `<div class="hero"><p>${label("overviewHint")}</p><h1>${esc(s.store_name)}</h1><div class="actions">${btn("setupWebhook", () => write("telegram/setup-webhook", {}), "")}${btn("panels", () => go("panels"))}</div></div>` +
      grid(
        ["users", "activePanels", "pendingReview"]
          .map(
            (x) =>
              `<button type="button" class="card" ${attr(() => go(x === "users" ? x : x === "activePanels" ? "panels" : "orders"))}><div class="line">${icon(x === "users" ? x : x === "activePanels" ? "panels" : "orders")}${label(x)}<span class="num">${Number(stats[x]).toLocaleString(code)}</span></div></button>`,
          )
          .join(""),
      ) +
      card("recent", orders.slice(0, 6).map(orderRow).join("") || empty())
    );
  }
  if (k === "settings") return settingsForm();
  if (k === "backup") return backups();
  if (k === "languages") return languageManager();
  const items = await api(
    k + "?page=" + page + (filter ? "&id=" + encodeURIComponent(filter) : ""),
  );
  let html = "";
  if (["panels", "plans", "categories", "discounts"].includes(k))
    html += btn("add", () => editor(k, {}), "");
  if (k === "orders")
    html += btn(filter ? "all" : "review", () => {
      filter = filter ? "" : "review";
      page = 0;
      return renderAdmin();
    });
  if (k === "users")
    html += btn(filter ? "all" : "search", () => {
      filter = filter ? "" : prompt(t.search) || "";
      page = 0;
      return renderAdmin();
    });
  if (k === "broadcast")
    html += card(
      k,
      form(
        input("body", "message", "", "textarea", true),
        (d) => confirm(t.confirm) && write(k, d),
        "send",
      ),
    );
  const list = items
    .map((x) => {
      const edit = btn("edit", () => editor(k, x));
      if (k === "orders") return orderRow(x);
      if (k === "panels")
        return row(
          esc(x.name) + " · " + esc(x.kind),
          esc(x.base_url),
          status(x.enabled ? x.health || "waiting" : "disabled") +
            btn("test", async () => {
              const list = await api("options?id=" + x.id);
              show(
                "healthy",
                list.map((i) => row(i.id, esc(i.name))).join("") || empty(),
              );
            }) +
            edit,
        );
      if (k === "users")
        return row(
          esc(x.name) + " · " + x.telegram_id,
          money(x.balance),
          btn("services", () => userServices(x.telegram_id)) +
            btn("adjust", () =>
              show(
                "adjust",
                form(input("delta", "amount", "", "number", true), (d) =>
                  write("adjust", {
                    ...d,
                    telegram_id: x.telegram_id,
                    key: key(),
                  }),
                ),
              ),
            ) +
            btn(
              x.banned ? "unban" : "ban",
              () =>
                confirm(t.confirm) &&
                write("ban", { telegram_id: x.telegram_id, banned: !x.banned }),
              "danger",
            ),
        );
      if (k === "plans")
        return row(
          esc(x.name),
          money(x.price) +
            " · " +
            (x.volume_gb || "∞") +
            " GB · " +
            (x.duration_days || "∞") +
            " " +
            label("days"),
          status(x.enabled ? "active" : "disabled") + edit,
        );
      if (k === "categories")
        return row(
          esc(x.name),
          "#" + x.id,
          status(x.enabled ? "active" : "disabled") + edit,
        );
      if (k === "discounts")
        return row(
          esc(x.code) + " · " + x.percent + "%",
          x.uses + " / " + x.max_uses,
          edit,
        );
      if (k === "tickets")
        return row(
          "#" + x.id,
          x.telegram_id,
          status(x.status) + btn("details", () => thread(x)),
        );
      if (k === "broadcast")
        return row(
          esc(x.body),
          x.failed + " · " + label("failed"),
          status(x.status),
        );
      return row(
        esc(x.action),
        esc(x.actor) + " · " + new Date(x.created_at).toLocaleString(code),
      );
    })
    .join("");
  return (
    html +
    `<section>${list || empty()}</section><div class="actions">${
      page
        ? btn("previous", () => {
            page--;
            return renderAdmin();
          })
        : ""
    }${
      items.length === 40
        ? btn("next", () => {
            page++;
            return renderAdmin();
          })
        : ""
    }</div>`
  );
}
function orderRow(o) {
  let actions = status(o.status);
  if (o.status === "review")
    actions += btn("receipt", async () => {
      let image = "";
      if (o.photo) {
        const r = await api("photo/" + o.id, undefined, true);
        const url = URL.createObjectURL(await r.blob());
        modal.addEventListener("close", () => URL.revokeObjectURL(url), {
          once: true,
        });
        image = `<img alt="${label("photo")}" src="${url}">`;
      }
      show(
        "receipt",
        `<strong>${money(o.amount)}</strong><p>${esc(o.receipt)}</p>${image}<div class="actions">${btn("approve", () => write("approve", { id: o.id }), "")}${btn("reject", () => write("reject", { id: o.id }), "danger")}</div>`,
      );
    });
  if (o.status === "failed")
    actions += btn(
      "retry",
      () => confirm(t.retryHint) && write("retry", { id: o.id }),
    );
  return row(
    money(o.amount) + " · " + label(o.method),
    esc(o.id) + " · " + o.telegram_id,
    actions,
  );
}
async function userServices(id) {
  const list = await api("services?id=" + id);
  show(
    "services",
    list
      .map((x) =>
        row(
          esc(x.name),
          esc(x.id),
          status(x.status) +
            link("subscription", "/s/" + x.sub_token + "?view=page") +
            (x.trial
              ? ""
              : btn("renew", () =>
                  show(
                    "adminRenew",
                    form(
                      select("mode", "renew", ["incremental", "full", "carry"]),
                      (d) => write("renew", { ...d, key: key(), id: x.id }),
                      "renew",
                    ),
                  ),
                )) +
            btn(
              "delete",
              () => confirm(t.confirm) && write("delete", { id: x.id }),
              "danger",
            ),
        ),
      )
      .join("") || empty(),
  );
}
async function editor(k, x) {
  const enabled = input("enabled", "enabled", x.enabled ?? true, "checkbox");
  let html = input("name", "name", x.name, "text", true) + enabled;
  let panels = [];
  if (k === "panels") {
    const ingress = JSON.parse(x.dns_endpoints || "{}");
    html +=
      select("kind", "kind", ["3x-ui", "dn3-ui"], x.kind) +
      input("base_url", "baseUrl", x.base_url, "url", true, 'dir="ltr"') +
      input(
        "sub_base_url",
        "subUrl",
        x.sub_base_url,
        "url",
        false,
        'dir="ltr"',
      ) +
      '<fieldset id="dnsIngress"><legend>' +
      label("publicDns") +
      "</legend><p>" +
      label("publicDnsHint") +
      "</p>" +
      input("dns_public_dns", "DNS", ingress.dns, "text", false, 'dir="ltr"') +
      input("dns_public_dot", "DoT", ingress.dot, "text", false, 'dir="ltr"') +
      input("dns_public_doh", "DoH", ingress.doh, "url", false, 'dir="ltr"') +
      input("dns_public_doq", "DoQ", ingress.doq, "text", false, 'dir="ltr"') +
      "</fieldset>" +
      input(
        "token",
        "token",
        "",
        "password",
        !x.id,
        'autocomplete="new-password" dir="ltr"',
      ) +
      "<small>" +
      label(x.id ? "secretHint" : "https") +
      "</small>";
  }
  if (k === "discounts")
    html =
      input("code", "code", x.code, "text", true) +
      input(
        "percent",
        "percent",
        x.percent,
        "number",
        true,
        'min="1" max="100"',
      ) +
      input("max_uses", "uses", x.max_uses || 1, "number", true, 'min="1"') +
      input(
        "expires_at",
        "expiresAt",
        x.expires_at ? new Date(x.expires_at).toISOString().slice(0, 10) : "",
        "date",
      );
  if (k === "plans") {
    const [cats, servers] = await Promise.all([
      api("categories"),
      api("panels"),
    ]);
    panels = servers.filter((p) => p.enabled);
    const existing = JSON.parse(x.targets || "[]");
    html += select(
      "category_id",
      "category",
      cats.map((c) => [c.id, c.name]),
      x.category_id,
    );
    html +=
      '<div class="fields">' +
      input("price", "price", x.price ?? 0, "number", true, 'min="0"') +
      input(
        "duration_days",
        "duration",
        x.duration_days ?? 30,
        "number",
        true,
        'min="0"',
      ) +
      input(
        "volume_gb",
        "volume",
        x.volume_gb ?? 10,
        "number",
        true,
        'min="0" step="any"',
      ) +
      input(
        "start_on_first_use",
        "firstUse",
        x.start_on_first_use,
        "checkbox",
      ) +
      input("trial", "testPlan", x.trial, "checkbox") +
      "</div>";
    html += "<p>" + label("selectTarget") + "</p>";
    for (const p of panels) {
      const target = existing.find((v) => v.panel_id === p.id);
      html += `<div>${input("panel" + p.id, p.name + " · " + p.kind, !!target, "checkbox")}<div id="target${p.id}"></div></div>`;
    }
    if (!panels.length) html += empty("selectPanel");
  }
  show(
    x.id ? "edit" : "add",
    form(html, async (d, f) => {
      const data = { id: x.id, ...d, enabled: !!d.enabled };
      if (k === "panels" && d.kind === "dn3-ui")
        data.dns_endpoints = {
          dns: d.dns_public_dns,
          dot: d.dns_public_dot,
          doh: d.dns_public_doh,
          doq: d.dns_public_doq,
        };
      if (k === "discounts")
        data.expires_at = d.expires_at ? Date.parse(d.expires_at) : 0;
      if (k === "plans") {
        data.trial = !!d.trial;
        data.start_on_first_use = !!d.start_on_first_use;
        data.targets = panels
          .filter((p) => d["panel" + p.id])
          .map((p) => {
            const list = [
              ...f.querySelectorAll('[name="ids' + p.id + '"]:checked'),
            ].map((el) => Number(el.value));
            if (p.kind === "3x-ui")
              return { panel_id: p.id, inbound_ids: list };
            return {
              panel_id: p.id,
              group_ids: d["all" + p.id] ? [] : list,
              all_groups: !!d["all" + p.id],
              reset_mode: d["mode" + p.id],
              speed_mbps: d["speed" + p.id],
            };
          });
      }
      await write(k, data);
    }),
  );
  if (k === "panels") {
    const f = modal.querySelector("form");
    f.elements.kind.onchange = () => {
      const dns = f.elements.kind.value === "dn3-ui";
      f.elements.sub_base_url.required = !dns;
      f.elements.sub_base_url.parentElement.hidden = dns;
      f.querySelector("#dnsIngress").hidden = !dns;
    };
    f.elements.kind.onchange();
  }
  for (const p of panels) {
    const checkbox = modal.querySelector("[name=panel" + p.id + "]");
    const container = $("#target" + p.id);
    checkbox.onchange = async () => {
      if (!checkbox.checked) {
        container.innerHTML = "";
        return;
      }
      container.innerHTML = '<div class="loading"></div>';
      try {
        const ids = await api("options?id=" + p.id),
          x0 = JSON.parse(x.targets || "[]").find((v) => v.panel_id === p.id),
          dns = p.kind === "dn3-ui";
        const initial = (dns ? x0?.group_ids : x0?.inbound_ids) || [];
        container.innerHTML = `<fieldset><legend>${label(dns ? "groups" : "inbounds")}</legend>${ids.map((o) => input("ids" + p.id, o.name + " #" + o.id, initial.includes(o.id), "checkbox").replace('type="checkbox"', 'type="checkbox" value="' + o.id + '"')).join("")}${dns ? input("all" + p.id, "allGroups", x0 && !initial.length, "checkbox") + input("speed" + p.id, "speed", x0?.speed_mbps || 0, "number", true, 'step="any" min="0"') + select("mode" + p.id, "reset", ["never", "day", "week", "month"], x0?.reset_mode) : ""}</fieldset>`;
      } catch (err) {
        container.innerHTML = empty(err.message);
        checkbox.checked = false;
      }
    };
    if (checkbox.checked) await checkbox.onchange();
  }
}
async function settingsForm() {
  const [s, sections] = await Promise.all([
    api("settings"),
    api("settings/schema"),
  ]);
  return sections
    .map(({ section, fields }) =>
      card(
        section,
        form(
          '<div class="fields">' +
            fields
              .map((f) => {
                const k = f.key,
                  name = "setting." + k;
                if (f.type === "theme")
                  return select(k, name, ["auto", "light", "dark"], s[k]);
                const type =
                  f.type === "boolean"
                    ? "checkbox"
                    : f.type === "secret"
                      ? "password"
                      : f.type === "string" && /template|text|notice/.test(k)
                        ? "textarea"
                        : f.type === "string"
                          ? "text"
                          : f.type;
                return input(
                  k,
                  name,
                  type === "checkbox" ? s[k] === "true" : s[k],
                  type,
                  false,
                  type === "password"
                    ? 'autocomplete="new-password" placeholder="' +
                        label("secretHint") +
                        '"'
                    : "",
                );
              })
              .join("") +
            "</div>",
          (d) => {
            for (const f of fields)
              if (f.type === "boolean") d[f.key] = !!d[f.key];
            return write("settings", d);
          },
        ),
      ),
    )
    .join("");
}
async function languageManager() {
  const l = await api("languages");
  return (
    card(
      "languages",
      l
        .map((x) =>
          row(
            esc(x.name),
            x.code + " · " + (x.rtl ? "RTL" : "LTR"),
            status(x.enabled ? "enabled" : "disabled") +
              btn("edit", () => translation(x.code)) +
              (!["fa", "en"].includes(x.code)
                ? btn(x.enabled ? "disable" : "enable", async () => {
                    await api("languages", {
                      code: x.code,
                      enabled: !x.enabled,
                    });
                    await boot();
                  })
                : ""),
          ),
        )
        .join(""),
    ) +
    card(
      "addLanguage",
      form(
        input("code", "code", "", "text", true) +
          input("name", "name", "", "text", true) +
          input("rtl", "rtl", false, "checkbox"),
        (d) => write("languages", { ...d, enabled: true, rtl: !!d.rtl }),
      ),
    )
  );
}
async function translation(lang) {
  const existing = await api("translations?id=" + lang);
  show(
    "languages",
    form(
      select(
        "key",
        "key",
        Object.keys(t).map((k) => [k, k + " · " + t[k]]),
      ) +
        input("value", "value", "", "textarea") +
        input("ai", "translate", false, "checkbox"),
      async (d) => {
        await api("languages", { ...d, ai: !!d.ai, code: lang });
        modal.close();
        await boot();
        notice("saved");
      },
    ),
  );
  const f = modal.querySelector("form");
  f.elements.key.onchange = () =>
    (f.elements.value.value =
      existing.find((x) => x.key === f.elements.key.value)?.value || "");
  f.elements.key.onchange();
}
async function backups() {
  const list = [
    [0, t.store],
    ...(await api("panels")).map((p) => [p.id, p.name + " · " + p.kind]),
  ];
  const url = () => "?panel=" + $("#panelId").value;
  const download = async () => {
    const r = await api("backup" + url(), undefined, true);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await r.blob());
    a.download =
      r.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1] ||
      "store.backup";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  return (
    card(
      "backups",
      `<p>${label("helpBackup")}</p><h3>${label("target")}</h3><select id="panelId">${opts(list, 0)}</select><div class="actions">${btn("download", download, "")}${btn(
        "telegram",
        async () => {
          await api("backup" + url(), {});
          notice("backupDone");
        },
      )}</div>`,
    ) +
    card(
      "restore",
      form(
        "<p>" +
          label("restoreHint") +
          "</p>" +
          input("file", "file", "", "file", true) +
          input(
            "password",
            "password",
            "",
            "password",
            false,
            'autocomplete="off"',
          ),
        async (_, f) => {
          if (!confirm(t.restoreHint + " · " + t.confirm)) return;
          await api("restore" + url(), new FormData(f), false, {
            "X-Confirm-Restore": "replace",
          });
          notice("saved");
          await renderAdmin();
        },
        "restore",
      ),
    )
  );
}
async function thread(x) {
  const admin = mode === "admin";
  const list = await api(admin ? "messages?id=" + x.id : "tickets/" + x.id);
  let html = list
    .map(
      (m) =>
        `<div class="chat ${m.admin ? "mine" : ""}"><small>${label(m.admin ? "admin" : "user")}</small><p>${esc(m.body)}</p></div>`,
    )
    .join("");
  if (x.status === "open") {
    html += form(
      input("body", "reply", "", "textarea", true),
      async (d) => {
        await api(admin ? "reply" : "tickets", { id: x.id, ...d });
        return thread(x);
      },
      "send",
    );
    if (admin)
      html += btn("close", () => write("close", { id: x.id }), "danger");
  }
  show("support", html);
}
async function renderMini() {
  acts.clear();
  try {
    me = await api("me?page=" + page);
  } catch (err) {
    sessionStorage.removeItem("init");
    landing();
    notice(err.message);
    return;
  }
  if (!localStorage.getItem("lang") && me.user.lang !== code) {
    localStorage.setItem("lang", me.user.lang);
    code = me.user.lang;
    return boot();
  }
  const menu = [
    ...(me.buy ? ["buy"] : []),
    ...(me.plans.some((p) => p.trial) ? ["trial"] : []),
    "services",
    ...(me.methods.includes("wallet") ? ["wallet"] : []),
    "orders",
    "support",
  ];
  if (!menu.includes(section)) section = menu[0];
  document.title = me.store;
  const nav = menu
    .map((k) => btn(k, () => go(k), section === k ? "selected" : "", k))
    .join("");
  app.innerHTML = `<main><header>${brand(me.store)}${langPicker()}</header><div class="hero"><div class="line"><h1>${esc(me.user.name)}</h1>${btn("refresh", () => renderMini(), "soft", "refresh")}</div><p>${esc(me.welcome || t.welcome)}</p><div class="line"><span>${label("balance")}</span><b class="num">${money(me.user.balance)}</b></div></div><nav class="tabs">${nav}</nav>${miniBody()}</main>`;
}
function miniBody() {
  if (section === "buy") {
    const cats = me.categories.map((x) => [x.id, x.name]);
    if (!cats.length) return empty("noPlans");
    const category = cats.some(([id]) => id === filter) ? filter : cats[0][0];
    return (
      card(
        "selectCategory",
        `<p>${esc(me.guide)}</p><div class="actions">${cats
          .map(([id, name]) =>
            btn(
              name,
              () => {
                filter = id;
                return renderMini();
              },
              category === id ? "" : "soft",
            ),
          )
          .join("")}</div>`,
      ) +
      grid(
        me.plans
          .filter((p) => !p.trial && p.category_id === category)
          .map((p) =>
            card(
              p.name,
              `<p>${p.volume_gb || "∞"} GB · ${p.duration_days || "∞"} ${label("days")}</p><div class="line"><b>${money(p.price)}</b>${btn("buy", () => paymentForm({ plan: p.id }, p), "")}</div>`,
            ),
          )
          .join("") || empty("noPlans"),
      )
    );
  }
  if (section === "trial")
    return grid(
      me.plans
        .filter((p) => p.trial)
        .map((p) =>
          card(
            p.name,
            `<p>${p.volume_gb || "∞"} GB · ${p.duration_days || "∞"} ${label("days")}</p>${btn("trial", () => paymentForm({ plan: p.id }, p))}`,
          ),
        )
        .join("") || empty("noTrials"),
    );
  if (section === "services")
    return (
      card(
        "services",
        me.services
          .map((x) =>
            row(
              esc(x.name),
              status(x.status),
              link(
                "subscription",
                me.base + "/s/" + x.sub_token + "?view=page",
              ) +
                (x.trial
                  ? ""
                  : btn("renew", () => paymentForm({ subscription: x.id }, x))),
            ),
          )
          .join("") || empty("noService"),
      ) +
      `<div class="actions">${
        page
          ? btn("previous", () => {
              page--;
              return renderMini();
            })
          : ""
      }${
        me.services.length === 30
          ? btn("next", () => {
              page++;
              return renderMini();
            })
          : ""
      }</div>`
    );
  if (section === "wallet")
    return (
      (me.methods.some((m) => m !== "wallet")
        ? card(
            "topup",
            "<p>" +
              label("topupHint") +
              "</p>" +
              form(
                input(
                  "amount",
                  "amount",
                  me.min,
                  "number",
                  true,
                  'min="' + me.min + '"',
                ),
                (d) => paymentForm({ amount: Number(d.amount) }, {}),
                "topup",
              ),
          )
        : card("wallet", empty("topupUnavailable"))) +
      card(
        "transactions",
        me.transactions
          .map((x) =>
            row(
              label(x.kind),
              new Date(x.created_at).toLocaleString(code),
              money(x.amount),
            ),
          )
          .join("") || empty(),
      )
    );
  if (section === "orders")
    return card(
      "orders",
      me.orders
        .map((o) =>
          row(
            money(o.amount),
            esc(o.id) + " · " + label(o.method),
            status(o.status) +
              (o.status === "pending"
                ? o.checkout_url
                  ? link("pay", o.checkout_url)
                  : o.method === "card"
                    ? btn("receipt", () => receiptForm(o))
                    : ""
                : ""),
          ),
        )
        .join("") || empty(),
    );
  return card(
    "support",
    "<p>" +
      esc(me.contact) +
      "</p>" +
      me.tickets
        .map((x) =>
          row(
            "#" + x.id,
            status(x.status),
            btn("details", () => thread(x)),
          ),
        )
        .join("") +
      (me.support
        ? form(
            input("body", "newTicket", "", "textarea", true),
            async (d) => {
              await api("tickets", d);
              await renderMini();
              notice("saved");
            },
            "send",
          )
        : ""),
  );
}
function receiptForm(o) {
  show(
    "card",
    form(
      `<strong>${money(o.amount)}</strong><p>${esc(o.card)}</p>` +
        input("text", "textReceipt", "", "textarea", true),
      async (d) => {
        await api("receipt", { id: o.id, ...d });
        modal.close();
        await go("orders");
        notice("review");
      },
      "send",
    ),
  );
}
function paymentForm(intent, product) {
  const methods = me.methods.filter((m) => !intent.amount || m !== "wallet");
  if (!methods.length && !product.trial)
    return show(
      "pay",
      empty(intent.amount ? "topupUnavailable" : "paymentUnavailable"),
    );
  const requestKey = key();
  let html =
    "<strong>" +
    esc(product.name || t.topup) +
    " · " +
    (product.trial ? label("free") : money(intent.amount ?? product.price)) +
    "</strong>";
  if (intent.subscription)
    html += select("mode", "renew", ["incremental", "full", "carry"]);
  if (!intent.amount && !product.trial) html += input("discount", "discount");
  html += product.trial ? label("trialOnce") : select("method", "pay", methods);
  show(
    "pay",
    form(
      html,
      async (d) => {
        const o = await api("orders", {
          ...intent,
          ...d,
          key: requestKey,
          method: product.trial ? "trial" : d.method,
        });
        if (o.card) return receiptForm(o);
        modal.close();
        await go(o.url ? "services" : "orders");
        show(
          "order",
          status(o.status) +
            `<p>${esc(o.id)} · ${money(o.amount)}</p><div class="actions">${o.url ? link("subscription", o.url + "?view=page") : o.checkout_url ? link("pay", o.checkout_url) : ""}</div>`,
        );
      },
      "pay",
    ),
  );
}
boot().catch((err) => {
  app.innerHTML = empty(err.message);
});
