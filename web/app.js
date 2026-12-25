// The leader's page. Text from agents is only ever set as text, never as HTML.
const $ = (id) => document.getElementById(id);
let state = null;
const views = { chat, tasks, team, log };
const asked = new URLSearchParams(location.search).get("view");
let view = Object.hasOwn(views, asked ?? "") ? asked : "team";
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
let quiet;
function say(message = "") {
  $("status").textContent = message;
  clearTimeout(quiet);
  if (message) quiet = setTimeout(say, 7000);
}
async function call(action, input = {}) {
  const response = await fetch(`/leader/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).catch(() => { throw new Error("The board is not running. Double-click \"Start board\" to start it."); });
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
  document.title = state.places.some((p) => p.unread) ? "(new) agent-comms" : "agent-comms";
  history = await call("history", { place });
  if (view === "chat" && document.visibilityState === "visible" && state.places.find((p) => p.place === place)?.unread) {
    await call("seen", { place });
  }
  render();
}

/** Redraws the view, but keeps what is being typed, what is unfolded, the focus and the scroll position. */
function render() {
  const main = $("main");
  const fields = new Map([...main.querySelectorAll("input[id], textarea[id], select[id]")].map((f) => [f.id, f]));
  const unfolded = new Map([...main.querySelectorAll("details[id]")].map((d) => [d.id, d.open]));
  const focus = document.activeElement?.id;
  const cursor = [document.activeElement?.selectionStart, document.activeElement?.selectionEnd];
  const scroller = main.querySelector(".messages, .body");
  const sameView = main.dataset.shown === `${view} ${place}`;
  const atEnd = !scroller || !sameView || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
  const top = scroller?.scrollTop ?? 0;

  $("side").replaceChildren(...side());
  main.replaceChildren(...views[view]());
  main.dataset.shown = `${view} ${place}`;

  for (const field of main.querySelectorAll("input[id], textarea[id], select[id]")) {
    const old = fields.get(field.id);
    if (old && old.value !== old.dataset.original) field.value = old.value;
  }
  for (const part of main.querySelectorAll("details[id]")) if (unfolded.has(part.id)) part.open = unfolded.get(part.id);
  if (focus && focus !== document.activeElement?.id) {
    $(focus)?.focus();
    if (typeof cursor[0] === "number") $(focus)?.setSelectionRange?.(...cursor);
  }
  const now = main.querySelector(".messages, .body");
  if (now?.classList.contains("messages")) now.scrollTop = atEnd ? now.scrollHeight : top;
  else if (now && sameView) now.scrollTop = top;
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

const COLUMNS = { open: "To do", claimed: "In progress", blocked: "Blocked", submitted: "In review", approved: "Ready for PR", done: "Done" };
const ROLES = { coordinator: "Coordinator", dev: "Dev", pr: "PR author" };
const directPlace = (name) => `dm:${["leader", name].sort().join("+")}`;
const unreadIn = (id) => state.places.find((p) => p.place === id)?.unread ?? 0;
const show = (next) => act(async () => { view = next; await refresh(); });

function avatar(name) {
  const special = { leader: "me", board: "board" }[name];
  const number = [...name].reduce((sum, letter) => sum * 31 + letter.charCodeAt(0), 7) % 6;
  const parts = name.split("-");
  const letters = name === "leader" ? "You" : parts.length > 1 ? parts[0][0] + parts.at(-1)[0] : name.slice(0, 2);
  return el("span", { className: `avatar ${special ?? `a${Math.abs(number)}`}`, textContent: name === "leader" ? letters : letters.toUpperCase(), "aria-hidden": "true" });
}
const dot = (seat) => el("span", { className: `dot ${seat.alert ? "bad" : seat.duty === "on" && seat.last_seen ? "on" : ""}`, "aria-hidden": "true" });
const count = (n, hot = false) => (n ? el("span", { className: `count ${hot ? "hot" : ""}`, textContent: n }) : null);
const heading = (title, note, ...actions) =>
  el("header", { className: "top" }, el("div", {}, el("h1", { textContent: title }), note ? el("p", { className: "muted", textContent: note }) : null), el("div", { className: "row" }, ...actions));

function side() {
  const link = (label, current, onclick, before, after) =>
    el("button", { "aria-current": current, onclick }, before, el("span", { className: "label", textContent: label }), after);
  const talk = (id, label, before) => {
    const unread = unreadIn(id);
    const button = link(label, view === "chat" && place === id, open(id), before, count(unread, true));
    if (unread) button.classList.add("new");
    return button;
  };
  const group = (title, items) => (items.length ? el("nav", { "aria-label": title }, el("h2", { textContent: title }), ...items) : null);
  const named = new Set([...state.channels.map((c) => `#${c.name}`), ...state.seats.map((s) => directPlace(s.name)), "#alerts"]);
  const others = state.places.map((p) => p.place).filter((id) => !named.has(id));
  const between = others.filter((id) => id.startsWith("dm:"));
  const about = others.filter((id) => id.startsWith("task:"));
  const review = state.tasks.filter((t) => t.status === "submitted").length;
  const trouble = state.seats.filter((s) => s.alert).length;
  return [
    el("div", { className: "brand" }, el("img", { src: "/icon.svg", alt: "" }), "agent-comms"),
    el("nav", { "aria-label": "Pages" },
      link("Team", view === "team", show("team"), null, count(trouble, true)),
      link("Tasks", view === "tasks", show("tasks"), null, count(review)),
      link("Activity", view === "log", show("log"))),
    group("Channels", [...state.channels.map((c) => talk(`#${c.name}`, `# ${c.name}`)),
      ...(state.places.some((p) => p.place === "#alerts") ? [talk("#alerts", "# alerts")] : [])]),
    group("People", state.seats.map((s) => talk(directPlace(s.name), s.name, dot(s)))),
    group("Between agents", between.slice(0, 12).map((id) => talk(id, placeName(id)))),
    group("About tasks", about.slice(0, 12).map((id) => talk(id, `${placeName(id)} ${state.tasks.find((t) => t.id === placeName(id))?.title ?? ""}`))),
  ].filter(Boolean);
}

/** Text with its T-3 and M-5 references as buttons. */
function rich(text) {
  return text.split(/\b([TM]-\d+)\b/).map((part, index) => {
    if (index % 2 === 0) return part;
    return el("button", {
      className: "link",
      textContent: part,
      onclick: act(async (event) => {
        if (part.startsWith("T")) {
          if (!state.tasks.some((t) => t.id === part)) throw new Error(`There is no task ${part}.`);
          return showTask(part);
        }
        const { message: found } = await call("read", { id: part });
        await open(found.place.startsWith("T-") ? `task:${found.place.slice(2)}` : found.place)(event);
      }),
    });
  });
}

function chat() {
  const pair = place.startsWith("dm:") ? place.slice(3).split("+") : null;
  const mine = pair?.includes("leader");
  // The leader joins a conversation between two agents by answering a message in it.
  const to = replyTo ?? (pair ? (mine ? pair.find((n) => n !== "leader") : history.at(-1)?.id) : place.startsWith("task:") ? `T-${place.slice(5)}` : place);
  const topic = state.channels.find((c) => `#${c.name}` === place)?.topic;
  const seat = mine ? state.seats.find((s) => s.name === placeName(place)) : null;
  const task = place.startsWith("task:") ? state.tasks.find((t) => t.id === placeName(place)) : null;
  const items = [];
  let before = null;
  for (const m of history) {
    const day = new Date(m.at).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    const newDay = !before || day !== new Date(before.at).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    if (newDay) items.push(el("div", { className: "day", textContent: day }));
    items.push(message(m, newDay || before.from !== m.from || new Date(m.at) - new Date(before.at) > 300_000));
    before = m;
  }
  return [
    heading(placeName(place), topic ?? task?.title ?? (seat ? condition(seat) : pair ? "You can read this and join in" : place === "#alerts" ? "Problems the board noticed" : ""),
      task ? el("button", { textContent: "Open task", onclick: () => showTask(task.id) }) : null),
    el("div", { className: "messages", tabIndex: 0 }, ...(items.length ? items : [
      el("div", { className: "empty" }, el("h2", { textContent: "Nothing here yet" }),
        el("p", { textContent: state.seats.length ? "Messages appear here as the team works." : "Set up your team first, then talk to it here." }),
        state.seats.length ? null : el("button", { className: "main", textContent: "Set up the team", onclick: show("team") }))])),
    place === "#alerts" ? "" : el("form", {
      className: "write",
      onsubmit: act(async () => {
        await call("post", { to, text: $("message").value });
        clear("message");
        replyTo = null;
        await refresh();
      }),
    },
      field("textarea", "message", "", {
        "aria-label": "Message",
        placeholder: `Message ${placeName(place)}`,
        onkeydown: (event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            event.target.form.requestSubmit();
          }
        },
      }),
      el("div", { className: "row" },
        replyTo
          ? el("span", { className: "row muted" }, `Replying to ${replyTo}`, el("button", { type: "button", className: "link", textContent: "Cancel", onclick: () => { replyTo = null; render(); } }))
          : el("span", { className: "muted", textContent: "Use @name to notify someone. The coordinator always hears you." }),
        el("button", { className: "main", textContent: "Send" }))),
  ];
}
function message(m, first) {
  return el("article", { className: `message ${first ? "first" : ""}` },
    first ? avatar(m.from) : null,
    first ? el("div", { className: "who" },
      el("strong", { textContent: m.from === "leader" ? "You" : m.from }),
      el("span", { className: "muted", textContent: `${new Date(m.at).toLocaleTimeString([], { timeStyle: "short" })}, ${m.id}` })) : null,
    el("div", { className: "text" },
      m.urgent ? el("span", { className: "tag", textContent: "Urgent" }) : null, m.urgent ? " " : null,
      m.reply_to ? el("span", { className: "muted" }, "Answers ", ...rich(m.reply_to), ": ") : null,
      ...rich(m.text)),
    m.from === "board" ? null : el("button", { className: "plain", textContent: "Reply", "aria-label": `Reply to ${m.id}`, onclick: () => { replyTo = m.id; render(); $("message").focus(); } }));
}

function tasks() {
  return [
    heading("Tasks", state.tasks.length ? "Click a task to read it, review it or move it" : "", el("button", { className: "main", textContent: "New task", onclick: newTask })),
    el("div", { className: "body" },
      state.tasks.length ? null : el("div", { className: "empty" }, el("h2", { textContent: "No tasks yet" }), el("p", { textContent: "The coordinator adds tasks here, and you can too." })),
      el("div", { className: "columns" }, ...(state.tasks.length ? Object.entries(COLUMNS) : []).map(([status, title]) => {
        const items = state.tasks.filter((t) => t.status === status);
        return el("section", { className: `column ${status}` },
          el("h2", {}, title, el("span", { className: "muted", textContent: items.length })),
          ...items.slice(0, 30).map((t) => {
            const who = t.owner ?? t.assignee;
            return el("button", { className: "card", onclick: () => showTask(t.id) },
              el("span", { textContent: t.title }),
              el("span", { className: "row muted" }, who ? avatar(who) : null, `${t.id}${who ? `, ${who}` : ", nobody yet"}`));
          }));
      }))),
  ];
}
function select(id, values, emptyLabel, labels = {}) {
  const node = el("select", { id }, ...values.map((v) => el("option", { value: v, textContent: labels[v] ?? (v || emptyLabel) })));
  node.dataset.original = values[0] ?? "";
  return node;
}
function dialog(...children) {
  const node = el("dialog", { onclose: () => node.remove() }, ...children);
  document.body.append(node);
  node.showModal();
  return node;
}
function newTask() {
  const title = el("input", { required: true, maxLength: 200 });
  const body = el("textarea", { required: true, rows: 5 });
  const paths = el("textarea", { placeholder: "src/export" });
  const who = select("n-to", ["", ...state.seats.filter((s) => s.role !== "coordinator").map((s) => s.name)], "Let the coordinator decide");
  const node = dialog(
    el("h1", { textContent: "New task" }),
    el("form", { className: "stack", onsubmit: act(async () => {
      const files = paths.value.split("\n").map((line) => line.trim()).filter(Boolean);
      await call("task_create", { title: title.value, body: body.value, paths: files, assignee: who.value });
      node.close();
    }) },
      el("label", {}, "Title", title),
      el("label", {}, "What to do, and how to check that it works", body),
      el("label", {}, "Files or folders it changes, one per line (optional)", paths),
      el("label", {}, "Who does it", who),
      el("div", { className: "row" }, el("button", { className: "main", textContent: "Create task" }), el("button", { type: "button", textContent: "Cancel", onclick: () => node.close() }))));
}
function showTask(id) {
  const t = state.tasks.find((x) => x.id === id);
  const save = t.last_checkpoint;
  const closed = ["done", "cancelled"].includes(t.status);
  const note = el("textarea", { placeholder: "What you checked, or what should change" });
  const move = (action, label, className = "", more = () => ({})) => el("button", {
    className,
    textContent: label,
    onclick: act(async () => {
      await call("task_update", { id, action, note: note.value, ...more() });
      node.close();
    }),
  });
  const who = select("d-to", state.seats.map((s) => s.name));
  who.className = "fit";
  const box = (title, body) => el("section", {}, el("h2", { textContent: title }), el("pre", { className: "box", textContent: body }));
  const node = dialog(
    el("div", {}, el("h1", { textContent: t.title }),
      el("p", { className: "muted", textContent: [t.id, COLUMNS[t.status] ?? "Cancelled", t.owner ?? (t.assignee && `for ${t.assignee}`), t.depends_on.length && `after ${t.depends_on.join(", ")}`].filter(Boolean).join(", ") })),
    box("What to do", t.body),
    ...(t.paths.length ? [box("Files", t.paths.join("\n"))] : []),
    ...(save ? [box(`Last saved by ${save.by}, ${time(save.at)}`, `Done: ${save.done}\nNext: ${save.next}${save.blocker ? `\nBlocked: ${save.blocker}` : ""}`)] : []),
    ...(t.evidence ? [box("How it was checked", `${t.evidence}${t.commit ? `\nCommit: ${t.commit}` : ""}${t.link ? `\n${t.link}` : ""}`)] : []),
    ...(closed ? [] : [el("label", {}, "Note", note)]),
    el("div", { className: "row" },
      ...(t.status === "submitted" ? [move("approve", "Approve", "main"), move("reject", "Ask for changes")] : []),
      ...(t.status === "approved" ? [move("done", "Mark done", "main")] : []),
      ...(t.status === "open" && state.seats.length ? [who, move("assign", "Assign", "main", () => ({ to: who.value }))] : []),
      el("button", { textContent: "Comments", onclick: (event) => { node.close(); open(`task:${id.slice(2)}`)(event); } }),
      ...(t.owner && !closed ? [move("reclaim", "Take back")] : []),
      ...(closed ? [] : [move("cancel", "Cancel task")]),
      el("button", { className: "plain", textContent: "Close", onclick: () => node.close() })));
}

function condition(seat) {
  if (seat.alert) return `Needs attention: ${seat.alert}`;
  if (!seat.last_seen) return "Waiting for an agent to join";
  if (seat.duty === "off") return "Off duty";
  return seat.task ? `Working on T-${seat.task}` : "On duty, no task right now";
}
const setPage = (key) => (value) => call("instructions", { key, text: value });
function page(id, title, hint, value, save) {
  return el("details", { id: `${id}-part` },
    el("summary", {}, title, value ? "" : el("span", { className: "muted", textContent: "  (empty)" })),
    el("form", { className: "stack", onsubmit: act(async () => { await save($(id).value); say("Saved. Agents see it when they join."); }) },
      field("textarea", id, value, { "aria-label": title, placeholder: hint, rows: 5 }),
      el("div", {}, el("button", { textContent: "Save" }))));
}
const addSeat = (name, role) => act(async () => showBrief(await call("seat", { name: name(), role: role() })));

function setup() {
  const coordinator = state.seats.find((s) => s.role === "coordinator");
  const joined = !!coordinator?.last_seen;
  return el("ol", { className: "steps" },
    el("li", { className: state.pages.theme ? "ok" : "" },
      el("h2", { textContent: "Say what the team is working on" }),
      el("form", { className: "stack", onsubmit: act(async () => { await setPage("theme")($("p-theme").value); say("Saved."); }) },
        field("textarea", "p-theme", state.pages.theme, { "aria-label": "What the team is working on", placeholder: "The project, the goal, files to read first, and how you want the work done" }),
        el("div", {}, el("button", { className: state.pages.theme ? "" : "main", textContent: "Save" })))),
    el("li", { className: joined ? "ok" : "" },
      el("h2", { textContent: "Add the coordinator" }),
      el("p", { className: "muted", textContent: coordinator ? "Its text is ready to paste. If you lost it, get a new one: the old code then stops working." : "It splits up the work and directs the other agents. You talk to it." }),
      el("div", {}, coordinator
        ? el("button", { textContent: "Get a new text", onclick: addSeat(() => coordinator.name, () => "coordinator") })
        : el("button", { className: "main", textContent: "Add coordinator", onclick: addSeat(() => "coordinator", () => "coordinator") }))),
    el("li", {},
      el("h2", { textContent: "Paste the text into a new T3 Code chat" }),
      el("p", { className: "muted", textContent: "Open the chat in the project the team should work on. This page changes by itself when the coordinator has joined." })));
}
function team() {
  const ready = state.seats.some((s) => s.role === "coordinator" && s.last_seen);
  const everyone = (duty) => act(async () => { for (const s of state.seats) await call("duty", { seat: s.name, duty }); });
  if (!ready) return [heading("Set up your team", "Three steps, then the coordinator takes over"), el("div", { className: "body" }, setup())];
  return [
    heading("Team", `${state.seats.filter((s) => s.duty === "on" && s.last_seen).length} of ${state.seats.length} on duty`,
      el("button", { textContent: "Start everyone", onclick: everyone("on") }), el("button", { textContent: "Stop everyone", onclick: everyone("off") })),
    el("div", { className: "body" }, el("div", { className: "wide stack" },
      el("div", { className: "seats" }, ...state.seats.map((seat) => el("section", { className: `panel ${seat.alert ? "bad-edge" : ""}` },
        el("div", { className: "row" }, avatar(seat.name),
          el("div", {}, el("h2", { textContent: seat.name }), el("p", { className: "muted", textContent: ROLES[seat.role] }))),
        el("div", {},
          el("p", { className: `condition ${seat.alert ? "bad" : ""}` }, dot(seat), condition(seat)),
          el("p", { className: "muted", textContent: seat.last_seen ? `Last seen ${time(seat.last_seen)}${seat.unread ? `, ${seat.unread} unread` : ""}` : "Start an agent with its text" })),
        el("div", { className: "row" },
          el("button", { textContent: seat.duty === "on" ? "Stop" : "Start", onclick: act(() => call("duty", { seat: seat.name, duty: seat.duty === "on" ? "off" : "on" })) }),
          el("button", { textContent: "Message", onclick: open(directPlace(seat.name)) }),
          el("button", { className: "plain", textContent: seat.last_seen ? "Replace" : "Get text", onclick: act(async () => {
            if (!seat.last_seen || confirm(`Lock out the current ${seat.name} and give its place to a new agent?`)) showBrief(await call("seat", { name: seat.name }));
          }) })),
        page(`i-${seat.name}`, "Own instructions", "Only for this team member", seat.instructions, (value) => call("instructions", { seat: seat.name, text: value }))))),
      el("form", { className: "panel", onsubmit: act(async (event) => {
        await addSeat(() => $("s-name").value, () => $("s-role").value)(event);
        clear("s-name");
      }) },
        el("div", {}, el("h2", { textContent: "Add a team member" }), el("p", { className: "muted", textContent: "The coordinator can do this too. Just ask it." })),
        el("div", { className: "row" },
          field("input", "s-name", "", { required: true, placeholder: "dev-a", "aria-label": "Name", className: "name" }),
          Object.assign(select("s-role", ["dev", "pr", "coordinator"], "", ROLES), { className: "fit" }),
          el("button", { className: "main", textContent: "Add" }))),
      el("section", { className: "panel" },
        el("div", {}, el("h2", { textContent: "Instructions" }), el("p", { className: "muted", textContent: "Only you can change these. Agents get them when they join." })),
        page("p-theme", "What the team is working on", "The project, the goal, and files to read first", state.pages.theme, setPage("theme")),
        page("p-coordinator", "How the coordinator works", "For example: ask me before you start more than two devs", state.pages["role:coordinator"], setPage("role:coordinator")),
        page("p-dev", "How every dev works", "For example: run the tests before you submit", state.pages["role:dev"], setPage("role:dev")),
        page("p-pr", "How the PR author works", "For example: one pull request per task", state.pages["role:pr"], setPage("role:pr"))))),
  ];
}
function showBrief(opened) {
  const node = dialog(
    el("div", {}, el("h1", { textContent: `Text for ${opened.seat}` }),
      el("p", { className: "muted", textContent: "Copy it, paste it into a new T3 Code chat, and send it. The code in it works once." })),
    el("div", { className: "row" },
      el("button", { className: "main", textContent: "Copy", onclick: act(async (event) => { await navigator.clipboard.writeText(opened.brief); event.target.textContent = "Copied"; }) }),
      el("button", { textContent: "Close", onclick: () => node.close() })),
    el("pre", { className: "box", textContent: opened.brief }));
}

function log() {
  return [heading("Activity", "What really happened, newest first"), el("div", { className: "body" },
    state.events.length ? null : el("div", { className: "empty" }, el("h2", { textContent: "Nothing has happened yet" })),
    el("div", { className: "log" }, ...state.events.flatMap((e) => [
      el("span", { className: "muted", textContent: time(e.at) }), el("strong", { textContent: e.actor === "leader" ? "You" : e.actor }), el("span", { textContent: e.kind }),
      el("span", { className: "muted", textContent: Object.entries(JSON.parse(e.detail)).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") || "nobody" : value}`).join("; ") }),
    ])))];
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
