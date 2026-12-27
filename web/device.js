// The sign-in of Codex: a link and a one-time code. They are only in this window, never in the rest of the page.
import { act, call, dialog, el, icon } from "./dom.js";

/** Opens the window and starts a sign-in in the VM of this member. `done` runs once somebody is signed in. */
export function signInWithCode(seat, done) {
  const body = el("div", { className: "stack" });
  const node = dialog("sign-in", el("div", { className: "stack" },
    el("div", { className: "row spread nowrap" }, el("h1", { textContent: `Sign in for ${seat}` }), el("button", { className: "tool", "aria-label": "Close", onclick: () => node.close() }, icon("close"))), body));
  let closed = false;
  let shown = "";
  let timer;
  const start = act(async (event) => {
    if (event) event.target.disabled = true;
    draw(await call("device_start", { seat }));
  });
  const again = (words, className = "") => el("button", { className, textContent: words, onclick: start });
  const draw = (now) => {
    if (closed || JSON.stringify(now) === shown) return;
    shown = JSON.stringify(now);
    body.replaceChildren(...{
      starting: () => [el("p", { textContent: "Asking OpenAI for a code..." })],
      open: () => [
        el("p", { textContent: "Open the link, sign in to ChatGPT, and type this code." }),
        el("p", { className: "one-time", textContent: now.code }),
        el("div", { className: "row" },
          el("button", { className: "primary", textContent: "Open the link", onclick: () => window.open(now.link, "_blank", "noopener,noreferrer") }),
          el("button", { textContent: "Copy the code", onclick: act(async ({ target }) => { await navigator.clipboard.writeText(now.code); target.textContent = "Copied"; }) }),
          again("New code")),
        el("p", { className: "muted", textContent: `${now.link} - the code works until ${new Date(now.until).toLocaleTimeString([], { timeStyle: "short" })}.` }),
        el("p", { className: "muted", textContent: "If OpenAI refuses the code: allow device sign-in in ChatGPT under Settings, Security, then try again. In a workspace, its admin allows it." })],
      done: () => [el("p", { textContent: `Signed in. ${seat} uses your ChatGPT plan now.` }), el("div", { className: "row" }, el("button", { className: "primary", textContent: "Close", onclick: () => node.close() }))],
      failed: () => [el("p", { textContent: now.note }), el("div", { className: "row" }, again("Try again", "primary"))],
      none: () => [el("p", { textContent: "This sign-in has ended." }), el("div", { className: "row" }, again("Try again", "primary"))],
    }[now.state]());
    if (now.state === "done") done();
  };
  const look = async () => {
    // A board that is away for a moment is asked again.
    try { if (shown) draw(await call("device_state", { seat })); } catch {}
    if (!closed) timer = setTimeout(look, 1500);
  };
  node.addEventListener("close", () => {
    closed = true;
    clearTimeout(timer);
    call("device_end", { seat }).catch(() => {});
  });
  void start();
  timer = setTimeout(look, 1500);
}
