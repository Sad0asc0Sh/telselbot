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

// Apply circular conic-gradient progress ring (CSP-safe)
document.querySelectorAll(".progress-circle[data-pct]").forEach((ring) => {
  const pct = Math.max(0, Math.min(100, Number(ring.dataset.pct || 0)));
  const color = ring.dataset.color || "#2DD4BF";
  ring.style.background = `conic-gradient(${color} 0% ${pct}%, rgba(255, 255, 255, 0.08) ${pct}% 100%)`;
});

// Theme toggle (persisted)
const savedTheme = localStorage.getItem("sub-theme");
if (savedTheme === "light" || savedTheme === "dark") {
  document.documentElement.dataset.theme = savedTheme;
}
document.querySelector("#themeBtn")?.addEventListener("click", () => {
  const next =
    document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("sub-theme", next);
});

// Language dropdown
const langBtn = document.querySelector("#langBtn");
const langMenu = document.querySelector("#langMenu");
langBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  langMenu?.classList.toggle("show");
});
document.addEventListener("click", () => langMenu?.classList.remove("show"));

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
      document.execCommand("copy");
      ta.remove();
    }
    if (navigator.vibrate) navigator.vibrate(20);
    if (btn) {
      const prev = btn.innerHTML;
      btn.classList.add("copied");
      const labelNode = btn.querySelector(".action-label");
      if (labelNode) labelNode.textContent = labels.copiedShort || labels.copied || "OK";
      else btn.textContent = "✓ " + (labels.copiedShort || labels.copied || "OK");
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
    const { default: qr } = await import("/qr.js");
    qr.stringToBytes = (s) => Array.from(new TextEncoder().encode(s));
    const q = qr(0, "M");
    q.addData(value);
    q.make();
    document.querySelector("#qr").innerHTML = q.createSvgTag({
      cellSize: 5,
      scalable: true,
    });
    const cap = document.querySelector("#qrCaption");
    if (cap) cap.textContent = value;
    document.querySelector("dialog").showModal();
  } catch {
    toast(labels.error || "Error");
  }
}

// Copy subscription link action card
document.querySelector("#btnCopySub")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (await copyText(btn.dataset.subUrl || location.href, btn)) {
    toast(labels.copied || "Copied");
  }
});

// Toggle expandable configs list
document.querySelector("#btnToggleCfg")?.addEventListener("click", () => {
  document.querySelector("#cfgDropdown")?.classList.toggle("show");
});

// Click delegation: bottom nav, OS tabs, copy, copy-all, QR
document.addEventListener("click", async (e) => {
  const nav = e.target.closest("[data-screen]");
  if (nav) {
    const target = nav.dataset.screen;
    document.querySelectorAll(".app-screen").forEach((scr) =>
      scr.classList.toggle("active-screen", scr.id === "screen-" + target),
    );
    document.querySelectorAll(".nav-item").forEach((it) =>
      it.classList.toggle("active", it === nav),
    );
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
