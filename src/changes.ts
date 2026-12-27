import { createHash } from "node:crypto";

type Have = { tags?: Record<string, unknown>; tasks?: Record<string, unknown> };
const tagOf = (value: unknown) => createHash("sha1").update(JSON.stringify(value) ?? "").digest("base64url").slice(0, 12);

/** What is different from what the page has, by the tags that it sends. The page side is `merged` in web/dom.js. */
export function changes<T extends { tasks: { id: string }[] }>(state: T, have: unknown) {
  const known = have as Have;
  const { tasks, ...rest } = state;
  const [tags, parts]: [Record<string, string>, Record<string, unknown>] = [{}, {}];
  for (const [key, value] of Object.entries(rest)) {
    const tag = tagOf(value);
    if (known.tags?.[key] !== tag) [tags[key], parts[key]] = [tag, value];
  }
  const changed = tasks.map((task) => ({ tag: tagOf(task), task })).filter(({ tag, task }) => known.tasks?.[task.id] !== tag);
  return { tags, parts, tasks: { order: tasks.map((task) => task.id), changed } };
}
