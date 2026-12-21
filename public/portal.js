const handoffForm = document.querySelector("#telegram-handoff");
if (handoffForm) {
  let handoffPending = false;
  let handoffOpeningLabel;
  let originalHandoffLabel = "";
  handoffForm.addEventListener("submit", (event) => {
    if (handoffPending) { event.preventDefault(); return; }
    handoffPending = true;
    event.submitter?.setAttribute("aria-busy", "true");
    handoffOpeningLabel = event.submitter?.querySelector("span");
    if (handoffOpeningLabel) {
      originalHandoffLabel = handoffOpeningLabel.textContent;
      handoffOpeningLabel.textContent = document.documentElement.lang === "fa"
        ? "در حال ارسال درخواست به تلگرام…" : "Sending request to Telegram…";
    }
  });
  addEventListener("pageshow", () => {
    handoffPending = false;
    if (handoffOpeningLabel) handoffOpeningLabel.textContent = originalHandoffLabel;
    document.querySelectorAll('[form="telegram-handoff"][aria-busy]').forEach(
      (button) => button.removeAttribute("aria-busy"),
    );
  });
}

const pair = document.querySelector("#portal-pair");
if (pair) {
  const status = pair.querySelector("#pair-status");
  const payload = new URLSearchParams({
    mode: "pair-poll", challenge: pair.dataset.challenge, proof: pair.dataset.browserSecret,
  });
  pair.removeAttribute("data-browser-secret");
  const deadline = Date.now() + 5 * 60_000;
  const expire = () => { status.textContent = "درخواست معتبر نیست یا منقضی شد. دوباره شروع کنید."; };
  const poll = async () => {
    if (Date.now() >= deadline) return expire();
    try {
      const response = await fetch(pair.dataset.action, {
        method: "POST", body: payload, credentials: "same-origin",
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
      });
      if (response.status === 200) {
        const result = await response.json();
        if (result.state === "ready") { location.replace(pair.dataset.done); return; }
      }
      if (response.status === 410 || response.status === 403) return expire();
    } catch { /* Retry intermittent connectivity until the request expires. */ }
    setTimeout(poll, document.hidden ? 7000 : 2500);
  };
  setTimeout(poll, 1500);
}

document.querySelector("[data-pair-start]")?.addEventListener("submit", (event) => {
  const submit = event.currentTarget.querySelector("button[type=submit]");
  if (submit.disabled) { event.preventDefault(); return; }
  submit.disabled = true;
});

const labels = JSON.parse(document.body.dataset.labels || "{}");
const out = document.querySelector("output");
let toastTimer;

function toast(s) {
  if (!out) return;
  clearTimeout(toastTimer);
  out.textContent = s;
  out.hidden = false;
  toastTimer = setTimeout(() => (out.hidden = true), 3200);
}

// Apply circular conic-gradient progress ring with Clivpn brand sweep (CSP-safe)
document.querySelectorAll(".progress-circle[data-pct]").forEach((ring) => {
  const pct = Math.max(0, Math.min(100, Number(ring.dataset.pct || 0)));
  const color = ring.dataset.color || "brand";
  if (color === "brand") {
    const mid = (pct * 0.52).toFixed(1);
    ring.style.background = `conic-gradient(#00B4FF 0%, #2563EB ${mid}%, #7C3AED ${pct}%, var(--ring-track) ${pct}% 100%)`;
  } else {
    ring.style.background = `conic-gradient(${color} 0% ${pct}%, var(--ring-track) ${pct}% 100%)`;
  }
});

// Theme toggle (persisted + syncs kinetic canvas palette)
const themeMeta = document.querySelector('meta[name="theme-color"]');
const applyTheme = (theme) => {
  document.documentElement.dataset.theme = theme;
  if (themeMeta) {
    themeMeta.setAttribute("content", theme === "light" ? "#f2f6fc" : "#060911");
  }
  window.SUB_BG_SYNC?.();
};
const savedTheme = localStorage.getItem("sub-theme");
if (savedTheme === "light" || savedTheme === "dark") {
  applyTheme(savedTheme);
}
document.querySelector("#themeBtn")?.addEventListener("click", () => {
  const next =
    document.documentElement.dataset.theme === "light" ? "dark" : "light";
  localStorage.setItem("sub-theme", next);
  applyTheme(next);
});

// Language dropdown
const langBtn = document.querySelector("#langBtn");
const langMenu = document.querySelector("#langMenu");
const setLangMenu = (open) => {
  if (!langMenu || !langBtn) return;
  langMenu.classList.toggle("show", open);
  langBtn.setAttribute("aria-expanded", String(open));
};
langBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  setLangMenu(!langMenu?.classList.contains("show"));
});
document.addEventListener("click", (e) => {
  if (!e.target.closest?.(".lang-container")) setLangMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setLangMenu(false);
});

// Swap broken custom logo URLs (e.g. blocked origin behind reverse proxy)
document.querySelectorAll("img[data-fallback]").forEach((img) => {
  const swap = () => {
    const next = img.dataset.fallback;
    if (!next) return;
    img.removeAttribute("data-fallback");
    img.src = next;
  };
  if (img.complete && img.naturalWidth === 0) swap();
  else img.addEventListener("error", swap, { once: true });
});

const subQrTpl = document.querySelector("#subQrTemplate[data-qr-val]");
const bundledQrSvg = (value) =>
  subQrTpl && subQrTpl.dataset.qrVal === value ? subQrTpl.innerHTML : "";

async function makeQrSvg(value, cellSize = 5) {
  const embedded = bundledQrSvg(value);
  if (embedded) return embedded;
  const { default: qr } = await import("/qr.js");
  qr.stringToBytes = (s) => Array.from(new TextEncoder().encode(s));
  const q = qr(0, "M");
  q.addData(value);
  q.make();
  return q.createSvgTag({ cellSize, scalable: true });
}

// Render desktop inline QR card automatically (3x-ui SubLinksTab pattern)
const inlineQr = document.querySelector("#inlineSubQr[data-qr-val]");
if (inlineQr) {
  makeQrSvg(inlineQr.dataset.qrVal || "", 4)
    .then((svg) => {
      inlineQr.innerHTML = svg;
    })
    .catch(() => {
      inlineQr.textContent = "QR";
    });
}

async function copyText(text, btn) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand("copy");
      ta.remove();
      if (!copied) return false;
    }
    if (btn) {
      const prev = btn.innerHTML;
      btn.classList.add("copied");
      if (!btn.classList.contains("icon-only")) {
        const labelNode = btn.querySelector(".action-label");
        if (labelNode)
          labelNode.textContent = labels.copiedShort || labels.copied || "OK";
        else
          btn.textContent =
            "✓ " + (labels.copiedShort || labels.copied || "OK");
      }
      setTimeout(() => {
        btn.innerHTML = prev;
        btn.classList.remove("copied");
      }, 1600);
    }
    return true;
  } catch {
    toast(labels.error || "Error");
    return false;
  }
}

async function openQr(value) {
  try {
    const svg = await makeQrSvg(value, 5);
    const holder = document.querySelector("#qr");
    if (holder) holder.innerHTML = svg;
    const cap = document.querySelector("#qrCaption");
    if (cap) cap.textContent = value;
    document.querySelector("dialog")?.showModal();
  } catch {
    toast(labels.error || "Error");
  }
}

// Copy subscription link action card (mobile)
document.querySelector("#btnCopySub")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (await copyText(btn.dataset.subUrl || location.href, btn)) {
    toast(labels.copied || "Copied");
  }
});

// Toggle expandable configs list (mobile)
document.querySelector("#btnToggleCfg")?.addEventListener("click", () => {
  document.querySelector("#cfgDropdown")?.classList.toggle("show");
});

// Click delegation: mobile bottom nav, desktop tabs, OS tabs, copy, copy-all, QR
document.addEventListener("click", async (e) => {
  const deskTab = e.target.closest("[data-desk-tab]");
  if (deskTab && deskTab.classList.contains("desk-tab")) {
    const target = deskTab.dataset.deskTab;
    document.body.dataset.deskTab = target;
    document.querySelectorAll(".desk-tab").forEach((t) =>
      t.classList.toggle("active", t === deskTab),
    );
    return;
  }

  const nav = e.target.closest("[data-screen]");
  if (nav) {
    const target = nav.dataset.screen;
    document.body.dataset.mobScreen = target;
    document.querySelectorAll(".app-screen").forEach((scr) =>
      scr.classList.toggle("active-screen", scr.id === "screen-" + target),
    );
    document.querySelectorAll(".nav-item").forEach((it) =>
      it.classList.toggle("active", it === nav),
    );
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }

  const goDns = e.target.closest("[data-go-dns]");
  if (goDns) {
    if (window.matchMedia("(min-width: 768px)").matches) {
      document.body.dataset.deskTab = "dns";
      document.querySelectorAll(".desk-tab").forEach((t) =>
        t.classList.toggle("active", t.dataset.deskTab === "dns"),
      );
    } else {
      document.body.dataset.mobScreen = "dns";
      document.querySelectorAll(".app-screen").forEach((scr) =>
        scr.classList.toggle("active-screen", scr.id === "screen-dns"),
      );
      document.querySelectorAll(".nav-item").forEach((it) =>
        it.classList.toggle("active", it.dataset.screen === "dns"),
      );
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }

  const osTab = e.target.closest("[data-os-tab]");
  if (osTab) {
    const os = osTab.dataset.osTab;
    document.querySelectorAll("[data-os-tab]").forEach((t) =>
      t.classList.toggle("active-tab", t === osTab),
    );
    document.querySelectorAll("[data-os-panel]").forEach((p) => {
      p.hidden = p.dataset.osPanel !== os;
    });
    return;
  }

  const qrBtn = e.target.closest("[data-qr-val]");
  if (qrBtn) {
    await openQr(qrBtn.dataset.qrVal || "");
    return;
  }

  const copyAll = e.target.closest("[data-copy-all]");
  if (copyAll) {
    if (await copyText(copyAll.dataset.copyAll || "", copyAll)) {
      toast(labels.allCopied || labels.copied);
    }
    return;
  }

  const copyBtn = e.target.closest("[data-copy-val]");
  if (copyBtn) {
    if (await copyText(copyBtn.dataset.copyVal || "", copyBtn)) {
      toast(labels.copied || "Copied");
    }
  }
});

// Close QR dialog on backdrop click
document.querySelector("dialog")?.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

// Native Smart DNS IP activation forms
for (const form of document.querySelectorAll("form[data-link]"))
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = form.querySelector("button[type=submit]");
    const prev = button.innerHTML;
    button.disabled = true;
    button.textContent = "…";
    try {
      const r = await fetch(
        location.pathname.replace(/^\/sub\/smart\//, "/s/") + "/dns-ip",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": document.querySelector("[name=csrf]").content,
          },
          body: JSON.stringify({
            link_id: Number(form.dataset.link),
            hours: Number(form.elements.hours.value),
            ip: form.elements.ip?.value.trim(),
          }),
        },
      );
      if (!r.ok) throw new Error((await r.json()).error);
      location.reload();
    } catch (err) {
      toast(labels[err.message] || labels.error);
      button.innerHTML = prev;
      button.disabled = false;
    }
  };
