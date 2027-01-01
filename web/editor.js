// Edits Markdown the way it looks, or as raw text. The text field always holds the Markdown.
import { dialog, el, field, icon, ticked } from "./dom.js";
import { inline, parse, table, write } from "./markdown.js";

const BLOCK = /^(P|DIV|H[1-6]|UL|OL|LI|PRE|BLOCKQUOTE|HR)$/;
const isBlock = (node) => BLOCK.test(node.nodeName);
const safe = (href) => /^(https?:|mailto:)/i.test(href);

// ---- Markdown to page. Text goes in as text, never as HTML. ----

const TAGS = { strong: "strong", em: "em", del: "del" };
const words = (nodes) => nodes.map((node) => {
  if (typeof node === "string") return node;
  if (node.t === "br") return el("br");
  if (node.t === "code") return el("code", { textContent: node.v });
  // Pictures and HTML are shown as they are written: nothing is fetched from the internet.
  if (node.t === "raw") return el("span", { className: "kept", contentEditable: "false", textContent: node.v });
  if (node.t !== "a") return el(TAGS[node.t], {}, ...words(node.c));
  const link = el("a", { title: `${node.href}\nCtrl and click opens it` }, ...words(node.c));
  link.dataset.href = node.href;
  if (node.title !== undefined) link.dataset.title = node.title;
  // Without an address it would not look or behave like a link.
  if (safe(node.href)) link.href = node.href;
  return link;
});
const line = (tag, nodes) => el(tag, {}, ...(nodes.length ? words(nodes) : [el("br")]));
const box = (checked) => el("input", { type: "checkbox", checked, contentEditable: "false" });
function show(block) {
  switch (block.type) {
    case "p": return line("p", block.c);
    case "h": return line(`h${block.level}`, block.c);
    case "hr": return el("hr");
    case "raw": return el("pre", { className: "kept", title: "Shown as it is written", textContent: block.text });
    case "code": {
      const node = el("pre", {}, el("code", { textContent: block.text }));
      node.dataset.lang = block.lang;
      return node;
    }
    case "quote": return el("blockquote", {}, ...block.c.map(show));
    default: {
      const list = el(block.ordered ? "ol" : "ul", {}, ...block.items.map((item) => {
        const [first, ...rest] = item.c;
        const flat = first?.type === "p" && !block.loose;
        return el("li", {}, item.check === null ? null : box(item.check), ...(flat ? words(first.c) : first ? [show(first)] : [el("br")]), ...rest.map(show));
      }));
      if (block.loose) list.dataset.loose = "1";
      if (block.ordered && block.start !== 1) list.start = block.start;
      return list;
    }
  }
}

// ---- Markdown to read, as in the chat ----

/** Shows Markdown that nobody edits here. `link` turns plain text into text with links. */
export function formatted(text, link = (part) => [part]) {
  const read = (nodes, inLink = false) => nodes.flatMap((node) => {
    const plain = inLink ? (part) => [part] : link;
    if (typeof node === "string") return plain(node);
    if (node.t === "br") return [el("br")];
    // The number of a task or message is a link, also when it is written as code.
    // So is the path of a shared file. Any other path stays as it is.
    if (node.t === "code") {
      const found = !inLink && /^[TM]-\d+$|^[^\s]*(?:projects|agents|everyone)\/[^\s]+$/.test(node.v) ? link(node.v) : [];
      return found.length === 1 && typeof found[0] !== "string" ? found : [el("code", { textContent: node.v })];
    }
    if (node.t === "raw") return plain(node.v.replace(/^<(https?:.*)>$/, "$1"));
    if (node.t !== "a") return [el(TAGS[node.t], {}, ...read(node.c, inLink))];
    if (!/^https?:/i.test(node.href)) return [...read(node.c, true), " (", ...plain(node.href), ")"];
    return [el("a", { href: node.href, title: node.href, target: "_blank", rel: "noopener noreferrer" }, ...read(node.c, true))];
  });
  const draw = (block) => {
    if (block.type === "hr") return el("hr");
    if (block.type === "p") return el("p", {}, ...read(block.c));
    if (block.type === "h") return el(`h${Math.min(block.level + 2, 6)}`, {}, ...read(block.c));
    if (block.type === "code") return el("pre", {}, el("code", { textContent: block.text }));
    if (block.type === "quote") return el("blockquote", {}, ...block.c.map(draw));
    if (block.type === "list") {
      const list = el(block.ordered ? "ol" : "ul", {}, ...block.items.map(({ check, c: [first, ...rest] }) => el("li", { className: check === null ? "" : "to-do" }, check === null ? null : ticked(check ? "done" : "todo"),
        ...(first?.type === "p" ? read(first.c) : first ? [draw(first)] : []), ...rest.map(draw))));
      if (block.ordered) list.start = block.start;
      return list;
    }
    const found = table(block.text);
    if (!found) return el("p", {}, ...link(block.text));
    const row = (tag, cells) => el("tr", {}, ...cells.map((cell, i) => { const node = el(tag, {}, ...read(cell)); node.style.textAlign = found.align[i]; return node; }));
    return el("div", { className: "wide" }, el("table", {}, el("thead", {}, row("th", found.head)), el("tbody", {}, ...found.rows.map((cells) => row("td", cells)))));
  };
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  // Markdown drops the spaces that lines start with. Here they stay, as people and agents line up code and formulas with them.
  return el("div", { className: "prose formatted" }, ...parse(text).map((block) => draw(block.type === "p" ? { ...block, c: inline(lines.slice(block.from, block.to).join("\n").trimEnd()) } : block)));
}

// ---- page to Markdown ----

function wordsOf(nodes) {
  return nodes.flatMap((node) => {
    if (node.nodeType === Node.TEXT_NODE) return [node.data];
    if (node.nodeType !== Node.ELEMENT_NODE) return [];
    if (node.classList.contains("kept")) return [{ t: "raw", v: node.textContent }];
    const c = () => wordsOf([...node.childNodes]);
    switch (node.nodeName) {
      case "BR": return [{ t: "br" }];
      case "B": case "STRONG": return [{ t: "strong", c: c() }];
      case "I": case "EM": return [{ t: "em", c: c() }];
      case "S": case "STRIKE": case "DEL": return [{ t: "del", c: c() }];
      case "CODE": return [{ t: "code", v: node.textContent }];
      case "A": {
        const href = node.dataset.href ?? node.getAttribute("href") ?? "";
        return href ? [{ t: "a", href, ...(node.dataset.title === undefined ? {} : { title: node.dataset.title }), c: c() }] : c();
      }
      case "INPUT": return [];
      default: return c();
    }
  });
}
/** Browsers end a line with a break that is not meant as one. */
const lineOf = (nodes) => { const all = wordsOf(nodes); while (all.at(-1)?.t === "br") all.pop(); return all; };
const textOf = (node) => [...node.childNodes].map((child) => (child.nodeName === "BR" ? "\n" : child.nodeType === Node.TEXT_NODE ? child.data : textOf(child))).join("");
function blocksOf(nodes) {
  const out = [];
  let loose = [];
  const flush = () => { const c = lineOf(loose); if (c.some((part) => typeof part !== "string" || part.trim())) out.push({ type: "p", c }); loose = []; };
  for (const node of nodes) {
    if (!isBlock(node)) { loose.push(node); continue; }
    flush();
    out.push(...blockOf(node));
  }
  flush();
  return out;
}
function blockOf(node) {
  const inside = [...node.childNodes];
  const name = node.nodeName;
  if (name === "HR") return [{ type: "hr" }];
  if (name === "PRE") return [node.classList.contains("kept") ? { type: "raw", text: textOf(node) } : { type: "code", lang: node.dataset.lang ?? "", text: textOf(node).replace(/\n$/, "") }];
  if (name === "BLOCKQUOTE") return [{ type: "quote", c: blocksOf(inside) }];
  if (name === "UL" || name === "OL") {
    const items = [];
    for (const child of inside) {
      // Browsers put an indented list beside its item instead of in it.
      if (/^[UO]L$/.test(child.nodeName) && items.length) items.at(-1).c.push(...blockOf(child));
      else if (child.nodeName === "LI") items.push({ check: child.querySelector(":scope > input, :scope > p > input")?.checked ?? null, c: blocksOf([...child.childNodes]) });
      else if (child.textContent.trim()) items.push({ check: null, c: blocksOf([child]) });
    }
    return [{ type: "list", ordered: name === "OL", start: node.start ?? 1, loose: !!node.dataset.loose, items }];
  }
  if (inside.some(isBlock)) return blocksOf(inside);
  const c = lineOf(inside);
  if (/^H/.test(name)) return c.length ? [{ type: "h", level: Number(name[1]), c }] : [];
  return c.some((part) => typeof part !== "string" || part.trim()) ? [{ type: "p", c }] : [];
}

/** Shows Markdown in `root` and gives back a function that reads it. What was not touched comes back exactly as it was written. */
function open(root, text) {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const blocks = parse(text);
  const known = new WeakMap();
  root.replaceChildren(...blocks.map((block, index) => {
    const node = show(block);
    known.set(node, { index, written: write(blocksOf([node])), source: lines.slice(block.from, block.to).join("\n") });
    return node;
  }));
  room(root);
  return () => {
    let out = "";
    let last = null;
    let started = false;
    const put = (nodes) => {
      const written = write(blocksOf(nodes));
      if (!written) return;
      const old = nodes.length === 1 ? known.get(nodes[0]) : null;
      const kept = old?.written === written ? old : null;
      if (!started) out = kept?.index === 0 ? "\n".repeat(blocks[0].from) : "";
      else out += last && kept?.index === last.index + 1 ? "\n".repeat(blocks[kept.index].from - blocks[last.index].to + 1) : "\n\n";
      out += kept ? kept.source : written;
      last = kept;
      started = true;
    };
    let loose = [];
    for (const node of root.childNodes) {
      if (!isBlock(node)) { loose.push(node); continue; }
      if (loose.length) put(loose);
      loose = [];
      put([node]);
    }
    if (loose.length) put(loose);
    if (last && last.index === blocks.length - 1) return out + "\n".repeat(lines.length - blocks.at(-1).to);
    return started && (text === "" || text.endsWith("\n")) ? `${out}\n` : out;
  };
}
/** There is always a line to type on, also after a code block. */
function room(root) {
  if (!root.lastElementChild || /^(PRE|HR|BLOCKQUOTE)$/.test(root.lastElementChild.nodeName)) root.append(el("p", {}, el("br")));
}

// ---- the editor ----

const isRaw = () => localStorage.getItem("markdown") === "raw";
/** A text field with id `id` that can show its Markdown formatted. */
export function markdown(id, value, props = {}) {
  const text = field("textarea", id, value, { spellcheck: false, ...props });
  const rich = el("div", { className: "rich", contentEditable: String(!props.readOnly), spellcheck: false, role: "textbox", ariaMultiLine: "true", ariaLabel: props["aria-label"] ?? "" });
  rich.dataset.scroll = `rich-${id}`;
  let read = () => text.value;
  const sync = () => { text.value = read(); };
  const run = (command, detail) => {
    rich.focus();
    // Browsers put the cursor at the start of a line that they turn into a list.
    const spot = getSelection();
    const line = /List$/.test(command) && spot.isCollapsed && at("li, p, h1, h2, h3");
    let left = 0;
    if (line) {
      const range = document.createRange();
      range.setStart(line, 0);
      range.setEnd(spot.anchorNode, spot.anchorOffset);
      left = range.toString().length;
    }
    document.execCommand(command, false, detail);
    if (left) {
      const texts = document.createTreeWalker(at("li, p, h1, h2, h3") ?? rich, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; left -= node.length, node = texts.nextNode()) if (left <= node.length) { spot.collapse(node, left); break; }
    }
    sync();
  };
  const at = (tags) => {
    const node = getSelection().anchorNode;
    const found = (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(tags);
    return found && rich.contains(found) && found !== rich ? found : null;
  };
  const block = (tag) => {
    if (at("blockquote")) run("outdent");
    if (at("li")) run(at("ol") ? "insertOrderedList" : "insertUnorderedList");
    run("formatBlock", tag);
  };
  const toggle = (tag) => block(at(tag) ? "p" : tag);
  const code = () => {
    const now = at("code");
    if (now && !now.closest("pre")) { now.replaceWith(...now.childNodes); return sync(); }
    const words = getSelection().toString();
    if (words.includes("\n")) return block("pre");
    if (words) run("insertHTML", el("code", { textContent: words }).outerHTML);
  };
  const check = () => {
    if (!at("li")) run("insertUnorderedList");
    const item = at("li");
    const old = item?.querySelector(":scope > input");
    if (old) old.remove(); else item?.prepend(box(false));
    sync();
  };
  const link = () => {
    const now = at("a");
    if (!now && getSelection().isCollapsed) return;
    const range = getSelection().getRangeAt(0).cloneRange();
    const address = el("input", { value: now?.dataset.href ?? now?.getAttribute("href") ?? "https://", ariaLabel: "Address" });
    // The page around the editor must not be drawn again while its selection is needed.
    rich.dataset.busy = "1";
    let chosen = null;
    const node = dialog("", el("h1", { textContent: "Link" }), el("form", { className: "stack", onsubmit: (event) => { event.preventDefault(); chosen = address.value.trim(); node.close(); } },
      el("label", {}, "Address", address), el("p", { className: "muted", textContent: "Leave it empty to remove the link." }),
      el("div", { className: "row" }, el("button", { className: "main", textContent: "Save" }), el("button", { type: "button", textContent: "Cancel", onclick: () => node.close() }))));
    address.select();
    node.addEventListener("close", () => {
      delete rich.dataset.busy;
      rich.focus();
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      if (chosen === null) return;
      if (now) {
        if (!chosen) now.replaceWith(...now.childNodes);
        else { now.dataset.href = chosen; if (safe(chosen)) now.href = chosen; else now.removeAttribute("href"); }
        return sync();
      }
      if (chosen) run("createLink", chosen);
    });
  };
  const button = (words, title, onclick, className = "") => el("button", { type: "button", className: `tool ${className}`, title, ariaLabel: title, onclick }, words);
  const tools = el("div", { className: "tools" },
    button("Text", "Normal text", () => block("p")), button("H1", "Big heading", () => toggle("h1")), button("H2", "Heading", () => toggle("h2")), button("H3", "Small heading", () => toggle("h3")),
    button("B", "Bold (Ctrl+B)", () => run("bold"), "b"), button("I", "Italic (Ctrl+I)", () => run("italic"), "i"), button("S", "Crossed out", () => run("strikeThrough"), "s"),
    button(icon("code"), "Code", code), button(icon("link"), "Link (Ctrl+K)", link),
    button(icon("bullets"), "List", () => run("insertUnorderedList")), button(icon("numbers"), "Numbered list", () => run("insertOrderedList")), button(icon("check"), "List with boxes to tick", check),
    button(icon("quote"), "Quote", () => (at("blockquote") ? run("outdent") : run("formatBlock", "blockquote"))), button(icon("line"), "Line", () => { run("insertHorizontalRule"); room(rich); sync(); }));
  // The selection stays where it is while a button is pressed.
  tools.addEventListener("mousedown", (event) => event.preventDefault());

  const pick = (raw) => el("button", { type: "button", textContent: raw ? "Raw" : "Formatted", title: raw ? "The Markdown as plain text" : "The way it looks", onclick: () => { localStorage.setItem("markdown", raw ? "raw" : "rich"); node.fill(); } });
  const picks = [pick(false), pick(true)];
  const node = el("div", { className: "md" }, el("div", { className: "md-bar" }, props.readOnly ? el("span") : tools, el("div", { className: "switch" }, ...picks)), text, rich);
  node.fill = () => {
    const raw = isRaw();
    text.hidden = !raw;
    rich.hidden = raw;
    tools.classList.toggle("off", raw);
    picks.forEach((one, i) => one.setAttribute("aria-pressed", String(!!i === raw)));
    if (!raw) read = open(rich, text.value);
  };

  rich.addEventListener("focus", () => document.execCommand("defaultParagraphSeparator", false, "p"));
  rich.addEventListener("input", (event) => {
    const item = event.inputType === "insertParagraph" && at("li");
    if (item && !item.querySelector(":scope > input") && item.previousElementSibling?.querySelector(":scope > input")) item.prepend(box(false));
    room(rich);
    sync();
  });
  rich.addEventListener("change", sync);
  rich.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link) return;
    event.preventDefault();
    if ((event.ctrlKey || event.metaKey || props.readOnly) && link.href) window.open(link.href, "_blank", "noopener,noreferrer");
  });
  rich.addEventListener("paste", (event) => {
    event.preventDefault();
    const words = event.clipboardData.getData("text/plain").replaceAll("\r\n", "\n");
    if (at("pre")) return run("insertText", words);
    const blocks = parse(words, false).map(show);
    const one = blocks.length === 1 && blocks[0].nodeName === "P" ? blocks[0].innerHTML : null;
    run("insertHTML", one ?? blocks.map((b) => b.outerHTML).join(""));
  });
  rich.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); return link(); }
    if (event.key === "Tab" && at("li")) { event.preventDefault(); return run(event.shiftKey ? "outdent" : "indent"); }
    if (event.key === "Enter" && at("pre") && !event.shiftKey) { event.preventDefault(); return run("insertLineBreak"); }
    if (event.key !== " " || event.ctrlKey) return;
    // Signs typed at the start of a line, as in Markdown.
    const line = at("p");
    const spot = getSelection();
    if (!line || line.closest("li") || !spot.isCollapsed) return;
    const range = document.createRange();
    range.setStart(line, 0);
    range.setEnd(spot.anchorNode, spot.anchorOffset);
    const does = { "#": () => run("formatBlock", "h1"), "##": () => run("formatBlock", "h2"), "###": () => run("formatBlock", "h3"), "-": () => run("insertUnorderedList"), "*": () => run("insertUnorderedList"), "1.": () => run("insertOrderedList"), ">": () => run("formatBlock", "blockquote"), "[]": check }[range.toString()];
    if (!does) return;
    event.preventDefault();
    spot.removeAllRanges();
    spot.addRange(range);
    document.execCommand("delete");
    does();
  });
  // What changed on the board while someone was typing here is drawn afterwards, not under a click on Save.
  rich.addEventListener("blur", () => { if (rich.dataset.stale) setTimeout(() => document.dispatchEvent(new Event("stale")), 500); });
  return node;
}
