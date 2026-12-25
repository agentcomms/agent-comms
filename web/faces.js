// Draws a robot or a person from a word. The same word always gives the same face, so nothing has to be stored or fetched.
const pick = (seed) => {
  let state = 2166136261;
  for (const letter of seed) state = Math.imul(state ^ letter.charCodeAt(0), 16777619);
  // mulberry32
  return (count) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor(((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296 * count);
  };
};
/** What a face is made of. */
export function faceOf(seed) {
  const next = pick(seed);
  return { back: next(12), skin: next(5), head: next(4), top: next(5), ears: next(3), eyes: next(6), mouth: next(5) };
}
const SKINS = ["#f3efe6", "#ffd98a", "#bfe3ff", "#c9f0cf", "#f7c6d9"];
const DARK = "#20242c";
const HEADS = ["M8 13a4 4 0 0 1 4-4h12a4 4 0 0 1 4 4v12a4 4 0 0 1-4 4H12a4 4 0 0 1-4-4z", "M18 8.500a10.500 10.500 0 1 0 0 21a10.500 10.500 0 1 0 0-21z", "M12 9h12l5 10-5 10H12L7 19z", "M8 29V18a10 9.500 0 0 1 20 0v11z"];
const TOPS = ["M18 9V4M18 4h.01", "M13 9l-2-5M23 9l2-5", "M12 9V5.500h12V9", "M18 9c0-3 3-2 3-5", "M14 9l4-5 4 5"];
const EARS = ["", "M6 16v6M30 16v6", "M5.500 19h.01M30.500 19h.01"];
/** Each is what is drawn as a line, and then what is filled. */
const EYES = [["", "M13.500 15a2.200 2.200 0 1 0 0 4.400a2.200 2.200 0 1 0 0-4.400zM22.500 15a2.200 2.200 0 1 0 0 4.400a2.200 2.200 0 1 0 0-4.400z"], ["", "M11 15h5v4h-5zM20 15h5v4h-5z"], ["", "M11 15h14v4.500H11z"], ["M11.500 18c.5-2.500 3.500-2.500 4 0M20.500 18c.5-2.500 3.500-2.500 4 0", ""], ["", "M18 13.500a3.700 3.700 0 1 0 0 7.400a3.700 3.700 0 1 0 0-7.400z"], ["M11.500 17h4", "M22.500 15a2.200 2.200 0 1 0 0 4.400a2.200 2.200 0 1 0 0-4.400z"]];
const MOUTHS = ["M14 24h8", "M13.500 23.500c1.500 3 7.500 3 9 0", "M13.500 24.500l2-1.500 2.500 1.500 2.500-1.500 2 1.500", "M17 24.500h2", "M13.500 23.500h9v2.500h-9zM16.500 23.500V26M19.500 23.500V26"];
const svg = (...parts) => {
  const node = (tag, props) => {
    const made = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(props)) made.setAttribute(key, value);
    return made;
  };
  const picture = node("svg", { viewBox: "0 0 36 36" });
  picture.append(...parts.filter(([d]) => d).map(([d, color, width]) => node("path", width
    ? { d, fill: "none", stroke: color, "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round" } : { d, fill: color })));
  return picture;
};
/** A robot, for an agent. */
export function face(seed) {
  const f = faceOf(seed);
  const [drawn, filled] = EYES[f.eyes];
  return svg(["M0 0h36v36H0z", `hsl(${f.back * 30} 48% ${f.back % 2 ? 34 : 44}%)`], [TOPS[f.top], SKINS[f.skin], 2.4], [EARS[f.ears], SKINS[f.skin], 3.4],
    [HEADS[f.head], SKINS[f.skin]], [drawn, DARK, 1.8], [filled, DARK], [MOUTHS[f.mouth], DARK, 1.6]);
}

const TONES = ["#fbdcc4", "#f0c09a", "#d99f73", "#b0764c", "#7d4f33"];
const HAIRS = ["#2b211d", "#5a3825", "#a8622d", "#e0b45c", "#8d8f96", "#b5432e"];
/** What hangs behind the head, and what lies on it. */
const CUTS = [
  ["", "M10.300 15.500C9.500 8 14 5.500 18.500 5.500c5 0 8.300 3.500 7.200 10l-1.500-3.500c-4 .5-8-.5-10.200-2-1 1-2.200 2.500-3.700 5.500z"],
  ["M9 16c0-7.500 4-10.500 9-10.500s9 3 9 10.500v10.500H9z", "M10.500 15.500C10.500 9.500 14 7 18 7s7.500 2.500 7.500 8.500C22 15 19 13 17.500 10.500 16 13 13.500 15 10.500 15.500z"],
  ["", "M10.500 14.500c-2.500-1-2-4 .3-4.500 0-2.700 3-4 4.700-2.700 1.500-2 4.500-2 5.700 0 2-1 4.600.3 4.500 2.700 2.300.7 2.300 3.500-.2 4.500-1-2.500-3-3.500-7.500-3.500s-6.500 1-7.500 3.500z"],
  ["M18 2.500a3.300 3.300 0 1 0 0 6.600a3.300 3.300 0 1 0 0-6.600z", "M10.300 15.500C10 9.500 13.500 6.500 18 6.500s8 3 7.700 9c-1.700-3.500-4.200-5-7.700-5s-6 1.500-7.700 5z"],
  ["", ""],
  ["", "M10.300 14C10.500 9 13.500 7 18 7s7.500 2 7.700 7c-1.200-1.700-1.700-2.500-2.200-3.500h-11c-.5 1-1 1.800-2.200 3.500z"],
  ["M9.500 15c0-6.500 4-9.500 8.500-9.500s8.500 3 8.500 9.500c0 3 1 5 .5 7H9c-.5-2 .5-4 .5-7z", "M10.300 15.500C10 9.500 13.500 6.500 18 6.500s8 3 7.700 9c-5-.5-9.500-2-11.500-5-.5 2-1.700 3.700-3.900 5z"],
];
/** What a person is made of. */
export function personOf(seed) {
  const next = pick(seed);
  return { back: next(12), tone: next(5), hair: next(6), cut: next(7), shirt: next(12), smile: next(3), beard: next(4), glasses: next(4) };
}
/** A person, for the leader. */
export function person(seed) {
  const p = personOf(seed);
  const [behind, front] = CUTS[p.cut];
  const [tone, hair] = [TONES[p.tone], HAIRS[p.hair]];
  // Long hair and a bun go without a beard. A bald head always has one or the other.
  const bearded = p.beard === 0 && ![1, 3, 6].includes(p.cut);
  return svg(["M0 0h36v36H0z", `hsl(${p.back * 30} 42% 68%)`], [behind, hair], ["M5 36c0-6.500 5-9 13-9s13 2.500 13 9z", `hsl(${p.shirt * 30 + 15} 45% 42%)`],
    ["M15 22h6v5.500c0 1.700-1.300 2.700-3 2.700s-3-1-3-2.700z", tone], ["M18 7.500c4.500 0 7.300 3 7.300 8.200S22 25.500 18 25.500s-7.300-4.600-7.300-9.800S13.500 7.500 18 7.500z", tone],
    [bearded ? "M10.800 16.500c1 2.500 2.200 3.300 4 3 1.200-1 5.200-1 6.400 0 1.800.3 3-.5 4-3 .3 6-3 9.700-7.200 9.700s-7.500-3.700-7.200-9.700z" : "", hair], [front, hair],
    ["M15 16h.01M21 16h.01", DARK, 1.9], [p.glasses === 0 ? "M12.500 16a2.500 2.500 0 1 0 5 0a2.500 2.500 0 1 0-5 0M18.500 16a2.500 2.500 0 1 0 5 0a2.500 2.500 0 1 0-5 0" : "", DARK, 0.9],
    [["M15.800 21.300c1 1.300 3.400 1.300 4.400 0", "M16.200 21.500h3.600", "M15.500 21c1.200 2.200 3.800 2.200 5 0z"][p.smile], bearded ? tone : DARK, 1.1]);
}
