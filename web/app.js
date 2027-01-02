// The leader's page. Every view has its own list on the left and lives in a pane that can be moved.
import { $, act, base64, bytes, call, clear, dialog, edited, el, field, have, icon, merged, nothingYet, pictureUrl, redraw, resizing, reuse, say, secret, select, ticked, time, timeOfDay } from "./dom.js";
import { COMPACTS, describe, looked, numbered, planned, spoken } from "./commands.js";
import { formatted, markdown } from "./editor.js";
import { attachedPath, splitFiles, withFiles } from "./markdown.js";
import { face, person } from "./faces.js";
import { canBeFirst, differs, exceptionWords, inOrder, limitState, paceOf, permissionLayers, pickChoices, plansAtTop, roleWords, workspace } from "./layout.js";
import { loadPanel } from "./load.js";
import { qr } from "./qr.js";
import { terminal } from "./terminal.js";
import { deviceCode, lastWords } from "./device.js";

let state = null;
const sofar = nothingYet();
const VIEWS = {
  chat: { title: "Chat", icon: "chat", side: chatSide, main: chatMain, subject: () => `${chat.place} ${chat.panel}` },
  tasks: { title: "Kanban", icon: "board", side: tasksSide, main: tasksMain, subject: () => `${board.filter} ${board.edit}` },
  files: { title: "Files", icon: "folder", side: filesSide, main: filesMain, subject: () => `${files.path} ${files.version}` },
  vms: { title: "VMs", icon: "vm", side: () => [], main: machinesPage, subject: () => `vms ${machine.open}` },
  setup: { title: "Settings", icon: "sliders", side: setupSide, main: setupMain, subject: () => team.page },
};
/** The line between two parts, to drag. The page can draw it again during a drag, so the document listens. */
const splitter = (name) => el("div", { className: `split ${name === "beside" ? "right" : ""}`, title: "Drag to resize. Double-click for the usual width", "data-width": name });
/** Gives a part the width that was chosen for it, if any. */
function showWidth(name, root = panes[name.slice(5)]?.root) {
  const width = localStorage.getItem(`width-${name}`);
  if (name === "beside") {
    beside = Number(width) || 340;
    for (const node of document.querySelectorAll(".talk.with-panel")) node.style.setProperty("--beside", `${beside}px`);
    return;
  }
  const { style } = root;
  if (width) style.setProperty("--list", `${width}px`);
  else style.removeProperty("--list");
}
/** How wide the panel beside a conversation is. */
let beside = Number(localStorage.getItem("width-beside")) || 340;
/** Once a small window took width from the panel, it stays that narrow. So a window that grows gives the room to the conversation. */
const giving = new ResizeObserver(([{ target }]) => {
  const width = target.querySelector(":scope > .beside")?.offsetWidth;
  if (!width || target.offsetWidth <= 640 || width >= beside) return;
  beside = Math.max(220, width);
  target.style.setProperty("--beside", `${beside}px`);
});
/** A conversation, and the panel beside it if one is open. */
function talkWith(main, panel) {
  const node = el("div", { className: `talk ${panel ? "with-panel" : ""}` }, main, ...(panel ? [panel, splitter("beside")] : []));
  if (panel) node.style.setProperty("--beside", `${beside}px`);
  return node;
}
document.addEventListener("pointerdown", (down) => {
  const node = down.target.closest?.(".split");
  if (!node || down.button) return;
  down.preventDefault();
  const name = node.dataset.width;
  const right = name === "beside";
  const edge = node.parentElement.getBoundingClientRect();
  const stop = new AbortController();
  document.body.classList.add("splitting");
  const end = () => { stop.abort(); document.body.classList.remove("splitting"); };
  document.addEventListener("pointermove", (event) => {
    if (!event.buttons) return end();
    resizing();
    const width = right ? edge.right - event.clientX : event.clientX - edge.left;
    localStorage.setItem(`width-${name}`, String(Math.round(right ? Math.max(220, Math.min(width, edge.width - 340)) : Math.max(150, Math.min(width, edge.width * 0.6)))));
    showWidth(name);
  }, { signal: stop.signal });
  for (const kind of ["pointerup", "pointercancel"]) document.addEventListener(kind, end, { signal: stop.signal });
});
document.addEventListener("dblclick", (event) => {
  const name = event.target.closest?.(".split")?.dataset.width;
  if (!name) return;
  localStorage.removeItem(`width-${name}`);
  showWidth(name);
});
/** The panel is what is open beside an agent's conversation: its activity, its settings or nothing. */
const chat = { place: "#general", history: [], /** What the message in the box is about: whole messages, or parts of them. */ cites: [], /** What goes along with it. */ files: [], panel: "" };
const board = { filter: "all", who: "", edit: false };
/** The open page of Agents: "all", "seat dev-a" or "role 2". */
/** The open page of Settings, and its file. */
const team = { page: "project", file: null };
/** What is new in the version that runs, and the version that this page asked for. */
const news = { of: null, text: "", updating: null };
/** The VM whose settings are open, "+" for a new one, with what is ticked there. */
const machine = { open: null, ticks: new Set(), usual: false, last: null, seat: null };
/** The agent whose conversation is open: its live output, and what happened with it. */
const live = { seat: null, rev: 0, rows: new Map(), agent: null, events: [] };
const files = { path: null, version: null, open: null };
/** What is selected in each view. The browser keeps it, so the page opens where you left it. */
const SELECTED = { chat: [[chat, "place"], [chat, "panel"]], tasks: [[board, "filter"], [board, "who"]], files: [[files, "path"]], vms: [], setup: [[team, "page"]] };
const selected = (view, key) => (["place", "filter", "path"].includes(key) ? `selected-${view}` : `selected-${view}-${key}`);
for (const [view, all] of Object.entries(SELECTED)) for (const [holder, key] of all) holder[key] = localStorage.getItem(selected(view, key)) ?? holder[key];
// The Kanban had one list of goals and people before.
if (board.filter.startsWith("by ")) board.filter = "all";
function remember() {
  // A view that is open in its own window is remembered by that window.
  for (const view of space.shown()) for (const [holder, key] of SELECTED[view]) {
    if (holder[key] === null) localStorage.removeItem(selected(view, key));
    else localStorage.setItem(selected(view, key), holder[key]);
  }
}

const only = new URLSearchParams(location.search).get("only");
const alone = Object.hasOwn(VIEWS, only ?? "") ? only : null;
const LAYOUTS = {
  "Side by side": { dir: "row", at: 0.5, a: "chat", b: "tasks" },
  "Kanban on top": { dir: "col", at: 0.45, a: "tasks", b: "chat" },
  "With files": { dir: "row", at: 0.5, a: "chat", b: { dir: "col", at: 0.5, a: "tasks", b: "files" } },
};

// ---- panes ----

/** Opens a view in a browser window of its own, in the middle of this one. */
function popOut(view) {
  const [width, height] = [Math.min(1000, outerWidth), Math.min(800, outerHeight)];
  const place = `left=${Math.round(screenX + (outerWidth - width) / 2)},top=${Math.round(screenY + (outerHeight - height) / 2)}`;
  if (open(`/?only=${view}`, `board-${view}`, `popup,width=${width},height=${height},${place}`)) space.hide(view);
}
const panes = Object.fromEntries(Object.entries(VIEWS).map(([view, { title }]) => {
  const parts = { side: el("nav", { className: "side", "aria-label": title }), main: el("div", { className: "main-part" }) };
  const tool = (name, picture, label, onclick) => el("button", { className: `tool ${name}`, title: label, "aria-label": `${title}: ${label}`, onclick }, icon(picture));
  parts.bar = el("header", { className: "pane-bar", title: "Drag to move" }, el("h2", {}, icon(VIEWS[view].icon), title), alone ? null : el("div", { className: "tools" },
    tool("to-float", "window", "Float over the page", () => space.float(view)),
    tool("to-dock", "dock", "Dock at the side", () => space.dock(view)),
    tool("", "out", "Move to a separate browser window", () => popOut(view)),
    tool("", "close", "Close", () => space.hide(view))));
  parts.root = el("section", { className: "pane", "aria-label": title, "data-view": view }, parts.bar, el("div", { className: "pane-body" }, parts.side, parts.main, splitter(`list-${view}`)));
  showWidth(`list-${view}`, parts.root);
  parts.root.addEventListener("pointerdown", () => space.used(view), true);
  return [view, parts];
}));
const space = workspace($("space"), {
  known: Object.keys(VIEWS),
  start: alone ?? "chat",
  key: alone ? null : "layout",
  pane: (view) => panes[view].root,
  changed: () => { if (state) act(refresh)(); },
  onresize: resizing,
});
if (!alone) for (const [view, { bar }] of Object.entries(panes)) space.draggable(bar, view);

/** The version of this page. The board may have a newer one by now. */
let opened;
async function refresh() {
  const before = state;
  state = merged(sofar, await call("state", { have: have(sofar) }));
  opened ??= state.page;
  if (state.release?.last?.failed) news.updating = null;
  for (const vm of state.vms) if (vm.state === "ready" && before?.vms.some((old) => old.name === vm.name && old.fresh)) say(`${vmTitle(vm.name)} is ready.`);
  const shown = space.shown();
  if (shown.includes("chat")) {
    await loadAgent();
    chat.history = await call("history", { place: chat.place });
    if (document.visibilityState === "visible" && unreadIn(chat.place)) {
      await call("seen", { place: chat.place });
      for (const n of state.notifications) if (n.place === chat.place) n.unread = false;
      state.places.find((p) => p.place === chat.place).unread = 0;
    }
  }
  if (shown.includes("files")) await loadFile();
  if (shown.includes("setup")) await loadSetupFile();
  if (shown.includes("setup") && team.page === "version" && news.of !== state.release?.version) Object.assign(news, { of: state.release.version, text: (await call("changes")).text });
  if (openTask) await loadLog();
  // An old page works less and less well with a new board. Nobody is looking, and nothing is half written.
  if (state.page !== opened && (document.hidden || news.updating && state.release.version === news.updating) && !document.querySelector("dialog[open]") && !edited(document)) return location.reload();
  render();
}
function render() {
  remember();
  drawBar();
  drawAlerts();
  for (const view of space.shown()) {
    const { side, main } = panes[view];
    redraw(side, view, VIEWS[view].side);
    // A redraw would drop the text that is selected in a message, or take away what is being clicked, so it waits.
    held = view === "chat" && main.dataset.subject === VIEWS.chat.subject() && (pressing || Boolean(citable()));
    if (held) continue;
    redraw(main, VIEWS[view].subject(), VIEWS[view].main);
    for (const node of main.querySelectorAll(".talk.with-panel")) {
      node.style.setProperty("--beside", `${beside}px`);
      giving.observe(node);
    }
  }
  drawTask();
}
let held = false;
/** The part of one message that is selected, and its bubble. */
function citable() {
  const spot = getSelection();
  if (!spot.rangeCount || spot.isCollapsed) return null;
  const bubble = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest(".bubble");
  const from = bubble(spot.anchorNode);
  const text = spot.toString().trim();
  // A triple click ends the selection at the start of what comes next.
  return from && text && (bubble(spot.focusNode) === from || from.textContent.replace(/\s+/g, "").includes(text.replace(/\s+/g, ""))) ? { bubble: from, text, spot } : null;
}
const citeButton = el("button", { id: "cite", className: "with-icon", hidden: true, title: "Put this part in your message", onpointerdown: (event) => event.preventDefault(), onclick: () => cite() }, icon("quote"), "Cite");
document.body.append(citeButton);
let pressing = false;
function offerCite() {
  const now = pressing || !$("message") ? null : citable();
  citeButton.hidden = !now;
  if (now) {
    const lines = [...now.spot.getRangeAt(0).getClientRects()].filter((r) => r.width);
    const box = now.spot.getRangeAt(0).getBoundingClientRect();
    const view = now.bubble.closest(".messages").getBoundingClientRect();
    citeButton.hidden = box.bottom < view.top || box.top > view.bottom;
    // Above the selection, or under it when there is no room.
    const { offsetWidth: width, offsetHeight: height } = citeButton;
    const above = box.top - height - 6;
    citeButton.style.left = `${Math.max(view.left + 4, Math.min(lines[0]?.left ?? box.left, view.right - width - 12))}px`;
    citeButton.style.top = `${above >= view.top ? above : Math.min(box.bottom + 6, view.bottom - height - 4)}px`;
  }
  if (held && !pressing && !citable()) render();
}
function cite() {
  const now = citable();
  if (!now) return;
  const holder = now.bubble.closest("[data-message]");
  const text = now.text.split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
  chat.cites.push({ id: holder?.dataset.message ?? null, name: now.bubble.dataset.from, text });
  getSelection().removeAllRanges();
  render();
  $("message").focus();
}
document.addEventListener("selectionchange", offerCite);
document.addEventListener("scroll", offerCite, true);
document.addEventListener("pointerdown", (event) => {
  if (citeButton.contains(event.target)) return;
  pressing = Boolean(event.target.closest?.(".bubble"));
  // What a button changes must show at once.
  if (event.target.closest?.("button, summary")) getSelection().removeAllRanges();
}, true);
const released = () => { pressing = false; setTimeout(offerCite); };
for (const over of ["pointerup", "pointercancel"]) document.addEventListener(over, released, true);
// Browsers do not always tell that a scroll bar was let go.
document.addEventListener("pointermove", (event) => { if (pressing && !event.buttons) released(); }, true);
/** Shows a view with a change to what it displays. */
const go = (view, change = () => {}) => act(async () => {
  await change();
  space.reveal(view);
  await refresh();
});

const PROVIDERS = { mistral: ["Mistral Vibe", "/mistral.svg"], claude: ["Claude Code", "/claude.svg"], codex: ["Codex", "/codex.svg"] };
const WINDOWS = { session: "These 5 hours", day: "Today", week: "This week", month: "This month" };
const percent = (n) => (n > 0 && n < 1 ? "under 1%" : `${Math.round(n)}%`);
const PACE = { ahead: "Ahead of pace", on: "On pace", under: "Under pace" };
/** A time that is still to come, in its two biggest parts. */
function lasts(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const all = [[Math.floor(minutes / 1440), "day"], [Math.floor(minutes / 60) % 24, "hour"], [minutes % 60, "minute"]];
  const first = all.findIndex(([count]) => count);
  return all.slice(first, first + 2).filter(([count]) => count).map(([count, unit]) => `${count} ${unit}${count === 1 ? "" : "s"}`).join(" ");
}
/** Whether a plan lasts until it starts again, when it is used as until now. */
function paceLine(w, day) {
  const pace = paceOf(w, Date.now());
  if (!pace || w.percent >= 100) return null;
  const then = pace.out ? `At this rate it runs out ${day(pace.out)}` : !pace.end ? null : `At this rate ${percent(pace.end)} is used by then`;
  return el("p", { className: `muted pace ${pace.word === "ahead" ? "ahead" : ""}` }, el("strong", { textContent: PACE[pace.word] }), then ? `. ${then}` : "");
}
/** `gone` marks how much would be used by now at an even pace. */
const LOOKS = { ok: "", early: "high", full: "full" };
const meter = (w) => { const { state: look, percent: used, gone } = limitState(w, Date.now()); return el("span", { className: `meter ${LOOKS[look]}`, "aria-hidden": "true" }, el("i", { style: `width: ${Math.min(100, used)}%` }), gone ? el("b", { style: `left: ${gone * 100}%` }) : null); };
/** A click beside the card closes it, also one on its button, which must not open it again. */
let usageWasOpen = null;
/** How the top bar shows the plans. Each device has its own choice. */
const USAGE_LOOKS = { bars: "Upright bars", wide: "Wide bars", numbers: "Numbers", quiet: "Only trouble" };
const USAGE_SIZES = { normal: "Normal", large: "Large" };
const usageSet = (name, all) => { const kept = localStorage.getItem(`usage-${name}`); return Object.hasOwn(all, kept) ? kept : Object.keys(all)[0]; };
const phone = matchMedia("(max-width: 760px)");
phone.addEventListener("change", () => { if (state) render(); });
/** A time to come in one short word, such as 50 min. */
const shortly = (ms) => { const minutes = Math.max(1, Math.round(ms / 60_000)); return minutes < 90 ? `${minutes} min` : minutes < 2880 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`; };
const backAt = (at) => new Date(at).toLocaleString([], at - Date.now() < 20 * 3_600_000 ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
const trouble = ({ state: look, at, percent: used }) => (look === "full" ? (at ? `back ${backAt(at)}` : "used up") : at ? `out in ${shortly(at - Date.now())}` : `${percent(used)} used`);
/** On a phone it stands under the bars, so it is only the time. */
const shortTrouble = (bar) => (bar.state === "ok" ? null : !bar.at ? percent(bar.percent) : bar.state === "full" ? backAt(bar.at) : shortly(bar.at - Date.now()));
/** A button for each program, with all limits of its plans. Only one that runs out before it starts again has a colour. */
function usageButtons() {
  const small = phone.matches, size = usageSet("size", USAGE_SIZES);
  const wanted = usageSet("look", USAGE_LOOKS), look = small && wanted !== "quiet" ? "bars" : wanted;
  const plans = state.usage ?? [], limits = plans.reduce((sum, plan) => sum + plan.windows.length, 0);
  // With too many for a phone, each program shows only the limit that matters most.
  const few = small && limits > 8;
  const all = plansAtTop(plans, Date.now(), few ? 1 : innerWidth <= (look === "bars" ? 1250 : 1700) ? (look === "bars" ? 2 : 1) : look === "bars" ? 3 : 2);
  const bar = (one) => (look === "numbers" ? el("span", { className: `number ${LOOKS[one.state]}`, textContent: percent(one.percent) })
    : el("span", { className: `${look === "wide" ? "level" : "upright"} ${LOOKS[one.state]}` }, el("i", { style: `${look === "wide" ? "width" : "height"}: ${Math.min(100, Math.max(6, one.percent))}%` }), look === "wide" && one.gone ? el("b", { style: `left: ${one.gone * 100}%` }) : null));
  const button = (of, said, look, ...parts) => el("button", { id: `plans-${of}`, className: `usage ${small ? "compact" : ""} ${size} ${look}`, title: said, "aria-label": `Usage. ${said}`, onpointerdown: () => { usageWasOpen = document.querySelector(".usage-card")?.dataset.of; }, onclick: usageCard(of) }, ...parts);
  const shown = all.filter((plan) => look !== "quiet" || plan.accounts[0].worst.state !== "ok").map((plan) => {
    const { worst } = plan.accounts[0], name = PROVIDERS[plan.provider][0];
    const said = plan.accounts.map((one) => `${name}: ${one.limits.map((limit) => `${WINDOWS[limit.name] ?? limit.name} ${percent(limit.percent)}${limit.state === "ok" ? "" : `, ${trouble(limit)}`}`).join("; ")}`).join("\n");
    const bars = look === "quiet" ? [] : plan.accounts.map(({ limits: own, worst: most }) => el("span", { className: `limits ${look}` }, ...(few || (look === "numbers" && plan.accounts.length > 1) ? [most] : own).map(bar)));
    const logo = el("img", { src: PROVIDERS[plan.provider][1], alt: "" }), words = worst.state === "ok" ? null : el("em", { className: LOOKS[worst.state], textContent: small ? shortTrouble(worst) : trouble(worst) });
    return button(plan.provider, said, LOOKS[worst.state], ...(small ? [bars.length ? el("span", { className: "plan-bars" }, ...bars) : null, el("span", { className: "plan-bars" }, logo, words)] : [logo, ...bars, plan.more ? el("small", { textContent: `+${plan.more}` }) : null, words]));
  });
  // The quiet one still leads to all plans.
  return all.length ? el("div", { id: "usage" }, look === "quiet" ? button("all", "How much of your plans is used", "", icon("gauge")) : null, ...shown) : null;
}
/** The choice stands where the plans are. */
function usageLooks() {
  const choose = (name, all, words) => el("label", {}, words, el("select", { id: `usage-${name}`, onchange: ({ target }) => { localStorage.setItem(`usage-${name}`, target.value); render(); } },
    ...Object.entries(all).map(([value, textContent]) => el("option", { value, textContent, selected: value === usageSet(name, all) }))));
  // A phone has no room for the wider ones.
  const looks = phone.matches ? { bars: "Bars", quiet: USAGE_LOOKS.quiet } : USAGE_LOOKS;
  return el("div", { className: "usage-looks" }, choose("look", looks, "At the top"), choose("size", USAGE_SIZES, "Size"));
}
/** The plans of one program, or of all. */
const usageCard = (of) => ({ currentTarget: button }) => {
  const open = document.querySelector(".usage-card");
  if (open?.matches(":popover-open")) open.hidePopover();
  const close = (open?.dataset.of ?? usageWasOpen) === of;
  usageWasOpen = null;
  if (close) return;
  const day = (at) => new Date(at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const card = el("div", { className: "menu usage-card", "data-of": of, popover: "auto", role: "dialog", "aria-label": "Usage", ontoggle: ({ newState }) => { if (newState === "closed") card.remove(); } },
    ...[...Map.groupBy(state.usage.filter((plan) => of === "all" || plan.provider === of), (plan) => plan.provider)].map(([provider, plans]) => {
      const tag = (plan) => (plan.plan ? el("span", { className: "tag", textContent: plan.plan }) : null);
      return el("section", { className: "panel" }, el("div", { className: "plan-name" }, el("img", { src: PROVIDERS[provider][1], alt: "" }), el("strong", { textContent: PROVIDERS[provider][0] }), plans.length === 1 ? tag(plans[0]) : null),
        // The names of the keys only matter to tell several accounts apart.
        ...plans.flatMap((plan) => [plans.length > 1 ? el("div", { className: "plan-name account" }, el("span", { className: "cut", textContent: plan.keys.join(", "), title: `The account of ${plan.keys.join(", ")}` }), tag(plan)) : null,
          ...plan.windows.map((w) => el("div", {}, el("div", { className: "row spread" }, el("span", { textContent: WINDOWS[w.name] ?? w.name }), el("span", { textContent: `${percent(w.percent)} used` })), meter(w),
            el("p", { className: "muted", textContent: w.resets_at ? `Starts again in ${lasts(Date.parse(w.resets_at) - Date.now())}, ${day(w.resets_at)}` : "Starts with the next message" }), paceLine(w, day)))]));
    }),
    el("p", { className: "muted about", textContent: `Everything on an account counts, also what you use yourself. Looked at ${time(Math.min(...state.usage.map((plan) => plan.at)))}.` }), usageLooks());
  document.body.append(card);
  card.showPopover();
  const box = button.getBoundingClientRect();
  card.style.left = `${Math.max(8, Math.min(box.left, innerWidth - card.offsetWidth - 8))}px`;
  card.style.top = `${box.bottom + 6}px`;
};
/** Who is in the middle of something, for a pause. */
const busyNow = () => state.seats.filter((s) => ["busy", "starting"].includes(s.agent?.state));
function pauseButton() {
  // A board from before this has no pause.
  if (state.paused === undefined || !state.seats.some((s) => s.vm)) return null;
  const busy = busyNow().length;
  const words = !state.paused ? "Pause work" : state.paused.updating ? "Updating" : busy ? `Pausing, ${busy} still ${busy === 1 ? "works" : "work"}` : state.paused.leaving ? "Shutting down" : "Paused";
  return el("button", { id: "pause", className: `with-icon ${state.paused ? "high" : ""}`, title: words, "aria-label": words, onclick: pauseWindow }, icon("pause"), el("span", { className: state.paused ? "" : "wide-only", textContent: phone.matches && state.paused ? busy || "" : state.paused && busy ? `Pausing (${busy})` : words }));
}
function pauseWindow() {
  const node = dialog("", el("div", { id: "pausing", className: "stack" }));
  node.addEventListener("close", () => clearInterval(timer));
  const button = (words, action, input, className = "") => el("button", { className, textContent: words, onclick: act(async () => { await call(action, input); await refresh(); if (action === "continue") node.close(); else draw(); }) });
  let shown = "";
  const draw = () => {
    const busy = busyNow();
    const now = JSON.stringify([state.paused, busy.map((s) => [s.name, s.agent.doing])]);
    if (now === shown) return;
    shown = now;
    const { paused } = state;
    $("pausing").replaceChildren(
      el("div", { className: "row spread nowrap" }, el("h1", { textContent: !paused ? "Pause work" : busy.length ? "Waiting for everyone to stop" : "Everyone has stopped" }),
        el("button", { className: "tool", "aria-label": "Close", onclick: () => node.close() }, icon("close"))),
      el("p", { textContent: !paused ? "Everyone saves and stops, and nothing new starts. A command that runs may finish first. They go on where they were."
        : busy.length ? "They finish the command they are on, then stop. What you write to them now is kept." : paused.updating ? "The board updates now." : paused.leaving ? "The board shuts down now." : "It is safe to stop the board or the PC. What you write to them now is kept." }),
      busy.length && paused ? el("ul", { className: "waiting-for" }, ...busy.map((s) => el("li", {}, dot(s), el("strong", { textContent: s.name }), el("span", { className: "muted cut", textContent: s.agent.doing || "Working" })))) : "",
      paused?.updating ? el("p", { className: "muted", textContent: `Version ${paused.updating} comes when the last one has stopped. The board starts again by itself, and everyone goes on.` })
        : paused?.leaving ? el("p", { className: "muted", textContent: "The board shuts down when the last one has stopped. Start it again as usual, then press Continue work." })
        : paused ? "" : el("p", { className: "muted", textContent: "To go on, press Continue work here, also after a shutdown." }),
      el("div", { className: "row" }, ...(!paused ? [button("Pause", "pause", {}, "main"), state.remote?.device ? null : button("Pause, then shut down", "shut_down")]
        : [button("Continue work", "continue", {}, "main"), paused.leaving || state.remote?.device ? null : button("Shut down", "shut_down"), busy.length && !paused.updating && !state.remote?.device ? button("Shut down at once", "shut_down", { now: true }, "plain") : null]).filter(Boolean)));
  };
  const timer = setInterval(draw, 500);
  draw();
}
/** Says that a newer version is out, or how the last update went. */
function releaseButton() {
  const { newer = [], last } = state.release ?? {};
  if (!last && !newer.length) return null;
  const words = last?.failed ? "Update failed" : last ? `Updated to ${last.to}` : "New version";
  return el("button", { id: "release", className: last?.failed ? "bad" : "", title: last ? "How the update went" : `Version ${newer[0].version} is out. See what is new`, textContent: words, onclick: setupPage("version") });
}
/** On a phone the list of a view covers it, until something in it is chosen. */
function listing(on) {
  document.body.classList.toggle("listing", on);
  $("lists")?.setAttribute("aria-expanded", String(on));
}
document.addEventListener("click", ({ target }) => { if (target.closest?.(".side .item, .side .makers button, .side .tool, .views button")) listing(false); });
document.addEventListener("keydown", ({ key }) => { if (key === "Escape") listing(false); });
function drawBar() {
  const shown = space.shown();
  const { yours, still } = urgent(), unread = state.notifications.some((n) => n.unread);
  const words = [yours ? `${yours} waiting for you` : "", still ? `${still} standing still` : ""].filter(Boolean);
  document.title = yours ? `(${yours}) agent-comms` : "agent-comms";
  redraw($("bar"), "bar", () => [
    alone || !VIEWS[shown[0]]?.side ? null : el("button", { id: "lists", "aria-label": "Open the list", "aria-expanded": document.body.classList.contains("listing"), onclick: () => listing(!document.body.classList.contains("listing")) }, icon("menu")),
    el("div", { className: "brand" }, el("img", { src: "/icon.svg", alt: "" }), el("span", { textContent: "agent-comms" })),
    alone ? null : el("nav", { className: "views", "aria-label": "Views" }, ...Object.entries(VIEWS).map(([view, { title, icon: picture }]) => el("span", { className: `tab ${shown.includes(view) ? "open" : ""}` },
      el("button", {
        id: `v-${view}`, "aria-pressed": shown.includes(view), title: `Show ${title}`, onclick: () => space.reveal(view),
      }, icon(picture), title, view === "vms" ? vmBadge() : null),
      el("button", { className: "tool", title: `Open ${title} in a window`, "aria-label": `Open ${title} in a window`, "aria-pressed": space.isFloating(view), onclick: () => space.float(view) }, icon("window"))))),
    state.seats.length ? el("button", { id: "overview", className: "plain overview", title: `What everyone does: ${doingNow().map(([word, seats]) => counted(word, seats)).join(", ")}`, onclick: statusGuide }, ...overview()) : null,
    el("div", { className: "end" },
      pauseButton(),
      usageButtons(),
      el("button", { id: "search", className: "with-icon", title: "Search (Ctrl+K)", "aria-label": "Search", onclick: openSearch }, icon("search"), el("span", { className: "wide-only", textContent: "Search" })),
      releaseButton(),
      state.page !== opened ? el("button", { id: "newer", className: "main", title: "This page has changed since you opened it", textContent: "Update page", onclick: () => location.reload() }) : null,
      alone ? null : el("select", { id: "arrange", "aria-label": "Arrange the panes", onchange: (event) => {
        const next = LAYOUTS[event.target.value];
        event.target.value = "";
        space.arrange(next ? structuredClone(next) : null);
      } }, el("option", { value: "", textContent: "Arrange" }), el("option", { value: "one", textContent: "One at a time" }), ...Object.keys(LAYOUTS).map((name) => el("option", { value: name, textContent: name }))),
      el("button", { id: "bell", className: `bell with-icon ${yours ? "hot" : still ? "slow" : ""}`, popovertarget: "alerts", title: words.join(", ") || "Nothing waits for you", "aria-label": `Alerts: ${words.join(", ") || "nothing waits for you"}` },
        icon("bell"), words.length ? el("span", { className: "wide-only", textContent: words[0] }) : null, words.length ? el("span", { className: `count ${yours ? "hot" : ""} narrow-only`, textContent: yours || still }) : unread ? el("span", { className: "dot", title: "News" }) : null)),
  ]);
  fitOverview();
}
/** The statuses stand there with words when all of them fit, and otherwise as small signs with the number of agents. */
function fitOverview() {
  const bar = $("bar");
  bar.classList.remove("tight");
  const line = bar.querySelector(".overview");
  bar.classList.toggle("tight", phone.matches || Boolean(line) && line.scrollWidth > line.clientWidth + 1);
}
addEventListener("resize", () => { if (state) fitOverview(); });

// ---- alerts ----

/** How long ago, in words. */
const waitedFor = (at) => {
  const minutes = Math.max(1, Math.round((Date.now() - new Date(at)) / 60_000)), hours = Math.round(minutes / 60);
  return minutes < 60 ? `${minutes} min` : hours < 48 ? `${hours} ${hours === 1 ? "hour" : "hours"}` : `${Math.round(hours / 24)} days`;
};
const hourOf = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const sentence = (text) => `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}${/[.!?)]$/.test(text) ? "" : "."}`;
const several = (names) => (names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} others` : names.join(" and "));
/** What goes on only when the leader does something, the oldest first. It stays until that is done. `calm` is no hurry. */
function waitsForYou() {
  const open = (t) => () => showTask(t.id);
  const all = [
    ...goals().filter((g) => asks(g) && waiting(g).length).map((g) => ({ key: `ask ${g.id}`, place: g.id, title: g.title, why: `${waiting(g).length === 1 ? "A question" : `${waiting(g).length} questions`} for you. ${g.questions.meanwhile ? "The team goes on meanwhile." : "The team waits for your answer."}`, at: g.updated, button: "Answer", open: open(g) })),
    ...goals().filter((g) => g.status === "submitted").map((g) => ({ key: `check ${g.id}`, place: g.id, title: g.title, why: "The team says this goal is reached. Try it, then close it or say what is missing.", at: g.updated, button: "Check", open: open(g) })),
    ...state.tasks.filter((t) => t.to_publish).map((t) => ({ key: `publish ${t.id}`, place: t.id, title: t.title, why: "Ready to go online. It needs your yes.", at: t.updated, button: "Publish", open: open(t) })),
    ...(state.requests ?? []).filter((one) => one.kind !== "idea").map((one) => ({ key: `request ${one.id}`, title: requestTitle(one), why: ["write", "repo"].includes(one.kind) ? `${one.author} asks for your yes on GitHub, and cannot go on with this before.` : one.kind === "reply" ? `${one.author} wants to send an answer on GitHub.` : `${one.author} wrote this on GitHub. No agent has seen it.`, at: one.at, button: "Decide", open: () => decideRequest(one) })),
    ...(state.stalled ?? []).filter((one) => one.yours).map((one) => ({ key: `decide ${one.task}`, place: one.task, title: one.title, why: `Needs your decision. ${sentence(one.why)}`, at: one.since, button: "Open", open: open({ id: one.task }) })),
    ...["Not signed in", "No VM"].map((word) => [word, membersWho(word).filter((s) => s.duty === "on")]).filter(([, seats]) => seats.length).map(([word, seats]) => ({ key: `${word} ${seats.length}`, title: several(seats.map((s) => s.name)), why: word === "No VM" ? "Without a VM, so it cannot work." : `Not signed in to ${[...new Set(seats.map(programName))].join(" and ")}, so it cannot work.`, button: "Open", open: openPlace(directPlace(seats[0].name)) })),
  ].sort((a, b) => new Date(a.at ?? 0) - new Date(b.at ?? 0));
  const ideas = (state.requests ?? []).filter((one) => one.kind === "idea");
  if (ideas.length) all.push({ key: "ideas", calm: true, title: ideas.length === 1 ? "An idea from a review" : `${ideas.length} ideas from reviews`, why: "Nobody waits for it. Make a task of what you like.", button: "Look", open: show("all") });
  return all;
}
/** What does not go on, and why. */
function standsStill() {
  const all = [], alike = new Map();
  for (const one of (state.stalled ?? []).filter((one) => !one.yours)) {
    if (one.kind === "agent") {
      // The same trouble of several agents is one line.
      const words = one.until ? `The plan is used up. The board goes on at ${hourOf(one.until)}.` : sentence(one.why);
      const same = alike.get(words);
      if (same) { same.seats.push(...one.seats); same.at = Math.min(same.at, one.since); continue; }
      const row = { key: `agent ${one.seats[0]} ${one.why}`, calm: one.calm, seats: [...one.seats], why: words, at: one.since };
      alike.set(words, row);
      all.push(row);
    } else if (one.kind === "free") all.push({ key: `free ${one.seats[0]}`, calm: one.calm, seats: one.seats, lead: one.seats.length === 1 ? "has nothing to do" : "have nothing to do", why: one.why, at: one.since });
    else if (one.kind === "team") all.push({ key: `team ${one.title}`, title: `The team ${one.title}`, why: one.why, open: setupPage("teams") });
    else all.push({ key: `task ${one.task}`, place: one.task, title: one.title, why: one.why, at: one.since, open: () => showTask(one.task) });
  }
  for (const seat of state.seats.filter((s) => condition(s).word === "VM problem")) all.push({ key: `vm ${seat.name}`, seats: [seat.name], why: `VM problem: ${sentence(condition(seat).more)}` });
  return all.map((one) => (one.seats ? { ...one, title: `${several(one.seats)}${one.lead ? ` ${one.lead}` : ""}`, open: openPlace(directPlace(one.seats[0])) } : one)).sort((a, b) => Number(Boolean(a.calm)) - Number(Boolean(b.calm)));
}
/** Messages to the leader. What still waits stands above them already, and the same words about several agents are one. */
function newsLines(above) {
  const places = new Set(above.map((one) => one.place && `task:${one.place.slice(2)}`).filter(Boolean)), lines = [];
  for (const n of state.notifications.filter((n) => !places.has(n.place))) {
    const [, who, words] = n.place === "#alerts" && /^([a-z0-9-]+): ([\s\S]+)$/.exec(n.text) || [];
    const same = who && lines.find((one) => one.words === words && Math.abs(new Date(one.at) - new Date(n.at)) < 3_600_000);
    if (same) { if (!same.who.includes(who)) same.who.push(who); same.unread ||= n.unread; continue; }
    lines.push({ ...n, who: who ? [who] : null, words });
  }
  // The board writes the time in UTC.
  return lines.map((n) => ({ ...n, text: (n.who ? `${several(n.who)}: ${n.words}` : n.text).replace(/\b(\d\d):(\d\d) UTC\b/g, (_, hours, minutes) => hourOf(new Date(n.at).setUTCHours(hours, minutes))) }));
}
/** What the number on the bell counts. */
function urgent() {
  const count = (all) => all.filter((one) => !one.calm).length;
  return { yours: count(waitsForYou()), still: count(standsStill()) };
}
let told = null, toldWaits = null;
function drawAlerts() {
  const yours = waitsForYou(), still = standsStill(), news = newsLines([...yours, ...still]);
  const close = (open) => (event) => { $("alerts").hidePopover(); open(event); };
  const line = (one, kind) => el("button", { className: `wait ${one.calm ? "calm" : kind}`, onclick: close(one.open) },
    el("span", { className: "wait-words" }, el("strong", { textContent: one.title }), el("span", { textContent: one.why }), one.at ? el("span", { className: "muted", textContent: `${kind === "yours" ? "Waiting" : "For"} ${waitedFor(one.at)}` }) : null),
    one.button ? el("span", { className: "do", textContent: one.button }) : null);
  redraw($("alerts"), "alerts", () => [
    el("div", { className: "row spread" }, el("h2", { textContent: "Alerts" }),
      "Notification" in window && Notification.permission === "default"
        ? el("button", { className: "link", textContent: "Show on my desktop too", onclick: act(async () => { await Notification.requestPermission(); drawAlerts(); }) }) : null),
    el("div", { className: "alert-list", "data-scroll": "alerts" },
      el("h3", { textContent: "Waiting for you" }),
      ...(yours.length ? yours.map((one) => line(one, "yours")) : [el("p", { className: "muted", textContent: "Nothing. The team goes on by itself." })]),
      ...(still.length ? [el("h3", { textContent: "Standing still" }), ...still.map((one) => line(one, "stuck"))] : []),
      el("div", { className: "row spread" }, el("h3", { textContent: "News" }),
        news.some((n) => n.unread) ? el("button", { className: "link", textContent: "Mark all read", onclick: act(async () => { await call("seen", { all: true }); await refresh(); }) }) : null),
      news.length ? null : el("p", { className: "muted", textContent: "When someone writes to you or uses @leader, it stands here." }),
      ...news.map((n) => el("button", { className: `alert ${n.unread ? "new" : ""}`, onclick: close(openAlert(n)) },
        avatar(n.from), el("span", {},
          el("span", { className: "row muted" }, el("strong", { textContent: you(n.from) }), `${n.place === "#alerts" ? "" : `${placeName(n.place)}, `}${time(n.at)}`),
          el("span", { className: "alert-text", textContent: n.text })), n.unread ? el("span", { className: "dot hot", title: "New" }) : null))),
  ]);
  const newest = Math.max(0, ...state.notifications.map((n) => Number(n.id.slice(2))));
  const waits = [...yours, ...still].filter((one) => !one.calm);
  if (told !== null && "Notification" in window && Notification.permission === "granted" && document.visibilityState === "hidden" && !alone) {
    const pop = (title, body, tag, open) => { new Notification(title, { body, icon: "/icon.svg", tag }).onclick = () => { focus(); open(); }; };
    for (const one of waits.filter((one) => !toldWaits.has(one.key)).slice(0, 3)) pop(one.title, one.why, one.key, one.open);
    for (const n of news.filter((i) => i.unread && Number(i.id.slice(2)) > told).slice(0, 3)) pop(`${n.from} in ${placeName(n.place)}`, n.text, n.id, openAlert(n));
  }
  told = Math.max(told ?? 0, newest);
  toldWaits = new Set(waits.map((one) => one.key));
}
const openAlert = (n) => act(async () => {
  await call("seen", { place: n.place });
  if (n.place.startsWith("task:")) showTask(placeName(n.place));
  else await openPlace(n.place)();
});

// ---- shared pieces ----

const placeName = (id) =>
  id.startsWith("task:") ? `T-${id.slice(5)}` : id.startsWith("dm:") ? id.slice(3).split("+").filter((name) => name !== "leader").join(" and ") : id;
const directPlace = (name) => `dm:${["leader", name].sort().join("+")}`;
const unreadIn = (id) => state.places.find((p) => p.place === id)?.unread ?? 0;
const taskOf = (id) => state.tasks.find((t) => t.id === id);
const you = (name) => (name === "leader" ? "You" : name === "board" ? "System" : name);

/** The picture someone chose, or else the face that belongs to the name. */
const drawn = (picture, name) => (picture?.startsWith("data:") ? el("img", { src: picture, alt: "" }) : (name === "leader" ? person : face)(picture ? picture.slice(5) : name));
const avatar = (name) => (name === "board" ? el("span", { className: "avatar board", "aria-hidden": "true" }, icon("bell"))
  : el("span", { className: "avatar", title: you(name), "aria-hidden": "true" }, drawn(state.pictures[name], name)));
/** Makes any picture a small square one. */
async function smallPicture(file) {
  const image = await createImageBitmap(file).catch(() => { throw new Error("This file is not a picture that the browser can read."); });
  const side = Math.min(image.width, image.height);
  const canvas = el("canvas", { width: 160, height: 160 });
  canvas.getContext("2d").drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 160, 160);
  return canvas.toDataURL("image/webp", 0.88);
}
const offered = new Map();
/** Choose a picture for an agent or for yourself. It saves at once. */
function pictureForm(name) {
  const now = state.pictures[name] ?? "";
  const use = (action, input) => act(async () => { await call(action, input()); say("Saved."); await refresh(); });
  const round = offered.get(name) ?? 0;
  const faces = ["", ...Array.from({ length: 11 }, (_, n) => `face:${name}-${round * 11 + n + 1}`)];
  if (now.startsWith("face:") && !faces.includes(now)) faces.splice(1, 1, now);
  const file = el("input", { type: "file", accept: "image/*", hidden: true, onchange: act(async () => {
    if (file.files[0]) await use("picture", ((picture) => () => ({ name, picture }))(await smallPicture(file.files[0])))();
  }) });
  const from = (id, title, hint, type, action, key) => {
    const box = field("input", id, "", { type, placeholder: hint, spellcheck: false });
    return el("form", { onsubmit: act(async () => { await call(action, { [key]: box.value }); clear(id); say("Saved."); await refresh(); }) },
      label(title, el("span", { className: "row nowrap" }, box, el("button", { textContent: "Use" }))));
  };
  return el("div", { className: "stack pictures" },
    el("div", { className: "row" }, el("span", { className: "avatar large" }, drawn(now, name)),
      el("button", { type: "button", className: "with-icon", onclick: () => file.click() }, icon("folder"), "Use your own image"), file),
    ...(name === "leader" ? [el("div", { className: "sizes" },
      from("pic-github", "From GitHub", "Your GitHub name", "text", "picture_github", "account"),
      from("pic-gravatar", "From Gravatar", "Your email address", "email", "picture_gravatar", "email")),
    el("p", { className: "muted", textContent: "Gravatar is a service that links a picture to an email address. The board sends it a code made from your address, not the address itself." })] : []),
    el("div", { className: "faces" }, ...faces.map((one) => el("button", { type: "button", className: "avatar", "aria-pressed": one === now, "aria-label": one ? "Use this face" : "Use the face of the name", onclick: use("picture", () => ({ name, picture: one })) }, drawn(one, name))),
      el("button", { type: "button", textContent: "More", onclick: () => { offered.set(name, round + 1); render(); } })));
}
const BRAIN = "\u{1F9E0}";
const mark = (picture, title = "", moving = false) => inStep(el("span", { className: `mark ${moving ? "moving" : ""} ${moving && picture === BRAIN ? "brain" : ""}`, textContent: picture, title, "aria-hidden": "true" }));
/** The page is drawn again with every new word. The clock keeps what moves from starting over each time. */
function inStep(node) {
  node.style.setProperty("--clock", `-${Date.now() % 16800}ms`);
  return node;
}
/** That an agent is at work, inside its message. What it runs stands below that. */
function atWork(seat) {
  const { word, on } = condition(seat);
  return [dot(seat), el("span", { className: "at-work", textContent: `${word}${on}` }),
    inStep(el("span", { className: "dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")))];
}
/** The fold of an agent at work that has no thoughts to show yet. */
const noThoughts = (seat) => el("details", { id: "o-work", className: "thinking" }, el("summary", {}, ...atWork(seat)), el("div", { className: "steps-in" }, el("p", { textContent: "No thoughts to show yet." })));
/** One line of what it said or thought last, and one of its newest command. The second comes with its first command and then stays, so the message keeps its size while the agent works. The whole text is under Thinking. */
function latest(thinking) {
  const said = thinking?.steps.findLast((step) => step.text)?.text;
  const thought = thinking?.steps.at(-1)?.thoughts.trim().split(/\n{2,}/).at(-1) ?? "";
  const rows = [...live.rows.values()].sort((a, b) => a.id - b.id);
  // That it makes its conversation shorter stands in the status already.
  const tool = rows.slice(rows.findLastIndex((row) => row.kind === "you" || row.kind === "board") + 1).findLast((row) => row.kind === "tool" && !COMPACTS.test(row.title ?? ""));
  const over = tool && ["completed", "failed", "stopped"].includes(tool.status);
  const runs = tool ? describe(tool.title) : null;
  const line = named(short((said || thought).replace(/[`*#>]/g, ""), 300));
  // Selecting a part of it is not a click.
  const unfold = (event) => { if (getSelection().isCollapsed) { const fold = [...event.currentTarget.parentElement.querySelectorAll(".bubble > .thinking")].at(-1); live.folded = fold.open; fold.open = !fold.open; } };
  return [!line ? null : el("p", { className: "latest cut", title: "Show all of it", textContent: line, onclick: unfold }),
    !runs ? null : el("p", { className: "doing runs", onclick: unfold }, mark("\u{1F527}", over ? "Its last command" : "Running", !over), el("span", { className: "words", textContent: runs.words }), runs.command ? el("code", { className: "cut", textContent: runs.command.replace(/\s+/g, " ").slice(0, 200), title: runs.command.slice(0, 1000) }) : null,
      over ? null : inStep(el("span", { className: "spinner", title: "Running", ariaLabel: "Running" })))];
}
const dot = (seat) => {
  const { word, more } = condition(seat);
  return mark(STATUSES[word][0], [word, more].filter(Boolean).join(": "), AT_WORK.includes(word));
};
/** What an agent does now, with its sign. */
const pill = (seat) => {
  const { word, more } = condition(seat);
  return el("span", { className: `status ${AT_WORK.includes(word) ? "good" : ""}`, title: more }, dot(seat), el("span", { className: "cut", textContent: word }));
};
const count = (n, hot = false) => (n ? el("span", { className: `count ${hot ? "hot" : ""}`, textContent: n }) : null);
const heading = (title, note, ...actions) => el("header", { className: "top" },
  el("div", { className: "grow" }, el("h1", { textContent: title }), note ? el("p", { className: "muted", textContent: note }) : null),
  el("div", { className: "row" }, ...actions));
const item = (label, current, onclick, { before, after, strong, member } = {}) =>
  el("button", { className: `item ${strong ? "new" : ""}`, "aria-current": current, "data-member": member, title: label, onclick }, before, el("span", { className: "label", textContent: label }), ...[after].flat());
/** `add` is what the + beside the title does. */
const group = (title, items, add, tool) => (items.length || add ? el("section", {}, title ? el("h3", { className: add || tool ? "adds" : "" }, el("span", { textContent: title }),
  tool ?? null, add ? el("button", { className: "tool", title: add[0], "aria-label": add[0], onclick: () => add[1]() }, icon("plus")) : null) : null, ...items) : null);
/** How the lists of projects and goals are sorted. Each list has its own choice, on this PC. */
const SORTS = { newest: "Newest first", changed: "Last worked on", name: "A to Z" };
const sortOf = (name) => (Object.hasOwn(SORTS, localStorage.getItem(`sort-${name}`)) ? localStorage.getItem(`sort-${name}`) : "newest");
const sorter = (name) => el("select", { id: `sort-${name}`, className: "sorter", title: `Sort the ${name}`, "aria-label": `Sort the ${name}`, onchange: ({ target }) => { localStorage.setItem(`sort-${name}`, target.value); render(); } },
  ...Object.entries(SORTS).map(([value, textContent]) => el("option", { value, textContent, selected: value === sortOf(name) })));
const number = (id) => Number(id.split("-")[1]);
/** `tasksOf` gives the tasks that show when something was last worked on. */
function sorted(name, all, tasksOf) {
  const how = sortOf(name);
  const changed = new Map(how === "changed" ? all.map((one) => [one, tasksOf(one).map((t) => t.updated).sort().at(-1) ?? ""]) : []);
  return [...all].sort((a, b) => (how === "name" ? (a.name ?? a.title).localeCompare(b.name ?? b.title) : how === "changed" ? changed.get(b).localeCompare(changed.get(a)) : 0) || number(b.id) - number(a.id));
}
/** The list on the left of a view: its buttons first, then what it holds. */
const list = (name, buttons, ...groups) => [el("div", { className: "makers" }, ...buttons), el("div", { className: "list", "data-scroll": name }, ...groups)];
const maker = (label, onclick, main = false) => el("button", { className: main ? "main" : "", textContent: label, onclick });
const empty = (title, words, ...more) => el("div", { className: "empty" }, el("h2", { textContent: title }), words ? el("p", { textContent: words }) : null, ...more);
const web = (href, words) => el("a", { href, target: "_blank", rel: "noopener noreferrer", textContent: words });

/** Shows one message: where it stands when it is on the page, or else by itself. */
const showMessage = (id) => act(async () => {
  const { message: found } = await call("read", { id });
  const place = found.place.startsWith("T-") ? `task:${found.place.slice(2)}` : found.place;
  await openPlace(place)();
  pointAt([...document.querySelectorAll("[data-message]")].find((n) => n.dataset.message === id && n.offsetParent), found);
});
/** Shows what was said in a chat about a task, where it was said. */
let finding = null;
/** Where a search can look: first the page that was used last, then the other pages that show, each agent, and everything. */
function searchScopes() {
  const member = (name) => [`by ${name}`, `By ${name}`, { by: name }];
  const open = chat.place && state.seats.find((s) => directPlace(s.name) === chat.place);
  const of = {
    chat: chat.place ? ["chat", `This chat: ${placeName(chat.place)}`, { place: chat.place }] : null,
    tasks: ["tasks", "Kanban", { only: "tasks" }],
    files: ["files", "Files", { only: "files" }],
  };
  const now = space.current();
  const list = [now, ...space.shown().filter((view) => view !== now)].map((view) => of[view]).filter(Boolean);
  const all = ["", "Everything", {}];
  // A page that has nothing of its own to search, such as VMs, starts with everything.
  if (!of[now]) list.unshift(all);
  const names = [...(open ? [open] : []), ...state.seats.filter((s) => s !== open)].map((s) => member(s.name));
  return [...new Map([...list, ...names, all].map((one) => [one[0], one])).values()];
}
/** Searches the page that is open, or what was chosen instead. The button grows into the search box, and what it finds drops down from it. */
function openSearch() {
  if (finding) return void finding.querySelector("input").focus();
  let turn = 0;
  let timer;
  const scopes = searchScopes();
  const hits = el("div", { className: "hits", role: "region", "aria-label": "Found", "aria-live": "polite" });
  const only = select("find-in", scopes.map(([id]) => id), Object.fromEntries(scopes.map(([id, words]) => [id, words])), scopes[0][0]);
  only.setAttribute("aria-label", "Where to search");
  const box = el("input", { id: "find", type: "search", placeholder: "Search", "aria-label": "Search" });
  const hit = (title, note, words, onclick) => el("button", { className: "hit", onclick: () => { close(); onclick(); } },
    el("span", { className: "row spread nowrap" }, el("strong", { className: "cut", textContent: title }), el("span", { className: "muted", textContent: note })),
    words ? el("span", { className: "cut-3" }, ...marked(words, box.value.trim())) : null);
  const group = (title, all) => (all.length ? [el("h2", { textContent: title }), ...all] : []);
  const look = act(async () => {
    const mine = ++turn;
    const text = box.value.trim();
    if (text.length < 2) return void node.classList.remove("found-some");
    const { talk, tasks, files: found } = await call("find", { text, ...scopes.find(([id]) => id === only.value)[2] });
    // A slower answer to fewer letters must not take the place of a newer one.
    if (mine !== turn) return;
    const all = [
      ...group("Tasks", tasks.map((t) => hit(`${t.id} ${t.title}`, "", t.text, () => showTask(t.id)))),
      ...group("Messages", talk.map((m) => hit(you(m.from), `${placeName(m.place)}, ${time(m.at)}`, m.text, m.kind === "said" ? showMention({ ...m, text: m.whole }) : showMessage(m.id)))),
      ...group("Files", found.map((f) => hit(f.path, "", f.text, openFile(f.path))))];
    const wider = only.value ? el("button", { className: "link", textContent: "Search everything", onclick: () => { only.value = ""; look(); box.focus(); } }) : null;
    hits.replaceChildren(...(all.length ? all : [el("p", { className: "muted" }, "Nothing found. ", wider)]));
    hits.scrollTop = 0;
    node.classList.add("found-some");
  });
  box.oninput = () => { clearTimeout(timer); timer = setTimeout(look, 200); };
  only.onchange = look;
  const node = el("search", { className: "finder" }, el("div", { className: "row nowrap" }, icon("search"), box, only, el("button", { className: "tool", "aria-label": "Close", onclick: () => close() }, icon("close"))), el("div", { className: "drop-down" }, hits));
  const from = $("search").getBoundingClientRect();
  const wide = Math.min(640, innerWidth - 24);
  Object.assign(node.style, { top: `${from.top}px`, right: `${Math.min(innerWidth - from.right, innerWidth - 12 - wide)}px`, width: `${from.width}px`, minHeight: `${from.height}px` });
  const outside = ({ target }) => { if (!node.contains(target) && !target.closest?.("#search")) close(); };
  function close() {
    if (finding !== node) return;
    clearTimeout(timer);
    turn++;
    finding = null;
    removeEventListener("pointerdown", outside, true);
    node.classList.remove("open", "found-some");
    node.inert = true;
    node.style.width = `${from.width}px`;
    setTimeout(() => node.remove(), 200);
  }
  node.onkeydown = (event) => { if (event.key === "Escape") { event.preventDefault(); close(); $("search")?.focus(); } };
  addEventListener("pointerdown", outside, true);
  document.body.append(node);
  finding = node;
  // It must have its first size before it can grow from it.
  void node.offsetWidth;
  node.classList.add("open");
  node.style.width = `${wide}px`;
  box.focus({ preventScroll: true });
}
/** A text with the searched words marked in it. */
function marked(text, words) {
  const parts = [];
  let from = 0;
  for (let at; (at = text.toLowerCase().indexOf(words.toLowerCase(), from)) >= 0; from = at + words.length) parts.push(text.slice(from, at), el("mark", { textContent: text.slice(at, at + words.length) }));
  return [...parts, text.slice(from)];
}
addEventListener("keydown", (event) => {
  if (state && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) { event.preventDefault(); openSearch(); }
});
const showMention = (m) => act(async () => {
  openTask?.node.close();
  if (m.id) return void await showMessage(m.id)();
  await openPlace(m.place)();
  pointAt([...document.querySelectorAll("[data-rows]")].find((n) => n.dataset.rows.split(" ").includes(String(m.row)) && n.offsetParent), m);
});
function pointAt(node, found) {
  if (!node) {
    const box = dialog("", el("div", { className: "row spread nowrap" }, el("h1", { textContent: `${you(found.from)}, ${time(found.at)}` }),
      el("button", { className: "tool", "aria-label": "Close", onclick: () => box.close() }, icon("close"))), formatted(found.text, links));
    return;
  }
  node.scrollIntoView({ block: "center" });
  node.classList.remove("found");
  void node.offsetWidth;
  node.classList.add("found");
}
/** The start of messages that a text names. What the page does not have yet is asked for once, and then the page is drawn again. */
const glimpses = new Map();
const wanted = new Set();
function glimpse(id) {
  if (!glimpses.has(id)) {
    glimpses.set(id, null);
    if (!wanted.size) setTimeout(async () => {
      const ids = [...wanted];
      wanted.clear();
      try {
        for (const m of await call("glimpses", { ids })) glimpses.set(m.id, m);
        render();
      } catch {
        // It keeps its number, and is asked for again the next time.
        for (const one of ids) glimpses.delete(one);
      }
    });
    wanted.add(id);
  }
  return glimpses.get(id);
}
/** Tasks and messages by their number. A number inside a file name or a branch is no such name. */
const NAMES = /(?<![\w.-]|(?<![TM]-\d+)\/)[TM]-\d+(?![\w-]|\/(?![TM]-\d)|\.\w)/g;
/** What a message is called in a text: who wrote it and how it starts. */
function messageName(id) {
  const m = glimpse(id);
  return m ? `${you(m.from)}: "${short(m.text.replace(/[`*#]/g, "").replace(NAMES, (ref) => (taskOf(ref) ? taskName(ref) : ref)), 45)}"` : id;
}
/** The same names where nothing can be clicked, such as on a card. */
const named = (text) => text.replace(NAMES, (id) => (id[0] === "M" ? messageName(id) : taskOf(id) ? short(taskOf(id).title, 60) : id));
/** What a task is called in a text. Inside its own window it needs no name. */
const taskName = (id, first) => (openTask?.id === id && drawingTask ? `${first ? "This" : "this"} task` : short(taskOf(id).title, 60));
/** Agents name a shared file by its path, also as it lies in their VM. On this page it is a button that opens it. Null: there is no such file on the board. */
function sharedFile(words) {
  const path = words.replace(/^(?:~|\/home\/agent)\/src\//, "").replace(/^\.board\//, "");
  return state.files.some((f) => f.path === path) ? el("button", { type: "button", className: "link", textContent: path, title: `Open ${path}`, onclick: openFile(path) }) : null;
}
/** The pieces of a text in which a shared file is named, or null. */
function sharedIn(text) {
  const pieces = text.split(/((?:(?:~|\/home\/agent)\/src\/)?(?:\.board\/)?(?:projects|agents|everyone)\/[\w./-]*\w)/);
  const found = pieces.map((piece, i) => (i % 2 ? sharedFile(piece) ?? piece : piece));
  return found.some((piece) => typeof piece !== "string") ? found.filter((piece) => piece !== "") : null;
}
/** Text with `code`, **bold**, links, and tasks and messages as buttons. */
function rich(text, link = links) {
  return text.split(/`([TM]-\d+)`/).map((part, i) => (i % 2 ? part : part.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/))).flat().flatMap((part) => {
    if (/^`[^`]+`$/.test(part)) return sharedFile(part.slice(1, -1)) ?? el("code", { textContent: part.slice(1, -1) });
    if (/^\*\*[^*]+\*\*$/.test(part)) return el("strong", {}, ...link(part.slice(2, -2)));
    return link(part);
  });
}
function links(text) {
  // "T-3 is assigned to dev: its name" and "T-3 "its name" is done" would say the name twice, now that the name stands there.
  for (const [ref] of text.matchAll(NAMES)) if (taskOf(ref)) text = text.replace(`: ${taskOf(ref).title}`, "").replace(`${ref} "${taskOf(ref).title}"`, ref);
  return text.split(/(?<![\w.-]|(?<![TM]-\d+)\/)([TM]-\d+)(?![\w-]|\/(?![TM]-\d)|\.\w)|(https:\/\/[^\s<>"]+[^\s<>".,;:!?)])/).filter((part) => part !== undefined).map((part, i, all) => {
    // Older messages hold links that were cut off. Those lead nowhere.
    if (/^https:/.test(part)) return (all[i + 1] ?? "").startsWith("...") ? part : web(part, part);
    // Such as an example in an instruction.
    if (/^T-\d+$/.test(part) && !taskOf(part)) return part;
    if (!/^[TM]-\d+$/.test(part)) {
      const shared = sharedIn(part);
      if (shared) return shared.flatMap((piece) => (typeof piece === "string" ? links(piece) : piece));
      const repo = repoHere();
      return repo ? numbered(part).map((piece) => (piece.number ? web(`https://github.com/${repo}/issues/${piece.number}`, piece.words) : piece)) : part;
    }
    // A link to where you are already leads nowhere.
    if (openTask?.id === part && drawingTask) return taskName(part, /(^|[.!?]\s+|\n)$/.test(all[i - 1] ?? ""));
    return el("button", {
      className: "link",
      textContent: part.startsWith("T") ? taskName(part, /(^|[.!?]\s+|\n)$/.test(all[i - 1] ?? "")) : messageName(part),
      ...(part.startsWith("T") ? { "data-task": part } : { "data-glimpse": part }),
      onclick: part.startsWith("T") ? act(() => showTask(part)) : showMention({ id: part }),
    });
  }).flat();
}
/** The repository that a number such as PR 12 belongs to: where the pull requests of the open task go, or those of the only project. GitHub itself sends an issue link on to the pull request. */
function repoHere() {
  const t = taskOf(openTask?.id) ?? (chat.place.startsWith("task:") ? taskOf(placeName(chat.place)) : null);
  if (t?.target) return github(t.target.upstream ?? t.target);
  const open = state.projects.filter((p) => !p.closed && p.repo);
  const link = open.length === 1 ? open[0].upstream || open[0].repo : "";
  return github({ repo: link.split("#")[0] });
}

/** The details of a task, beside its number while the pointer is on one of the two. */
const peek = { node: null, timer: null };
function hidePeek() {
  clearTimeout(peek.timer);
  peek.timer = null;
  peek.node?.remove();
  peek.node = null;
}
function showPeek(link) {
  const t = taskOf(link.dataset.task);
  const m = glimpses.get(link.dataset.glimpse);
  hidePeek();
  if ((!t && !m) || !link.isConnected) return;
  const who = t?.owner ?? t?.assignee;
  const why = t?.blocked ?? t?.closed;
  peek.node = m ? el("div", { className: "peek", "data-glimpse": m.id },
    el("button", { className: "link", textContent: `${you(m.from)}, ${time(m.at)}`, title: "Show it in its chat", onclick: () => { hidePeek(); showMention({ id: m.id })(); } }),
    el("p", { className: "cut-5", textContent: short(m.text, 380) })) : el("div", { className: "peek", "data-task": t.id },
    el("button", { className: "link", textContent: `${t.id} ${t.title}`, title: `Open ${t.id}`, onclick: () => { hidePeek(); showTask(t.id); } }),
    el("p", { className: "muted", textContent: [statusName(t), `assignee: ${checks(t)?.names.map(you).join(" or ") ?? who ?? "nobody"}`, checks(t) ? `developer: ${who}` : null, t.project?.name].filter(Boolean).join(", ") }),
    why?.why ? el("p", { className: "cut-3" }, el("strong", { textContent: `${you(why.by)}: ` }), named(why.why)) : null,
    el("p", { className: "cut-3", textContent: short(t.summary || t.body, 400) }));
  // Outside an open dialog nothing can be clicked.
  (link.closest("dialog") ?? document.body).append(peek.node);
  const at = link.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = peek.node;
  peek.node.style.left = `${Math.max(8, Math.min(at.left, innerWidth - width - 8))}px`;
  peek.node.style.top = `${at.bottom + height + 12 < innerHeight ? at.bottom + 4 : Math.max(8, at.top - height - 4)}px`;
}
document.addEventListener("pointerover", (event) => {
  const on = event.target.closest?.("[data-task], [data-glimpse]");
  if (on && on === peek.node) return void clearTimeout(peek.timer);
  clearTimeout(peek.timer);
  // Time to move from the number to its details, and none for a pointer that only passes.
  if (on) peek.timer = setTimeout(() => showPeek(on), 300);
  else if (peek.node) peek.timer = setTimeout(hidePeek, 300);
});
document.addEventListener("click", (event) => { if (!peek.node?.contains(event.target)) hidePeek(); }, true);
// A chat also scrolls by itself while an agent writes, and that must not take the details away.
document.addEventListener("wheel", (event) => { if (!peek.node?.contains(event.target)) hidePeek(); }, { capture: true, passive: true });

// ---- chat ----

const openPlace = (next) => act(async () => {
  if (chat.place !== next && !(await mayLeave($("agent-settings")))) return;
  if (chat.place !== next && $("message")) clear("message");
  chat.place = next;
  Object.assign(chat, { cites: [], files: [] });
  space.reveal("chat");
  await refresh();
});
function chatSide() {
  const talk = (id, label) => {
    const unread = unreadIn(id);
    return item(label, chat.place === id, openPlace(id), { after: count(unread, true), strong: unread > 0 });
  };
  const named = new Set([...state.channels.map((c) => `#${c.name}`), ...state.seats.map((s) => directPlace(s.name)), "#alerts"]);
  const others = state.places.map((p) => p.place).filter((id) => !named.has(id));
  /** A conversation with who wrote last in it, and when. */
  const lastFrom = (id) => {
    const task = taskOf(placeName(id));
    const node = talk(id, task ? `${task.id} ${task.title}` : placeName(id));
    const last = state.places.find((p) => p.place === id);
    node.querySelector(".label").append(el("span", { className: "from", textContent: `${you(last.sender)}, ${time(last.at)}` }));
    return node;
  };
  // What is said about a task stands under its project, until the task is closed.
  const about = others.filter((id) => id.startsWith("task:") && (id === chat.place || unreadIn(id) || !closed(taskOf(placeName(id)) ?? { status: "done" })));
  const within = (project) => about.filter((id) => (taskOf(placeName(id))?.project?.id ?? null) === project);
  const hint = "What the team says about each task. Tasks that are done leave this list";
  const folded = [["others", "Between agents", "What agents say to each other", others.filter((id) => !id.startsWith("task:"))],
    ...state.projects.map((p) => [`about-${p.id}`, `${p.name} tasks`, hint, within(p.id)]), ["about-none", state.projects.length ? "Tasks without a project" : "Tasks", hint, within(null)]];
  return list("chat", [],
    group("Agents", tree().map(({ seat: s, depth }) => {
      const unread = unreadIn(directPlace(s.name));
      const node = item(s.name, chat.place === directPlace(s.name), openPlace(directPlace(s.name)), { member: s.name, before: avatar(s.name), strong: unread > 0,
        after: unread ? [count(unread, true), dot(s)] : pill(s) });
      const runs = runsOn(s);
      if (runs) node.append(el("span", { className: "two" }, el("span", {}, ...[...node.children].slice(1)), el("small", { className: "cut", textContent: runs })));
      node.title = [condition(s).more, runs].filter(Boolean).join("\n");
      node.classList.add(`deep-${Math.min(depth, 4)}`);
      return node;
    }).concat(state.lineups.length ? item("Switch setup", false, setupPage("lineups"), { after: el("span", { className: "muted cut", textContent: state.lineups.find((one) => !one.changes.length)?.name ?? "" }) }) : []), ["Add an agent", () => addMember(!state.seats.length)]),
    group("Channels", [...state.channels.map((c) => talk(`#${c.name}`, `# ${c.name}`)),
      ...(state.places.some((p) => p.place === "#alerts") ? [talk("#alerts", "# alerts")] : [])], ["New channel", newChannel]),
    ...folded.map(([id, title, hint, places]) => (places.length ? el("details", { id, className: `others ${places.some(unreadIn) ? "new" : ""}`, open: id !== "others" || places.includes(chat.place) },
      el("summary", { title: hint }, el("span", { className: "label", textContent: title }), count(places.reduce((sum, place) => sum + unreadIn(place), 0), true)),
      ...places.slice(0, 24).map(lastFrom)) : null)));
}
function newChannel() {
  const name = el("input", { required: true, maxLength: 30, placeholder: "design" });
  const topic = el("input", { maxLength: 200 });
  form("New channel", "Create channel", async () => {
    const { channel } = await call("channel", { name: name.value.trim(), topic: topic.value });
    chat.panel = "settings";
    await openPlace(channel)();
  }, label("Name", name), label("What it is for (optional)", topic));
}
/** Who may do something in a channel, in words. */
const whoMay = (names) => (names.includes("everyone") ? "everyone" : [...names, "you"].join(", ").replace(/, ([^,]*)$/, " and $1"));
/** What a channel is for, and who may write and read. It saves at once. */
function channelSettings(channel) {
  const save = (change) => act(async () => { await call("channel_edit", { name: channel.name, ...change }); say("Saved."); await refresh(); })();
  const topic = field("input", "c-topic", channel.topic, { maxLength: 200, onchange: () => { topic.dataset.original = topic.value; save({ topic: topic.value }); } });
  const group = (key, title, hint) => {
    const now = channel[key];
    const all = now.includes("everyone");
    const tick = (name, words) => el("label", { className: "choice" }, el("input", { type: "checkbox", checked: all || now.includes(name), disabled: all && name !== "everyone",
      onchange: (event) => save({ [key]: event.target.checked ? [...now, name] : now.filter((n) => n !== name) }) }), words);
    return el("section", { className: "stack" }, el("h3", { textContent: title }), el("p", { className: "muted", textContent: hint }),
      el("div", { className: "choices" }, tick("everyone", "Everyone"), tick("coordinators", "All coordinators"), ...state.seats.map((s) => tick(s.name, s.name))));
  };
  return el("aside", { className: "beside", "data-scroll": "beside" },
    panelHead("Settings"),
    label("What it is for", topic),
    group("writers", "Who can write", "You always can. With nothing ticked, only you can."),
    group("readers", "Who can read", "Who can write can also read."));
}
function chatMain() {
  const { place, history } = chat;
  const member = state.seats.find((s) => directPlace(s.name) === place);
  if (member) return agentPage(member);
  if (!ready() && place === "#general") return [heading("Set up your team", "Three steps, then the coordinator takes over"), el("div", { className: "body", "data-scroll": "setup" }, setup())];
  const pair = place.startsWith("dm:") ? place.slice(3).split("+") : null;
  // The leader joins a conversation between two agents by answering a message in it.
  const to = (pair ? history.at(-1)?.id : place.startsWith("task:") ? placeName(place) : place);
  const task = place.startsWith("task:") ? taskOf(placeName(place)) : null;
  const channel = state.channels.find((c) => `#${c.name}` === place);
  const open = (names) => names.includes("everyone");
  const access = channel && [open(channel.writers) ? "" : `Only ${whoMay(channel.writers)} can write`, open(channel.readers) || open(channel.writers) ? "" : `Only ${whoMay([...new Set([...channel.writers, ...channel.readers])])} can read`];
  const note = (channel && [channel.topic, ...access].filter(Boolean).join(". ")) ?? (task && [task.project?.name, statusName(task)].filter(Boolean).join(", "))
    ?? (pair ? "You can read this and join in" : place === "#alerts" ? "Problems the board noticed" : "");
  const day = (m) => new Date(m.at).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
  keepDrawn();
  const items = history.flatMap((m, index) => {
    const before = history[index - 1];
    const newDay = !before || day(m) !== day(before);
    const first = newDay || before.from !== m.from || new Date(m.at) - new Date(before.at) > 300_000;
    return [newDay ? el("div", { className: "day", textContent: day(m) }) : null,
      kept(m.id, [m, first], () => message(m, first))];
  });
  const talk = [
    heading(task ? `${task.id} ${task.title}` : placeName(place), note, channel ? el("button", { className: "with-icon", "aria-pressed": chat.panel === "settings", onclick: () => { chat.panel = chat.panel === "settings" ? "" : "settings"; render(); } }, icon("sliders"), "Settings") : task ? el("button", { textContent: "Open task", onclick: () => showTask(task.id) }) : null),
    task ? questionsHint(task) : null,
    el("div", { className: "messages", tabIndex: 0, "data-scroll": "messages" }, ...(items.length ? items : [empty("No messages yet", "What the team says here appears here.")])),
    place === "#alerts" ? null : composer(`Message ${placeName(place)}${place.startsWith("#") ? ". Use @name to notify someone" : ""}`, (text, id) => call("post", { to: id ?? to, text })),
  ];
  if (!channel || chat.panel !== "settings") return talk;
  const [top, ...rest] = talk;
  return [top, talkWith(el("div", { className: "main-part" }, ...rest), channelSettings(channel))];
}
function dropCite(cited) {
  chat.cites = chat.cites.filter((c) => c !== cited);
  render();
  $("message").focus();
}
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
/** Puts files beside the message in the box. They are sent with it. */
function addFiles(list) {
  for (const file of list) {
    if (file.size > 5_000_000) { say(`${file.name} is over 5 MB. Put it somewhere else and paste the link.`); continue; }
    chat.files.push({ name: file.name || "file", file, url: PICTURE.test(file.name) ? URL.createObjectURL(file) : null });
  }
  render();
  $("message")?.focus();
}
const dropFile = (one) => { if (one.url) URL.revokeObjectURL(one.url); chat.files = chat.files.filter((f) => f !== one); render(); $("message").focus(); };
/** The pictures of messages that were loaded already, by path. */
const loaded = new Map();
const pictureOf = (path) => loaded.get(path) ?? loaded.set(path, call("file_read", { path }).then((file) => pictureUrl(file.base64))).get(path);
/** What came with a message: pictures as they are, everything else as a link. */
const attached = (paths) => (paths.length ? el("div", { className: "attached" }, ...paths.map((path) => {
  const name = path.split("/").at(-1).replace(/^\d{6}-/, "");
  const node = el("button", { type: "button", className: PICTURE.test(path) ? "plain" : "with-icon", title: `Open ${name}`, onclick: (event) => { const shown = event.currentTarget.querySelector("img"); return shown ? viewPicture({ currentTarget: shown, preventDefault() {} }) : openFile(path)(event); } }, PICTURE.test(path) ? "" : icon("clip"), name);
  if (PICTURE.test(path)) pictureOf(path).then(async (src) => {
    const picture = el("img", { src, alt: name });
    await picture.decode();
    // Whoever read the newest message still sees it when a picture makes the ones above it longer.
    const list = node.closest("[data-scroll]"), end = list && list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    node.replaceChildren(picture);
    if (end) list.scrollTop = list.scrollHeight;
  }).catch(() => { loaded.delete(path); node.textContent = `${name} is not there any more`; });
  return node;
})) : null);
/** The words of a message with its files. */
const withAttached = (text) => { const { text: words, paths } = splitFiles(text); return [words ? formatted(words, links) : null, attached(paths)]; };
/** What a reply quotes. */
const wordsOf = (text) => { const { text: words, paths } = splitFiles(text); return words || paths.map((path) => path.split("/").at(-1)).join(", "); };
/** The box to write in. `tools` are the choices at its left, `extra` goes beside Send. */
function composer(hint, deliver, tools = [], extra = null) {
  const { cites, files: along } = chat;
  const send = act(async () => {
    const text = $("message").value.trim();
    if ((!text && !along.length) || chat.sending) return;
    chat.sending = true;
    try {
      // What was sent already is not sent again when something after it goes wrong.
      for (const one of along) if (!one.path) {
        const path = attachedPath(one.name, Date.now(), [...state.files.map((f) => f.path), ...along.map((f) => f.path)]);
        await call("file_save", { path, base64: await base64(one.file) });
        one.path = path;
      }
      await deliverAll(text);
    } finally { chat.sending = false; }
  });
  const deliverAll = async (text) => {
    // An answer goes to the message it is about, if that has a number. The rest is quoted.
    const id = cites.find((c) => c.id)?.id;
    const quotes = cites.filter((c) => !c.whole || c.id !== id).map((c) => (c.whole ? short(c.text, 300) : c.text).split("\n").map((line) => `> ${line}`).join("\n"));
    await deliver(withFiles([...quotes, text].filter(Boolean).join("\n\n"), along.map((one) => one.path)), id);
    clear("message");
    for (const one of along) if (one.url) URL.revokeObjectURL(one.url);
    Object.assign(chat, { cites: [], files: [] });
    await refresh();
  };
  const pick = el("input", { type: "file", multiple: true, hidden: true, onchange: (event) => { const list = [...event.target.files]; event.target.value = ""; addFiles(list); } });
  return el("form", { className: "write", onsubmit: send },
    ...cites.map((c) => el("div", { className: "cited" }, el("div", { className: "grow" }, c.name ? el("strong", { textContent: `${c.whole ? "Reply to " : ""}${you(c.name)}` }) : null, el("p", { textContent: c.whole ? short(c.text) : c.text })),
      el("button", { type: "button", className: "tool", title: "Remove", "aria-label": "Remove this citation", onclick: () => dropCite(c) }, icon("close")))),
    along.length ? el("div", { className: "along" }, ...along.map((one) => el("span", { title: one.name }, one.url ? el("img", { src: one.url, alt: "" }) : icon("clip"), el("span", { className: "cut", textContent: one.name }),
      el("button", { type: "button", className: "tool", title: "Remove", "aria-label": `Remove ${one.name}`, onclick: () => dropFile(one) }, icon("close"))))) : null,
    field("textarea", "message", "", { rows: 2, "aria-label": "Message", placeholder: hint, onpaste: (event) => {
      const list = [...event.clipboardData.files];
      // Copied text can bring a picture of itself along.
      if (list.length && !event.clipboardData.getData("text/plain")) { event.preventDefault(); addFiles(list); }
    }, onkeydown: (event) => {
      const { selectionStart: start, selectionEnd: end } = event.target;
      if (event.key === "Backspace" && !event.repeat && !start && !end && chat.cites.length) { event.preventDefault(); return dropCite(chat.cites.at(-1)); }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
    } }),
    el("div", { className: "row spread nowrap" }, el("div", { className: "row picks" }, el("button", { type: "button", className: "tool", title: "Attach files", "aria-label": "Attach files", onclick: () => pick.click() }, icon("clip")), pick, ...tools),
      el("div", { className: "row nowrap" }, extra, el("button", { className: "main round", title: "Send (Enter)", "aria-label": "Send" }, icon("send")))));
}
/** The start of a message on one line. */
const short = (text, length = 200) => {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= length) return line;
  // A link stays whole, because half a link leads nowhere.
  const from = line.lastIndexOf(" ", length) + 1;
  const link = /^\S*https?:\/\/\S+/.exec(line.slice(from))?.[0];
  return link ? `${line.slice(0, from + link.length)}${from + link.length < line.length ? " ..." : ""}` : `${line.slice(0, length)}...`;
};
/** What stands above and below the words in a bubble. What an agent says in its own chat has no number, so a reply to that quotes it. */
const saidBy = (name) => el("div", { className: "who" }, el("strong", { textContent: you(name) }));
function underIt(name, at, text, id = null) {
  const tool = (picture, title, onclick) => el("button", { className: "tool", title, "aria-label": `${title}: ${you(name)}, ${time(at)}`, onclick }, icon(picture));
  return el("div", { className: "under" },
    text ? tool("copy", "Copy", act(async () => { await navigator.clipboard.writeText(text); say("Copied."); })) : null,
    text && name !== "board" ? tool("reply", "Reply", () => { chat.cites = [{ id, name, text, whole: true }, ...chat.cites.filter((c) => !c.whole)]; render(); $("message").focus(); }) : null,
    el("span", { textContent: time(at), title: id ?? "" }));
}
/** What was drawn of a conversation. Only new text is drawn again: an agent that writes changes the page several times a second. */
const drawnParts = { of: "", nodes: new Map() };
/** Call this before a conversation is drawn. Whatever a message shows besides its own text is in here, such as the names of tasks. */
function keepDrawn() {
  const of = JSON.stringify([chat.place, new Date().toDateString(), repoHere(), state.tasks.map((t) => [t.id, t.title]), [...glimpses], state.pictures, state.files.map((f) => f.path)]);
  if (of !== drawnParts.of || drawnParts.nodes.size > 5000) Object.assign(drawnParts, { of, nodes: new Map() });
}
/** The node drawn before under this key, while what it was made of is the same. */
function kept(key, source, draw) {
  const madeOf = JSON.stringify(source);
  const last = drawnParts.nodes.get(key);
  if (last?.madeOf === madeOf) return reuse(last.node);
  const node = draw();
  drawnParts.nodes.set(key, { madeOf, node });
  return reuse(node);
}
/** One bubble with the picture of who says it. */
function said(name, { id, rows, first = true, kind = "" }, ...content) {
  return el("article", { className: `message ${first ? "first" : ""} ${name === "leader" ? "mine" : ""} ${kind}`, ...(id ? { "data-message": id } : {}), ...(rows ? { "data-rows": rows } : {}) },
    first ? avatar(name) : null, el("div", { className: "bubble", "data-from": name }, first ? saidBy(name) : null, ...content));
}
const message = (m, first) => said(m.from, { id: m.id, first },
  el("div", { className: `text ${/@leader\b/.test(m.text) ? "for-you" : ""}` },
    m.urgent ? el("span", { className: "tag bad", textContent: "Urgent" }) : null, m.urgent ? " " : null,
    m.reply_to ? el("span", { className: "muted" }, "Answers ", ...rich(m.reply_to), ": ") : null,
    ...withAttached(m.text)), underIt(m.from, m.at, wordsOf(m.text), m.id));

// ---- kanban ----

const COLUMNS = {
  open: "To do", claimed: "In progress", submitted: "In review", approved: "Approved", pr: "To merge", done: "Done",
};
/** The tasks that must be done before this one can start. */
const waitsFor = (t) => (closed(t) ? [] : [...(t.status === "open" ? [...t.depends_on, ...(t.after_all ?? [])].filter((id) => taskOf(id) && !closed(taskOf(id))) : []), ...(t.needs ?? []).filter((n) => !n.met).map((n) => n.title)]);
/** Why a task is blocked. What it only waits for is no block. */
const BLOCKS = { decision: "Needs a decision", problem: "Something is broken", stopped: "Stopped" };
const blockName = (t) => BLOCKS[t.blocked.as] ?? "Blocked";
/** How a task ended that nobody had to work on. */
const ENDS = { already_done: "Already done", no_code: "Done without code", not_possible: "Not possible", not_needed: "Not needed" };
const column = (t) => (t.closed ? "done" : t.status === "blocked" ? "claimed" : t.status === "approved" && t.link ? "pr" : t.status);
/** The team waits for the leader's answers, and nobody has started. */
const asks = (t) => t.status === "open" && !!t.questions && !t.questions.answered;
/** The goal of a task, when it is paused. */
const onPause = (t) => !closed(t) && taskOf(t.goal)?.status === "blocked";
const statusName = (t) => (asks(t) && !t.questions.meanwhile ? "Waits for your answers" : t.kind === "goal"
  ? { open: "Being worked on", blocked: "Paused", submitted: "Ready for you to check", done: "Done", cancelled: "Cancelled" }[t.status]
  : t.closed ? ENDS[t.closed.as] : t.to_publish ? "Ready for you to try" : t.blocked ? blockName(t) : onPause(t) ? "Paused" : waitsFor(t).length ? "Waiting" : COLUMNS[column(t)] ?? "Cancelled");
const closed = (t) => ["done", "cancelled"].includes(t.status);
const goals = () => state.tasks.filter((t) => t.kind === "goal").reverse();
const inGoal = (id) => state.tasks.filter((t) => t.goal === id && t.status !== "cancelled");
const show = (filter, edit = false) => go("tasks", () => { board.filter = filter; board.edit = edit; });
const projectOf = (id) => state.projects.find((p) => p.id === id);
/** The project that new work goes into: the one on the page, or the only one. */
const projectHere = () => {
  const open = state.projects.filter((p) => !p.closed);
  return (projectOf(board.filter) ?? projectOf(taskOf(board.filter)?.project?.id))?.id ?? (open.length === 1 ? open[0].id : "");
};
const projectChoice = (id, chosen) => select(id, ["", ...state.projects.filter((p) => !p.closed || p.id === chosen).map((p) => p.id)], { "": "None", ...Object.fromEntries(state.projects.map((p) => [p.id, p.name])) }, chosen);
/** Who may give an agent another role. */
const ROLE_RULES = { leader: "Only me", coordinator: "The coordinator and me", board: "The coordinator, the board and me" };
/** Who may change what was handed in. */
const CODE_RULES = { maker: "Only who made it. A reviewer sends it back", fix: "The reviewer too: repairs it and approves it", reviewer: "The reviewer too: takes the task over, and another one checks it" };
/** How approved work is merged. */
const MERGE_RULES = { tests: "The board, once the tests pass", main: "The board straight away, and tests run on main", agent: "The agent who made it, or its reviewer" };
const MERGE_HINT = "Straight away is faster: one test run covers all that was merged meanwhile. If it fails twice, somebody repairs it at once, and merging goes on meanwhile. When two changed the same code, an agent tests both together first.";
const CHECK_RULES = { end: "When the work runs out, and before it goes online", never: "Never" };
/** How the team works: each rule has one choice for every project, and a project can have its own. Settings and the page of a project both show this list, in this order. A new rule belongs here. */
const TEAM_RULES = [
  { key: "code_rule", field: "j-code", title: "Who may change code in review", choices: CODE_RULES, hints: [
    "Only the agent that has a task can change its branch. The board refuses everyone else.",
    "Repairs it and approves it: the reviewer finishes the work in one go, says what changed, and makes a task of anything wider. Fastest, and nobody looks at the repair again but the tests.",
    "Takes the task over: that reviewer cannot approve it any more, so another one checks the change. You need at least two."] },
  { key: "merge_rule", field: "j-merge", title: "How work is merged", choices: MERGE_RULES, hints: [
    "Work is only merged after its review. If you want to decide yourself what goes online, choose that in the project, under Publishing.", MERGE_HINT] },
  { key: "check_rule", field: "j-check", title: "Try everything together", choices: CHECK_RULES, hints: [
    "Each change is reviewed alone. This adds a task in which one agent uses everything that was merged since the last time, and repairs what does not fit. Other work goes on meanwhile.",
    "It comes when nothing is left to do for five minutes, and before another project puts this work online. A planned version is also closed and tried as a whole after 40 finished tasks, by a release tester. New work then goes into the next version."] },
  { key: "role_rule", field: "j-roles", title: "Who may change roles", choices: ROLE_RULES, hints: [
    "The board makes a free developer a reviewer when reviews pile up, and a reviewer with nothing to do a developer when a task waits. Without that, you or the coordinator do it.",
    "In a project, this counts for an agent whose last task or review was there. Only I change its role, in the settings of an agent, goes before both."] },
];
/** How thorough the team works. The first four places of CARES fill all of them in at once. */
const CARE_RULES = [
  { key: "review_opens", field: "j-opens", title: "What a reviewer opens and uses", choices: { code: "Only work about looks, or when the pictures do not fit", seen: "What can be seen, heard or felt", all: "Everything that changed", never: "Nothing: the code and the tests decide" }, hint: "The reviewer always reads the change, judges how it is built, and runs its tests. The developer uses the change, and a release tester uses a whole version." },
  { key: "review_tests", field: "j-tests", title: "Tests in a review", choices: { changed: "Those of what changed", all: "All of the project" }, hint: "Who made the change runs those too. All of them run on GitHub after each merge. Where GitHub does not do that, who made it runs all once before handing in." },
  { key: "review_looks", field: "j-looks", title: "Looks in a review", choices: { 2: "About 2", 5: "About 5", 10: "About 10", 20: "About 20", none: "No limit" }, hint: "After that the board tells the reviewer to decide. It can still look at its own repair. 3D work gets about 5 instead of 2, unless you chose more to open above." },
  { key: "review_repairs", field: "j-repairs", title: "What a reviewer repairs", choices: { 10: "What takes up to 10 minutes", 30: "What takes up to 30 minutes", any: "Everything that is wrong" }, hint: "Only where a reviewer repairs and approves: see Who may change code in review. The rest goes back to who made it." },
  { key: "review_whole", field: "j-whole", title: "Use the whole in a review", choices: { version: "Once for each version, and at the end of a goal", change: "In every review", never: "Never" }, hint: "From start to end, as you would. Looks are not counted then." },
  { key: "dev_seen", field: "j-seen", title: "A developer says what it saw", choices: { yes: "Always", no: "Only if it wants to" }, hint: "When it hands in code. What is too faint or too small to see is noticed before the review." },
  { key: "dev_looks", field: "j-dev-looks", title: "Looks before work is handed in", choices: { 5: "About 5", 15: "About 15", 30: "About 30", none: "No limit" }, hint: "After that the board tells the developer to hand in. After twice as many it plays the page by script no more." },
  { key: "test_scripts", field: "j-scripts", title: "Test scripts for one task", choices: { 2: "About 2", 4: "About 4", 10: "About 10", none: "No limit" }, hint: "A script that plays the page by itself. Each change to one counts. After that the board tells the agent to write no more, and after twice as many it runs no new ones." },
  { key: "long_work", field: "j-long", title: "Remind an agent to finish", choices: { 10: "After 10 minutes", 20: "After 20 minutes", 40: "After 40 minutes", 60: "After an hour", never: "Never" }, hint: "For one task or review, and again after half that time. Breaks do not count. An agent that runs no board commands is interrupted to hear it, and then goes on." },
  { key: "review_model", field: "j-model", title: "A different model reviews", choices: { first: "When possible", always: "Always, also when the work has to wait", any: "It makes no difference" }, hint: "Another model notices what the one that made it overlooks. When possible: if those reviewers have too much to do, one on the same model helps. If no reviewer runs on another model, any of them does it." },
];
const careOf = (...choices) => Object.fromEntries(CARE_RULES.map((rule, n) => [rule.key, choices[n]]));
const CARES = {
  quick: ["Quick", careOf("code", "changed", "2", "10", "version", "yes", "5", "2", "10", "first")],
  usual: ["Normal", careOf("code", "changed", "2", "10", "version", "yes", "15", "4", "20", "first")],
  thorough: ["Thorough", careOf("all", "changed", "20", "any", "change", "yes", "30", "10", "60", "first")],
  most: ["As thorough as possible, without limits", careOf("all", "all", "none", "any", "change", "yes", "none", "none", "never", "always")],
};
const careNamed = (chosen) => Object.keys(CARES).find((name) => CARE_RULES.every((rule) => CARES[name][1][rule.key] === chosen[rule.key])) ?? "own";
const careWords = (chosen) => (CARES[careNamed(chosen)]?.[0] ?? "Your own choice");
/** One choice for how thorough, and under it each part of it. `save` gets what was chosen: in a project nothing, until all of it is saved. */
function careChoices(id, chosen, every, save) {
  const names = { ...(every ? { "": `As in every project: ${careWords(every)}` } : {}), ...Object.fromEntries(Object.entries(CARES).map(([name, [words]]) => [name, words])), own: "Your own choice" };
  const read = () => Object.fromEntries(parts.map(([rule, choice]) => [rule.key, choice.value]));
  const nameOf = (now) => (every && Object.values(now).every((one) => !one) ? "" : careNamed(every ? Object.fromEntries(Object.entries(now).map(([key, one]) => [key, one || every[key]])) : now));
  const parts = CARE_RULES.map((rule) => {
    const choice = select(every ? rule.field : `every-${rule.key}`, [...(every ? [""] : []), ...Object.keys(rule.choices)], { ...(every ? { "": `As in every project: ${rule.choices[every[rule.key]]}` } : {}), ...rule.choices }, chosen[rule.key] ?? "");
    choice.onchange = () => { all.value = nameOf(read()); save?.({ [rule.key]: choice.value }); };
    return [rule, choice];
  });
  const all = select(id, Object.keys(names), names, nameOf(read()));
  const each = el("details", { id: `${id}-each`, className: "care" }, el("summary", { textContent: "Choose each part" }),
    el("div", { className: "stack" }, ...parts.map(([rule, choice]) => el("div", { className: "stack rule" }, label(rule.title, choice), el("p", { className: "muted", textContent: rule.hint })))));
  all.onchange = () => {
    if (all.value === "own") return void (each.open = true);
    const now = CARES[all.value]?.[1];
    for (const [rule, choice] of parts) choice.value = now?.[rule.key] ?? "";
    save?.(now);
  };
  return [label("How thorough", all), each];
}
const TESTERS = { dev: "The developer", pr: "The reviewer" };
const TEST_TIMES = { change: "For every change", version: "Before a version is there", asked: "Only when a task asks for it" };
/** A test that the leader describes: what, who does it, and when. */
function testRow(test, n) {
  const id = `j-test-${n}`;
  const what = field("textarea", `${id}-what`, test?.what ?? "", { rows: 2, maxLength: 1000, placeholder: "Drive down the first street. It stays above 50 frames a second.", "aria-label": "What to test" });
  const who = select(`${id}-who`, Object.keys(TESTERS), TESTERS, test?.who ?? "dev");
  const when = select(`${id}-when`, Object.keys(TEST_TIMES), TEST_TIMES, test?.when ?? "change");
  who.setAttribute("aria-label", "Who does it");
  when.setAttribute("aria-label", "When");
  const row = el("div", { className: "stack other-test" }, what, el("div", { className: "row wrap" }, who, when,
    el("button", { type: "button", className: "plain", textContent: "Remove", onclick: () => { testsShown.rows = testsShown.rows.filter((one) => one !== row); testsShown.changed = true; row.remove(); } })));
  // An added one is a change, also before something stands in it.
  if (!test) what.dataset.original = " ";
  row.read = () => ({ what: what.value.trim(), who: who.value, when: when.value });
  return row;
}
/** The tests on the page. The page is drawn again with each change on the board, and must not lose the ones that were added or removed. */
let testsShown = { of: null, rows: [], changed: false, next: 0 };
/** What a project is about, its repository and its files. */
function projectPage(project) {
  const save = act(async () => {
    const saved = await call("project_save", { id: project?.id, name: $("j-name").value, about: $("j-about").value, target: $("j-repo").value.trim(), upstream: $("j-up").value.trim(), checkout: $("j-checkout").value, ...Object.fromEntries(TEAM_RULES.filter((rule) => $(rule.field)).map((rule) => [rule.key, $(rule.field).value])), ...(state.care ? Object.fromEntries(CARE_RULES.map((rule) => [rule.key, $(rule.field).value])) : {}), testing: $("j-testing").value, other_tests: testsShown.rows.map((row) => row.read()).filter((test) => test.what), live: $("j-live").value !== "", preview: $("j-preview").value, publish: $("j-live").value === "steps" ? $("j-publish").value : "" });
    for (const node of panes.tasks.main.querySelectorAll("[data-original]")) node.dataset.original = node.value;
    testsShown.of = null;
    say("Saved.");
    await show(saved.id)();
  });
  const files = project ? state.files.filter((f) => f.path.startsWith(`${project.files}/`)) : [];
  const leave = act(async () => {
    if (edited(panes.tasks.main) && !(await sure("Leave without saving your changes?"))) return;
    for (const node of panes.tasks.main.querySelectorAll("[data-original]")) node.value = node.dataset.original;
    testsShown.of = null;
    await show(project?.id ?? "all")();
  });
  const archive = act(async () => {
    const typed = edited(panes.tasks.main) ? " What you typed here and did not save is lost." : "";
    if (!project.closed && !(await sure(`Archive ${project.name}? Nothing is deleted. It moves to Archived in the list on the left, and you can bring it back from there.${typed}`))) return;
    await call("project_save", { id: project.id, closed: !project.closed });
    say(project.closed ? `${project.name} is back.` : `${project.name} is archived. You find it on the left, under Archived.`);
    if (project.closed) return void (await refresh());
    for (const node of panes.tasks.main.querySelectorAll("[data-original]")) node.value = node.dataset.original;
    await show("all")();
  });
  const ways = select("j-live", ["", "yes", "steps"], { "": "It is merged after the review", yes: "It is merged after my yes", steps: "After my yes, as I describe" }, project?.publish ? "steps" : project?.live ? "yes" : "");
  const preview = label("How I can try it first", field("textarea", "j-preview", project?.preview ?? "", { rows: 3, placeholder: "Push it to the branch preview. It then shows at https://example.com/preview/" }), "The agents do this before they ask you, and give you the link. Leave it empty to use Playtest it on the task.");
  const steps = label("What to do after my yes", field("textarea", "j-publish", project?.publish ?? "", { rows: 4, placeholder: "1. Merge the pull request\n2. Make a release with the next number\n3. Check that the page shows it" }), "Do not write keys here.");
  const yours = el("div", { className: "stack" }, preview, steps);
  ways.onchange = () => { yours.hidden = !ways.value; steps.hidden = ways.value !== "steps"; steps.querySelector("textarea").required = ways.value === "steps"; };
  ways.onchange();
  const of = project?.id ?? "new";
  if (testsShown.of !== of || !testsShown.changed) {
    const all = project?.other_tests ?? [];
    testsShown = { of, rows: all.map(testRow), changed: false, next: all.length };
  }
  const tests = el("div", { className: "stack other-tests" }, ...testsShown.rows.map(reuse));
  const saved = state.project_versions.filter((v) => v.project === project?.id);
  const versions = saved.length > 1 ? select("j-version", saved.map((v) => String(v.version)), Object.fromEntries(saved.map((v) => [v.version, `Version ${v.version}, ${you(v.by)}, ${time(v.at)}`]))) : null;
  if (versions) {
    versions.ariaLabel = "Earlier versions";
    let shown = null;
    versions.onchange = act(async () => {
      const text = $("j-about");
      if (text.value !== (shown ?? text.dataset.original) && !(await sure("Replace what you typed?"))) return void (versions.value = versions.dataset.original);
      const old = await call("project_text", { id: project.id, version: Number(versions.value) });
      text.value = shown = old.text;
      text.closest(".md").fill();
      say(old.version === saved[0].version ? "This is the newest version." : `This is version ${old.version}. Save to bring it back.`);
    });
  }
  return [heading(project ? project.name : "New project", "Every goal and task in it gets this", el("button", { textContent: "Back", onclick: leave })),
    el("form", { className: "body stack design", "data-scroll": "project", onsubmit: save },
      label("Name", field("input", "j-name", project?.name ?? "", { required: true, maxLength: 60, placeholder: "Racing game" })),
      el("div", { className: "stack" }, el("div", { className: "row spread" }, el("strong", { textContent: "What agents need to know" }), versions), markdown("j-about", project?.about ?? "", { "aria-label": "What agents need to know" })),
      label("Repository", field("input", "j-repo", project?.repo ?? "", { placeholder: "https://github.com/you/game" }), "Paste its link. If it does not exist yet, leave this empty: the agents make a private one and fill it in."),
      label("How to check it out", field("textarea", "j-checkout", project?.checkout ?? "", { rows: 3, placeholder: "git clone --recurse-submodules https://github.com/you/game .\nWhy: the engine is a submodule, and nothing builds without it." }), "Only if the usual clone is wrong for it. Write the commands and why. The agents do that instead. Do not write keys here."),
      label("Pull requests go to", field("input", "j-up", project?.upstream ?? "", { placeholder: "https://github.com/original/game" }), "Only if the repository above is a fork: paste the link to the original."),
      el("fieldset", { className: "stack plain" }, el("h2", { textContent: "Publishing" }),
        label("How finished work goes out", ways, "With the second or the third, nothing goes online before your yes."),
        yours),
      el("fieldset", { className: "stack plain" }, el("h2", { textContent: "Testing" }),
        label("How changes are tested", field("textarea", "j-testing", project?.testing || state.testing_default, { rows: 7 }), "Every agent gets this with its task, and says at the end which tests it made. Empty it and save to get this text back. To this text the board adds which tests to run: those of the change where GitHub runs all after each merge, otherwise all of them once."),
        tests, el("div", {}, el("button", { type: "button", textContent: "Add another test", onclick: () => { const row = testRow(null, testsShown.next++); testsShown.rows.push(row); testsShown.changed = true; document.querySelector(".other-tests").append(row); row.querySelector("textarea").focus(); } }))),
      projectRules(project),
      project?.milestones ? versionList(project) : null,
      project ? el("section", { className: "stack" }, el("h2", { textContent: "Shared files" }),
        el("p", { className: "muted", textContent: "Every agent that works on this project gets these, and can add its own." }),
        ...files.map((f) => el("button", { type: "button", className: "link cut", textContent: f.path, onclick: openFile(f.path) })),
        label("Add from this PC", el("input", { type: "file", multiple: true, onchange: act(async (event) => { await uploadTo(event.target.files, project.files); await refresh(); }) }))) : null,
      el("div", { className: "row spread" }, el("button", { className: "main", textContent: project ? "Save" : "Create project" }),
        project ? el("button", { type: "button", className: project.closed ? "" : "plain", textContent: project.closed ? "Bring it back" : "Archive project", onclick: archive }) : null))];
}

/** What a version holds. The team plans it, and the leader can change it. */
function editVersion(project, old) {
  const version = field("input", "v-version", old?.version ?? "", { required: true, maxLength: 60, placeholder: "0.2", readOnly: !!old });
  const holds = field("textarea", "v-holds", old?.holds.join("\n") ?? "", { required: true, rows: 5, placeholder: "Police in the streets\nThree weapons" });
  const save = (more) => act(async (event) => {
    event?.preventDefault();
    await call("milestone", { project: project.id, version: version.value.trim(), holds: holds.value.split("\n").map((line) => line.trim()).filter(Boolean), ...more });
    node.close();
    say(more ? "Removed." : "Saved.");
    await refresh();
  });
  const node = dialog("", el("h1", { textContent: old ? `Version ${old.version}` : "New version" }), el("form", { className: "stack", onsubmit: save() },
    old ? null : label("Version", version), label("What is new in it", holds, "One thing in each line."),
    el("div", { className: "row" }, el("button", { className: "main", textContent: "Save" }),
      old ? el("button", { type: "button", textContent: "Remove", onclick: save({ remove: true }) }) : null, el("button", { type: "button", textContent: "Cancel", onclick: () => node.close() }))));
}
function versionList(project) {
  return el("section", { className: "stack" }, el("div", { className: "row spread" }, el("h2", { textContent: "Versions" }), el("button", { type: "button", textContent: "Add version", onclick: () => editVersion(project) })),
    project.milestones.length ? null : el("p", { className: "muted", textContent: "The team plans what each version holds. Its last task sets the number." }),
    ...[...project.milestones].reverse().map((m) => el("div", { className: "stack" },
      el("div", { className: "row spread" }, el("span", {}, el("strong", { textContent: m.version }), el("span", { className: "muted", textContent: m.reached ? ` Done ${time(m.reached)}` : m.last ? ` Planned, last task ${m.last}` : " Planned" })),
        m.reached ? null : el("button", { type: "button", textContent: "Change", ariaLabel: `Change version ${m.version}`, onclick: () => editVersion(project, m) })),
      el("ul", {}, ...m.holds.map((one) => el("li", { textContent: one }))))));
}

/** What waits on GitHub: something that others wrote, which no agent has seen, or an answer that an agent wants to send. */
function decideRequest(request) {
  const project = state.projects.find((p) => p.id === request.project);
  const who = `${request.author}${request.maintainer ? ", a maintainer," : ""}`;
  const [lead, yes, no, done, hint] = request.kind === "idea" ? [`${request.author} noticed this in a review${request.link ? ` for ${taskOf(request.link)?.title ?? request.link}` : ""}. The goal does not ask for it, so nobody works on it.`, "Make it a task", "Leave it", "It is a task now.", "If you make it a task, this is added to it."]
    : request.kind === "reply" ? [`${request.author} wants to send this answer from the GitHub account of its key.`, "Send", "Do not send", "Sent.", `If you do not send it, ${request.author} gets this.`]
    : request.kind === "repo" ? [`${request.author} wants to work in this repository. If you allow it, the team can push branches there, open pull requests and merge approved work.`, "Allow", "Refuse", "Allowed.", `${request.author} gets this.`]
    : request.kind === "write" ? [`${request.author} wants to do this on GitHub. Your yes counts once.`, "Allow once", "Refuse", "Allowed.", `${request.author} gets this.`]
    : ["comment", "changes"].includes(request.kind) ? [`${who} wrote this. No agent has seen it.`, "Pass on", "Dismiss", "Passed on.", "If you pass it on, the agent gets this with it."]
    : [`${who} asks for this in ${project?.name ?? "a project"}. No agent has seen it.`, "Approve", "Turn down", "It is a goal now.", "If you approve it, the team gets this with it."];
  const note = el("textarea", { rows: 2 });
  const decide = (agreed) => act(async () => { await call("request", { id: request.id, yes: agreed, note: note.value }); node.close(); say(agreed ? done : "Decided."); await refresh(); });
  const node = dialog("", el("h1", { textContent: requestTitle(request) }), el("div", { className: "stack" },
    el("p", { className: "muted" }, `${lead} ${time(request.at)}. `, request.kind === "idea" ? null : web(request.link, "Open it on GitHub")),
    request.kind === "repo" ? null : el("blockquote", { className: "from-outside", textContent: request.text || "No text" }),
    label("Your note (optional)", note, hint),
    el("div", { className: "row" }, el("button", { type: "button", className: "main", textContent: yes, onclick: decide(true) }),
      el("button", { type: "button", textContent: no, onclick: decide(false) }), el("button", { type: "button", textContent: "Later", onclick: () => node.close() }))));
}
const requestTitle = (request) => {
  const pull = request.kind === "write" && /^PATCH \/repos\/[^/]+\/([^/]+)\/pulls\/(\d+)$/.exec(request.title);
  if (pull && /^\{\s*"state": "closed"\s*\}$/.test(request.text)) return `Close PR ${pull[2]} in ${pull[1]}`;
  return request.kind === "reply" ? `Answer by ${request.author}` : request.title || `Comment by ${request.author}`;
};
/** In the chat with an agent: what it may not do on GitHub before a yes. */
const asksLeave = (seat) => (state.requests ?? []).filter((r) => r.author === seat.name && ["write", "repo"].includes(r.kind)).map((r) => {
  const decide = (yes) => act(async () => { await call("request", { id: r.id, yes }); say(yes ? "Allowed." : "Decided."); await refresh(); });
  return el("div", { className: "notice ask" }, el("p", {}, `${seat.name} asks for your yes: `, el("strong", { textContent: requestTitle(r) })),
    el("div", { className: "row" }, el("button", { type: "button", className: "main", textContent: r.kind === "repo" ? "Allow" : "Allow once", onclick: decide(true) }),
      el("button", { type: "button", textContent: "Refuse", onclick: decide(false) }), el("button", { type: "button", textContent: "Details", onclick: () => decideRequest(r) })));
});

function tasksSide() {
  const work = state.tasks.filter((t) => t.kind === "task" && !closed(t));
  const flowing = work.filter((t) => t.branch);
  return list("tasks",
    [maker("New task", () => editTask("task"), true), maker("New goal", () => editTask("goal"))],
    group("", [
      item("All tasks", board.filter === "all", show("all"), { after: count(work.length) }),
      item("Branches and PRs", board.filter === "flow", show("flow"), { after: count(flowing.length) }),
      item("Finished", board.filter === "finished", show("finished"))]),
    ...[["GitHub", (r) => r.kind !== "idea"], ["Noticed in reviews", (r) => r.kind === "idea"]].map(([title, fits]) => group(title, (state.requests ?? []).filter(fits).map((r) => item(requestTitle(r), false, () => decideRequest(r), { strong: true, after: el("span", { className: "count hot", textContent: "Decide" }) })))),
    group("Projects", sorted("projects", state.projects.filter((p) => !p.closed), (p) => state.tasks.filter((t) => t.project?.id === p.id)).map((p) => item(p.name, board.filter === p.id, show(p.id), { after: count(work.filter((t) => t.project?.id === p.id).length) })), ["New project", () => show("all", true)()], sorter("projects")),
    group("Goals", sorted("goals", goals().filter((g) => g.status !== "cancelled" && !old(g) && (!projectOf(board.filter) || g.project?.id === board.filter)), (g) => [g, ...inGoal(g.id)]).map((g) => {
      const parts = inGoal(g.id);
      return item(g.title, board.filter === g.id, show(g.id), {
        strong: g.status === "submitted" || asks(g),
        after: g.status === "submitted" || asks(g) ? el("span", { className: "count hot", textContent: asks(g) ? "Answer" : "Check" })
          : el("span", { className: "count", textContent: g.status === "done" ? "Done" : g.status === "blocked" ? "Paused" : `${parts.filter((t) => t.status === "done").length}/${parts.length}` }),
 });
    }), null, sorter("goals")),
    group("Archived", state.projects.filter((p) => p.closed).map((p) => item(p.name, board.filter === p.id, show(p.id, true)))));
}
/** Stops one goal, and lets it go on. The other goals go on meanwhile. */
const pauseGoal = (t) => (!["open", "blocked"].includes(t.status) ? null : el("button", {
  className: t.status === "blocked" ? "main" : "", textContent: t.status === "blocked" ? "Resume goal" : "Pause goal",
  onclick: act(async () => {
    await call("task_update", { id: t.id, action: t.status === "blocked" ? "resume" : "pause" });
    await refresh();
    if (openTask) { await loadLog(); drawTask(); }
  }),
}));
function tasksMain() {
  const { filter } = board;
  const goal = taskOf(filter);
  const project = projectOf(filter);
  if (board.edit) return projectPage(project);
  const newest = project && state.tasks.filter((t) => t.kind === "goal" && t.status !== "cancelled" && t.project?.id === project.id).sort((x, y) => Number(y.id.slice(2)) - Number(x.id.slice(2)))[0];
  const person = board.who === "nobody" || state.seats.some((s) => s.name === board.who) ? board.who : "";
  if (filter === "flow") return flow();
  if (filter === "finished") return finished();
  const all = state.tasks.filter((t) => t.kind === "task" && (!goal || t.goal === goal.id) && (!project || t.project?.id === project.id) && (!person || (t.owner ?? t.assignee ?? "nobody") === person));
  const whose = select("t-who", ["", "nobody", ...state.seats.map((s) => s.name)], { "": "Everyone's tasks", nobody: "Not assigned" }, person);
  whose.setAttribute("aria-label", "Whose tasks");
  whose.onchange = () => { whose.dataset.original = board.who = whose.value; render(); };
  return [
    goal ? heading(goal.title, `${goal.id}, ${statusName(goal)}`, whose, opener(goal), pauseGoal(goal), el("button", { className: goal.status === "submitted" || asks(goal) ? "main" : "", textContent: asks(goal) ? "Answer the questions" : goal.status === "submitted" ? "Check this goal" : "Open goal", onclick: () => showTask(goal.id) }))
      : project ? heading(project.name, project.repo ? project.repo.replace(/^https:\/\//, "") : "No repository yet", whose, newest ? opener(newest) : null, el("button", { className: "with-icon", onclick: show(project.id, true) }, icon("sliders"), "Settings"))
      : heading("All tasks", "", state.seats.length ? whose : null),
    all.length
      ? el("div", { className: "columns", "data-scroll": "columns" }, ...Object.entries(COLUMNS).map(([key, title]) => {
        const inIt = all.filter((t) => column(t) === key);
        const items = key === "done" ? inIt.filter((t) => !old(t)).sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated)).slice(0, 20) : inIt;
        return el("section", { className: `column ${key}` }, el("h2", {}, title, el("span", { className: "muted", textContent: inIt.length })), ...items.map(card),
          inIt.length > items.length ? el("button", { className: "link", textContent: `${inIt.length - items.length} older in Finished`, onclick: show("finished") }) : null);
      }))
      : empty(person ? person === "nobody" ? "Every task here is assigned" : `No tasks of ${person} here` : "No tasks here yet", person ? "" : state.seats.length ? "Set a goal, and the coordinator splits it into tasks." : "Add your coordinator in Chat first. Then set a goal, and it splits it into tasks."),
  ];
}
/** Who has handed-in work now: the reviewers of the nearest team that has one, or the coordinator. The developer stays its owner, because it goes back to them if something is wrong. */
function checks(t) {
  if (t.kind !== "task" || !["submitted", "approved"].includes(t.status)) return null;
  if (t.merger ?? t.reviewer) return { names: [t.merger ?? t.reviewer], does: t.to_publish ? "Puts it online after you press Publish" : t.status === "approved" ? "Merges it" : "Reviews it" };
  const seat = (name) => state.seats.find((s) => s.name === name);
  const reviews = state.seats.filter((s) => s.role === "pr" && s.name !== t.owner);
  let near = [];
  for (let boss = seat(t.owner)?.reports_to; boss && !near.length; boss = seat(boss)?.reports_to) near = reviews.filter((s) => s.reports_to === boss);
  const names = (near.length ? near : reviews).map((s) => s.name);
  return { names: names.length ? names : [state.seats.find((s) => s.role === "coordinator")?.name ?? "leader"], does: t.status === "approved" ? "Merges it" : "Reviews it" };
}
/** The name of a task with its number in front, which is how the agents call it. */
const titled = (t) => [el("span", { className: "number", textContent: t.id }), ` ${t.title}`];
function card(t) {
  const now = checks(t);
  const who = t.owner ?? t.assignee;
  const ticked = t.steps.filter((s) => s.done).length;
  return el("button", { className: "card", onclick: () => showTask(t.id) },
    el("span", {}, titled(t)),
    t.blocked ? el("span", { className: `tag ${t.blocked.as === "decision" ? "ask" : "bad"}`, textContent: blockName(t) }) : null,
    t.blocked ? el("span", { className: "why", title: t.blocked.why, textContent: `${you(t.blocked.by)}: ${named(t.blocked.why)}` }) : null,
    t.closed ? el("span", { className: `tag ${["already_done", "no_code"].includes(t.closed.as) ? "good" : "plain"}`, textContent: ENDS[t.closed.as] }) : null,
    t.closed?.why ? el("span", { className: "why", title: t.closed.why, textContent: `${you(t.closed.by)}: ${named(t.closed.why)}` }) : null,
    onPause(t) ? el("span", { className: "tag plain", textContent: "Paused" }) : null,
    waitsFor(t).length ? el("span", { className: "tag plain", textContent: "Waiting" }) : null,
    waitsFor(t).length ? el("span", { className: "why", textContent: `For ${waitsFor(t).map((one) => taskOf(one)?.title ?? one).join(", ")}` }) : null,
    t.steps.length ? el("span", { className: "row muted" }, el("progress", { max: t.steps.length, value: ticked, "aria-label": "Steps done" }), `${ticked}/${t.steps.length}`) : null,
    el("span", { className: `row${now || who ? "" : " muted"}`, title: "Assignee" }, now || who ? avatar(now?.names[0] ?? who) : null, now ? `${now.names.map(you).join(" or ")} ${now.does.toLowerCase()}` : who ?? "Nobody assigned"),
    now ? el("span", { className: "muted", textContent: `Developer: ${who}` }) : null,
    t.project && !projectOf(board.filter) && state.projects.length > 1 ? el("span", { className: "muted", textContent: t.project.name }) : null);
}

const github = (target) => /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(target?.repo ?? "")?.[1];
const url = (branch) => branch.split("/").map(encodeURIComponent).join("/");
/** Before that, the branch may not be on GitHub yet. */
/** Shows what a goal or a task made, in a tab of its own. */
const opener = (t, className = "") => (!state.opens || !t.target?.repo.startsWith("https://github.com/") || (t.kind === "task" && !(t.branch && ["submitted", "approved"].includes(t.status))) ? null
  : el("button", { className: `with-icon ${className}`, title: t.kind === "goal" && t.status === "open" ? "Try what is there so far" : "Try what was built", onclick: act(async () => {
    // A tab that opens later than the click is held back by the browser.
    const tab = open("about:blank", "_blank");
    if (!tab) throw new Error("Your browser held back the new tab. Allow pop-ups for the board.");
    tab.opener = null;
    tab.document.body.textContent = "Getting it from GitHub...";
    try { tab.location.replace(new URL((await call("result_open", { id: t.id })).url, location.href).href); } catch (error) { tab.close(); throw error; }
  }) }, icon("out"), "Playtest it"));
const handedIn = (t) => t.branch && t.evidence;
function branchLink(t) {
  const repo = github(t.target);
  return handedIn(t) && repo ? web(`https://github.com/${repo}/tree/${url(t.branch)}`, t.branch) : el("code", { textContent: t.branch ?? "" });
}
/** GitHub's page that compares the branch with where it goes. */
function comparePage(t) {
  const into = t.target?.upstream ?? t.target;
  const [repo, from] = [github(into), github(t.target)];
  if (!handedIn(t) || !repo || !from) return null;
  const branch = t.target.upstream ? `${from.replace("/", ":")}:${url(t.branch)}` : url(t.branch);
  return `https://github.com/${repo}/compare/${into.branch ? `${url(into.branch)}...` : ""}${branch}`;
}
const changesLink = (t) => (comparePage(t) ? web(comparePage(t), "See the changes") : null);
const intoText = (target) => (target.upstream ? targetText(target.upstream) : target.branch ?? "main branch");
const targetText = (target) => `${target.repo.replace(/^https:\/\/|\.git$/g, "")}${target.branch ? `, branch ${target.branch}` : ""}`;

/** Finished more than a week ago: it leaves the board, and stays under Finished. */
const old = (t) => closed(t) && Date.now() - Date.parse(t.updated) > 7 * 24 * 3600_000;
const past = { text: "", key: null, rows: null };
/** Everything finished or closed, also what is no longer on the board. */
function finished() {
  // Looked up again when the words change, or when something is finished or opened again.
  const key = JSON.stringify([past.text, state.tasks.filter(closed).map((t) => [t.id, t.updated])]);
  if (past.key !== key) {
    past.key = key;
    call("finished", { text: past.text }).then((rows) => { if (past.key === key) { past.rows = rows; render(); } }, (error) => say(error.message));
  }
  const find = el("input", { id: "t-find", type: "search", value: past.text, placeholder: "Search", "aria-label": "Search finished tasks" });
  find.oninput = () => { find.dataset.original = past.text = find.value; render(); };
  return [heading("Finished", "Done or closed. The board shows them for a week, here they stay", find),
    !past.rows ? empty("Loading", "") : past.rows.length ? el("div", { className: "body", "data-scroll": "finished" }, el("table", {},
      el("thead", {}, el("tr", {}, ...["Task", "How it ended", "Who", "When"].map((h) => el("th", { textContent: h })))),
      el("tbody", {}, ...past.rows.map((t) => el("tr", {},
        el("td", {}, taskOf(t.id) ? el("button", { className: "link", textContent: t.id, onclick: () => showTask(t.id) }) : t.id, ` ${t.title}`),
        el("td", {}, `${t.ended[0].toUpperCase()}${t.ended.slice(1)}`, t.why ? el("div", { className: "muted", textContent: t.why }) : null, t.link ? web(t.link, "Open pull request") : null),
        el("td", { textContent: t.by ? you(t.by) : "" }),
        el("td", { textContent: new Date(t.at).toLocaleDateString() }))))))
      : empty(past.text ? "Nothing found" : "Nothing finished yet", ""),
  ];
}

/** Every branch on its way in, and whose move it is. */
function flow() {
  const rows = state.tasks.filter((t) => t.kind === "task" && t.branch && t.status !== "cancelled");
  const turn = (t) => {
    const pr = checks(t)?.names.map(you).join(" or ") ?? "the reviewer";
    return { open: "Waits for someone to take it", claimed: `${t.owner} works on it`, blocked: `${t.owner} is blocked`, submitted: `${pr} reviews it`, approved: "Approved, its pull request is not open yet", pr: "Approved, waits to be merged", done: "Merged" }[t.status === "blocked" ? "blocked" : column(t)] + (t.blocked && t.status !== "blocked" ? ", blocked" : "");
  };
  return [heading("Branches and PRs", "Each branch, where it goes, and whose move it is"),
    rows.length ? el("div", { className: "body", "data-scroll": "flow" }, el("table", {},
      el("thead", {}, el("tr", {}, ...["Task", "Branch", "Goes into", "Pull request", "Now"].map((h) => el("th", { textContent: h })))),
      el("tbody", {}, ...rows.map((t) => el("tr", {},
        el("td", {}, el("button", { className: "link", textContent: t.id, onclick: () => showTask(t.id) }), ` ${t.title}`),
        el("td", {}, branchLink(t), el("div", { className: "muted" }, t.owner ? `by ${t.owner} ` : "", changesLink(t))),
        el("td", { textContent: t.target ? intoText(t.target) : "" }),
        el("td", {}, t.link ? web(t.link, /\/(?:pull|merge_requests)\/(\d+)/.exec(t.link)?.[1] ? `PR ${/\/(?:pull|merge_requests)\/(\d+)/.exec(t.link)[1]}` : "Open") : ""),
        el("td", {}, turn(t)))))))
      : empty("No branches yet", "A branch appears here when an agent saves or hands in work with it."),
  ];
}

const label = (words, control, hint) => el("label", {}, words, hint ? el("span", { className: "muted", textContent: hint }) : null, control);
/** Asks before something that cannot be undone or that stops somebody. The question ends at the first question mark, and the rest explains it. */
function sure(words) {
  const [, question, more] = /^(.*?\?)\s*(.*)$/s.exec(words);
  const verb = /^(Shut down|Sign|\S+)/.exec(question)[1];
  return new Promise((answer) => {
    let yes = false;
    const node = dialog("sure", el("h2", { textContent: question }), more ? el("p", { textContent: more }) : "",
      el("div", { className: "row" }, el("button", { type: "button", className: verb === "Delete" ? "danger" : "main", textContent: verb === "Sign" ? "Sign out" : verb, onclick: () => { yes = true; node.close(); } }),
        el("button", { type: "button", textContent: "Cancel", onclick: () => node.close() })));
    node.addEventListener("close", () => answer(yes));
  });
}
function form(title, button, work, ...fields) {
  const node = dialog("", el("h1", { textContent: title }), el("form", { className: "stack", onsubmit: act(async () => { await work(); node.close(); await refresh(); }) },
    ...fields,
    el("div", { className: "row" }, el("button", { className: "main", textContent: button }), el("button", { type: "button", textContent: "Cancel", onclick: () => node.close() }))));
  return node;
}
const linesOf = (node) => node.value.split("\n").map((line) => line.trim()).filter(Boolean);
/** Boxes to tick, for a choice of several. */
function choices(options, chosen = []) {
  const boxes = options.map(([value, words]) => [value, el("input", { type: "checkbox", checked: chosen.includes(value) }), words]);
  return { node: el("div", { className: "choices" }, ...boxes.map(([, box, words]) => el("label", { className: "choice" }, box, words))), value: () => boxes.filter(([, box]) => box.checked).map(([value]) => value) };
}
const folders = () => [...new Set(state.files.flatMap((f) => f.path.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"))))];
/** What can be given to a task. Everyone already gets the "everyone" folder. */
const attachable = () => [...folders().map((f) => [f, `${f}/ (the whole folder)`]), ...state.files.map((f) => [f.path, f.path])]
  .filter(([path]) => !/^everyone(\/|$)/i.test(path)).sort((a, b) => a[0].localeCompare(b[0]));

function editTask(kind, old) {
  const goal = kind === "goal";
  const title = el("input", { required: true, maxLength: 200, value: old?.title ?? "", placeholder: goal ? "Create a racing game" : "Create a car" });
  const body = el("textarea", { required: true, rows: 4, value: old?.body ?? "" });
  const about = el("textarea", { rows: 2, value: old?.summary ?? "" });
  const checks = el("textarea", { rows: 2, value: old?.checks ?? "" });
  const target = el("input", { value: old?.own_target ? `${old.target.repo}${old.target.branch ? `#${old.target.branch}` : ""}` : "", placeholder: "https://github.com/you/game" });
  const upstream = el("input", { value: old?.own_upstream ? `${old.target.upstream.repo}${old.target.upstream.branch ? `#${old.target.upstream.branch}` : ""}` : "", placeholder: "https://github.com/original/game" });
  const steps = el("textarea", { rows: 3, placeholder: "add wheels" });
  const paths = el("textarea", { rows: 2, value: old?.paths.join("\n") ?? "", placeholder: "src/cars" });
  const size = select("n-size", ["quick", "normal", "thorough"], { quick: "Quick: a first version soon, 2 agents", normal: "Normal: all of it, up to 4 agents", thorough: "Thorough: with detail and polish, up to 6 agents" }, old?.scale || "normal");
  const openGoals = goals().filter((g) => !closed(g) || g.id === old?.goal);
  const ask = el("input", { type: "checkbox", checked: true });
  const under = select("n-goal", ["", ...openGoals.map((g) => g.id)], { "": "None", ...Object.fromEntries(openGoals.map((g) => [g.id, g.title])) },
    old ? old.goal ?? "" : taskOf(board.filter)?.kind === "goal" ? board.filter : openGoals.find((g) => !projectHere() || g.project?.id === projectHere())?.id ?? "");
  const project = projectChoice("n-project", old ? old.project?.id ?? "" : projectHere());
  // A task of a goal is in the project of that goal.
  const follow = () => { project.disabled = !goal && !!under.value; if (project.disabled) project.value = taskOf(under.value)?.project?.id ?? ""; };
  under.onchange = follow;
  follow();
  const who = select("n-to", ["", ...state.seats.map((s) => s.name)], { "": "The coordinator, or whoever is free" });
  const after = choices(state.tasks.filter((t) => t.kind === "task" && t.id !== old?.id && (!closed(t) || old?.depends_on.includes(t.id))).map((t) => [t.id, `${t.id} ${t.title}`]), old?.depends_on);
  const given = choices(attachable());
  const marks = state.work_kinds.filter((one) => !NO_MARK.includes(one.id)).map((one) => one.name);
  const mark = select("n-mark", ["", ...marks], { "": "Ordinary coding" }, old?.marked_for ?? "");
  const upload = el("input", { type: "file", multiple: true });
  form(old ? `Change ${old.id}` : goal ? "New goal" : "New task", old ? "Save" : goal ? "Set goal" : "Create task", async () => {
    const input = { kind, title: title.value, summary: about.value, body: body.value, checks: checks.value, target: target.value.trim(), upstream: upstream.value.trim() };
    if (goal) input.scale = size.value;
    if (goal && !old) input.ask = ask.checked;
    if (goal || !under.value) input.project = project.value;
    if (!goal) Object.assign(input, { goal: under.value, paths: linesOf(paths), depends_on: [...after.value(), ...(old?.after_all ? ["all"] : [])] });
    if (kind === "task" && marks.length) input.work = mark.value;
    if (old) return void await call("task_edit", { id: old.id, ...input });
    const { id } = await call("task_create", { ...input, steps: linesOf(steps), attach: given.value(), assignee: who.value });
    await uploadTo(upload.files, `tasks/${id}`);
    if (upload.files.length) await call("attach", { id, path: `tasks/${id}` });
  },
    goal ? el("p", { className: "muted", textContent: "The coordinator splits a goal into tasks. Only you can close it." }) : null,
    label("Title", title),
    old?.summary || (old && old.created_by !== "leader") ? label("In short", about, "What it is about, in plain words") : null,
    label("What to do", body),
    goal ? label("Size", size, "How much work it deserves. The coordinator takes on the developers it needs, each in its own VM.") : null,
    goal && !old ? el("label", { className: "check" }, ask, "Ask me first what is still open, and again if my answers leave something open. After that the team works alone") : null,
    label("Done when", checks, "How anyone can check it. Optional."),
    goal ? null : label("Part of goal", under),
    state.projects.length ? label("Project", project) : null,
    label("Repository", target, state.projects.length ? "Leave it empty to use that of the project." : goal ? "Paste its link. Each agent clones it and makes its own branches. To send pull requests to another branch than the main one, paste the link to that branch." : "Leave it empty to use that of the goal."),
    label("Pull requests go to", upstream, "Only if the repository above is a fork: paste the link to the original."),
    el("div", {}, el("button", { type: "button", className: "link", textContent: "How to give agents access to GitHub", onclick: githubGuide })),
    old || goal ? null : label("Assign to", who),
    goal || !marks.length ? null : label("Kind of work", mark, "Only agents that do this get it."),
    old || goal ? null : label("Steps, one per line", steps, "The agent can add more, and ticks them off."),
    old ? null : el("fieldset", {}, el("legend", { textContent: "Files to give" }), given.node.childElementCount ? given.node : null, label("Add new files from this PC", upload)),
    goal ? null : el("details", {}, el("summary", { textContent: "Order and overlap" }), el("div", { className: "stack pad" },
      after.node.childElementCount ? el("fieldset", {}, el("legend", { textContent: "Starts after" }), after.node) : null,
      label("Files or folders it changes, one per line", paths, "The board stops two agents from changing the same ones."))));
}

let openTask = null;
/** Whether the window of the open task is being drawn, and not the page behind it. */
let drawingTask = false;
function showTask(id) {
  if (!taskOf(id)) return say(`There is no task ${id}.`);
  openTask?.node.close();
  openTask = { id, log: [], comments: [], mentions: [], tab: "comments", unfolded: new Set(), node: dialog("wide-dialog", el("div", { className: "task" })) };
  const mine = openTask;
  // The one before it tells that it closed only after this one is open.
  mine.node.addEventListener("close", () => { if (openTask === mine) openTask = null; });
  // The task itself shows at once, also when its history cannot be read.
  drawTask();
  act(async () => { await loadLog(); drawTask(); })();
}
async function loadLog() {
  const { id } = openTask;
  const place = `task:${id.slice(2)}`;
  const newest = (list) => [...list].sort((a, b) => new Date(b.at) - new Date(a.at));
  const [log, comments, mentions, whole] = await Promise.all([call("task_log", { id }), call("history", { place }), call("task_mentions", { id }), state.tasks.some((t) => t.id === id && t.light) ? call("read", { id }) : null]);
  if (openTask?.id !== id) return;
  if (whole) Object.assign(state.tasks.find((t) => t.id === id), whole.task, { light: false });
  // That it was made stands in its history.
  Object.assign(openTask, { log, comments: newest(comments.filter((m) => !/^New (task|goal) T-\d+: /.test(m.text))), mentions: newest(mentions) });
  if (document.visibilityState === "visible" && unreadIn(place)) {
    await call("seen", { place });
    for (const n of state.notifications) if (n.place === place) n.unread = false;
    state.places.find((p) => p.place === place).unread = 0;
  }
}
function drawTask() {
  if (!openTask || !taskOf(openTask.id)) return;
  drawingTask = true;
  try { redraw(openTask.node.querySelector(".task"), openTask.id, () => taskParts(taskOf(openTask.id))); } finally { drawingTask = false; }
}
const TRACK = { open: "To do", claimed: "Working", submitted: "Review", approved: "Approved", pr: "To merge", done: "Done" };
const WORDS = {
  asked: "asked what is open", leaves: "leaves out or limits:", raised: "left this open:", clear: "understood it like this:", answered: "answered", created: "created it", edited: "changed the text", assigned: "gave it to", claim: "started", release: "gave it back", saved: "saved progress", step_added: "added a step", need_added: "noted what it needs first:", need_met: "ticked off as there:", need_unmet: "noted as not there:", step_done: "ticked off",
  step_reopened: "reopened a step", submit: "handed it in", approve: "approved it", reject: "asked for changes", pr: "opened the pull request", done: "marked it done", take: "took it out of review to change it", reclaim: "took it back", block: "blocked it", unblock: "unblocked it", pause: "paused it", resume: "let it go on", cancel: "closed it", close: "closed it", reopen: "opened it again",
  assign: "gave it to", attached: "added files", detached: "removed files",
};
/** Closes a task that nobody has to work on. What is in the note becomes the reason. */
function closeAs(t) {
  const node = el("select", { "aria-label": "Close without work", title: "For a task that nobody has to work on. A note says why", onchange: act(async () => {
    const as = node.value;
    node.value = "";
    await call("task_update", { id: t.id, action: "close", as, note: $("t-note").value });
    clear("t-note");
    await refresh();
    await loadLog();
    drawTask();
  }) },
    el("option", { value: "", textContent: "Close as..." }), ...Object.entries(ENDS).map(([value, textContent]) => el("option", { value, textContent })));
  return node;
}
/** The link of a pull request or an issue in a text. The board can watch that. */
const prLink = (words) => /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+[^\s]*/.exec(words)?.[0] ?? null;
const showUntil = () => { $("t-until").hidden = !state.watches || !prLink($("t-need").value); };
/** What a pull request must become. It shows when there is a link to one. */
function untilPick() {
  const node = select("t-until", ["merged", "rejected", "failed", "decided"], { merged: "until it is merged", rejected: "until it is closed or invalid", failed: "until it fails its checks", decided: "until it is merged or closed" }, "merged");
  node.setAttribute("aria-label", "What must happen to it");
  node.hidden = !prLink($("t-need")?.value ?? "");
  return node;
}
/** Who has the task and whether they started, and a way to give it to someone else. */
function assigneePart(t, people, move) {
  const who = t.owner ?? t.assignee;
  const does = closed(t) ? "Had this task" : !t.owner ? "Has not started yet" : { claimed: "Works on it", blocked: "Started, and stopped for now", submitted: "Did the work. Gets it back if something is wrong", approved: "Did the work, and it is approved" }[t.status] ?? "";
  const now = checks(t);
  const inside = (name, words) => [name ? avatar(name) : el("span", { className: "avatar none", "aria-hidden": "true" }), el("div", {}, el("strong", { textContent: name ? you(name) : "Nobody" }), words ? el("p", { className: "muted", textContent: words }) : null)];
  const person = (name, words) => el("div", { className: "assignee" }, ...inside(name, words));
  const give = (to) => async (event) => {
    if (t.owner && !(await sure(`Take this task from ${t.owner}? What ${t.owner} saved stays with the task.`))) return;
    move("assign", "", false, () => ({ to })).onclick(event);
  };
  const pick = ({ currentTarget: button }) => {
    const menu = el("div", { id: "assign-menu", className: "menu", popover: "auto", role: "menu", "aria-label": "Assign to", ontoggle: ({ newState }) => { if (newState === "closed") menu.remove(); } },
      ...[null, ...people].map((name) => el("button", { className: "item assignee", role: "menuitemradio", "aria-checked": String(name === (who ?? null)), onclick: (event) => {
        menu.hidePopover();
        if (name !== (who ?? null)) give(name ?? "nobody")(event);
      } }, ...inside(name))));
    menu.onkeydown = (event) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const all = [...menu.children];
      all.at((all.indexOf(document.activeElement) + step) % all.length).focus();
    };
    // Outside the open dialog nothing can be clicked.
    (button.closest("dialog") ?? document.body).append(menu);
    menu.showPopover();
    const box = button.getBoundingClientRect();
    menu.style.minWidth = `${box.width}px`;
    menu.style.left = `${Math.max(8, Math.min(box.left, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(box.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
    (menu.querySelector('[aria-checked="true"]') ?? menu.firstChild).focus({ focusVisible: false });
  };
  const free = ["open", "claimed", "blocked"].includes(t.status) && people.length;
  return el("section", { className: "people" }, el("h2", { textContent: now || !closed(t) ? "Assignee" : "Developer" }),
    ...(now ? [...now.names.map((name) => person(name, now.does)), el("h2", { textContent: "Developer" })] : []),
    free ? el("button", { id: "t-assignee", className: "assignee choose", title: "Give it to someone else", "aria-haspopup": "menu", onclick: pick }, ...inside(who, who ? does : "Click to choose someone")) : person(who, who ? does : ""),
    el("h2", { textContent: "Created by" }), person(t.created_by, ""));
}
function taskParts(t) {
  const goal = t.kind === "goal";
  const isClosed = closed(t);
  const change = (action, input) => act(async () => { await call(action, input); await refresh(); await loadLog(); drawTask(); });
  const move = (action, words, main = false, more = () => ({})) => el("button", { className: main ? "main" : "", textContent: words, onclick: act(async () => {
    await call("task_update", { id: t.id, action, note: $("t-note")?.value, ...more() });
    if ($("t-note")) clear("t-note");
    await refresh();
    await loadLog();
    drawTask();
  }) });
  const order = Object.keys(TRACK);
  const at = order.indexOf(column(t));
  const save = t.last_checkpoint;
  const part = (title, ...body) => el("section", {}, el("h2", { textContent: title }), ...body);
  const text = (value) => formatted(value, links);
  const canStep = ["open", "claimed", "blocked"].includes(t.status);
  const free = attachable().filter(([path]) => !t.attached.includes(path));
  const people = state.seats.map((s) => s.name);
  const tab = (name, title, all) => el("button", { id: `t-${name}`, "aria-pressed": openTask.tab === name, onclick: () => { openTask.tab = name; drawTask(); } }, title, count(all.length));
  const comment = (m, where = null) => el("article", { id: `c-${m.id ?? m.row}`, className: "comment" }, avatar(m.from),
    el("div", {}, el("p", {}, el("strong", { textContent: you(m.from) }), " ", el("span", { className: "muted", textContent: time(m.at) }), where ? [" ", where] : null), ...folded(m.id ?? `o${m.row}`, m.text)));
  /** A long comment shows its start until you ask for the rest. */
  const folded = (id, words) => {
    if (words.length < 500) return [text(words)];
    const open = openTask.unfolded.has(id);
    const node = text(words);
    if (!open) node.classList.add("folded");
    return [node, el("button", { className: "link", textContent: open ? "Show less" : "Show all", onclick: () => { openTask.unfolded[open ? "delete" : "add"](id); drawTask(); } })];
  };
  const send = act(async () => {
    const words = $("t-note").value.trim();
    if (!words) return void $("t-note").focus();
    await call("post", { to: t.id, text: words });
    clear("t-note");
    if (openTask) openTask.tab = "comments";
    await refresh();
    openTask?.node.querySelector(".comment")?.scrollIntoView({ block: "nearest" });
  });
  return [
    el("header", { className: "row spread" },
      el("div", { className: "grow" }, el("h1", {}, titled(t)),
        el("p", { className: "muted" }, [goal ? "goal" : null, statusName(t), goal ? `created by ${you(t.created_by).toLowerCase()}` : null].filter(Boolean).join(", "),
          t.project ? `, project ${t.project.name}` : "",
          t.goal ? [", part of ", el("button", { className: "link", textContent: taskOf(t.goal)?.title ?? t.goal, onclick: () => showTask(t.goal) })] : null)),
      el("div", { className: "row" },
        opener(t, t.status === "submitted" || t.to_publish ? "main" : ""),
        isClosed ? null : el("button", { textContent: "Edit", onclick: () => editTask(t.kind, t) }),
        el("button", { className: "tool", "aria-label": "Close", onclick: () => openTask.node.close() }, icon("close")))),
    goal || t.closed || t.status === "cancelled" ? null : el("ol", { className: "track", "aria-label": "Progress" }, ...order.map((key, index) =>
      el("li", { className: index < at || t.status === "done" ? "past" : index === at ? (t.blocked ? "now blocked" : "now") : "", textContent: index === at && t.blocked ? blockName(t) : index === at && waitsFor(t).length ? "Waiting" : TRACK[key] }))),
    el("div", { className: "task-body", "data-scroll": `task-${t.id}` },
      t.closed ? el("div", { className: `stopped ended ${t.closed.as}` }, el("div", { className: "grow" }, el("strong", { textContent: `${ENDS[t.closed.as]}, closed by ${t.closed.by === "leader" ? "you" : t.closed.by}` }), t.closed.why ? el("p", {}, ...rich(t.closed.why)) : null), move("reopen", "Reopen")) : null,
      questionsPart(t),
      chosenPart(t),
      el("div", { className: "stack" },
        t.to_publish ? part("Ready for you to try", el("div", { className: "stack" }, text(t.changes || "The reviewer did not say what is new."),
          el("div", { className: "row" }, t.preview ? web(t.preview, "Open the preview") : opener(t)),
          el("p", { className: "muted", textContent: `Keys and passwords: ${t.leaks || "Not searched."}` }))) : null,
        ...(t.summary ? [part("In short", text(t.summary))] : t.created_by === "leader" ? [part("What to do", text(t.body))]
          : [part("In short", el("p", { className: "muted", textContent: `${t.created_by} has not written this part yet.` }))]),
        goal || isClosed ? null : part("What blocks it", t.blocked ? el("div", { className: "stopped" }, el("div", { className: "grow" },
          el("strong", { textContent: `${blockName(t)}, ${t.blocked.by === "leader" ? "by you" : `says ${t.blocked.by}`}` }), el("p", {}, ...rich(t.blocked.why || "No reason given")),
          el("div", { className: "answer" }, field("textarea", "t-answer", "", { rows: 1, "aria-label": "Message with the unblock", placeholder: t.blocked.as === "decision" ? "Your answer" : "Message to the agents (optional)" }),
            // What stands in the comment box goes along too, so that nothing typed is lost.
            move("unblock", "Unblock", true, () => ({ note: [$("t-answer").value.trim(), $("t-note").value.trim()].filter(Boolean).join("\n\n") }))))) : el("p", { className: "muted", textContent: "Nothing" })),
        t.questions?.understood ? part("How the coordinator understood it", text(t.questions.understood), isClosed ? null : el("p", { className: "muted", textContent: "Not what you meant? Write a comment, and the coordinator changes the plan." })) : null,
        goal ? part("Tasks", inGoal(t.id).length ? el("div", {}, ...inGoal(t.id).reverse().map((c) => item(`${c.id} ${c.title}`, false, () => showTask(c.id), { after: el("span", { className: "muted", textContent: statusName(c) }) }))) : el("p", { className: "muted", textContent: "The coordinator has not split it yet." })) : null,
        goal || (isClosed && !t.depends_on.length && !t.after_all && !t.needs?.length) ? null : part("Needed first",
          ...t.depends_on.map((id) => { const before = taskOf(id), done = before?.status === "done", dropped = before?.status === "cancelled"; return el("div", { className: "choice", title: "The board ticks this when that task is done" },
            el("input", { type: "checkbox", checked: done, ariaDisabled: "true", ariaLabel: `${id} is done`, onclick: (event) => event.preventDefault() }), el("span", {}, ...rich(id)), el("span", { className: "muted state", textContent: done ? "Done" : dropped ? "Cancelled" : "Waiting" })); }),
          t.after_all ? el("div", { className: "choice", title: "Also those that are made later" },
            el("input", { type: "checkbox", checked: !t.after_all.length, ariaDisabled: "true", ariaLabel: "All other tasks of the goal are done", onclick: (event) => event.preventDefault() }), el("span", { textContent: "All other tasks of the goal" }), el("span", { className: "muted state", textContent: t.after_all.length ? `${t.after_all.length} left` : "Done" })) : null,
          ...(t.needs ?? []).map((n) => el("label", { className: "choice" },
            el("input", { type: "checkbox", checked: n.met, disabled: isClosed, onchange: (event) => change("met", { id: n.id, done: event.target.checked })() }),
            el("span", {}, ...rich(n.title), n.how ? el("span", { className: "muted" }, " ", ...rich(n.how)) : null,
              n.link ? el("span", { className: "watch muted" }, web(n.link, n.link.replace("https://github.com/", "")), n.met ? null : ` ${n.stands ?? "is being looked up"}. The board waits until it ${n.until}, and then tells the agents.`) : null),
            el("span", { className: "muted state", textContent: n.met ? "Done" : "Waiting" }))),
          t.depends_on.length || t.after_all || t.needs?.length ? null : el("p", { className: "muted", textContent: "Nothing" }),
          isClosed ? null : el("form", { className: "row nowrap", onsubmit: act(async () => {
            const words = $("t-need").value;
            const link = state.watches ? prLink(words) : null;
            await call("need", { id: t.id, title: link ? words.replace(link, "").trim() : words, ...(link ? { link, until: $("t-until").value } : {}) });
            clear("t-need");
            await refresh();
          }) },
            field("input", "t-need", "", { required: true, maxLength: 400, placeholder: state.watches ? "Paste the link of a pull request, or write what must be there" : "Such as a pull request that must be merged", "aria-label": "Needed first", oninput: showUntil }), untilPick(), el("button", { textContent: "Add" }))),
        t.summary || t.created_by !== "leader" || t.checks ? el("details", { id: "t-details", className: "details" }, el("summary", { textContent: "Details for the agents" }), el("div", { className: "stack" },
          t.summary || t.created_by !== "leader" ? part("What to do", text(t.body)) : null, t.version ? part("Version", text(t.version)) : null, t.checks ? part("Done when", text(t.checks)) : null)) : null,
        t.marked_for ? part("Marked for", el("p", { textContent: t.marked_why ? `${t.marked_for}: ${t.marked_why}` : t.marked_for })) : null,
        goal || (isClosed && !t.steps.length) ? null : part("Steps",
          ...t.steps.map((s) => el("label", { className: "choice" },
            el("input", { type: "checkbox", checked: s.done, disabled: !canStep, onchange: (event) => change("tick", { id: s.id, done: event.target.checked })() }), el("span", { textContent: s.title }), el("span", { className: "muted", textContent: you(s.by) }))),
          canStep ? el("form", { className: "row nowrap", onsubmit: act(async () => { await call("step", { id: t.id, title: $("t-step").value }); clear("t-step"); await refresh(); }) },
            field("input", "t-step", "", { required: true, placeholder: "Add a step", "aria-label": "New step" }), el("button", { textContent: "Add" })) : t.steps.length ? null : el("p", { className: "muted", textContent: "None" })),
        save && !isClosed ? part(`Last save, ${time(save.at)}`, text(`Done: ${save.done}\nNext: ${save.next}`)) : null,
        t.evidence ? part("How it was checked", text(t.evidence)) : null,
        el("section", {},
          el("div", { className: "sorts" }, tab("comments", "Comments", openTask.comments), tab("mentions", "Said in chat", openTask.mentions),
            el("button", { className: "with-icon", title: `The chat about ${t.id} only`, onclick: (event) => { openTask.node.close(); openPlace(`task:${t.id.slice(2)}`)(event); } }, icon("chat"), "Open in chat")),
          ...(openTask.tab === "comments" ? openTask.comments.map((m) => comment(m)) : openTask.mentions.map((m) => comment(m, el("button", { className: "link", title: "Show it in the chat", textContent: m.place.startsWith("dm:") ? `Chat with ${placeName(m.place)}` : placeName(m.place), onclick: showMention(m) })))),
          openTask[openTask.tab].length ? null : el("p", { className: "muted", textContent: openTask.tab === "comments" ? "None yet" : `Nothing yet. Write ${t.id} in a message in any chat, and it shows up here.` })),
        part("History", el("ul", { className: "history" }, ...openTask.log.map((e) => el("li", { className: "cut-3", title: e.detail.changes ?? e.detail.note ?? "" },
          el("span", { className: "muted", textContent: time(e.at) }), " ", el("strong", { textContent: you(e.actor) }), ` ${WORDS[e.kind.slice(5)] ?? e.kind} `,
          el("span", { className: "muted", textContent: [{ ...ENDS, ...BLOCKS }[String(e.detail.as ?? "").replaceAll("-", "_")], e.detail.to, e.detail.title, e.detail.path, e.detail.branch, e.detail.link, e.detail.done, e.detail.changes, e.detail.note].filter((v) => typeof v === "string").join(", ") })))))),
      el("div", { className: "stack facts" },
        goal ? null : assigneePart(t, people, move),
        part("Branch and pull request",
          el("dl", {},
            el("dt", { textContent: "Repository" }), el("dd", { textContent: t.target ? targetText(t.target) : "Not set. Use Edit to paste the link." }),
            ...(t.target?.upstream ? [el("dt", { textContent: "Pull requests go to" }), el("dd", { textContent: targetText(t.target.upstream) })] : []),
            ...(goal ? [] : [el("dt", { textContent: "Work branch" }), el("dd", {}, t.branch ? branchLink(t) : "None yet", t.commit ? el("div", { className: "muted", textContent: `Commit ${t.commit}` }) : null, changesLink(t))]),
            ...(goal ? [] : [el("dt", { textContent: "Pull request" }), el("dd", {}, t.link ? web(t.link, t.link.replace(/^https?:\/\/(github\.com\/)?/, "")) : "None yet")]),
            ...(t.reviewer && !["open", "claimed"].includes(t.status) ? [el("dt", { textContent: t.status === "submitted" ? "Reviewer" : "Approved by" }), el("dd", { textContent: you(t.reviewer) })] : []))),
        part("Files",
          ...t.attached.map((path) => el("div", { className: "row spread nowrap" }, el("button", { className: "link cut", textContent: path, onclick: (event) => { openTask.node.close(); openFile(state.files.find((f) => f.path === path || f.path.startsWith(`${path}/`))?.path ?? null)(event); } }),
            isClosed ? null : el("button", { className: "tool", "aria-label": `Remove ${path}`, title: "Remove from this task", onclick: change("attach", { id: t.id, path, remove: true }) }, icon("close")))),
          t.attached.length ? null : el("p", { className: "muted", textContent: goal ? "Files you add here go to every task of this goal." : "Only those for everyone and for the goal." }),
          isClosed ? null : free.length ? el("div", { className: "row nowrap" }, select("t-file", free.map(([p]) => p), Object.fromEntries(free)), el("button", { textContent: "Give", onclick: act(() => change("attach", { id: t.id, path: $("t-file").value })()) })) : null,
          isClosed ? null : label("Add from this PC", el("input", { type: "file", multiple: true, onchange: act(async (event) => {
            await uploadTo(event.target.files, `tasks/${t.id}`);
            await call("attach", { id: t.id, path: `tasks/${t.id}` });
            await refresh();
          }) }))),
        t.paths.length ? part("Changes only", el("pre", { textContent: t.paths.join("\n") })) : null,
        null)),
    el("footer", { className: "stack" },
      el("form", { className: "write", onsubmit: send },
        field("textarea", "t-note", "", { "aria-label": "Comment", placeholder: t.status === "submitted" ? "Write what you checked, or what should change" : "Write a comment", rows: 1, onkeydown: (event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
        } }),
        el("div", { className: "row spread nowrap" }, el("span", { className: "muted shortcut", textContent: "Shift+Enter for a new line" }), el("button", { className: "main", textContent: "Send" }))),
      el("div", { className: "row moves" },
        goal ? pauseGoal(t) : null,
        goal && !isClosed ? move("done", "Close goal", t.status === "submitted") : null,
        t.to_publish ? move("publish", "Publish", true) : null,
        t.status === "submitted" && !goal ? move("approve", "Approve", true) : null,
        t.status === "submitted" || (t.status === "approved" && !goal) ? move("reject", goal ? "Not there yet" : "Ask for changes") : null,
        !goal && !isClosed ? move("done", "Mark done") : null,
        !goal && !isClosed && !t.blocked ? el("button", { textContent: "Block", title: "It cannot go on. Write the reason in the note", onclick: (event) => {
          if ($("t-note").value.trim()) return change("task_update", { id: t.id, action: "block", note: $("t-note").value })(event).then(() => clear("t-note"));
          $("t-note").placeholder = "Why is it blocked? Write it here, then press Block again";
          $("t-note").focus();
        } }) : null,
        t.owner && !isClosed ? move("reclaim", "Take back") : null,
        isClosed ? null : goal ? move("cancel", "Cancel goal") : closeAs(t))),
  ];
}

// ---- team ----

const PROJECT = ["What the team is working on", "The project, the goal, and files to read first"];
const MAY = {
  coordinator: "Can direct a team: add members, give out tasks and close them",
  dev: "Can take tasks and hand in work",
  pr: "Can check handed-in work, approve it or send it back",
};
const RULES = "everyone/AGENTS.md";
const PACKAGES = "everyone/packages.md";
/** Shared files that are edited in Settings. */
const SETUP_FILES = {
  rules: [RULES, "Rules for everyone", "Every agent follows these."],
  packages: [PACKAGES, "Packages to install", "What every agent needs on its machine. One per line, with the command if it is unusual."],
};
/** Every status a member can have, the most urgent first: its picture and what it means. */
const STATUSES = {
  "Needs you": ["\u{1F6A8}", "Something is wrong, or it waits for an answer from you. Its page says what."],
  "Waits for you": ["\u{1F64B}", "Asked you something, and sleeps until you answer. That costs nothing. The questions are on its page."],
  "VM problem": ["\u{1F6E0}\uFE0F", "Its VM does not start or does not answer. The board keeps trying, and you or the coordinator can move it to a new one."],
  "No VM": ["\u{1F4E6}", "Has no VM to run in. Open it to choose one."],
  "Not signed in": ["\u{1F511}", "Its program needs you to sign in. Open it and press Sign in."],
  "Plan used up": ["\u{1FAAB}", "Its plan has nothing left for now. The board wakes it when it has, and gives its work to others meanwhile."],
  Thinking: [BRAIN, "Thinks about what to do next."],
  Working: ["\u{1F527}", "Runs a command or changes files."],
  Writing: ["\u270F\uFE0F", "Writes an answer."],
  Compacting: ["\u{1F5DC}\uFE0F", "Its conversation is full, so it makes a summary of the older part. Then it goes on."],
  Starting: ["\u{1F680}", "The board starts its program, and its VM if that was off."],
  Blocked: ["\u{1F6A7}", "Its task cannot go on until something else is solved."],
  Paused: ["\u23F8\uFE0F", "You paused all work. It goes on where it was."],
  Waiting: ["\u23F3", "It has work that cannot start before somebody else is done. The board wakes it then."],
  Sleeping: ["\u{1F4A4}", "Has nothing to do now. The board wakes it when something comes up."],
  "Off duty": ["\u2615", "You stopped it. The board does not wake it until you press Start or On duty."],
  "Not started": ["\u{1F195}", "Has a VM, but was not started yet. Open it and press Start."],
};
const AT_WORK = ["Thinking", "Working", "Writing", "Compacting"];
/** What a member does right now: one of the statuses, and one line. */
function condition(seat) {
  const vm = seat.vm && state.vms.find((v) => v.name === seat.vm);
  const task = state.tasks.find((t) => t.id === `T-${seat.task}`);
  const on = task ? ` on ${task.id}` : seat.reviews ? ` on the review of ${seat.reviews}` : "";
  const say = (word, more = "") => ({ word, more, on });
  if (!vm) return movesSoon(seat) ? say("Starting", "Its new VM is being made.") : say("No VM", "It needs a VM to run in.");
  if (vm.problem) return say("VM problem", vm.problem);
  if (seat.alert?.startsWith("it used up its plan")) {
    const until = (state.stalled ?? []).find((one) => one.until && one.seats?.includes(seat.name))?.until;
    return say("Plan used up", until ? `The board goes on with it at ${hourOf(until)}.` : "The board goes on with it when there is something left.");
  }
  if (seat.alert) return say("Needs you", sentence(seat.alert));
  if (vm.state !== "ready" && seat.duty === "on" && state.paused) return say("Paused", "Its VM is off. Start it under VMs.");
  if (vm.state !== "ready" && seat.duty === "on") return say("Starting", `Its VM ${vmTitle(vm.name)} is starting.`);
  if (seat.access?.state === "failed") return say("Needs you", `${programName(seat)} could not be installed.`);
  if (seat.access?.state === "installing") return say("Starting", `${programName(seat)} is being installed.`);
  if (seat.access?.state === "out") return say("Not signed in", `Sign it in to ${programName(seat)}.`);
  if (seat.agent?.state === "starting") return say("Starting");
  if (seat.agent?.state === "busy") {
    const doing = seat.agent.doing || "Thinking";
    if (COMPACTS.test(doing)) return say("Compacting", on.trim());
    // Anything else is the name of what it runs. The chat with the agent shows that.
    return say(AT_WORK.includes(doing) ? doing : "Working", on.trim());
  }
  if (seat.chooses) return say("Not started", "Choose its model and press Start.");
  if (!seat.started) return say("Not started", "Open it and press Start.");
  if (seat.duty === "off") return say("Off duty", "The board does not wake it.");
  if (task?.status === "blocked") return say("Blocked", `${task.id} cannot go on yet.`);
  if (state.paused) return say("Paused", `It goes on${on} when work goes on.`);
  if (task?.status === "claimed") return say("Sleeping", `The board wakes it to go on${on}.`);
  const handed = state.tasks.find((t) => t.owner === seat.name && t.status === "submitted");
  const asking = seat.role === "coordinator" && !seat.reports_to ? goals().filter((goal) => asks(goal) && waiting(goal).length) : [];
  if (asking.length) return say("Waits for you", `Answer the ${asking.every((g) => g.questions.round > 1) ? "follow-up " : ""}questions about ${asking.map((g) => g.title).join(" and ")}.`);
  if (state.paused) return say("Sleeping", "You paused all work.");
  if (seat.idle) return say(seat.idle.waits ? "Waiting" : "Sleeping", seat.idle.why);
  if (seat.resting) return say("Sleeping", `Until something opens up: ${named(seat.resting)}`);
  return say("Sleeping", handed ? `Waits for the review of ${handed.id}.` : "Nothing to do. The board wakes it when something comes up.");
}
const membersWho = (word) => state.seats.filter((seat) => condition(seat).word === word);
/** Each status that somebody has now, the most important one first, with who has it. */
const doingNow = () => Object.keys(STATUSES).map((word) => [word, membersWho(word)]).filter(([, seats]) => seats.length);
const counted = (word, seats) => `${seats.length} ${word === "VM problem" ? "with a VM problem" : word === "No VM" ? "without a VM" : word === "Waits for you" && seats.length > 1 ? "wait for you" : word.toLowerCase()}`;
/** How many members do what, for the top bar: in words, and as signs for where the words do not fit. */
function overview() {
  const now = doingNow(), sign = ([word]) => mark(STATUSES[word][0], "", AT_WORK.includes(word));
  return [
    ...now.map(([word, seats]) => el("span", { className: "said row nowrap" }, sign([word]), counted(word, seats))),
    el("span", { className: "signs" }, el("span", { className: "pile" }, ...now.map((one) => el("span", {}, sign(one)))), el("b", { textContent: state.seats.length })),
  ];
}
function historyWindow() {
  const node = dialog("",
    el("div", { className: "row spread nowrap" }, el("h1", { textContent: "Everything that happened" }),
      el("button", { className: "tool", "aria-label": "Close", onclick: () => node.close() }, icon("close"))), timeline(state.events));
}
function statusGuide() {
  const everyone = (duty) => act(async () => { for (const s of state.seats.filter((s) => s.vm)) await call("duty", { seat: s.name, duty }); await refresh(); node.close(); });
  const node = dialog("",
    el("div", { className: "row spread nowrap" }, el("h1", { textContent: "What everyone does" }),
      el("button", { className: "tool", "aria-label": "Close", onclick: () => node.close() }, icon("close"))),
    el("ul", { className: "statuses" }, ...Object.entries(STATUSES).sort(([a], [b]) => !membersWho(a).length - !membersWho(b).length).map(([word, [picture, meaning]]) => {
      const now = membersWho(word);
      return el("li", {}, mark(picture), el("div", {}, el("strong", { textContent: word }), el("p", { className: "muted", textContent: meaning }),
        ...now.map((seat) => el("p", { className: "now" }, el("strong", { textContent: seat.name }), " ", ...rich(condition(seat).more)))));
    })),
    el("div", { className: "row" }, el("button", { textContent: "Start everyone", onclick: everyone("on") }), el("button", { textContent: "Stop everyone", onclick: everyone("off") }),
      el("button", { className: "plain", textContent: "Everything that happened", onclick: () => { node.close(); historyWindow(); } })));
}

/** Whether the open page of Settings, or the settings of an agent, may close. What was typed there is then forgotten, so it cannot end up on the next page. */
async function mayLeave(main) {
  if (!main || !edited(main)) return true;
  if (!(await sure("Leave without saving your changes?"))) return false;
  for (const node of main.querySelectorAll("[data-original]")) node.value = node.dataset.original;
  return true;
}
async function loadSetupFile() {
  const [path] = SETUP_FILES[team.page] ?? [];
  const now = state.files.find((f) => f.path === path);
  if (!now) return void (team.file = null);
  if (team.file?.path === path && (team.file.version === now.version || edited(panes.setup.main))) return;
  const { version, base64: data } = await call("file_read", { path });
  team.file = { path, version, text: new TextDecoder().decode(bytes(data)) };
}
/** Opens a page of Settings. */
const setupPage = (page) => act(async () => {
  if (page !== team.page && !(await mayLeave(panes.setup.main))) return;
  team.page = page;
  space.reveal("setup");
  await refresh();
});
/** Files can be dropped anywhere on the chat. */
const brings = (event) => event.dataTransfer?.types.includes("Files") && !!panes.chat.main.querySelector(".write");
panes.chat.root.addEventListener("dragover", (event) => { if (brings(event)) { event.preventDefault(); panes.chat.root.classList.add("dropping"); } });
panes.chat.root.addEventListener("dragleave", (event) => { if (!panes.chat.root.contains(event.relatedTarget)) panes.chat.root.classList.remove("dropping"); });
panes.chat.root.addEventListener("drop", (event) => {
  panes.chat.root.classList.remove("dropping");
  if (brings(event)) { event.preventDefault(); addFiles(event.dataTransfer.files); }
});
/** Opens the settings of an agent, beside its conversation. */
const agentSet = (name) => agentPanel(name, "agent");
/** Opens the conversation with an agent, with a panel beside it. */
const agentPanel = (name, panel) => act(async () => {
  if (!(await mayLeave($("agent-settings")))) return;
  chat.panel = panel;
  await openPlace(directPlace(name))();
});
const ready = () => state.seats.some((s) => s.role === "coordinator" && s.last_seen);

/** Members in the order of the team tree, with how deep each one is. */
function tree() {
  const tops = (team) => state.seats.filter((s) => s.role === "coordinator" && !s.reports_to && (s.team_id ?? null) === (team ?? null));
  // With one coordinator on top of a team, whoever has no boss belongs to it.
  const boss = (s) => {
    const top = tops(s.team_id);
    return s.reports_to ?? (top.length === 1 && s !== top[0] ? top[0].name : null);
  };
  const below = (name, depth) => state.seats.filter((s) => boss(s) === name).flatMap((s) => [{ seat: s, depth, boss: boss(s) }, ...below(s.name, depth + 1)]);
  return below(null, 0);
}
const keysOf = (kind) => state.keys.list.filter((k) => k.kind === kind);
const KINDS = { github: "GitHub", mistral: "Mistral" };
const useOf = (scope, target, kind) => state.keys.uses.find((u) => u.scope === scope && u.target === String(target) && u.kind === kind);
const keyName = (id) => state.keys.list.find((k) => k.id === id)?.name ?? "no key";
/** The key someone gets when nothing is chosen for them. */
function inherited(scope, target, kind) {
  const role = scope === "seat" ? useOf("role", state.seats.find((s) => s.name === target).role_id, kind) : null;
  const use = role ?? useOf("everyone", "", kind);
  return use ? keyName(use.key) : "no key";
}
/** A list to choose a key from. It saves at once. */
function keyChoice(scope, target, kind) {
  const use = useOf(scope, target, kind);
  const now = use ? String(use.key ?? "none") : "";
  const first = scope === "everyone" ? "No key" : `Same as ${scope === "role" ? "everyone" : "its role"} (${inherited(scope, target, kind)})`;
  const node = select(`k-${scope}-${target}-${kind}`, ["", ...(scope === "everyone" ? [] : ["none"]), ...keysOf(kind).map((k) => String(k.id))],
    { "": first, none: "No key", ...Object.fromEntries(keysOf(kind).map((k) => [k.id, k.name])) }, now);
  node.onchange = act(async () => {
    const key = node.value;
    node.dataset.original = key;
    await call("key_use", { scope, target: String(target), kind, key });
    say("Saved. VMs get it within a few seconds.");
    await refresh();
  });
  return label(scope === "everyone" ? "Key for everyone" : `${KINDS[kind]} key`, node);
}
function keyForm(kind, old) {
  const name = el("input", { required: true, maxLength: 60, placeholder: kind === "github" ? "Fork, write" : "Agents" });
  // Its value never comes back from the board.
  const value = secret({ required: true });
  form(old ? `Replace ${old.name}` : `Add a ${KINDS[kind]} key`, old ? "Replace key" : "Save key",
    async () => {
      await call("key_save", old ? { id: old.id, kind, value: value.value } : { name: name.value, kind, value: value.value });
      value.value = "";
      say(old ? "Replaced. VMs get the new key within a few seconds." : "Saved. Now choose who gets it.");
    },
    el("p", { className: "muted", textContent: "Paste it here only. The board encrypts it and never shows it again." }),
    old ? null : label("Name", name, "So you can tell your keys apart."), label("Key", value));
}
/** The GitHub key for a repository or an owner. It goes before what a member has. */
function keyPlaceForm(old) {
  const known = [...new Set(state.projects.flatMap((p) => [p.repo, p.upstream]).filter(Boolean).map((link) => link.match(/github\.com\/([^/]+\/[^/#]+)/)?.[1]).filter(Boolean))];
  const offers = [...new Set(known.flatMap((repo) => [repo.split("/")[0], repo]))].filter((place) => !state.keys.places.some((one) => one.place.toLowerCase() === place.toLowerCase()));
  const place = el("input", { required: true, maxLength: 200, value: old?.place ?? "", readOnly: !!old, placeholder: "owner or owner/repository", autocomplete: "off" });
  place.setAttribute("list", "key-places");
  const key = select("p-key", keysOf("github").map((k) => String(k.id)), Object.fromEntries(keysOf("github").map((k) => [k.id, k.name])), String(old?.key ?? keysOf("github")[0].id));
  form(old ? `Key for ${old.place}` : "Choose a key for a repository", "Save", async () => { await call("key_place", { place: place.value, key: key.value }); say("Saved. It counts from now on."); },
    label("Owner or repository", place, "An owner stands for all of their repositories. A repository goes before its owner."), el("datalist", { id: "key-places" }, ...offers.map((value) => el("option", { value }))), label("Key", key));
}
function placesPanel() {
  return el("section", { className: "panel" },
    el("div", { className: "row spread" }, el("h2", { textContent: "GitHub key by repository" }), el("button", { textContent: "Add", onclick: () => keyPlaceForm() })),
    el("p", { className: "muted", textContent: "Every member uses this key there, whatever its role. Elsewhere, the key of the member counts. Only a member with \"No key\" has none here either." }),
    ...state.keys.places.map((one) => el("div", { className: "row spread key" },
      el("div", {}, el("strong", { textContent: one.place }), el("p", { className: "muted", textContent: `${one.place.includes("/") ? "" : "All repositories. "}${keyName(one.key)}` })),
      el("div", { className: "row" }, el("button", { textContent: "Change", onclick: () => keyPlaceForm(one) }),
        el("button", { className: "plain", textContent: "Remove", onclick: act(async () => { await call("key_place", { place: one.place, key: "" }); await refresh(); }) })))));
}
function whoHas(id) {
  const places = (state.keys.places ?? []).filter((one) => one.key === id).map((one) => one.place);
  return [...places, ...state.keys.uses.filter((u) => u.key === id).map((u) => (u.scope === "everyone" ? "everyone" : u.scope === "role" ? `role ${state.roles.find((r) => String(r.id) === u.target)?.name}` : u.target))];
}
/** What one member gets of each kind. */
function keyRow(seat) {
  const got = (kind) => {
    const use = useOf("seat", seat.name, kind);
    return el("td", { textContent: use ? keyName(use.key) : inherited("seat", seat.name, kind) });
  };
  return el("tr", {}, el("td", {}, el("button", { className: "link", textContent: seat.name, onclick: agentSet(seat.name) })), el("td", { textContent: seat.vm ? vmTitle(seat.vm) : "No VM" }), got("github"), seat.program === "vibe" ? got("mistral") : el("td", { textContent: `Runs on ${programName(seat)}` }));
}
/** Asks first, because there is no way back. */
const deleteAgent = (seat) => act(async () => {
  const work = state.tasks.filter((t) => t.owner === seat.name && ["claimed", "blocked"].includes(t.status)).map((t) => t.id);
  if (!(await sure(`Delete ${seat.name}? It stops, and the record of its work in its chat is gone for good. Its messages and shared files stay.${work.length ? ` ${work.join(", ")} goes back to To do.` : ""}${seat.vm ? ` The VM ${vmTitle(seat.vm)} stays, free for another agent.` : ""}`))) return;
  await call("seat_delete", { name: seat.name });
  if (chat.place === directPlace(seat.name)) Object.assign(chat, { place: "#general", panel: "", cites: [], files: [] });
  say(`${seat.name} is deleted.`);
  await refresh();
});
function keysPage() {
  const table = (kind) => el("section", { className: "panel" },
    el("div", { className: "row spread" }, el("h2", { textContent: `${KINDS[kind]} keys` }), el("button", { className: keysOf(kind).length ? "" : "main", textContent: "Add key", onclick: () => keyForm(kind) })),
    el("p", { className: "muted", textContent: kind === "github" ? "Lets a member clone, push and open pull requests. The key stays with the board." : "Lets the agent use Mistral. To use your Mistral plan, make the key at chat.mistral.ai under Code, Extensions, Vibe CLI." }),
    ...keysOf(kind).map((k) => el("div", { className: "row spread key" },
      el("div", {}, el("strong", { textContent: k.name }), el("p", { className: "muted", textContent: `${whoHas(k.id).length ? `For ${whoHas(k.id).join(", ")}` : "Nobody has it yet"}. Saved ${time(k.changed_at)}` })),
      el("div", { className: "row" }, el("button", { textContent: "Replace", onclick: () => keyForm(kind, k) }),
        el("button", { className: "plain", textContent: "Delete", onclick: act(async () => {
          if (!(await sure(`Delete ${k.name}? It is removed from the VMs that have it. To cut it off for certain, also delete it at ${KINDS[kind]}.`))) return;
          await call("key_delete", { id: k.id });
          await refresh();
        }) })))),
    keyChoice("everyone", "", kind));
  return [heading("Keys", "Paste a key once, then choose who gets it", el("button", { textContent: "How to make a GitHub key", onclick: githubGuide })),
    el("div", { className: "body stack", "data-scroll": "setup" }, table("github"), state.keys.places && keysOf("github").length ? placesPanel() : null, table("mistral"),
      el("section", { className: "panel" }, el("h2", { textContent: "Who gets what" }),
        el("p", { className: "muted", textContent: "A key for everyone goes to every member. A role or a member can have a different one. For GitHub, the key of a repository goes before these." }),
        el("table", {}, el("thead", {}, el("tr", {}, ...["Member", "Runs in", "GitHub", "Mistral"].map((t) => el("th", { textContent: t })))),
          el("tbody", {}, ...state.seats.map(keyRow)))),
      el("p", { className: "muted", textContent: "An agent can read the key that works in its own VM, so give each key only the access that member needs." }))];
}
const VM_STEPS = ["Make the VM", "Start Ubuntu", "Install programs", "Connect to the board"];
/** The name the leader gave a VM, or its first one. */
/** A place in the VM of others goes by the name of that VM. */
const vmTitle = (name) => { const vm = state.vms.find((one) => one.name === name); return vm?.inside ? vmTitle(vm.inside) : vm?.label || name; };
const vmTitles = () => Object.fromEntries(state.vms.map((vm) => [vm.name, vmTitle(vm.name)]));
/** VMs that another agent can join, with an account of its own there. */
const sharedVms = () => (state.vm_helper ? state.vms.filter((vm) => vm.seat && !vm.inside && vm.state === "ready" && !vm.problem) : []);
const machineOf = (name) => { const vm = state.vms.find((one) => one.name === name); return vm?.inside ?? vm?.name; };
const joins = (seat) => Object.fromEntries(sharedVms().filter((vm) => !seat?.vm || machineOf(seat.vm) !== vm.name).map((vm) => [`with:${vm.name}`, `With ${vm.seat}, in ${vmTitle(vm.name)}`]));
/** Making a place takes minutes. The page of the agent shows how far it is, and why it failed. */
const settleIn = (seat, place) => { call("vm", place === "+" ? { action: "add", name: "", seat } : { action: "share", name: place.slice(5), seat }).catch((error) => say(error.message)).finally(update); };
/** VMs that a member can move into, and members that need one. */
const freeVms = () => state.vms.filter((vm) => !vm.seat && !vm.problem && jobOn(vm)?.action !== "delete");
const nextPlace = (seat) => (seat.moves ? JSON.parse(seat.moves) : null);
const movesSoon = (seat) => state.vm_jobs.some((job) => job.seat === seat.name && !job.error);
const homeless = () => state.seats.filter((seat) => !seat.vm && !movesSoon(seat));
/** A new agent starts there at once. */
async function moveIn(seat, vm) {
  try { await call("seat_vm", { seat: seat.name, vm }); } finally { await refresh(); }
  say(vm ? `${seat.name} starts in ${vmTitle(vm)}.` : `${seat.name} has no VM now.`);
}
function addExisting(movers, vm) {
  const who = select("x-seat", movers.map((s) => s.name), {}, movers[0].name);
  form(`Add an existing agent to ${vmTitle(vm.name)}`, "Add", () => moveIn(movers.find((s) => s.name === who.value), vm.name), label("Agent", who, "Agents on your team that have no VM. The one you add starts working right away."));
}
/** The questions of a goal that the leader can answer now. */
const unanswered = (goal) => (goal.questions && !goal.questions.answered ? goal.questions.list.filter((q) => !q.answer) : []);
/** Those that wait for the leader, and not for other words. */
const waiting = (goal) => unanswered(goal).filter((q) => !q.unclear);
/** In a chat: that there are questions, and the way to them. */
function questionsHint(goal) {
  // The same number as in the goal. When all were sent back, there is no hurry.
  const count = waiting(goal).length && unanswered(goal).length;
  return count ? el("button", { className: "to-questions", onclick: () => showTask(goal.id) }, el("span", { className: "grow", textContent: `${count === 1 ? "There is an open question" : `There are ${count} open questions`} for you about ${goal.title}.` }), el("strong", { textContent: "Answer" })) : null;
}
/** The questions of the team about a goal, with a field for each. */
function questionsPart(goal) {
  const { questions } = goal;
  if (!questions || questions.answered) return null;
  const open = unanswered(goal);
  const [count, again] = [open.length, questions.round > 1];
  const leavesOut = questions.list.every((q) => q.question.startsWith("May I leave this out"));
  const fields = open.map((q) => {
    const field = el("textarea", { id: `q-${goal.id}-${encodeURIComponent(q.question)}`, "data-draft": `answer ${goal.id} ${q.question}`, rows: 1, placeholder: q.choice, required: !questions.meanwhile, onkeydown: (event) => {
      // Tab takes over the suggestion once. With something in the field it moves on, as everywhere.
      if (event.key !== "Tab" || event.shiftKey || field.value) return;
      event.preventDefault();
      field.value = q.choice;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    } });
    field.dataset.original = "";
    return field;
  });
  const about = (q) => [q.unclear && `Sent back${q.by ? ` to ${q.by}` : ""} to be asked in plain words. You can answer it now too`, q.was && `Before: ${q.was}`, q.by && `From ${q.by}`, q.at && q.at !== goal.id && `about ${taskOf(q.at)?.title ?? q.at}`, q.holds?.length && `${q.holds.map((id) => `T-${id}`).join(", ")} waits for it`, q.publish?.length && `A yes publishes: ${q.publish.map(([id]) => taskOf(`T-${id}`)?.title ?? `T-${id}`).join(", ")}`].filter(Boolean).join(", ");
  const title = questions.meanwhile ? `${goal.title}: ${count === 1 ? "an open question" : `${count} open questions`}` : leavesOut ? `The plan for ${goal.title} would leave something out` : again ? `${count === 1 ? "One more question" : `${count} more questions`} about ${goal.title}` : `${goal.title}: ${count === 1 ? "one question" : `${count} questions`} before anybody starts`;
  const done = async (sent, gone) => {
    await sent;
    for (const { id } of gone) if ($(id)) clear(id);
    await refresh();
    if (openTask) drawTask();
  };
  const dismissAll = el("button", { type: "button", textContent: "Dismiss all", title: "Takes all of them away. What the team chose stands.", onclick: act(() => done(call("dismiss_all", { id: goal.id }), fields)) });
  return el("form", { className: "notice ask questions", onsubmit: act(async (event) => {
    event.preventDefault();
    await done(call("answer", { id: goal.id, questions: open.map((q) => q.question), answers: fields.map((field) => $(field.id)?.value ?? "") }), fields);
  }) },
    el("strong", { textContent: title }),
    count && (again || questions.meanwhile) ? el("p", { className: "muted", textContent: questions.meanwhile ? "The work goes on with the grey text. The goal is not finished before you answer. If a question is not clear, press I don't understand. You can write in its box first what is unclear, but need not." : leavesOut ? "Say for each whether that is all right. Nobody starts before that." : "Your answers left this open. Nobody starts before it is clear." }) : null,
    ...open.map((q, i) => el("div", { className: "question" }, q.scene ? el("p", { className: "scene", textContent: q.scene }) : null, label(q.question, fields[i], about(q)),
      el("div", { className: "row" },
        el("button", { type: "button", className: "main", textContent: "Answer", title: "Sends only this answer", onclick: act(async () => {
          const field = $(fields[i].id);
          if (!field.value.trim()) return void field.focus();
          await done(call("answer", { id: goal.id, questions: [q.question], answers: [field.value] }), [fields[i]]);
        }) }),
        q.unclear ? el("button", { type: "button", disabled: true, textContent: "Sent back" }) : el("button", { type: "button", textContent: "I don't understand", title: "Sends the question back, to be asked in plain words. If you wrote in the box what is unclear, that goes along.", onclick: act(() => done(call("unclear", { id: goal.id, question: q.question, note: $(fields[i].id)?.value ?? "" }), [fields[i]])) }),
        el("button", { type: "button", textContent: "Dismiss", title: "Takes the question away. The grey text is what gets made.", onclick: act(() => done(call("answer", { id: goal.id, questions: [q.question], answers: ["You decide"] }), [fields[i]])) })))),
    count > 1 ? el("div", { className: "row" }, el("button", { textContent: "Send all answers" }),
      el("button", { type: "button", textContent: "Use all suggestions", title: "Fills in the grey text wherever you wrote nothing", onclick: () => open.forEach((q, i) => {
        const field = $(fields[i].id);
        if (field.value) return;
        field.value = q.choice;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }) }),
      questions.meanwhile ? dismissAll : null,
      el("span", { className: "muted", textContent: "Or press Tab in an empty field to use its suggestion." })) : null);
}
/** How the leader looks through what the team chose, and how many of them show. */
const picked = { find: "", order: "new", who: "", shown: 30 };
/** What the team chose itself. Nothing waits for the leader here. */
function chosenPart(goal) {
  const chosen = goal.questions?.chosen ?? [];
  if (!chosen.length) return null;
  const change = (q) => () => {
    const answer = el("textarea", { rows: 2, required: true });
    form(q.question, "Send", () => call("overrule", { id: goal.id, question: q.question, answer: answer.value }).then(async () => { if (openTask) { await loadLog(); setTimeout(drawTask); } }), el("p", { className: "muted", textContent: `Now: ${q.choice}` }), label("What you want instead", answer));
  };
  const line = (q) => el("div", { className: "row spread nowrap" }, el("div", {}, el("p", {}, el("span", { className: "muted", textContent: `${q.scene ? `${q.scene} ` : ""}${q.question} ` }), q.choice),
    el("p", { className: "muted made" }, [q.when ? time(q.when) : null, q.by].filter(Boolean).join(" \u00b7 "), q.at && q.at !== goal.id ? [" \u00b7 ", el("button", { type: "button", className: "link", textContent: q.at, onclick: act(() => showTask(q.at)) })] : null)),
  ["open", "submitted"].includes(goal.status) ? el("button", { textContent: "Change", onclick: change(q) }) : null);
  const rows = el("div", { className: "picks" });
  // A redraw may keep the list that is there, so it is looked up each time.
  const fill = (rows) => {
    const found = pickChoices(chosen, picked);
    rows.replaceChildren(...found.slice(0, picked.shown).map(line), ...(found.length > picked.shown ? [el("button", { type: "button", className: "link", textContent: `Show more (${found.length - picked.shown})`, onclick: ({ target }) => { picked.shown += 100; fill(target.closest(".picks")); } })] : found.length ? [] : [el("p", { className: "muted", textContent: "Nothing found" })]));
  };
  const look = (key) => ({ target }) => { target.dataset.original = target.value; picked[key] = target.value; picked.shown = 30; fill(target.closest(".chosen").querySelector(".picks")); };
  const find = field("input", "ch-find", picked.find, { type: "search", placeholder: "Search", "aria-label": "Search what the team chose", oninput: look("find") });
  const order = select("ch-order", ["new", "old", "task"], { new: "Newest first", old: "Oldest first", task: "By task" }, picked.order);
  const people = [...new Set(chosen.map((q) => q.by).filter(Boolean))].sort();
  if (!people.includes(picked.who)) picked.who = "";
  const who = select("ch-who", ["", ...people], { "": "Everybody", ...Object.fromEntries(people.map((one) => [one, one])) }, picked.who);
  order.ariaLabel = "Order";
  who.ariaLabel = "Chosen by";
  order.onchange = look("order");
  who.onchange = look("who");
  fill(rows);
  return el("details", { id: `chosen-${goal.id}`, className: "chosen" }, el("summary", { textContent: `What the team chose itself (${chosen.length})` }),
    chosen.length > 5 ? el("div", { className: "look-through" }, find, order, who) : null, rows);
}
/** On the page of a member without a VM: what is missing, and the ways to fix it. */
function needsVm(seat) {
  if (seat.vm || movesSoon(seat)) return null;
  const free = freeVms();
  return el("div", { className: "notice ask" }, el("p", { textContent: `${seat.name} has no VM, so it cannot run. ${free.length ? "Add it to a free one, or make a new one." : "No VM is free. Make a new one."}` }),
    el("div", { className: "row" }, ...free.map((vm, i) => el("button", { className: i ? "" : "main", textContent: `Add to VM ${vmTitle(vm.name)}`, onclick: act(() => moveIn(seat, vm.name)) })),
      el("button", { className: free.length ? "" : "main", textContent: "New VM", onclick: openDesign("+", seat.name) })));
}
const jobOn = (vm) => state.vm_jobs.find((job) => job.name === vm.name && !job.error);
/** VMs that are being made or set up, or that have a problem, on the tab. */
function vmBadge() {
  const wrong = state.vms.filter((vm) => vm.problem && (vm.seat || vm.fresh)).length + state.vm_jobs.filter((job) => job.error).length;
  if (wrong) return count(wrong, true);
  return state.vm_jobs.length || state.vms.some((vm) => vm.fresh) ? el("span", { className: "spinner", title: "A VM is being set up" }) : null;
}
const clock = (since) => {
  const seconds = Math.max(0, Math.round((Date.now() - since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
setInterval(() => { for (const node of document.querySelectorAll("[data-since]")) node.textContent = clock(Number(node.dataset.since)); }, 1000);
/** The way of a new VM, with a clock, so it is clear that something happens. */
const vmSteps = (now, detail, since, stuck = false) => [
  el("ol", { className: "vm-steps" }, ...VM_STEPS.map((step, i) => el("li", { className: i < now ? "past" : i === now ? "now" : "" },
    i < now ? el("span", { className: "tick", textContent: "\u2713" }) : i === now && !stuck ? el("span", { className: "spinner" }) : el("span", { className: "tick", textContent: i === now ? "!" : "" }),
    el("span", {}, step, i === now && detail ? el("span", { className: "muted", textContent: ` ${detail}` }) : null)))),
  stuck ? null : el("p", { className: "muted" }, el("span", { "data-since": String(since), textContent: clock(since) }), " so far. It usually takes one to three minutes.")];
/** Somebody who shares a VM with the agent it was made for. */
function guestRow(place) {
  const seat = state.seats.find((s) => s.name === place.seat);
  const name = seat?.name ?? "Free place";
  const leaves = jobOn(place)?.action === "delete";
  const words = leaves ? "Removing" : place.problem ? "Problem" : place.state !== "ready" ? "Setting up" : seat ? condition(seat).word : "";
  return el("div", { className: "row spread nowrap" },
    el("div", { className: "row nowrap" }, leaves || (place.state !== "ready" && !place.problem) ? el("span", { className: "spinner" }) : seat ? dot(seat) : null, seat ? el("button", { className: "link", textContent: name, onclick: agentSet(name) }) : el("span", { textContent: name }), el("span", { className: "muted", textContent: words, title: place.problem ?? place.note })),
    state.vm_helper && !leaves ? el("button", { className: "plain small", textContent: "Remove", title: seat ? `Take ${name} out of this VM` : "Nobody works here any more", onclick: act(async () => {
      if (!(await sure(`Remove ${seat ? name : "the free place"} from ${vmTitle(place.inside)}, with its files there? What it has not pushed to GitHub or shared on the board is lost.${seat ? " It stays on the team, and you can give it another VM." : ""}`))) return;
      call("vm", { action: "delete", name: place.name }).catch((error) => say(error.message)).finally(update);
    }) }) : null);
}
function vmCard(vm) {
  const run = (action) => act(async () => { await call("vm", { action, name: vm.name }); await refresh(); });
  const job = jobOn(vm);
  const failed = state.vm_jobs.find((other) => other.action === "change" && other.name === vm.name && other.error);
  const missing = vm.programs_note.startsWith("Not installed:");
  const seat = state.seats.find((s) => s.name === vm.seat);
  const installing = vm.note.startsWith("Installing");
  // While work is paused, the board leaves it off.
  const wanted = seat?.duty === "on" && !state.paused;
  const [word, look] = vm.problem ? ["Problem", "bad"] : job?.action === "stop" ? ["Shutting down", "wait"] : job?.action === "change" ? ["Changing", "wait"] : job?.action === "delete" ? ["Deleting", "wait"] : vm.fresh ? ["Setting up", "wait"]
    : vm.state === "ready" ? ["Running", "good"] : job || installing || wanted ? ["Starting", "wait"] : ["Off", ""];
  // Offered first: whoever is on the team already and has no place to run.
  const free = !seat && !vm.problem && !vm.fresh;
  const movers = free ? homeless() : [];
  const guests = state.vms.filter((other) => other.inside === vm.name);
  const here = [vm, ...guests].map((other) => other.seat).filter(Boolean);
  return el("section", { className: `panel vm ${vm.problem ? "bad-edge" : ""}` },
    el("div", { className: "row spread nowrap" }, el("h2", { textContent: vmTitle(vm.name), title: vm.label ? `${vm.name} in Hyper-V` : "" }), el("span", { className: `status ${look}` }, look === "wait" ? el("span", { className: "spinner" }) : null, word)),
    ...(vm.fresh ? vmSteps(installing ? 2 : 1, installing ? vm.note.slice(11) : "", vm.since, !!vm.problem) : []),
    el("p", { className: "muted", textContent: sizeOf(vm) }),
    vm.programs.length ? el("p", { className: "muted", textContent: `With ${vm.programs.map(programTitle).join(", ")}` }) : null,
    vm.programs_note && !vm.fresh ? el("p", { className: "row" }, missing ? null : el("span", { className: "spinner" }), vm.programs_note) : null,
    failed ? el("p", { textContent: `Not changed. ${failed.error}` }) : null,
    state.vm_later?.[vm.name] && !job && seat ? el("p", { className: "muted", textContent: `Changes to ${sizeOf(state.vm_later[vm.name])} when ${seat.name} finishes this turn.` }) : null,
    vm.problem || (word === "Starting" && installing) ? el("p", { className: "muted", textContent: vm.problem ?? vm.note }) : null,
    seat ? el("div", { className: "row" }, dot(seat), el("button", { className: "link", textContent: seat.name, onclick: agentSet(seat.name) }), el("span", { className: "muted", textContent: condition(seat).word }))
      : vm.fresh ? null : el("p", { className: "muted", textContent: vm.problem ? "Not used any more. You can delete it when you need nothing from its disk." : `No agent yet.${movers.length ? ` On your team without a VM: ${movers.map((s) => s.name).join(", ")}.` : ""}` }),
    ...guests.map(guestRow),
    state.vm_helper && !job ? el("div", { className: "row" },
      movers.length ? el("button", { className: "main", textContent: "Add existing agent", onclick: () => addExisting(movers, vm) }) : null,
      free ? el("button", { className: movers.length ? "" : "main", textContent: "Add new agent", onclick: () => addMember(!state.seats.length, vm.name) }) : null,
      el("button", { textContent: "Settings", onclick: openDesign(vm.name) }),
      missing && !vm.problem ? el("button", { textContent: "Install again", onclick: run("change") }) : null,
      failed ? el("button", { className: "plain", textContent: "Dismiss", onclick: act(async () => { await call("vm", { action: "dismiss", id: failed.id }); await refresh(); }) }) : null,
      vm.problem && wanted ? el("button", { textContent: "Try again", onclick: run("retry") }) : null,
      seat && !vm.fresh ? moveButton(seat, vm) : null,
      // One that does not come up can be shut down too, and then stays off.
      vm.state === "ready" || (wanted && !vm.fresh) ? el("button", { textContent: "Shut down", onclick: act(async () => { if ((await sure(`Shut down ${vmTitle(vm.name)}?${here.length ? ` ${here.join(" and ")} ${here.length === 1 ? "goes" : "go"} off duty.` : ""}`))) await run("stop")(); }) })
        : !vm.fresh ? el("button", { textContent: "Start", onclick: run("start") }) : null,
      el("button", { className: "plain", textContent: "Delete", onclick: act(async () => {
        if (!(await sure(`Delete ${vmTitle(vm.name)} and its disk for good? What its agent has not pushed to GitHub or shared on the board is lost.${seat ? ` ${seat.name} stays on the team. Afterwards you can move it into another VM.` : ""}`))) return;
        call("vm", { action: "delete", name: vm.name }).catch((error) => say(error.message)).finally(update);
      }) })) : null);
}
/** A VM that Windows is still making, or could not make. */
const jobCard = (job) => el("section", { className: `panel vm ${job.error ? "bad-edge" : ""}` },
  el("div", { className: "row spread nowrap" }, el("h2", { textContent: job.name ?? "New VM" }), el("span", { className: `status ${job.error ? "bad" : "wait"}` }, job.error ? null : el("span", { className: "spinner" }), job.error ? "Not made" : "Setting up")),
  ...vmSteps(0, "", job.since, !!job.error),
  job.seat && !job.error ? el("p", { className: "muted", textContent: `${job.seat} starts in it when it is ready.` }) : null,
  job.error ? el("p", { textContent: job.error }) : null,
  job.error ? el("div", { className: "row" }, el("button", { className: "main", textContent: "Try again", onclick: act(async () => { call("vm", { action: "again", id: job.id }).catch((error) => say(error.message)).finally(update); await refresh(); }) }),
    el("button", { textContent: "Settings", onclick: openDesign("+", job.seat) }),
    el("button", { textContent: "Dismiss", onclick: act(async () => { await call("vm", { action: "dismiss", id: job.id }); await refresh(); }) })) : null);
const sizeOf = (d) => `${d.processors} processor${d.processors === 1 ? "" : "s"}, ${d.dynamic ? "up to " : ""}${d.memory} GB memory, ${d.disk} GB disk`;
const programTitle = (id) => state.vm_design.packs.find((p) => p.id === id)?.title ?? id.replace(/^python:/, "Python ");
/** Opens the settings of a VM in the VMs tab. "+" is a new one. */
const openDesign = (name, seat) => go("vms", () => {
  machine.seat = seat ?? null;
  const now = name === "+" ? machine.last ?? state.vm_design.usual : { ...state.vms.find((vm) => vm.name === name), ...state.vm_later?.[name] };
  Object.assign(machine, { open: name, ticks: new Set(now.programs.filter((id) => state.vm_design.packs.some((p) => p.id === id))), usual: false });
});
const closeDesign = act(async () => { machine.open = null; await refresh(); });
const updateHelper = act(async () => {
  say("Windows asks for your approval now.");
  await call("vm", { action: "update-helper" });
  say("Updated.");
  await refresh();
});
const helperNotice = () => (state.vm_helper_old ? el("div", { className: "panel row spread" },
  el("span", { textContent: "To make, change or delete VMs, the VM helper needs an update. Windows asks for your approval once." }), el("button", { type: "button", className: "main", textContent: "Update the helper", onclick: updateHelper })) : null);
function designPage() {
  const { usual, limits, packs, pythons } = state.vm_design;
  const vm = state.vms.find((v) => v.name === machine.open);
  // Sizes that wait for the end of a turn are the ones that it will have.
  const now = vm ? { ...vm, ...state.vm_later?.[vm.name] } : machine.last ?? usual;
  const seat = vm?.seat && state.seats.find((s) => s.name === vm.seat);
  const sizes = (key, values, unit, low = 0) => {
    const all = [...new Set([...values.filter((v) => v <= limits[key] && v >= low), now[key]])].sort((a, b) => a - b).map(String);
    const node = select(`d-${key}`, all, Object.fromEntries(all.map((v) => [v, `${v} ${unit}`])), String(now[key]));
    node.disabled = state.vm_helper_old;
    return node;
  };
  // Chosen already only when the leader came from the page of that agent.
  const waiting = vm ? [] : homeless().map((s) => s.name);
  const agent = waiting.length ? select("d-seat", ["", ...waiting], { "": "None, add one later" }, waiting.includes(machine.seat) ? machine.seat : "") : null;
  const tick = (checked, change, words) => el("label", { className: "choice" }, el("input", { type: "checkbox", checked, onchange: (event) => change(event.target.checked) }), words);
  const kind = select("d-dynamic", ["yes", "no"], { yes: "Dynamic", no: "Fixed" }, now.dynamic ? "yes" : "no");
  kind.disabled = state.vm_helper_old;
  const own = now.programs.filter((id) => !id.includes(":") && !packs.some((p) => p.id === id)).join(" ");
  const python = now.programs.find((id) => id.startsWith("python:"))?.slice(7);
  const version = select("d-python", pythons, Object.fromEntries(pythons.map((v) => [v, `Python ${v}`])), python ?? pythons[0]);
  const save = act(async () => {
    const input = {
      processors: Number($("d-processors").value), memory: Number($("d-memory").value), dynamic: $("d-dynamic").value === "yes", disk: Number($("d-disk").value),
      programs: [...machine.ticks, ...$("d-own").value.split(/[\s,]+/).filter(Boolean),
        // Every VM starts with the first version.
        ...($("d-python").value === (python ?? pythons[0]) && !python ? [] : [`python:${$("d-python").value}`]),
      ], usual: machine.usual,
    };
    const mover = vm ? undefined : $("d-seat")?.value || undefined;
    const resized = vm && ["processors", "memory", "dynamic", "disk"].some((key) => input[key] !== vm[key]);
    // Until the board itself restarts, it is an older one that does not wait.
    if (resized && !state.vm_later && vm.state === "ready" && seat?.agent?.state === "busy" && !(await sure(`Restart the VM? This interrupts ${seat.name}.`))) return;
    if (!vm) machine.last = input;
    if (vm && $("d-label").value.trim() !== vmTitle(vm.name)) await call("vm", { action: "rename", name: vm.name, label: $("d-label").value });
    // Not awaited: the card shows how it goes, also what goes wrong.
    call("vm", { action: vm ? "change" : "add", name: vm ? vm.name : $("d-name").value.trim(), seat: mover, ...input })
      .then(() => { if (!vm) machine.last = null; }, (error) => say(error.message)).finally(update);
    machine.open = null;
    await refresh();
  });
  return [heading(vm ? `Settings of ${vmTitle(vm.name)}` : "New VM", vm ? (seat ? `Used by ${seat.name}` : "No agent yet") : "For one agent, with full access inside it", el("button", { textContent: "Back", onclick: closeDesign })),
    el("form", { className: "body stack design", "data-scroll": "design", onsubmit: save },
      helperNotice(),
      vm ? label("Name", field("input", "d-label", vmTitle(vm.name), { required: true, maxLength: 40 }), "You can change it at any time. Nothing restarts") : label("Name", field("input", "d-name", "", { maxLength: 15, pattern: "[a-z][a-z0-9\\-]*", placeholder: "Leave empty for the next agent-1, agent-2, ...", title: "Small letters, digits and hyphens" })),
      agent ? label("Agent", agent, "An agent from your team that has no VM yet. It starts by itself when the VM is ready.") : null,
      el("div", { className: "sizes" },
        label("Processors", sizes("processors", [1, 2, 4, 6, 8, 12, 16, 24, 32], "threads"), `How many of the ${limits.processors} threads of this PC it may use. When both are busy, this PC goes first.`),
        label("Memory", sizes("memory", [2, 4, 6, 8, 12, 16, 24, 32, 48, 64], "GB"), `The most it may use. This PC has ${limits.free} of ${limits.total} GB free now.`),
        label("Kind of memory", kind, "Dynamic: it starts with 2 GB, takes more when it works, and gives back what it does not need. Fixed: it holds all of it while it runs."),
        label("Disk", sizes("disk", [60, 100, 150, 200, 300, 500], "GB", vm?.disk), `The most it may fill. ${vm ? "You can choose a bigger disk, but not a smaller one." : "It starts nearly empty and takes only what it uses."}`)),
      el("section", { className: "stack" }, el("h2", { textContent: "Programs" }),
        el("p", { className: "muted", textContent: "Every VM has Git, gh, Node.js, Python, build tools and Vibe. Another agent program comes by itself. Tick what this one needs as well." }),
        el("div", { className: "programs" }, ...packs.map(({ id, title }) => tick(machine.ticks.has(id), (on) => machine.ticks[on ? "add" : "delete"](id), title))),
        label("Python version", version, vm ? "With another version, packages that its agent installed with pip have to be installed again." : "Packages for one project belong in that project. Its agent installs them."),
        label("Other Ubuntu packages", field("input", "d-own", own, { placeholder: "ffmpeg imagemagick", spellcheck: false }), "Names of programs from Ubuntu's own store, with a space between them."),
        vm ? el("p", { className: "muted", textContent: "Unticking a program does not remove it from this VM." }) : null),
      tick(machine.usual, (on) => { machine.usual = on; }, "Also use these settings for new VMs from now on"),
      el("div", { className: "row" }, el("button", { className: "main", textContent: vm ? "Save" : "Create VM", disabled: !vm && state.vm_helper_old }), el("button", { type: "button", textContent: "Cancel", onclick: closeDesign })),
      vm?.state === "ready" ? el("p", { className: "muted", textContent: "The PC keeps 10 GB for itself: a VM does not start when less would be left. A new size restarts the VM, which takes about half a minute. New programs are installed while it runs." }) : null)];
}
/** The machine with a graphics card that all agents share. Nobody lives there, so it has no agent and no settings. */
function viewerCard({ name, about, address, ready, note, made, off, processors, memory, places, looking, waiting }) {
  const job = state.vm_jobs.find((one) => one.action.endsWith("-3d") && !one.error);
  const [word, look] = job ? [{ "stop-3d": "Shutting down", "delete-3d": "Deleting", "change-3d": "Changing" }[job.action] ?? "Starting", "wait"] : off ? ["Off", ""] : ready ? ["Running", "good"] : ["Setting up", "wait"];
  // Not awaited: the card shows how it goes.
  const run = (action, question) => act(async () => { if (!question || (await sure(question))) call("vm", { action }).catch((error) => say(error.message)).finally(update); });
  const failed = state.vm_jobs.find((one) => one.action === "change-3d" && one.error);
  const cores = select("v-cores", [...new Set([2, 4, 6, 8, 12, 16, processors])].filter((n) => n <= state.vm_design.limits.processors).sort((a, b) => a - b).map(String), {}, String(processors));
  const ram = select("v-memory", [...new Set([8, 12, 16, 24, 32, memory])].filter((n) => n === memory || n <= state.vm_design.limits.memory).sort((a, b) => a - b).map(String), {}, String(memory));
  for (const option of ram.options) option.textContent = `${option.value} GB`;
  const change = act(async () => {
    const room = Math.max(2, Math.min(Math.floor(cores.value / 2), Math.floor((ram.value - 2) / 2)));
    if (await sure(`Give ${name} ${cores.value} processors and ${ram.value} GB of memory? Then ${room} agents can look at the same time. It restarts when nobody looks, which takes about a minute.`)) call("vm", { action: "change-3d", processors: Number(cores.value), memory: Number(ram.value) }).catch((error) => say(error.message)).finally(update);
    else [cores.value, ram.value] = [String(processors), String(memory)];
  });
  cores.onchange = ram.onchange = change;
  return el("section", { className: "panel vm" },
    el("div", { className: "row spread nowrap" }, el("h2", { textContent: name }), el("span", { className: `status ${look}` }, look === "wait" ? el("span", { className: "spinner" }) : null, word)),
    el("p", { className: "muted", textContent: about || address }),
    el("p", { textContent: "Every agent opens 3D pages here, to see how they look and how smoothly they run." }),
    ready && looking ? el("p", { className: "muted", textContent: `${looking} ${looking === 1 ? "looks" : "look"} now${waiting ? `, ${waiting} ${waiting === 1 ? "waits" : "wait"} for a turn` : ""}.` }) : null,
    made && !job ? label("Processors", cores) : null,
    made && !job ? label("Memory", ram, `${places} agents can look at the same time. Each needs 2 processors and 2 GB, and the machine itself 2 GB.`) : null,
    failed ? el("p", { textContent: `Not changed. ${failed.error}` }) : null,
    ready || off || job ? null : el("p", { textContent: note ? `${note}.`.replace(/\.\.$/, ".") : "It does not answer yet. The board keeps trying." }),
    ready ? null : el("p", { className: "muted", textContent: "Until it runs, agents look at 3D pages in their own VM, which is slow." }),
    made && !job ? el("div", { className: "row" }, off ? el("button", { className: "main", textContent: "Start", onclick: run("start-3d") }) : el("button", { textContent: "Shut down", onclick: run("stop-3d") }),
      el("button", { className: "plain", textContent: "Delete", disabled: state.vm_helper_old, title: state.vm_helper_old ? "Update the helper first" : "", onclick: run("delete-3d", "Delete the 3D machine and its disk for good? You can make a new one at any time.") })) : null);
}
/** What it is made of. Only this PC knows its cards, so they are asked for when the window opens. */
const add3d = act(async () => {
  const { system, cards } = await call("vm", { action: "cards" });
  if (!cards.length) return say("This PC has no graphics card that can be shared.");
  const windows = system === "windows";
  const card = select("d3-card", cards.map((c) => c.id), Object.fromEntries(cards.map((c) => [c.id, c.memory ? `${c.name}, ${c.memory} GB` : c.name])), cards[0].id);
  const iso = field("input", "d3-iso", "", { required: true, placeholder: "D:\\Windows11.iso", spellcheck: false });
  const share = select("d3-share", ["10", "15", "25", "50"], {}, "15");
  // The same share is a different amount on each card.
  const amounts = () => { const { memory } = cards.find((c) => c.id === card.value); for (const option of share.options) option.textContent = memory ? `${Math.round((memory * option.value) / 10) / 10} GB` : `${option.value} percent`; };
  card.addEventListener("change", amounts);
  amounts();
  form("Add a 3D machine", "Add 3D machine", async () => {
    await call("vm", { action: "add-3d", card: card.value, ...(windows ? { iso: iso.value, share: Number(share.value) } : {}) });
  },
  el("p", { textContent: "One more VM, with a share of your graphics card. All agents open 3D pages in it, to see them as you do and to measure how smoothly they run." }),
  label("Graphics card", card),
  windows ? label("Graphics memory", share, "The most it may take. Your own programs keep the rest.") : null,
  windows ? label("Windows ISO", iso, "The whole path of the file on this PC. Windows 11 Pro, Enterprise or Education works best. You need a licence.") : null,
  windows ? el("a", { href: "https://www.microsoft.com/software-download/windows11", target: "_blank", rel: "noreferrer", textContent: "Download Windows 11 from Microsoft" }) : null,
  el("p", { className: "muted", textContent: windows ? "It takes 8 GB of memory while it runs, and up to 80 GB of disk space. The board does the rest by itself, in about ten minutes." : "It runs Ubuntu and takes up to 8 GB of memory while it runs. The board does the rest by itself, in about ten minutes." }));
});
const add3dJob = (job) => el("section", { className: `panel vm ${job.error ? "bad-edge" : ""}` },
  el("div", { className: "row spread nowrap" }, el("h2", { textContent: "3D machine" }), el("span", { className: `status ${job.error ? "bad" : "wait"}` }, job.error ? null : el("span", { className: "spinner" }), job.error ? "Not made" : "Setting up")),
  job.error ? el("p", { textContent: job.error }) : el("p", { className: "muted" }, "Making the VM and its disk. ", el("span", { "data-since": String(job.since), textContent: clock(job.since) }), " so far. It usually takes two to five minutes."),
  job.error ? el("div", { className: "row" }, el("button", { className: "main", textContent: "Try again", onclick: act(async () => { call("vm", { action: "again", id: job.id }).catch(() => {}).finally(update); await refresh(); }) }),
    el("button", { textContent: "Settings", onclick: add3d }),
    el("button", { className: "plain", textContent: "Dismiss", onclick: act(async () => { await call("vm", { action: "dismiss", id: job.id }); await refresh(); }) })) : null);
function shared3d() {
  const job = state.vm_jobs.find((one) => one.action === "add-3d");
  if (!state.viewer && !state.vm_helper) return null;
  return el("section", { className: "stack" }, el("h2", { textContent: "Shared by all agents" }),
    el("div", { className: "seats" }, state.viewer ? viewerCard(state.viewer) : job ? add3dJob(job) : el("section", { className: "panel vm" }, el("h2", { textContent: "3D machine" }),
      el("p", { textContent: "For games and other 3D pages. The VMs of the agents have no graphics card, so 3D is slow in them. This one shares yours." }),
      el("div", { className: "row" }, el("button", { textContent: "Add 3D machine", disabled: state.vm_helper_old, title: state.vm_helper_old ? "Update the helper first" : "", onclick: add3d })))));
}
/** Whether the coordinator may have VMs made by itself. */
function vmRule() {
  const { may, most } = state.vm_rule;
  const choice = select("vm-may", ["yes", "ask", "no"], { yes: "Yes", ask: "Ask me first", no: "No" }, may);
  const limit = el("input", { id: "vm-most", type: "number", min: 1, max: 99, placeholder: "As many as fit", value: most || "" });
  const save = act(async () => { await call("vm_rule", { may: choice.value, most: limit.value }); await refresh(); });
  choice.onchange = limit.onchange = save;
  return el("div", { className: "keys" }, label("The coordinator may add VMs", choice, "For the agents that it takes on. Moving an agent off a broken VM is always allowed."), label("VMs at most", limit, "You can still add more yourself."));
}
/** What this PC has left, asked for only while it is on the screen. */
const hostLoad = { node: el("section", { className: "panel stack load" }), samples: [], busy: false };
async function drawLoad() {
  if (hostLoad.busy || !hostLoad.node.isConnected || document.visibilityState !== "visible") return;
  hostLoad.busy = true;
  try {
    const { now, samples } = await call("load", { after: hostLoad.samples.at(-1)?.at ?? 0 });
    hostLoad.samples = [...hostLoad.samples, ...samples].slice(-720);
    // Whoever reads a value off a graph keeps it.
    if (!hostLoad.node.querySelector(".load-plot:hover")) hostLoad.node.replaceChildren(...loadPanel(hostLoad.samples, now, state.vms, vmTitle).filter(Boolean));
  } catch { /* The next round asks again. */ } finally { hostLoad.busy = false; }
}
setInterval(drawLoad, 5000);
function machinesPage() {
  if (machine.open === "+" || state.vms.some((vm) => vm.name === machine.open)) return designPage();
  const making = state.vm_jobs.filter((job) => ["add", "share"].includes(job.action) && !state.vms.some((vm) => vm.name === job.name));
  return [heading("VMs", "Agents work in these, with full access inside",
      state.vm_helper ? el("button", { className: "main", textContent: "New VM", disabled: making.some((job) => !job.error), onclick: openDesign("+") }) : null),
    el("div", { className: "body stack", "data-scroll": "vms" },
      state.vm_helper ? helperNotice() : el("p", { className: "muted", textContent: "Agents run in VMs, and this PC is not ready for them yet. Open \"Set up VMs\" in the folder of the board, once." }),
      state.vms.length || making.length ? el("div", { className: "seats" }, ...state.vms.filter((vm) => !vm.inside).map(vmCard), ...making.map(jobCard)) : el("p", { textContent: "There are no VMs yet. Press New VM to make one." }),
      shared3d(),
      hostLoad.node,
      state.vm_helper && state.vm_rule ? vmRule() : null,
      el("p", { className: "muted", textContent: "The board starts the VM of every agent on duty by itself. This PC's own work goes before that of the VMs." }))];
}
async function loadAgent() {
  const seat = state.seats.find((s) => directPlace(s.name) === chat.place);
  if (live.seat !== (seat?.name ?? null)) Object.assign(live, { seat: seat?.name ?? null, rev: 0, rows: new Map(), agent: null, events: [] });
  if (!seat) return;
  if (chat.panel === "activity") live.events = await call("agent_events", { seat: seat.name });
  if (!seat.vm) return;
  const { rows, agent } = await call("agent_output", { seat: seat.name, after: live.rev });
  if (live.seat !== seat.name) return;
  for (const row of rows) {
    live.rows.set(row.id, row);
    live.rev = Math.max(live.rev, row.rev);
  }
  live.agent = agent;
}
/** Shows a picture large, and the others that are on the page beside it. */
function viewPicture(event) {
  // In a folded step the click would open the step too.
  event.preventDefault();
  const all = [...new Map([...document.querySelectorAll(".sight, .attached img, .picture")].filter((one) => one.src).map((one) => [one.src, one.alt])).entries()];
  let at = Math.max(0, all.findIndex(([src]) => src === event.currentTarget.src));
  const image = el("img", {}), name = el("strong", { className: "cut" }), count = el("span", { className: "muted" }), stage = el("div", { className: "stage" }, image);
  const tab = el("button", { type: "button", textContent: "Open in new tab", onclick: () => window.open(image.src, "_blank", "noopener") });
  const down = el("button", { type: "button", textContent: "Download", onclick: () => el("a", { href: image.src, download: PICTURE.test(image.alt) ? image.alt : "picture" }).click() });
  const size = el("button", { type: "button", onclick: () => large(!stage.classList.contains("large")) });
  // The place that was clicked stays in view.
  const large = (on, x = 0.5, y = 0.5) => {
    stage.classList.toggle("large", on);
    size.textContent = on ? "Fit" : "Full size";
    if (on) stage.scrollTo(x * stage.scrollWidth - stage.clientWidth / 2, y * stage.scrollHeight - stage.clientHeight / 2);
  };
  const show = (to) => {
    at = (to + all.length) % all.length;
    const [src, words] = all[at];
    image.src = src;
    image.alt = name.textContent = words.split("/").at(-1);
    count.textContent = all.length > 1 ? `${at + 1} of ${all.length}` : "";
    large(false);
  };
  image.onclick = ({ offsetX, offsetY }) => large(!stage.classList.contains("large"), offsetX / image.clientWidth, offsetY / image.clientHeight);
  const step = (by, picture, words) => (all.length > 1 ? el("button", { type: "button", title: words, ariaLabel: words, textContent: picture, onclick: () => show(at + by) }) : null);
  const node = dialog("viewer", el("div", { className: "row spread" }, el("div", { className: "row" }, name, count), el("div", { className: "row" }, step(-1, "\u2039", "The one before"), step(1, "\u203a", "The next one"), size, tab, down, el("button", { type: "button", textContent: "Close", onclick: () => node.close() }))), stage);
  node.addEventListener("keydown", ({ key }) => { if (key === "ArrowLeft" || key === "ArrowRight") show(at + (key === "ArrowLeft" ? -1 : 1)); });
  show(at);
}
/** The pictures that agents looked at and that were loaded already, by name. */
const seen = new Map();
function sight(name) {
  const node = el("img", { className: "sight", alt: "What the agent looked at", title: "Click to see it large", onclick: viewPicture });
  const known = seen.get(name) ?? seen.set(name, { src: null, all: call("agent_looked", { name }).then((file) => { known.src = pictureUrl(file.base64); }) }).get(name);
  if (known.src) node.src = known.src;
  else known.all.then(async () => {
    const list = node.closest("[data-scroll]"), end = list && list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    node.src = known.src;
    await node.decode();
    // Whoever read the newest step still sees it.
    if (end) list.scrollTop = list.scrollHeight;
  }).catch(() => node.replaceWith(el("span", { className: "muted", textContent: "This picture is not kept any more" })));
  return node;
}
/** What a step gave, in words. */
const gave = (status, text, pictures) => (text === "client interrupt" ? "It was stopped before it was done." : text || (pictures.length ? "" : ["completed", "failed", "stopped"].includes(status) ? "No output" : "Still running"));
/** One line of what an agent did: an update, what it thought, or what it ran. A click shows the rest. Its sign moves while the agent is `atIt`. */
function stepRow(step, id, atIt = false) {
  const began = el("span", { className: "began", textContent: timeOfDay(step.at), title: `Started ${new Date(step.at).toLocaleString()}` });
  if (step.ran) {
    const { words, command } = describe(step.ran.title);
    const { status } = step.ran;
    const { text, pictures } = looked(step.ran.text);
    const result = [command, gave(status, text, pictures)].filter(Boolean).join("\n\n");
    return el("details", { id, className: "step" }, el("summary", {}, began, mark("\u{1F527}", "", !["completed", "failed", "stopped"].includes(status)), el("span", { className: "words", textContent: words }), command ? el("code", { className: "cut", textContent: command.replace(/\s+/g, " ").slice(0, 200) }) : null,
      status === "completed" ? null : status === "failed" && text !== "client interrupt" ? el("span", { className: "failed", textContent: "!", title: "Failed", ariaLabel: "Failed" })
        : ["stopped", "failed"].includes(status) ? el("span", { className: "muted", textContent: "Stopped" }) : inStep(el("span", { className: "spinner", title: "Running", ariaLabel: "Running" })), ...pictures.map(sight)),
      result ? el("pre", { className: "box", textContent: result }) : null, ...pictures.map(sight));
  }
  const thoughts = () => { const node = formatted(step.thoughts, links); node.classList.add("thoughts"); return node; };
  // Folded it is one line, so that the message does not jump while the agent works. Open, all of it stands in that place.
  if (step.text !== null) return el("details", { id, className: "step told" }, el("summary", {}, began, mark(step.thoughts ? BRAIN : STATUSES.Writing[0], "", atIt), el("span", { className: "cut", textContent: named(short(step.text.replace(/[`*#>]/g, "").replace(/\s+/g, " ").trim(), 300)) }), formatted(step.text, links)), step.thoughts ? thoughts() : null);
  return el("details", { id, className: "step" }, el("summary", {}, began, mark(BRAIN, "", atIt), el("span", { className: "cut", textContent: short(step.thoughts.trim().split(/\n{2,}/).at(-1).replace(/[`*#>]/g, ""), 300) })), thoughts());
}
/** So many steps show while an agent works. The earlier ones fold away, so the message does not grow for ever. */
const STEPS = 8;
/** `seat` is given for the row that its agent works on right now, and `atIt` for all rows of that message. */
function outputRow(row, seat = null, atIt = false) {
  if (row.kind === "tool") {
    const { words, command } = describe(row.title);
    const { text, pictures } = looked(row.text);
    const result = gave(row.status, text, pictures);
    // Only what is not simply finished gets a mark.
    const mark = row.status === "completed" ? null : row.status === "failed" && row.text !== "client interrupt" ? el("span", { className: "failed", textContent: "!", title: "Failed", ariaLabel: "Failed" })
      : ["stopped", "failed"].includes(row.status) ? el("span", { className: "muted", textContent: "Stopped" }) : el("span", { className: "spinner", title: "Running", ariaLabel: "Running" });
    return el("details", { id: `o-${row.id}`, className: "tool-row ran" },
      el("summary", {}, el("span", { className: "muted", textContent: time(row.at) }),
        el("span", { className: "what" }, el("span", { className: "cut", textContent: words, title: words }), command ? el("code", { className: "cut", textContent: command.replace(/\s+/g, " ").slice(0, 200) }) : null),
        mark, ...pictures.map(sight)),
      command ? el("pre", { className: "box", "data-scroll": `command-${row.id}`, textContent: command }) : null,
      result ? el("pre", { className: "box", "data-scroll": `result-${row.id}`, textContent: result }) : null, ...pictures.map(sight));
  }
  if (row.kind === "thinking") {
    const updates = row.steps.filter((step) => step.text !== null).length;
    const ran = row.steps.filter((step) => step.ran).length;
    const some = (n, word) => (n ? `${n} ${word}${n === 1 ? "" : "s"}` : null);
    const steps = (list) => list.map((step) => {
      const newest = step === row.steps.at(-1);
      const draw = () => stepRow(step, `o-${row.id}-${step.id}`, newest && Boolean(seat));
      // The newest one still changes, and stays open meanwhile when somebody reads it.
      return newest ? draw() : kept(`step-${step.id}`, step, draw);
    });
    const summary = el("summary", { onclick: ({ currentTarget }) => { if (seat) live.folded = currentTarget.parentElement.open; } },
      ...(seat ? atWork(seat) : [mark(BRAIN), el("span", { className: "at-work", textContent: "Thoughts" })]), el("span", { className: "cut", textContent: [some(updates, "update"), some(ran, "command")].filter(Boolean).join(", ") }));
    const inside = el("div", { className: "steps-in" });
    // What it does shows while it works, unless the reader folded it. When it is done, it is drawn only for who opens it.
    if (!atIt) {
      const fill = () => { if (!inside.firstChild) inside.append(...row.steps.map((step) => stepRow(step, `o-${row.id}-${step.id}`))); };
      // Somebody still reads a step in it, so it stays open when the agent is done.
      const reads = Boolean($(`o-${row.id}-live`)?.open && $(`o-${row.id}-live`).querySelector("details.step[open]"));
      // One that is open already must not be empty for a moment.
      if (reads || $(`o-${row.id}`)?.open) fill();
      return el("details", { id: `o-${row.id}`, className: "thinking", open: reads, ontoggle: fill }, summary, inside);
    }
    // While somebody reads an open step, nothing more folds away.
    const reads = document.querySelector(`[id="o-${row.id}-live"] > .steps-in > details.step[open]`);
    const early = row.steps.slice(0, reads ? $(`o-${row.id}-early`)?.querySelector(".steps-in").children.length ?? 0 : -STEPS);
    inside.append(...[early.length ? el("details", { id: `o-${row.id}-early` }, el("summary", {}, `${early.length} earlier step${early.length === 1 ? "" : "s"}`), el("div", { className: "steps-in" }, ...steps(early))) : null, ...steps(row.steps.slice(early.length))].filter(Boolean));
    // Its own id, so that the page does not keep it open when the agent is done.
    return el("details", { id: `o-${row.id}-live`, className: "thinking", open: !live.folded }, summary, inside);
  }
  if (row.kind === "compacted" && row.now) return el("div", { id: `o-${row.id}`, className: "thinking" },
    el("p", { className: "row compacting", title: STATUSES.Compacting[1] }, mark(STATUSES.Compacting[0], "", true), el("span", { className: "at-work", textContent: "Compacting" }), inStep(el("span", { className: "dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")))));
  if (row.kind === "compacted") return el("details", { id: `o-${row.id}`, className: "thinking" },
    el("summary", {}, mark(STATUSES.Compacting[0]), el("span", { className: "at-work", textContent: row.worked ? "Compacted" : "Could not compact" })),
    el("div", { className: "steps-in" }, el("p", { textContent: row.worked ? "Its conversation was full, so a summary took the place of the older part. You can still read all of it here." : "Its conversation is full, and making it shorter did not work." })));
  if (row.kind === "you") return said("leader", { rows: String(row.id) }, ...withAttached(row.text), underIt("leader", row.at, wordsOf(row.text)));
  if (row.kind === "plan") {
    const steps = planned(row.text);
    const now = steps.find((step) => step.state === "now");
    // On a phone it would push what happens now off the screen.
    return el("details", { id: `o-${row.id}`, className: "plan", open: !(live.planShut ?? matchMedia("(max-width: 760px)").matches) }, el("summary", { onclick: ({ currentTarget }) => { live.planShut = currentTarget.parentElement.open; } }, el("strong", { textContent: "Plan" }), now ? el("span", { className: "cut", textContent: now.words }) : null, el("span", { className: "muted", textContent: `${steps.filter((step) => step.state === "done").length} of ${steps.length} done` })),
      el("ul", {}, ...steps.map((step) => el("li", { className: step.state }, inStep(ticked(step.state)), el("span", {}, ...rich(step.words))))));
  }
  return el("div", { className: row.kind }, formatted(row.text, links));
}
// ---- agent programs ----

const programName = (seat) => state.programs[seat.program].name;
const programNames = () => Object.fromEntries(Object.entries(state.programs).map(([id, { name }]) => [id, name]));
/** Mistral is known by the name of its keys, and every other program by its own. */
const programMark = (id) => el("img", { className: "program", src: PROVIDERS[id === "vibe" ? "mistral" : id][1], alt: "", title: state.programs[id].name });
/** Changes the program of an agent, after a question. It says whether it did. */
async function switchProgram(seat, program) {
  const works = ["busy", "starting"].includes(state.seats.find((s) => s.name === seat.name)?.agent?.state);
  if (program !== seat.program && seat.started && !(await sure(`Switch ${seat.name} to ${state.programs[program].name}${works ? " when its turn ends" : ""}? A new conversation will begin from the last save.${state.programs[program].ways?.length ? ` It stops until you sign in to ${state.programs[program].name} and choose a model.` : ""}`))) return false;
  let said;
  try { said = await call("agent_program", { seat: seat.name, program, later: true }); } finally { await refresh(); }
  say(said?.waits ? `${seat.name} changes to ${state.programs[program].name} when its turn ends.` : program === seat.program ? `${seat.name} stays on ${state.programs[program].name}.` : `${seat.name} runs on ${state.programs[program].name} now.`);
  return true;
}
/** The program of an agent, in its settings. It saves at once. */
function programPick(seat, id) {
  // An agent that works changes when its turn ends.
  const later = seat.next ? JSON.parse(seat.next).program : null, shown = later ?? seat.program;
  const node = select(`${id}-program`, Object.keys(state.programs), programNames(), shown);
  node.setAttribute("aria-label", "Program");
  node.onchange = act(async () => {
    if (await switchProgram(seat, node.value)) node.dataset.original = node.value;
    else node.value = shown;
  });
  return el("span", { className: "pick", title: later ? `Program. It changes from ${state.programs[seat.program].name} when this turn ends` : "Program" }, programMark(shown), node, later ? el("span", { className: "muted", textContent: "after this turn" }) : null);
}
/** Says that a program is missing or nobody is signed in to it, and what to press. */
function accessNotice(seat) {
  if (state.vms.find((vm) => vm.name === seat.vm)?.state !== "ready") return null;
  const name = programName(seat);
  if (seat.access.state === "out") return el("div", { className: "notice ask" }, el("p", { textContent: `${seat.name} is not signed in to ${name}, so it cannot work.` }),
    el("div", { className: "row" }, el("button", { className: "main", textContent: "Sign in", onclick: () => signIn(seat.name) })));
  if (seat.chooses) return el("div", { className: "notice ask" }, el("p", { textContent: seat.agent?.options.length ? `${seat.name} is signed in to ${name}. Choose its model and press Start. It uses nothing of your plan before that.${seat.thread_id ? " It goes on where it stopped." : ""}` : `${seat.name} is signed in to ${name}. Its models are being read.` }),
    el("div", { className: "row" }, ...modelChoices(seat, "first"), seat.agent?.options.length ? el("button", { className: "main", textContent: "Start", onclick: act(async () => {
      await call("agent_start", { seat: seat.name, choices: Object.fromEntries(seat.agent.options.map((o) => [o.id, $(`first-${o.id}`).value])) });
      await refresh();
    }) }) : null));
  if (seat.access.state === "failed") return el("div", { className: "notice" }, el("p", { textContent: `${name} could not be installed: ${seat.access.note}` }),
    el("div", { className: "row" }, el("button", { textContent: "Try again", onclick: act(async () => { await call("access_look", { seat: seat.name }); await refresh(); }) })));
  return null;
}
/** A link and a one-time code to sign in with. They stand only here, and are gone when the window closes. `again` asks for another code. */
function codeView(again) {
  const node = el("div", { className: "stack" }, el("p", { textContent: "Asking for a code" }));
  const reader = new TextDecoder();
  let all = "";
  let found = null;
  return { node, get words() { return found ? "" : lastWords(all); }, write(data) {
    if (found) return;
    all += reader.decode(data, { stream: true });
    found = deviceCode(all);
    if (!found) return;
    const copy = el("button", { type: "button", textContent: "Copy the code", onclick: act(async () => { await navigator.clipboard.writeText(found.code); copy.textContent = "Copied"; }) });
    node.replaceChildren(el("p", { textContent: "Open the link, sign in there, and type this code:" }), el("p", { className: "one-time", textContent: found.code }),
      el("div", { className: "row" }, el("button", { type: "button", className: "main", textContent: "Open the link", onclick: () => window.open(found.link, "_blank", "noopener,noreferrer") }), copy, el("button", { type: "button", textContent: "Try again", onclick: again })),
      el("p", { className: "muted", textContent: `${found.link} - the code works for 15 minutes. Type it only on that page.` }),
      el("p", { className: "muted", textContent: "Is the code refused? Allow device sign-in in ChatGPT under Settings, Security, and try again. In a workspace, its admin allows it." }));
  } };
}
/** The program's own sign-in, in a terminal that leads straight into the VM. This page only shows it. */
function signIn(name) {
  const seatNow = () => state.seats.find((s) => s.name === name);
  const program = programName(seatNow());
  const place = el("div", { className: "stack" });
  const status = el("p", { className: "muted", role: "status" });
  let trying = new AbortController();
  const ways = el("div", { className: "ways" }, ...state.programs[seatNow().program].ways.map((way, i) => el("button", { type: "button", className: i ? "" : "main", onclick: act(() => start(way.id)) }, el("strong", { textContent: way.name }), el("span", { textContent: way.about }))));
  const node = dialog("sign-in", el("h1", { textContent: `Sign ${name} in to ${program}` }),
    el("p", { className: "muted", textContent: `You sign in to ${program} itself, inside the VM of ${name}. The login stays there. The board does not read or keep it.` }),
    ways, place, status, el("div", { className: "row" }, el("button", { type: "button", textContent: "Close", onclick: () => node.close() })));
  node.addEventListener("close", () => trying.abort());
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  async function start(way) {
    // Another try ends the one before.
    trying.abort();
    const mine = trying = new AbortController();
    const codes = state.programs[seatNow().program].ways.find((one) => one.id === way).code;
    for (const button of ways.children) button.disabled = true;
    ways.hidden = Boolean(codes);
    status.textContent = "";
    try {
      const answer = await fetch("/leader/terminal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seat: name, way }), signal: mine.signal });
      if (!answer.ok) throw new Error((await answer.json()).error);
      const id = answer.headers.get("x-terminal");
      // One after the other, so that no letter overtakes another.
      let last = Promise.resolve();
      const type = (keys) => { last = last.then(() => call("terminal_keys", { id, keys })).catch((error) => say(error.message)); };
      const screen = codes ? codeView(act(() => start(way))) : terminal(type);
      if (codes) place.replaceChildren(screen.node);
      else {
        const code = el("input", { autocomplete: "off", autocapitalize: "off", spellcheck: false, ariaLabel: "Code", placeholder: "Paste the code here" });
        const give = el("form", { className: "row nowrap", onsubmit: act(async () => {
          if (!code.value.trim()) return;
          screen.paste(code.value.trim());
          code.value = "";
          // Enter comes by itself, or a program takes it for a part of what was pasted.
          await wait(300);
          type("\r");
        }) }, code, el("button", { className: "main", textContent: "Send" }));
        place.replaceChildren(el("ol", { className: "muted" }, el("li", { textContent: "Press the link below. Sign in on the page that opens." }), el("li", { textContent: "If that page shows a code, paste it here and press Send." })), give, screen.node);
        screen.node.focus();
      }
      for (const reader = answer.body.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) break;
        screen.write(value);
      }
      if (mine.signal.aborted) return;
      status.textContent = "Looking whether it worked";
      for (let i = 0; i < 30 && node.isConnected && !mine.signal.aborted; i++) {
        await refresh();
        if (seatNow()?.access.state === "ready") {
          node.close();
          return say(`${name} is signed in to ${program}.`);
        }
        await wait(500);
      }
      if (mine.signal.aborted) return;
      if (codes) place.replaceChildren();
      status.textContent = codes ? `${screen.words ? `${program} said: "${screen.words}". ` : ""}It is not signed in. Allow device sign-in in ChatGPT under Settings, Security, then try again.` : "It is not signed in yet. Choose a way to try again.";
    } catch (error) {
      if (!mine.signal.aborted) throw error;
    } finally {
      if (mine === trying) {
        for (const button of ways.children) button.disabled = false;
        ways.hidden = false;
      }
    }
  }
}
/** Which programs there are, who runs on them, and what new agents get. */
function programsPage() {
  const about = {
    vibe: ["Your Mistral key", "One key works for every agent."],
    claude: ["Your own Claude account", "You sign in once in each VM. The limits of a Claude plan are meant for one person, so give it to one or two agents."],
    codex: ["Your own ChatGPT plan", "You sign in once in each VM, with a code. Device sign-in must be allowed first, in ChatGPT under Settings, Security."],
  };
  const access = { ready: ["good", "Signed in"], installing: ["wait", "Being installed"], checking: ["", "Its VM is not ready"], failed: ["bad", "Needs you"] };
  const card = (id) => {
    const users = state.seats.filter((s) => s.program === id);
    return el("section", { className: "panel stack tool-card" },
      el("div", { className: "row nowrap" }, programMark(id), el("h2", { textContent: state.programs[id].name })),
      about[id] ? el("p", { className: "muted", textContent: about[id].join(". ") }) : null,
      users.length ? el("div", { className: id === "vibe" ? "people" : "stack" }, ...users.map((s) => el("div", { className: "row spread nowrap" },
        el("span", { className: "row nowrap" }, avatar(s.name), el("strong", { textContent: s.name }), el("span", { className: "muted", textContent: s.role_name })),
        id === "vibe" ? null : !s.vm ? el("span", { className: "status", textContent: "No VM" })
          : s.access.state === "out" ? el("button", { className: "main", textContent: "Sign in", "aria-label": `Sign in ${s.name}`, onclick: () => signIn(s.name) })
            : el("span", { className: "row nowrap" }, el("span", { className: `status ${access[s.access.state][0]}`, textContent: access[s.access.state][1] }),
              s.access.state === "ready" ? el("button", { className: "plain", textContent: "Sign out", "aria-label": `Sign out ${s.name}`, onclick: act(async () => {
                if (!(await sure(`Sign ${s.name} out of ${state.programs[id].name}? The login is taken out of its VM, and it cannot work until you sign in again.`))) return;
                await call("access_end", { seat: s.name });
                say(`${s.name} is signed out.`);
                await refresh();
              }) }) : null)))) : el("p", { className: "muted", textContent: "No agent uses it." }));
  };
  return [heading("Agent programs", "What your agents run on"),
    el("div", { className: "body stack", "data-scroll": "setup" }, el("div", { className: "side-by-side" }, ...Object.keys(state.programs).map(card)),
      el("section", { className: "panel stack" }, el("h2", { textContent: "New agents" }), el("p", { className: "muted", textContent: "What a new agent with this role runs on. For one that you have, choose it beside its chat." }),
        el("div", { className: "keys" }, ...state.roles.map((role) => {
          const node = select(`p-role-${role.id}`, Object.keys(state.programs), programNames(), role.program);
          node.onchange = act(async () => { node.dataset.original = node.value; await call("role_edit", { id: role.id, program: node.value }); say("Saved."); await refresh(); });
          return label(role.name, node);
        }))))];
}
/** What an agent runs on, and what it changes to when its turn ends. */
function runsWith(seat) {
  const waits = seat.next ? JSON.parse(seat.next).program : null, program = waits ?? seat.program;
  const options = (waits && waits !== seat.program ? [] : seat.agent?.options ?? []).map((o) => {
    const wanted = seat.own_choices?.[o.id];
    // During a turn a choice waits for its end.
    const later = seat.agent.state === "busy" && wanted !== undefined && wanted !== o.value && o.values.some((v) => v.value === wanted);
    return { ...o, title: o.id === "thinking" ? "Effort" : o.name, later, now: later ? wanted : o.value };
  });
  return { program, options, later: Boolean(waits && waits !== seat.program) || options.some((o) => o.later) };
}
/** One button beside Send with all that an agent runs on. It opens the choices, which save at once. */
function runButton(seat) {
  if (!seat.vm) return [];
  const { program, options, later } = runsWith(seat);
  const names = options.map((o) => o.values.find((v) => v.value === o.now)?.name).filter(Boolean).map(plainModel);
  const all = [state.programs[program].name, ...names].join(", ");
  return [el("button", { type: "button", id: "runs-with", className: "runs-with", "aria-haspopup": "dialog", title: `${later ? "When this turn ends: " : ""}${all}`, onpointerdown: () => { runsWasOpen = Boolean(document.querySelector(".runs-card")); }, onclick: runCard(seat.name) },
    programMark(program), later ? el("span", { className: "muted", textContent: "Next:" }) : null, el("span", { className: "cut" }, el("span", { className: names.length ? "of" : "", textContent: `${state.programs[program].name}${names.length ? ", " : ""}` }), names.join(", ")))];
}
let runsWasOpen = false;
const runCard = (name) => ({ currentTarget: button }) => {
  if (runsWasOpen) return void (runsWasOpen = false);
  const card = el("div", { className: "menu runs-card", popover: "auto", role: "dialog", "aria-label": `What ${name} runs on`, ontoggle: ({ newState }) => { if (newState === "closed") card.remove(); } });
  const draw = () => {
    const seat = state.seats.find((s) => s.name === name);
    if (!seat) return card.hidePopover();
    const { program, options, later } = runsWith(seat);
    const group = (title, values, now, choose) => el("section", { role: "radiogroup", "aria-label": title }, el("h2", { textContent: title }), el("div", { className: "run-choices" }, ...values.map(({ value, name: words, sign }) =>
      el("button", { type: "button", role: "radio", "aria-checked": String(value === now), onclick: act(async () => { if (value !== now) await choose(value); }) }, sign, plainModel(words)))));
    card.replaceChildren(
      group("Program", Object.entries(state.programs).map(([value, one]) => ({ value, name: one.name, sign: programMark(value) })), program, async (value) => { card.hidePopover(); await switchProgram(seat, value); }),
      ...options.map((o) => group(o.title, o.values, o.now, async (value) => { await call("agent_configure", { seat: name, id: o.id, value }); await refresh(); if (card.isConnected) draw(); })),
      ...[later ? el("p", { className: "muted", textContent: "It changes when this turn ends." }) : null].filter(Boolean));
    place();
  };
  // It opens above the button, which stands at the bottom of the page.
  const place = () => {
    const box = ($("runs-with") ?? button).getBoundingClientRect();
    card.style.left = `${Math.max(8, Math.min(box.left, innerWidth - card.offsetWidth - 8))}px`;
    card.style.top = `${Math.max(8, box.top - card.offsetHeight - 6)}px`;
  };
  document.body.append(card);
  card.showPopover();
  draw();
};
const modelChoices = (seat, id) => (seat.vm ? seat.agent?.options ?? [] : []).map((o) => {
  const name = o.id === "thinking" ? "Effort" : o.name;
  const wanted = seat.own_choices?.[o.id];
  // During a turn a choice waits for its end.
  const later = seat.agent.state === "busy" && wanted !== undefined && wanted !== o.value && o.values.some((v) => v.value === wanted);
  const node = select(`${id}-${o.id}`, o.values.map((v) => v.value), Object.fromEntries(o.values.map((v) => [v.value, plainModel(v.name)])), later ? wanted : o.value);
  node.setAttribute("aria-label", name);
  node.onchange = act(async () => { node.dataset.original = node.value; await call("agent_configure", { seat: seat.name, id: o.id, value: node.value }); await refresh(); });
  return el("span", { className: "pick", title: later ? `${name}. It changes when this turn ends` : name }, icon(o.id === "thinking" ? "gauge" : "spark"), node, later ? el("span", { className: "muted", textContent: "after this turn" }) : null);
});
/** Its model and effort in a few words, for the list of agents. */
const runsOn = (seat) => (seat.agent?.options ?? []).map((o) => o.values.find((v) => v.value === o.value)?.name ?? "").filter(Boolean).map((name) => plainModel(name)).join(", ");
const agentRun = (seat, action) => act(async () => {
  if (action === "agent_start" && seat.started && !(await sure(`Start ${seat.name} over? A new conversation will begin from the last save.`))) return;
  await call(action, { seat: seat.name });
  await refresh();
});
/** What went wrong with a member's VM, and what to do about it. */
function vmProblem(seat) {
  const vm = state.vms.find((v) => v.name === seat.vm);
  if (!vm?.problem) return null;
  const run = (action, input) => act(async (event) => {
    event.target.disabled = true;
    try { await call(action, input); } finally { event.target.disabled = false; }
    await refresh();
  });
  return el("div", { className: "notice" }, el("p", { textContent: `${vmTitle(vm.name)}: ${vm.problem}` }),
    state.vm_helper ? el("div", { className: "row" },
      el("button", { textContent: "Try again now", onclick: run("vm", { action: "retry", name: vm.name }) }),
      moveButton(seat, vm)) : null);
}
const moveButton = (seat, vm) => el("button", { textContent: vm.problem ? "Move to a new VM" : "Reset", title: vm.problem ? "" : "Gives its agent a clean VM with the same settings", onclick: act(async () => {
  if (!(await sure(`Give ${seat.name} a clean VM with the same settings? A new conversation will begin from the last save. Files that it did not push to GitHub stay behind in ${vmTitle(vm.name)}, which is switched off and kept until you delete it.`))) return;
  await call("new_vm", { seat: seat.name });
  await refresh();
}) });
/** What the board said to an agent, folded like its thoughts. What came together stands together. */
function systemFold(all) {
  // That there is a message says less than the message. One that stands here already is not shown twice.
  const here = new Set(all.map((line) => line.message));
  const news = all.flatMap((line) => (line.about ?? []).filter((m) => !here.has(m.id)).map((m) => ({ id: line.id, at: line.at, from: m.from, text: m.text })));
  const lines = [...all.filter((line) => !line.about?.length), ...news];
  const told = lines.filter((line) => !line.nudge);
  const first = told[0] ?? lines[0];
  return el("details", { id: all[0].id, className: "thinking from-system" },
    el("summary", {}, el("span", { className: "at-work", textContent: "System" }), el("span", { className: "cut", textContent: (told.length > 1 ? `${told.length} messages: ` : "") + (first.from && first.from !== "board" ? `${you(first.from)}: ` : "") + (short(first.text.replace(/^You are \S+\. /, "").replace(/ Run: \S.*$/s, ""), 200)) })),
    el("div", { className: "steps-in" }, ...lines.map((line) => el("div", {}, el("p", { className: "muted", textContent: `${time(line.at)}${line.from && line.from !== "board" ? `  From ${you(line.from)}` : ""}` }), formatted(line.text, links)))));
}
function agentPage(seat) {
  const agent = live.agent ?? { state: "off", waiting: 0, options: [], used: 0, size: 0 };
  const full = agent.size ? Math.round((agent.used / agent.size) * 100) : 0;
  const { started } = seat;
  // An agent that cannot listen now finds the message on the board as soon as it can.
  const listens = seat.vm && started && seat.access.state === "ready" && state.vms.find((v) => v.name === seat.vm)?.state === "ready";
  const deliver = (text, id) => (listens && !id ? call("agent_say", { seat: seat.name, text }) : call("post", { to: id ?? seat.name, text }));
  const working = AT_WORK.includes(condition(seat).word);
  let shown = false;
  keepDrawn();
  // Its own output and the messages it sent over the board are one conversation.
  const output = [...live.rows.values()];
  // The plan for what it does now stays in sight, under its newest words.
  const newest = output.filter((row) => row.kind === "plan").sort((a, b) => a.at - b.at).at(-1);
  const plan = working && newest && newest.at > Date.now() - 2 * 3600_000 && planned(newest.text).some((step) => step.state !== "done") ? newest : null;
  const rows = spoken(output.filter((row) => row !== plan), working);
  // What it works on now. A message from the board can come in meanwhile, and stands below it.
  const going = working && !["you", "board", "note"].includes(rows.at(-1)?.kind) ? rows.at(-1) : null;
  const talk = [
    ...rows.map((row) => (["board", "note"].includes(row.kind) ? [row.at, null, null, null, { id: `o-${row.id}`, at: row.at, text: row.text.replace("[agent-comms board] ", ""), nudge: row.kind === "board", about: row.about }]
      : [row.at, (busy, atIt) => (busy || ["thinking", "agent"].includes(row.kind) ? outputRow(row, busy, atIt) : kept(`row-${row.id}`, row, () => outputRow(row))), ["thinking", "agent", "plan", "compacted"].includes(row.kind) ? row : null])),
    ...chat.history.map((m) => (m.from === "board" ? [+new Date(m.at), null, null, null, { id: `s-${m.id}`, message: m.id, at: m.at, text: m.text }]
      : [+new Date(m.at), () => kept(m.id, m, () => said(m.from, { id: m.id }, formatted(m.text, links), underIt(m.from, m.at, m.text, m.id))), null, m.from === seat.name ? m : null])),
  ].sort((a, b) => a[0] - b[0]).slice(-400).reduce((all, [at, draw, own, sent, system]) => {
    if (system) {
      if (all.at(-1)?.system) all.at(-1).system.push(system);
      else all.push({ system: [system] });
      return all;
    }
    // Its thinking, what it sent over the board meanwhile, and its answer share one bubble, which grows while it writes.
    if (sent && all.at(-1)?.parts) all.at(-1).parts.push({ own: { ...sent, kind: "sent" }, draw: () => el("div", { className: "sent", "data-message": sent.id },
      // It may have stood in a bubble of its own before, with its time. So the time comes along.
      formatted(sent.text, links), el("p", { className: "sent-at", textContent: `Sent ${time(sent.at)}`, title: sent.id })) });
    else if (!own) all.push({ draw });
    else if (all.at(-1)?.parts) all.at(-1).parts.push({ own, draw });
    else all.push({ at, parts: [{ own, draw }] });
    return all;
  }, []).map(({ at, draw, parts, system }) => {
    if (system) return systemFold(system);
    if (!parts) return draw();
    const busy = going && parts.some(({ own }) => own === going) ? seat : null;
    shown ||= Boolean(busy);
    const words = ({ own }) => own.text ?? own.steps?.findLast((step) => step.text)?.text;
    const last = parts.findLast(words);
    const answer = last && words(last);
    const thinking = parts.findLast((part) => part.own.kind === "thinking");
    // Compacting is a line of its own, and what came before it is over.
    const compacting = busy && going.now;
    const bubble = () => said(seat.name, { rows: parts.filter((part) => part.own.kind !== "sent").map((part) => part.own.id).join(" "), kind: busy ? "in-work" : "" }, busy && !thinking && !compacting ? noThoughts(seat) : null, ...parts.map((part) => {
      const node = part.draw(part === thinking && !compacting ? busy : null, Boolean(busy && !compacting));
      if (part.own.kind === "agent") node.classList.toggle("still", Boolean(busy));
      return node;
    }), ...(busy && !compacting ? latest(thinking?.own) : []), busy && plan ? outputRow(plan) : null, underIt(seat.name, at, answer, last?.own.kind === "sent" ? last.own.id : null));
    return busy ? bubble() : kept(`bubble-${parts[0].own.id}`, parts.map((part) => part.own), bubble);
  });
  if (working && !shown) talk.push(said(seat.name, { kind: "in-work" }, noThoughts(seat), ...latest(), plan ? outputRow(plan) : null, underIt(seat.name, agent.since || Date.now(), "")));
  // An agent reads a message only between two turns, so until then it stands here.
  for (const { id, text } of agent.unread ?? []) {
    const back = act(async () => { await call("agent_unsend", { seat: seat.name, id }); await refresh(); });
    talk.push(said("leader", { kind: "unread" }, el("p", { className: "muted", textContent: "Not read yet" }), ...withAttached(text),
      el("div", { className: "row" },
        agent.state === "busy" ? el("button", { className: "main", textContent: "Send now", title: "Interrupts what it does, so it reads this at once and then goes on", onclick: act(async () => { await call("agent_send_now", { seat: seat.name, id }); await refresh(); }) }) : null,
        el("button", { textContent: "Edit", title: "Puts it back in the message box", onclick: act(async () => {
          await call("agent_unsend", { seat: seat.name, id });
          const box = $("message");
          // Its citations become blocks again.
          const { text: written, paths } = splitFiles(text), parts = written.split("\n\n");
          chat.files.push(...paths.map((path) => ({ path, name: path.split("/").at(-1).replace(/^\d{6}-/, "") })));
          const words = parts.findIndex((part) => !part.split("\n").every((line) => line.startsWith("> ")));
          chat.cites.push(...parts.slice(0, Math.max(words, 0)).map((part) => ({ id: null, name: "", text: part.replace(/^> /gm, "") })));
          box.value = [box.value.trim(), parts.slice(Math.max(words, 0)).join("\n\n")].filter(Boolean).join("\n\n");
          await refresh();
          $("message").focus();
        }) }),
        el("button", { className: "plain", textContent: "Delete", onclick: back }))));
  }
  const now = condition(seat);
  const toggle = (panel, picture, title) => el("button", { className: "with-icon", "aria-pressed": chat.panel === panel, onclick: agentPanel(seat.name, chat.panel === panel ? "" : panel) }, icon(picture), title);
  const hint = seat.access.state === "out" ? `Sign ${seat.name} in first` : !started ? `${seat.name} reads this once it has started` : seat.vm && !listens ? `${seat.name} reads this when it runs again`
    : agent.state === "busy" ? "It reads this when it is done, or press Send now after you send it" : `Message ${seat.name}`;
  return [
    el("header", { className: "top" }, avatar(seat.name),
      el("div", { className: "grow" },
        el("div", { className: "row" }, el("h1", { textContent: seat.name }), pill(seat)),
        el("p", { className: "muted", title: full ? "How much of its room for this conversation is used. When that is full, the agent sums up the older part by itself and goes on. Its memory file is not part of this." : "", textContent: `${seat.role_name}${full ? ` \u00B7 conversation ${full}% full` : ""}` })),
      el("div", { className: "row" }, toggle("commands", "code", "Commands"), toggle("activity", "pulse", "Activity"), toggle("agent", "sliders", "Settings"))),
    talkWith(
      el("div", { className: "main-part" },
        ...(seat.role === "coordinator" && !seat.reports_to ? goals().map(questionsHint) : []),
        ...asksLeave(seat),
        needsVm(seat),
        vmProblem(seat),
        accessNotice(seat),
        seat.alert ? el("p", { className: "notice", textContent: `Needs attention: ${seat.alert}` }) : null,
        // An empty chat has this button in its middle.
        talk.length && now.word === "Not started" && !seat.chooses ? el("div", { className: "notice ask" }, el("p", { textContent: `${seat.name} has not started on ${programName(seat)} yet.` }), el("div", { className: "row" }, startButton(seat))) : null,
        talk.length ? el("div", { className: "messages output", "data-scroll": "output" }, ...talk)
          : empty(started ? "Nothing yet" : "Not started yet", started ? "" : "Once it runs, it joins the board by itself, and you see here what it does.",
            started || !seat.vm || seat.chooses || seat.access.state === "out" ? null : startButton(seat)),
        now.word === "Starting" ? el("p", { className: "doing" }, dot(seat), el("span", { className: "cut", textContent: now.more || "Starting" })) : null,
        composer(hint, deliver, runButton(seat),
          agent.state === "busy" ? el("button", { type: "button", className: "round", title: "Stop what it does right now", "aria-label": "Stop what it does right now", onclick: agentRun(seat, "agent_interrupt") }, icon("stop")) : null)),
      chat.panel === "agent" ? agentSettings(seat) : chat.panel === "activity" ? activityPanel(seat) : chat.panel === "commands" ? commandsPanel(seat) : null)];
}
const startButton = (seat) => el("button", { className: "main", textContent: "Start", onclick: agentRun(seat, "agent_start") });
const panelHead = (title) => el("div", { className: "row spread nowrap" }, el("h2", { textContent: title }),
  el("button", { className: "tool", title: "Close", "aria-label": `Close ${title}`, onclick: act(async () => { chat.panel = ""; await refresh(); }) }, icon("close")));
/** What it runs has a panel of its own, because there is so much of it. */
function commandsPanel(seat) {
  const rows = [...live.rows.values()].filter((row) => row.kind === "tool").sort((a, b) => a.id - b.id).slice(-400);
  return el("aside", { className: "beside commands", "aria-label": "Commands" }, panelHead("Commands"),
    rows.length ? el("div", { className: "follow", "data-scroll": "commands" }, ...rows.map((row) => kept(`tool-${row.id}`, row, () => outputRow(row))))
      : el("p", { className: "muted", textContent: `What ${seat.name} runs, reads and changes appears here.` }));
}
/** What an agent does now, its tasks, and what happened with it. */
function activityPanel(seat) {
  const now = condition(seat);
  const tasks = state.tasks.filter((t) => t.kind === "task" && !closed(t) && (t.owner ?? t.assignee) === seat.name);
  return el("aside", { className: "beside commands activity", "aria-label": "Activity", "data-scroll": "activity" }, panelHead("Activity"),
    el("p", { className: "condition" }, dot(seat), el("span", {}, el("strong", { textContent: now.word }), now.more ? el("span", { className: "muted" }, " ", ...rich(now.more)) : null)),
    el("h3", { textContent: "Its tasks" }),
    tasks.length ? el("div", {}, ...tasks.map(card)) : el("p", { className: "muted", textContent: "No open tasks." }),
    el("h3", { textContent: "What happened" }),
    // The newest stands at the bottom, as in the chat and under Commands.
    live.events.length ? el("div", { className: "follow", "data-scroll": "happened" }, timeline(live.events.toReversed(), seat.name)) : el("p", { className: "muted", textContent: "Nothing yet." }));
}
/** Under the role of an agent: the role that somebody gave it for a while, and whether only you change it. */
function roleNow(seat, place) {
  if (seat.role === "coordinator") return null;
  const own = homeRole(seat)?.name;
  const fixed = el("input", { type: "checkbox", id: `m-fixed-${seat.name}`, checked: !!seat.role_fixed });
  fixed.onchange = place(() => ({ fixed: fixed.checked }));
  const by = seat.lent?.by === "board" ? "The board" : seat.lent?.by;
  return el("div", { className: "stack role-now" },
    seat.lent ? el("div", { className: "notice ask" }, el("p", {}, by ? `${by} made it ` : "It is ", el("strong", { textContent: seat.role_name }), " for now", seat.lent.at ? `, ${new Date(seat.lent.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}.` : "."),
      el("div", { className: "row" }, el("button", { type: "button", textContent: `Make it ${own} now`, onclick: place(() => ({ role: String(seat.home_role) })) }))) : null,
    el("label", { className: "check" }, fixed, el("span", {}, "Only I change its role", el("span", { className: "muted", textContent: seat.role_fixed ? "" : ` ${seat.lent ? `This also makes it ${own} now.` : "Otherwise the coordinator and the board may, as the work needs."}` }))));
}
/** Everything about one agent, and what it was told. */
function agentSettings(seat) {
  // The role that you chose. The one that it has for a while stands below it.
  const [role, boss] = [roleField(`m-role-${seat.name}`, seat.home_role ?? seat.role_id), bossField(`m-boss-${seat.name}`, seat)];
  const place = (what) => act(async () => {
    for (const node of [role, boss]) node.dataset.original = node.value;
    await call("seat_place", { name: seat.name, ...what() });
    say("Saved.");
    await refresh();
  });
  role.onchange = place(() => ({ role: role.value }));
  boss.onchange = place(() => ({ reports_to: boss.value }));
  const { started } = seat;
  const picks = modelChoices(seat, "m-pick");
  // A role that runs another program has no model for this one.
  const ofRole = state.roles.find((r) => r.id === seat.role_id);
  const roleChooses = ofRole?.program === seat.program;
  return el("aside", { id: "agent-settings", className: "beside agent", "aria-label": "Settings", "data-scroll": "agent" }, panelHead("Settings"),
      el("div", { className: "row" },
        !seat.vm || seat.chooses || seat.access.state === "out" || !started ? null : el("button", { textContent: seat.duty === "on" ? "Stop" : "Start", title: seat.duty === "on" ? "Ends its turn now, and the board does not wake it" : "On duty: the board wakes it when there is work", onclick: dutyRun(seat) }),
        seat.vm && started ? el("button", { textContent: "Restart", title: "For an agent that hangs. The conversation goes on", onclick: agentRun(seat, "agent_restart") }) : null,
        seat.vm && started ? el("button", { textContent: "Start over", title: "A new conversation will begin from the last save", onclick: agentRun(seat, "agent_start") }) : null),
      el("section", { className: "sizes" }, nameForm(seat), label("Role", role), roleNow(seat, place), label("Reports to", boss), placeForm(seat),
        useField(seat),
        label("Program", el("span", { className: "row" }, programPick(seat, "m-pick"))),
        seat.next ? el("p", { className: "muted" }, `Changes to ${state.programs[JSON.parse(seat.next).program].name} when its turn is over. `, el("button", { type: "button", className: "link", textContent: "Cancel", onclick: act(async () => { await call("agent_program", { seat: seat.name, program: seat.program }); await refresh(); }) })) : null,
        label("Model", picks.length ? el("span", { className: "row" }, ...picks, !roleChooses ? null : Object.keys(seat.own_choices ?? {}).length
          ? el("button", { type: "button", className: "link", textContent: `Same as role ${seat.role_name}`, onclick: act(async () => { for (const id of Object.keys(seat.own_choices)) await call("agent_configure", { seat: seat.name, id, value: "" }); await refresh(); }) })
          : el("span", { className: "muted", textContent: `From role ${seat.role_name}` })) : el("span", { className: "muted", textContent: "You can choose it once the agent has started." })),
        keyChoice("seat", seat.name, "github"), seat.program === "vibe" ? keyChoice("seat", seat.name, "mistral") : null),
      el("section", { className: "stack" }, el("h2", { textContent: "Picture" }), pictureForm(seat.name)),
      el("section", { className: "stack" },
        el("div", { className: "row spread" }, el("h2", { textContent: "What its role tells it" }), el("button", { textContent: `Edit role ${seat.role_name}`, onclick: setupPage(`role ${seat.role_id}`) })),
        el("div", { className: "panel prose" }, el("div", {}, ...rich(seat.role_text, (part) => [part])))),
      el("section", { className: "stack" }, el("h2", { textContent: `Extra instructions only for ${seat.name}` }),
        instructions(`i-${seat.name}`, "What it is good at, and what to look out for", seat.instructions, (text) => call("instructions", { seat: seat.name, text }))),
      el("section", { className: "stack" }, el("h2", { textContent: "Delete this agent" }),
        el("p", { className: "muted", textContent: "Its messages, shared files and VM stay. The record of its work in its chat is deleted for good." }),
        el("div", {}, el("button", { className: "danger", textContent: `Delete ${seat.name}`, onclick: deleteAgent(seat) }))));
}
/** The kinds of work that no task is marked for: coding, the place in the team, and what somebody may do. */
const NO_MARK = [1, 2, 3, 6];
/** What the leader is changing: `who` is chosen, `edit` the level of it that is open, `boxes` what a role gets ticked before it is saved. */
const permits = { who: null, edit: null, boxes: null, show: "" };
/** The row that is open on the page of the saved setups. */
const setupRow = { open: null };
const kindOf = (id) => state.work_kinds.find((one) => one.id === Number(id));
const workNames = (works) => state.work_kinds.filter((one) => works.includes(one.id)).map((one) => one.name);
const modelName = (program, model) => plainModel(state.programs[program]?.menu.models.find((one) => one.value === model)?.name ?? model) || "Model not known yet";
/** The role that it was given, also while the board has it in another one. */
const homeRole = (seat) => state.roles.find((r) => r.id === (seat.home_role ?? seat.role_id));
const modelWorks = (program, model) => JSON.parse(state.model_works.find((one) => one.program === program && one.model === model)?.works ?? "{}");
const VALUE = { yes: "Yes", no: "No", first: "First" };
const setWorks = async (input) => { await call("works", input); say("Saved. Whoever it changes is told."); await refresh(); };
/** The release tester gets one kind of task and no other, so there is nothing to tick. */
const testsReleases = (role) => role.id === state.release_role;
const roleDoes = (role) => (testsReleases(role) ? "Tests whole versions" : roleWords(state.work_kinds, role.works));
/** The boxes of a role. */
function roleBoxes(role) {
  if (testsReleases(role)) return el("p", { textContent: "Tests a whole version before you get it, and repairs small faults that it finds. It gets no other tasks." });
  const draft = permits.boxes?.role === role.id ? permits.boxes.works : null, now = draft ?? role.works;
  const kinds = inOrder(role.kind === "coordinator" ? [6] : state.work_kinds.map((one) => one.id).filter((id) => id !== 3));
  const tick = (works) => { permits.boxes = { role: role.id, works }; render(); };
  const save = (works) => act(async () => { await setWorks({ scope: "role", target: String(role.id), works }); permits.boxes = null; permits.edit = null; render(); });
  return el("div", { className: "stack role-boxes" },
    ...kinds.map(kindOf).map((one) => el("div", { className: "row nowrap" },
      el("label", { className: "choice" }, el("input", { type: "checkbox", checked: now.includes(one.id), onchange: (event) => tick(event.target.checked ? [...now, one.id] : now.filter((id) => id !== one.id)) }), one.name),
      one.id < 4 ? null : el("button", { type: "button", className: "tool", title: `What agents with ${one.name} do`, "aria-label": `What agents with ${one.name} do`, onclick: () => boxForm(one) }, icon("pencil")))),
    role.kind === "coordinator" ? null : el("button", { type: "button", className: "link", textContent: "Add checkbox", onclick: () => boxForm(null, (id) => { permits.boxes = { role: role.id, works: [...now, id] }; }) }),
    el("div", { className: "row" },
      draft ? [el("button", { type: "button", className: "main", textContent: "Save", onclick: save(now) }), el("button", { type: "button", textContent: "Cancel", onclick: () => { permits.boxes = null; render(); } })] : null,
      !draft && role.ticked ? el("button", { type: "button", textContent: "Back to default", onclick: save(null) }) : null));
}
/** Another box, or what agents with one are told. */
function boxForm(one, done) {
  const name = el("input", { required: true, maxLength: 40, value: one?.name ?? "", placeholder: "Sound" }), words = el("textarea", { rows: 5, value: one?.text ?? "" });
  const node = form(one ? one.name : "Add checkbox", one ? "Save" : "Add", async () => {
    const { id } = await call("work_save", { id: one?.id, name: one?.builtin ? undefined : name.value.trim(), text: words.value });
    done?.(id);
  }, one?.builtin ? "" : label("Name", name), label("What should agents with this do?", words));
  if (one && !one.builtin) node.querySelector("form > .row:last-child").append(el("button", { type: "button", className: "danger", textContent: "Delete", onclick: act(async () => {
    if (!(await sure(`Delete ${one.name}? It goes away from every role, model and agent.`))) return;
    await call("work_delete", { id: one.id });
    if (permits.boxes) permits.boxes.works = permits.boxes.works.filter((id) => id !== one.id);
    node.close();
    await refresh();
  }) }));
}
/** What makes an exception, for a model or an agent. `works` are those that are there. */
function addException(where, works, plans) {
  const left = inOrder(state.work_kinds.map((one) => one.id).filter((id) => !(id in works) && (plans ? id === 6 : id !== 3)));
  if (!left.length) return null;
  const kind = el("select", { "aria-label": "Kind of work" }, ...left.map((id) => el("option", { value: id, textContent: kindOf(id).name }))), value = el("select", { "aria-label": "Exception" });
  const fill = () => value.replaceChildren(...["yes", "no", ...(canBeFirst(Number(kind.value)) ? ["first"] : [])].map((one) => el("option", { value: one, textContent: VALUE[one] })));
  kind.onchange = fill;
  fill();
  return el("div", { className: "stack" }, el("div", { className: "row" }, kind, value, el("button", { type: "button", textContent: "Add exception", onclick: act(() => setWorks({ ...where, works: { ...works, [kind.value]: value.value } })) })),
    el("p", { className: "muted", textContent: "First: they get such tasks before the others." }));
}
/** What the role, the model and the agent say, one inside the other, and what comes out of it. */
function whyPanel(seat, role, model) {
  const own = seat ? JSON.parse(seat.works ?? "{}") : {}, its = model ? modelWorks(model.program, model.model) : {};
  const result = seat ? seat.works_from : role ? state.work_kinds.map(({ id }) => ({ id, value: role.works.includes(id) ? "yes" : "no", from: "role" })) : [];
  const plans = !!seat && seat.role === "coordinator";
  const why = result.length ? permissionLayers(result, (role ?? homeRole(seat)).works, its, own) : { model: inOrder(Object.keys(its).map(Number)).map((id) => ({ id, value: its[id], by: null })) };
  const names = { role: role?.name, model: model && modelName(model.program, model.model), agent: seat?.name };
  const layer = (level, where, works, inner) => {
    const only = level === "role" && testsReleases(role);
    const open = permits.edit === level && !only, lines = why[level];
    const line = ({ id, value, by }) => el("div", { className: `why-line${by ? " lost" : ""}` }, el("span", { textContent: kindOf(id).name }),
      el("span", {}, el("span", { className: "value", textContent: VALUE[value] }), by ? ` changed by ${names[by]}` : "",
        open && level !== "role" ? el("button", { type: "button", className: "tool", title: "Remove", "aria-label": `Remove the exception for ${kindOf(id).name}`, onclick: act(() => { const rest = { ...works }; delete rest[id]; return setWorks({ ...where, works: rest }); }) }, icon("close")) : null));
    return el("div", { className: "layer" },
      el("div", { className: "row spread nowrap" }, el("strong", { textContent: `${{ role: "Role", model: "Model", agent: "Agent" }[level]}: ${names[level]}` }),
        only ? null : el("button", { type: "button", className: "link", textContent: open ? "Done" : "Change", "aria-label": `${open ? "Done with" : "Change"} ${names[level]}`, onclick: () => { permits.edit = open ? null : level; permits.boxes = null; render(); } })),
      open ? el("p", { className: "muted", textContent: { role: `For everybody with the role ${names.role}`, model: `For every agent on ${names.model}`, agent: `Only for ${names.agent}` }[level] }) : null,
      only || (open && level === "role") ? roleBoxes(role) : lines.length ? lines.map(line) : el("p", { className: "muted", textContent: "No exceptions" }),
      open && level !== "role" ? addException(where, works, plans) : null, inner);
  };
  const agent = seat ? layer("agent", { scope: "agent", target: seat.name }, own) : null;
  const middle = model ? layer("model", { scope: "model", program: model.program, target: model.model }, its, agent) : agent;
  return el("section", { className: "why panel", "aria-label": "Why" },
    el("h2", { textContent: seat ? `Why ${seat.name} does this` : names.role ?? names.model }),
    role ? layer("role", null, null, middle) : middle,
    seat && !(testsReleases(role) && !seat.works) ? el("div", { className: "result" }, el("strong", { textContent: "Result" }), ...why.result.map(({ id, value }) => el("div", { className: "why-line" }, el("span", { textContent: kindOf(id).name }), el("strong", { className: `value ${value}`, textContent: VALUE[value] })))) : null);
}
/** Where an agent differs from its role, and where that was set. */
const exceptionLines = (seat) => differs(seat.works_from, homeRole(seat).works).map((one) => el("span", { className: "differs", textContent: `${exceptionWords(kindOf(one.id).name, one.value)} (set for ${one.from === "agent" ? seat.name : modelName(seat.program, seat.model)})` }));
/** The team as a tree, with every exception in its place. */
function permissionsPage() {
  const show = select("w-show", ["", "own", ...inOrder(state.work_kinds.map((one) => one.id)).map(String)], { "": "Everybody", own: "Only exceptions", ...Object.fromEntries(state.work_kinds.map((one) => [one.id, `Who does: ${one.name}`])) }, permits.show);
  show.onchange = () => { show.dataset.original = permits.show = show.value; render(); };
  const seen = (seat) => !permits.show || (permits.show === "own" ? differs(seat.works_from, homeRole(seat).works).length > 0 : seat.does.includes(Number(permits.show)));
  const used = (one) => state.seats.some((s) => s.program === one.program && s.model === one.model);
  const others = permits.show && permits.show !== "own" ? [] : state.model_works.filter((one) => !used(one));
  const roles = state.roles.map((role) => ({ role, all: state.seats.filter((s) => homeRole(s).id === role.id) })).map((one) => ({ ...one, agents: one.all.filter(seen) })).filter(({ agents }) => !permits.show || agents.length);
  const keys = [...roles.flatMap(({ role, agents }) => [`role ${role.id}`, ...agents.map((s) => `agent ${s.name}`)]), ...others.map((one) => `model ${one.program} ${one.model}`)];
  // Somebody is always chosen, so that the page shows at once what it is about.
  const chosen = keys.includes(permits.who) ? permits.who : keys.find((one) => one.startsWith("agent") && state.seats.find((s) => `agent ${s.name}` === one).role !== "coordinator") ?? keys[0];
  const choose = (key) => () => { Object.assign(permits, { who: key, edit: null, boxes: null }); render(); document.querySelector(".permission-tree [aria-pressed=\"true\"]")?.scrollIntoView({ block: "nearest" }); };
  // On a phone it opens under whoever was chosen.
  const narrow = matchMedia("(max-width: 760px)").matches;
  const node = (key, className, ...words) => [el("button", { type: "button", className, "aria-pressed": String(key === chosen), onclick: choose(key) }, ...words), narrow && key === chosen ? panel() : null];
  const panel = () => {
    const [kind, ...rest] = chosen.split(" ");
    if (kind === "agent") { const seat = state.seats.find((s) => s.name === rest[0]); return whyPanel(seat, homeRole(seat), seat.model ? { program: seat.program, model: seat.model } : null); }
    return kind === "role" ? whyPanel(null, state.roles.find((r) => String(r.id) === rest[0]), null) : whyPanel(null, null, { program: rest[0], model: rest.slice(1).join(" ") });
  };
  return [heading("Permissions", "An agent does what its role says. An exception for its model changes that, and one for the agent goes before both", show),
    el("div", { className: "body agent permissions", "data-scroll": "setup" },
      el("div", { className: "permission-tree" },
        ...roles.map(({ role, all, agents }) => el("div", {},
          node(`role ${role.id}`, "of-team", el("strong", { textContent: role.name }), el("span", { className: "muted", textContent: roleDoes(role) })),
          el("div", { className: "of-role" }, ...agents.map((seat) => node(`agent ${seat.name}`, "", el("span", {}, el("strong", { textContent: seat.name }), " ", el("span", { className: "muted", textContent: modelName(seat.program, seat.model) })), ...exceptionLines(seat))),
            all.length ? null : el("p", { className: "muted", textContent: "Nobody has this role" })))),
        others.length ? el("div", {}, el("p", { className: "muted", textContent: "Models with exceptions that no agent uses now" }), ...others.map((one) => node(`model ${one.program} ${one.model}`, "", el("strong", { textContent: modelName(one.program, one.model) })))) : null,
        keys.length ? null : el("p", { className: "muted", textContent: permits.show === "own" ? "No exceptions. Everybody does what their role says." : "Nobody does this." })),
      chosen && !narrow ? panel() : null)];
}
/** Opens that page at an agent or a role. */
const permissionsOf = (who, edit = null) => () => { Object.assign(permits, { who, edit, boxes: null, show: "" }); return setupPage("work")(); };
/** What an agent does, on its own page. */
const useField = (seat) => el("div", { className: "stack does" }, el("strong", { textContent: "Does" }), el("span", { textContent: roleDoes(homeRole(seat)) }), ...exceptionLines(seat),
  el("button", { type: "button", className: "link", textContent: "Permissions", onclick: permissionsOf(`agent ${seat.name}`) }));

// ---- saved setups of the team ----

const FIELDS = { role: "Role", team: "Team", reports_to: "Reports to", duty: "Duty", program: "Program", model: "Model", thinking: "Effort", works: "Permissions" };
/** One side of a change, in words. */
function setupValue({ scope, field }, value) {
  if (field === "team") return teamOf(value)?.name ?? "The usual team";
  if (value === null) return field === "reports_to" ? "You" : field === "works" ? (scope === "role" ? "Default" : "No exceptions") : scope === "role" ? "As the agent starts" : "As its role";
  const menus = Object.values(state.programs).map((p) => p.menu);
  const named = (all) => all.find((one) => one.value === value)?.name ?? value;
  return { role: () => state.roles.find((r) => r.id === value)?.name ?? "", reports_to: () => value, duty: () => (value === "on" ? "On" : "Off"), program: () => state.programs[value]?.name ?? value,
    model: () => plainModel(named(menus.flatMap((m) => m.models))), thinking: () => named(menus.flatMap((m) => Object.values(m.levels).flat())), works: () => (Array.isArray(value) ? workNames(value).join(", ") : Object.entries(value).filter(([id]) => kindOf(id)).map(([id, one]) => exceptionWords(kindOf(id).name, one)).join(", ")) }[field]();
}
/** What a setup changes, under the name of whoever it is about. */
function setupChanges(one) {
  const about = new Map();
  for (const change of one.changes) {
    const who = change.scope === "agent" ? change.who : change.scope === "role" ? `Role ${state.roles.find((r) => String(r.id) === change.who)?.name ?? ""}` : `Model ${setupValue({ field: "model" }, change.who)}`;
    about.set(who, [...(about.get(who) ?? []), change]);
  }
  const others = [one.joined.length ? `${one.joined.join(", ")} joined later and ${one.joined.length === 1 ? "stays as it is" : "stay as they are"}.` : "", one.gone.length ? `${one.gone.join(", ")} left the team.` : ""].filter(Boolean).join(" ");
  return el("div", { className: "stack setup-changes" }, about.size ? el("dl", {}, ...[...about].flatMap(([who, all]) => [el("dt", { textContent: who }),
    el("dd", {}, ...all.map((c) => el("div", {}, el("span", { className: "muted", textContent: `${FIELDS[c.field]} ` }), `${setupValue(c, c.from)} \u2192 `, el("strong", { textContent: setupValue(c, c.to) }))))])) : el("p", { className: "muted", textContent: "The team is like this now." }),
    others ? el("p", { className: "muted", textContent: others }) : null);
}
function switchSetup(one) {
  const anew = one.changes.filter((c) => c.scope === "agent" && c.field === "program").map((c) => c.who);
  form(`Switch to ${one.name}?`, "Switch", async () => {
    const { waits } = await call("lineup_use", { id: one.id });
    say(`Switched to ${one.name}.${waits.length ? ` ${waits.join(", ")} ${waits.length === 1 ? "changes" : "change"} program when the turn is over.` : ""}`);
  }, setupChanges(one), el("p", { className: "muted", textContent: `Nobody is interrupted.${anew.length ? ` ${anew.join(", ")} ${anew.length === 1 ? "begins a new conversation" : "begin new conversations"} from the last save, on the other program.` : ""}` }));
}
function saveSetup(one) {
  const name = el("input", { required: true, maxLength: 40, value: one?.name ?? "", placeholder: "Quick fixes" });
  form(one ? "Rename" : "Save this setup", one ? "Rename" : "Save", () => call("lineup_save", { id: one?.id, name: name.value.trim() }), label("Name", name),
    one ? "" : el("p", { className: "muted", textContent: "It keeps what every agent, role and model has now: role, boss, permissions, program, model, effort and duty." }));
}
const teamOf = (id) => state.teams?.find((t) => t.id === id);
/** Makes a team, or changes one: who is in it, who coordinates it, and which projects are its own. */
function teamForm(old) {
  const name = el("input", { required: true, maxLength: 40, value: old?.name ?? "", placeholder: "Mistral" });
  const inside = (s) => Boolean(old) && s.team_id === old.id;
  const boxes = new Map(state.seats.map((s) => [s.name, el("input", { type: "checkbox", checked: inside(s) })]));
  const boss = select("t-boss", [], {}, "");
  const wanted = state.seats.find((s) => inside(s) && s.role === "coordinator" && !s.reports_to)?.name;
  const draw = () => {
    const before = boss.value || wanted;
    const chosen = state.seats.filter((s) => boxes.get(s.name).checked);
    boss.replaceChildren(...(chosen.length ? [] : [el("option", { value: "", textContent: "Tick its agents first" })]), ...chosen.map((s) => el("option", { value: s.name, textContent: s.role === "coordinator" ? `${s.name}, a coordinator already` : s.name })));
    boss.value = (chosen.find((s) => s.name === before) ?? chosen.find((s) => s.role === "coordinator") ?? chosen[0])?.name ?? "";
  };
  for (const box of boxes.values()) box.onchange = draw;
  draw();
  const kinds = [...new Set(state.seats.map((s) => s.program))];
  const agents = el("div", { className: "stack" }, ...kinds.map((kind) => {
    const these = state.seats.filter((s) => s.program === kind);
    return el("div", { className: "stack team-kind" }, el("div", { className: "row spread" }, el("strong", { textContent: state.programs[kind]?.name ?? kind }),
      el("button", { type: "button", className: "link", textContent: "All", ariaLabel: `All agents on ${state.programs[kind]?.name ?? kind}`, onclick: () => {
        const all = these.every((s) => boxes.get(s.name).checked);
        for (const s of these) boxes.get(s.name).checked = !all;
        draw();
      } })),
    el("div", { className: "choices" }, ...these.map((s) => el("label", { className: "choice" }, boxes.get(s.name), el("span", {}, s.name, s.team_id && !inside(s) ? el("span", { className: "muted", textContent: `, now in ${teamOf(s.team_id)?.name}` }) : null)))));
  }));
  const open = state.projects.filter((p) => !p.closed);
  const projects = choices(open.map((p) => [p.id, p.team && p.team !== old?.id ? `${p.name}, now of ${teamOf(p.team)?.name}` : p.name]), open.filter((p) => old && p.team === old.id).map((p) => p.id));
  form(old ? `Change ${old.name}` : "New team", old ? "Save" : "Make the team", async () => {
    await call("team_save", { ...(old ? { id: old.id } : {}), name: name.value, agents: state.seats.filter((s) => boxes.get(s.name).checked).map((s) => s.name), coordinator: boss.value, projects: projects.value() });
    say("Saved. Who has a task or review finishes it first.");
  }, label("Name", name),
  el("fieldset", { className: "stack plain" }, el("legend", { textContent: "Agents" }), agents),
  label("Coordinator", boss, "It plans and hands out the work, and writes no code. Somebody else in the team has to code."),
  el("fieldset", { className: "stack plain" }, el("legend", { textContent: "Projects" }), open.length ? projects.node : el("p", { className: "muted", textContent: "There is no project yet." }), el("p", { className: "muted", textContent: "Only this team works on them." })));
}
function teamsPage() {
  const card = (one) => {
    const [who, what] = [state.seats.filter((s) => (s.team_id ?? null) === (one?.id ?? null)), state.projects.filter((p) => !p.closed && (p.team ?? null) === (one?.id ?? null))];
    const bosses = who.filter((s) => s.role === "coordinator" && !s.reports_to).map((s) => s.name);
    const others = who.filter((s) => !bosses.includes(s.name)).map((s) => s.name);
    return el("section", { className: "stack" },
      el("div", { className: "row spread" }, el("h2", { textContent: one?.name ?? "The usual team" }), one ? el("div", { className: "row" },
        el("button", { type: "button", textContent: "Change", ariaLabel: `Change ${one.name}`, onclick: () => teamForm(one) }),
        el("button", { type: "button", className: "plain", textContent: "Delete", ariaLabel: `Delete ${one.name}`, onclick: act(async () => {
          if (!(await sure(`Delete the team ${one.name}? Its agents and projects go to the usual team. Who only coordinated this team gets its own role back.`))) return;
          await call("team_delete", { id: one.id });
          await refresh();
        }) })) : null),
      one?.lacks ? el("p", { className: "notice ask", textContent: `It cannot work now: it lacks ${one.lacks}.` }) : null,
      el("dl", { className: "facts" }, el("dt", { textContent: "Coordinator" }), el("dd", { textContent: bosses.join(", ") || "Nobody" }),
        el("dt", { textContent: "Agents" }), el("dd", { textContent: others.join(", ") || "Nobody" }),
        el("dt", { textContent: "Projects" }), el("dd", { textContent: what.map((p) => p.name).join(", ") || "None" })));
  };
  return [heading("Teams", "Which agents work on which projects", el("button", { className: "main", textContent: "New team", onclick: () => teamForm() })),
    el("div", { className: "body stack rules", "data-scroll": "setup" },
      el("p", { className: "muted", textContent: "A team has its own agents and its own projects. Its work, questions and reviews stay inside it, and the board never lends it an agent of another team. Everyone else is in the usual team." }),
      ...state.teams.map(card), card(null))];
}
function lineupsPage() {
  const waits = state.seats.filter((s) => s.next);
  return [heading("Saved setups", "Switch the whole team at once", el("button", { type: "button", className: "main", textContent: "Save this setup", onclick: () => saveSetup() })),
    el("div", { className: "body stack agent works", "data-scroll": "setup" },
      waits.length ? el("p", { className: "notice", textContent: `${waits.map((s) => `${s.name} changes to ${state.programs[JSON.parse(s.next).program].name}`).join(", ")} when the turn is over.` }) : null,
      state.lineups.length ? null : empty("No saved setups", "Arrange the team as you like it, then save it here under a name. Later you switch back to it at once."),
      ...state.lineups.map((one) => {
        const key = `setup ${one.id}`, open = setupRow.open === key, same = !one.changes.length;
        return el("div", { className: "work-row" },
          el("div", { className: "row nowrap" },
            el("button", { type: "button", className: "work-head", ariaExpanded: String(open), onclick: () => { setupRow.open = open ? null : key; render(); } }, el("strong", { textContent: one.name }),
              same ? el("span", { className: "tag good", textContent: "In use" }) : el("span", { className: "what", textContent: `${one.changes.length} ${one.changes.length === 1 ? "change" : "changes"}` })),
            same ? null : el("button", { type: "button", textContent: "Switch", onclick: () => switchSetup(one) })),
          open ? el("div", { className: "stack" }, setupChanges(one), el("div", { className: "row" },
            same ? null : el("button", { type: "button", textContent: "Replace with the team now", onclick: act(async () => {
              if (!(await sure(`Replace ${one.name}? It then holds the team as it is now.`))) return;
              await call("lineup_save", { id: one.id, now: true });
              await refresh();
            }) }),
            el("button", { type: "button", textContent: "Rename", onclick: () => saveSetup(one) }),
            el("button", { type: "button", className: "danger", textContent: "Delete", onclick: act(async () => {
              if (!(await sure(`Delete ${one.name}? The team stays as it is.`))) return;
              await call("lineup_delete", { id: one.id });
              await refresh();
            }) }))) : null);
      }))];
}
const dutyRun = (seat) => act(async () => { await call("duty", { seat: seat.name, duty: seat.duty === "on" ? "off" : "on" }); await refresh(); });
function nameForm(seat) {
  const name = field("input", `m-name-${seat.name}`, seat.name, { required: true, maxLength: 31, spellcheck: false });
  return el("form", { className: "stack", onsubmit: act(async () => {
    const wanted = name.value.trim().toLowerCase();
    if (wanted === seat.name) return;
    if (seat.agent?.state === "busy" && !(await sure(`Rename ${seat.name}? This interrupts its work.`))) return;
    const { seat: to } = await call("seat_rename", { name: seat.name, to: wanted });
    name.dataset.original = name.value;
    if (chat.place === directPlace(seat.name)) chat.place = directPlace(to);
    if (board.who === seat.name) board.who = to;
    if (files.path?.startsWith(`agents/${seat.name}/`)) Object.assign(files, { path: files.path.replace(seat.name, to), open: null });
    say(`${seat.name} is now called ${to}.`);
    await refresh();
  }) }, label("Name", el("span", { className: "row nowrap" }, name, el("button", { textContent: "Rename" })), "Small letters, digits and hyphens"));
}
function placeForm(seat) {
  const free = freeVms();
  const join = joins(seat), to = nextPlace(seat);
  const names = ["", ...(seat.vm ? [seat.vm] : []), ...free.map((vm) => vm.name), ...Object.keys(join)];
  const place = select(`m-vm-${seat.name}`, names, { "": "No VM", ...vmTitles(), ...join }, seat.vm ?? "");
  return el("form", { className: "stack", onsubmit: act(async () => {
    if (place.value === (seat.vm ?? "")) return;
    if (place.value.startsWith("with:")) {
      const vm = state.vms.find((one) => one.name === place.value.slice(5)), program = state.programs[seat.program];
      if (seat.vm && !(await sure(`Move ${seat.name} in with ${vm.seat}? It finishes its turn first, and what it began is pushed to GitHub. Then a new conversation begins from the last save. Both share the ${vm.memory} GB of memory there. ${vmTitle(seat.vm)} stays, with its other files.${program.ways?.length ? ` It stops there until you sign in to ${program.name}.` : ""}`))) return;
      return settleIn(seat.name, place.value);
    }
    if (!place.value && !(await sure(`Take ${seat.name} out of ${vmTitle(seat.vm)}? It stops, and stays on your team. The VM stays too.`))) return;
    if (place.value && seat.vm && seat.last_seen && !(await sure(`Move ${seat.name} to ${vmTitle(place.value)}? A new conversation will begin from the last save. Files that it did not push to GitHub stay in the old VM.`))) return;
    place.dataset.original = place.value;
    await moveIn(seat, place.value);
  }) }, label("Runs in", el("span", { className: "row nowrap" }, place, names.length > 1 ? el("button", { textContent: "Change" }) : null), free.length || Object.keys(join).length ? "" : "No other VM is free."),
    to ? el("p", { className: "muted" }, `Moves to ${vmTitle(to.vm)} when its turn is over. ${to.why ? `It waits: ${to.why} ` : ""}`, el("button", { type: "button", className: "link", textContent: "Cancel", onclick: act(async () => { await call("seat_vm", { seat: seat.name, vm: seat.vm }); await refresh(); }) })) : null);
}
function setupSide() {
  const page = (id, title, more) => item(title, team.page === id, setupPage(id), more);
  return list("setup-list", [],
    group("You", [page("you", "Your profile")]),
    group("For everyone", [page("project", "About the team"), ...(state.code_rule ? [page("team rules", "How the team works")] : []), page("rules", "Rules"), page("packages", "Packages to install"), page("tools", "Tools", { after: [...(state.mcp ?? []), ...(state.setups ?? [])].some((s) => s.vms.some((v) => v.state === "failed")) ? el("span", { className: "count hot", textContent: "!" }) : state.mcp?.some((s) => s.newer) ? el("span", { className: "count", title: "A newer version is there", textContent: "\u2191" }) : null })]),
    group("Roles", [page("work", "Permissions"), ...(state.teams ? [page("teams", "Teams", { after: state.teams.some((t) => t.lacks) ? el("span", { className: "count hot", textContent: "!" }) : null })] : []), page("lineups", "Saved setups"), ...state.roles.map((r) => page(`role ${r.id}`, r.name, { after: r.stays ? el("span", { className: "muted", textContent: r.changed ? "changed" : "built in" }) : null }))], ["New role", () => newRole()]),
    group("Access", [page("programs", "Agent programs", { after: count(state.seats.filter((s) => s.access.state === "out").length, true) }), page("keys", "Keys")]),
    group("This board", [state.remote ? page("devices", "Phone and other PCs") : null, page("version", "Version", { after: state.release?.newer.length ? el("span", { className: "count", title: "A newer version is there", textContent: "\u2191" }) : null })]));
}
const coordinators = () => state.seats.filter((s) => s.role === "coordinator").map((s) => s.name);
const bossField = (id, seat) => {
  const options = coordinators().filter((n) => n !== seat?.name && (!seat || (state.seats.find((s) => s.name === n).team_id ?? null) === (seat.team_id ?? null)));
  if (!seat) return select(id, ["", ...options], { "": "You, the leader" }, options[0] ?? "");
  // With one coordinator on top, everyone without another boss belongs to it, so "you" is no choice then.
  const boss = tree().find((t) => t.seat.name === seat.name)?.boss ?? "";
  return select(id, boss && state.seats.filter((s) => s.role === "coordinator" && !s.reports_to && (s.team_id ?? null) === (seat.team_id ?? null)).length === 1 && seat.role !== "coordinator" ? options : ["", ...options], { "": "You, the leader" }, boss);
};
const roleField = (id, chosen) => select(id, state.roles.map((r) => String(r.id)), Object.fromEntries(state.roles.map((r) => [r.id, r.name])), String(chosen));
function addMember(first = false, vm = "") {
  const name = el("input", { required: true, maxLength: 31, placeholder: "alex" });
  if (first) name.value = "coordinator";
  const boss = bossField("s-boss");
  const free = freeVms().map((vm) => vm.name);
  const place = select("s-vm", [...free, ...(state.vm_helper ? ["+"] : []), ...Object.keys(joins()), ""], { "+": "A new VM", "": "No VM yet", ...vmTitles(), ...joins() }, vm || free[0] || (state.vm_helper ? "+" : ""));
  const role = state.roles.find((r) => r.builtin && r.kind === (first ? "coordinator" : "dev"));
  const program = select("s-program", Object.keys(state.programs), programNames(), role.program);
  // Each program has its own models.
  let picks = [];
  const choose = el("div", { className: "keys" });
  const showPicks = () => {
    picks = defaultPicks({}, "s", Object.keys(roleChoices(role, program.value)).length ? "As its role has it" : "As the agent starts", program.value);
    choose.replaceChildren(...(picks.length ? [label("Model", picks[0]), label("Effort", picks[1])] : []));
  };
  program.onchange = showPicks;
  showPicks();
  form(first ? "Add the coordinator" : "Add an agent", "Add", async () => {
    const { seat } = await call("seat", { name: name.value.trim(), role: first ? "coordinator" : "dev", reports_to: boss.value, program: program.value, choices: picks.length ? { model: picks[0].value, thinking: picks[1].value } : {} });
    await openPlace(directPlace(seat))();
    if (place.value === "+" || place.value.startsWith("with:")) settleIn(seat, place.value);
    else if (place.value) await call("seat_vm", { seat, vm: place.value });
  },
    el("p", { className: "muted", textContent: first ? "It takes on the other agents and gives them their roles." : "It starts as a developer. The coordinator changes its role as the work needs. You can too, on its page." }),
    label("Name", name), label("Reports to", boss),
    label("Program", program), choose,
    label("Runs in", place, "It starts there by itself. A new VM takes some minutes."));
}
function newRole(from = state.roles[0].id) {
  const name = el("input", { required: true, maxLength: 40, placeholder: "Team coord" });
  const source = roleField("r-from", from);
  const may = el("p", { className: "muted" });
  const explain = () => { may.textContent = `${MAY[state.roles.find((r) => String(r.id) === source.value).kind]}.`; };
  source.onchange = explain;
  explain();
  form("New role", "Create role", async () => {
    const role = await call("role_copy", { name: name.value, from: source.value });
    await setupPage(`role ${role.id}`)();
  }, label("Name", name), label("Copy from", source, "You can change the text next. The role may do the same as the one you copy."), may);
}
const plainModel = (name) => name.replace(/ \((Preview|Mistral Hosted)\)$/, "");
/** The model and effort of a role, or of an agent that is not there yet. The model decides which efforts there are. */
function defaultPicks(role, prefix = "r", none = "As the agent starts", program = role.program ?? "vibe") {
  const { models, levels } = state.programs[program].menu;
  if (!models.length) return [];
  const every = [...new Map(Object.values(levels).flat().map((v) => [v.value, v])).values()];
  const pick = (id, list, chosen) => {
    // A choice that no agent offers any more stays visible.
    const all = chosen && !list.some((v) => v.value === chosen) ? [...list, { value: chosen, name: chosen }] : list;
    return select(id, ["", ...all.map((v) => v.value)], { "": none, ...Object.fromEntries(all.map((v) => [v.value, plainModel(v.name)])) }, chosen ?? "");
  };
  const model = pick(`${prefix}-model`, models, role.choices?.model);
  const efforts = (of) => levels[of] ?? every;
  const level = pick(`${prefix}-thinking`, efforts($(`${prefix}-model`)?.value ?? model.value), role.choices?.thinking);
  model.onchange = () => {
    const now = level.value;
    level.replaceChildren(...pick(`${prefix}-thinking`, efforts(model.value), "").children);
    level.value = efforts(model.value).some((v) => v.value === now) ? now : "";
  };
  return [model, level];
}
/** The rules for every project, and which projects have another choice. */
function teamRulesPage() {
  return [heading("How the team works", "For every project, unless it has its own choice"),
    el("div", { className: "body stack rules", "data-scroll": "setup" }, ...TEAM_RULES.filter((rule) => state[rule.key]).map((rule) => {
      const choice = select(`every-${rule.key}`, Object.keys(rule.choices), rule.choices, state[rule.key]);
      choice.onchange = act(async () => { await call(rule.key, { may: choice.value }); say("Saved."); await refresh(); });
      const others = state.projects.filter((p) => !p.closed && p[rule.key] && p[rule.key] !== state[rule.key]);
      return el("section", { className: "stack" }, label(rule.title, choice),
        others.length ? el("ul", { className: "muted" }, ...others.map((p) => el("li", {}, "Different in ", el("button", { type: "button", className: "link", textContent: p.name, onclick: show(p.id, true) }), `: ${rule.choices[p[rule.key]]}`))) : el("p", { className: "muted", textContent: "The same in all projects." }),
        el("details", {}, el("summary", { textContent: "What this means" }), ...rule.hints.map((hint) => el("p", { className: "muted", textContent: hint }))));
    }), careSection())];
}
function careSection() {
  if (!state.care) return null;
  const others = state.projects.filter((p) => !p.closed && CARE_RULES.some((rule) => p[rule.key] && p[rule.key] !== state.care[rule.key]));
  return el("section", { className: "stack" }, ...careChoices("every-care", state.care, null, act(async (chosen) => { await call("care", chosen); say("Saved. It counts from the next task or review."); await refresh(); })),
    others.length ? el("ul", { className: "muted" }, ...others.map((p) => el("li", {}, "Different in ", el("button", { type: "button", className: "link", textContent: p.name, onclick: show(p.id, true) }), `: ${careWords({ ...state.care, ...Object.fromEntries(CARE_RULES.filter((rule) => p[rule.key]).map((rule) => [rule.key, p[rule.key]])) })}`))) : el("p", { className: "muted", textContent: "The same in all projects." }),
    el("details", {}, el("summary", { textContent: "What this means" }), el("p", { className: "muted", textContent: "Quick finds the obvious and goes on. Thorough finds more, takes longer and uses more of your plans. Each choice fills in the parts, and you can change any of them." })));
}
/** The same rules in a project, each with where its choice comes from. */
function projectRules(project) {
  const rules = TEAM_RULES.filter((rule) => state[rule.key]);
  if (!rules.length) return null;
  return el("fieldset", { className: "stack plain" }, el("h2", { textContent: "How the team works here" }), ...rules.map((rule) => {
    const every = rule.choices[state[rule.key]];
    const choice = select(rule.field, ["", ...Object.keys(rule.choices)], { "": `As in every project: ${every}`, ...rule.choices }, project?.[rule.key] ?? "");
    const from = el("p", { className: "muted" });
    const tell = () => { from.textContent = choice.value ? `Only in this project. In every project: ${every}` : ""; from.hidden = !choice.value; };
    choice.onchange = tell;
    tell();
    return el("div", { className: "stack rule" }, label(rule.title, choice), from);
  }), ...(state.care ? careChoices("j-care", project ?? {}, state.care) : []), el("p", { className: "muted" }, "What each of them means stands in ", el("button", { type: "button", className: "link", textContent: "Settings, How the team works", onclick: setupPage("team rules") }), "."));
}
/** The model and effort of a role for members on this program. */
const roleChoices = (role, program) => (program === role.program ? role.choices : role.others[program]) ?? {};
function rolePage(role) {
  const tests = testsReleases(role);
  const users = state.seats.filter((s) => s.role_id === role.id).map((s) => s.name);
  // The one that is chosen on the page now, also before it is saved.
  const chosen = $(`r-program-${role.id}`)?.value ?? role.program;
  const program = select(`r-program-${role.id}`, Object.keys(state.programs), programNames(), role.program);
  program.onchange = () => render();
  // One choice for each program, because each has its own models.
  const models = Object.keys(state.programs).map((id) => [id, ...defaultPicks({ choices: roleChoices(role, id) }, `r-${id}`, "Default", id)]);
  const picks = models.filter(([, model]) => model);
  const save = act(async () => {
    await call("role_edit", { id: role.id, text: $("r-text").value, program: program.value, models: Object.fromEntries(picks.map(([id, model, level]) => [id, { model: model.value, thinking: level.value }])), ...(role.stays ? {} : { name: $("r-name").value }) });
    for (const id of ["r-text", "r-name", program.id, ...picks.flatMap(([, model, level]) => [model.id, level.id])]) if ($(id)) $(id).dataset.original = $(id).value;
    say("Saved. Members with this role are told.");
    await refresh();
  });
  return [heading(role.name, `${MAY[role.kind]}. ${users.length ? `Used by ${users.join(", ")}` : "Nobody has this role yet"}.`),
    el("form", { className: "body editor", onsubmit: save },
      role.stays ? null : label("Name", field("input", "r-name", role.name, { required: true, maxLength: 40 })),
      field("textarea", "r-text", role.text, { "aria-label": "Instructions", required: true, className: "words" }),
      el("div", { className: "stack does" }, el("strong", { textContent: "Does" }), roleBoxes(role), tests ? null : el("button", { type: "button", className: "link", textContent: "Permissions", onclick: permissionsOf(`role ${role.id}`) })),
      el("div", { className: "keys" }, label("Usual program", program, "For new agents with this role.")),
      el("div", { className: "stack" }, el("strong", { textContent: "Usual models" }),
        ...models.map(([id, model, level]) => (model ? el("div", { className: "keys" }, label(state.programs[id].name, model), label("Effort", level))
          : el("p", { className: "muted", textContent: `${state.programs[id].name}: its models show here once an agent has started on it.` })))),
      el("p", { className: "muted", textContent: tests ? "An agent uses this for the test, also when it has a model of its own. With Default it keeps the one it has." : "For every member with this role that has no choice of its own. Default is what its program starts with. It counts from their next turn." }),
      tests ? el("div", { className: "stack" }, el("strong", { textContent: "Who may test" }), ...Object.keys(state.programs).map((id) => el("label", { className: "check" }, el("input", { type: "checkbox", checked: state.release_programs.includes(id), onchange: act(async ({ target }) => {
        const testers = target.checked ? [...state.release_programs, id] : state.release_programs.filter((one) => one !== id);
        target.checked = !target.checked;
        await call("role_edit", { id: role.id, testers });
        say("Saved.");
        await refresh();
      }) }), `Agents on ${state.programs[id].name}`))) : null,
      el("div", { className: "keys" }, keyChoice("role", role.id, "github"), chosen === "vibe" ? keyChoice("role", role.id, "mistral") : null),
      el("p", { className: "muted", textContent: "{name}, {boss} and {team} are filled in for each member. {base} stands for the built-in text." }),
      el("div", { className: "row" }, el("button", { className: "main", textContent: "Save" }),
        el("button", { type: "button", textContent: "Copy to a new role", onclick: () => newRole(role.id) }),
        role.changed ? el("button", { type: "button", textContent: "Restore default", onclick: act(async () => {
          if (!(await sure(`Replace your text for ${role.name} with the built-in one?`))) return;
          await call("role_edit", { id: role.id, restore: true });
          clear("r-text");
          await refresh();
        }) }) : null,
        role.stays ? null : el("button", { type: "button", className: "plain", textContent: "Delete", onclick: act(async () => {
          if (!(await sure(`Delete the role ${role.name}?`))) return;
          await call("role_delete", { id: role.id });
          team.page = "project";
          await refresh();
        }) })))];
}
const programWords = (install) => { const { program, version, repo } = JSON.parse(install); return `${program} ${version} from github.com/${repo}`; };
/** Instructions in plain words that every agent follows once, in its own VM. */
function instructionsForm(old) {
  const name = el("input", { required: true, maxLength: 60, value: old?.name ?? "", placeholder: "Screen recorder" });
  const text = el("textarea", { required: true, rows: 12, value: old?.text ?? "", placeholder: "1. Install ... from ...\n2. Check that it works: ...\n3. ..." });
  const rule = el("textarea", { rows: 2, value: old?.rule ?? "", placeholder: "To record the screen, use ..." });
  form(old ? `Edit ${old.name}` : "Add instructions", old ? "Save" : "Add", async () => {
    await call("setup_save", { ...(old ? { id: old.id } : {}), name: name.value, text: text.value, rule: rule.value });
    say("Saved. One agent does it first, as soon as it has nothing to do. When it works, the others follow.");
  }, label("Name", name), label("Instructions", text, "Every agent follows them once in its own VM, and so does every new one. Nobody is there to answer questions, so say everything it needs."),
  label("When should agents use it?", rule, "Goes into their instructions afterwards."));
}
/** Adds or changes an MCP server. One box takes whatever the page of the server offers, and fills in the rest. */
function mcpForm(old) {
  const input = (value, more) => el("input", { value: value ?? "", spellcheck: false, ...more });
  const area = (value, rows, more) => el("textarea", { value: value ?? "", rows, spellcheck: false, ...more });
  const name = input(old?.name, { required: Boolean(old), maxLength: 40, pattern: "[a-z0-9_\\-]+", title: "Small letters, digits, - and _" });
  const run = input(old?.run, { required: Boolean(old), placeholder: "npx -y some-server@1.2.0, or https://..." });
  const env = area(old?.names.map((n) => `${n}=`).join("\n"), 2, { placeholder: "API_KEY=..." });
  let install = old?.install ?? "";
  const program = el("p", { className: "muted" });
  // freeCG has a command that tells Vibe how to call it.
  const vibe = el("input", { type: "checkbox" });
  const forVibe = el("div", { className: "stack" }, el("label", { className: "choice" }, vibe, "Set it up for Mistral Vibe"),
    el("p", { className: "muted", textContent: "Without it, agents on Vibe hardly use freeCG. Works with versions after 3.0.2." }));
  const isFreecg = () => Boolean(install) && JSON.parse(install).repo === "getfreecg/freeCG";
  const showProgram = () => { program.textContent = install ? `Every VM installs ${programWords(install)} first.` : ""; program.hidden = !install; forVibe.hidden = !isFreecg(); vibe.checked = !isFreecg() || JSON.parse(install).vibe !== false; };
  const rule = area(old?.rule, 2, { placeholder: "To find or read code, ask it before you open files." });
  const rest = el("div", { className: "stack", hidden: !old }, label("Name", name), label("Command or address", run),
    label("When should agents use it?", rule, "Goes into their instructions. Without it, some agents hardly use a new server."),
    label("Keys", env, old?.names.length ? "Leave a value empty to keep it as it is." : "Only when it needs any, one per line. They are encrypted, but agents can read them."), forVibe, program);
  const told = el("p", { className: "muted", role: "status" });
  const box = area("", 3, { placeholder: '{"mcpServers": {...}}\nhttps://github.com/...\nnpx -y some-server' });
  showProgram();
  let turn = 0;
  // A field that nobody sees must not hold up the form.
  const open = () => { rest.hidden = false; own.hidden = true; name.required = run.required = true; };
  const fill = async () => {
    const mine = ++turn;
    if (!box.value.trim()) return;
    told.textContent = "Reading it...";
    try {
      const found = await call("mcp_read", { text: box.value });
      if (mine !== turn) return;
      name.value = found.name; run.value = found.run; install = found.install; showProgram(); rule.value = found.rule;
      env.value = Object.entries(found.env).map(([key, value]) => `${key}=${value}`).join("\n");
      told.textContent = "Filled in below. Look it over, then press Add.";
      open();
    } catch (error) { if (mine === turn) told.textContent = error.message; }
  };
  let timer;
  box.oninput = () => { clearTimeout(timer); timer = setTimeout(fill, 500); };
  const own = el("button", { type: "button", className: "link", textContent: "Fill it in myself", onclick: () => { open(); name.focus(); } });
  form(old ? `Edit ${old.name}` : "Add an MCP server", old ? "Save" : "Add", async () => {
    if (rest.hidden) throw new Error(box.value.trim() ? "It is not filled in yet." : "Paste something first, or fill it in yourself.");
    if (isFreecg()) install = JSON.stringify({ ...JSON.parse(install), vibe: vibe.checked });
    await call("mcp_save", { ...(old ? { id: old.id } : {}), name: name.value, run: run.value, env: env.value, install, rule: rule.value });
    say("Saved. Every VM tries it now, and its agent gets it when it works.");
  }, ...(old ? [] : [label("Paste a link, its settings or its command", box, "From GitHub or the page of the server, as it stands there for any agent."), told, own]), rest);
  (old ? name : box).focus();
}
const TOOL_WORDS = { waits: "Not yet", asked: "Doing it now", busy: "Trying it now", ready: "Done", done: "Done", failed: "Failed" };
function toolsPage() {
  const seen = (s, kind) => {
    const of = (...states) => s.vms.filter((v) => states.includes(v.state));
    const [ready, failed, busy] = [of("ready", "done"), of("failed"), of("asked", "busy")];
    const everyone = ready.length === s.vms.length;
    const [look, word] = failed.length ? ["bad", "Needs you"] : everyone ? ["good", "Every agent has it"] : [busy.length ? "wait" : "", `${ready.length} of ${s.vms.length} agents`];
    const why = Map.groupBy(failed, (v) => v.note);
    const all = kind === "mcp" ? "mcp" : "setup";
    const about = kind === "mcp" ? ["MCP server", ...(s.install ? [programWords(s.install)] : []), ...new Set(ready.map((v) => v.note))].join(" \u00B7 ") : "Instructions";
    return el("section", { className: "panel stack tool-card" },
      el("div", { className: "row spread nowrap" }, el("h2", { textContent: s.name }), el("span", { className: `status ${look}` }, look === "wait" ? el("span", { className: "spinner" }) : null, word)),
      el("p", { className: "muted", textContent: about }),
      kind === "mcp" ? el("code", { className: "cut", textContent: s.run, title: s.run }) : el("div", { className: "wish", "data-scroll": `wish-${s.id}` }, formatted(s.text)),
      ...[...why].map(([note, who]) => el("p", { className: "problem" }, el("strong", { textContent: who.length === s.vms.length ? "Everyone: " : `${who.map((v) => you(v.seat)).join(", ")}: ` }), note)),
      everyone ? null : el("div", { className: "row" }, ...[...failed, ...busy, ...ready, ...of("waits")].map((v) => el("span", { className: `with ${v.state}`, title: `${you(v.seat)}: ${TOOL_WORDS[v.state]}`, role: "img", ariaLabel: `${you(v.seat)}: ${TOOL_WORDS[v.state]}` }, avatar(v.seat),
        busy.includes(v) ? el("span", { className: "spinner" }) : v.state === "waits" ? null : el("span", { className: "badge", textContent: failed.includes(v) ? "!" : "\u2713" })))),
      el("div", { className: "row" },
        failed.length ? el("button", { className: "main", textContent: "Try again", onclick: act(async () => { await call(`${all}_retry`, { id: s.id }); await refresh(); }) }) : null,
        s.newer ? el("button", { className: failed.length ? "" : "main", textContent: `Update to ${s.newer}`, onclick: act(async () => { await call("mcp_update", { id: s.id }); say(`Every VM installs ${s.name} ${s.newer} now.`); await refresh(); }) }) : null,
        el("button", { textContent: "Edit", onclick: () => (kind === "mcp" ? mcpForm : instructionsForm)(s) }),
        el("button", { className: "plain", textContent: "Remove", onclick: act(async () => {
          if (!(await sure(kind === "mcp" ? `Remove ${s.name} from every agent?` : `Remove ${s.name}? New agents do not get it any more. It stays in the VMs that have it.`))) return;
          await call(`${all}_delete`, { id: s.id });
          await refresh();
        }) })));
  };
  const looked = state.mcp_looked;
  const check = el("button", { textContent: "Check for updates", onclick: act(async () => {
    check.disabled = true;
    check.textContent = "Checking...";
    try { await call("mcp_check"); await refresh(); } finally { check.disabled = false; check.textContent = "Check for updates"; }
    say(state.mcp_looked?.failed.length ? "Not every check worked." : state.mcp.some((s) => s.newer) ? "There is an update." : "No updates found.");
  }) });
  const checks = state.mcp?.length ? [
    el("div", { className: "row" }, check, looked ? el("span", { className: "muted", textContent: `Last checked ${time(looked.at)}` }) : null),
    ...(looked?.failed ?? []).map(({ id, why }) => { const s = state.mcp.find((one) => one.id === id); return s && el("p", { className: "problem" }, el("strong", { textContent: `Could not check ${s.name}: ` }), why); }),
  ] : [];
  const cards = [...(state.mcp ?? []).map((s) => seen(s, "mcp")), ...(state.setups ?? []).map((s) => seen(s, "text"))];
  return [heading("Tools", "What every agent gets, also in new VMs", el("button", { textContent: "Add instructions", onclick: () => instructionsForm() }), el("button", { className: "main", textContent: "Add MCP server", onclick: () => mcpForm() })),
    el("div", { className: "body stack", "data-scroll": "setup" },
      ...checks, ...(cards.length ? cards : [empty("No tools yet", "Paste a link to an MCP server, or write in plain words what every agent should set up.")]))];
}
function versionPage() {
  const { version, check, newer, last, updates } = state.release;
  const [next] = newer;
  const update = (now) => act(async () => {
    if (now && !confirm("Update now? Whoever works is cut off, and goes on afterwards from where it last saved.")) return;
    say("Getting the new version.");
    await call("update", { version: next.version, now });
    news.updating = next.version;
    say(state.release.goes_on ? `The board updates to ${next.version} now.` : `The board updates to ${next.version} as soon as everyone has stopped.`);
    await refresh();
  });
  const looks = el("input", { type: "checkbox", checked: check.on, onchange: act(async () => { await call("release_check", { on: looks.checked }); await refresh(); }) });
  return [heading("Version", `This is agent-comms ${version}`), el("div", { className: "body stack", "data-scroll": "setup" },
    last ? el("section", { className: "panel stack" }, el("h2", { textContent: last.failed ? `Version ${last.to} did not work` : `Updated to ${last.to}` }),
      el("p", { textContent: last.failed ? `Version ${last.from} is back, with all its data. ${last.failed}` : `It was ${last.from} before. A copy of the old database is in the data folder.` }),
      el("div", { className: "row" }, el("button", { textContent: "OK", onclick: act(async () => { await call("release_seen"); await refresh(); }) }))) : null,
    next ? el("section", { className: "panel stack" }, el("h2", { textContent: `Version ${next.version} is out` }),
      ...newer.flatMap((one) => [newer.length > 1 ? el("h3", { textContent: one.version }) : null, formatted(one.notes || "Nothing was written about it.")]),
      el("p", { className: "muted", textContent: `${state.release.goes_on ? "The agents go on meanwhile." : "Everyone saves and stops first."} If the new version does not start, this one comes back.` }),
      updates ? el("div", { className: "row" }, el("button", { className: "main", disabled: Boolean(state.paused?.updating), textContent: state.paused?.updating ? "Updating" : `Update to ${next.version}`, onclick: update(false) }),
        busyNow().length && !state.release.goes_on ? el("button", { className: "plain", textContent: "Update at once", onclick: update(true) }) : null) : null) : null,
    el("section", { className: "panel stack" },
      el("label", { className: "choice" }, looks, "Look for new versions once a day"),
      el("p", { className: "muted", textContent: "It asks GitHub for the public list, and sends nothing about you. Nothing is updated by itself." }),
      el("div", { className: "row" }, el("button", { textContent: "Look now", onclick: act(async () => {
        await call("release_look");
        await refresh();
        if (!state.release.newer.length) say("This is the newest version.");
      }) }), check.at ? el("span", { className: "muted", textContent: `Looked ${time(check.at)}` }) : null)),
    el("section", { className: "panel stack" }, el("h2", { textContent: "Changes" }), formatted(news.text)))];
}
/** A code to scan, drawn as one shape. */
function drawing2d(text) {
  const rows = qr(text);
  if (!rows) return null;
  const size = rows.length + 8;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "qr");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "A code to scan with the camera of the phone");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", rows.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : ""))).join(""));
  svg.append(path);
  return svg;
}
async function addDevice() {
  const { code } = await call("device_code");
  const link = `https://${state.remote.address}/#pair=${code}`;
  const picture = drawing2d(link);
  const node = dialog("", el("h1", { textContent: "Add a device" }),
    picture ? el("p", { textContent: "Scan this with your phone. Tailscale must be on there." }) : null, picture,
    el("p", { textContent: picture ? "Or open this address on the other device and type the code:" : "Open this address on the other device and type the code:" }),
    el("p", {}, el("strong", { className: "wrap", textContent: `https://${state.remote.address}` })), el("p", { className: "code", textContent: code }),
    el("p", { className: "muted", textContent: "It works once, for 5 minutes. Whoever has it can sign in, so do not share it." }),
    el("div", { className: "row" }, el("button", { type: "button", textContent: "Close", onclick: () => node.close() })));
  const before = new Set(state.remote.devices.map((d) => d.id));
  // It closes when the device is in.
  const look = setInterval(() => {
    const added = state.remote.devices?.find((d) => !before.has(d.id));
    if (added && node.open) { node.close(); say(`${added.name} is signed in.`); }
  }, 500);
  node.addEventListener("close", () => clearInterval(look));
}
function devicesPage() {
  const { address, port, devices, device } = state.remote;
  if (device) return [heading("Phone and other PCs", `You are signed in as ${device}`), el("div", { className: "body stack" }, el("p", { textContent: "Devices are added and removed on the PC of the board. Playtest and shutting down work only there too." }))];
  const save = (to) => act(async () => { await call("remote_set", { address: to() }); clear("d-address"); await refresh(); });
  const command = `tailscale serve --bg ${port}`;
  return [heading("Phone and other PCs", "Open this board from elsewhere, over your own private network"), el("div", { className: "body stack", "data-scroll": "setup" },
    address ? el("section", { className: "panel stack" }, el("h2", { textContent: "Devices" }),
      ...(devices.length ? devices.map((d) => el("div", { className: "row spread" }, el("span", {}, el("strong", { textContent: d.name }), el("span", { className: "muted", textContent: ` Last used ${time(d.seen)}` })),
        el("button", { className: "plain", textContent: "Remove", onclick: act(async () => { if (!(await sure(`Remove ${d.name}? It is signed out at once.`))) return; await call("device_delete", { id: d.id }); await refresh(); }) }))) : [el("p", { className: "muted", textContent: "None yet." })]),
      el("div", { className: "row" }, el("button", { className: "main", textContent: "Add a device", onclick: act(addDevice) }))) : null,
    address ? el("section", { className: "panel stack" }, el("h2", { textContent: "Address" }), el("p", { className: "wrap", textContent: `https://${address}` }),
      el("p", { className: "muted", textContent: "Only devices in your Tailscale network can reach it, and they must be signed in here too." }),
      el("div", { className: "row" }, el("button", { textContent: "Turn off", onclick: act(async () => { if (!(await sure("Turn off remote access? Devices cannot reach the board until you turn it on again."))) return; await save(() => "")(); }) })))
      : el("form", { className: "panel stack", onsubmit: save(() => $("d-address").value) }, el("h2", { textContent: "Turn it on" }),
        el("ol", {},
          el("li", {}, "Install ", el("a", { href: "https://tailscale.com/download", target: "_blank", rel: "noreferrer", textContent: "Tailscale" }), " on this PC and on your phone, and sign in with the same account. It is free for personal use."),
          el("li", {}, "Run this on this PC: ", el("code", { textContent: command })),
          el("li", {}, "Paste the address that it shows.")),
        label("Address", field("input", "d-address", "", { required: true, placeholder: "https://my-pc.tail1234.ts.net" })),
        el("p", { className: "muted", textContent: "The board still listens on this PC only. Do not use Tailscale Funnel: that is the open internet, and the board refuses it." }),
        el("div", { className: "row" }, el("button", { className: "main", textContent: "Turn on" }))))];
}
function setupMain() {
  if (team.page === "version" && state.release) return versionPage();
  if (team.page === "devices" && state.remote) return devicesPage();
  if (team.page === "work") return permissionsPage();
  if (team.page === "teams" && state.teams) return teamsPage();
  if (team.page === "lineups") return lineupsPage();
  const role = state.roles.find((r) => team.page === `role ${r.id}`);
  if (team.page === "team rules" && state.code_rule) return teamRulesPage();
  if (role) return rolePage(role);
  if (team.page.startsWith("role ")) team.page = "project";
  if (team.page === "tools") return toolsPage();
  if (team.page === "programs") return programsPage();
  if (team.page === "keys") return keysPage();
  if (team.page === "you") return [heading("Your profile", "How you look on the board"), el("div", { className: "body stack agent", "data-scroll": "setup" }, el("section", { className: "stack" }, el("h2", { textContent: "Profile picture" }), pictureForm("leader")))];
  const shared = SETUP_FILES[team.page];
  if (shared) return [heading(shared[1], shared[2]), el("form", { className: "body editor", onsubmit: act(async () => {
    const node = $("p-shared");
    const { version } = await saveText(shared[0], node.value, team.file?.version);
    node.dataset.original = node.value;
    team.file = { path: shared[0], version, text: node.value };
    say("Saved. The agents are told.");
    await refresh();
  }) }, markdown("p-shared", team.file?.text ?? "", { "aria-label": shared[1] }), el("div", {}, el("button", { className: "main", textContent: "Save" })))];
  return [heading(PROJECT[0], "Every agent gets this when it joins. What belongs to one project goes into that project, in Kanban."), instructions("project", PROJECT[1], state.theme, (text) => call("instructions", { key: "theme", text }))];
}
function instructions(id, hint, value, save) {
  return el("form", { className: "body stack", onsubmit: act(async () => {
    await save($(`p-${id}`).value);
    $(`p-${id}`).dataset.original = $(`p-${id}`).value;
    say("Saved.");
    await refresh();
  }) }, field("textarea", `p-${id}`, value, { "aria-label": hint, placeholder: hint, className: "tall" }), el("div", {}, el("button", { className: "main", textContent: "Save" })));
}
function setup() {
  const coordinator = state.seats.find((s) => s.role === "coordinator");
  return el("ol", { className: "steps" },
    el("li", { className: state.theme ? "ok" : "" },
      el("h2", { textContent: "Say what the team is working on" }),
      el("form", { className: "stack", onsubmit: act(async () => { await call("instructions", { key: "theme", text: $("p-setup").value }); $("p-setup").dataset.original = $("p-setup").value; say("Saved."); await refresh(); }) },
        field("textarea", "p-setup", state.theme, { "aria-label": PROJECT[0], placeholder: PROJECT[1] }),
        el("div", {}, el("button", { className: state.theme ? "" : "main", textContent: "Save" })))),
    el("li", {},
      el("h2", { textContent: "Add the coordinator" }),
      el("p", { className: "muted", textContent: coordinator?.vm ? "It runs in its own VM. Open it to see what it does." : coordinator ? "It needs a VM to run in. Open it to choose one." : "It splits up the work and directs the other agents. You talk to it." }),
      el("div", {}, el("button", { className: coordinator || !state.theme ? "" : "main", textContent: coordinator ? "Open coordinator" : "Add coordinator", onclick: coordinator ? openPlace(directPlace(coordinator.name)) : () => addMember(true) }))),
    el("li", {},
      el("h2", { textContent: "Wait until it has joined" }),
      el("p", { className: "muted", textContent: "This page changes by itself when the coordinator has joined." })));
}
/** Text with **bold** parts. */
const bold = (text) => text.split("**").map((part, index) => (index % 2 ? el("strong", { textContent: part }) : part));
function githubGuide() {
  const steps = (...lines) => el("ol", { className: "guide" }, ...lines.map((line) => el("li", {}, ...bold(line))));
  const words = (text) => el("p", {}, ...bold(text));
  const part = (title, ...body) => el("section", { className: "stack" }, el("h2", { textContent: title }), ...body);
  const row = (tag, ...cells) => el("tr", {}, ...cells.map((cell) => el(tag, {}, ...bold(cell))));
  const node = dialog("guide-dialog",
    el("div", { className: "row spread nowrap" }, el("h1", { textContent: "Give agents access to GitHub" }),
      el("button", { className: "tool", "aria-label": "Close", onclick: () => node.close() }, icon("close"))),
    words("An agent does not use your own GitHub login. The board uses a key that you make for it, and keeps it: no agent sees the key. What an agent may do with it is decided by the board, and the rest waits for your yes in Kanban."),
    part("Which key", el("table", {}, el("thead", {}, row("th", "Agent", "Key")), el("tbody", {},
      row("td", "Coder", "Fine-grained, only the repository it pushes to. **Contents: Read and write**"),
      row("td", "Coordinator", "Fine-grained, **Public repositories**. It only reads, so it needs no permissions. For a private repository: only that one, with **Contents: Read-only**"),
      row("td", "Reviewer, same repository", "Fine-grained, that repository. **Contents** and **Pull requests: Read and write**"),
      row("td", "Reviewer, fork and original in one organization", "Fine-grained, both repositories. **Contents** and **Pull requests: Read and write**"),
      row("td", "Reviewer, original belongs to someone else", "Classic. A fine-grained key does not work there"),
      row("td", "Reviewer, creates new repositories", "Classic with **repo** ticked. Or fine-grained with **All repositories**, and **Administration**, **Contents** and **Pull requests: Read and write**")))),
    part("Make a fine-grained key", steps(
      "On GitHub, click your picture, then **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**.",
      "Click **Generate new token**. Give it a name and an end date.",
      "Under **Repository access**, choose **Only select repositories** and pick the repository. With \"Public repositories\" the key cannot write.",
      "Under **Permissions**, click **Add permissions** and tick **Contents**. For the reviewer, also tick **Pull requests**.",
      "On each of those lines, change **Access: Read-only** to **Read and write**.",
      "Click **Generate token** and copy it. GitHub shows it only once. Then press **Add key** on the Keys page and paste it."),
      web("https://github.com/settings/personal-access-tokens/new", "Open this page on GitHub")),
    part("Make a classic key", steps(
      "Go to **Settings**, **Developer settings**, **Personal access tokens**, **Tokens (classic)**.",
      "Click **Generate new token (classic)**. Give it a name and an end date.",
      "Tick **public_repo** if both repositories are public. Tick **repo** if one of them is private.",
      "Tick **workflow** too if pull requests will change files in .github/workflows.",
      "Click **Generate token** and copy it. Then press **Add key** on the Keys page and paste it."),
      web("https://github.com/settings/tokens/new", "Open this page on GitHub")),
    part("Keep it safe", el("ul", { className: "guide" }, ...[
      "**Never paste a key into the chat, a task or a shared file.** Every agent can read those.",
      "A classic key is not limited to one repository. It can change everything your account can write to, or everything public with only public_repo.",
      "A separate GitHub account for the agents is safer. It can own the fork, it cannot touch your other repositories, and pull requests show its name.",
      "The board asks you before an agent pushes to the main branch. A branch protection rule on GitHub is a second lock.",
      "Opening a pull request does not include merging it. That needs write access to the original repository.",
    ].map((line) => el("li", {}, ...bold(line))))));
}

// ---- files ----

const openFile = (path) => go("files", async () => {
  if (path !== files.path && $("f-text") && edited(panes.files.main) && !(await sure("Leave without saving your changes?"))) return;
  if ($("f-text")) clear("f-text");
  Object.assign(files, { path, version: null, open: null });
});
/** Reads the shown file again when it changed, but not under an edit in progress. */
async function loadFile() {
  const now = state.files.find((f) => f.path === files.path);
  if (!now) return void Object.assign(files, { path: null, open: null });
  const editing = $("f-text") && edited(panes.files.main);
  const stale = !files.open || files.open.path !== now.path || (files.version ? files.open.version !== files.version : files.open.version !== now.version);
  if (stale && !editing) {
    files.open = await call("file_read", { path: files.path, ...(files.version ? { version: files.version } : {}) });
    const data = bytes(files.open.base64);
    try {
      files.open.text = data.includes(0) ? null : new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      files.open.text = null;
    }
  }
}
const saveText = (path, text, base) => base64(new Blob([text])).then((content) => call("file_save", { path, base64: content, base }));
async function uploadTo(chosen, folder) {
  for (const file of chosen) {
    const path = `${folder ? `${folder}/` : ""}${file.name.replace(/[<>:"|?*\\/]/g, "-")}`;
    const old = state.files.find((f) => f.path.toLowerCase() === path.toLowerCase());
    if (old && !(await sure(`Replace ${old.path}? The old version is kept.`))) continue;
    await call("file_save", { path, base64: await base64(file), base: old?.version });
  }
}
function filesSide() {
  const tree = {};
  for (const f of state.files) {
    const parts = f.path.split("/");
    let node = tree;
    for (const part of parts.slice(0, -1)) node = node[`${part}/`] ??= {};
    node[parts.at(-1)] = f;
  }
  // The folder of a project is there before its first file, so it can be found.
  for (const p of state.projects.filter((p) => !p.closed)) (tree["projects/"] ??= {})[`${p.files.split("/")[1]}/`] ??= {};
  const hints = { "everyone/": "All agents get these", "agents/": "Each agent's own files", "tasks/": "Files of one task", "projects/": "Shared by the agents that work on the project" };
  const draw = (node, path = "") => Object.entries(node).sort(([a], [b]) => b.endsWith("/") - a.endsWith("/") || a.localeCompare(b)).map(([name, value]) => (name.endsWith("/")
    ? el("details", { id: `d-${path}${name}`, open: path === "" || (files.path ?? "").startsWith(path + name) }, el("summary", { title: (path === "" && hints[name]) || name.slice(0, -1) }, name.slice(0, -1)), el("div", { className: "indent" }, ...(Object.keys(value).length ? draw(value, path + name) : [el("p", { className: "muted none", textContent: "No files yet" })])))
    : item(name, files.path === value.path, openFile(value.path))));
  return list("files", [maker("New file", newFile, true), maker("Upload", upload)], group("", draw(tree)));
}
const folderField = () => el("input", { value: files.path?.split("/").slice(0, -1).join("/") ?? "", placeholder: "design" });
function newFile() {
  const path = el("input", { required: true, placeholder: "design/colours.md", value: files.path?.includes("/") ? `${files.path.split("/").slice(0, -1).join("/")}/` : "" });
  form("New file", "Create", async () => { const saved = await saveText(path.value, ""); await openFile(saved.path)(); },
    label("Folder and name", path, "Put it in \"everyone\" to give it to all agents. A new folder is made for you."));
}
function upload() {
  const folder = folderField();
  const chosen = el("input", { type: "file", multiple: true, required: true });
  form("Upload files", "Upload", () => uploadTo(chosen.files, folder.value.trim().replace(/\/+$/, "")), label("Files", chosen), label("Folder", folder, "Use \"everyone\" to give them to all agents, or \"everyone/bin\" for tools that belong in PATH."));
}
function filesMain() {
  const file = files.open;
  if (!files.path || !file) {
    return [empty("Pick a file on the left", "Shared files live here. Give a file or a whole folder to any task, and reuse it for others.",
      el("div", { className: "row" }, el("button", { textContent: "Rules for everyone", onclick: setupPage("rules") }), el("button", { textContent: "Packages to install", onclick: setupPage("packages") })))];
  }
  const old = file.version !== file.latest;
  const newer = state.files.find((f) => f.path === file.path);
  const users = state.tasks.filter((t) => t.attached.some((a) => file.path === a || file.path.startsWith(`${a}/`)));
  const save = (text) => act(async () => {
    const saved = await saveText(file.path, text(), files.version ? file.latest : file.version);
    if ($("f-text")) $("f-text").dataset.original = $("f-text").value;
    Object.assign(files, { version: null, open: null });
    say(`Saved as version ${saved.version}.`);
    await refresh();
  });
  const versions = select("f-version", file.versions.map((v) => String(v.version)), Object.fromEntries(file.versions.map((v) => [v.version, `Version ${v.version}, ${you(v.by)}, ${time(v.at)}`])), String(file.version));
  versions.onchange = act(async () => {
    const wanted = Number(versions.value);
    versions.dataset.original = versions.value;
    if ($("f-text") && $("f-text").value !== $("f-text").dataset.original && !(await sure("Leave without saving your changes?"))) return;
    if ($("f-text")) clear("f-text");
    files.version = wanted === file.latest ? null : wanted;
    files.open = null;
    await refresh();
  });
  const image = /\.(png|jpe?g|gif|webp)$/i.test(file.path);
  return [
    heading(file.path, file.path.startsWith("everyone/") ? "Every agent gets this" : file.path.startsWith("projects/") ? "Every agent that works on this project gets this" : users.length ? `Given to ${users.map((t) => t.id).join(", ")}` : "Not given to a task yet", versions),
    newer && !old && newer.version !== file.version ? el("p", { className: "notice", textContent: `${you(newer.by)} saved version ${newer.version} while you were editing. Copy your change, then reload the page.` }) : null,
    file.text !== null
      ? el("form", { className: "body editor", onsubmit: save(() => $("f-text").value) }, (/\.(md|markdown)$/i.test(file.path) ? markdown : (id, ...rest) => field("textarea", id, ...rest))("f-text", file.text, { "aria-label": file.path, spellcheck: false, readOnly: old }),
        el("div", { className: "row" }, el("button", { className: "main", textContent: old ? "Bring this version back" : "Save" }), ...fileTools(file)))
      : el("div", { className: "body stack", "data-scroll": "file" }, image ? picture(file) : el("p", { className: "muted", textContent: "This file cannot be shown here. Download it to open it." }), el("div", { className: "row" }, ...fileTools(file))),
  ];
}
let shownPicture = null;
function picture(file) {
  if (shownPicture) URL.revokeObjectURL(shownPicture);
  shownPicture = pictureUrl(file.base64);
  return el("img", { className: "picture", src: shownPicture, alt: file.path, onclick: viewPicture });
}
function fileTools(file) {
  const open = state.tasks.filter((t) => !closed(t));
  return [
    file.path.startsWith("everyone/") || !open.length ? null : el("button", { type: "button", textContent: "Give to a task", onclick: () => {
      const folder = file.path.split("/").slice(0, -1).join("/");
      const task = select("g-task", open.map((t) => t.id), Object.fromEntries(open.map((t) => [t.id, `${t.id} ${t.title}`])));
      const what = select("g-what", [file.path, ...(folder ? [folder] : [])], { [folder]: `The whole folder ${folder}` });
      form("Give to a task", "Give", () => call("attach", { id: task.value, path: what.value }), label("Task or goal", task), label("What", what));
    } }),
    el("button", { type: "button", textContent: "Move or rename", onclick: () => {
      const to = el("input", { required: true, value: file.path });
      form("Move or rename", "Move", async () => { await call("file_move", { path: file.path, to: to.value }); Object.assign(files, { path: to.value.trim(), open: null }); }, label("New folder and name", to));
    } }),
    el("button", { type: "button", textContent: "Download", onclick: () => {
      const href = URL.createObjectURL(new Blob([bytes(file.base64)]));
      el("a", { href, download: file.path.split("/").at(-1) }).click();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } }),
    el("button", { type: "button", className: "plain", textContent: "Delete", onclick: act(async () => {
      if (!(await sure(`Delete ${file.path}?`))) return;
      await call("file_delete", { path: file.path });
      if ($("f-text")) clear("f-text");
      await refresh();
    }) }),
  ];
}

// ---- what happened ----

const HAPPENED = {
  message: (d) => `wrote ${d.id} in ${placeName(d.place)}`,
  inbox: (d) => `read ${d.ids.join(", ")}`,
  wake: (d) => `woke ${d.seat}`,
  "wake.failed": (d) => `could not wake ${d.seat}: ${d.error}`,
  alert: (d) => `${d.seat}: ${d.alert}`,
  "seat.joined": () => "joined the board",
  "seat.created": (d) => `added ${d.seat}`,
  "seat.deleted": (d) => `deleted ${d.seat}`,
  "seat.replaced": (d) => `gave the place of ${d.seat} to a new agent`,
  "seat.use": (d) => `uses ${d.seat} for ${d.use.length ? d.use.join(" and ") : "everything"}`,
  "works.ticked": (d) => `${d.works.length ? `ticked ${d.works.join(", ")}` : "removed the ticks"} for ${d.scope === "role" ? `the role ${state.roles.find((r) => String(r.id) === d.target)?.name ?? ""}` : d.target}`,
  "works.role": (d) => `changed what the role ${state.roles.find((r) => String(r.id) === d.target)?.name ?? ""} does: ${d.works.join(", ")}`,
  "works.exception": (d) => `${d.works.length ? `set exceptions for ${d.target}: ${d.works.join(", ")}` : `removed the exceptions for ${d.target}`}`,
  "work.saved": (d) => `changed the kind of work ${d.work}`,
  "work.deleted": (d) => `deleted the kind of work ${d.work}`,
  "work.nobody": (d) => `found nobody for ${d.id}`,
  "seat.placed": (d) => `made ${d.seat} ${d.role}, reporting to ${you(d.reports_to).toLowerCase()}`,
  "seat.fixed": (d) => (d.fixed ? `keeps ${d.seat} as ${d.role}` : `lets others change the role of ${d.seat}`),
  "seat.moved": (d) => `${d.to && d.to !== "this PC" ? `moved ${d.seat} to ${d.to}` : `took ${d.seat} out of its VM`}`,
  "team.saved": (d) => `saved the team ${d.name}`,
  "team.deleted": (d) => `deleted the team ${d.name}`,
  "goal.reopened": (d) => `opened ${d.id} again, as it got more work`,
  "lineup.saved": (d) => `saved the setup ${d.name}`,
  "lineup.deleted": (d) => `deleted the setup ${d.name}`,
  "lineup.used": (d) => `switched to the setup ${d.name}`,
  "seat.program": (d) => `put ${d.seat} on ${d.program}`,
  "seat.duty": (d) => `put ${d.seat} ${d.duty} duty`,
  "project.created": (d) => `made the project ${d.name}`,
  "project.changed": (d) => `changed the project ${d.name}`,
  "channel.changed": (d) => `changed the settings of ${d.channel}`,
  "agent.revived": (d) => `restarted ${d.seat}, because it did not react`,
  "task.kept": (d) => `could not push what ${d.seat} has of ${d.id}, so the task stays there: ${d.why}`,
  "merge.failed": (d) => `could not merge ${d.id} by itself: ${d.why}`,
  "merge.given": (d) => `${d.to || "Nobody"} has to merge ${d.id}`,
  "merge.brought": (d) => `brought the newest main branch into ${d.id}, and its tests run again`,
  "review.shared": (d) => `gave the review of ${d.id} to ${d.to}`,
  "role.created": (d) => `made the role ${d.name ?? ""}`,
  "role.changed": (d) => `changed the role ${d.role}`,
  "review.queue": (d) => `told ${d.to} that ${d.waiting.join(", ")} ${d.waiting.length > 1 ? "wait" : "waits"} for ${d.seat}`,
  "review.returned": (d) => `gave the review of ${d.id} back to ${d.to}`,
  "instructions.changed": (d) => `changed the instructions of ${d.page === "theme" ? "the project" : d.page}`,
  "vm.added": (d) => `added the VM ${vmTitle(d.vm)}`,
  "vm.deleted": (d) => `deleted the VM ${vmTitle(d.vm)}`,
  "vm.changed": (d) => `changed the VM ${vmTitle(d.vm)}: ${sizeOf(d)}`,
  "vm.rule": (d) => `chose whether the coordinator may add VMs: ${{ yes: "yes", ask: "ask first", no: "no" }[d.may]}${d.most ? `, at most ${d.most}` : ""}`,
  "vm.usual": (d) => `chose what new VMs get: ${sizeOf(d)}`,
  "vm.start": (d) => `started the VM ${vmTitle(d.vm)}`,
  "vm.stop": (d) => `shut down the VM ${vmTitle(d.vm)}`,
  "vm.ready": (d) => `${vmTitle(d.vm)} is up`,
  "vm.offline": (d) => `${vmTitle(d.vm)} does not answer`,
  "vm.problem": (d) => `${vmTitle(d.vm)} has a problem. ${d.problem}`,
  "vm.replaced": (d) => `moved ${d.seat} out of ${vmTitle(d.vm)}${d.why ? `: ${d.why}` : ""}`,
  "seat.checked": (d) => `looked whether ${d.seat} is alive`,
  "seat.restarted": (d) => `restarted ${d.seat}`,
  "seat.reminded": (d) => `saw no sign of life from ${d.seat}`,
  "agent.interrupted": (d) => d.why === "browser" ? `told ${d.seat} during ${d.task} to use the 3D machine` : d.why === "tests" ? `told ${d.seat} during ${d.task} to run only the tests of its change` : `reminded ${d.seat} to finish ${d.task}`,
  "memory.passing": (d) => `asked ${d.seat} to check old notes in its memory`,
  "memory.tidy": (d) => `asked ${d.seat} to tidy its memory`,
  "seat.fresh": (d) => `began a new conversation for ${d.seat}, because of a ${d.what ?? "picture"} its model cannot read`,
  "version.wanted": (d) => `asked ${d.seat} to set up versions for ${d.project}`,
  "task.repaired": (d) => `repaired ${d.id} in the review: ${d.note}`,
  "merge.rule": (d) => `chose how work is merged: ${MERGE_RULES[d.may]?.toLowerCase()}`,
  care: (d) => `chose how thorough the team works: ${CARE_RULES.filter((rule) => d[rule.key]).map((rule) => `${rule.title}: ${rule.choices[d[rule.key]].toLowerCase()}`).join(". ")}`,
  "version.close": (d) => `asked to close ${d.project} ${d.version} and test it as a whole, after ${d.finished} finished tasks`,
  "version.stuck": (d) => `could not begin the test of ${d.project} ${d.version}`,
  "release.test": (d) => `let ${d.project} ${d.version} be tested as a whole: ${d.id}`,
  "main.good": (d) => `saw the tests of ${d.project} pass on main again`,
  "main.fluke": (d) => `saw the tests of ${d.project} fail on main, and pass the second time`,
  "main.slow": (d) => `asked to make the tests of ${d.project} faster. They take ${d.minutes} minutes`,
  "main.flaky": (d) => `asked for a repair of tests of ${d.project} that sometimes fail`,
  "main.broke": (d) => `saw the tests of ${d.project} fail twice on main. ${d.id} repairs it`,
  "tests.wanted": (d) => `asked ${d.seat} to let GitHub run the tests of ${d.project}`,
  "tests.none": (d) => `said why ${d.project} needs no task for its tests: ${d.why}`,
  "milestone.saved": (d) => `planned version ${d.version} of ${d.project}`,
  "milestone.reached": (d) => `saw that version ${d.version} of ${d.project} is there`,
  "memory.often": (d) => `told ${d.seat} that it saves its memory too often`,
  "file.saved": (d) => `saved ${d.path}`,
  "file.moved": (d) => `moved ${d.path} to ${d.to}`,
  "board.updated": (d) => `went from version ${d.from} to ${d.to}`,
  "board.kept": (d) => `went back to version ${d.from}, because ${d.to} did not work`,
  "file.deleted": (d) => `deleted ${d.path}`,
};
/** One event in words. An unknown kind shows what the board stored. */
function happened(e) {
  const d = JSON.parse(e.detail);
  if (HAPPENED[e.kind]) return HAPPENED[e.kind](d);
  const [about, what] = e.kind.split(".");
  if (about === "task" || about === "goal") return `${d.id}: ${WORDS[what] ?? what}${[d.to, d.title, d.path, about === "goal" ? d.note : null].filter(Boolean).map((part) => ` ${part}`).join("")}`;
  return `${e.kind} ${Object.values(d).filter((v) => typeof v === "string").join(", ")}`;
}
/** Events, newest first. The name is left out for the agent whose list it is. */
const timeline = (events, own) => el("div", { className: "log" }, ...events.flatMap((e) => [
  el("span", { className: "muted", textContent: time(e.at) }),
  el("span", {}, e.actor === own ? null : el("strong", { textContent: `${you(e.actor)} ` }), ...rich(happened(e)))]));

// ---- menu of a member ----

document.addEventListener("contextmenu", (event) => {
  const holder = event.target.closest?.("[data-member]");
  const seat = holder && state.seats.find((s) => s.name === holder.dataset.member);
  if (!seat) return;
  event.preventDefault();
  $("member-menu")?.remove();
  const choice = (textContent, work) => el("button", { className: "item", role: "menuitem", textContent, onclick: (click) => { menu.hidePopover(); work(click); } });
  const menu = el("div", { id: "member-menu", popover: "auto", role: "menu", "aria-label": seat.name, ontoggle: ({ newState }) => { if (newState === "closed") menu.remove(); } },
    choice("Settings", agentSet(seat.name)),
    choice("Activity", agentPanel(seat.name, "activity")),
    seat.agent?.state === "busy" ? choice("Interrupt", agentRun(seat, "agent_interrupt")) : null,
    seat.vm && !seat.chooses ? choice(seat.started && seat.duty === "on" ? "Stop" : "Start", seat.started ? dutyRun(seat) : agentRun(seat, "agent_start")) : null,
    choice("Delete", deleteAgent(seat)));
  document.body.append(menu);
  menu.showPopover();
  // The menu key of the keyboard gives no useful place, so then it opens at the name.
  const box = holder.getBoundingClientRect();
  const [x, y] = event.button === 2 ? [event.clientX, event.clientY] : [box.left + 12, box.bottom];
  menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 8)}px`;
  menu.querySelector("button").focus({ focusVisible: false });
});

// ---- start ----

let timer;
let drawing = null;
/** Refreshes for a change from elsewhere. A message such as "Saved." stays. */
document.addEventListener("stale", () => update());
const elsewhere = () => !["localhost", "127.0.0.1"].includes(location.hostname);
/** What a phone or another computer shows until it is signed in. */
function signInHere(code = "") {
  if ($("sign-in")) return;
  const kind = [[/iPad/, "iPad"], [/iPhone/, "iPhone"], [/Android/, "Android phone"], [/Windows/, "Windows PC"], [/Mac/, "Mac"], [/Linux/, "Linux PC"]].find(([known]) => known.test(navigator.userAgent))?.[1] ?? "Device";
  const input = el("input", { id: "sign-in", required: true, value: code, placeholder: "abcde-fghij", autocapitalize: "none", spellcheck: false });
  const name = el("input", { required: true, maxLength: 40, value: kind });
  document.querySelectorAll("dialog[open]").forEach((node) => node.close());
  document.body.classList.add("signed-out");
  $("bar").replaceChildren();
  $("space").replaceChildren(el("form", { className: "stack panel", onsubmit: act(async () => {
    await call("device_login", { code: input.value, name: name.value });
    location.replace("/");
  }) }, el("h1", { textContent: "Sign in this device" }),
    code ? null : el("p", { textContent: "On the PC of the board, open Settings, Phone and other PCs, and press Add a device." }),
    label("Code", input), label("Name", name, "So that you know which device this is."),
    el("div", { className: "row" }, el("button", { className: "main", textContent: "Sign in" }))));
}
const signedOut = (error) => error.status === 401 && elsewhere();
const update = () => refresh().catch((error) => signedOut(error) ? location.replace("/") : say(news.updating ? "The new version starts now. This page comes back by itself." : error.message));
function listen() {
  const events = new EventSource("/leader/events");
  events.onmessage = () => {
    clearTimeout(timer);
    timer = setTimeout(update, 150);
  };
  events.addEventListener("agent", ({ data }) => {
    const { seat: name, ...now } = JSON.parse(data);
    const seat = state?.seats.find((s) => s.name === name);
    if (!seat?.vm) return;
    const changed = seat.agent?.state !== now.state || seat.agent?.doing !== now.doing;
    seat.agent = { ...seat.agent, ...now };
    const open = name === live.seat && space.shown().includes("chat");
    if ((!changed && !open) || drawing) return;
    drawing = setTimeout(async () => {
      drawing = null;
      if (space.shown().includes("chat")) await loadAgent().catch((error) => say(error.message));
      render();
    }, 200);
  });
  events.onerror = () => {
    // It ends for good when this device was removed.
    if (elsewhere() && events.readyState === EventSource.CLOSED) return void update();
    say(news.updating ? "The new version starts now. This page comes back by itself." : "Lost the connection to the board. Trying again.");
  };
}
document.addEventListener("visibilitychange", () => { if (state && document.visibilityState === "visible") update(); });

act(async () => {
  const pair = /^#pair=([\w-]+)$/.exec(location.hash)?.[1];
  if (pair) {
    window.history.replaceState(null, "", location.pathname);
    return signInHere(pair);
  }
  if (location.hash.length > 1) {
    const key = location.hash.slice(1);
    // Take the key out of the address bar and the browser history.
    window.history.replaceState(null, "", location.pathname + location.search);
    await call("login", { key });
  }
  // The panes go on the page first: what is not shown cannot be scrolled to its end.
  space.draw();
  try {
    await refresh();
  } catch (error) {
    if (signedOut(error)) return signInHere();
    throw error;
  }
  listen();
})();
