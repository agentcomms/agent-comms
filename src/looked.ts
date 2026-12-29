import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BoardError } from "./board.ts";

/** One picture is at most this big. */
export const LARGEST = 4_000_000;
/** Reads a picture in a VM. The path comes through stdin, so nothing in it is a command. */
export const PICTURE_COMMAND = `IFS= read -r path && test -f "$path" && head -c ${LARGEST + 1} -- "$path" | base64 -w0`;

/** The pictures that agents looked at. Only the newest ones are kept, as files beside the database. */
export class Looked {
  private readonly folder: string;
  /** So many pictures, and so many bytes in all. */
  private readonly most: number;
  private readonly room: number;
  constructor(folder: string, most = 500, room = 200_000_000) {
    this.folder = folder;
    this.most = most;
    this.room = room;
  }
  /** Keeps a picture and gives the line that stands for it in what the agent did. */
  keep(bytes: Buffer): string {
    const start = bytes.subarray(0, 12).toString("latin1");
    const kind = start.startsWith("\x89PNG") ? "png" : start.startsWith("\xff\xd8\xff") ? "jpg" : start.startsWith("GIF8") ? "gif" : /^RIFF[\s\S]{4}WEBP/.test(start) ? "webp" : null;
    if (!kind) throw new BoardError("This is not a picture.");
    if (bytes.length > LARGEST) throw new BoardError("This picture is too big.");
    const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${kind}`;
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(join(this.folder, name), bytes);
    this.tidy();
    return `[picture ${name}]`;
  }
  private tidy(): void {
    const all = readdirSync(this.folder).map((name) => ({ path: join(this.folder, name), about: statSync(join(this.folder, name)) })).sort((a, b) => b.about.mtimeMs - a.about.mtimeMs);
    let used = 0;
    all.forEach(({ path, about }, at) => {
      used += about.size;
      if (at >= this.most || (at > 0 && used > this.room)) rmSync(path);
    });
  }
  read(name: string): { base64: string } {
    if (!/^[0-9a-f]{32}\.(png|jpg|gif|webp)$/.test(name)) throw new BoardError("This is not a picture that an agent looked at.");
    try {
      return { base64: readFileSync(join(this.folder, name)).toString("base64") };
    } catch {
      throw new BoardError("This picture is not kept any more.");
    }
  }
}
