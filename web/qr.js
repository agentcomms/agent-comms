// A QR code for a short text, such as a link. Versions 1 to 5 with the lowest correction: up to 106 letters, in one block.
const SIZES = [[19, 7], [34, 10], [55, 15], [80, 20], [108, 26]];

const [EXP, LOG] = [[], []];
for (let i = 0, x = 1; i < 255; i++, x = (x << 1) ^ (x > 127 ? 0x11d : 0)) { EXP[i] = x; LOG[x] = i; }
const times = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);
/** The words that repair a code of which a part cannot be read. */
function repair(data, n) {
  let by = [1];
  for (let i = 0; i < n; i++) by = [...by, 0].map((v, k) => v ^ times(by[k - 1] ?? 0, EXP[i]));
  const rest = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const first = rest[i];
    by.forEach((v, k) => { rest[i + k] ^= times(v, first); });
  }
  return rest.slice(data.length);
}
const MASKS = [(y, x) => (x + y) % 2, (y) => y % 2, (_, x) => x % 3, (y, x) => (x + y) % 3, (y, x) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (y, x) => ((x * y) % 2) + ((x * y) % 3), (y, x) => (((x * y) % 2) + ((x * y) % 3)) % 2, (y, x) => (((x + y) % 2) + ((x * y) % 3)) % 2];
/** How hard a pattern is to read, by the rules of the standard. */
function trouble(grid) {
  const size = grid.length;
  let found = 0;
  for (const rows of [grid, grid[0].map((_, x) => grid.map((row) => row[x]))]) for (const row of rows) {
    const line = row.map(Number).join("");
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) found += run.length - 2;
    found += 40 * (line.match(/(?=00001011101|10111010000)/g) ?? []).length;
  }
  for (let y = 1; y < size; y++) for (let x = 1; x < size; x++) if (grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) found += 3;
  const dark = grid.flat().filter(Boolean).length / size ** 2;
  return found + 10 * Math.floor(Math.abs(dark - 0.5) * 20);
}
/** Rows of true for dark, or null when the text is too long. */
export function qr(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const version = SIZES.findIndex(([room]) => bytes.length + 2 <= room) + 1;
  if (!version) return null;
  const [room, extra] = SIZES[version - 1];
  // 4 bits say that these are bytes, 8 how many. So everything stands half a byte further on.
  const nibbles = [4, bytes.length >> 4, bytes.length & 15, ...bytes.flatMap((b) => [b >> 4, b & 15]), 0];
  const data = Array.from({ length: nibbles.length / 2 }, (_, i) => (nibbles[2 * i] << 4) | nibbles[2 * i + 1]);
  for (let i = 0; data.length < room; i++) data.push(i % 2 ? 17 : 236);
  const bits = [...data, ...repair(data, extra)].flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >> i) & 1));

  const size = 17 + 4 * version;
  const base = Array.from({ length: size }, () => Array(size).fill(null));
  const put = (y, x, dark) => { if (y >= 0 && x >= 0 && y < size && x < size) base[y][x] = dark; };
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) for (let y = -1; y < 8; y++) for (let x = -1; x < 8; x++) {
    const ring = Math.max(Math.abs(y - 3), Math.abs(x - 3));
    put(top + y, left + x, ring !== 2 && ring < 4);
  }
  if (version > 1) for (let y = -2; y < 3; y++) for (let x = -2; x < 3; x++) put(size - 7 + y, size - 7 + x, Math.max(Math.abs(y), Math.abs(x)) !== 1);
  for (let i = 8; i < size - 8; i++) { put(6, i, i % 2 === 0); put(i, 6, i % 2 === 0); }
  /** The mask and the correction, twice. */
  const format = (grid, mask) => {
    const head = (1 << 3) | mask;
    let rest = head << 10;
    for (let i = 14; i > 9; i--) if ((rest >> i) & 1) rest ^= 0x537 << (i - 10);
    const word = ((head << 10) | rest) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const dark = Boolean((word >> i) & 1);
      grid[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = dark;
      grid[8][i < 8 ? size - 1 - i : i < 9 ? 7 : 14 - i] = dark;
    }
    grid[size - 8][8] = true;
  };
  format(base, 0);
  const all = MASKS.map((mask, id) => {
    const grid = base.map((row) => [...row]);
    let at = 0;
    for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
      if (right === 6) right--;
      for (let i = 0; i < size; i++) for (const x of [right, right - 1]) {
        const y = up ? size - 1 - i : i;
        if (base[y][x] === null) grid[y][x] = Boolean((bits[at++] ?? 0) ^ (mask(y, x) === 0 ? 1 : 0));
      }
    }
    format(grid, id);
    return grid;
  });
  return all.map((grid) => [trouble(grid), grid]).sort((a, b) => a[0] - b[0])[0][1];
}
