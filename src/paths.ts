/** The fixed folder or file at the start of a path pattern: "src/api/**" gives "src/api". */
function root(pattern: string): string {
  const parts = pattern.replaceAll("\\", "/").toLowerCase().split("/").filter((p) => p !== "" && p !== ".");
  const wildcard = parts.findIndex((p) => /[*?[{]/.test(p));
  return (wildcard === -1 ? parts : parts.slice(0, wildcard)).join("/");
}

/** Whether two path patterns can touch the same file. It errs towards yes. */
export function overlaps(a: string, b: string): boolean {
  const [x, y] = [root(a), root(b)];
  return x === y || x === "" || y === "" || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}
