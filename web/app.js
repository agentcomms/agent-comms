// The leader's page. Text from agents is only ever set as text, never as HTML.
const $ = (id) => document.getElementById(id);
let state = null;
const views = { chat, tasks, team, log };
const asked = new URLSearchParams(location.search).get("view");
let view = Object.hasOwn(views, asked ?? "") ? asked : "chat";
let place = "#general";
let history = [];
let replyTo = null;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("aria-")) node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}
function say(message = "") {
  $("status").textContent = message;
}
async function call(action, input = {}) {
  const response = await fetch(`/leader/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}
/** Runs a button's work and shows a failure instead of hiding it. */
const act = (work) => async (event) => {
  event?.preventDefault?.();
  say();
  try {
    await work(event);
  } catch (error) {
    say(error.message);
  }
};

const placeName = (id) =>
  id.startsWith("task:") ? `T-${id.slice(5)}` : id.startsWith("dm:") ? id.slice(3).split("+").filter((name) => name !== "leader").join(" and ") : id;
const time = (value) => new Date(value).toLocaleString([], { dateStyle: "short", timeStyle: "short" });

async function refresh() {
  state = await call("state");
  history = await call("history", { place });
  if (view === "chat" && document.visibilityState === "visible" && state.places.find((p) => p.place === place)?.unread) {
    await call("seen", { place });
  }
  render();
}

/** Redraws the view, but keeps what is being typed, the focus and the scroll position. */
function render() {
  const main = $("main");
  const fields = new Map([...main.querySelectorAll("[id]")].filter((f) => "value" in f && f.tagName !== "BUTTON").map((f) => [f.id, f]));
  const focus = document.activeElement?.id;
  const cursor = [document.activeElement?.selectionStart, document.activeElement?.selectionEnd];
  const list = main.querySelector(".messages");
  const atEnd = !list || list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const top = list?.scrollTop ?? 0;

  for (const button of document.querySelectorAll("nav button")) button.setAttribute("aria-current", button.dataset.view === view);
  main.replaceChildren(views[view]());

  for (const field of main.querySelectorAll("[id]")) {
    const old = fields.get(field.id);
    if (old && old.value !== old.dataset.original) field.value = old.value;
  }
  if (focus && focus !== document.activeElement?.id) {
    $(focus)?.focus();
    if (typeof cursor[0] === "number") $(focus)?.setSelectionRange?.(...cursor);
  }
  const now = main.querySelector(".messages");
  if (now) now.scrollTop = atEnd ? now.scrollHeight : top;
}
/** A field that remembers its saved value, so a redraw knows whether it was edited. */
function field(tag, id, value = "", props = {}) {
  const node = el(tag, { id, value, ...props });
  node.dataset.original = value;
  return node;
}
function clear(...ids) {
  for (const id of ids) $(id).value = $(id).dataset.original;
}

const open = (next) => act(async () => {
  view = "chat";
  place = next;
  replyTo = null;
  if ($("message")) clear("message");
  await refresh();
});

function chat() {
  const known = state.places.map((p) => p.place);
  const direct = state.seats.map((s) => `dm:${["leader", s.name].sort().join("+")}`);
  const all = [...new Set([...state.channels.map((c) => `#${c.name}`), ...direct, ...known, place])];
  const unread = (id) => state.places.find((p) => p.place === id)?.unread ?? 0;
  const target = place.startsWith("task:") ? `T-${place.slice(5)}` : place;
  const pair = place.startsWith("dm:") ? place.slice(3).split("+") : null;
  // The leader joins a conversation between two agents by answering a message in it.
  const last = history.at(-1)?.id;
  const to = replyTo ?? (pair ? (pair.includes("leader") ? pair.find((n) => n !== "leader") : last) : target);
  return el("div", { className: "chat" },
    el("nav", { className: "places", "aria-label": "Conversations" },
      ...all.map((id) => el("button", {
        onclick: open(id),
        "aria-current": id === place,
        className: unread(id) ? "new" : "",
        textContent: placeName(id) + (unread(id) ? ` (${unread(id)})` : ""),
      }))),
    el("section", { className: "talk" },
      el("h2", { textContent: placeName(place) }),
      el("div", { className: "messages", tabIndex: 0 },
        ...(history.length ? history.map(message) : [el("p", { className: "muted", textContent: "No messages yet." })])),
      place === "#alerts" ? null : el("form", {
        onsubmit: act(async () => {
          await call("post", { to, text: $("message").value });
          clear("message");
          replyTo = null;
          await refresh();
        }),
      },
        replyTo ? el("p", { className: "row muted" }, `Replying to ${replyTo}`,
          el("button", { type: "button", textContent: "Cancel reply", onclick: () => { replyTo = null; render(); } })) : null,
        field("textarea", "message", "", {
          "aria-label": "Message",
          placeholder: "Write to the team. Use @name to notify someone. The coordinator is always told.",
          onkeydown: (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) event.target.form.requestSubmit(); },
        }),
        el("button", { className: "main", textContent: "Send" }))));
}
function message(m) {
  return el("article", { className: `message ${m.from === "leader" ? "leader" : ""}` },
    el("div", { className: "row muted" },
      el("strong", { textContent: m.from === "leader" ? "You" : m.from }), m.id, time(m.at),
      m.reply_to ? `answers ${m.reply_to}` : null,
      m.urgent ? el("span", { className: "alert", textContent: "urgent" }) : null,
      m.from === "board" ? null : el("button", { textContent: "Reply", onclick: () => { replyTo = m.id; render(); $("message").focus(); } })),
    el("p", { textContent: m.text }));
}

const COLUMNS = { open: "To do", claimed: "In progress", blocked: "Blocked", submitted: "In review", approved: "Ready for PR", done: "Done" };
function tasks() {
  const lines = (id) => $(id).value.split("\n").map((l) => l.trim()).filter(Boolean);
  return el("div", {},
    el("details", { open: !state.tasks.length },
      el("summary", { textContent: "New task" }),
      el("form", {
        className: "form",
        onsubmit: act(async () => {
          await call("task_create", { title: $("t-title").value, body: $("t-body").value, paths: lines("t-paths"), assignee: $("t-to").value });
          clear("t-title", "t-body", "t-paths", "t-to");
        }),
      },
        el("label", {}, "Title", field("input", "t-title", "", { required: true, maxLength: 200 })),
        el("label", {}, "What to do, and how to check it", field("textarea", "t-body", "", { required: true })),
        el("label", {}, "Files or folders it changes, one per line", field("textarea", "t-paths")),
        el("label", {}, "Give to", select("t-to", ["", ...state.seats.map((s) => s.name)], "Nobody yet")),
        el("button", { className: "main", textContent: "Create task" }))),
    el("div", { className: "columns" },
      ...Object.entries(COLUMNS).map(([status, title]) => {
        const items = state.tasks.filter((t) => t.status === status);
        return el("section", { className: "panel" },
          el("h2", { textContent: `${title} (${items.length})` }),
          ...items.slice(0, 30).map((t) => el("button", { className: "card", onclick: () => showTask(t.id) },
            el("strong", { textContent: `${t.id} ${t.title}` }),
            el("div", { className: "muted", textContent: t.owner ?? (t.assignee ? `for ${t.assignee}` : "nobody yet") }))));
      })));
}
function select(id, values, emptyLabel) {
  const node = el("select", { id }, ...values.map((v) => el("option", { value: v, textContent: v || emptyLabel })));
  node.dataset.original = "";
  return node;
}
function showTask(id) {
  const t = state.tasks.find((x) => x.id === id);
  const save = t.last_checkpoint;
  const note = el("textarea", { "aria-label": "Note" });
  const dialog = el("dialog", { onclose: () => dialog.remove() });
  const move = (action, label, more = () => ({})) => el("button", {
    textContent: label,
    onclick: act(async () => {
      dialog.close();
      await call("task_update", { id, action, note: note.value, ...more() });
    }),
  });
  const who = select("d-to", state.seats.map((s) => s.name));
  dialog.append(
    el("h2", { textContent: `${t.id} ${t.title}` }),
    el("p", { className: "muted", textContent: [COLUMNS[t.status] ?? t.status, t.owner, t.paths.join(", "), t.depends_on.length && `after ${t.depends_on.join(", ")}`].filter(Boolean).join(" - ") }),
    el("pre", { textContent: t.body }),
    save ? el("pre", { textContent: `\nLast saved by ${save.by}, ${time(save.at)}\nDone: ${save.done}\nNext: ${save.next}${save.blocker ? `\nBlocked: ${save.blocker}` : ""}` }) : "",
    t.evidence ? el("pre", { textContent: `\nHow it was checked: ${t.evidence}${t.commit ? `\nCommit: ${t.commit}` : ""}` }) : "",
    t.link ? el("pre", { textContent: `\n${t.link}` }) : "",
    el("p", {}, note),
    el("div", { className: "row" },
      ...(t.status === "submitted" ? [move("approve", "Approve"), move("reject", "Ask for changes")] : []),
      ...(t.status === "approved" ? [move("done", "Mark done")] : []),
      ...(t.status === "open" ? [who, move("assign", "Assign", () => ({ to: who.value }))] : []),
      ...(t.owner && !["done", "cancelled"].includes(t.status) ? [move("reclaim", "Take back")] : []),
      ...(["done", "cancelled"].includes(t.status) ? [] : [move("cancel", "Cancel task")]),
      el("button", { textContent: "Comments", onclick: (event) => { dialog.close(); open(`task:${id.slice(2)}`)(event); } }),
      el("button", { textContent: "Close", onclick: () => dialog.close() })));
  document.body.append(dialog);
  dialog.showModal();
}

function condition(seat) {
  if (seat.alert) return el("p", { className: "alert", textContent: `Needs attention: ${seat.alert}` });
  if (!seat.last_seen) return el("p", { className: "muted", textContent: "Not joined yet" });
  return el("p", { className: "muted", textContent: `Last seen ${time(seat.last_seen)}, ${seat.unread} unread` });
}
function team() {
  const page = (id, title, value, save) => el("details", {},
    el("summary", { textContent: title }),
    el("form", { className: "form", onsubmit: act(async () => { await save($(id).value); say("Saved. Agents see it when they join or run `me`."); }) },
      field("textarea", id, value, { "aria-label": title }), el("button", { textContent: "Save" })));
  const setPage = (key) => (value) => call("instructions", { key, text: value });
  const everyone = (duty) => act(async () => { for (const s of state.seats) await call("duty", { seat: s.name, duty }); });
  return el("div", {},
    el("div", { className: "row" },
      el("h2", { textContent: "Team" }),
      el("button", { textContent: "Start everyone", onclick: everyone("on") }),
      el("button", { textContent: "Stop everyone", onclick: everyone("off") })),
    el("div", { className: "seats" }, ...state.seats.map((seat) => el("section", { className: "panel" },
      el("h2", { textContent: `${seat.name} (${seat.role})` }),
      el("p", { textContent: `${seat.duty === "on" ? "On duty" : "Off duty"}${seat.task ? `, working on T-${seat.task}` : ""}` }),
      condition(seat),
      el("div", { className: "row" },
        el("button", { textContent: seat.duty === "on" ? "Stop" : "Start", onclick: act(() => call("duty", { seat: seat.name, duty: seat.duty === "on" ? "off" : "on" })) }),
        el("button", { textContent: "Message", onclick: open(`dm:${["leader", seat.name].sort().join("+")}`) }),
        el("button", { textContent: "Replace agent", onclick: act(async () => {
          if (confirm(`Lock out the current ${seat.name} and give its seat to a new agent?`)) showBrief(await call("seat", { name: seat.name }));
        }) })),
      page(`i-${seat.name}`, "Own instructions", seat.instructions, (value) => call("instructions", { seat: seat.name, text: value }))))),
    el("form", { className: "form", onsubmit: act(async () => {
      const opened = await call("seat", { name: $("s-name").value, role: $("s-role").value });
      clear("s-name");
      showBrief(opened);
    }) },
      el("h2", { textContent: "Add a team member" }),
      el("div", { className: "row" },
        field("input", "s-name", "", { required: true, placeholder: "dev-a", "aria-label": "Name" }),
        select("s-role", ["dev", "coordinator", "pr"]),
        el("button", { className: "main", textContent: "Add" }))),
    el("h2", { textContent: "Instructions" }),
    page("p-theme", "What the team is working on", state.pages.theme, setPage("theme")),
    page("p-coordinator", "Every coordinator", state.pages["role:coordinator"], setPage("role:coordinator")),
    page("p-dev", "Every dev", state.pages["role:dev"], setPage("role:dev")),
    page("p-pr", "Every PR author", state.pages["role:pr"], setPage("role:pr")));
}
function showBrief(opened) {
  const dialog = el("dialog", { onclose: () => dialog.remove() },
    el("h2", { textContent: `Brief for ${opened.seat}` }),
    el("p", { className: "muted", textContent: "Start an agent with this text. The code in it works once." }),
    el("pre", { textContent: opened.brief }),
    el("div", { className: "row" },
      el("button", { className: "main", textContent: "Copy", onclick: act(async (event) => { await navigator.clipboard.writeText(opened.brief); event.target.textContent = "Copied"; }) }),
      el("button", { textContent: "Close", onclick: () => dialog.close() })));
  document.body.append(dialog);
  dialog.showModal();
}

function log() {
  return el("div", {}, el("h2", { textContent: "What really happened, newest first" }),
    ...state.events.map((e) => el("pre", { textContent: `${time(e.at)}  ${e.actor}  ${e.kind}  ${e.detail}` })));
}

for (const button of document.querySelectorAll("nav button")) {
  button.onclick = act(async () => { view = button.dataset.view; await refresh(); });
}
let timer;
function listen() {
  const events = new EventSource("/leader/events");
  events.onmessage = () => {
    clearTimeout(timer);
    timer = setTimeout(act(refresh), 150);
  };
  events.onerror = () => say("Lost the connection to the board. Trying again.");
}
document.addEventListener("visibilitychange", () => { if (state && document.visibilityState === "visible") act(refresh)(); });

act(async () => {
  if (location.hash.length > 1) {
    const key = location.hash.slice(1);
    // Take the key out of the address bar and the browser history.
    window.history.replaceState(null, "", location.pathname + location.search);
    await call("login", { key });
  }
  await refresh();
  listen();
})();
