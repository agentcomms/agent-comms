// Panes that split the window. A layout is a view's name, or { dir: "row" | "col", at: 0.5, a, b }.
// The functions at the top only work on that data, so they can be tested without a browser.
export const viewsIn = (tree) => (!tree ? [] : typeof tree === "string" ? [tree] : [...viewsIn(tree.a), ...viewsIn(tree.b)]);

export function without(tree, view) {
  if (tree === view || !tree) return null;
  if (typeof tree === "string") return tree;
  const [a, b] = [without(tree.a, view), without(tree.b, view)];
  return a && b ? { ...tree, a, b } : a ?? b;
}
const beside = (tree, view, edge) => {
  const dir = edge === "left" || edge === "right" ? "row" : "col";
  return edge === "left" || edge === "top" ? { dir, at: 0.5, a: view, b: tree } : { dir, at: 0.5, a: tree, b: view };
};
/** Puts a view at an edge of another one, or at an edge of the whole window when `target` is null. */
export function place(tree, view, target, edge) {
  if (view === target) return tree;
  const rest = without(tree, view);
  if (!rest) return view;
  if (target === null) return beside(rest, view, edge);
  const walk = (node) => (node === target ? beside(node, view, edge) : typeof node === "string" ? node : { ...node, a: walk(node.a), b: walk(node.b) });
  return walk(rest);
}
export function swap(tree, one, two) {
  if (typeof tree === "string") return tree === one ? two : tree === two ? one : tree;
  return { ...tree, a: swap(tree.a, one, two), b: swap(tree.b, one, two) };
}
/** Whether a stored layout can be used: known views, each at most once. */
export function usable(tree, known) {
  const check = (node) =>
    typeof node === "string"
      ? known.includes(node)
      : !!node && typeof node === "object" && ["row", "col"].includes(node.dir) && node.at > 0 && node.at < 1 && check(node.a) && check(node.b);
  return check(tree) && new Set(viewsIn(tree)).size === viewsIn(tree).length;
}

const MIN = 0.12;
/** Which part of a pane the pointer is over: an edge, or the middle. */
export function zone(box, x, y) {
  const [fx, fy] = [(x - box.left) / box.width, (y - box.top) / box.height];
  const near = Object.entries({ left: fx, right: 1 - fx, top: fy, bottom: 1 - fy }).sort((p, q) => p[1] - q[1])[0];
  return near[1] < 0.3 ? near[0] : "middle";
}

/** The smallest window. */
const LEAST = { w: 320, h: 220 };
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
/** A window's box, made to fit inside the area. */
export function fit({ x, y, w, h }, area) {
  const [wide, high] = [clamp(w, Math.min(LEAST.w, area.w), area.w), clamp(h, Math.min(LEAST.h, area.h), area.h)];
  return { x: clamp(x, 0, area.w - wide), y: clamp(y, 0, area.h - high), w: wide, h: high };
}
/** The box after its sides (such as "n" or "se") were dragged. The other sides stay where they are. */
export function resized({ x, y, w, h }, sides, dx, dy, area) {
  let [left, top, right, bottom] = [x, y, x + w, y + h];
  if (sides.includes("w")) left = clamp(left + dx, 0, Math.max(0, right - LEAST.w));
  if (sides.includes("e")) right = clamp(right + dx, Math.min(area.w, left + LEAST.w), area.w);
  if (sides.includes("n")) top = clamp(top + dy, 0, Math.max(0, bottom - LEAST.h));
  if (sides.includes("s")) bottom = clamp(bottom + dy, Math.min(area.h, top + LEAST.h), area.h);
  return { x: left, y: top, w: right - left, h: bottom - top };
}
/** What can be used of a stored arrangement, or null. A view is docked or in a window, never both. */
export function restored(stored, known) {
  // A view that is no longer there leaves its room to the others.
  const kept = stored?.tree ? viewsIn(stored.tree).filter((view) => !known.includes(view)).reduce((tree, view) => tree && without(tree, view), stored.tree) : null;
  const tree = usable(kept, known) ? kept : null;
  const isBox = (box) => !!box && [box.x, box.y, box.w, box.h].every(Number.isFinite);
  const taken = new Set(tree ? viewsIn(tree) : []);
  const floats = (Array.isArray(stored?.floats) ? stored.floats : []).filter((f) => {
    if (!isBox(f) || !known.includes(f.view) || taken.has(f.view)) return false;
    return !!taken.add(f.view);
  });
  const boxes = Object.fromEntries(Object.entries(stored?.boxes ?? {}).filter(([view, box]) => known.includes(view) && isBox(box)));
  return tree || floats.length ? { tree, floats, boxes } : null;
}

/**
 * Shows views in `root`: docked side by side, or in windows that float over them.
 * `pane(view)` gives the element of a view, always the same one. `onresize` hears of every step while a view is made larger or smaller.
 */
export function workspace(root, { known, start, pane, changed, key, onresize = () => {} }) {
  const narrow = matchMedia("(max-width: 760px)");
  /** The docked views, or null when every open view floats. */
  let tree = start;
  /** The windows, the one in front last. */
  let floats = [];
  /** Where each view last floated. */
  let boxes = {};
  let last = null;
  /** The view that the page showed before the present one. */
  let before = null;
  if (key) {
    const read = (name) => { try { return JSON.parse(localStorage.getItem(name)); } catch { return null; } };
    // The page kept its panes under other names before it had windows.
    const old = localStorage.getItem(`${key}-alone`);
    const kept = restored(read(`${key}-windows`), known) ?? restored({ tree: old || (old === "" ? read(key) : null) }, known);
    if (kept) ({ tree, floats, boxes } = kept);
  }

  const docked = document.createElement("div");
  docked.className = "docked";
  root.append(docked);
  const frames = new Map();
  /** Where each window was last put. */
  const places = new WeakMap();

  const inTree = () => (tree ? viewsIn(tree) : []);
  const floating = (view) => floats.find((f) => f.view === view);
  const open = () => [...inTree(), ...floats.map((f) => f.view)];
  const shown = () => (narrow.matches ? [open().includes(last) ? last : open()[0]] : open());
  const area = () => ({ w: root.clientWidth, h: root.clientHeight });
  const save = () => { if (key) localStorage.setItem(`${key}-windows`, JSON.stringify({ tree, floats, boxes })); };

  function build(node) {
    if (typeof node === "string") return pane(node);
    const box = document.createElement("div");
    box.className = `halves ${node.dir === "row" ? "across" : "down"}`;
    const [a, b] = [build(node.a), build(node.b)];
    const bar = document.createElement("div");
    bar.className = "divider";
    bar.tabIndex = 0;
    bar.setAttribute("role", "separator");
    bar.setAttribute("aria-label", "Resize");
    bar.setAttribute("aria-orientation", node.dir === "row" ? "vertical" : "horizontal");
    const size = (at) => {
      node.at = Math.min(1 - MIN, Math.max(MIN, at));
      a.style.flex = `${node.at} 1 0`;
      b.style.flex = `${1 - node.at} 1 0`;
      bar.setAttribute("aria-valuenow", String(Math.round(node.at * 100)));
    };
    size(node.at);
    bar.onpointerdown = (event) => {
      event.preventDefault();
      bar.setPointerCapture(event.pointerId);
      bar.onpointermove = (move) => {
        onresize();
        const area = box.getBoundingClientRect();
        size(node.dir === "row" ? (move.clientX - area.left) / area.width : (move.clientY - area.top) / area.height);
      };
      bar.onpointerup = bar.onpointercancel = () => { bar.onpointermove = null; save(); };
    };
    bar.ondblclick = () => { size(0.5); save(); };
    bar.onkeydown = (event) => {
      const step = { ArrowLeft: -0.03, ArrowUp: -0.03, ArrowRight: 0.03, ArrowDown: 0.03 }[event.key];
      if (step) { event.preventDefault(); size(node.at + step); save(); }
    };
    box.append(a, bar, b);
    return box;
  }
  function draw() {
    // An element that moves in the page loses its scroll position. What is folded away has none, and takes the browser long to measure.
    const scrolled = [...root.querySelectorAll("[data-scroll]")].filter((node) => !node.closest("details:not([open])")).map((node) => [node, node.scrollTop, node.scrollLeft, node.matches(".messages, .follow") && node.clientHeight > 0 && node.scrollHeight - node.scrollTop - node.clientHeight < 60]);
    const view = narrow.matches ? shown()[0] : tree;
    if (view) docked.replaceChildren(build(view));
    else {
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = "Every open view is in a window. Drag one to a side to dock it here.";
      docked.replaceChildren(hint);
    }
    docked.firstChild.style.flex = "1 1 0";
    docked.classList.toggle("single", typeof view === "string");
    for (const [name, node] of frames) if (narrow.matches || !floating(name)) { node.remove(); frames.delete(name); }
    if (!narrow.matches) for (const f of floats) if (!frames.has(f.view)) root.append(frame(f.view));
    put();
    // What stood at its newest does so again, also when its new width makes it longer.
    for (const [node, top, left, end] of scrolled) Object.assign(node, { scrollTop: end ? node.scrollHeight : top, scrollLeft: left });
    // A conversation that was not visible before opens at its end.
    const seen = new Set(scrolled.map(([node]) => node));
    for (const node of root.querySelectorAll(".messages")) if (!seen.has(node) && !node.dataset.shown) node.scrollTop = node.scrollHeight;
    changed();
  }
  /** Puts the windows in their places. A window that a smaller page pushed aside goes back when there is room. */
  function put(moving = false) {
    const all = area();
    floats.forEach((f, i) => {
      const node = frames.get(f.view);
      if (!node) return;
      const box = f.full ? { x: 0, y: 0, ...all } : fit(f, all);
      // While it is dragged only its picture moves. A new place would have the browser paint all of it again at each step.
      const was = moving && i === floats.length - 1 ? places.get(node) : null;
      if (was?.w === box.w && was.h === box.h) return void (node.style.translate = `${box.x - was.x}px ${box.y - was.y}px`);
      places.set(node, box);
      Object.assign(node.style, { translate: "", left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px`, zIndex: String(i + 1) });
      node.classList.toggle("front", i === floats.length - 1);
    });
  }
  function frame(view) {
    const node = document.createElement("div");
    node.className = "float";
    // Its share of the page while it was docked does not count here.
    pane(view).style.flex = "";
    node.append(pane(view));
    for (const sides of ["n", "s", "w", "e", "nw", "ne", "sw", "se"]) {
      const grip = document.createElement("div");
      grip.className = `grip ${sides}`;
      grip.addEventListener("pointerdown", (down) => {
        const f = floating(view);
        if (down.button !== 0 || f.full) return;
        const from = fit(f, area());
        front(view);
        follow(down, {
          move: (event) => { onresize(); Object.assign(f, resized(from, sides, event.clientX - down.clientX, event.clientY - down.clientY, area())); put(); },
          done: save,
          undo: () => { Object.assign(f, from); put(); },
        });
      });
      node.append(grip);
    }
    frames.set(view, node);
    return node;
  }
  function front(view) {
    const f = floating(view);
    if (!f || floats.at(-1) === f) return;
    floats = [...floats.filter((other) => other !== f), f];
    put();
    save();
  }
  function set(next) {
    if (typeof tree === "string" && tree !== next) before = tree;
    tree = next;
    save();
    draw();
  }
  /** Takes a view out of the page, and shows another one when it was the only one docked. */
  function undock(view) {
    if (tree === view) return [before, ...known].find((other) => other && other !== view && !floating(other)) ?? null;
    return tree && without(tree, view);
  }
  function float(view) {
    if (narrow.matches) return reveal(view);
    if (floating(view)) return attention(view);
    const all = area();
    const size = { w: Math.min(820, all.w * 0.62), h: Math.min(680, all.h * 0.76) };
    const step = 30 * floats.length;
    const box = boxes[view] ?? { x: (all.w - size.w) / 2 + step, y: (all.h - size.h) / 2 + step, ...size };
    const next = undock(view);
    floats.push({ view, ...fit(box, all) });
    last = view;
    set(next);
  }
  /** Closes the window of a view. The next one opens in the same place. */
  function drop(view) {
    const f = floating(view);
    if (!f) return;
    boxes[view] = { x: f.x, y: f.y, w: f.w, h: f.h };
    floats = floats.filter((other) => other !== f);
  }
  function dock(view, edge = "right") {
    drop(view);
    last = view;
    set(tree ? place(tree, view, null, edge) : view);
  }
  function fill(view) {
    const f = floating(view);
    f.full = !f.full;
    front(view);
    put();
    save();
  }
  /** Shows which pane is meant when it was already on the page. */
  function attention(view) {
    front(view);
    if (narrow.matches || shown().length < 2) return;
    pane(view).animate([{ outline: "2px solid var(--accent)", outlineOffset: "-2px" }, { outline: "2px solid transparent", outlineOffset: "-2px" }], 700);
  }
  /** Makes a view visible: in its window, in place of the one docked view, or beside several. */
  function reveal(view) {
    const [was] = shown();
    last = view;
    if (open().includes(view)) return narrow.matches && was !== view ? draw() : attention(view);
    set(tree && typeof tree !== "string" ? place(tree, view, null, "right") : view);
  }

  /** Follows the pointer until it is released. Escape takes the change back. */
  function follow(down, { move, done, undo }) {
    down.preventDefault();
    root.classList.add("dragging");
    // A mouse tells its place more often than the page is painted. Only the last one counts.
    let latest = null;
    let next = 0;
    const step = () => { const event = latest; latest = null; next = 0; if (event) move(event); };
    const moved = (event) => { latest = event; next ||= requestAnimationFrame(step); };
    const end = (event) => {
      cancelAnimationFrame(next);
      if (event?.type === "pointerup") step();
      for (const [name, work] of [["pointermove", moved], ["pointerup", end], ["pointercancel", end]]) removeEventListener(name, work);
      removeEventListener("keydown", stop);
      root.classList.remove("dragging");
      mark.remove();
      if (event?.type === "pointerup") done(event); else undo();
    };
    const stop = (event) => { if (event.key === "Escape") end(); };
    for (const [name, work] of [["pointermove", moved], ["pointerup", end], ["pointercancel", end]]) addEventListener(name, work);
    addEventListener("keydown", stop);
  }
  const mark = document.createElement("div");
  mark.className = "drop";
  const show = (goal) => {
    if (!goal) return mark.remove();
    Object.assign(mark.style, Object.fromEntries(Object.entries(goal.box).map(([side, value]) => [side, `${value}px`])));
    if (!mark.isConnected) document.body.append(mark);
  };
  /** Lets a view be dragged by its title bar: a window anywhere or to a side, a docked pane to another one. */
  function draggable(bar, view) {
    bar.addEventListener("pointerdown", (down) => {
      if (down.button !== 0 || down.target.closest("button") || narrow.matches) return;
      const f = floating(view);
      if (!f && typeof tree === "string") return;
      let goal = null;
      let moving = false;
      const began = (event) => (moving ||= Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) >= 6);
      if (!f) {
        return follow(down, {
          move: (event) => { if (began(event)) show(goal = find(event.clientX, event.clientY, view)); },
          done: () => { if (goal) set(goal.edge === "middle" ? swap(tree, view, goal.target) : place(tree, view, goal.target, goal.edge)); },
          undo: () => {},
        });
      }
      const old = { ...f };
      const from = fit(f, area());
      // A window that fills the page gets its size back, under the pointer.
      if (f.full) {
        const all = root.getBoundingClientRect();
        Object.assign(from, { x: down.clientX - all.left - from.w / 2, y: 0 });
      }
      follow(down, {
        move: (event) => {
          if (!began(event)) return;
          Object.assign(f, fit({ ...from, x: from.x + event.clientX - down.clientX, y: from.y + event.clientY - down.clientY }, area()), { full: false });
          put(true);
          show(goal = rim(event.clientX, event.clientY, 0));
        },
        done: () => {
          put();
          if (!goal) return save();
          // The window opens where it was before it was dragged to the side.
          Object.assign(f, old);
          dock(view, goal.edge);
        },
        undo: () => { Object.assign(f, { full: false }, old); put(); },
      });
    });
    bar.addEventListener("dblclick", (event) => {
      if (event.target.closest("button") || narrow.matches) return;
      if (floating(view)) fill(view); else if (typeof tree !== "string") float(view);
    });
  }
  const half = (box, edge) => ({
    left: edge === "right" ? box.left + box.width / 2 : box.left,
    top: edge === "bottom" ? box.top + box.height / 2 : box.top,
    width: edge === "left" || edge === "right" ? box.width / 2 : box.width,
    height: edge === "top" || edge === "bottom" ? box.height / 2 : box.height,
  });
  /** The side of the page that the pointer is at. At the top it is less easy: windows are held by their top. */
  function rim(x, y, top = 14) {
    const all = root.getBoundingClientRect();
    const side = x - all.left < 14 ? "left" : all.right - x < 14 ? "right" : y - all.top < top ? "top" : all.bottom - y < 14 ? "bottom" : null;
    return side && { target: null, edge: side, box: half(all, side) };
  }
  function find(x, y, view) {
    const side = rim(x, y);
    if (side) return side;
    const over = document.elementsFromPoint(x, y).map((node) => node.closest(".pane")).find((node) => node && docked.contains(node));
    if (!over || over.dataset.view === view) return null;
    const box = over.getBoundingClientRect();
    const edge = zone(box, x, y);
    return { target: over.dataset.view, edge, box: half(box, edge) };
  }
  narrow.addEventListener("change", draw);
  new ResizeObserver(() => put()).observe(root);

  return {
    draw,
    draggable,
    shown,
    reveal,
    float,
    dock,
    isFloating: (view) => !!floating(view),
    used: (view) => { last = view; front(view); },
    /** The view that was used last, of those that show. */
    current: () => (shown().includes(last) ? last : shown()[0]),
    /** Docks the views of an arrangement, or only the last used one, and closes the rest. */
    arrange(next) {
      const one = open().includes(last) ? last : open()[0];
      for (const { view } of [...floats]) drop(view);
      set(next ?? one);
    },
    hide(view) {
      const next = inTree().includes(view) ? undock(view) : tree;
      drop(view);
      // The page is never empty.
      set(next ?? (floats.length ? null : view));
    },
  };
}

/** The path of an area between two values of each sample, in a box of 100 by 100. A busy PC answers late, so only half a minute without one leaves a gap. */
export function area(samples, end, span, low, high) {
  const x = (at) => (100 - ((end - at) / span) * 100).toFixed(2), y = (part) => (100 - part * 100).toFixed(2);
  const runs = [];
  for (const one of samples) {
    if (!runs.length || one.at - runs.at(-1).at(-1).at > 30_000) runs.push([]);
    runs.at(-1).push(one);
  }
  return runs.map((run) => `M${run.map((one) => `${x(one.at)} ${y(high(one))}`).join("L")}L${run.toReversed().map((one) => `${x(one.at)} ${y(low(one))}`).join("L")}Z`).join("");
}

const HOUR = 3_600_000;
/** When a limit began that starts again then. */
function began(name, resets) {
  if (name === "month") {
    const at = new Date(resets), day = at.getUTCDate();
    at.setUTCMonth(at.getUTCMonth() - 1);
    // A month that is shorter ends earlier.
    if (at.getUTCDate() !== day) at.setUTCDate(0);
    return at.getTime();
  }
  const [, count, unit] = /^(\d+) (day|hour|minute)s?$/.exec(name) ?? [];
  const long = count ? count * { day: 24 * HOUR, hour: HOUR, minute: HOUR / 60 }[unit] : name === "session" ? 5 * HOUR : name === "day" ? 24 * HOUR : /^(week$|This week, )/.test(name) ? 168 * HOUR : 0;
  return long ? resets - long : null;
}
/** How the use of a limit compares with the time that has gone, and where it goes at this rate: the percent at its end, or when it runs out. */
export function paceOf({ name, percent, resets_at }, now) {
  const resets = Date.parse(resets_at ?? ""), start = resets && began(name, resets);
  if (!start || now >= resets) return null;
  const gone = Math.max(0, (now - start) / (resets - start)), gap = percent - gone * 100;
  // Soon after the start a single message would say anything.
  const sure = gone >= 0.05, end = sure ? percent / gone : null;
  return { word: gap > 5 ? "ahead" : gap < -5 ? "under" : "on", gone, end: end !== null && end <= 100 ? end : null, out: end > 100 && percent < 100 ? now + ((100 - percent) / percent) * (now - start) : null };
}
/** What to think of a limit: "ok" lasts until it starts again, "early" runs out before that, "full" is used up. `at` is when it runs out or starts again. */
export function limitState(limit, now) {
  const resets = Date.parse(limit.resets_at ?? "") || null;
  // It started again, and nobody has looked since.
  if (resets && now >= resets) return { state: "ok", percent: 0, gone: null, at: null, end: 0 };
  const { percent } = limit, pace = paceOf(limit, now), all = { percent, gone: pace?.gone ?? null };
  if (percent >= 100) return { state: "full", ...all, at: resets, end: Infinity };
  // Early on, a busy hour looks like too much for the whole week.
  if (pace?.out && percent >= 50) return { state: "early", ...all, at: pace.out, end: Infinity };
  // Without a known length nothing tells how long it lasts.
  if (!pace && percent >= 90) return { state: "early", ...all, at: null, end: Infinity };
  return { state: "ok", ...all, at: null, end: pace?.end ?? percent };
}
const WORRY = ["full", "early", "ok"];
/** Those that hold up the work the longest or the soonest go first. */
const worse = (a, b) => WORRY.indexOf(a.state) - WORRY.indexOf(b.state) || (a.state === "full" ? (b.at ?? Infinity) - (a.at ?? Infinity) || 0 : a.state === "early" ? (a.at ?? 0) - (b.at ?? 0) : b.end - a.end || b.percent - a.percent);
/** The plans for the top of the page, by program: of each account all limits in their own order, and the one that matters most. Of many accounts only the first `most`. */
export function plansAtTop(usage, now, most) {
  return [...Map.groupBy(usage.filter((plan) => plan.windows.length), (plan) => plan.provider)].map(([provider, plans]) => {
    const all = plans.map((plan) => {
      const limits = plan.windows.map((one) => ({ name: one.name, ...limitState(one, now) }));
      return { limits, worst: limits.toSorted(worse)[0] };
    }).sort((a, b) => worse(a.worst, b.worst));
    return { provider, accounts: all.slice(0, most), more: Math.max(0, all.length - most) };
  });
}

// ---- permissions: what an agent does. The numbers are those in the database. Agents get tasks of the first kind and of the last, the others are no tasks. ----
const [CODING, REVIEWS, PLANNING, UPSTREAM] = [1, 2, 3, 6];
const isTask = (id) => ![REVIEWS, PLANNING, UPSTREAM].includes(id);
/** Coding first, then the other tasks, then what is no task. */
export const inOrder = (ids) => [...ids].sort((a, b) => isTask(b) - isTask(a) || a - b);
export const canBeFirst = isTask;
/** A name in the middle of a sentence. */
export const inside = (name) => (/^.[A-Z]/.test(name) ? name : name[0].toLowerCase() + name.slice(1));
/** What a role does, in words. `kinds` are all kinds of work. */
export function roleWords(kinds, works) {
  const name = (id) => inside(kinds.find((one) => one.id === id).name);
  const and = (all) => (all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all.join(""));
  const marks = kinds.filter((one) => isTask(one.id) && one.id !== CODING).map((one) => one.id), own = marks.filter((id) => works.includes(id)).map(name);
  const all = works.includes(CODING) && own.length === marks.length;
  const parts = [works.includes(PLANNING) ? "plans and hands out work" : "", works.includes(CODING) ? (all ? `all coding, including ${and(own)}` : "coding") : "", ...(all ? [] : own),
    ...[REVIEWS, UPSTREAM].filter((id) => works.includes(id) && kinds.some((one) => one.id === id)).map(name)].filter(Boolean);
  const words = parts.join(all ? "; " : ", ");
  return words && words[0].toUpperCase() + words.slice(1);
}
/** An exception, in words. */
export const exceptionWords = (name, value) => (value === "first" ? `gets ${inside(name)} first` : value === "no" ? `no ${inside(name)}` : `also ${inside(name)}`);
/** What the team chose, as the leader wants to see it. `chosen` is in the order in which it was made. */
export function pickChoices(chosen, { find = "", order = "new", who = "" }) {
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const all = chosen.filter((q) => (!who || q.by === who) && words.every((word) => `${q.scene ?? ""} ${q.question} ${q.choice} ${q.by ?? ""} ${q.at ?? ""}`.toLowerCase().includes(word)));
  if (order !== "old") all.reverse();
  const task = (q) => Number((q.at ?? "").slice(2)) || 0;
  return order === "task" ? all.sort((a, b) => task(b) - task(a)) : all;
}
/** Why an agent does what it does: what its role, its model and the agent itself say about each kind of work, from weak to strong, and which of them another one changed. `result` is what the board says. */
export function permissionLayers(result, role, model, agent) {
  const plans = result.some((one) => one.id === PLANNING && one.value === "yes");
  const shown = inOrder(result.map((one) => one.id).filter((id) => id !== PLANNING || plans));
  const from = (id) => result.find((one) => one.id === id).from;
  const lines = (level, value) => shown.filter((id) => value(id)).map((id) => ({ id, value: value(id), by: from(id) === level ? null : from(id) }));
  // A coordinator does no tasks and no reviews, whatever its model does.
  const own = (works) => (id) => (plans && id !== UPSTREAM ? null : works[id]);
  return { role: lines("role", (id) => (role.includes(id) ? "yes" : "no")), model: lines("model", own(model)), agent: lines("agent", own(agent)), result: shown.map((id) => result.find((one) => one.id === id)) };
}
/** Where an agent differs from its role, and who says so. */
export const differs = (result, role) => inOrder(result.map((one) => one.id)).map((id) => result.find((one) => one.id === id)).filter((one) => one.from !== "role" && (one.value === "first" || (one.value === "yes") !== role.includes(one.id)));
