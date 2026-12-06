// Admin: the event's name and who's hosting (shown on every guest page via event-info.js).
// Uses $, call from admin.html.
"use strict";

(() => {
  const form = $("det-form"), status = $("det-status");

  async function load() {
    status.textContent = "";
    const j = await call("GET", "details");
    if (!j) return;
    $("det-name").value = j.title ?? "";
    $("det-hosts").value = j.hosts ?? "";
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const j = await call("PUT", "details", { title: $("det-name").value, hosts: $("det-hosts").value });
    if (!j) return;
    $("det-name").value = j.title ?? "";
    $("det-hosts").value = j.hosts ?? "";
    status.textContent = "Saved. Guests see it next time a page opens.";
    document.title = `${j.title} · Admin`;
    const opt = [...$("event-pick").options].find((o) => o.value === Admin.event);
    if (opt) opt.text = `${j.title} (${Admin.event})`;
  });

  document.addEventListener("admin:event", load);
})();
