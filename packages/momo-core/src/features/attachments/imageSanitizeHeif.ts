// HEIF/AVIF stills. Keep every offset stable, including grid tiles, auxiliary images,
// colr, irot and imir. Only iloc can tell which ranges of mdat/idat belong to Exif/XMP.
import { orientationTiff, parseExifPayload } from "./imageSanitizeInspect";

function tag(b: Uint8Array, p: number): string {
  return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
}

export function heifMime(head: Uint8Array): string | null {
  if (tag(head, 4) !== "ftyp") return null;
  const brand = tag(head, 8);
  if (brand === "avif" || brand === "avis") return "image/avif";
  if (["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"].includes(brand)) return "image/heic";
  if (brand !== "mif1" && brand !== "msf1") return null;
  const end = Math.min(head.length, new DataView(head.buffer, head.byteOffset).getUint32(0));
  for (let p = 16; p + 4 <= end; p += 4) {
    if (["avif", "avis"].includes(tag(head, p))) return "image/avif";
  }
  return "image/heif";
}

type Box = { type: string; start: number; end: number };
const pictureTypes = new Set(["hvc1", "hev1", "av01", "grid", "iovl", "iden", "tmap", "unci", "vvc1"]);

/** A valid but unsupported layout can be redrawn on web. Truncation is always a failure. */
export class UnsupportedLayout extends Error {
  constructor(readonly sequence = false) { super(); }
}

export function cleanHeif(bytes: Uint8Array): Uint8Array | null {
  try {
    return cleanItems(bytes);
  } catch (error) {
    if (error instanceof UnsupportedLayout) throw error;
    return null;
  }
}

function cleanItems(b: Uint8Array): Uint8Array | null {
  function read(p: number, width: number, end: number): number {
    if (p + width > end || width > 8) throw new RangeError();
    let n = 0;
    for (let i = 0; i < width; ++i) n = n * 256 + b[p + i];
    if (!Number.isSafeInteger(n)) throw new RangeError();
    return n;
  }
  function boxes(p: number, end: number, top = false): Box[] {
    const result: Box[] = [];
    let hasData = false;
    while (p < end) {
      if (top && hasData &&
          (end - p < 8 || !/^[a-z0-9 ]{4}$/i.test(tag(b, p + 4)))) break;
      let size = read(p, 4, end);
      const type = tag(b, p + 4);
      const header = size === 1 ? 16 : 8;
      if (size === 1) size = read(p + 8, 8, end);
      if (size === 0) size = end - p;
      if (size < header || size > end - p) throw new RangeError();
      result.push({ type, start: p + header, end: p + size });
      if (type === "mdat") hasData = true;
      p += size;
    }
    return result;
  }
  const top = boxes(0, b.length, true);
  const metas = top.filter(x => x.type === "meta");
  if (metas.length !== 1 || top[0]?.type !== "ftyp") return null;
  // A timed sequence cannot be redrawn as a single frame.
  if (top.some(x => x.type === "moov")) throw new UnsupportedLayout(true);
  const meta = metas[0];
  const children = boxes(meta.start + 4, meta.end);
  const info = children.find(x => x.type === "iinf");
  const loc = children.find(x => x.type === "iloc");
  const props = children.find(x => x.type === "iprp");
  if (!info || !loc || !props) return null;
  const ipco = boxes(props.start, props.end).find(x => x.type === "ipco");
  if (!ipco || !boxes(ipco.start, ipco.end).some(x => x.type === "ispe" &&
      read(x.start + 4, 4, x.end) && read(x.start + 8, 4, x.end))) return null;

  const types = new Map<number, string>();
  const countSize = b[info.start] === 0 ? 2 : 4;
  const entries = boxes(info.start + 4 + countSize, info.end);
  if (read(info.start + 4, countSize, info.end) !== entries.length) return null;
  for (const entry of entries) {
    const v = b[entry.start];
    if (entry.type !== "infe" || (v !== 2 && v !== 3)) throw new UnsupportedLayout();
    const width = v === 2 ? 2 : 4;
    const id = read(entry.start + 4, width, entry.end);
    const offset = entry.start + 6 + width;
    if (types.has(id) || offset + 4 >= entry.end) return null;
    const type = tag(b, offset);
    if (!pictureTypes.has(type) && !["Exif", "mime", "uri ", "xml "].includes(type)) throw new UnsupportedLayout();
    types.set(id, type);
  }

  const locEnd = loc.end;
  let p = loc.start;
  function take(width: number) {
    const value = read(p, width, locEnd);
    p += width;
    return value;
  }
  const version = take(1);
  if (version > 2) throw new UnsupportedLayout();
  take(3);
  const sizes = take(1);
  const base = take(1);
  const idSize = version === 2 ? 4 : 2;
  const items = take(idSize);
  const data = [...top.filter(x => x.type === "mdat"), ...children.filter(x => x.type === "idat")];
  const ranges: { start: number; end: number; type: string }[] = [];
  for (let i = 0; i < items; ++i) {
    const id = take(idSize);
    const type = types.get(id);
    if (!type) return null;
    types.delete(id);
    const method = version ? take(2) & 15 : 0;
    if (take(2) || method > 1) throw new UnsupportedLayout();
    const origin = method ? data.find(x => x.type === "idat")?.start : 0;
    if (origin === undefined) return null;
    const start = origin + take(base >> 4);
    const count = take(2);
    if (type === "Exif" && count !== 1) throw new UnsupportedLayout();
    for (let j = 0; j < count; ++j) {
      if (version) take(base & 15);
      const offset = start + take(sizes >> 4);
      const length = take(sizes & 15);
      const end = offset + length;
      if (!length || !data.some(x => offset >= x.start && end <= x.end)) return null;
      ranges.push({ start: offset, end, type });
    }
  }
  if (p !== loc.end || types.size || !ranges.some(x => pictureTypes.has(x.type))) return null;
  const out = new Uint8Array(b.subarray(0, top[top.length - 1].end));
  for (const box of [...top, ...children]) {
    if (["free", "skip", "uuid", "xml ", "bxml", "udta", "mdat", "idat"].includes(box.type)) {
      out.fill(0, box.start, box.end);
    }
  }
  let last = 0;
  for (const { start, end, type } of ranges.sort((a, c) => a.start - c.start)) {
    if (start < last) return null;
    last = end;
    if (pictureTypes.has(type)) {
      out.set(b.subarray(start, end), start);
    } else if (type === "Exif") {
      const tiff = start + 4 + read(start, 4, end);
      if (tiff + 8 > end) return null;
      const value = parseExifPayload(b.subarray(tiff, end)).orientation;
      // Offset zero points directly to a new TIFF. Leave no original IFD links.
      if (value && value > 1) {
        if (end - start < 30) return null;
        const prefix = end - start >= 36;
        if (prefix) out.set([0, 0, 0, 6, 69, 120, 105, 102, 0, 0], start);
        out.set(orientationTiff(value), start + (prefix ? 10 : 4));
      } else {
        if (end - start < 18) return null;
        out.set([73, 73, 42, 0, 8, 0, 0, 0], start + 4);
      }
    }
  }
  return out;
}
