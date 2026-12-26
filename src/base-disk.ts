/** Makes the disk that every VM starts from: downloads Ubuntu, checks it, and writes it as a disk that Hyper-V can read. `Set up VMs.cmd` runs this once. */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, ftruncateSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inflateRawSync } from "node:zlib";

const FROM = "https://cloud-images.ubuntu.com/noble/current/";
const IMAGE = "noble-server-cloudimg-amd64.img";
const MB = 1024 * 1024;

/** The last 512 bytes of a VHD of a fixed size say what it is. The disk itself comes before them as it is. */
export function vhdFooter(size: number): Buffer {
  const footer = Buffer.alloc(512);
  footer.write("conectix", 0, "latin1");
  footer.writeUInt32BE(2, 8);
  footer.writeUInt32BE(0x10000, 12);
  footer.fill(0xff, 16, 24);
  footer.write("agcm", 28, "latin1");
  footer.writeUInt32BE(0x10000, 32);
  footer.write("Wi2k", 36, "latin1");
  footer.writeBigUInt64BE(BigInt(size), 40);
  footer.writeBigUInt64BE(BigInt(size), 48);
  // Cylinders, heads and sectors, as the VHD format counts them.
  const sectors = Math.min(size / 512, 65535 * 16 * 255);
  let [perTrack, heads, tracks] = [17, 0, Math.floor(sectors / 17)];
  if (sectors >= 65535 * 16 * 63) [perTrack, heads, tracks] = [255, 16, Math.floor(sectors / 255)];
  else {
    heads = Math.max(4, Math.ceil(tracks / 1024));
    if (tracks >= heads * 1024 || heads > 16) [perTrack, heads, tracks] = [31, 16, Math.floor(sectors / 31)];
    if (tracks >= heads * 1024) [perTrack, heads, tracks] = [63, 16, Math.floor(sectors / 63)];
  }
  footer.writeUInt16BE(Math.floor(tracks / heads), 56);
  footer.writeUInt8(heads, 58);
  footer.writeUInt8(perTrack, 59);
  footer.writeUInt32BE(2, 60);
  createHash("sha256").update(`agent-comms ${size}`).digest().copy(footer, 68, 0, 16);
  footer.writeUInt32BE(~footer.reduce((sum, byte) => sum + byte, 0) >>> 0, 64);
  return footer;
}

/** Writes a qcow2 image, the format in which Ubuntu gives it, as a VHD. */
export function toVhd(image: string, disk: string, progress: (part: number) => void = () => {}): void {
  const from = openSync(image, "r");
  const to = openSync(disk, "w");
  try {
    const read = (at: number, length: number, exact = true) => {
      const bytes = Buffer.alloc(length);
      const got = readSync(from, bytes, 0, length, at);
      if (exact && got !== length) throw new Error("The image is cut off.");
      return bytes;
    };
    const head = read(0, 112, false);
    if (head.readUInt32BE(0) !== 0x514649fb) throw new Error("This is not a qcow2 image.");
    const version = head.readUInt32BE(4);
    const packed = version >= 3 && head.readUInt32BE(100) > 104 ? head.readUInt8(104) : 0;
    // Other files that belong to it, encryption, and what a newer format may bring.
    if (version > 3 || head.readBigUInt64BE(8) || head.readUInt32BE(32) || packed || (version >= 3 && head.readBigUInt64BE(72))) throw new Error("This image uses something that the board cannot read.");
    const bits = head.readUInt32BE(20);
    const cluster = 2 ** bits;
    const size = Number(head.readBigUInt64BE(24));
    const whole = Math.ceil(size / MB) * MB;
    ftruncateSync(to, whole);
    const place = (entry: bigint) => Number(entry & 0x00fffffffffffe00n);
    const first = read(Number(head.readBigUInt64BE(40)), head.readUInt32BE(36) * 8);
    const each = cluster / 8;
    for (let i = 0; i * 8 < first.length; i++) {
      progress((i * 8) / first.length);
      const table = place(first.readBigUInt64BE(i * 8));
      if (!table) continue;
      const second = read(table, cluster);
      for (let j = 0; j < each; j++) {
        const entry = second.readBigUInt64BE(j * 8);
        const at = (i * each + j) * cluster;
        if (!entry || at >= size) continue;
        let bytes: Buffer;
        if (entry & (1n << 62n)) {
          const split = BigInt(62 - (bits - 8));
          const start = Number(entry & ((1n << split) - 1n));
          const sectors = Number((entry & ((1n << 62n) - 1n)) >> split) + 1;
          bytes = inflateRawSync(read(start, sectors * 512 - (start % 512), false));
          if (bytes.length !== cluster) throw new Error("A part of the image cannot be unpacked.");
        } else {
          // A part that was marked as empty, or that was never written.
          if (entry & 1n || !place(entry)) continue;
          bytes = read(place(entry), cluster);
        }
        writeSync(to, bytes, 0, Math.min(cluster, size - at), at);
      }
    }
    writeSync(to, vhdFooter(whole), 0, 512, whole);
    progress(1);
  } finally {
    closeSync(from);
    closeSync(to);
  }
}

async function get(address: string): Promise<Response> {
  const answer = await fetch(address);
  if (!answer.ok || !answer.body) throw new Error(`${address} answered ${answer.status}.`);
  return answer;
}
async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** Downloads Ubuntu into a folder, unless the newest is there, and checks it. */
export async function download(folder: string): Promise<string> {
  mkdirSync(folder, { recursive: true });
  const image = join(folder, IMAGE);
  const wanted = (await (await get(`${FROM}SHA256SUMS`)).text()).split("\n").find((line) => line.endsWith(`*${IMAGE}`))?.slice(0, 64);
  if (!wanted) throw new Error("Ubuntu's list of checksums does not name the image.");
  if (!existsSync(image) || (await sha256(image)) !== wanted) {
    const answer = await get(`${FROM}${IMAGE}`);
    const all = Number(answer.headers.get("content-length"));
    console.log(`Downloading Ubuntu 24.04${all ? `, ${Math.round(all / MB)} MB` : ""}...`);
    await pipeline(Readable.fromWeb(answer.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(`${image}.part`));
    if ((await sha256(`${image}.part`)) !== wanted) {
      rmSync(`${image}.part`);
      throw new Error("The download does not match Ubuntu's checksum. Try again.");
    }
    renameSync(`${image}.part`, image);
  }
  return image;
}

async function make(folder: string): Promise<void> {
  const disk = join(folder, "noble-base.vhd");
  if (existsSync(join(folder, "noble-base.vhdx"))) return console.log("The disk for the VMs is already there.");
  const image = await download(folder);
  console.log("Making the disk...");
  toVhd(image, `${disk}.part`);
  renameSync(`${disk}.part`, disk);
  console.log(`Ready: ${disk}, ${Math.round(statSync(disk).size / MB)} MB`);
}

if (import.meta.main) await make(process.argv[2] ?? "").catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
