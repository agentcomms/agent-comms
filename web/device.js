// Reads the link and the one-time code out of what a program prints when it signs in with them.
const bare = (text) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replaceAll("\r", "");
/** Only a page of OpenAI counts as the link, because the words come from the VM of an agent. Null until both are there. */
export function deviceCode(output) {
  const text = bare(output);
  const link = /https:\/\/auth\.openai\.com\/[\w./-]*(?=\s)/.exec(text)?.[0];
  const code = /^\s*([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8})+)\s*\n/m.exec(text)?.[1];
  return link && code ? { link, code } : null;
}
/** The last thing that it said, such as why it stopped. */
export const lastWords = (output) => bare(output).split("\n").map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? "";
