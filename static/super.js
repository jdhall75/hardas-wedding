// The owner's settings page (/super). Edits the planning timeline for every event: the ideal days
// before the event for each step, the short-notice cutoff, the printers, and how long they take.
//
// The rules live in /shared/timeline.js and are the SAME ones the server applies when you save:
// this page checks your edits with cleanTimelineConfig() as you type, and the "Try it" plan is
// built with timelineFor(), so what you see here is exactly what a host will get.
//
// The owner's token is kept in memory only. A refresh asks for it again.
import { timelineFor, cleanTimelineConfig, STEP_LABELS, vendorDays, styleDays } from "/shared/timeline.js";

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === "text") e.textContent = v; else e.setAttribute(k, v); }
  e.append(...kids);
  return e;
};

let token = "";
let saved = null;       // what the server has
let draft = null;       // what's on this page
let lastGood = null;    // the last draft that passed validation (the preview keeps using it while you fix a typo)

/** Talks to /api/super/*. Returns {ok, status, data}. */
async function api(method, path, body) {
  const res = await fetch(`/api/super/${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

const clone = (o) => JSON.parse(JSON.stringify(o));
const say = (text, bad = false) => { $("msg").textContent = text; $("msg").className = "msg" + (bad ? " bad" : ""); };

// ---- reading and writing the draft by path, e.g. "types.wedding.rsvp.before" ----
function setPath(obj, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  keys.reduce((o, k) => o[k], obj)[last] = value;
}
const num = (input) => (input.value.trim() === "" ? NaN : Number(input.value));

/** A number input bound to a place in the draft. */
function field(path, value, min, max, label) {
  const i = el("input", { type: "number", min, max, step: 1, inputmode: "numeric", "aria-label": label });
  i.value = value;
  i.addEventListener("input", () => { setPath(draft, path, num(i)); changed(); });
  return i;
}

// ---- sign in ----
$("signin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  token = $("token").value.trim();
  $("signin-msg").textContent = "";
  const r = await api("GET", "timeline");
  if (!r.ok) {
    token = "";
    $("signin-msg").textContent = r.status === 429 ? "Too many tries. Wait a few minutes." : r.status === 503 ? "The owner token isn't set up on this server yet." : "That token isn't right.";
    return;
  }
  $("token").value = "";
  $("signin").hidden = true; $("app").hidden = false; $("bar").hidden = false;
  load(r.data);
});

function load(data) {
  saved = data.config;
  draft = clone(saved);
  lastGood = clone(saved);
  build();
  changed();
}

// ---- building the form (once per load) ----
const STEP_ORDER = ["std", "invite", "remind1", "rsvp", "remind2", "headcount", "seating"];

function build() {
  // Event types: a collapsible table per type
  $("types").replaceChildren(...Object.entries(draft.types).map(([id, t]) => {
    const body = el("div");
    const rows = el("tbody");
    for (const step of STEP_ORDER.filter((s) => t[s])) {
      const s = t[step];
      rows.append(el("tr", {},
        el("td", { text: STEP_LABELS[step] }),
        el("td", { class: "num" }, field(`types.${id}.${step}.before`, s.before, 1, 730, `${t.name}: ${STEP_LABELS[step]}, ideal days before`)),
        el("td", { class: "num" }, s.min != null ? field(`types.${id}.${step}.min`, s.min, 0, 365, `${t.name}: ${STEP_LABELS[step]}, closest days before`) : el("span", { class: "hint", text: "n/a" })),
      ));
    }
    body.append(el("table", {}, el("thead", {}, el("tr", {}, el("th", { text: "Step" }), el("th", { class: "num", text: "Ideal" }), el("th", { class: "num", text: "Closest" }))), rows));
    const th = el("table", {}, el("thead", {}, el("tr", {}, el("th", { text: "Thank-yous, days after the event" }), el("th", { class: "num", text: "Aim for" }), el("th", { class: "num", text: "Latest" }))),
      el("tbody", {}, el("tr", {}, el("td", { text: "Send thank-yous" }),
        el("td", { class: "num" }, field(`types.${id}.thanks.target`, t.thanks.target, 0, 365, `${t.name}: thank-yous, aim for days after`)),
        el("td", { class: "num" }, field(`types.${id}.thanks.deadline`, t.thanks.deadline, 1, 730, `${t.name}: thank-yous, latest days after`)))));
    body.append(th);
    if (t.confidence !== "high") body.append(el("p", { class: "hint", text: `The research behind these numbers is ${t.confidence}: ${t.confidence === "low" ? "borrowed from general party etiquette." : "partly borrowed from similar events."}` }));
    const d = el("details", { class: "type" }, el("summary", {}, t.name, el("span", { class: "badge", text: `${t.confidence} confidence` })), body);
    return d;
  }));

  // The three global numbers
  for (const [id, key] of [["g-short", "shortNoticeDays"], ["g-addr", "addressDays"], ["g-mail", "minPrintedMailDays"]]) {
    $(id).value = draft[key];
    $(id).oninput = () => { draft[key] = num($(id)); changed(); };
  }
  buildVendors();
  buildStyles();
  // "Try it" pickers
  $("try-type").replaceChildren(...Object.entries(draft.types).map(([id, t]) => el("option", { value: id, text: t.name })));
  const today = new Date().toLocaleDateString("en-CA");
  $("try-today").value = today;
  const d = new Date(); d.setDate(d.getDate() + 120);
  $("try-date").value = d.toLocaleDateString("en-CA");
  for (const id of ["try-type", "try-date", "try-today", "try-medium", "try-style"]) $(id).oninput = preview;
}

function buildVendors() {
  const rows = draft.vendors.map((v, i) => {
    const total = el("td", { class: "num", text: String(vendorDays(v)) });
    const upd = () => { total.textContent = String(vendorDays(v)); refreshStyleTotals(); };
    const mk = (k, label) => {
      const inp = field(`vendors.${i}.${k}`, v[k], 0, 120, `${v.name}: ${label}`);
      inp.addEventListener("input", upd);
      return el("td", { class: "num" }, inp);
    };
    const name = el("input", { type: "text", maxlength: 60, "aria-label": `Printer ${i + 1} name`, style: "width:100%" });
    name.value = v.name;
    name.addEventListener("input", () => { v.name = name.value; changed(); });
    name.addEventListener("change", buildStyles);        // the printer pickers in the styles table show the new name
    const usedBy = draft.styles.filter((x) => x.vendor === v.id).map((x) => x.name);
    const rm = el("button", { type: "button", class: "ghost", text: "Remove", "aria-label": `Remove ${v.name}` });
    rm.disabled = draft.vendors.length === 1 || usedBy.length > 0;
    if (usedBy.length) rm.title = `Used by ${usedBy.join(", ")}. Move those styles to another printer first.`;
    rm.addEventListener("click", () => { draft.vendors.splice(i, 1); buildVendors(); buildStyles(); changed(); });
    return el("tr", {}, el("td", {}, name), mk("proofDays", "proofing days"), mk("productionDays", "printing days"), mk("shippingDays", "shipping days"), total, el("td", {}, rm));
  });
  $("vendors").replaceChildren(...rows);
}

/** Styles: what hosts pick. Each names the printer that makes it (hosts never see that). */
function buildStyles() {
  const rows = draft.styles.map((x, i) => {
    const total = el("td", { class: "num", "data-total": x.id, text: String(styleDays(draft, x)) });
    const pick = el("select", { "aria-label": `${x.name}: printer` },
      ...draft.vendors.map((v) => { const o = el("option", { value: v.id, text: v.name }); if (v.id === x.vendor) o.selected = true; return o; }));
    pick.addEventListener("change", () => { x.vendor = pick.value; buildVendors(); changed(); refreshStyleTotals(); });
    const name = el("input", { type: "text", maxlength: 60, "aria-label": `Style ${i + 1} name`, style: "width:100%" });
    name.value = x.name;
    name.addEventListener("input", () => { x.name = name.value; changed(); });
    const extra = field(`styles.${i}.extraDays`, x.extraDays, 0, 120, `${x.name}: extra days`);
    extra.addEventListener("input", refreshStyleTotals);
    const def = el("input", { type: "radio", name: "default-style", "aria-label": `${x.name} is the default style` });
    def.checked = draft.defaultStyle === x.id;
    def.addEventListener("change", () => { draft.defaultStyle = x.id; changed(); });
    const rm = el("button", { type: "button", class: "ghost", text: "Remove", "aria-label": `Remove ${x.name}` });
    rm.disabled = draft.styles.length === 1;
    rm.addEventListener("click", () => {
      draft.styles.splice(i, 1);
      if (draft.defaultStyle === x.id) draft.defaultStyle = draft.styles[0].id;
      buildStyles(); buildVendors(); changed();
    });
    return el("tr", {}, el("td", {}, name), el("td", {}, pick), el("td", { class: "num" }, extra), total, el("td", {}, def), el("td", {}, rm));
  });
  $("styles").replaceChildren(...rows);
}

/** Keep each style's total days right while a printer's or style's numbers are being typed. */
function refreshStyleTotals() {
  for (const x of draft.styles) { const c = document.querySelector(`[data-total="${x.id}"]`); if (c) c.textContent = String(styleDays(draft, x)); }
}

$("style-add").addEventListener("click", () => {
  if (draft.styles.length >= 50) return;
  let n = draft.styles.length + 1;
  while (draft.styles.some((x) => x.id === `style-${n}`)) n++;
  draft.styles.push({ id: `style-${n}`, name: `Style ${n}`, vendor: draft.vendors[0].id, extraDays: 0 });
  buildStyles(); buildVendors(); changed();
});

$("vendor-add").addEventListener("click", () => {
  if (draft.vendors.length >= 20) return;
  let n = draft.vendors.length + 1;
  while (draft.vendors.some((v) => v.id === `printer-${n}`)) n++;
  draft.vendors.push({ id: `printer-${n}`, name: `Printer ${n}`, proofDays: 10, productionDays: 9, shippingDays: 5 });
  buildVendors(); buildStyles(); changed();
});

// ---- checking, the preview and the buttons: run after every edit ----
function changed() {
  const { config, error } = cleanTimelineConfig(draft);
  if (config) lastGood = config;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  $("save").disabled = !!error || !dirty;
  $("revert").disabled = !dirty;
  if (error) say(error, true);
  else say(dirty ? "You have unsaved changes." : "Saved. Plans use these settings.");
  syncStylePicker();
  preview();
}
window.addEventListener("beforeunload", (e) => { if (draft && JSON.stringify(draft) !== JSON.stringify(saved)) e.preventDefault(); });

function syncStylePicker() {
  const sel = $("try-style"), keep = sel.value;
  sel.replaceChildren(...lastGood.styles.map((x) => el("option", { value: x.id, text: `${x.name} (${styleDays(lastGood, x)} days)` })));
  sel.value = lastGood.styles.some((x) => x.id === keep) ? keep : lastGood.defaultStyle;
  sel.disabled = $("try-medium").value === "electronic";
}

const dayFmt = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const fmt = (iso) => dayFmt.format(new Date(`${iso}T00:00:00Z`));

/** "Try it": the plan a host would get from the settings on this page. */
function preview() {
  const type = $("try-type").value, date = $("try-date").value, today = $("try-today").value;
  $("try-style").disabled = $("try-medium").value === "electronic";
  if (!type || !date || !today) { $("try-head").textContent = "Pick an event date."; $("try-plan").replaceChildren(); $("try-notes").replaceChildren(); return; }
  const plan = timelineFor(type, date, today, { config: lastGood, medium: $("try-medium").value, style: $("try-style").value });
  const mode = { full: "Full plan", squeezed: "Squeezed to fit", short: "Short notice", past: "Event has passed" }[plan.mode];
  $("try-head").textContent = `${mode}. ${plan.leadDays} days to go.` + (plan.style ? ` Style: ${plan.style}${plan.vendor ? `, made by ${plan.vendor} (hosts don't see this)` : ""}.` : "");
  $("try-plan").replaceChildren(...plan.steps.map((s) => {
    const when = s.daysBefore == null ? "" : s.daysBefore > 0 ? `${s.daysBefore} days before` : s.daysBefore === 0 ? "event day" : `${-s.daysBefore} days after`;
    return el("li", {}, el("div", { class: "when" }, fmt(s.date), el("small", { text: when })), el("div", { text: s.label }), ...(s.note ? [el("div", { class: "note", text: s.note })] : []));
  }));
  $("try-notes").replaceChildren(...[...plan.notes, ...plan.dropped.map((d) => `Left out: ${d.label.toLowerCase()} (${d.why}).`)].map((n) => el("li", { text: n })));
}

// ---- buttons ----
$("save").addEventListener("click", async () => {
  $("save").disabled = true; say("Saving…");
  const r = await api("PUT", "timeline", draft);
  if (!r.ok) { say(r.data.error ?? `Couldn't save (${r.status}).`, true); changed(); return; }
  load(r.data);
});
$("revert").addEventListener("click", () => { draft = clone(saved); build(); changed(); });

// Reset is two taps: the first arms it, the second does it (it goes back to the built-in numbers)
let armTimer = 0;
$("reset").addEventListener("click", async () => {
  const b = $("reset");
  if (!b.classList.contains("armed")) {
    b.classList.add("armed"); b.textContent = "Tap again to reset everything";
    armTimer = setTimeout(() => { b.classList.remove("armed"); b.textContent = "Reset to built-in defaults"; }, 4000);
    return;
  }
  clearTimeout(armTimer);
  b.classList.remove("armed"); b.textContent = "Reset to built-in defaults";
  const r = await api("DELETE", "timeline");
  if (!r.ok) return say(r.data.error ?? "Couldn't reset.", true);
  load(r.data);
  say("Back to the built-in defaults.");
});
