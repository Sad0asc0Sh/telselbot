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
      const prev = btn.textContent;
      btn.textContent = "✓ " + (labels.copiedShort || labels.copied || "OK");
      btn.classList.add("copied");
      setTimeout(() => {
        btn.textContent = prev;
        btn.classList.remove("copied");
      }, 1300);
    }
    return true;
  } catch {
    toast(labels.error || "Error");
    return false;
  }
}

// Theme toggle (persisted in localStorage)
const savedTheme = localStorage.getItem("sp-theme");
if (
  savedTheme &&
  document.documentElement.dataset.style !== "cyberpunk" &&
  ["light", "dark"].includes(savedTheme)
) {
  document.documentElement.dataset.theme = savedTheme;
}
document.querySelector("#spThemeToggle")?.addEventListener("click", () => {
  const html = document.documentElement;
  const dark =
    html.dataset.theme === "dark" ||
    (html.dataset.theme === "auto" &&
      matchMedia("(prefers-color-scheme: dark)").matches);
  const next = dark ? "light" : "dark";
  html.dataset.theme = next;
  localStorage.setItem("sp-theme", next);
});

// Language switcher
const langSelect = document.querySelector("#spLang");
if (langSelect) {
  langSelect.onchange = (e) =>
    (location.search = "?view=page&lang=" + encodeURIComponent(e.target.value));
}

// Smooth count-up for hero GB figure
const bigEl = document.querySelector(".sp-big[data-countup]");
if (
  bigEl &&
  !matchMedia("(prefers-reduced-motion: reduce)").matches
) {
  const target = parseFloat(bigEl.dataset.countup || "0");
  if (target > 0) {
    const start = performance.now();
    const dur = 850;
    const lang = document.documentElement.lang || "fa";
    const step = (now) => {
      const p = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - p, 4);
      bigEl.textContent = Number((target * eased).toFixed(2)).toLocaleString(lang);
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

// OS app directory tabs
document.addEventListener("click", async (e) => {
  const tab = e.target.closest("[data-os-tab]");
  if (tab) {
    const os = tab.dataset.osTab;
    document.querySelectorAll("[data-os-tab]").forEach((t) =>
      t.classList.toggle("active", t === tab),
    );
    document.querySelectorAll("[data-os-panel]").forEach((p) => {
      p.hidden = p.dataset.osPanel !== os;
    });
    return;
  }

  const copyAll = e.target.closest("[data-copy-all]");
  if (copyAll) {
    e.preventDefault();
    e.stopPropagation();
    if (await copyText(copyAll.dataset.copyAll || "", copyAll))
      toast(labels.allCopied || labels.copied);
    return;
  }

  const shareBtn = e.target.closest("[data-share]");
  if (shareBtn) {
    const url = shareBtn.dataset.share;
    if (navigator.share) {
      await navigator.share({ url }).catch(() => undefined);
    } else if (await copyText(url, shareBtn)) {
      toast(labels.copied);
    }
    return;
  }

  const button = e.target.closest("[data-copy],[data-qr]");
  if (!button) return;
  const row = button.closest(".sp-copy-row");
  const value = row?.querySelector("code")?.textContent || "";
  if (button.hasAttribute("data-copy")) {
    if (await copyText(value, button)) toast(labels.copied);
  } else {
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
      document.querySelector("dialog").showModal();
    } catch {
      toast(labels.error);
    }
  }
});

// Mobile sticky bottom CTA dock via IntersectionObserver
const mainCta = document.querySelector(".sp-quick-actions .sp-cta");
const dock = document.querySelector(".sp-dock");
if (mainCta && dock && "IntersectionObserver" in window) {
  const io = new IntersectionObserver(
    ([entry]) => {
      dock.classList.toggle("visible", !entry.isIntersecting);
      dock.setAttribute("aria-hidden", String(entry.isIntersecting));
    },
    { threshold: 0.1 },
  );
  io.observe(mainCta);
}

// Smart DNS IP activation forms
for (const form of document.querySelectorAll("form[data-link]"))
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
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
      button.disabled = false;
    }
  };
