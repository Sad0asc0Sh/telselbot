const labels = JSON.parse(document.body.dataset.labels);
function toast(s) {
  const o = document.querySelector("output");
  o.textContent = s;
  o.hidden = false;
  setTimeout(() => (o.hidden = true), 4000);
}
document.querySelector("select").onchange = (e) =>
  (location.search = "?view=page&lang=" + e.target.value);
document.addEventListener("click", async (e) => {
  const button = e.target.closest("[data-copy],[data-qr]");
  if (!button) return;
  const value = button.parentElement.querySelector("code").textContent;
  try {
    if (button.hasAttribute("data-copy")) {
      await navigator.clipboard.writeText(value);
      toast(labels.copied);
    } else {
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
    }
  } catch {
    toast(labels.error);
  }
});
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
