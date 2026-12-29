// A terminal on the page. What it shows and what is typed go nowhere else: not to storage, and not to the board's database.
import { el } from "./dom.js";
import { COLUMNS, keysOf, LINES, Screen } from "./screen.js";

/** A terminal on the page. `send` gets what is typed. */
export function terminal(send) {
  const screen = new Screen(COLUMNS, LINES, send);
  const node = el("pre", { className: "terminal", tabIndex: 0, role: "textbox", "aria-label": "Terminal", "aria-multiline": "true" });
  let waits = false;
  const draw = () => {
    waits = false;
    // Drawing takes away what somebody is just marking to copy it.
    if (node.contains(getSelection().anchorNode) && !getSelection().isCollapsed) return void later(300);
    node.replaceChildren(...screen.drawn().flatMap((pieces) => [...pieces.map(({ text, style, link, here }) => {
      const className = [style, here ? "here" : ""].filter(Boolean).join(" ");
      return link ? el("a", { href: link, target: "_blank", rel: "noreferrer noopener", className, textContent: text }) : className ? el("span", { className, textContent: text }) : text;
    }), "\n"]));
  };
  const later = (ms) => { if (!waits) { waits = true; setTimeout(draw, ms); } };
  node.onkeydown = (event) => {
    // Ctrl+C copies what is marked, as everywhere else.
    if (event.ctrlKey && event.key === "c" && !getSelection().isCollapsed) return;
    // A link that has the focus opens with Enter.
    if (event.target !== node && event.key === "Enter") return;
    const keys = keysOf(event, screen.arrows);
    if (keys === null) return;
    event.preventDefault();
    event.stopPropagation();
    send(keys);
  };
  const paste = (words) => {
    const text = words.replace(/\r?\n/g, "\r").replaceAll("\x1b", "");
    send(screen.pastes ? `\x1b[200~${text}\x1b[201~` : text);
  };
  node.onpaste = (event) => {
    event.preventDefault();
    paste(event.clipboardData.getData("text"));
  };
  draw();
  return { node, paste, write(data) { screen.write(data); later(30); } };
}
