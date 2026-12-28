const mode = document.body.dataset.mode;
const $ = (s, root = document) => root.querySelector(s);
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
  adminStats = { pendingReview: 0, failedOrders: 0, openTickets: 0 },
  section =
    new URLSearchParams(location.search).get("view") ||
    (mode === "mini" ? "home" : "dashboard"),
  page = 0,
  filter = "",
  searchQ = "",
  navQuery = "",
  settingsTab = "store",
  settingsQuery = "",
  selectedServiceId = "",
  selectedTicketId = 0,
  selectedCategoryId = null,
  timer;

// Restore Admin light/dark mode immediately
let adminMode = localStorage.getItem("adm-mode") || "light";
if (mode === "admin") {
  document.documentElement.dataset.mode = adminMode;
  document.documentElement.dataset.theme = "enterprise";
}

// ============================================================================
// ICONS (Feather / Lucide style)
// ============================================================================
const icons = {
  dashboard: "M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z",
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  store: "M4 7h16l-1 13H5z M8 7a4 4 0 0 1 8 0",
  buy: "M2 4h3l3 12h11l3-9H6 M10 20h.1 M18 20h.1",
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
  services: "M12 3 3 7v5c0 5 5 8 9 10 4-2 9-5 9-10V7z M8 12l3 3 5-6",
  support:
    "M4 15V9a8 8 0 1 1 16 0v6 M4 10h3v7H4z M17 10h3v7h-3z M20 17q0 4-8 4",
  profile: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 20a8 8 0 0 1 16 0",
  trial: "M9 3h6 M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  sun: "M12 3v2 M12 19v2 M4.2 4.2l1.4 1.4 M18.4 18.4l1.4 1.4 M3 12h2 M19 12h2 M4.2 19.8l1.4-1.4 M18.4 5.6l1.4-1.4 M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
  moon: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  alert: "M12 3 2 20h20z M12 9v4 M12 17h.01",
  revenue: "M12 2v20 M17 6H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6",
  copy: "M9 9h10v10H9z M5 15V5h10",
  back: "M15 18l-6-6 6-6",
};
const icon = (k, filled = false) =>
  icons[k]
    ? `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[k]}"/></svg>`
    : "";

// ============================================================================
// UTILITIES: ESC, JALALI, FORMAT, COPY, TOAST, IN-APP MODALS
// ============================================================================
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const label = (k) => esc(Object.hasOwn(t, k) ? t[k] : k);
const money = (n) =>
  `<span class="ltr">${Number(n || 0).toLocaleString(code)}</span> ${label("toman")}`;
const status = (k) => `<span class="badge ${esc(k)}">${label(k)}</span>`;
const avatarChar = (name) => {
  const s = String(name || "").trim();
  return s ? Array.from(s)[0].toUpperCase() : "?";
};
const key = () => crypto.randomUUID();
const normFa = (s) =>
  String(s || "")
    .toLowerCase()
    .replaceAll("ي", "ی")
    .replaceAll("ك", "ک")
    .replaceAll("\u200c", "")
    .trim();

function g2j(gy, gm, gd) {
  const gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  let jy = gy <= 1600 ? 0 : 979;
  gy -= gy <= 1600 ? 621 : 1600;
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days =
    365 * gy +
    Math.floor((gy2 + 3) / 4) -
    Math.floor((gy2 + 99) / 100) +
    Math.floor((gy2 + 399) / 400) -
    80 +
    gd +
    gdm[gm - 1];
  jy += 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const jm =
    days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  const jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
  return [jy, jm, jd];
}
function fmtDate(ms, withTime = false) {
  if (!ms) return "—";
  if (code !== "fa")
    return withTime
      ? new Date(ms).toLocaleString(code)
      : new Date(ms).toLocaleDateString(code);
  const d = new Date(ms + 210 * 60000);
  const [jy, jm, jd] = g2j(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
  );
  const p = (n) => String(n).padStart(2, "0");
  return `${jy}/${p(jm)}/${p(jd)}${withTime ? ` · ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : ""}`;
}
const fmtCard = (raw) =>
  String(raw || "")
    .replace(/\D/g, "")
    .replace(/(.{4})/g, "$1 ")
    .trim();

const acts = new Map();
function attr(fn) {
  const id = key();
  acts.set(id, fn);
  return 'data-action="' + id + '"';
}
const btn = (name, fn, cls = "soft", image = "") =>
  `<button type="button" class="${cls}" ${attr(fn)}>${icon(image)}${label(name)}</button>`;
const link = (name, href, cls = "button soft btn-sm") =>
  `<a class="${cls}" target="_blank" rel="noopener noreferrer" href="${esc(href)}">${label(name)} ↗</a>`;

function input(
  name,
  title,
  value = "",
  type = "text",
  required = false,
  extra = "",
) {
  if (type === "checkbox")
    return `<label class="switch-row"><span>${label(title)}</span><input type="checkbox" name="${name}" ${value ? "checked" : ""}></label>`;
  const props = `name="${name}" ${required ? "required" : ""} ${extra}`;
  if (type === "textarea")
    return `<label>${label(title)}<textarea ${props}>${esc(value)}</textarea></label>`;
  if (type === "password")
    return `<label>${label(title)}<div class="pw-wrap"><input ${props} type="password" value="${esc(value)}"><button type="button" class="pw-eye" data-eye aria-label="${label("showPassword")}">${icon("eye")}</button></div></label>`;
  return `<label>${label(title)}<input ${props} type="${type}" value="${esc(value)}"></label>`;
}
const opts = (list, value) =>
  list
    .map((x) => {
      const [id, n] = Array.isArray(x) ? x : [x, t[x] || x];
      return `<option value="${esc(id)}" ${String(value) === String(id) ? "selected" : ""}>${esc(n)}</option>`;
    })
    .join("");
const select = (name, title, list, value, extra = "") =>
  `<label>${label(title)}<select name="${name}" required ${extra}>${opts(list, value)}</select></label>`;
const form = (html, fn, title = "save", cls = "") =>
  `<form ${attr(fn)}>${html}<button type="submit" class="${cls}">${label(title)}</button></form>`;
const empty = (k = "nothing") =>
  `<div class="empty"><div class="empty-ico">◌</div><span>${label(k)}</span></div>`;
const skeletons = (n = 3) =>
  Array.from({ length: n }, () => '<div class="skel"></div>').join("");

function notice(k, isErr = false) {
  const errEl = modal.open ? modal.querySelector(".error") : null;
  if (errEl && isErr) {
    errEl.textContent = t[k] || k || t.error;
    return;
  }
  clearTimeout(timer);
  out.textContent = t[k] || k || t.error;
  out.classList.toggle("err", isErr);
  out.hidden = false;
  timer = setTimeout(() => (out.hidden = true), 3400);
}
function show(title, html, wide = false) {
  modal.classList.toggle("wide", !!wide);
  modal.innerHTML = `<div class="modal-head"><h2>${label(title)}</h2><button type="button" class="soft btn-sm" ${attr(() => modal.close())}>${label("close")}</button></div>${html}<p class="error" role="alert"></p>`;
  if (!modal.open) modal.showModal();
}
function confirmDialog(messageKey, onConfirm, danger = false, literalWord = "") {
  const body = `<p style="margin-bottom:14px">${label(messageKey)}</p>${
    literalWord
      ? `<label>${label("typeRestore")}<input name="word" dir="ltr" autocomplete="off" required placeholder="${literalWord}"></label>`
      : ""
  }<div class="actions" style="margin-top:14px"><button type="submit" class="${danger ? "danger" : ""}">${label("yes")}</button><button type="button" class="soft" ${attr(() => modal.close())}>${label("cancel")}</button></div>`;
  show(
    "confirm",
    `<form ${attr(async (d) => {
      if (literalWord && d.word?.trim() !== literalWord)
        throw new Error("invalid");
      modal.close();
      await onConfirm();
    })}>${body}</form>`,
  );
}
async function copyWithFeedback(text, el) {
  try {
    let copied = false;
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        // Fall back for restricted WebViews (e.g. Telegram / older Android).
      }
    }
    if (!copied) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      copied = document.execCommand("copy");
      ta.remove();
      if (!copied) {
        notice("error", true);
        return;
      }
    }
    if (el) {
      const prev = el.innerHTML;
      el.textContent = "✓ " + (t.copiedShort || t.copied || "OK");
      el.classList.add("copied");
      setTimeout(() => {
        el.innerHTML = prev;
        el.classList.remove("copied");
      }, 1300);
    } else notice("copied");
  } catch {
    notice("error", true);
  }
}
async function openQr(value) {
  const { default: qr } = await import("/qr.js");
  qr.stringToBytes = (s) => Array.from(new TextEncoder().encode(s));
  const q = qr(0, "M");
  q.addData(value);
  q.make();
  show(
    "subscription",
    `<div id="qr">${q.createSvgTag({ cellSize: 5, scalable: true })}</div><p class="mono ltr" style="text-align:center;font-size:11.5px;color:var(--muted);word-break:break-all">${esc(value)}</p>`,
  );
}

// Event delegation
async function dispatch(el) {
  const fn = acts.get(el.dataset.action);
  if (!fn) return;
  const button = el.tagName === "FORM" ? el.querySelector("[type=submit]") : el;
  if (button?.disabled) return;
  const body =
    el.tagName === "FORM" ? Object.fromEntries(new FormData(el)) : {};
  if (button) button.disabled = true;
  try {
    await fn(body, el);
  } catch (e) {
    notice(e.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}
document.addEventListener("click", (e) => {
  const eye = e.target.closest("[data-eye]");
  if (eye) {
    const inp = eye.parentElement.querySelector("input");
    inp.type = inp.type === "password" ? "text" : "password";
    return;
  }
  const cp = e.target.closest("[data-copy-text]");
  if (cp) {
    copyWithFeedback(cp.dataset.copyText, cp);
    return;
  }
  const b = e.target.closest("button[data-action]");
  if (b) dispatch(b);
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.dataset.action) dispatch(e.target);
});
document.addEventListener("change", async (e) => {
  if (e.target.id === "lang") {
    code = e.target.value;
    localStorage.setItem("lang", code);
    try {
      if (mode === "mini" && me) await api("language", { code });
      await boot();
    } catch (err) {
      notice(err.message, true);
    }
  }
});
document.addEventListener("keydown", (e) => {
  if (mode !== "admin") return;
  const target = e.target;
  const typing =
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT";
  if ((e.key === "/" && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
    e.preventDefault();
    $(".adm-shell")?.classList.add("open");
    $("#navSearch")?.focus();
  }
  if (e.key === "Escape" && target.id === "navSearch") {
    navQuery = "";
    target.value = "";
    filterAdminNav("");
    target.blur();
  }
});

// Close dialog on backdrop click
modal.addEventListener("click", (e) => {
  if (e.target === modal) modal.close();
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
const langPicker = (cls = "") =>
  `<select aria-label="${label("language")}" id="lang" class="${cls}">${opts(
    langs.map((l) => [l.code, l.name]),
    code,
  )}</select>`;
const brand = (name = "Telsel") =>
  `<div class="login-brand"><i class="mark"></i><span>${esc(name)}</span></div>`;

// ============================================================================
// LANDING / ADMIN LOGIN
// ============================================================================
async function landing() {
  acts.clear();
  const isAdm = mode === "admin";
  const store = isAdm ? {} : await api("/api/store").catch(() => ({}));
  if (!isAdm && store.theme) applyMiniTheme(store.theme);
  const loginHtml = form(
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
  const actionsHtml = `<div class="login-actions">
    ${store.bot ? `<a class="button" href="https://t.me/${esc(store.bot)}" target="_blank" rel="noopener noreferrer">${label("botLink")} ↗</a>` : `<p class="muted">${label("loginMini")}</p>`}
    ${store.channel ? `<a class="button soft" href="https://t.me/${esc(store.channel.slice(1))}" target="_blank" rel="noopener noreferrer">📢 ${label("join")}</a>` : ""}
    ${mode === "index" ? `<a class="button soft" href="/admin">${label("login")}</a>` : ""}
  </div>`;
  app.innerHTML = `<div class="landing"><div class="login-card">
    <div class="login-head">${brand(store.name || "Telsel")}${langPicker()}</div>
    <div><h1>${label(isAdm ? "admin" : "store")}</h1><p>${label(isAdm ? "adminHint" : "startBot")}</p></div>
    ${isAdm ? loginHtml : actionsHtml}
  </div></div>`;
}

async function boot() {
  const l = await api("/api/locale/" + code);
  t = l.t;
  langs = l.languages;
  code = l.code;
  document.documentElement.dir = l.dir;
  document.documentElement.lang = l.code;
  if (mode === "index" || (mode === "mini" && !init)) {
    await landing();
    return;
  }
  if (mode === "admin") {
    try {
      csrf = (await api("session")).csrf;
    } catch {
      sessionStorage.removeItem("init");
      init = "";
      await landing();
      return;
    }
    await renderAdmin();
  } else {
    await renderMini();
  }
}

function go(k) {
  section = k;
  filter = "";
  searchQ = "";
  page = 0;
  selectedServiceId = "";
  selectedTicketId = 0;
  if (mode === "mini") return renderMini();
  $(".adm-shell")?.classList.remove("open");
  return renderAdmin();
}

async function write(path, data, refresh = true) {
  const result = await api(path, data);
  modal.close();
  if (refresh) await renderAdmin();
  notice(result.status || "saved");
  return result;
}

async function ipLimitReport(id) {
  const { status } = await api("ip_limit_check?id=" + id)
    .catch(() => ({ status: "fail2banUnknown" }));
  const ready = status === "fail2banReady";
  return `<p class="field-hint">${ready ? "✓" : "⚠"} ${label(status)}${ready ? "" : " " + label("limitSaleWarning")}</p>`;
}

// ============================================================================
// ADMIN PANEL (Shopvpn Enterprise + GlassOps Dark Shell)
// ============================================================================
const NAV_GROUPS = [
  { id: "overview", label: "dashboard", items: ["dashboard"] },
  { id: "sales", label: "salesGroup", items: ["orders", "discounts"] },
  { id: "customers", label: "customersGroup", items: ["users", "tickets", "broadcast"] },
  { id: "catalog", label: "catalogGroup", items: ["panels", "categories", "plans"] },
  { id: "config", label: "configGroup", items: ["languages", "settings"] },
  { id: "system", label: "systemGroup", items: ["backup", "audit"] },
];
const ALL_NAV = NAV_GROUPS.flatMap((g) => g.items);
const collapsedGroups = new Set(JSON.parse(localStorage.getItem("adm-collapsed") || "[]"));

function filterAdminNav(q) {
  const nq = normFa(q);
  document.querySelectorAll(".adm-nav-btn").forEach((el) => {
    const match = !nq || normFa(el.textContent).includes(nq);
    el.hidden = !match;
  });
}

function adminBadge(k) {
  if (k === "orders") {
    const n = (adminStats.pendingReview || 0) + (adminStats.failedOrders || 0);
    return n > 0 ? `<span class="pill-count">${n}</span>` : "";
  }
  if (k === "tickets") {
    const n = adminStats.openTickets || 0;
    return n > 0 ? `<span class="pill-count">${n}</span>` : "";
  }
  return "";
}

async function renderAdmin() {
  acts.clear();
  if (!ALL_NAV.includes(section)) section = "dashboard";
  document.title = (t[section] || section) + " · Telsel";
  document.documentElement.dataset.mode = adminMode;
  document.documentElement.dataset.theme = "enterprise";

  const activeGroup = NAV_GROUPS.find((g) => g.items.includes(section));
  const navHtml = NAV_GROUPS.map((g) => {
    const closed = collapsedGroups.has(g.id) && g.id !== activeGroup?.id;
    const itemsHtml = g.items
      .map(
        (k) =>
          `<button type="button" class="adm-nav-btn${section === k ? " active" : ""}" ${attr(() => go(k))}><span class="lbl">${icon(k)}<span>${label(k)}</span></span>${adminBadge(k)}</button>`,
      )
      .join("");
    return `<div>
      <button type="button" class="adm-group-title" ${attr(() => {
        if (collapsedGroups.has(g.id)) collapsedGroups.delete(g.id);
        else collapsedGroups.add(g.id);
        localStorage.setItem("adm-collapsed", JSON.stringify([...collapsedGroups]));
        renderAdmin();
      })}><span>${label(g.label)}</span><span>${closed ? "‹" : "⌄"}</span></button>
      <div class="adm-group-items"${closed ? " hidden" : ""}>${itemsHtml}</div>
    </div>`;
  }).join("");

  app.innerHTML = `<div class="adm-shell">
    <div class="adm-backdrop" id="admBackdrop"></div>
    <aside class="adm-sidebar">
      <div class="adm-brand"><i class="mark"></i><span>Telsel Admin</span></div>
      <div class="adm-search-wrap"><input id="navSearch" placeholder="${label("navSearch")}" value="${esc(navQuery)}"><kbd>/</kbd></div>
      <nav class="adm-nav">${navHtml}</nav>
      ${
        !init
          ? `<div class="adm-side-foot">${btn("logout", async () => {
              await api("logout", {});
              landing();
            })}</div>`
          : ""
      }
    </aside>
    <div class="adm-main${section === "orders" ? " adm-main-orders" : section === "users" ? " adm-main-users" : ""}">
      <header class="adm-topbar">
        <div class="adm-topbar-start">
          <button type="button" class="soft btn-icon adm-burger" id="admBurger" aria-label="${label("menu")}">${icon("menu")}</button>
          <div>
            <div class="adm-crumb">${activeGroup && activeGroup.label !== section ? `${label(activeGroup.label)} / ` : "Telsel / "}${label(section)}</div>
            <h1>${label(section)}</h1>
          </div>
        </div>
        <div class="adm-topbar-end">
          <span class="live-dot" title="Live"></span>
          ${langPicker()}
          <button type="button" class="soft btn-icon" id="admThemeBtn" title="${label(adminMode === "dark" ? "modeLight" : "modeDark")}">${icon(adminMode === "dark" ? "sun" : "moon")}</button>
          <button type="button" class="soft btn-sm adm-refresh" aria-label="${label("refresh")}" title="${label("refresh")}" ${attr(() => renderAdmin())}>${icon("refresh")}<span>${label("refresh")}</span></button>
        </div>
      </header>
      <main class="adm-content" id="content">${skeletons(3)}</main>
    </div>
  </div>`;

  $("#admBurger")?.addEventListener("click", () =>
    $(".adm-shell")?.classList.toggle("open"),
  );
  $("#admBackdrop")?.addEventListener("click", () =>
    $(".adm-shell")?.classList.remove("open"),
  );
  $("#admThemeBtn")?.addEventListener("click", () => {
    adminMode = adminMode === "dark" ? "light" : "dark";
    localStorage.setItem("adm-mode", adminMode);
    document.documentElement.dataset.mode = adminMode;
    renderAdmin();
  });
  $("#navSearch")?.addEventListener("input", (e) => {
    navQuery = e.target.value;
    filterAdminNav(navQuery);
  });
  if (navQuery) filterAdminNav(navQuery);

  const target = $("#content");
  try {
    target.innerHTML = await adminBody();
    bindAdminHooks();
  } catch (err) {
    target.innerHTML = empty(err.message);
    if (err.message === "auth") landing();
  }
}

function bindAdminHooks() {
  // Interactive daily revenue chart readout
  const readout = $("#revReadout");
  document.querySelectorAll(".rev-col").forEach((col) => {
    const showInfo = () => {
      if (!readout) return;
      readout.innerHTML = `<b>${esc(col.dataset.label)}</b><span>${label("ordersLabel")}: ${money(col.dataset.orders)}</span><span>${label("topupsLabel")}: ${money(col.dataset.topups)}</span>`;
    };
    col.addEventListener("mouseenter", showInfo);
    col.addEventListener("click", showInfo);
  });

  // Live settings search
  const sSearch = $("#settingsSearch");
  if (sSearch) {
    sSearch.addEventListener("input", (e) => {
      settingsQuery = e.target.value;
      const nq = normFa(settingsQuery);
      document.querySelectorAll(".setting-item").forEach((el) => {
        el.hidden = nq && !normFa(el.dataset.search || el.textContent).includes(nq);
      });
    });
  }

  // Live subscription page preview bindings
  const frame = $("#subPreviewFrame");
  const updatePreview = () => {
    if (!frame) return;
    const f = frame.closest(".settings-layout")?.querySelector("form");
    if (!f) return;
    const params = new URLSearchParams({
      theme: f.elements.dsub_theme?.value || "auto",
      style: f.elements.dsub_style?.value || "modern",
      accent: (f.elements.dsub_accent_color?.value || "#6366f1").replace("#", ""),
      secondary: (f.elements.dsub_secondary_color?.value || "#06b6d4").replace("#", ""),
      cards: f.elements.dsub_card_style?.value || "rounded",
      density: f.elements.dsub_density?.value || "comfortable",
      brand: f.elements.dsub_brand?.value || "",
      notice: f.elements.dsub_notice?.value || "",
      footer: f.elements.dsub_footer_text?.value || "",
      lang: code,
    });
    frame.src = "/api/admin/sub-preview?" + params.toString();
  };
  if (frame) {
    frame.closest(".settings-layout")?.querySelector("form")?.addEventListener("input", () => {
      clearTimeout(frame._t);
      frame._t = setTimeout(updatePreview, 320);
    });
    document.querySelectorAll(".swatch-btn").forEach((sw) => {
      sw.addEventListener("click", () => {
        const f = frame.closest(".settings-layout")?.querySelector("form");
        if (!f) return;
        if (f.elements.dsub_accent_color) f.elements.dsub_accent_color.value = sw.dataset.a;
        if (f.elements.dsub_secondary_color) f.elements.dsub_secondary_color.value = sw.dataset.b;
        updatePreview();
      });
    });
  }

  // Broadcast char counter
  const bcArea = $("textarea[name='body']", $("#bcForm") || document);
  const bcCnt = $("#bcCount");
  if (bcArea && bcCnt) {
    const upd = () => (bcCnt.textContent = `${bcArea.value.length} / 3500 ${t.chars || ""}`);
    bcArea.addEventListener("input", upd);
    upd();
  }

  // File dropzone visual drag/drop & preview
  document.querySelectorAll(".dropzone input[type='file']").forEach((inp) => {
    const zone = inp.closest(".dropzone");
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("over");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", () => zone.classList.remove("over"));
    inp.addEventListener("change", () => {
      const f = inp.files?.[0];
      const nameEl = zone.querySelector(".dz-name");
      if (nameEl) nameEl.textContent = f ? `${f.name} (${(f.size / 1024).toFixed(1)} KB)` : "";
    });
  });

  // Search box submit on Enter for orders/users/audit
  const barSearch = $("#adminFilterSearch");
  if (barSearch) {
    barSearch.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        searchQ = barSearch.value.trim();
        page = 0;
        renderAdmin();
      }
    });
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
    adminStats = stats;
    const maxDay = Math.max(1, ...(stats.daily || []).map((d) => d.total));
    const alerts = [];
    if (stats.pendingReview > 0)
      alerts.push(`<button type="button" class="alert-item" ${attr(() => { filter = "review"; go("orders"); })}><span>🔔 ${label("pendingReview")}</span><b>${stats.pendingReview}</b></button>`);
    if (stats.failedOrders > 0)
      alerts.push(`<button type="button" class="alert-item bad" ${attr(() => { filter = "failed"; go("orders"); })}><span>⚠️ ${label("failedOrders")}</span><b>${stats.failedOrders}</b></button>`);
    if (stats.offlinePanels > 0)
      alerts.push(`<button type="button" class="alert-item bad" ${attr(() => go("panels"))}><span>🔴 ${label("offlinePanels")}</span><b>${stats.offlinePanels}</b></button>`);
    if (stats.openTickets > 0)
      alerts.push(`<button type="button" class="alert-item" ${attr(() => { filter = "open"; go("tickets"); })}><span>🎫 ${label("openTickets")}</span><b>${stats.openTickets}</b></button>`);
    if (!alerts.length)
      alerts.push(`<div class="alert-item ok"><span>✅ ${label("allClear")}</span></div>`);

    const chartBars = (stats.daily || [])
      .map((d) => {
        const oh = Math.round((d.orders / maxDay) * 100);
        const th = Math.round((d.topups / maxDay) * 100);
        return `<div class="rev-col" data-label="${esc(d.label)}" data-orders="${d.orders}" data-topups="${d.topups}">
          <div class="rev-bar-stack">
            <div class="rev-bar-topups" style="height:${th}%"></div>
            <div class="rev-bar-orders" style="height:${oh}%"></div>
          </div>
          <span class="rev-lbl">${esc(d.label)}</span>
        </div>`;
      })
      .join("");

    return `<div class="dash-hero">
      <div><small>${label("overviewHint")}</small><h2>${esc(s.store_name)}</h2></div>
      <div class="actions">
        ${btn("setupWebhook", () => write("telegram/setup-webhook", {}), "")}
        ${btn("panels", () => go("panels"), "")}
        ${btn("quickBackup", () => go("backup"), "")}
      </div>
    </div>
    <div class="kpi-grid">
      <button type="button" class="stat-tile" ${attr(() => go("orders"))}>
        <div><span class="lbl">${label("revenueMonth")}</span><span class="val">${Number(stats.revenueMonth || 0).toLocaleString(code)}</span><span class="sub">${label("revenueToday")}: ${Number(stats.revenueToday || 0).toLocaleString(code)}</span></div>
        <span class="stat-ico c1">${icon("revenue")}</span>
      </button>
      <button type="button" class="stat-tile" ${attr(() => go("users"))}>
        <div><span class="lbl">${label("users")}</span><span class="val">${Number(stats.users || 0).toLocaleString(code)}</span><span class="sub">${label("activeSubs")}: ${Number(stats.activeSubs || 0).toLocaleString(code)}</span></div>
        <span class="stat-ico c2">${icon("users")}</span>
      </button>
      <button type="button" class="stat-tile" ${attr(() => go("panels"))}>
        <div><span class="lbl">${label("activePanels")}</span><span class="val">${Number(stats.activePanels || 0).toLocaleString(code)}</span><span class="sub">${label("offlinePanels")}: ${Number(stats.offlinePanels || 0).toLocaleString(code)}</span></div>
        <span class="stat-ico c3">${icon("panels")}</span>
      </button>
      <button type="button" class="stat-tile" ${attr(() => { filter = "review"; go("orders"); })}>
        <div><span class="lbl">${label("pendingReview")}</span><span class="val">${Number(stats.pendingReview || 0).toLocaleString(code)}</span><span class="sub">${label("openTickets")}: ${Number(stats.openTickets || 0).toLocaleString(code)}</span></div>
        <span class="stat-ico c4">${icon("orders")}</span>
      </button>
    </div>
    <div class="dash-split">
      <div class="card">
        <div class="card-head"><div class="card-title">${icon("revenue")}${label("revenue7d")}</div></div>
        <div class="rev-chart">${chartBars}</div>
        <div class="rev-readout" id="revReadout"><span><i style="color:var(--primary)">●</i> ${label("ordersLabel")}: ${money(stats.orderTotal || 0)}</span><span><i style="color:var(--emerald)">●</i> ${label("topupsLabel")}: ${money(stats.topupTotal || 0)}</span></div>
      </div>
      <div class="card">
        <div class="card-head"><div class="card-title">${icon("alert")}${label("needsAttention")}</div></div>
        <div class="alert-list">${alerts.join("")}</div>
        <div class="quick-shortcuts">
          <button type="button" ${attr(() => go("orders"))}>${icon("orders")}${label("orders")}</button>
          <button type="button" ${attr(() => go("users"))}>${icon("users")}${label("users")}</button>
          <button type="button" ${attr(() => go("plans"))}>${icon("plans")}${label("plans")}</button>
          <button type="button" ${attr(() => go("panels"))}>${icon("panels")}${label("panels")}</button>
          <button type="button" ${attr(() => go("tickets"))}>${icon("tickets")}${label("tickets")}</button>
          <button type="button" ${attr(() => go("settings"))}>${icon("settings")}${label("settings")}</button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><div class="card-title">${icon("orders")}${label("recent")}</div>${btn("viewAll", () => go("orders"), "soft btn-sm")}</div>
      ${ordersTable(orders.slice(0, 7))}
    </div>`;
  }

  if (k === "settings") return settingsView();
  if (k === "backup") return backupsView();
  if (k === "languages") return languageManager();

  // Refresh sidebar badge counts quietly
  api("stats").then((st) => (adminStats = st)).catch(() => undefined);

  const archivedOrders = k === "orders" && filter === "archived";
  const queryParam = searchQ || (archivedOrders ? "" : filter);
  const items = await api(
    k + "?page=" + page + (archivedOrders ? "&archived=1" : "") +
      (queryParam ? "&id=" + encodeURIComponent(queryParam) : ""),
  );

  if (k === "orders") {
    const tabs = ["", "review", "failed", "pending", "paid", "processing", "fulfilled", "rejected", "archived"];
    return `<div class="seg-tabs">${tabs
      .map(
        (s) =>
          `<button type="button" class="${filter === s && (!searchQ || archivedOrders) ? "active" : ""}" ${attr(() => {
            filter = s;
            searchQ = "";
            page = 0;
            renderAdmin();
          })}>${label(s || "filterAll")}</button>`,
      )
      .join("")}</div>
      <div class="toolbar"><input id="adminFilterSearch" class="toolbar-search" aria-label="${label("searchOrders")}" placeholder="${label("searchOrders")}" value="${esc(searchQ)}">${btn("orderSearch", () => {
        searchQ = $("#adminFilterSearch")?.value.trim() || "";
        page = 0;
        renderAdmin();
      }, "soft btn-sm")}</div>
      <div class="card${items.length ? " orders-card" : ""}">${ordersTable(items, true)}</div>${pagerHtml(items.length)}`;
  }

  if (k === "users") {
    const tabs = ["", "active", "banned"];
    return `<div class="seg-tabs">${tabs
      .map(
        (s) =>
          `<button type="button" class="${filter === s && !searchQ ? "active" : ""}" ${attr(() => {
            filter = s;
            searchQ = "";
            page = 0;
            renderAdmin();
          })}>${label(s === "banned" ? "blocked" : s || "filterAll")}</button>`,
      )
      .join("")}</div>
      <div class="toolbar"><input id="adminFilterSearch" class="toolbar-search" aria-label="${label("searchUsers")}" placeholder="${label("searchUsers")}" value="${esc(searchQ)}">${btn("orderSearch", () => {
        searchQ = $("#adminFilterSearch")?.value.trim() || "";
        page = 0;
        renderAdmin();
      }, "soft btn-sm")}</div>
      <div class="card${items.length ? " users-card" : ""}">${
        items.length
          ? `<div class="table-wrap users-table-wrap"><table class="users-table" role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">${label("user")}</th><th scope="col" role="columnheader">ID</th><th scope="col" role="columnheader">${label("balance")}</th><th scope="col" role="columnheader">${label("activeSubs")}</th><th scope="col" role="columnheader">${label("status")}</th><th scope="col" role="columnheader">${label("actions")}</th></tr></thead><tbody role="rowgroup">${items
              .map(
                (x) => `<tr class="user-row" role="row">
                  <td class="user-col-name" role="cell">
                    <div class="user-identity">
                      <span class="user-avatar${x.banned ? " is-banned" : ""}" aria-hidden="true">${esc(avatarChar(x.name))}</span>
                      <div class="user-name-wrap">
                        <strong class="user-name" title="${esc(x.name)}"><bdi>${esc(x.name)}</bdi></strong>
                        <span class="user-sub-meta">${label("ordersCount")}: <b class="mono">${x.orders_count ?? 0}</b></span>
                      </div>
                    </div>
                  </td>
                  <td class="user-col-id" role="cell">
                    <span class="user-field-label" aria-hidden="true">${label("telegramId")}</span>
                    <button type="button" class="id-pill mono ltr" data-copy-text="${x.telegram_id}" title="${label("copy")}">${x.telegram_id}</button>
                  </td>
                  <td class="user-col-balance" role="cell">
                    <span class="user-field-label" aria-hidden="true">${label("balance")}</span>
                    <span class="user-balance-val">${money(x.balance)}</span>
                  </td>
                  <td class="user-col-subs" role="cell">
                    <span class="user-field-label" aria-hidden="true">${label("activeSubs")}</span>
                    <span class="sub-count-pill mono${(x.active_subs ?? 0) > 0 ? " has-active" : ""}">${x.active_subs ?? 0}</span>
                  </td>
                  <td class="user-col-status" role="cell">
                    <span class="user-field-label" aria-hidden="true">${label("status")}</span>
                    ${status(x.banned ? "blocked" : "active")}
                  </td>
                  <td class="user-col-actions" role="cell">
                    <div class="cell-actions">
                      ${btn("details", () => openUserDetail(x.telegram_id), "primary-soft btn-sm")}
                      ${btn(x.banned ? "unban" : "ban", () => confirmDialog("confirm", () => write("ban", { telegram_id: x.telegram_id, banned: !x.banned }), !x.banned), x.banned ? "success btn-sm" : "danger btn-sm")}
                    </div>
                  </td>
                </tr>`,
              )
              .join("")}</tbody></table></div>`
          : empty()
      }</div>${pagerHtml(items.length)}`;
  }

  if (k === "panels") {
    return `<div class="toolbar">${btn("add", () => editor("panels", {}), "")}</div>
      <div class="grid">${
        items.length
          ? items
              .map(
                (x) => `<div class="card">
                  <div class="line">
                    <strong>${esc(x.name)} · ${esc(x.kind)}</strong>
                    ${status(x.enabled ? x.health || "waiting" : "disabled")}
                  </div>
                  <p class="mono ltr muted" style="font-size:12px;margin:8px 0">${esc(x.base_url)}</p>
                  ${x.kind === "dn3-ui" ? renderPanelDnsChips(x.dns_endpoints) : ""}
                  <small class="muted">${label("lastChecked")}: ${x.checked_at ? fmtDate(x.checked_at, true) : "—"}</small>
                  <div class="actions" style="margin-top:12px">
                    ${btn("test", async () => {
                      const dns = x.kind === "dn3-ui" ? await api("dns_check?id=" + x.id) : null;
                      const [optsList, report] = dns
                        ? [dns.groups, ""]
                        : await Promise.all([api("options?id=" + x.id), ipLimitReport(x.id)]);
                      const details = dns?.dot
                        ? `<p class="mono ltr">DoT · ${esc(dns.dot)}</p>${dns.warnings.map(w => `<p class="field-hint">⚠ ${label(w)}</p>`).join("")}<p class="muted">${label("dnsDotScope")}</p>`
                        : report;
                      const groups = optsList.map((i) => `<div class="row"><div><strong>${esc(i.name)}</strong><small class="mono">#${esc(i.id)}</small></div></div>`).join("");
                      show(dns ? (dns.dot ? "dnsPanelTest" : "healthy") : "vpnPanelTest", details + (groups || empty()));
                    }, "primary-soft btn-sm")}
                    ${btn(x.enabled ? "disable" : "enable", () => write("panel_toggle", { id: x.id, enabled: !x.enabled }), "soft btn-sm")}
                    ${btn("edit", () => editor("panels", x), "soft btn-sm")}
                  </div>
                </div>`,
              )
              .join("")
          : empty()
      }</div>`;
  }

  if (k === "plans") {
    return `<div class="toolbar">${btn("add", () => editor("plans", {}), "")}</div>
      <div class="grid">${
        items.length
          ? items
              .map((x) => {
                const targets = JSON.parse(x.targets || "[]");
                const hasLinks = (x.total_subs || 0) > 0 || (x.linked_orders || 0) > 0;
                return `<div class="card">
                  <div class="line">
                    <strong>${esc(x.name)}</strong>
                    ${status(x.enabled ? "active" : "disabled")}
                  </div>
                  <div class="actions" style="margin:8px 0">
                    ${x.category_name ? `<span class="chip">${esc(x.category_name)}</span>` : ""}
                    ${x.trial ? `<span class="chip trial">${label("testPlan")}</span>` : ""}
                    <span class="chip">${x.volume_gb || "∞"} GB</span>
                    <span class="chip">${x.duration_days || "∞"} ${label("days")}</span>
                    <span class="chip">${label("userLimit")} · ${x.user_limit || "∞"}</span>
                    <span class="chip">${targets.length} ${label("panel")}</span>
                    ${x.active_subs ? `<span class="chip">${x.active_subs} ${label("activeSubs")}</span>` : ""}
                  </div>
                  <div style="font-size:17px;font-weight:850;margin:8px 0">${money(x.price)}</div>
                  <div class="actions">
                    ${btn("edit", () => editor("plans", x), "primary-soft btn-sm")}
                    ${btn("duplicate", () => editor("plans", { ...x, id: undefined, name: x.name + " (Copy)" }), "soft btn-sm")}
                    ${btn(x.enabled ? "disable" : "enable", () => write("plan_toggle", { id: x.id, enabled: !x.enabled }), "soft btn-sm")}
                    ${btn("delete", () => confirmDialog(hasLinks ? "deletePlanLinkedConfirm" : "deletePlanConfirm", () => write("plan_delete", { id: x.id }), true), "danger btn-sm")}
                  </div>
                </div>`;
              })
              .join("")
          : empty()
      }</div>${pagerHtml(items.length)}`;
  }

  if (k === "categories") {
    return `<div class="toolbar">${btn("add", () => editor("categories", {}), "")}</div>
      <div class="card">${
        items.length
          ? items
              .map(
                (x) => `<div class="row">
                  <div><strong>${esc(x.name)}</strong><small>#${x.id} · ${x.plan_count ?? 0} ${label("plans")}</small></div>
                  <div class="actions">
                    ${status(x.enabled ? "active" : "disabled")}
                    ${btn(x.enabled ? "disable" : "enable", () => write("category_toggle", { id: x.id, enabled: !x.enabled }), "soft btn-sm")}
                    ${btn("edit", () => editor("categories", x), "soft btn-sm")}
                    ${btn("delete", () => confirmDialog("deleteCategoryConfirm", () => write("category_delete", { id: x.id }), true), "danger btn-sm")}
                  </div>
                </div>`,
              )
              .join("")
          : empty()
      }</div>${pagerHtml(items.length)}`;
  }

  if (k === "discounts") {
    return `<div class="toolbar">${btn("add", () => editor("discounts", {}), "")}</div>
      <div class="grid">${
        items.length
          ? items
              .map((x) => {
                const pct = x.max_uses ? Math.min(100, Math.round((x.uses / x.max_uses) * 100)) : 0;
                const expired = x.expires_at && x.expires_at < Date.now();
                return `<div class="card">
                  <div class="line"><strong class="mono ltr">${esc(x.code)}</strong><span class="chip">${x.percent}%</span></div>
                  <div style="margin:10px 0">
                    <div class="line" style="font-size:12px;margin-bottom:4px"><span>${x.uses} / ${x.max_uses}</span><span>${expired ? label("expired") : x.expires_at ? fmtDate(x.expires_at) : label("unlimited")}</span></div>
                    <progress class="progress-bar" max="100" value="${pct}"></progress>
                  </div>
                  ${btn("edit", () => editor("discounts", x), "soft btn-sm")}
                </div>`;
              })
              .join("")
          : empty()
      }</div>`;
  }

  if (k === "tickets") {
    const tabs = ["", "open", "closed"];
    return `<div class="seg-tabs">${tabs
      .map(
        (s) =>
          `<button type="button" class="${filter === s ? "active" : ""}" ${attr(() => {
            filter = s;
            page = 0;
            renderAdmin();
          })}>${label(s || "filterAll")}</button>`,
      )
      .join("")}</div>
      <div class="card">${
        items.length
          ? items
              .map(
                (x) => `<div class="row">
                  <div><strong>#${x.id} · ${esc(x.user_name || x.telegram_id)}</strong><small>${esc((x.last_body || "").slice(0, 90))}</small></div>
                  <div class="actions">${status(x.status)}<span class="chip">${x.msg_count ?? 1}</span>${btn("details", () => thread(x), "primary-soft btn-sm")}</div>
                </div>`,
              )
              .join("")
          : empty()
      }</div>${pagerHtml(items.length)}`;
  }

  if (k === "broadcast") {
    return `<div class="card" id="bcForm" style="max-width:680px">
      <div class="card-title" style="margin-bottom:12px">${icon("broadcast")}${label("broadcast")}</div>
      ${form(
        input("body", "message", "", "textarea", true, 'maxlength="3500"') +
          `<div class="field-hint" id="bcCount">0 / 3500</div>`,
        async (d) => {
          show(
            "preview",
            `<div class="card" style="background:var(--surface-2);margin-bottom:14px"><p>${esc(d.body)}</p></div><div class="actions">${btn("send", () => write("broadcast", d), "")}${btn("cancel", () => modal.close(), "soft")}</div>`,
          );
        },
        "preview",
      )}
    </div>
    <div class="card" style="margin-top:14px">
      ${
        items.length
          ? items
              .map((x) => {
                const total = Math.max(1, x.total_users || 1);
                const pct = x.status === "done" ? 100 : Math.min(99, Math.round(((x.cursor || 0) ? 50 : 10)));
                return `<div class="row">
                  <div><strong>${esc(x.body.slice(0, 80))}</strong><small>${label("failed")}: ${x.failed} / ${total}</small><progress class="progress-bar" max="100" value="${pct}" style="margin-top:6px"></progress></div>
                  ${status(x.status)}
                </div>`;
              })
              .join("")
          : empty()
      }
    </div>`;
  }

  // Audit Log
  return `<div class="toolbar"><input id="adminFilterSearch" class="toolbar-search" placeholder="${label("search")}" value="${esc(searchQ)}">${btn("search", () => {
    searchQ = $("#adminFilterSearch")?.value.trim() || "";
    page = 0;
    renderAdmin();
  }, "soft btn-sm")}</div>
  <div class="card">${
    items.length
      ? `<div class="table-wrap"><table><thead><tr><th>${label("user")}</th><th>${label("actions")}</th><th>${label("date")}</th></tr></thead><tbody>${items
          .map(
            (x) =>
              `<tr><td><span class="chip">${esc(x.actor)}</span></td><td class="mono">${esc(x.action)}</td><td class="mono muted">${fmtDate(x.created_at, true)}</td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : empty()
  }</div>${pagerHtml(items.length)}`;
}

function pagerHtml(count) {
  if (!page && count < 40) return "";
  return `<div class="actions" style="margin-top:14px">${
    page
      ? btn("previous", () => {
          page--;
          renderAdmin();
        }, "soft btn-sm")
      : ""
  }${
    count === 40
      ? btn("next", () => {
          page++;
          renderAdmin();
        }, "soft btn-sm")
      : ""
  }</div>`;
}

function ordersTable(list, manage = false) {
  if (!list.length) return empty();
  const columns = ["orderId", "user", "planName", "amount", "date", "status", "actions"].map(label);
  return `<div class="table-wrap orders-table-wrap"><table class="orders-table" role="table"><thead role="rowgroup"><tr role="row">${columns
    .map((heading) => `<th scope="col" role="columnheader">${heading}</th>`)
    .join("")}</tr></thead><tbody role="rowgroup">${list
    .map((o) => {
      let actions = "";
      if (o.subscription_id && o.sub_status && !["deleted", "processing"].includes(o.sub_status))
        actions += btn("manageSub", () => openSubscriptionManager(o.subscription_id), "primary-soft btn-sm");
      if (o.status === "review")
        actions += btn("orderReceipt", async () => {
          let image = "";
          if (o.photo) {
            const r = await api("photo/" + o.id, undefined, true);
            const url = URL.createObjectURL(await r.blob());
            modal.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
            image = `<img class="receipt-img" alt="${label("photo")}" src="${url}">`;
          }
          show(
            "orderReceipt",
            `<div class="ud-stats"><div class="ud-stat"><small>${label("amount")}</small><b>${money(o.amount)}</b></div><div class="ud-stat"><small>${label("user")}</small><b>${o.telegram_id}</b></div></div><p>${esc(o.receipt || "")}</p>${image}<div class="actions" style="margin-top:14px">${btn("approve", () => write("approve", { id: o.id }), "success")}${btn("reject", () => write("reject", { id: o.id }), "danger")}</div>`,
            true,
          );
        }, "primary-soft btn-sm");
      if (o.status === "failed")
        actions += btn("retry", () => confirmDialog("retryHint", () => write("retry", { id: o.id })), "soft btn-sm");
      if (manage) {
        if (o.archived_at) {
          actions += btn("restore", () => write("order_restore", { id: o.id }), "soft btn-sm");
        } else if (o.status === "rejected") {
          actions += btn("delete", () => confirmDialog("orderArchiveHint", () => write("order_archive", { id: o.id }), true), "danger btn-sm");
        } else if (o.status === "pending" && o.method === "card") {
          actions += btn("orderCancel", () => confirmDialog("orderCancelHint", () => write("order_cancel", { id: o.id }), true), "danger btn-sm");
        }
      }
      const values = [
        `<bdi dir="ltr" class="mono">${esc(o.id)}</bdi>`,
        `<strong><bdi>${esc(o.user_name || o.telegram_id)}</bdi></strong>`,
        `${o.plan_name ? `<bdi>${esc(o.plan_name)}</bdi>` : label(o.kind)} · ${label(o.method)}`,
        `<strong>${money(o.amount)}</strong>`,
        `<bdi dir="ltr" class="mono muted">${fmtDate(o.created_at, true)}</bdi>`,
        status(o.status),
        `<div class="cell-actions">${actions || "—"}</div>`,
      ];
      return `<tr role="row">${values
        .map((value, i) => `<td role="cell"><span class="order-field-label" aria-hidden="true">${columns[i]}</span><div>${value}</div></td>`)
        .join("")}</tr>`;
    })
    .join("")}</tbody></table></div>`;
}

async function openUserDetail(id) {
  const data = await api("user?id=" + id);
  const u = data.user;
  const html = `<div class="ud-stats">
    <div class="ud-stat"><small>${label("balance")}</small><b>${money(u.balance)}</b></div>
    <div class="ud-stat"><small>${label("activeSubs")}</small><b>${u.active_subs}</b></div>
    <div class="ud-stat"><small>${label("ordersCount")}</small><b>${u.orders_count}</b></div>
    <div class="ud-stat"><small>${label("joined")}</small><b>${fmtDate(u.created_at)}</b></div>
  </div>
  <div class="actions" style="margin-bottom:14px">
    ${status(u.banned ? "blocked" : "active")}
    <button type="button" class="id-pill mono ltr" data-copy-text="${u.telegram_id}" title="${label("copy")}">${u.telegram_id}</button>
    ${btn(u.banned ? "unban" : "ban", () => confirmDialog("confirm", () => write("ban", { telegram_id: u.telegram_id, banned: !u.banned }), !u.banned), u.banned ? "success btn-sm" : "danger btn-sm")}
    ${btn("adjust", () => show("adjust", form(input("delta", "amount", "", "number", true), (d) => write("adjust", { ...d, telegram_id: u.telegram_id, key: key() }))), "primary-soft btn-sm")}
    ${btn("directMessage", () => show("directMessage", form(input("body", "message", "", "textarea", true), (d) => write("message", { ...d, telegram_id: u.telegram_id }, false), "send")), "soft btn-sm")}
  </div>
  <h3 style="margin:10px 0 6px">${label("services")}</h3>
  ${
    data.services.length
      ? data.services
          .map(
            (x) => `<div class="row">
              <div><strong>${esc(x.name)}</strong><small class="mono">${esc(x.id)}</small></div>
              <div class="actions">
                ${status(x.status)}
                ${btn("manageSub", () => openSubscriptionManager(x.id), "primary-soft btn-sm")}
                ${link("viewPortal", "/s/" + x.sub_token + "?view=page")}
                ${x.trial || x.renewable === 0 ? "" : btn("renew", () => show("adminRenew", form(select("mode", "renew", ["incremental", "full", "carry"]), (d) => write("renew", { ...d, key: key(), id: x.id }), "renew")), "soft btn-sm")}
                ${btn("delete", () => confirmDialog("confirm", () => write("delete", { id: x.id }), true), "danger btn-sm")}
              </div>
            </div>`,
          )
          .join("")
      : empty("noService")
  }
  <h3 style="margin:14px 0 6px">${label("transactions")}</h3>
  ${
    data.transactions.length
      ? data.transactions
          .map(
            (tx) => `<div class="row"><div><strong>${label(tx.kind)}</strong><small>${fmtDate(tx.created_at, true)}</small></div><b class="mono ltr">${tx.amount > 0 ? "+" : ""}${Number(tx.amount).toLocaleString(code)}</b></div>`,
          )
          .join("")
      : empty()
  }`;
  show("user", html, true);
  modal.querySelector(".modal-head h2").textContent = `${u.name} · ${u.telegram_id}`;
}

async function openSubscriptionManager(sid) {
  const data = await api("subscription?id=" + encodeURIComponent(sid));
  const sub = data.subscription;
  const activeLinks = data.links || [];
  const panels = data.panels || [];
  const pooled = !!data.shared;
  const hasVpn = activeLinks.some((l) => l.kind === "3x-ui");
  const primaryUnit = pooled || hasVpn ? 1073741824 : 1e9;
  const fmtGb = (bytes, unit = primaryUnit) =>
    `${Number(((bytes || 0) / unit).toFixed(2)).toLocaleString(code)} GB`;

  const totalUsedBytes = data.shared
    ? data.shared.up + data.shared.down
    : activeLinks.reduce((sum, l) => sum + (l.live?.used ?? l.metered_bytes ?? 0), 0);
  const totalQuotaBytes = data.shared
    ? data.shared.total
    : activeLinks[0]?.live?.total ?? Math.round((activeLinks[0]?.volume_gb || 0) * primaryUnit);
  const usageLabel = totalQuotaBytes
    ? `${fmtGb(totalUsedBytes)} / ${fmtGb(totalQuotaBytes)}`
    : `${fmtGb(totalUsedBytes)} / ${t.unlimited}`;

  const finiteExps = activeLinks
    .map((l) => l.live?.expiry ?? l.expires_at ?? 0)
    .filter((v) => v > 0);
  const minExp = finiteExps.length ? Math.min(...finiteExps) : 0;
  const held = !minExp && activeLinks.some((l) => (l.live?.expiry ?? l.expires_at ?? 0) < 0);
  const pendingDns = activeLinks.find((l) => l.kind === "dn3-ui" && !l.external_client_id && l.duration_days > 0);
  const expiryLabel = minExp
    ? `${fmtDate(minExp - 1)} (${Math.max(0, Math.ceil((minExp - Date.now()) / 86400000))} ${t.days})`
    : held
      ? t.onHold
      : pendingDns
        ? `${pendingDns.duration_days} ${t.days} · ${t.afterIp}`
        : t.unlimited;

  const dnsIps = activeLinks
    .flatMap((l) => l.live?.ips || (l.client_ip ? [l.client_ip] : []))
    .filter(Boolean);
  const activeExternal = activeLinks.filter(
    (l) => l.external_client_id && l.status === "active",
  );
  const anyDisabled = activeExternal.some(
    (l) => l.live?.enabled === false || l.live?.status === "disabled",
  );
  const initialVolumeGb =
    sub.quota_bytes !== null
      ? Number((sub.quota_bytes / 1073741824).toFixed(4))
      : activeLinks[0]?.volume_gb ?? 0;

  const panelCardsHtml = activeLinks.length
    ? `<div class="sub-panel-list">${activeLinks
        .map((l) => {
          const unit = l.kind === "3x-ui" || pooled ? 1073741824 : 1e9;
          const used = l.live?.used ?? l.metered_bytes ?? 0;
          const total = l.live?.total ?? Math.round((l.volume_gb || 0) * unit);
          const ips = l.live?.ips || (l.client_ip ? [l.client_ip] : []);
          const liveState = l.live?.status || l.status;
          return `<div class="sub-panel-card">
            <div class="line">
              <strong>${esc(l.panel_name)} · <span class="mono">${esc(l.kind)}</span></strong>
              <div class="actions">
                ${l.live && !l.live.reachable ? status("offline") : ""}
                ${status(liveState)}
              </div>
            </div>
            <div class="sub-panel-meta">
              <span>${label("used")}: <b class="mono ltr">${total ? `${fmtGb(used, unit)} / ${fmtGb(total, unit)}` : `${fmtGb(used, unit)} / ${t.unlimited}`}</b></span>
              ${l.kind === "dn3-ui" ? `<span>${label("registered")}: <b class="mono ltr">${esc(ips.join(" · ") || t.ipUnsetShort)}</b></span>` : ""}
              ${l.external_client_id ? `<span class="mono muted ltr">${esc(l.client_name)}</span>` : ""}
            </div>
          </div>`;
        })
        .join("")}</div>`
    : empty("nothing");

  const quickActionsHtml = `<div class="actions" style="margin-bottom:14px">
    ${sub.user_limit ? `<span class="chip">${label("userLimit")} · ${sub.user_limit}</span>` : ""}
    ${link("viewPortal", sub.portal_path)}
    ${hasVpn ? `<button type="button" class="soft btn-sm" data-copy-text="${esc(sub.raw_url)}">${icon("copy")}${label("copySubLink")}</button>` : ""}
    ${
      activeExternal.length
        ? btn(
            anyDisabled ? "enable" : "disable",
            async () => {
              const res = await api("subscription_toggle", { id: sid, enabled: anyDisabled });
              await renderAdmin();
              await openSubscriptionManager(sid);
              notice(res.status || "saved");
            },
            anyDisabled ? "success btn-sm" : "soft btn-sm",
          )
        : ""
    }
    ${
      !sub.pending_order
        ? btn(
            "resetUsage",
            () =>
              confirmDialog(
                "resetUsageConfirm",
                async () => {
                  const res = await api("subscription_reset", { id: sid });
                  await renderAdmin();
                  await openSubscriptionManager(sid);
                  notice(res.status || "usageResetDone");
                },
                true,
              ),
            "soft btn-sm",
          )
        : ""
    }
    ${
      hasVpn && !sub.pending_order
        ? btn(
            "cutAccess",
            () =>
              confirmDialog(
                "cutAccessConfirm",
                async () => {
                  const res = await api("subscription_revoke", { id: sid });
                  await renderAdmin();
                  await openSubscriptionManager(sid);
                  notice(res.status || "cutAccessDone");
                },
                true,
              ),
            "soft btn-sm",
          )
        : ""
    }
    ${
      !sub.trial && sub.renewable && !sub.pending_order
        ? btn(
            "renew",
            () =>
              show(
                "adminRenew",
                form(
                  select("mode", "renew", ["incremental", "full", "carry"]),
                  (d) => write("renew", { ...d, key: key(), id: sid }),
                  "renew",
                ),
              ),
            "soft btn-sm",
          )
        : ""
    }
    ${
      !sub.pending_order
        ? btn(
            "deleteSub",
            () =>
              confirmDialog(
                "deleteSubConfirm",
                () => write("delete", { id: sid }),
                true,
              ),
            "danger btn-sm",
          )
        : ""
    }
  </div>`;

  const panelCheckboxesHtml = panels
    .map((p) => {
      const attached = activeLinks.find((l) => l.panel_id === p.id);
      const title = p.name + " · " + p.kind + (p.enabled ? "" : ` (${t.disabled || "disabled"})`);
      return `<div class="sub-target-block">${input("panel" + p.id, title, !!attached, "checkbox")}<div id="subTarget${p.id}"></div></div>`;
    })
    .join("");

  const editFormHtml = sub.pending_order
    ? `<div class="sub-warn-banner">${label("subPendingOrderHint")}</div>`
    : form(
        `<div class="fields">
          ${input("volume_gb", "volume", initialVolumeGb, "number", true, 'min="0" step="any"')}
          ${select("expiry_mode", "expiryChange", ["keep", "days_from_now", "delta_days", "date", "unlimited"], "keep")}
        </div>
        <div id="subExpiryExtra"></div>
        <p class="field-hint" id="subBundleHint"${pooled ? "" : " hidden"}>${label("subBundleHint")}</p>
        <p class="field-hint">${label("subPanelTargetHint")}</p>
        ${panelCheckboxesHtml || empty("selectPanel")}`,
        async (d, f) => {
          const targets = panels
            .filter((p) => d["panel" + p.id])
            .map((p) => {
              const list = [...f.querySelectorAll('[name="ids' + p.id + '"]:checked')].map((el) => Number(el.value));
              if (p.kind === "3x-ui") return { panel_id: p.id, inbound_ids: list };
              return {
                panel_id: p.id,
                group_ids: d["all" + p.id] ? [] : list,
                all_groups: !!d["all" + p.id],
                reset_mode: d["mode" + p.id],
                speed_mbps: Number(d["speed" + p.id] || 0),
              };
            });
          const payload = {
            id: sid,
            volume_gb: Number(d.volume_gb),
            expiry_mode: d.expiry_mode,
            targets,
          };
          if (d.expiry_mode === "days_from_now" || d.expiry_mode === "delta_days")
            payload.days = Number(d.days);
          if (d.expiry_mode === "date") payload.date = d.date;
          await write("subscription_update", payload);
        },
        "save",
      );

  const html = `<div class="ud-stats">
    <div class="ud-stat"><small>${label("status")}</small><b style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">${status(sub.status)}</b><small style="margin-top:4px"><bdi>${esc(sub.user_name)}</bdi> · <span class="mono ltr">${sub.telegram_id}</span></small></div>
    <div class="ud-stat"><small>${label("used")} / ${label("total")}</small><b class="ltr">${esc(usageLabel)}</b></div>
    <div class="ud-stat"><small>${label("expires")}</small><b>${esc(expiryLabel)}</b></div>
    <div class="ud-stat"><small>${label("activePanels")}</small><b>${activeLinks.length}</b>${dnsIps.length ? `<small class="mono ltr" style="margin-top:4px">${esc(dnsIps.join(" · "))}</small>` : ""}</div>
  </div>
  ${quickActionsHtml}
  <h3 class="sub-section-title">${label("liveStatus")}</h3>
  ${panelCardsHtml}
  <h3 class="sub-section-title">${label("editSub")}</h3>
  ${editFormHtml}`;

  show("manageSub", html, true);
  modal.querySelector(".modal-head h2").textContent = `${sub.plan_name} · ${sub.id}`;

  if (sub.pending_order) return;

  const f = modal.querySelector("form");
  const submitBtn = f.querySelector('button[type="submit"]');
  const expiryExtra = $("#subExpiryExtra", modal);
  const bundleHint = $("#subBundleHint", modal);
  const failedAttachedPanels = new Set();

  const syncSubmitState = () => {
    if (submitBtn) submitBtn.disabled = failedAttachedPanels.size > 0;
  };
  const syncBundleHint = () => {
    if (!bundleHint) return;
    const kinds = new Set(
      panels
        .filter((p) => f.elements["panel" + p.id]?.checked)
        .map((p) => p.kind),
    );
    bundleHint.hidden = kinds.size < 2;
  };
  const syncExpiryExtra = () => {
    const modeVal = f.elements.expiry_mode.value;
    if (modeVal === "days_from_now")
      expiryExtra.innerHTML = input("days", "days", 30, "number", true, 'min="1" max="36500"');
    else if (modeVal === "delta_days")
      expiryExtra.innerHTML = input("days", "deltaDays", 7, "number", true, 'min="-36500" max="36500"');
    else if (modeVal === "date")
      expiryExtra.innerHTML = input("date", "expiresAt", new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10), "date", true);
    else expiryExtra.innerHTML = "";
  };
  f.elements.expiry_mode.onchange = syncExpiryExtra;
  syncExpiryExtra();
  syncBundleHint();

  const loadTargetOptions = async (p) => {
    const checkbox = f.elements["panel" + p.id];
    const container = $("#subTarget" + p.id, modal);
    const attached = activeLinks.find((l) => l.panel_id === p.id);
    if (!checkbox.checked) {
      failedAttachedPanels.delete(p.id);
      container.innerHTML = "";
      syncBundleHint();
      syncSubmitState();
      return;
    }
    container.innerHTML = '<div class="loading"></div>';
    try {
      const ids = await api("options?id=" + p.id);
      failedAttachedPanels.delete(p.id);
      const dns = p.kind === "dn3-ui";
      const initialIds = dns
        ? (attached?.live?.actual_groups ?? attached?.group_ids ?? [])
        : (attached?.live?.actual_inbound_ids ?? attached?.inbound_ids ?? []);
      const allSelected = dns
        ? attached
          ? (attached.live?.actual_all_groups ?? (initialIds.length === 0))
          : false
        : false;
      const speedVal = dns ? (attached?.live?.actual_speed_mbps ?? attached?.speed_mbps ?? 0) : 0;
      const resetVal = dns ? (attached?.live?.actual_reset ?? attached?.reset_mode ?? "never") : "never";
      container.innerHTML = `<fieldset><legend>${label(dns ? "groups" : "inbounds")}</legend>${ids
        .map(
          (o) =>
            `<label class="check"><input type="checkbox" name="ids${p.id}" value="${o.id}" ${initialIds.includes(o.id) ? "checked" : ""}>${esc(o.name)} #${o.id}</label>`,
        )
        .join("")}${
        dns
          ? input("all" + p.id, "allGroups", allSelected, "checkbox") +
            input("speed" + p.id, "speed", speedVal, "number", true, 'step="any" min="0"') +
            select("mode" + p.id, "reset", ["never", "day", "week", "month"], resetVal)
          : ""
      }</fieldset>`;
    } catch (err) {
      container.innerHTML = `<div class="sub-warn-banner">${label(err.message)}</div>`;
      if (attached) {
        // Never silently uncheck an already-attached panel whose live options failed to load.
        failedAttachedPanels.add(p.id);
      } else {
        checkbox.checked = false;
      }
    }
    syncBundleHint();
    syncSubmitState();
  };

  for (const p of panels) {
    const checkbox = f.elements["panel" + p.id];
    checkbox.onchange = () => loadTargetOptions(p);
    if (checkbox.checked) await loadTargetOptions(p);
  }
}

const DNS_FLAGS = [
  { code: "DE", emoji: "🇩🇪", fa: "آلمان", en: "Germany" },
  { code: "US", emoji: "🇺🇸", fa: "آمریکا", en: "United States" },
  { code: "IR", emoji: "🇮🇷", fa: "ایران", en: "Iran" },
  { code: "NL", emoji: "🇳🇱", fa: "هلند", en: "Netherlands" },
  { code: "GB", emoji: "🇬🇧", fa: "انگلستان", en: "United Kingdom" },
  { code: "TR", emoji: "🇹🇷", fa: "ترکیه", en: "Turkey" },
  { code: "FR", emoji: "🇫🇷", fa: "فرانسه", en: "France" },
  { code: "CA", emoji: "🇨🇦", fa: "کانادا", en: "Canada" },
  { code: "SG", emoji: "🇸🇬", fa: "سنگاپور", en: "Singapore" },
  { code: "JP", emoji: "🇯🇵", fa: "ژاپن", en: "Japan" },
  { code: "AE", emoji: "🇦🇪", fa: "امارات", en: "UAE" },
  { code: "FI", emoji: "🇫🇮", fa: "فنلاند", en: "Finland" },
  { code: "SE", emoji: "🇸🇪", fa: "سوئد", en: "Sweden" },
  { code: "CH", emoji: "🇨🇭", fa: "سوئیس", en: "Switzerland" },
  { code: "EU", emoji: "🇪🇺", fa: "اروپا", en: "Europe" },
  { code: "GLOBAL", emoji: "🌐", fa: "عمومی", en: "Global" },
];
const MAX_DNS_ROWS = 12;
const dnsFlagMeta = (flag) => {
  const v = String(flag || "").trim();
  if (!v) return null;
  const up = v.toUpperCase();
  return DNS_FLAGS.find((f) => f.code === up || f.emoji === v) || null;
};
const cleanDotVal = (v) =>
  String(v || "")
    .trim()
    .replace(/^tls:\/\//i, "")
    .replace(/\/$/, "")
    .replace(/:853$/, "");
function parsePanelDnsRows(raw) {
  let obj = {};
  try {
    obj = JSON.parse(raw || "{}");
  } catch {
    obj = {};
  }
  const items =
    Array.isArray(obj.items) && obj.items.length
      ? obj.items
      : [
          {
            flag: obj.flag || "",
            label: obj.label || "",
            dns: obj.dns || "",
            dot: obj.dot || "",
            doh: obj.doh || "",
            doq: obj.doq || "",
          },
        ];
  return {
    kariz: obj.kariz === true,
    rows: items.slice(0, MAX_DNS_ROWS).map((it) => ({
      flag: it?.flag || "",
      label: it?.label || "",
      dns: it?.dns || "",
      dot: cleanDotVal(it?.dot),
      doh: it?.doh || "",
      doq: it?.doq || "",
    })),
  };
}
function renderPanelDnsChips(raw) {
  const { kariz, rows } = parsePanelDnsRows(raw);
  const active = rows.filter((r) => r.dns || r.dot || r.doh || r.doq);
  if (!active.length && !kariz) return "";
  const chips = active.map((r) => {
    const meta = dnsFlagMeta(r.flag);
    const em = meta ? meta.emoji : "🌐";
    const main = r.dns || cleanDotVal(r.dot) || r.doh || r.doq;
    const protos = [r.dns && "DNS", r.dot && "DoT", r.doh && "DoH", r.doq && "DoQ"]
      .filter(Boolean)
      .join(" · ");
    const txt = [
      em,
      r.label || (meta ? (code === "fa" ? meta.fa : meta.en) : ""),
      main,
    ]
      .filter(Boolean)
      .join(" ");
    return `<span class="dns-panel-chip" title="${esc(protos)}"><bdi dir="ltr">${esc(txt)}</bdi></span>`;
  });
  if (kariz) chips.push(`<span class="dns-panel-chip is-kariz">${label("karizDns")}</span>`);
  return `<div class="dns-panel-chips">${chips.join("")}</div>`;
}
function dnsRowMarkup(row, idx, total) {
  const meta = dnsFlagMeta(row.flag);
  const emoji = meta ? meta.emoji : "🌐";
  const flagOptions =
    `<option value="">${label("dnsFlagNone")}</option>` +
    DNS_FLAGS.map(
      (f) =>
        `<option value="${f.code}"${row.flag === f.code ? " selected" : ""}>${f.emoji} ${esc(code === "fa" ? f.fa : f.en)}</option>`,
    ).join("");
  const nameAttr = (k) => (idx === 0 ? ` name="dns_public_${k}"` : "");
  return `<div class="dns-entry-card" data-dns-row="${idx}">
    <div class="dns-entry-top">
      <div class="dns-entry-title-wrap">
        <span class="dns-flag-preview" aria-hidden="true">${emoji}</span>
        <span class="dns-row-badge">${label("dnsRowTitle")} #${idx + 1}${idx === 0 ? ` · <em class="dns-primary-em">${label("dnsPrimaryTag")}</em>` : ""}</span>
      </div>
      <div class="dns-row-actions">
        <button type="button" class="soft btn-sm dns-row-btn" data-dns-act="up" title="${label("moveUp")}" aria-label="${label("moveUp")}"${idx === 0 ? " disabled" : ""}>↑</button>
        <button type="button" class="soft btn-sm dns-row-btn" data-dns-act="down" title="${label("moveDown")}" aria-label="${label("moveDown")}"${idx === total - 1 ? " disabled" : ""}>↓</button>
        <button type="button" class="danger btn-sm dns-row-btn" data-dns-act="remove" title="${label("removeRow")}" aria-label="${label("removeRow")}"${total <= 1 ? " disabled" : ""}>✕</button>
      </div>
    </div>
    <div class="fields">
      <label>${label("dnsFlag")}<select class="dns-flag-select" data-dns-field="flag">${flagOptions}</select></label>
      <label>${label("dnsLabel")}<input type="text" maxlength="60" data-dns-field="label" value="${esc(row.label || "")}" placeholder="${label("dnsLabelPlaceholder")}"></label>
    </div>
    <div class="fields">
      <label>DNS<input type="text" dir="ltr"${nameAttr("dns")} data-dns-field="dns" value="${esc(row.dns || "")}" placeholder="87.107.128.233"></label>
      <label>DoT<input type="text" dir="ltr"${nameAttr("dot")} data-dns-field="dot" value="${esc(cleanDotVal(row.dot))}" placeholder="dns.example.com"></label>
      <label>DoH<input type="url" dir="ltr"${nameAttr("doh")} data-dns-field="doh" value="${esc(row.doh || "")}" placeholder="https://dns.example.com/dns-query"></label>
      <label>DoQ<input type="text" dir="ltr"${nameAttr("doq")} data-dns-field="doq" value="${esc(row.doq || "")}" placeholder="quic://dns.example.com:853"></label>
    </div>
  </div>`;
}

async function editor(k, x) {
  const enabled = input("enabled", "enabled", x.enabled ?? true, "checkbox");
  let html = input("name", "name", x.name, "text", true) + enabled;
  let panels = [];
  if (k === "panels") {
    const parsedDns = parsePanelDnsRows(x.dns_endpoints);
    html +=
      select("kind", "kind", ["3x-ui", "dn3-ui"], x.kind) +
      input("base_url", "baseUrl", x.base_url, "url", true, 'dir="ltr"') +
      input("sub_base_url", "subUrl", x.sub_base_url, "url", false, 'dir="ltr"') +
      '<fieldset id="dnsIngress"><legend>' +
      label("publicDns") +
      "</legend><div class='dns-builder-head'><p class='field-hint'>" +
      label("publicDnsHint") +
      `</p><button type="button" class="primary-soft btn-sm" id="addDnsRowBtn">＋ ${label("addDnsRow")}</button></div>` +
      '<div id="dnsRows" class="dns-rows-list">' +
      parsedDns.rows.map((r, i) => dnsRowMarkup(r, i, parsedDns.rows.length)).join("") +
      "</div>" +
      input("dns_kariz", "karizDns", parsedDns.kariz, "checkbox") +
      `<p class="field-hint">${label("karizDnsHint")}</p></fieldset>` +
      input("token", "token", "", "password", !x.id, 'autocomplete="new-password" dir="ltr"') +
      `<small class="field-hint">${label(x.id ? "secretHint" : "https")}</small>`;
  }
  if (k === "discounts")
    html =
      input("code", "code", x.code, "text", true, 'dir="ltr"') +
      '<div class="fields">' +
      input("percent", "percent", x.percent || 10, "number", true, 'min="1" max="100"') +
      input("max_uses", "uses", x.max_uses || 1, "number", true, 'min="1"') +
      "</div>" +
      input("expires_at", "expiresAt", x.expires_at ? new Date(x.expires_at).toISOString().slice(0, 10) : "", "date");
  if (k === "plans") {
    const [cats, servers] = await Promise.all([api("categories"), api("panels")]);
    panels = servers.filter((p) => p.enabled);
    const existing = JSON.parse(x.targets || "[]");
    html += select("category_id", "category", cats.map((c) => [c.id, c.name]), x.category_id);
    html +=
      '<div class="fields">' +
      input("price", "price", x.price ?? 0, "number", true, 'min="0"') +
      input("duration_days", "duration", x.duration_days ?? 30, "number", true, 'min="0"') +
      input("volume_gb", "volume", x.volume_gb ?? 10, "number", true, 'min="0" step="any"') +
      input("user_limit", "userLimit", x.user_limit ?? 0, "number", true, 'min="0" max="2147483647" step="1"') +
      '</div><p class="field-hint">' + label("userLimitHint") +
      "</p><div class='fields'>" +
      input("start_on_first_use", "firstUse", x.start_on_first_use, "checkbox") +
      input("trial", "testPlan", x.trial, "checkbox") +
      "</div>";
    html += `<p class="field-hint">${label("selectTarget")}</p>`;
    for (const p of panels) {
      const target = existing.find((v) => v.panel_id === p.id);
      html += `<div>${input("panel" + p.id, p.name + " · " + p.kind, !!target, "checkbox")}${p.kind === "3x-ui" ? `<div id="ipLimit${p.id}" role="status"></div>` : ""}<div id="target${p.id}"></div></div>`;
    }
    if (!panels.length) html += empty("selectPanel");
  }
  show(
    x.id ? "edit" : "add",
    form(html, async (d, f) => {
      const data = { id: x.id, ...d, enabled: !!d.enabled };
      if (k === "panels" && d.kind === "dn3-ui") {
        const cards = [...f.querySelectorAll(".dns-entry-card")];
        const rows = cards
          .map((card) => {
            const val = (key) =>
              card.querySelector(`[data-dns-field="${key}"]`)?.value.trim() || "";
            return {
              flag: val("flag"),
              label: val("label"),
              dns: val("dns"),
              dot: val("dot"),
              doh: val("doh"),
              doq: val("doq"),
            };
          })
          .filter((r) => r.dns || r.dot || r.doh || r.doq);
        if (rows.length <= 1 && !rows[0]?.flag && !rows[0]?.label) {
          const single = rows[0] || {};
          data.dns_endpoints = {
            dns: single.dns || "",
            dot: single.dot || "",
            doh: single.doh || "",
            doq: single.doq || "",
            kariz: !!d.dns_kariz,
          };
        } else {
          data.dns_endpoints = {
            items: rows,
            kariz: !!d.dns_kariz,
          };
        }
      }
      if (k === "discounts")
        data.expires_at = d.expires_at ? Date.parse(d.expires_at) : 0;
      if (k === "plans") {
        data.trial = !!d.trial;
        data.start_on_first_use = !!d.start_on_first_use;
        data.targets = panels
          .filter((p) => d["panel" + p.id])
          .map((p) => {
            const list = [...f.querySelectorAll('[name="ids' + p.id + '"]:checked')].map((el) => Number(el.value));
            if (p.kind === "3x-ui") return { panel_id: p.id, inbound_ids: list };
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
    k === "plans" || k === "panels",
  );
  if (k === "panels") {
    const f = modal.querySelector("form");
    const dnsRowsEl = f.querySelector("#dnsRows");
    const addBtn = f.querySelector("#addDnsRowBtn");
    const readDnsCards = () =>
      [...dnsRowsEl.querySelectorAll(".dns-entry-card")].map((card) => {
        const val = (field) =>
          card.querySelector(`[data-dns-field="${field}"]`)?.value || "";
        return {
          flag: val("flag"),
          label: val("label"),
          dns: val("dns"),
          dot: val("dot"),
          doh: val("doh"),
          doq: val("doq"),
        };
      });
    const renderDnsCards = (rows) => {
      dnsRowsEl.innerHTML = rows
        .map((r, i) => dnsRowMarkup(r, i, rows.length))
        .join("");
      if (addBtn) addBtn.disabled = rows.length >= MAX_DNS_ROWS;
    };
    if (addBtn) {
      addBtn.onclick = () => {
        const rows = readDnsCards();
        if (rows.length >= MAX_DNS_ROWS) return notice("dnsMaxRows", true);
        rows.push({ flag: "", label: "", dns: "", dot: "", doh: "", doq: "" });
        renderDnsCards(rows);
        dnsRowsEl.lastElementChild?.querySelector('[data-dns-field="dns"]')?.focus();
      };
    }
    dnsRowsEl.addEventListener("change", (ev) => {
      if (ev.target.dataset?.dnsField === "flag") {
        const card = ev.target.closest(".dns-entry-card");
        const meta = dnsFlagMeta(ev.target.value);
        const badge = card?.querySelector(".dns-flag-preview");
        if (badge) badge.textContent = meta ? meta.emoji : "🌐";
      }
    });
    dnsRowsEl.addEventListener("click", (ev) => {
      const btnEl = ev.target.closest("[data-dns-act]");
      if (!btnEl) return;
      const card = btnEl.closest(".dns-entry-card");
      const idx = Number(card?.dataset.dnsRow ?? -1);
      const rows = readDnsCards();
      if (idx < 0 || idx >= rows.length) return;
      const act = btnEl.dataset.dnsAct;
      if (act === "remove" && rows.length > 1) rows.splice(idx, 1);
      else if (act === "up" && idx > 0)
        [rows[idx - 1], rows[idx]] = [rows[idx], rows[idx - 1]];
      else if (act === "down" && idx < rows.length - 1)
        [rows[idx + 1], rows[idx]] = [rows[idx], rows[idx + 1]];
      else return;
      renderDnsCards(rows);
    });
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
    if (p.kind === "3x-ui") {
      const limit = modal.querySelector("[name=user_limit]");
      const report = modal.querySelector("#ipLimit" + p.id);
      let pending;
      const updateReport = async () => {
        report.hidden = !checkbox.checked || !(Number(limit.value) > 0);
        if (report.hidden) return;
        // The advisory request must never delay inbound selection or saving.
        pending ??= ipLimitReport(p.id);
        report.innerHTML = await pending;
      };
      limit.addEventListener("input", updateReport);
      checkbox.addEventListener("change", updateReport);
      updateReport();
    }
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
        container.innerHTML = `<fieldset><legend>${label(dns ? "groups" : "inbounds")}</legend>${ids.map((o) => `<label class="check"><input type="checkbox" name="ids${p.id}" value="${o.id}" ${initial.includes(o.id) ? "checked" : ""}>${esc(o.name)} #${o.id}</label>`).join("")}${dns ? input("all" + p.id, "allGroups", x0 && !initial.length, "checkbox") + input("speed" + p.id, "speed", x0?.speed_mbps || 0, "number", true, 'step="any" min="0"') + select("mode" + p.id, "reset", ["never", "day", "week", "month"], x0?.reset_mode) : ""}</fieldset>`;
      } catch (err) {
        container.innerHTML = empty(err.message);
        checkbox.checked = false;
      }
    };
    if (checkbox.checked) await checkbox.onchange();
  }
}

const SELECT_OPTIONS = {
  theme: ["auto", "light", "dark"],
  mini_theme: ["clean-light", "synthwave", "neon-mint", "royal-violet", "blood-moon", "aurora-ice", "auto"],
  buy_layout: ["classic", "split"],
  delivery_style: ["classic", "status", "compact", "usage", "detailed", "link_only"],
  c2c_style: ["pretty", "classic"],
  dsub_style: ["minimal", "modern", "glass", "cyberpunk", "classic"],
  dsub_cards: ["rounded", "soft", "sharp"],
  dsub_density: ["comfortable", "compact"],
};
const SUB_PALETTES = [
  ["#6366f1", "#06b6d4"],
  ["#2f9e57", "#4fb84a"],
  ["#0ea5e9", "#22d3ee"],
  ["#ec4899", "#a855f7"],
  ["#f59e0b", "#ef4444"],
  ["#10b981", "#14b8a6"],
  ["#8b5cf6", "#ec4899"],
  ["#1e293b", "#64748b"],
];

async function settingsView() {
  const [s, sections] = await Promise.all([api("settings"), api("settings/schema")]);
  if (!sections.some((x) => x.section === settingsTab)) settingsTab = sections[0].section;
  const active = sections.find((x) => x.section === settingsTab);
  const tabsHtml = `<div class="seg-tabs">${sections
    .map(
      (sec) =>
        `<button type="button" class="${sec.section === settingsTab ? "active" : ""}" ${attr(() => {
          settingsTab = sec.section;
          settingsQuery = "";
          renderAdmin();
        })}>${label(sec.section)}</button>`,
    )
    .join("")}</div>`;
  const paletteHtml =
    settingsTab === "brand"
      ? `<div><small class="field-hint">${label("palette")}</small><div class="palette-row">${SUB_PALETTES.map(([a, b]) => `<button type="button" class="swatch-btn" data-a="${a}" data-b="${b}" style="background:linear-gradient(135deg,${a},${b})" aria-label="${a}"></button>`).join("")}</div></div>`
      : "";
  const fieldsHtml = active.fields
    .map((f) => {
      const k = f.key,
        name = "setting." + k,
        search = (t[name] || "") + " " + k;
      let ctrl;
      if (Object.hasOwn(SELECT_OPTIONS, f.type))
        ctrl = select(k, name, SELECT_OPTIONS[f.type], s[k]);
      else if (f.type === "color")
        ctrl = input(k, name, s[k] || "#6366f1", "color");
      else if (f.type === "boolean")
        ctrl = input(k, name, s[k] === "true", "checkbox");
      else if (f.type === "secret")
        ctrl = input(k, name, "", "password", false, 'autocomplete="new-password" placeholder="' + label("secretHint") + '"');
      else if (f.type === "string" && /template|text|notice|faq/.test(k))
        ctrl = input(k, name, s[k], "textarea");
      else ctrl = input(k, name, s[k], f.type === "string" ? "text" : f.type);
      return `<div class="setting-item${f.type === "boolean" || /template|text|notice|faq/.test(k) ? " full" : ""}" data-search="${esc(search)}">${ctrl}</div>`;
    })
    .join("");
  const formCard = `<div class="card"><div class="toolbar"><input id="settingsSearch" class="toolbar-search" placeholder="${label("searchSettings")}" value="${esc(settingsQuery)}"></div>${paletteHtml}${form(
    `<div class="fields">${fieldsHtml}</div>`,
    (d) => {
      for (const f of active.fields)
        if (f.type === "boolean") d[f.key] = !!d[f.key];
      return write("settings", d);
    },
  )}</div>`;
  if (settingsTab !== "brand") return tabsHtml + formCard;
  return (
    tabsHtml +
    `<div class="settings-layout">${formCard}<div class="preview-box"><div class="preview-head"><span>${label("livePreview")}</span><span class="chip">${label(s.dsub_style || "modern")}</span></div><iframe id="subPreviewFrame" class="preview-frame" title="${label("livePreview")}" src="/api/admin/sub-preview?lang=${encodeURIComponent(code)}"></iframe></div></div>`
  );
}

async function languageManager() {
  const l = await api("languages");
  const enabledCount = l.filter((x) => x.enabled).length;
  const rtlCount = l.filter((x) => x.rtl).length;
  return `<div class="kpi-grid" style="grid-template-columns:repeat(3,minmax(0,1fr))">
    <div class="stat-tile"><div><span class="lbl">${label("languages")}</span><span class="val">${l.length}</span></div></div>
    <div class="stat-tile"><div><span class="lbl">${label("enabled")}</span><span class="val">${enabledCount}</span></div></div>
    <div class="stat-tile"><div><span class="lbl">${label("rtl")}</span><span class="val">${rtlCount}</span></div></div>
  </div>
  <div class="card">${l
    .map(
      (x) => `<div class="row">
        <div><strong>${esc(x.name)}</strong><small class="mono">${esc(x.code)} · ${x.rtl ? "RTL" : "LTR"}</small></div>
        <div class="actions">
          ${status(x.enabled ? "enabled" : "disabled")}
          ${btn("edit", () => translationModal(x.code), "primary-soft btn-sm")}
          ${!["fa", "en"].includes(x.code) ? btn(x.enabled ? "disable" : "enable", async () => { await api("languages", { code: x.code, enabled: !x.enabled }); await boot(); }, "soft btn-sm") : ""}
        </div>
      </div>`,
    )
    .join("")}</div>
  <div class="card">${`<div class="card-title" style="margin-bottom:10px">${label("addLanguage")}</div>` + form(
    `<div class="fields">${input("code", "code", "", "text", true, 'dir="ltr"')}${input("name", "name", "", "text", true)}</div>${input("rtl", "rtl", false, "checkbox")}`,
    (d) => write("languages", { ...d, enabled: true, rtl: !!d.rtl }),
  )}</div>`;
}

async function translationModal(lang) {
  const existing = await api("translations?id=" + lang);
  const map = new Map(existing.map((x) => [x.key, x.value]));
  const allKeys = Object.keys(t);
  show(
    "languages",
    `<input id="trSearch" placeholder="${label("searchKeys")}" style="margin-bottom:10px">` +
      form(
        select("key", "key", allKeys.map((k) => [k, `${k} · ${t[k]}`])) +
          input("value", "value", "", "textarea") +
          input("ai", "translate", false, "checkbox"),
        async (d) => {
          await api("languages", { ...d, ai: !!d.ai, code: lang });
          modal.close();
          await boot();
          notice("saved");
        },
      ),
    true,
  );
  const f = modal.querySelector("form");
  const syncVal = () => (f.elements.value.value = map.get(f.elements.key.value) || "");
  f.elements.key.onchange = syncVal;
  syncVal();
  $("#trSearch", modal)?.addEventListener("input", (e) => {
    const q = normFa(e.target.value);
    const filtered = allKeys.filter((k) => !q || normFa(k + " " + t[k]).includes(q));
    f.elements.key.innerHTML = opts(filtered.map((k) => [k, `${k} · ${t[k]}`]));
    syncVal();
  });
}

async function backupsView() {
  const recovery = await import("/recovery.js");
  const save = (blob,prefix,ext=".telsel")=>{
    const a=document.createElement("a");
    a.download=prefix+"-"+Date.now()+ext;
    a.href=URL.createObjectURL(blob);
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  };
  const progress=name=>{const el=$("#archive-progress");if(el) el.textContent=name;};
  const password=input("pass","password","","password",true,'minlength="14" autocomplete="off"');
  const list = [
    [0, t.store],
    ...(await api("panels")).map((p) => [p.id, p.name + " · " + p.kind]),
  ];
  const url = () => "?panel=" + $("#panelId").value;
  return `<div class="grid">
    <div class="card">
      <div class="card-title">${icon("backup")}${label("archiveTitle")}</div>
      <p class="muted">${label("archiveHelp")}</p>
      ${form(password,async(d,f)=>{
        progress("D1");
        save(await recovery.capture(api,d.pass,progress),"telsel");
        f.reset();progress(t.saved);
      },"archiveSave")}
      <hr>
      ${form('<input name="archive" type="file" accept=".telsel" required>'+password+
        '<select name="scope"><option value="all">'+label("archiveAll")+'</option><option value="store">'+label("archiveStore")+'</option></select>',
        async(d,f)=>{
          const full=d.scope==="all";
          progress("…");
          const plan=await recovery.planRestore(api,d.archive,d.pass,full);
          const c=plan.preview.counts;
          const summary=[new Date(plan.preview.created).toLocaleString(),c.users+" "+t.users,c.subscriptions+" "+t.archiveSubs,
            full?t.archiveAll:t.archiveStore,...(full?plan.panels.map(p=>p.name+" → "+p.host):[])];
          progress(summary.join(" · "));
          confirmDialog("archiveWarning",async()=>{
            progress("D1");
            save(await recovery.capture(api,d.pass,progress,full),"before-restore",full?".telsel":".json");
            await plan.apply(progress);
            f.reset();progress(t.saved);
            notice("saved");
          },true,"RESTORE");
          const preview=document.createElement("p");preview.textContent=summary.join(" · ");
          modal.querySelector("form").prepend(preview);
        },"archivePreview","danger")}
      <p id="archive-progress" role="status" aria-live="polite"></p>
    </div>
    <div class="card">
      <div class="card-title" style="margin-bottom:10px">${icon("backup")}${label("backups")}</div>
      <p class="muted" style="margin-bottom:12px">${label("helpBackup")}</p>
      <label>${label("target")}<select id="panelId">${opts(list, 0)}</select></label>
      <div class="actions" style="margin-top:14px">
        ${btn("download", async () => {
          const r = await api("backup" + url(), undefined, true);
          const a = document.createElement("a");
          a.href = URL.createObjectURL(await r.blob());
          a.download = r.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1] || "store.backup";
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        }, "")}
        ${btn("telegram", async () => {
          await api("backup" + url(), {});
          notice("backupDone");
        }, "soft")}
      </div>
    </div>
    <div class="card">
      <div class="card-title" style="margin-bottom:10px">${icon("alert")}${label("restore")}</div>
      <p class="muted" style="margin-bottom:12px">${label("restoreHint")}</p>
      ${form(
        `<div class="dropzone"><input type="file" name="file" required><span>📁</span><strong class="dz-name">${label("dropFile")}</strong></div>` +
          input("password", "password", "", "password", false, 'autocomplete="off"'),
        async (_, f) => {
          confirmDialog(
            "restoreHint",
            async () => {
              await api("restore" + url(), new FormData(f), false, {
                "X-Confirm-Restore": "replace",
              });
              notice("saved");
              await renderAdmin();
            },
            true,
            "RESTORE",
          );
        },
        "restore",
        "danger",
      )}
    </div>
  </div>`;
}

async function thread(x) {
  const isAdm = mode === "admin";
  const list = await api(isAdm ? "messages?id=" + x.id : "tickets/" + x.id);
  const chatHtml = `<div class="chat-list">${list
    .map(
      (m) => `<div class="chat ${m.admin ? "mine" : ""}">
        <div class="chat-meta"><b>${label(m.admin ? "supportReply" : isAdm ? "user" : "youLabel")}</b><span>${fmtDate(m.created_at, true)}</span></div>
        <p>${esc(m.body)}</p>
      </div>`,
    )
    .join("")}</div>`;
  const actionsHtml =
    x.status === "open"
      ? form(
          input("body", "reply", "", "textarea", true),
          async (d) => {
            await api(isAdm ? "reply" : "tickets", { id: x.id, ...d });
            return thread(x);
          },
          "send",
        ) +
        `<div class="actions" style="margin-top:10px">${btn(
          "closeTicket",
          async () => {
            if (isAdm) await write("close", { id: x.id });
            else {
              await api("tickets/" + x.id + "/close", {});
              modal.close();
              await renderMini();
            }
          },
          "danger btn-sm",
        )}</div>`
      : `<div class="actions" style="margin-top:10px">${btn(
          "reopen",
          async () => {
            if (isAdm) await write("reopen", { id: x.id });
            else {
              await api("tickets/" + x.id + "/reopen", {});
              modal.close();
              await renderMini();
            }
          },
          "success btn-sm",
        )}</div>`;
  show("tickets", chatHtml + actionsHtml, true);
  modal.querySelector(".modal-head h2").textContent = `#${x.id} · ${t[x.status] || x.status}`;
}

// ============================================================================
// TELEGRAM MINI APP (Shopvpn Native App Shell + 6 Themes)
// ============================================================================
const MINI_THEMES = ["clean-light", "synthwave", "neon-mint", "royal-violet", "blood-moon", "aurora-ice"];
function applyMiniTheme(name) {
  let theme = name || "clean-light";
  if (theme === "auto") {
    theme = matchMedia("(prefers-color-scheme: dark)").matches ? "synthwave" : "clean-light";
  }
  if (!MINI_THEMES.includes(theme)) theme = "clean-light";
  document.documentElement.dataset.theme = theme;
}

async function renderMini() {
  acts.clear();
  try {
    me = await api("me?page=" + page);
  } catch (err) {
    sessionStorage.removeItem("init");
    await landing();
    notice(err.message, true);
    return;
  }
  if (!localStorage.getItem("lang") && me.user.lang !== code) {
    localStorage.setItem("lang", me.user.lang);
    code = me.user.lang;
    return boot();
  }
  const activeTheme = localStorage.getItem("mini-theme") || me.theme || "clean-light";
  applyMiniTheme(activeTheme);

  const tabs = [
    ["home", "home"],
    ...(me.buy ? [["store", "store"]] : []),
    ["services", "services"],
    ...(me.wallet ? [["wallet", "wallet"]] : []),
    ["profile", "profile"],
  ];
  const validSections = [...tabs.map((x) => x[0]), "orders", "support", "trial"];
  if (!validSections.includes(section)) section = "home";
  document.title = me.store;

  const bodyHtml = await miniBody();
  const tabbarHtml = tabs
    .map(
      ([k, ico]) =>
        `<button type="button" class="${section === k ? "active" : ""}" ${attr(() => go(k))}>${icon(ico, section === k)}<span>${label(k === "store" ? "store" : k)}</span></button>`,
    )
    .join("");

  app.innerHTML = `<div class="ma-shell">
    <header class="ma-topbar">
      <div class="ma-brand"><i class="mark"></i><span>${esc(me.store)}</span></div>
      <div class="ma-top-right">
        ${me.wallet ? `<button type="button" class="wallet-chip" ${attr(() => go("wallet"))}>👛 ${Number(me.user.balance).toLocaleString(code)}</button>` : ""}
        ${langPicker("ma-lang")}
      </div>
    </header>
    <main class="ma-main" id="maMain">${bodyHtml}</main>
    <nav id="tabbar">${tabbarHtml}</nav>
  </div>`;

  // Optional terms gate
  if (me.terms && localStorage.getItem("terms-ok") !== "1") {
    show(
      "termsTitle",
      `<p style="max-height:50vh;overflow:auto;margin-bottom:14px">${esc(me.terms)}</p>${btn("acceptTerms", () => {
        localStorage.setItem("terms-ok", "1");
        modal.close();
      }, "ma-btn-grad")}`,
    );
  }

  // Bind carousel dots
  const track = $(".promo-track");
  const dots = document.querySelectorAll(".promo-dots i");
  if (track && dots.length > 1) {
    track.addEventListener("scroll", () => {
      const idx = Math.min(dots.length - 1, Math.round(track.scrollLeft / Math.max(1, track.clientWidth)));
      dots.forEach((d, i) => d.classList.toggle("active", Math.abs(idx) === i));
    });
  }

  // Bind live search inside services WITHOUT losing focus!
  const svcSearch = $("#maSvcSearch");
  if (svcSearch) {
    svcSearch.addEventListener("input", (e) => {
      searchQ = e.target.value;
      const nq = normFa(searchQ);
      document.querySelectorAll("[data-svc-name]").forEach((row) => {
        row.hidden = nq && !normFa(row.dataset.svcName).includes(nq);
      });
    });
  }
}

async function miniBody() {
  if (section === "home") {
    const expiring = me.services.filter(
      (x) => x.expires_at && x.expires_at > Date.now() && x.expires_at - Date.now() < 3 * 86400000,
    );
    const slides = [];
    if (me.buy)
      slides.push({ cls: "", ico: "🚀", title: t.buyNew, sub: me.welcome || t.welcomeSub, cta: t.buy, nav: "store" });
    if (expiring.length)
      slides.push({ cls: "warn", ico: "⏰", title: `${expiring.length} ${t.expirySoonBanner}`, sub: expiring[0].name, cta: t.renew, nav: "services" });
    if (me.trialEnabled && !me.trialUsed)
      slides.push({ cls: "info", ico: "🧪", title: t.freeTrialPromo, sub: t.trialOnce, cta: t.trial, nav: "trial" });
    if (me.notice)
      slides.push({ cls: "info", ico: "🔔", title: t.notice, sub: me.notice, cta: t.viewAll, nav: "services" });

    const tiles = [
      ...(me.buy ? [["store", "buy", "store"]] : []),
      ["services", "services", "services"],
      ...(me.wallet ? [["wallet", "wallet", "wallet"]] : []),
      ["orders", "orders", "orders"],
      ["support", "support", "support"],
      ...(me.trialEnabled && !me.trialUsed ? [["trial", "trial", "trial"]] : []),
    ];
    return `<div class="ma-greet">
        <h1>👋 ${label("greeting")} ${esc(me.user.name)}</h1>
        <p>${esc(me.welcome || t.welcomeSub)}</p>
      </div>
      ${
        slides.length
          ? `<div class="promo-carousel">
              <div class="promo-track">${slides
                .map(
                  (sl) => `<button type="button" class="promo-slide ${sl.cls}" ${attr(() => go(sl.nav))}>
                    <div><h3>${esc(sl.title)}</h3><small>${esc(sl.sub)}</small><span class="cta-pill">‹ ${esc(sl.cta)}</span></div>
                    <span class="ico">${sl.ico}</span>
                  </button>`,
                )
                .join("")}</div>
              ${slides.length > 1 ? `<div class="promo-dots">${slides.map((_, i) => `<i class="${i === 0 ? "active" : ""}"></i>`).join("")}</div>` : ""}
            </div>`
          : ""
      }
      <div class="ma-eyebrow">${label("quickAccess")}</div>
      <div class="quick-grid">${tiles
        .map(
          ([k, lbl, ico], i) =>
            `<button type="button" class="quick-tile${tiles.length % 2 === 1 && i === tiles.length - 1 ? " full" : ""}" ${attr(() => go(k))}><span class="qt-ico">${icon(ico)}</span><span>${label(lbl)}</span></button>`,
        )
        .join("")}</div>
      <div class="ma-eyebrow">${label("myServices")}</div>
      <div class="ma-card">${
        me.services.length
          ? me.services
              .slice(0, 4)
              .map(
                (x) => `<button type="button" class="ma-list-row" style="margin-bottom:8px;box-shadow:none" ${attr(() => openMiniService(x.id))}>
                  <div class="ml-start"><span class="ml-ico">${x.has_dns ? "📡" : "🛡"}</span><div><strong>${esc(x.name)}</strong><small>${x.expires_at ? fmtDate(x.expires_at) : x.volume_gb ? x.volume_gb + " GB" : label("unlimited")}</small></div></div>
                  ${status(x.status)}
                </button>`,
              )
              .join("")
          : empty("noService")
      }</div>`;
  }

  if (section === "store") {
    if (!me.categories.length) return empty("noPlans");
    if (selectedCategoryId && me.categories.some((c) => c.id === selectedCategoryId)) {
      const cat = me.categories.find((c) => c.id === selectedCategoryId);
      const list = me.plans.filter((p) => !p.trial && p.category_id === selectedCategoryId);
      return `<div class="actions" style="margin-bottom:12px">${btn("categories", () => {
        selectedCategoryId = null;
        renderMini();
      }, "soft btn-sm", "back")}</div>
      <div class="ma-eyebrow">${esc(cat.name)}</div>
      <div class="grid">${
        list.length
          ? list
              .map((p) => {
                const kinds = JSON.parse(p.kinds || "[]");
                return `<section class="ma-card">
                  <div class="line"><strong>${esc(p.name)}</strong><div class="actions">${kinds.includes("3x-ui") ? '<span class="chip vpn">VPN</span>' : ""}${kinds.includes("dn3-ui") ? '<span class="chip dns">DNS</span>' : ""}</div></div>
                  <div class="actions" style="margin:10px 0"><span class="chip">${p.volume_gb || "∞"} GB</span><span class="chip">${p.duration_days || "∞"} ${label("days")}</span>${p.user_limit ? `<span class="chip">${label("userLimit")} · ${p.user_limit}</span>` : ""}${p.start_on_first_use ? `<span class="chip trial">${label("firstUse")}</span>` : ""}</div>
                  <div class="line"><b style="font-size:16px">${money(p.price)}</b>${btn("buy", () => paymentForm({ plan: p.id }, p), "ma-btn-grad btn-sm")}</div>
                </section>`;
              })
              .join("")
          : empty("noPlans")
      }</div>`;
    }
    return `<div class="ma-eyebrow">${label("selectCategory")}</div>
      ${me.guide ? `<div class="ma-card"><p class="muted">${esc(me.guide)}</p></div>` : ""}
      ${me.categories
        .map(
          (c) => `<button type="button" class="ma-list-row" ${attr(() => {
            selectedCategoryId = c.id;
            renderMini();
          })}>
            <div class="ml-start"><span class="ml-ico">📂</span><div><strong>${esc(c.name)}</strong><small>${c.plan_count ?? ""} ${label("plans")}</small></div></div>
            <span class="ma-chev">‹</span>
          </button>`,
        )
        .join("")}`;
  }

  if (section === "trial") {
    const trials = me.plans.filter((p) => p.trial);
    return `<div class="ma-eyebrow">${label("trial")}</div><div class="grid">${
      trials.length
        ? trials
            .map(
              (p) => `<section class="ma-card">
                <strong>${esc(p.name)}</strong>
                <div class="actions" style="margin:10px 0"><span class="chip">${p.volume_gb || "∞"} GB</span><span class="chip">${p.duration_days || "∞"} ${label("days")}</span>${p.user_limit ? `<span class="chip">${label("userLimit")} · ${p.user_limit}</span>` : ""}<span class="chip trial">${label("free")}</span></div>
                ${btn("trial", () => paymentForm({ plan: p.id }, p), "ma-btn-grad")}
              </section>`,
            )
            .join("")
        : empty("noTrials")
    }</div>`;
  }

  if (section === "services") {
    if (selectedServiceId) {
      let detail;
      try {
        detail = await api("services/" + encodeURIComponent(selectedServiceId));
      } catch (err) {
        selectedServiceId = "";
        return empty(err.message);
      }
      const linksHtml = detail.links
        .map((l) => {
          const pct = l.total ? Math.min(100, Math.round((l.used / l.total) * 100)) : 0;
          return `<div class="ma-card">
            <div class="line"><strong>${l.kind === "dn3-ui" ? "📡 " + label("dns") : "🛡 " + label("vpn")}</strong>${status(l.status)}</div>
            ${!detail.shared && l.total ? `<progress class="progress-bar" max="100" value="${pct}" style="margin:10px 0"></progress>` : ""}
            <div class="line" style="font-size:12.5px"><span>${label("used")}: ${(l.used / l.unit).toFixed(2)} GB</span>${!detail.shared ? `<b>${label("remaining")}: ${l.total ? (Math.max(0, l.total - l.used) / l.unit).toFixed(2) + " GB" : label("unlimited")}</b>` : ""}</div>
            ${l.expiry > 0 ? `<small class="muted" style="display:block;margin-top:6px">${label("expires")}: ${fmtDate(l.expiry - 1)}</small>` : ""}
            ${l.ip ? `<small class="muted" style="display:block;margin-top:4px">${label("registered")}: <code class="ltr">${esc(l.ip)}</code></small>` : ""}
            ${
              Array.isArray(l.dns_entries) && l.dns_entries.length
                ? `<div class="ma-dns-list">${l.dns_entries
                    .map(
                      (en) => `<div class="ma-dns-group">
                        <div class="ma-dns-head"><span>${esc(en.emoji || "🌐")}</span><strong>${esc(en.label || t.dns)}</strong></div>
                        ${Object.entries(en.addresses || {})
                          .map(
                            ([proto, addr]) => `<div class="ma-dns-row">
                              <span class="chip dns">${esc(proto)}</span>
                              <code class="ltr">${esc(addr)}</code>
                              <button type="button" class="soft btn-sm" data-copy-text="${esc(addr)}">${icon("copy")}</button>
                            </div>`,
                          )
                          .join("")}
                      </div>`,
                    )
                    .join("")}</div>`
                : ""
            }
          </div>`;
        })
        .join("");
      const sharedHtml = detail.shared
        ? `<div class="ma-card">
            <div class="line"><strong>${label("sharedQuota")}</strong>${status(detail.shared.status)}</div>
            ${detail.shared.total ? `<progress class="progress-bar" max="${detail.shared.total}" value="${detail.shared.up + detail.shared.down}" style="margin:10px 0"></progress>` : ""}
            <div class="line" style="font-size:12.5px"><span>${label("used")}: ${((detail.shared.up + detail.shared.down) / 1073741824).toFixed(2)} GB</span><b>${label("remaining")}: ${detail.shared.total ? (Math.max(0, detail.shared.total - detail.shared.up - detail.shared.down) / 1073741824).toFixed(2) + " GB" : label("unlimited")}</b></div>
          </div>`
        : "";
      return `<div class="actions" style="margin-bottom:12px">${btn("back", () => {
        selectedServiceId = "";
        renderMini();
      }, "soft btn-sm", "back")}</div>
      <div class="ma-card">
        <div class="line"><h2 style="font-size:18px;font-weight:850">${esc(detail.name)}</h2>${status(detail.status)}</div>
        ${detail.user_limit ? `<span class="chip">${label("userLimit")} · ${detail.user_limit}</span>` : ""}
        ${detail.user_limit && detail.links.some(l => l.kind === "3x-ui") ? `<p class="field-hint">${label("hwidHint")}</p>` : ""}
        <div class="link-box">${esc(detail.url)}</div>
        <div class="actions">
          <button type="button" class="soft btn-sm" data-copy-text="${esc(detail.url)}">${icon("copy")}${label("copy")}</button>
          ${btn("QR", () => openQr(detail.url), "soft btn-sm")}
          ${link("viewPortal", detail.portal_url, "button primary-soft btn-sm")}
          ${detail.trial || detail.renewable === false ? "" : btn("renew", () => paymentForm({ subscription: detail.id }, detail), "ma-btn-grad btn-sm")}
        </div>
      </div>${sharedHtml}${linksHtml}`;
    }
    const statusTabs = ["", "active", "pending_ip", "expired"];
    const filtered = me.services.filter((x) => !filter || x.status === filter);
    return `<input id="maSvcSearch" placeholder="${label("search")}" value="${esc(searchQ)}" style="margin-bottom:10px">
      <div class="seg-tabs">${statusTabs
        .map(
          (s) =>
            `<button type="button" class="${filter === s ? "active" : ""}" ${attr(() => {
              filter = s;
              renderMini();
            })}>${label(s || "filterAll")}</button>`,
        )
        .join("")}</div>
      ${
        filtered.length
          ? filtered
              .map(
                (x) => `<button type="button" class="ma-list-row" data-svc-name="${esc(x.name)}" ${attr(() => openMiniService(x.id))}>
                  <div class="ml-start"><span class="ml-ico">${x.has_dns ? "📡" : "🛡"}</span><div><strong>${esc(x.name)}</strong><small>${x.expires_at ? fmtDate(x.expires_at) : x.volume_gb ? x.volume_gb + " GB" : label("unlimited")}</small></div></div>
                  ${status(x.status)}
                </button>`,
              )
              .join("")
          : empty("noService")
      }`;
  }

  if (section === "wallet") {
    const canTopup = me.methods.some((m) => m !== "wallet");
    const presets = [50000, 100000, 200000, 500000].filter((n) => n >= me.min);
    return `<div class="ma-card" style="text-align:center;padding:22px 16px">
        <small class="muted">${label("balance")}</small>
        <div style="font-size:28px;font-weight:900;margin:6px 0">${money(me.user.balance)}</div>
        <small class="muted">${label("topupHint")}</small>
      </div>
      ${
        canTopup
          ? `<div class="ma-card">
              <div class="ma-eyebrow" style="margin-top:0">${label("topupPresets")}</div>
              <div class="preset-chips">${presets
                .map(
                  (amt) =>
                    `<button type="button" class="soft btn-sm" ${attr(() => paymentForm({ amount: amt }, {}))}>${money(amt)}</button>`,
                )
                .join("")}</div>
              ${form(input("amount", "amount", me.min, "number", true, 'min="' + me.min + '"'), (d) => paymentForm({ amount: Number(d.amount) }, {}), "topup", "ma-btn-grad")}
            </div>`
          : `<div class="ma-card">${empty("topupUnavailable")}</div>`
      }
      <div class="ma-eyebrow">${label("transactions")}</div>
      <div class="ma-card">${
        me.transactions.length
          ? me.transactions
              .map(
                (x) => `<div class="row">
                  <div><strong>${x.amount >= 0 ? "🟢" : "🔴"} ${label(x.kind)}</strong><small>${fmtDate(x.created_at, true)}</small></div>
                  <b class="mono ltr" style="color:${x.amount >= 0 ? "var(--emerald)" : "var(--rose)"}">${x.amount >= 0 ? "+" : ""}${Number(x.amount).toLocaleString(code)}</b>
                </div>`,
              )
              .join("")
          : empty()
      }</div>`;
  }

  if (section === "orders") {
    const tabs = ["", "pending", "review", "fulfilled", "rejected"];
    const filtered = me.orders.filter((o) => !filter || o.status === filter);
    return `<div class="seg-tabs">${tabs
      .map(
        (s) =>
          `<button type="button" class="${filter === s ? "active" : ""}" ${attr(() => {
            filter = s;
            renderMini();
          })}>${label(s || "filterAll")}</button>`,
      )
      .join("")}</div>
      ${
        filtered.length
          ? filtered
              .map(
                (o) => `<div class="ma-card">
                  <div class="line"><strong>${esc(o.plan_name || label(o.kind))}</strong>${status(o.status)}</div>
                  <div class="line" style="margin:6px 0;font-size:12.5px"><span class="muted mono ltr">${esc(o.id)}</span><b>${money(o.amount)}</b></div>
                  <div class="line"><small class="muted">${fmtDate(o.created_at, true)} · ${label(o.method)}</small><div class="actions">
                    ${o.status === "pending" && o.checkout_url ? link("pay", o.checkout_url, "button btn-sm") : ""}
                    ${o.status === "pending" && o.method === "card" ? btn("sendReceipt", () => receiptForm({ ...o, ...(me.card || {}) }), "primary-soft btn-sm") : ""}
                    ${o.sub_token ? link("viewService", (me.subscription_base || me.base) + "/s/" + (o.portal_alias || o.sub_token + "?view=page"), "button soft btn-sm") : ""}
                  </div></div>
                </div>`,
              )
              .join("")
          : empty()
      }`;
  }

  if (section === "support") {
    return `<div class="ma-card"><p>${esc(me.contact || (code === "fa" ? "تیکت جدید ثبت کنید یا مکالمات قبلی را ببینید." : "Create a ticket or view your conversations."))}</p></div>
      ${
        me.tickets.length
          ? me.tickets
              .map(
                (x) => `<button type="button" class="ma-list-row" ${attr(() => thread(x))}>
                  <div class="ml-start"><span class="ml-ico">🎫</span><div><strong>#${x.id}</strong><small>${esc((x.last_body || "").slice(0, 60))}</small></div></div>
                  ${status(x.status)}
                </button>`,
              )
              .join("")
          : ""
      }
      ${
        me.support
          ? `<div class="ma-card">${form(input("body", "newTicket", "", "textarea", true), async (d) => {
              await api("tickets", d);
              await renderMini();
              notice("saved");
            }, "send", "ma-btn-grad")}</div>`
          : ""
      }`;
  }

  // Profile Tab
  const activeCount = me.services.filter((s) => ["active", "pending_ip"].includes(s.status)).length;
  const currentTheme = localStorage.getItem("mini-theme") || me.theme || "clean-light";
  return `<div class="ma-card profile-hero">
      <div class="profile-avatar">${esc((me.user.name || "U").slice(0, 1).toUpperCase())}</div>
      <h2 style="font-size:19px;font-weight:850">${esc(me.user.name)}</h2>
      <button type="button" class="profile-id-pill" data-copy-text="${me.user.telegram_id}">ID: ${me.user.telegram_id} ${icon("copy")}</button>
      <div class="profile-stats">
        <div class="profile-stat"><small>${label("activeServicesCount")}</small><b>${activeCount}</b></div>
        <div class="profile-stat"><small>${label("ordersCount")}</small><b>${me.orders.length}</b></div>
      </div>
    </div>
    <div class="ma-card">
      <strong style="font-size:13.5px">${label("changeTheme")}</strong>
      <div class="theme-swatches">${MINI_THEMES.map(
        (th) =>
          `<button type="button" class="theme-pill${currentTheme === th ? " active" : ""}" ${attr(() => {
            localStorage.setItem("mini-theme", th);
            renderMini();
          })}>${label(th)}</button>`,
      ).join("")}</div>
    </div>
    <div class="ma-eyebrow">${label("quickAccess")}</div>
    ${[
      ["services", "🛡️", "services"],
      ...(me.wallet ? [["wallet", "👛", "wallet"]] : []),
      ["orders", "🧾", "orders"],
      ...(me.trialEnabled && !me.trialUsed ? [["trial", "🧪", "trial"]] : []),
      ["support", "📞", "support"],
    ]
      .map(
        ([k, ico, lbl]) => `<button type="button" class="ma-list-row" ${attr(() => go(k))}>
          <div class="ml-start"><span class="ml-ico">${ico}</span><strong>${label(lbl)}</strong></div>
          <span class="ma-chev">‹</span>
        </button>`,
      )
      .join("")}`;
}

function openMiniService(id) {
  selectedServiceId = id;
  section = "services";
  return renderMini();
}

function receiptForm(o) {
  const num = o.card_number || fmtCard(o.card || "");
  const raw = o.card_raw || String(num).replace(/\D/g, "");
  const bank = o.card_bank || "";
  const holder = o.card_holder || "";
  const rial = o.amount * 10;
  const bankCardHtml = `<div class="bank-card">
      <div class="bank-card-top"><span>${esc(bank || "BANK CARD")}</span><div class="bank-chip"></div></div>
      <div class="bank-num">${esc(num || "—")}</div>
      <div class="bank-foot"><span>${esc(holder)}</span><b>${money(o.amount)}</b></div>
    </div>
    <div class="copy-chips">
      ${raw ? `<button type="button" class="soft btn-sm" data-copy-text="${esc(raw)}">📋 ${label("copyCard")}</button>` : ""}
      <button type="button" class="soft btn-sm" data-copy-text="${o.amount}">📋 ${label("copyToman")}</button>
      <button type="button" class="soft btn-sm" data-copy-text="${rial}">📋 ${label("copyRial")}</button>
    </div>`;
  show(
    "card",
    bankCardHtml +
      (o.card_note ? `<p class="muted" style="margin-bottom:10px">${esc(o.card_note)}</p>` : "") +
      form(
        `<div class="dropzone" id="rcZone"><input type="file" name="photo" accept="image/*"><span>📸</span><strong class="dz-name">${label("chooseFile")}</strong><img class="dropzone-preview" id="rcPreview" hidden alt=""></div>` +
          input("text", "textReceipt", "", "textarea"),
        async (d, f) => {
          const photo = f.elements.photo?.files?.[0];
          if (photo) {
            const fd = new FormData();
            fd.append("id", o.id);
            fd.append("text", d.text || "");
            fd.append("photo", photo);
            await api("receipt", fd);
          } else {
            if (!d.text?.trim()) throw new Error("invalid");
            await api("receipt", { id: o.id, text: d.text });
          }
          modal.close();
          await go("orders");
          notice("review");
        },
        "sendReceipt",
        "ma-btn-grad",
      ),
  );
  const fileInp = modal.querySelector('input[type="file"]');
  const preview = modal.querySelector("#rcPreview");
  const nameEl = modal.querySelector(".dz-name");
  fileInp?.addEventListener("change", () => {
    const file = fileInp.files?.[0];
    if (!file) return;
    if (nameEl) nameEl.textContent = file.name;
    if (preview) {
      preview.src = URL.createObjectURL(file);
      preview.hidden = false;
    }
  });
}

function paymentForm(intent, product) {
  const methods = me.methods.filter((m) => !intent.amount || m !== "wallet");
  if (!methods.length && !product.trial)
    return show("pay", empty(intent.amount ? "topupUnavailable" : "paymentUnavailable"));
  const requestKey = key();
  const due = product.trial ? 0 : (intent.amount ?? product.price ?? 0);
  const insufficient = due > 0 && me.user.balance < due && methods.includes("wallet");
  let html = `<div class="ma-card" style="background:var(--surface-2);box-shadow:none;margin-bottom:10px">
    <div class="line"><strong>${esc(product.name || t.topup)}</strong><b>${product.trial ? label("free") : money(due)}</b></div>
    ${me.wallet ? `<small class="muted" style="display:block;margin-top:4px">${label("walletPreview")}: ${money(me.user.balance)}</small>` : ""}
    ${insufficient ? `<small style="color:var(--amber);display:block;margin-top:4px">⚠️ ${label("insufficientBalance")}</small>` : ""}
  </div>`;
  if (intent.subscription)
    html += select("mode", "renew", ["incremental", "full", "carry"]);
  if (!intent.amount && !product.trial) html += input("discount", "discount");
  if (product.trial) {
    html += `<p class="muted">${label("trialOnce")}</p>`;
  } else {
    const iconsMap = { wallet: "👛", card: "💳", gateway: "🌐" };
    html += `<div class="method-grid">${methods
      .map(
        (m, i) =>
          `<label class="method-opt"><input type="radio" name="method" value="${m}" ${i === 0 ? "checked" : ""}><span>${iconsMap[m] || ""} ${label(m)}</span></label>`,
      )
      .join("")}</div>`;
  }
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
            `<p style="margin:10px 0">${esc(o.id)} · ${money(o.amount)}</p><div class="actions">${o.url ? link("subscription", o.url + "?view=page", "button ma-btn-grad") : o.checkout_url ? link("pay", o.checkout_url, "button ma-btn-grad") : ""}</div>`,
        );
      },
      "pay",
      "ma-btn-grad",
    ),
  );
}

boot().catch((err) => {
  app.innerHTML = empty(err.message);
});
