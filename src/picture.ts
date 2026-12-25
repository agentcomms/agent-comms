import { createHash } from "node:crypto";
import { BoardError } from "./error.ts";

/** About 100 KB. The page makes every picture small before it sends it. */
const LONGEST = 140_000;

/** A picture is empty (its name decides the face), "face:WORD" for a drawn one, or a small image. */
export function checkPicture(value: unknown): string {
  const picture = String(value ?? "");
  if (picture === "" || /^face:[\w-]{1,60}$/.test(picture)) return picture;
  if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(picture)) throw new BoardError("Choose a picture: PNG, JPEG, WebP or GIF.");
  if (picture.length > LONGEST) throw new BoardError("This picture is too big.");
  return picture;
}

/** The public picture of a GitHub account. */
export async function githubPicture(account: unknown, load: typeof fetch = fetch): Promise<string> {
  const name = String(account ?? "").trim().replace(/^@/, "").replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
  if (!/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(name)) throw new BoardError("Type your GitHub name, such as octocat.");
  return fetched("GitHub", `https://github.com/${name}.png?size=160`, `GitHub has no account named ${name}.`, load);
}

/** The picture that belongs to an email address at Gravatar. Only a hash of the address goes there, and nothing keeps it. */
export async function gravatarPicture(email: unknown, load: typeof fetch = fetch): Promise<string> {
  const address = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new BoardError("Type your email address.");
  const hash = createHash("sha256").update(address).digest("hex");
  return fetched("Gravatar", `https://gravatar.com/avatar/${hash}?s=160&d=404`, "Gravatar has no picture for this email address.", load);
}

async function fetched(service: string, url: string, missing: string, load: typeof fetch): Promise<string> {
  const answer = await load(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!answer) throw new BoardError(`${service} did not answer. Try again in a minute.`);
  if (answer.status === 404) throw new BoardError(missing);
  if (!answer.ok) throw new BoardError(`${service} answered ${answer.status}. Try again in a minute.`);
  const kind = answer.headers.get("content-type")?.split(";")[0] ?? "";
  return checkPicture(`data:${kind};base64,${Buffer.from(await answer.arrayBuffer()).toString("base64")}`);
}
