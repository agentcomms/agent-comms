// The screen of a small terminal, enough for a program that asks somebody to sign in. It knows nothing of the page, so it can be tested without one.

/** The size that the VM is told: see terminalCommand in src/vms.ts. */
export const [COLUMNS, LINES] = [90, 24];
const COLOURS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
/** Only links to the web can be opened. */
const web = (link) => (/^https:\/\/[^\s"'<>]+$/.test(link) ? link : "");

export class Screen {
  constructor(columns = COLUMNS, lines = LINES, answer = () => {}) {
    Object.assign(this, { columns, lines, answer, rest: "", decoder: new TextDecoder(), hidden: false, pastes: false, arrows: "[" });
    this.reset();
  }
  reset() {
    Object.assign(this, { x: 0, y: 0, style: "", link: "", saved: [0, 0], top: 0, bottom: this.lines - 1, wraps: false });
    this.rows = Array.from({ length: this.lines }, () => this.blank());
  }
  blank() { return { cells: Array.from({ length: this.columns }, () => ({ text: " ", style: "", link: "" })), goesOn: false }; }
  /** Takes what came from the VM, also when it ends in the middle of a letter or a command. */
  write(data) {
    let text = this.rest + (typeof data === "string" ? data : this.decoder.decode(data, { stream: true }));
    this.rest = "";
    while (text) {
      if (text[0] === "\x1b") {
        const found = /^\x1b(?:\[([<=>?]?)([\d;:]*)([ -/]*)([@-~])|\]([^\x07\x1b]*)(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]+[0-~]|([0-OQ-WYZ\\`-~]))/.exec(text);
        if (!found) {
          // The rest of it is still on its way. What never becomes a command is left out.
          if (text.length < 8192 && /^\x1b(?:$|\[[\d;:<=>? -/]*$|\]|[PX^_]|[ -/]+$)/.test(text)) return void (this.rest = text);
          text = text.slice(1);
          continue;
        }
        const [all, mark, numbers, between, end, words, short] = found;
        text = text.slice(all.length);
        if (end) { if (!between) this.command(mark, numbers.split(/[;:]/).map(Number), end); }
        else if (words !== undefined) this.told(words);
        else if (short) this.short(short);
        continue;
      }
      const char = String.fromCodePoint(text.codePointAt(0));
      text = text.slice(char.length);
      this.put(char);
    }
  }
  put(char) {
    if (char === "\r") [this.x, this.wraps] = [0, false];
    else if (char === "\n") this.down();
    else if (char === "\b") [this.x, this.wraps] = [Math.max(0, this.x - 1), false];
    else if (char === "\t") this.x = Math.min(this.columns - 1, (this.x >> 3) * 8 + 8);
    else if (char >= " " && char !== "\x7f") {
      if (this.wraps) {
        this.rows[this.y].goesOn = true;
        this.x = 0;
        this.down();
      }
      this.rows[this.y].cells[this.x] = { text: char, style: this.style, link: this.link };
      if (this.x === this.columns - 1) this.wraps = true;
      else this.x++;
    }
  }
  down() {
    this.wraps = false;
    if (this.y === this.bottom) this.scroll(1);
    else if (this.y < this.lines - 1) this.y++;
  }
  scroll(count, from = this.top) {
    for (let i = 0; i < Math.min(Math.abs(count), this.lines); i++) {
      if (count > 0) { this.rows.splice(from, 1); this.rows.splice(this.bottom, 0, this.blank()); }
      else { this.rows.splice(this.bottom, 1); this.rows.splice(from, 0, this.blank()); }
    }
  }
  wipe(row, from, to) {
    const { cells } = this.rows[row];
    for (let x = from; x < to; x++) cells[x] = { text: " ", style: "", link: "" };
    if (to === this.columns) this.rows[row].goesOn = false;
  }
  command(mark, numbers, end) {
    const n = Math.max(1, numbers[0] || 1);
    const go = (x, y) => { [this.x, this.y, this.wraps] = [Math.max(0, Math.min(this.columns - 1, x)), Math.max(0, Math.min(this.lines - 1, y)), false]; };
    if (mark === "?") {
      if (end !== "h" && end !== "l") return;
      const on = end === "h";
      for (const mode of numbers) {
        if (mode === 25) this.hidden = !on;
        if (mode === 2004) this.pastes = on;
        if (mode === 1) this.arrows = on ? "O" : "[";
        if (mode === 1049 || mode === 47) this.reset();
      }
      return;
    }
    if (mark) return;
    switch (end) {
      case "A": return go(this.x, this.y - n);
      case "B": case "e": return go(this.x, this.y + n);
      case "C": case "a": return go(this.x + n, this.y);
      case "D": return go(this.x - n, this.y);
      case "E": return go(0, this.y + n);
      case "F": return go(0, this.y - n);
      case "G": case "`": return go(n - 1, this.y);
      case "d": return go(this.x, n - 1);
      case "H": case "f": return go((numbers[1] || 1) - 1, n - 1);
      case "J":
        if (!numbers[0]) { this.wipe(this.y, this.x, this.columns); for (let y = this.y + 1; y < this.lines; y++) this.wipe(y, 0, this.columns); }
        else if (numbers[0] === 1) { for (let y = 0; y < this.y; y++) this.wipe(y, 0, this.columns); this.wipe(this.y, 0, this.x + 1); }
        else for (let y = 0; y < this.lines; y++) this.wipe(y, 0, this.columns);
        return;
      case "K": return this.wipe(this.y, numbers[0] ? 0 : this.x, numbers[0] === 1 ? this.x + 1 : this.columns);
      case "X": return this.wipe(this.y, this.x, Math.min(this.columns, this.x + n));
      case "P": case "@": {
        const { cells } = this.rows[this.y];
        const blanks = () => this.blank().cells.slice(0, Math.min(n, this.columns - this.x));
        if (end === "P") { cells.splice(this.x, n); cells.push(...blanks()); } else { cells.splice(this.x, 0, ...blanks()); cells.length = this.columns; }
        return;
      }
      case "L": return this.scroll(-n, this.y);
      case "M": return this.scroll(n, this.y);
      case "S": return this.scroll(n);
      case "T": return this.scroll(-n);
      case "r": [this.top, this.bottom] = [n - 1, Math.min(this.lines, numbers[1] || this.lines) - 1]; if (this.top >= this.bottom) [this.top, this.bottom] = [0, this.lines - 1]; return go(0, 0);
      case "s": this.saved = [this.x, this.y]; return;
      case "u": return go(...this.saved);
      case "m": return this.paint(numbers);
      // Some programs wait until the terminal says where it is, or what it is.
      case "n": if (numbers[0] === 6) this.answer(`\x1b[${this.y + 1};${this.x + 1}R`); else if (numbers[0] === 5) this.answer("\x1b[0n"); return;
      case "c": return this.answer("\x1b[?1;2c");
    }
  }
  /** Styles are names of classes: the page allows no styles of their own. */
  paint(numbers) {
    const now = new Set(this.style.split(" ").filter(Boolean));
    const colour = (n) => { for (const one of COLOURS) now.delete(one); if (n >= 0) now.add(COLOURS[n]); };
    for (let i = 0; i < numbers.length; i++) {
      const n = numbers[i];
      if (!n) now.clear();
      else if (n === 1) now.add("bold");
      else if (n === 2) now.add("dim");
      else if (n === 4) now.add("under");
      else if (n === 7) now.add("turned");
      else if (n === 22) { now.delete("bold"); now.delete("dim"); }
      else if (n === 24) now.delete("under");
      else if (n === 27) now.delete("turned");
      else if (n >= 30 && n <= 37) colour(n - 30);
      else if (n >= 90 && n <= 97) colour(n - 90);
      else if (n === 39) colour(-1);
      else if (n === 38 || n === 48) {
        // Of the many colours only the plain ones are shown. The others stay the usual one.
        if (n === 38) colour(numbers[i + 1] === 5 && numbers[i + 2] < 16 ? numbers[i + 2] % 8 : -1);
        i += numbers[i + 1] === 2 ? 4 : 2;
      }
    }
    this.style = [...now].join(" ");
  }
  /** Of what a program tells a terminal in words, only a link counts. */
  told(words) {
    const link = /^8;[^;]*;(.*)$/s.exec(words);
    if (link) this.link = web(link[1]);
  }
  short(letter) {
    if (letter === "7") this.saved = [this.x, this.y];
    else if (letter === "8") [this.x, this.y, this.wraps] = [...this.saved, false];
    else if (letter === "c") this.reset();
    else if (letter === "D") this.down();
    else if (letter === "E") { this.x = 0; this.down(); }
    else if (letter === "M") { if (this.y === this.top) this.scroll(-1); else if (this.y) this.y--; }
  }
  /** Each line as pieces that look the same. A long address goes on in the next line, and is one link. */
  drawn() {
    const links = this.rows.map((row) => row.cells.map((cell) => cell.link));
    for (let first = 0; first < this.lines; first++) {
      if (first && this.rows[first - 1].goesOn) continue;
      let last = first;
      while (last < this.lines - 1 && this.rows[last].goesOn) last++;
      // One letter for each cell, so that a place in the text is a place on the screen.
      const text = this.rows.slice(first, last + 1).flatMap((row) => row.cells.map((cell) => (cell.text.length === 1 ? cell.text : " "))).join("");
      for (const found of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
        for (let at = found.index; at < found.index + found[0].length; at++) links[first + Math.floor(at / this.columns)][at % this.columns] ||= web(found[0]);
      }
    }
    return this.rows.map((row, y) => {
      const pieces = [];
      row.cells.forEach((cell, x) => {
        const here = !this.hidden && x === this.x && y === this.y;
        const last = pieces.at(-1);
        if (last && last.style === cell.style && last.link === links[y][x] && last.here === here) last.text += cell.text;
        else pieces.push({ text: cell.text, style: cell.style, link: links[y][x], here });
      });
      return pieces;
    });
  }
}

const NAMED = { Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b", Delete: "\x1b[3~" };
const ARROWS = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F" };
/** What a pressed key sends, or null when the browser should have it. */
export function keysOf({ key, ctrlKey, altKey, metaKey, shiftKey }, arrows = "[") {
  if (metaKey || altKey) return null;
  if (ctrlKey) return !shiftKey && /^[a-z]$/.test(key) && key !== "v" ? String.fromCharCode(key.charCodeAt(0) - 96) : null;
  if (ARROWS[key]) return `\x1b${arrows}${ARROWS[key]}`;
  // Shift and Tab leave the terminal, so that nobody is caught in it without a mouse.
  if (key === "Tab" && shiftKey) return null;
  return NAMED[key] ?? ([...key].length === 1 ? key : null);
}
