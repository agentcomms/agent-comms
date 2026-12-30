/** What the VMs and everything else take of this PC: two graphs, and a line for each VM. */
import { el } from "./dom.js";
import { area } from "./layout.js";

const SPAN = 60 * 60_000;
const gigabytes = (bytes) => `${(bytes / 2 ** 30).toFixed(Math.abs(bytes) < 10 * 2 ** 30 ? 1 : 0)} GB`;
const percent = (value) => `${Math.round(value)}%`;

/** The parts of the memory, from the bottom up, and as a line how high the VMs come if each takes all that is allocated to it. That can be more than this PC has, which is a line too then. */
function memoryParts(top, over) {
  const full = (s) => (s.other + s.allocated) / top, all = (s) => s.total / top;
  return [
    ["other", "", () => 0, (s) => s.other / top],
    ["used", "", (s) => s.other / top, (s) => (s.other + s.used) / top],
    ["spare", "", (s) => (s.other + s.used) / top, (s) => (s.other + s.given) / top],
    ["allocated", "", full, full],
    ...(over ? [["total", "", all, all]] : []),
  ];
}
const CPU = [["cpu", "Processor", () => 0, (s) => s.cpu / 100]];

function graph(name, parts, samples, top, tell) {
  const end = samples.at(-1).at;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const [key, , low, high] of parts) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", `load-${key}`);
    path.setAttribute("d", area(samples, end, SPAN, low, high));
    svg.append(path);
  }
  const hair = el("i", { className: "load-hair", hidden: true }), tip = el("div", { className: "load-tip", hidden: true });
  const plot = el("div", { className: "load-plot" }, svg, hair, tip);
  plot.onpointermove = ({ clientX }) => {
    const box = plot.getBoundingClientRect(), at = end - (1 - (clientX - box.left) / box.width) * SPAN;
    const one = samples.reduce((best, s) => (Math.abs(s.at - at) < Math.abs(best.at - at) ? s : best));
    const left = 100 - ((end - one.at) / SPAN) * 100;
    hair.hidden = tip.hidden = false;
    hair.style.left = `${left}%`;
    tip.style[left > 50 ? "right" : "left"] = `${left > 50 ? 100 - left : left}%`;
    tip.style[left > 50 ? "left" : "right"] = "auto";
    tip.replaceChildren(el("span", { className: "muted", textContent: new Date(one.at).toLocaleTimeString() }), ...tell(one).map(([value, words]) => el("span", {}, el("b", { textContent: value }), ` ${words}`)));
  };
  plot.onpointerleave = () => { hair.hidden = tip.hidden = true; };
  return el("figure", { className: "load-graph" }, el("figcaption", {}, el("h3", { textContent: name }), el("span", { className: "muted", textContent: top })), plot, el("div", { className: "row spread muted" }, el("span", { textContent: "1 hour ago" }), el("span", { textContent: "Now" })));
}
const memoryOf = (s) => [[gigabytes(s.total), "in this PC", ""], [gigabytes(s.free), "free", "free"], [gigabytes(s.total - s.other - s.allocated), "free once the VMs take all that is allocated", ""], [gigabytes(s.allocated), "allocated to the VMs", "allocated"], [gigabytes(s.given), "given to the VMs", "spare"], [gigabytes(s.used), "used by the VMs now", "used"], [gigabytes(s.other), "everything else", "other"]];
const meter = (part, key) => el("span", { className: "load-meter" }, el("i", { className: `load-${key}`, style: `width:${Math.min(100, part * 100)}%` }));

/** `vms` are those of the board, and `title` gives their names there. */
export function loadPanel(samples, now, vms, title) {
  if (!samples.length) return [el("h2", { textContent: "This PC" }), el("p", { className: "muted" }, el("span", { className: "spinner" }), " Measuring")];
  const s = samples.at(-1), top = Math.max(...samples.map((one) => Math.max(one.total, one.other + one.allocated)));
  // What a VM of somebody else may take is not known, so it counts as what it has.
  const rows = now.vms.map((vm) => { const own = vms.find((one) => one.name === vm.name); return { ...vm, own, most: Math.max(own ? own.memory * 2 ** 30 : 0, vm.given, 1) }; }).sort((a, b) => Number(Boolean(b.own)) - Number(Boolean(a.own)) || a.name.localeCompare(b.name));
  return [
    el("h2", { textContent: "This PC" }),
    el("div", { className: "load-graphs" },
      graph("Processor", CPU, samples, `${percent(s.cpu)} now`, (one) => [[percent(one.cpu), "of this PC"]]),
      graph("Memory", memoryParts(top, top > s.total), samples, `Top of the graph: ${gigabytes(top)}`, memoryOf)),
    el("div", { className: "load-key" }, ...memoryOf(s).map(([value, words, key]) => el("span", {}, key ? el("i", { className: `load-${key}` }) : null, el("b", { textContent: value }), ` ${words}`))),
    top > s.total ? el("p", { className: "muted", textContent: `More is allocated than this PC has. The dashed line is its ${gigabytes(s.total)}.` }) : null,
    now.known ? null : el("p", { className: "muted", textContent: "This PC does not say what its VMs take, so they count as everything else." }),
    rows.length ? el("div", { className: "wide" }, el("table", { className: "load-table" },
      el("thead", {}, el("tr", {}, ...["VM", "Processor", "Memory"].map((textContent) => el("th", { textContent })))),
      el("tbody", {}, ...rows.map((vm) => el("tr", {},
        el("td", {}, vm.own ? title(vm.name) : vm.name, vm.own ? null : el("span", { className: "muted", textContent: " not of the board" })),
        el("td", {}, meter((vm.cpu ?? 0) / 100, "cpu"), vm.cpu === null ? "-" : `${vm.cpu.toFixed(1)}%`),
        el("td", {}, el("span", { className: "load-meter" }, el("i", { className: "load-used", style: `width:${((vm.used ?? vm.given) / vm.most) * 100}%` }), el("i", { className: "load-spare", style: `width:${((vm.given - (vm.used ?? vm.given)) / vm.most) * 100}%` })),
          [vm.used === null ? null : `${gigabytes(vm.used)} used`, `${gigabytes(vm.given)} given`, vm.own ? `${vm.own.memory} GB allocated` : null].filter(Boolean).join(", "))))))) : null,
  ];
}
