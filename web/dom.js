// Small helpers. Text from agents is only ever set as text, never as HTML.
export const $ = (id) => document.getElementById(id);

const present = (child) => child !== null && child !== undefined && child !== false && child !== "";
/** Nothing here is a login or an address. So browsers do not remember what is typed, and password managers (LastPass, 1Password, Bitwarden, Dashlane, Proton Pass) leave the fields alone. */
const PRIVATE = { autocomplete: "off", "data-lpignore": "true", "data-1p-ignore": "true", "data-bwignore": "true", "data-form-type": "other", "data-protonpass-ignore": "true" };
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  if (tag === "input" || tag === "textarea" || tag === "select") for (const [key, value] of Object.entries(PRIVATE)) node.setAttribute(key, value);
  if (tag === "form") node.setAttribute("autocomplete", "off");
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (key.startsWith("aria-") || key.startsWith("data-") || key === "popovertarget") node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.flat().filter(present));
  return node;
}
const ICONS = {
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13M15.500 15.500 21 21",
  bell: "M6 9a6 6 0 0 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9M10 20a2.2 2.2 0 0 0 4 0",
  people: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M2.500 20c0-3.500 2.900-6 6.500-6s6.500 2.500 6.500 6M16 4.500a3.5 3.5 0 0 1 0 6.500M18 14.500c2.200.8 3.500 2.900 3.500 5.500",
  window: "M8 4h12v11H8zM16 15v5H4V9h4",
  code: "M8 7l-5 5 5 5M16 7l5 5-5 5",
  link: "M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1",
  bullets: "M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01",
  numbers: "M10 6h11M10 12h11M10 18h11M4 4l1.5-1v6M3.5 14h3l-3 4h3",
  check: "M4 5h14v14H4zM8 12l3 3 5-6",
  quote: "M5 6v12M10 8h10M10 12h10M10 16h6",
  line: "M4 12h16",
  dock: "M4 5h16v14H4zM13 5v14",
  out: "M14 4h6v6M20 4 11 13M18 14v6H4V6h6",
  close: "M6 6l12 12M18 6 6 18",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  reply: "M9 6 4 11l5 5M4 11h10a6 6 0 0 1 6 6v1",
  quote: "M10 6H4v6h6zM10 12c0 3-1.500 5-5 6M20 6h-6v6h6zM20 12c0 3-1.500 5-5 6",
  done: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M8 12.300l2.800 2.800L16 9.500",
  arc: "M12 3a9 9 0 0 1 9 9",
  now: "M9.500 7.500l7.500 4.500-7.500 4.500z",
  todo: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0",
  vm: "M3 5h18v11H3zM8 20h8M12 16v4",
  menu: "M4 6h16M4 12h16M4 18h16",
  pencil: "M4 20l1-4L16 5l3 3L8 19zM13.500 7.500l3 3",
  clip: "M20 11.500l-8 8a5 5 0 0 1-7-7l8.500-8.500a3.300 3.300 0 0 1 4.700 4.700L10 17a1.700 1.700 0 0 1-2.400-2.400l7.400-7.400",
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5M6 11l6-6 6 6",
  stop: "M6 6h12v12H6z",
  pause: "M9 5v14M15 5v14",
  play: "M8 5l11 7-11 7z",
  chat: "M4 5h16v11H10l-5 4v-4H4z",
  board: "M4 4h4.5v16H4zM15.5 4H20v10h-4.5zM9.7 4h4.6v12H9.7z",
  folder: "M3 6h6l2 2h10v11H3z",
  sliders: "M4 7h9M19 7h1M4 17h1M11 17h9M13 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M5 17a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
  pulse: "M3 12h4l3-8 4 16 3-8h4",
  gauge: "M4.5 18a9 9 0 1 1 15 0M12 14l4-5",
  spark: "M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z",
};
export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

/** What one line of a list to do is: "done", "now" or "todo". A ring turns around the one that is done now. */
export const ticked = (state) => el("span", { className: `ticked ${state}`, role: "img", ariaLabel: { done: "Done", now: "Doing this now", todo: "To do" }[state], title: { done: "Done", now: "Doing this now", todo: "To do" }[state] }, ...(state === "now" ? ["todo", "arc", "now"] : [state]).map(icon));

let quiet;
export function say(message = "") {
  // An open dialog covers the page, so the message goes inside it.
  const holder = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body;
  if ($("status").parentNode !== holder) holder.append($("status"));
  $("status").textContent = message;
  clearTimeout(quiet);
  if (message) quiet = setTimeout(say, 7000);
}
export async function call(action, input = {}) {
  const response = await fetch(`/leader/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).catch(() => { throw new Error(`The board is not running. ${/Win/.test(navigator.userAgent) ? "Double-click \"Start board\" to start it." : "Start it again."}`); });
  const answer = await response.json();
  if (!response.ok) throw Object.assign(new Error(answer.error), { status: response.status });
  return answer;
}
/** The page keeps the state that it has, and the board sends only the parts that are different now. A tag says which version of a part the page has. */
export const nothingYet = () => ({ tags: {}, parts: {}, tasks: new Map(), order: [] });
export const have = (kept) => ({ tags: kept.tags, tasks: Object.fromEntries([...kept.tasks].map(([id, { tag }]) => [id, tag])) });
/** Takes an answer in, and gives the whole state. A board from before this sends all of it. */
export function merged(kept, answer) {
  if (!answer.tags) return answer;
  Object.assign(kept.tags, answer.tags);
  Object.assign(kept.parts, answer.parts);
  for (const { tag, task } of answer.tasks.changed) kept.tasks.set(task.id, { tag, task });
  const there = new Set(answer.tasks.order);
  for (const id of [...kept.tasks.keys()]) if (!there.has(id)) kept.tasks.delete(id);
  return { ...kept.parts, tasks: answer.tasks.order.map((id) => kept.tasks.get(id)?.task).filter(Boolean) };
}
/** Runs a button's work and shows a failure instead of hiding it. */
export const act = (work) => async (event) => {
  event?.preventDefault?.();
  say();
  try {
    await work(event);
  } catch (error) {
    say(error.message);
  }
};

/** A field that remembers its saved value, so a redraw knows whether it was edited. */
export function field(tag, id, value = "", props = {}) {
  const node = el(tag, { id, value, ...props });
  node.dataset.original = node.value;
  return node;
}
/** A field for a key. It shows dots, but it is no password field: browsers offer to save those, whatever the page says. */
export const secret = (props = {}) => el("input", { type: CSS.supports("-webkit-text-security", "disc") ? "text" : "password", className: "secret", spellcheck: false, autocapitalize: "off", ...props });
export function clear(...ids) {
  for (const id of ids) {
    $(id).value = $(id).dataset.original;
    if ($(id).dataset.draft) localStorage.removeItem($(id).dataset.draft);
  }
}
const fieldsIn = (root) => [...root.querySelectorAll("input[id]:not([type=file]):not([type=checkbox]), textarea[id], select[id]")];
/** What is typed in a field with `data-draft` is still there after a reload. */
addEventListener("input", ({ target }) => {
  const name = target.dataset?.draft;
  if (name) target.value ? localStorage.setItem(name, target.value) : localStorage.removeItem(name);
});
export const edited = (root) => fieldsIn(root).some((f) => f.value !== f.dataset.original);

/** Redraws a part of the page, but keeps what is typed, unfolded, focused and scrolled in it. */
/** Text boxes keep the height someone gave them, also after they were drawn again. */
const heights = new Map();
const boxesIn = (root) => [...root.querySelectorAll("textarea[id], .md")].map((node) => [node.querySelector("textarea")?.id ?? node.id, node]).filter(([, node]) => node.matches(".md") || !node.closest(".md"));
// A redraw would take the box away from under the mouse that is dragging its corner.
let held = null;
const letGo = () => {
  const { stale } = held ?? {};
  held = null;
  if (stale) document.dispatchEvent(new Event("stale"));
};
addEventListener("pointerdown", (event) => { const node = event.target.closest?.("textarea, .md"); held = node ? { node, stale: false } : null; }, true);
addEventListener("pointerup", letGo, true);
// Browsers do not always tell that a corner was let go.
addEventListener("pointermove", (event) => { if (held && !event.buttons) letGo(); }, true);
// What is folded away has no place to keep, and the browser takes long to measure it.
const scrollers = (root) => [...root.querySelectorAll("[data-scroll]")].filter((node) => !node.closest("details:not([open])"));
/** Where each part was scrolled to. The browser forgets that when another tab takes the place of this one. */
const spots = new WeakMap();
const spotOf = (s) => ({ top: s.scrollTop, left: s.scrollLeft, end: s.scrollHeight - s.scrollTop - s.clientHeight < 60 });
addEventListener("scroll", ({ target }) => { if (target.dataset?.scroll && target.isConnected && target.clientHeight) spots.set(target, spotOf(target)); }, true);
const lastSpot = (s) => (s.scrollTop || s.scrollLeft ? spotOf(s) : spots.get(s) ?? spotOf(s));
/** Parts that are drawn once and used again. They stand in a new drawing as an empty mark, because putting the part itself there would take it off the page. */
const marks = new WeakMap();
const reused = new WeakSet();
export function reuse(node) {
  const mark = el("i");
  mark.className = "reused";
  marks.set(mark, node);
  reused.add(node);
  return mark;
}
/** A drawn part with its reused parts in place of their marks. */
function whole(node) {
  const part = marks.get(node);
  if (part) {
    if (!part.isConnected) part.classList.remove("found");
    return part.isConnected ? part : whole(part);
  }
  if (node.nodeType === 1) for (const mark of node.querySelectorAll("i.reused")) if (marks.has(mark)) mark.replaceWith(whole(mark));
  return node;
}
const HANDLERS = ["onclick", "onchange", "oninput", "onsubmit", "onkeydown", "onpointerdown", "ontoggle", "ondblclick", "ondragstart", "ondragover", "ondragleave", "ondrop", "onpaste", "onerror", "onload"];
const FIELD = "input, select, textarea, .md";
/** Fields and what stands beside them use each other, so they are only ever replaced together. */
const together = (node) => node.matches(`form, label, ${FIELD}`) || [...node.children].some((child) => child.matches(`label, .pick, ${FIELD}`));
/** How each form and field was drawn. Browsers and their extensions add things of their own to the page, so the page itself does not tell. */
const looks = new WeakMap();
const lookOf = (node) => `${node.outerHTML}\n${[node, ...node.querySelectorAll("input, select, textarea")].map((one) => one.value).join("\n")}\n${ticks(node)}`;
function noteLooks(drawn) {
  for (const root of drawn) if (root.nodeType === 1) for (const one of [root, ...root.querySelectorAll(`form, label, .pick, ${FIELD}`)]) {
    let top = null;
    for (let node = one; node; node = node === root ? null : node.parentElement) if (together(node)) top = node;
    if (top && !looks.has(top)) looks.set(top, lookOf(top));
  }
}
/** A form that is drawn the same stays, with what is typed in it. Making it again costs time, and password managers search every new one. */
const sameForm = (old, now) => looks.has(old) && looks.get(old) === looks.get(now) && ticks(old) === ticks(now)
  // A file that was chosen is sent at once, so its field starts empty again.
  && ![...old.querySelectorAll("input[type=file]")].some((one) => one.files.length)
  && [...now.querySelectorAll("i.reused")].every((mark) => old.contains(marks.get(mark)));
const ticks = (node) => [...node.querySelectorAll("input")].map((one) => one.checked).join();
const nameOf = (node) => (node.nodeType !== 1 ? "" : node.id || node.dataset.message || node.dataset.rows?.split(" ")[0] || node.dataset.member || node.dataset.task || "");
/** Makes the old node the same as the new one. Says no when the new one must take its place. */
function become(old, now) {
  if (old.nodeType === 3) {
    // Adding to a text keeps what is selected in it.
    if (old.data !== now.data) { if (now.data.startsWith(old.data)) old.appendData(now.data.slice(old.data.length)); else old.data = now.data; }
    return true;
  }
  if (old.nodeType !== 1) return false;
  if (old.namespaceURI !== "http://www.w3.org/1999/xhtml") return old.isEqualNode(now);
  if (together(old) || together(now)) return sameForm(old, now);
  for (const { name } of [...old.attributes]) if (!now.hasAttribute(name) && !(name === "open" && old.nodeName === "DETAILS") && name !== "data-shown") old.removeAttribute(name);
  // The clock keeps moving pictures in step. A new time would make them jump.
  for (const { name, value } of now.attributes) if (old.getAttribute(name) !== value && !(name === "open" && old.nodeName === "DETAILS") && !(name === "style" && value.includes("--clock") && old.style.getPropertyValue("--clock"))) old.setAttribute(name, value);
  for (const name of HANDLERS) if (old[name] !== now[name]) old[name] = now[name];
  patch(old, [...now.childNodes]);
  return true;
}
/** Changes only what is different in what `root` holds, so what is selected, pointed at or clicked stays. */
function patch(root, drawn) {
  const free = new Map();
  const seen = new Map();
  const kind = (node, count) => {
    const name = `${node.nodeName} ${nameOf(node)}`;
    const n = count.get(name) ?? 0;
    count.set(name, n + 1);
    return `${name} ${n}`;
  };
  for (const node of root.childNodes) if (!reused.has(node)) free.set(kind(node, seen), node);
  const count = new Map();
  const goal = drawn.map((node) => {
    if (marks.has(node)) return whole(node);
    const old = free.get(kind(node, count));
    return old && become(old, node) ? old : whole(node);
  });
  const stays = new Set(goal);
  for (const node of [...root.childNodes]) if (!stays.has(node)) node.remove();
  let at = root.firstChild;
  for (const node of goal) {
    if (node === at) at = at.nextSibling;
    else root.insertBefore(node, at);
  }
}
let settled = null;
/** Call this at every step of a resize. A conversation that was at its newest message is there again afterwards. */
export function resizing() {
  if (settled) clearTimeout(settled.timer);
  else {
    settled = { ends: [...document.querySelectorAll(".messages")].filter((s) => s.clientHeight && spotOf(s).end) };
    document.body.classList.add("resizing");
  }
  settled.timer = setTimeout(() => {
    const { ends } = settled;
    settled = null;
    document.body.classList.remove("resizing");
    for (const s of ends) s.scrollTop = s.scrollHeight;
  }, 200);
}
addEventListener("resize", resizing);
/** A redraw would close a list that somebody is choosing from. So it waits, and comes when the list is closed. */
let chosen = 0;
addEventListener("pointerdown", ({ target }) => { if (target.closest?.("select")) chosen = Date.now(); }, true);
addEventListener("change", () => { chosen = 0; }, true);
let waits = null;
function choosing(root) {
  const list = document.activeElement;
  if (list?.nodeName !== "SELECT" || !root.contains(list)) return false;
  // Older browsers do not say whether it is open.
  if (!(CSS.supports("selector(:open)") ? list.matches(":open") : Date.now() - chosen < 10_000)) return false;
  waits ??= setInterval(() => {
    if (choosing(document)) return;
    clearInterval(waits);
    waits = null;
    document.dispatchEvent(new Event("stale"));
  }, 150);
  return true;
}
/** The open step that somebody reads in a chat, or the comment in a task, and how high it stands on the screen. */
function readsIn(root) {
  const chat = root.querySelector(".messages, .task-body");
  if (!chat) return null;
  const { top, bottom } = chat.getBoundingClientRect();
  // At the start of the comments a new one may push the others down, because that is where it is read.
  const comments = [...chat.querySelectorAll(".comment[id]")];
  const past = comments.length && comments[0].getBoundingClientRect().top < top ? comments : [];
  for (const step of [...chat.querySelectorAll("details.step[open][id]"), ...past]) {
    const at = step.getBoundingClientRect();
    if (at.height && at.bottom > top && at.top < bottom) return { id: step.id, top: at.top };
  }
  return null;
}
export function redraw(root, subject, build) {
  const same = root.dataset.subject === subject;
  if (same && choosing(root)) return;
  // Nothing moves under someone who is typing in the editor.
  const writing = same && root.querySelector(".rich:focus, .rich[data-busy]");
  if (writing) return void (writing.dataset.stale = "1");
  if (same && held && root.contains(held.node)) return void (held.stale = true);
  for (const [id, node] of boxesIn(root)) if (node.style.height) heights.set(id, node.style.height);
  const old = new Map(fieldsIn(root).map((f) => [f.id, f]));
  const folds = new Map([...root.querySelectorAll("details[id]")].map((d) => [d.id, d.open]));
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const cursor = active && [active.selectionStart, active.selectionEnd];
  const scrolls = new Map(scrollers(root).map((s) => [s.dataset.scroll, lastSpot(s)]));
  const reads = same ? readsIn(root) : null;
  const drawn = build().flat().filter(present).map((node) => (typeof node === "object" ? node : document.createTextNode(node)));
  noteLooks(drawn);
  const editors = new Set(root.querySelectorAll(".md"));
  if (same) patch(root, drawn);
  else root.replaceChildren(...drawn.map(whole));
  if (!same) root.dataset.subject = subject;
  for (const [id, node] of boxesIn(root)) if (heights.has(id)) node.style.height = heights.get(id);
  for (const f of fieldsIn(root)) {
    const before = old.get(f.id);
    if (before && before.value !== before.dataset.original) f.value = before.value;
    else if (!before && f.dataset.draft) f.value = localStorage.getItem(f.dataset.draft) ?? f.value;
  }
  for (const d of root.querySelectorAll("details[id]")) if (folds.has(d.id) && d.open !== folds.get(d.id)) d.open = folds.get(d.id);
  for (const editor of root.querySelectorAll(".md")) if (!same || !editors.has(editor)) editor.fill();
  if (active?.id && !active.isConnected && $(active.id)) {
    $(active.id).focus({ preventScroll: true });
    if (typeof cursor[0] === "number") $(active.id).setSelectionRange?.(...cursor);
  }
  for (const s of scrollers(root)) {
    const was = scrolls.get(s.dataset.scroll);
    const follow = s.matches(".messages, .follow") && (!same || !was || was.end);
    const step = reads && s.matches(".messages, .task-body") ? $(reads.id) : null;
    // What is read stays where it is, also when more comes above or below it.
    if (step && s.contains(step) && step.getClientRects().length) {
      s.scrollTop = was?.top ?? s.scrollTop;
      s.scrollTop += step.getBoundingClientRect().top - reads.top;
    } else if (follow) s.scrollTop = s.scrollHeight;
    else if (was && (same || s.classList.contains("list"))) Object.assign(s, { scrollTop: was.top, scrollLeft: was.left });
    if (s.clientHeight) { spots.set(s, spotOf(s)); if (!("shown" in s.dataset)) s.dataset.shown = ""; }
    else if (same && was) spots.set(s, was);
  }
}

export function select(id, values, labels = {}, chosen = values[0]) {
  const node = el("select", { id }, ...values.map((v) => el("option", { value: v, textContent: labels[v] ?? v })));
  node.value = chosen ?? "";
  node.dataset.original = node.value;
  return node;
}
export function dialog(className, ...children) {
  const node = el("dialog", { className, onclose: () => { document.body.append($("status")); node.remove(); } }, ...children);
  document.body.append(node);
  node.showModal();
  return node;
}
// Making one of these takes long, and a page shows hundreds of times.
const CLOCK = new Intl.DateTimeFormat([], { timeStyle: "short" });
const DATE = new Intl.DateTimeFormat([], { dateStyle: "short", timeStyle: "short" });
export const time = (value) => {
  const date = new Date(value);
  return (date.toDateString() === new Date().toDateString() ? CLOCK : DATE).format(date);
};
/** Only the time of day, for a row in something that shows its own date. */
export const timeOfDay = (value) => CLOCK.format(new Date(value));
export const base64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
  reader.onerror = () => reject(new Error("This file could not be read."));
  reader.readAsDataURL(blob);
});
const KINDS_OF_PICTURE = { iVBO: "png", "/9j/": "jpeg", R0lG: "gif", UklG: "webp" };
/** An address for a picture. Without its type a new tab shows it as text. Anything else gets no type, so that a page or an SVG in it cannot run as a part of the board. */
export const pictureUrl = (base64) => { const kind = KINDS_OF_PICTURE[base64.slice(0, 4)]; return URL.createObjectURL(new Blob([bytes(base64)], kind ? { type: `image/${kind}` } : {})); };
export const bytes = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
