// Markdown as data, and back. It works without a page, so it can be tested.
// Inline: a string, or { t: "strong" | "em" | "del" | "a", c } | { t: "code" | "raw", v } | { t: "br" }.
// Blocks: p, h, list, code, quote, hr, and raw for what is kept as it is written, such as a table.

const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( {1,4}(?=\S)|\s*$)(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))??(?:[ \t]+#+)?[ \t]*$/;
const HTML = /^ {0,3}<(?:!--|\/?[a-z][a-z0-9-]*(?=[\s/>]|$))/i;
const DEFINITION = /^ {0,3}\[[^\]]+\]:/;
const blank = (line) => line === undefined || !line.trim();
const isTable = (lines, i) => lines[i].includes("|") && /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(lines[i + 1] ?? "") && lines[i + 1].includes("|");
/** Whether a line ends the paragraph above it. */
const breaks = (lines, i) => {
  const item = ITEM.exec(lines[i]);
  return FENCE.test(lines[i]) || RULE.test(lines[i]) || HEADING.test(lines[i]) || HTML.test(lines[i]) || /^ {0,3}>/.test(lines[i]) || (item && item[4] && (/[-*+]/.test(item[2]) || parseInt(item[2]) === 1)) || isTable(lines, i);
};

/** The blocks of a text. Each has `from` and `to`, the lines it was written on. */
export function parse(text, top = true) {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const out = [];
  let i = 0;
  const add = (block, to) => { out.push({ ...block, from: i, to }); i = to; };
  const raw = (to) => add({ type: "raw", text: lines.slice(i, to).join("\n") }, to);
  if (top && lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) raw(end + 1);
  }
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }
    let end = i + 1;
    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
      while (end < lines.length && !close.test(lines[end])) end++;
      const pad = line.search(/\S/);
      add({ type: "code", lang: fence[2].trim(), text: lines.slice(i + 1, end).map((l) => l.replace(new RegExp(`^ {0,${pad}}`), "")).join("\n") }, Math.min(end + 1, lines.length));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { add({ type: "h", level: heading[1].length, c: inline(heading[2] ?? "") }, end); continue; }
    if (RULE.test(line)) { add({ type: "hr" }, end); continue; }
    if (/^ {0,3}>/.test(line)) {
      while (end < lines.length && /^ {0,3}>/.test(lines[end])) end++;
      add({ type: "quote", c: parse(lines.slice(i, end).map((l) => l.replace(/^ {0,3}> ?/, "")).join("\n"), false) }, end);
      continue;
    }
    if (ITEM.test(line)) { const list = readList(lines, i); add(list.block, list.end); continue; }
    if (/^(?: {4}|\t)/.test(line)) {
      while (end < lines.length && /^(?: {4}|\t)/.test(lines[end])) end++;
      raw(end);
      continue;
    }
    if (DEFINITION.test(line)) { raw(end); continue; }
    if (HTML.test(line) || isTable(lines, i)) {
      while (end < lines.length && !blank(lines[end])) end++;
      raw(end);
      continue;
    }
    let level = 0;
    while (end < lines.length && !blank(lines[end])) {
      const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[end]);
      if (under) { level = under[1][0] === "=" ? 1 : 2; break; }
      if (breaks(lines, end)) break;
      end++;
    }
    const words = lines.slice(i, end).map((l) => l.trimStart()).join("\n").trimEnd();
    add(level ? { type: "h", level, c: inline(words.replaceAll("\n", " ")) } : { type: "p", c: inline(words) }, level ? end + 1 : end);
  }
  return out;
}
/** The cells of a table that was kept as it is written, or null when the text is no table. */
export function table(text) {
  const lines = text.split("\n");
  if (lines.length < 2 || !isTable(lines, 0)) return null;
  const cells = (line) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
  const align = cells(lines[1]).map((c) => (/^:.*:$/.test(c) ? "center" : c.endsWith(":") ? "right" : ""));
  const [head, , ...rows] = lines.map((line) => align.map((_, i) => inline(cells(line)[i] ?? "")));
  return { align, head, rows };
}
function readList(lines, start) {
  const first = ITEM.exec(lines[start]);
  const ordered = /\d/.test(first[2]);
  const kind = first[2].at(-1);
  const items = [];
  let loose = false;
  let i = start;
  let end = start;
  while (i < lines.length) {
    const found = ITEM.exec(lines[i]);
    if (!found || found[2].at(-1) !== kind || /\d/.test(found[2]) !== ordered || RULE.test(lines[i])) break;
    if (items.length && end < i) loose = true;
    const indent = found[1].length + found[2].length + (found[4] ? found[3].length : 1);
    const inside = [found[4]];
    for (i++; i < lines.length; i++) {
      if (blank(lines[i])) {
        // A gap belongs to the item only when the item goes on after it.
        let next = i;
        while (next < lines.length && blank(lines[next])) next++;
        if (next >= lines.length || lines[next].search(/\S/) < indent) break;
        inside.push(...lines.slice(i, next).fill(""));
        i = next - 1;
      } else if (lines[i].search(/\S/) >= indent) inside.push(lines[i].slice(indent));
      else if (!blank(lines[i - 1]) && !ITEM.test(lines[i]) && !breaks(lines, i)) inside.push(lines[i].trimStart());
      else break;
    }
    end = i;
    const check = /^\[([ xX])\] (?=\S)/.exec(inside[0]);
    if (check) inside[0] = inside[0].slice(4);
    items.push({ check: check ? check[1] !== " " : null, c: parse(inside.join("\n"), false) });
    while (i < lines.length && blank(lines[i])) i++;
  }
  return { end, block: { type: "list", ordered, start: ordered ? parseInt(first[2]) : 1, loose, items } };
}

const LINK = /^\[((?:[^[\]\\]|\\.|\[[^[\]]*\])*)\]\([ \t]*(<[^>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:[ \t]+"([^"\n]*)")?[ \t]*\)/;
const KEPT = /^(?:!\[[^\]\n]*\]\([^)\n]*\)|<(?:https?:|mailto:)[^\s>]*>|<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>|<!--.*?-->)/i;
const word = (char) => !!char && /[\p{L}\p{N}_]/u.test(char);
const space = (char) => !char || /\s/.test(char);
/** Where the marker that opened at `from` is closed, or -1. */
function closer(text, from, mark) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "`") {
      const run = /^`+/.exec(text.slice(i))[0];
      const close = codeEnd(text, i + run.length, run.length);
      i = close < 0 ? i + run.length - 1 : close + run.length - 1;
      continue;
    }
    if (text[i] !== mark[0]) continue;
    let run = 1;
    while (text[i + run] === mark[0]) run++;
    const fits = mark.length === 1 ? run !== 2 : run >= mark.length;
    if (fits && i > from && !space(text[i - 1]) && (mark[0] !== "_" || !word(text[i + run]))) return i + (run > mark.length ? run - mark.length : 0);
    i += run - 1;
  }
  return -1;
}
function codeEnd(text, from, length) {
  for (const found of text.slice(from).matchAll(/`+/g)) if (found[0].length === length) return from + found.index;
  return -1;
}
export function inline(text) {
  const out = [];
  let plain = "";
  const add = (node) => { if (plain) out.push(plain); plain = ""; out.push(node); };
  for (let i = 0; i < text.length;) {
    const rest = text.slice(i);
    const gap = /^(?:\\| {2,})\n/.exec(rest);
    if (gap) { add({ t: "br" }); i += gap[0].length; continue; }
    if (rest[0] === "\\" && /[!-/:-@[-`{-~]/.test(rest[1] ?? "")) { plain += rest[1]; i += 2; continue; }
    if (rest[0] === "`") {
      const run = /^`+/.exec(rest)[0];
      const end = codeEnd(text, i + run.length, run.length);
      if (end < 0) { plain += run; i += run.length; continue; }
      const v = text.slice(i + run.length, end).replaceAll("\n", " ");
      add({ t: "code", v: /^ .*[^ ].* $/.test(v) || /^ `|` $/.test(v) ? v.slice(1, -1) : v });
      i = end + run.length;
      continue;
    }
    const kept = KEPT.exec(rest);
    if (kept) { add({ t: "raw", v: kept[0] }); i += kept[0].length; continue; }
    const link = rest[0] === "[" && LINK.exec(rest);
    if (link) {
      add({ t: "a", href: link[2].replace(/^<(.*)>$/, "$1"), ...(link[3] === undefined ? {} : { title: link[3] }), c: inline(link[1]) });
      i += link[0].length;
      continue;
    }
    const mark = /^(?:\*\*|__|~~|\*|_)/.exec(rest)?.[0];
    if (mark && !space(rest[mark.length]) && (mark[0] !== "_" || !word(text[i - 1]))) {
      const end = closer(text, i + mark.length, mark);
      if (end > 0) {
        add({ t: mark === "~~" ? "del" : mark.length === 2 ? "strong" : "em", c: inline(text.slice(i + mark.length, end)) });
        i = end + mark.length;
        continue;
      }
    }
    const step = mark ?? String.fromCodePoint(rest.codePointAt(0));
    plain += step;
    i += step.length;
  }
  if (plain) out.push(plain);
  return out;
}

/** Joins what belongs together, and moves spaces out of bold and the like, where Markdown does not allow them. */
export function tidy(nodes, inside = []) {
  const flat = nodes.flatMap((node) => {
    if (typeof node === "string" || !node.c) return node.t === "code" && !node.v ? [] : [node];
    const c = tidy(node.c, [...inside, node.t]);
    if (!c.length) return [];
    if (inside.includes(node.t)) return c;
    const before = typeof c[0] === "string" ? /^\s*/.exec(c[0])[0] : "";
    if (before) c[0] = c[0].slice(before.length);
    const after = typeof c.at(-1) === "string" ? /\s*$/.exec(c.at(-1))[0] : "";
    if (after) c[c.length - 1] = c.at(-1).slice(0, -after.length);
    const left = c.filter((part) => part !== "");
    return [before, ...(left.length ? [{ ...node, c: left }] : []), after];
  });
  const out = [];
  for (const node of flat) {
    const last = out.at(-1);
    if (node === "") continue;
    if (typeof node === "string" && typeof last === "string") out[out.length - 1] = last + node;
    else if (node.c && last?.t === node.t && last.href === node.href) out[out.length - 1] = { ...last, c: tidy([...last.c, ...node.c], [...inside, node.t]) };
    else out.push(node);
  }
  return out;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MARKS = { strong: "**", em: "*", del: "~~" };
function put(nodes, safe) {
  return nodes.map((node) => {
    if (typeof node === "string") return safe ? node.replace(/[\\`*_[\]<~]/g, "\\$&") : node;
    if (node.t === "br") return "\\\n";
    if (node.t === "raw") return node.v;
    if (node.t === "code") {
      const longest = Math.max(0, ...[...node.v.matchAll(/`+/g)].map((run) => run[0].length));
      const mark = "`".repeat(longest + 1);
      const pad = /^`|`$|^ .*[^ ].* $/.test(node.v) ? " " : "";
      return mark + pad + node.v + pad + mark;
    }
    if (node.t === "a") return `[${put(node.c, safe)}](${/[\s()]/.test(node.href) ? `<${node.href}>` : node.href}${node.title === undefined ? "" : ` "${node.title}"`})`;
    return MARKS[node.t] + put(node.c, safe) + MARKS[node.t];
  }).join("");
}
/** Text as Markdown. It gets backslashes only when it would mean something else without them. */
export function writeInline(nodes) {
  const clean = tidy(nodes);
  const short = put(clean, false);
  return same(inline(short), clean) ? short : put(clean, true);
}
const pad = (text, by) => text.split("\n").map((line, i) => (i && line ? by + line : line)).join("\n");
function paragraph(nodes) {
  const text = writeInline(nodes).trim();
  const read = parse(text, false);
  if (!text || (read.length === 1 && read[0].type === "p")) return text;
  // A line that starts like a heading, a list or a quote, but is only text.
  return text.split("\n").map((line) => line.replace(/^(\s*)(?:(\d+)([.)])|([#>+=|-]))/, (_, gap, number, dot, sign) => `${gap}${number ? `${number}\\${dot}` : `\\${sign}`}`)).join("\n");
}
export function writeBlock(block) {
  switch (block.type) {
    case "p": return paragraph(block.c);
    case "h": return `${"#".repeat(block.level)} ${writeInline(block.c).replace(/\\?\n/g, " ").trim()}`.trim();
    case "hr": return "---";
    case "raw": return block.text;
    case "quote": return write(block.c).split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
    case "code": {
      const longest = Math.max(2, ...[...block.text.matchAll(/^ {0,3}(`{3,})/gm)].map((run) => run[1].length));
      const mark = "`".repeat(longest + 1);
      return `${mark}${block.lang}\n${block.text}${block.text ? "\n" : ""}${mark}`;
    }
    case "list": return block.items.map((item, i) => {
      const mark = block.ordered ? `${block.start + i}. ` : "- ";
      const inside = item.c.map(writeBlock).filter(Boolean).reduce((all, text, j) => (j === 0 ? text : `${all}${!block.loose && item.c[j].type === "list" ? "\n" : "\n\n"}${text}`), "");
      return `${mark}${item.check === null ? "" : `[${item.check ? "x" : " "}] `}${pad(inside, " ".repeat(mark.length))}`.trimEnd();
    }).join(block.loose ? "\n\n" : "\n");
    default: return "";
  }
}
export const write = (blocks) => blocks.map(writeBlock).filter(Boolean).join("\n\n");

/** The files of a message stand at its end, so that agents read there how to get them, and the page shows them as pictures and links. */
const FILES = "Attached. `board pull PATH` puts a file in ~/src/.board/PATH:";
export const withFiles = (text, paths) => (paths.length ? [text, `${FILES}\n${paths.map((path) => `- ${path}`).join("\n")}`].filter(Boolean).join("\n\n") : text);
/** The words of a message, and the files that were attached to it. */
export function splitFiles(text) {
  const at = text.lastIndexOf(`${FILES}\n`);
  const paths = at < 0 ? [] : text.slice(at + FILES.length + 1).trimEnd().split("\n");
  return paths.length && paths.every((line) => line.startsWith("- messages/")) ? { text: text.slice(0, at).trimEnd(), paths: paths.map((line) => line.slice(2)) } : { text, paths: [] };
}
/** Where an attached file is kept. Agents type its path in a shell, so it has no spaces or signs in it. */
export function attachedPath(name, now, taken) {
  const plain = name.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+/, "").slice(-80) || "file";
  const [day, hour] = new Date(now).toISOString().split("T");
  for (let n = 1; ; n++) {
    const path = `messages/${day}/${hour.slice(0, 8).replaceAll(":", "")}-${n > 1 ? `${n}-` : ""}${plain}`;
    if (!taken.includes(path)) return path;
  }
}
