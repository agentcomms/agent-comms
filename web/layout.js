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

/** Shows panes in `root`. `pane(view)` gives the element of a view, always the same one. */
export function workspace(root, { known, start, pane, changed, key }) {
  const narrow = matchMedia("(max-width: 760px)");
  let tree = start;
  // One view at a time, until the leader picks an arrangement of several.
  let alone = key ? localStorage.getItem(`${key}-alone`) ?? known[0] : null;
  if (!known.includes(alone)) alone = null;
  let last = null;
  try {
    const stored = key && JSON.parse(localStorage.getItem(key));
    if (stored && usable(stored, known)) tree = stored;
  } catch { /* A broken stored layout is replaced by the default one. */ }

  const single = () => alone ?? (narrow.matches ? last ?? viewsIn(tree)[0] : null);
  const shown = () => (single() ? [single()] : viewsIn(tree));
  const save = () => {
    if (!key) return;
    localStorage.setItem(key, JSON.stringify(tree));
    localStorage.setItem(`${key}-alone`, alone ?? "");
  };

  function build(node) {
    if (typeof node === "string") return pane(node);
    const box = document.createElement("div");
    box.className = `split ${node.dir === "row" ? "across" : "down"}`;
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
    // An element that moves in the page loses its scroll position.
    const scrolled = [...root.querySelectorAll("[data-scroll]")].map((node) => [node, node.scrollTop, node.scrollLeft]);
    root.replaceChildren(build(single() ?? tree));
    root.firstChild.style.flex = "1 1 0";
    root.classList.toggle("single", !!single());
    for (const [node, top, left] of scrolled) Object.assign(node, { scrollTop: top, scrollLeft: left });
    // A conversation that was not visible before opens at its end.
    const known = new Set(scrolled.map(([node]) => node));
    for (const node of root.querySelectorAll(".messages")) if (!known.has(node)) node.scrollTop = node.scrollHeight;
    changed();
  }
  function set(next) {
    tree = next;
    save();
    draw();
  }

  const mark = document.createElement("div");
  mark.className = "drop";
  /** Lets a pane be dragged by its title bar to an edge or the middle of another pane. */
  function draggable(bar, view) {
    bar.addEventListener("pointerdown", (down) => {
      if (down.button !== 0 || down.target.closest("button") || single()) return;
      down.preventDefault();
      let goal = null;
      let moving = false;
      const move = (event) => {
        if (!moving && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 6) return;
        if (!moving) {
          moving = true;
          document.body.append(mark);
          root.classList.add("dragging");
        }
        goal = find(event.clientX, event.clientY, view);
        mark.hidden = !goal;
        if (goal) Object.assign(mark.style, Object.fromEntries(Object.entries(goal.box).map(([side, value]) => [side, `${value}px`])));
      };
      const end = (event) => {
        for (const [name, work] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) removeEventListener(name, work);
        removeEventListener("keydown", stop);
        mark.remove();
        root.classList.remove("dragging");
        if (event?.type !== "pointerup" || !moving || !goal) return;
        set(goal.edge === "middle" ? swap(tree, view, goal.target) : place(tree, view, goal.target, goal.edge));
      };
      const stop = (event) => { if (event.key === "Escape") end(); };
      for (const [name, work] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) addEventListener(name, work);
      addEventListener("keydown", stop);
    });
    bar.addEventListener("dblclick", (event) => { if (!event.target.closest("button")) toggleAlone(view); });
  }
  function find(x, y, view) {
    const all = root.getBoundingClientRect();
    const half = (box, edge) => ({
      left: edge === "right" ? box.left + box.width / 2 : box.left,
      top: edge === "bottom" ? box.top + box.height / 2 : box.top,
      width: edge === "left" || edge === "right" ? box.width / 2 : box.width,
      height: edge === "top" || edge === "bottom" ? box.height / 2 : box.height,
    });
    const rim = 14;
    const side = x - all.left < rim ? "left" : all.right - x < rim ? "right" : y - all.top < rim ? "top" : all.bottom - y < rim ? "bottom" : null;
    if (side) return { target: null, edge: side, box: half(all, side) };
    const over = document.elementFromPoint(x, y)?.closest?.(".pane");
    if (!over || !root.contains(over) || over.dataset.view === view) return null;
    const box = over.getBoundingClientRect();
    const edge = zone(box, x, y);
    return { target: over.dataset.view, edge, box: half(box, edge) };
  }
  function toggleAlone(view) {
    alone = alone ? null : view;
    save();
    draw();
  }
  narrow.addEventListener("change", draw);

  return {
    draw,
    draggable,
    toggleAlone,
    shown,
    isAlone: () => !!alone,
    used: (view) => { last = view; },
    arrange: (next) => { alone = null; set(next); },
    /** Makes a view visible without disturbing the others. */
    reveal(view) {
      last = view;
      if (shown().includes(view)) return;
      if (single()) { if (alone) alone = view; save(); return draw(); }
      set(place(tree, view, null, "right"));
    },
    hide(view) {
      if (alone) {
        if (alone === view) alone = known.find((other) => other !== view);
        save();
        return draw();
      }
      const rest = without(tree, view);
      if (rest) set(rest); else draw();
    },
  };
}
