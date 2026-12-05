// People who can sign in to manage this event (owners add and remove them).
// Uses $, call, show from admin.html; Gallery.twoTap.
"use strict";

/** +15405551234 -> (540) 555-1234; other numbers and emails as stored. */
window.prettyLogin = (l) => {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(l || "");
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : l;
};

(() => {
  const list = $("team-list"), form = $("team-form"), status = $("team-status");
  const ROLE = { owner: "Owner: manages the event and its people", admin: "Manages the event" };

  function render(j) {
    form.hidden = !j.canManage;
    $("team-hint").textContent = j.canManage
      ? "Everyone here signs in with a code sent by email or text. Owners can add and remove people."
      : "Everyone here signs in with a code sent by email or text. Ask an owner to add or remove people.";
    const owners = j.team.filter((t) => t.role === "owner").length;
    list.replaceChildren(...j.team.map((t, i) => {
      const li = document.createElement("li");
      const who = document.createElement("span");
      who.className = "who";
      who.id = `team-${i}`;
      who.textContent = prettyLogin(t.login) + (t.login === j.you ? " (you)" : "");
      const role = document.createElement("span");
      role.className = "role";
      role.textContent = ROLE[t.role] || t.role;
      who.append(role);
      li.append(who);
      const lastOwner = t.role === "owner" && owners === 1 && j.you;     // the master token may still remove
      if (j.canManage && !lastOwner) {
        const btn = document.createElement("button");
        btn.type = "button"; btn.className = "ghost"; btn.textContent = "Remove";
        btn.setAttribute("aria-describedby", who.id);
        Gallery.twoTap(btn, {
          armed: () => ({ text: "Tap again to remove", prompt: `Tap again to remove ${prettyLogin(t.login)}. They'll be signed out of this event.` }),
          reset: () => (btn.textContent = "Remove"),
          announce: (x) => (status.textContent = x),
          async run() {
            const r = await call("DELETE", "team", undefined, null, { login: t.login });
            if (r) { await load(); status.textContent = `${prettyLogin(t.login)} removed.`; }
          },
        });
        li.append(btn);
      }
      return li;
    }));
    if (!j.team.length) status.textContent = "Nobody yet. Add the first owner below.";
  }

  async function load() {
    list.replaceChildren(); form.hidden = true; status.textContent = "";
    const j = await call("GET", "team");
    if (j) render(j);
  }
  document.addEventListener("admin:event", load);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const login = $("team-login").value.trim();
    const r = await call("POST", "team", { login, role: $("team-role").value });
    if (!r) return;
    $("team-login").value = "";
    await load();
    status.textContent = `${login} added.`;
  });
})();
