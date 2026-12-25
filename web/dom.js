// Small helpers. Text from agents is only ever set as text, never as HTML.
export const $ = (id) => document.getElementById(id);

const present = (child) => child !== null && child !== undefined && child !== false && child !== "";
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (key.startsWith("aria-") || key.startsWith("data-") || key === "popovertarget") node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.flat().filter(present));
  return node;
}
const ICONS = {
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
  vm: "M3 5h18v11H3zM8 20h8M12 16v4",
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5M6 11l6-6 6 6",
  stop: "M6 6h12v12H6z",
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
  }).catch(() => { throw new Error("The board is not running. Double-click \"Start board\" to start it."); });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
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
export function clear(...ids) {
  for (const id of ids) $(id).value = $(id).dataset.original;
}
const fieldsIn = (root) => [...root.querySelectorAll("input[id]:not([type=file]):not([type=checkbox]), textarea[id], select[id]")];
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
export function redraw(root, subject, build) {
  const same = root.dataset.subject === subject;
  // Nothing moves under someone who is typing in the editor.
  const writing = same && root.querySelector(".rich:focus, .rich[data-busy]");
  if (writing) return void (writing.dataset.stale = "1");
  if (same && held && root.contains(held.node)) return void (held.stale = true);
  for (const [id, node] of boxesIn(root)) if (node.style.height) heights.set(id, node.style.height);
  const old = new Map(fieldsIn(root).map((f) => [f.id, f]));
  const folds = new Map([...root.querySelectorAll("details[id]")].map((d) => [d.id, d.open]));
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const cursor = active && [active.selectionStart, active.selectionEnd];
  const scrolls = new Map(scrollers(root).map((s) => [s.dataset.scroll, {
    top: s.scrollTop, left: s.scrollLeft, end: s.scrollHeight - s.scrollTop - s.clientHeight < 60,
  }]));
  root.replaceChildren(...build().flat().filter(present));
  root.dataset.subject = subject;
  for (const [id, node] of boxesIn(root)) if (heights.has(id)) node.style.height = heights.get(id);
  for (const f of fieldsIn(root)) {
    const before = old.get(f.id);
    if (before && before.value !== before.dataset.original) f.value = before.value;
  }
  for (const d of root.querySelectorAll("details[id]")) if (folds.has(d.id)) d.open = folds.get(d.id);
  for (const editor of root.querySelectorAll(".md")) editor.fill();
  if (active?.id && $(active.id)) {
    $(active.id).focus({ preventScroll: true });
    if (typeof cursor[0] === "number") $(active.id).setSelectionRange?.(...cursor);
  }
  for (const s of scrollers(root)) {
    const was = scrolls.get(s.dataset.scroll);
    const follow = s.matches(".messages, .follow") && (!same || !was || was.end);
    if (follow) s.scrollTop = s.scrollHeight;
    else if (was && (same || s.classList.contains("list"))) Object.assign(s, { scrollTop: was.top, scrollLeft: was.left });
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
export const time = (value) => {
  const date = new Date(value);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString([], today ? { timeStyle: "short" } : { dateStyle: "short", timeStyle: "short" });
};
export const base64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
  reader.onerror = () => reject(new Error("This file could not be read."));
  reader.readAsDataURL(blob);
});
export const bytes = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
