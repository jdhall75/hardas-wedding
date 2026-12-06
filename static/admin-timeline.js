// Admin: the event's planning timeline. The host says what kind of event it is, when it is, and
// how invitations go out (email, printed, or both, and in which style); the page shows when each
// step should happen, worked out by the same rules the server uses (static/shared/timeline.js).
//
// TimelineForm.mount() builds that form + plan once, and two places use it: the "Create an event"
// screen (admin-create.js) and the "Plan" section below. The styles hosts can pick are names only:
// the settings hosts receive (/api/timeline-config) never say who prints them.
// Uses $, call from admin.html.
"use strict";

const TimelineForm = (() => {
  let modules = null;      // the shared rules and wording, loaded once
  const load = () => (modules ??= (async () => {
    const [T, X, cfg] = await Promise.all([
      import("/shared/timeline.js"), import("/shared/timeline-text.js"),
      fetch("/api/timeline-config").then((r) => r.json()),
    ]);
    return { T, X, config: T.resolveConfig(cfg.config) };
  })());

  const el = (tag, attrs = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), attrs);
    n.append(...kids);
    return n;
  };
  /** Today in this browser's own calendar, "YYYY-MM-DD". */
  const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  /**
   * @param {HTMLElement} root   where to build the form and the plan
   * @param {{prefix: string, required?: boolean}} opts   prefix makes the element ids; required marks type and date as needed
   * @returns {Promise<{value(): object, set(v: object): void, today(v: string): void, valid(): boolean, onChange(fn: Function): void, plan(): object|null}>}
   */
  async function mount(root, { prefix, required = false }) {
    const { T, X, config } = await load();
    const id = (n) => `${prefix}-${n}`;
    const type = el("select", { id: id("type"), required }), date = el("input", { id: id("date"), type: "date", required });
    const medium = el("select", { id: id("medium") }), style = el("select", { id: id("style") });
    type.append(el("option", { value: "", text: "Choose…" }), ...T.eventTypeChoices(config).map((c) => el("option", { value: c.id, text: c.name })));
    medium.append(...X.MEDIUM_CHOICES.map((c) => el("option", { value: c.id, text: c.name })));
    style.append(...config.styles.map((x) => el("option", { value: x.id, text: x.name })));   // names only: never a printer
    style.value = config.defaultStyle;
    const field = (label, input, wrapId) => el("div", { id: wrapId }, el("label", { className: "caps", htmlFor: input.id, textContent: label }), input);
    const styleWrap = field("Invitation style", style, id("style-wrap"));
    const mode = el("p", { className: "plan-mode", id: id("mode") }), list = el("ol", { className: "plan" }), notes = el("ul", { className: "hint" });
    const out = el("div", { role: "status", "aria-live": "polite" }, mode, list, notes);
    root.replaceChildren(field("What kind of event?", type), field("Event date", date), field("Invitations", medium), styleWrap, out);

    let today = localToday(), listener = () => {};
    let current = null;

    function draw() {
      styleWrap.hidden = medium.value === "electronic";
      current = null;
      if (!type.value || !date.value) { mode.textContent = "Choose the kind of event and its date to see your timeline."; list.replaceChildren(); notes.replaceChildren(); return; }
      const plan = T.timelineFor(type.value, date.value, today, { config, medium: medium.value, style: style.value });
      current = plan;
      mode.textContent = `${X.planHead(plan)} ${X.modeText(plan)}`;
      list.replaceChildren(...X.planRows(plan).map((s) =>
        el("li", {}, el("div", { className: "when" }, s.dateText, el("small", { textContent: s.when })), el("div", { textContent: s.label }),
           ...(s.note ? [el("div", { className: "note", textContent: s.note })] : []))));
      notes.replaceChildren(...X.planNotes(plan).map((n) => el("li", { textContent: n })));
    }
    for (const c of [type, date, medium, style]) c.addEventListener("input", () => { draw(); listener(); });
    draw();

    return {
      value: () => ({ type: type.value, date: date.value, medium: medium.value, style: medium.value === "electronic" ? "" : style.value }),
      set(v = {}) {
        type.value = v.type ?? ""; date.value = v.date ?? ""; medium.value = v.medium ?? "electronic";
        style.value = config.styles.some((x) => x.id === v.style) ? v.style : config.defaultStyle;
        draw();
      },
      today(v) { today = v; draw(); },
      valid: () => !!(type.value && date.value),
      onChange: (fn) => { listener = fn; },
      plan: () => current,
      nextStep: () => (current ? T.nextStep(current, today) : null),
      formatDay: X.formatDay,
    };
  }
  return { mount };
})();

// ---- The "Plan" section of the admin ----------------------------------------------------
(async () => {
  const status = $("plan-status"), save = $("plan-save"), next = $("plan-next");
  const form = await TimelineForm.mount($("plan-mount"), { prefix: "plan", required: true });

  /** "Next: Send invitations on Sat, Jun 12, 2027." */
  function showNext() {
    const n = form.nextStep();
    next.textContent = n ? `Next: ${n.label.charAt(0).toLowerCase()}${n.label.slice(1)} on ${form.formatDay(n.date)}.` : "";
  }
  form.onChange(() => { status.textContent = ""; save.disabled = !form.valid(); showNext(); });

  async function load() {
    status.textContent = "";
    const j = await call("GET", "plan");
    if (!j) return;
    form.today(j.today);
    form.set(j);
    save.disabled = !form.valid();
    showNext();
  }

  $("plan-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const j = await call("PUT", "plan", form.value(), null, {}, { onError: (t) => (status.textContent = t) });
    if (!j) return;
    form.set(j);
    status.textContent = "Saved. Your reply-by day is filled in if you hadn't set one.";
    showNext();
  });

  document.addEventListener("admin:event", load);
})();
