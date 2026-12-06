// Admin: "What guests see". Looks a guest up through the same guest API and renders
// the suggestions and seat card with seat-view.js, exactly as the seat page does.
// Uses $, call from admin.html; Schedule from admin-functions.js; SeatView.
"use strict";

const Preview = (() => {
  const input = $("pv-name"), list = $("pv-list"), card = $("pv-card"), msg = $("pv-msg");
  const fnSel = $("pv-fn");
  card.append(SeatView.card());

  let token = "", items = [], active = -1, timer, ctrl, seq = 0;

  /** The guest token, from the guest link (same access a guest's phone has). */
  async function guestToken(fresh = false) {
    if (token && !fresh) return token;
    const j = await call("GET", "stats");
    token = j?.guest_url ? new URL(j.guest_url).searchParams.get("token") ?? "" : "";
    return token;
  }

  async function guestApi(path, retry = true) {
    const t = await guestToken();
    if (!t) { msg.textContent = "Upload a seating list first."; return null; }
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`/api/${path}${sep}e=${encodeURIComponent(Admin.event)}`,
      { headers: { "x-guest-token": t }, signal: ctrl?.signal });
    if (res.status === 403 && retry) { await guestToken(true); return guestApi(path, false); }  // token was rotated
    return res.ok ? res.json() : null;
  }

  function setFunctions(fns) {
    const seated = fns.filter((f) => f.seating);
    const keep = fnSel.value;
    fnSel.replaceChildren(new Option("Main list", "0"), ...seated.map((f) => new Option(f.name, String(f.id))));
    if ([...fnSel.options].some((o) => o.value === keep)) fnSel.value = keep;
    $("pv-fn-wrap").hidden = !seated.length;
  }

  function close() {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
  }

  function setActive(i) {
    const opts = list.querySelectorAll('[role="option"]');
    if (!opts.length) return;
    active = (i + opts.length) % opts.length;
    opts.forEach((o, j) => o.setAttribute("aria-selected", String(j === active)));
    input.setAttribute("aria-activedescendant", opts[active].id);
    opts[active].scrollIntoView({ block: "nearest" });
  }

  async function search() {
    const q = input.value.trim();
    const mine = ++seq;
    ctrl?.abort(); ctrl = new AbortController();
    if (q.replace(/\s/g, "").length < 2) { items = []; list.replaceChildren(); close(); msg.textContent = ""; return; }
    try {
      const j = await guestApi(`search?q=${encodeURIComponent(q)}&f=${fnSel.value || 0}`);
      if (mine !== seq || !j) return;
      items = j.results ?? [];
      list.replaceChildren(...items.map((g, i) => SeatView.option(g, q, i, "pv-opt")));
      list.hidden = !items.length;
      input.setAttribute("aria-expanded", String(!!items.length));
      active = -1;
      msg.textContent = items.length ? "" : "No match. A guest would see “We can't find that name.”";
    } catch (err) { if (err.name !== "AbortError") msg.textContent = "Couldn't search right now."; }
  }

  async function pick(i) {
    const g = items[i];
    if (!g) return;
    close();
    ctrl = null;
    const full = await guestApi(`guest/${g.id}`).catch(() => null);
    if (!full) { msg.textContent = "Couldn't load that guest."; return; }
    SeatView.fill(card, full);
    card.hidden = false;
    msg.textContent = "";
  }

  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 150); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (list.hidden && items.length) list.hidden = false; setActive(active + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(active - 1); }
    else if (e.key === "Enter") { e.preventDefault(); pick(active >= 0 ? active : items.length === 1 ? 0 : -1); }
    else if (e.key === "Escape") close();
  });
  list.addEventListener("click", (e) => { const li = e.target.closest('[role="option"]'); if (li) pick(Number(li.dataset.index)); });
  fnSel.addEventListener("change", () => { card.hidden = true; search(); });

  Schedule.onChange(setFunctions);
  document.addEventListener("admin:event", () => {
    token = ""; items = []; input.value = ""; list.replaceChildren(); close(); card.hidden = true; msg.textContent = "";
  });
  // A new list or a new guest token: look it up again next time
  for (const id of ["f", "rotate"]) $(id).addEventListener(id === "f" ? "submit" : "click", () => { token = ""; card.hidden = true; });

  return { setFunctions };
})();
