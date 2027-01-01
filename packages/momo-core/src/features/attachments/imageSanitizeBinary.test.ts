import { describe, expect, it } from "vitest";
import { photoMime, stripImageMetadata } from "./imageSanitizeBinary";
import { inspectImageMarkers, parseImageBinaryInfo } from "./imageSanitizeInspect";
import { prepareAnimatedWallpaper } from "../../design/animatedWallpaper";

const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0));
const hex = (s: string) => s.match(/../g)!.map(value => parseInt(value, 16));
const be = (n: number) => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255];
const le = (n: number) => be(n).reverse();
const short = (n: number) => be(n).slice(2);
const box = (name: string, ...data: number[]) => [...be(data.length + 8), ...ascii(name), ...data];
const marker = (id: number, data: number[]) => [255, id, ...short(data.length + 2), ...data];
const chunk = (name: string, data: number[]) => [...ascii(name), ...le(data.length), ...data, ...(data.length % 2 ? [0] : [])];

// Big-endian TIFF. IFD0, Exif IFD with BodySerialNumber, then a GPS IFD and
// synthetic rational coordinates. No photograph or filesystem input.
const entry = (id: number, type: number, count: number, value: number[]) =>
  [...short(id), ...short(type), ...be(count), ...value];
const gps = [...be(12), ...be(1), ...be(34), ...be(1), ...be(56), ...be(1)];
const tiff = [
  ...ascii("MM"), 0, 42, ...be(8), 0, 4,
  ...entry(0x112, 3, 1, [0, 6, 0, 0]), ...entry(0x13b, 2, 8, be(66)),
  ...entry(0x8769, 4, 1, be(74)), ...entry(0x8825, 4, 1, be(100)), ...be(0),
  ...ascii("MakerQ7\0"), 0, 1, ...entry(0xa431, 2, 8, be(92)), ...be(0), ...ascii("Serial7\0"),
  0, 4, ...entry(1, 2, 2, [78, 0, 0, 0]), ...entry(2, 5, 3, be(154)),
  ...entry(3, 2, 2, [69, 0, 0, 0]), ...entry(4, 5, 3, be(178)), ...be(0), ...gps, ...gps,
];
const note = ascii('<x:xmpmeta exif:GPSLatitude="12,34.933N" dc:creator="MakerQ7"/>');
// Synthetic 24×16 and 16×16 coded pixel streams from #7344, without container metadata.
const jpegScan = hex("ffdb004300080a0a0b0a0b0d0d0d0d0d0d100f101010101010101010101012121215151512121210101212141415151717171515151517171919191e1e1c1c2323242b2b33ffc4005400010100000000000000000000000000000506010101010100000000000000000000000005060704100003010000000000000000000000000000030461110101010100000000000000000000000003000261ffc00011080010001803011200021200031200ffda000c03010002110311003f002d72615eb930a8d34269a081e9d07ec1ae4c2bd7260869a174d6840f4e83f61172615eb930efd342e9ad081e9d07edffd9");
const webpFrame = hex("5650384c280000002f17c00300b93244f43f7611d1ff0091b6cdf0d4ddbfa2c143b1608a7786d2d0c604eca416a8ff04");
const animated = hex("414e494d06000000ffffffff0000414e4d462a0000000000000000000f00000f0000c80000025650384c110000002f0fc0030007509e7297a7ff8188e87f0000414e4d462a0000000000000000000f00000f0000c80000005650384c110000002f0fc003000750daf254abff8188e87f0000414e4d462a0000000000000000000f00000f0000c80000005650384c110000002f0fc003000750b2f294bbff8188e87f0000");
const hevc = hex("000000172801af1d80f01d93478cd57fa5427e7b577c687e9c590a");
const config = hex("0101600000009000000000001ef000fcfdf8f800000f03a00001001840010c01ffff01600000030090000003000003001e959809a10001002742010101600000030090000003000003001ea0c84596566abcae6808000003000800000300c840a2000100064401c173d089");
// A generated sRGB profile, identical in the input and expected output.
const icc = hex(
  "0000024c6c636d73044000006d6e74725247422058595a2007ea000c001f001300090031616373704150504c00000000" +
  "00000000000000000000000000000000000000000000f6d6000100000000d32d6c636d73000000000000000000000000" +
  "00000000000000000000000000000000000000000000000000000000000000000000000b646573630000010800000036" +
  "63707274000001400000004c777470740000018c0000001463686164000001a00000002c7258595a000001cc00000014" +
  "6258595a000001e0000000146758595a000001f400000014725452430000020800000020675452430000020800000020" +
  "6254524300000208000000206368726d00000228000000246d6c756300000000000000010000000c656e55530000001a" +
  "0000001c00730052004700420020006200750069006c0074002d0069006e00006d6c756300000000000000010000000c" +
  "656e5553000000300000001c004e006f00200063006f0070007900720069006700680074002c00200075007300650020" +
  "0066007200650065006c007958595a20000000000000f6d6000100000000d32d736633320000000000010c42000005de" +
  "fffff325000007930000fd90fffffba1fffffda2000003dc0000c06e58595a200000000000006fa0000038f500000390" +
  "58595a20000000000000249f00000f840000b6c358595a2000000000000062970000b787000018d97061726100000000" +
  "00030000000266660000f2a700000d59000013d000000a5b6368726d00000000000300000000a3d70000547b00004ccd" +
  "0000999a0000266600000f5c"
);
const jpegColor = marker(226, [...ascii("ICC_PROFILE\0"), 1, 1, ...icc]);

function png(name: string, data: number[]) {
  const payload = [...ascii(name), ...data];
  let crc = -1;
  for (const v of payload) {
    crc ^= v;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return [...be(data.length), ...payload, ...be(~crc)];
}
const idat = png("IDAT", hex("789c63f8cfc300000319010c"));
function webp(moving: boolean) {
  const frames = moving ? animated : webpFrame;
  const body = [...ascii("WEBP"), ...chunk("VP8X", [moving ? 46 : 44, 0, 0, 0, moving ? 15 : 23, 0, 0, 15, 0, 0]),
    ...chunk("ICCP", icc), ...frames, ...chunk("EXIF", tiff), ...chunk("XMP ", note)];
  return [...ascii("RIFF"), ...le(body.length), ...body];
}

// One 64×64 solid blue frame encoded with SVT-AV1.
const av1 = hex("0a0b02000005157ffc4af9004032151000ac020514208100000324fe6a75f5b57daa9a8c");
function heif(avif = false) {
  const ft = box("ftyp", ...ascii(avif ? "avif" : "heic"), ...be(0), ...ascii(avif ? "mif1avif" : "mif1heic"));
  const items = [avif ? av1 : hevc, [...be(6), ...ascii("Exif\0\0"), ...tiff], note];
  function meta(offset: number) {
    const ranges = items.flatMap((item, i) => {
      const extent = [0, i + 1, 0, 0, 0, 1, ...be(offset), ...be(item.length)];
      offset += item.length;
      return extent;
    });
    return box("meta", ...be(0),
      ...box("hdlr", ...be(0), ...be(0), ...ascii("pict"), ...Array(13).fill(0)),
      ...box("pitm", ...be(0), 0, 1),
      ...box("iinf", ...be(0), 0, 3, ...[avif ? "av01" : "hvc1", "Exif", "mime"].flatMap((type, i) =>
        box("infe", 2, 0, 0, 0, 0, i + 1, 0, 0, ...ascii(type), 0,
          ...(i === 2 ? ascii("application/rdf+xml\0") : [])))),
      ...box("iref", ...be(0), ...[2, 3].flatMap(i => box("cdsc", 0, i, 0, 1, 0, 1))),
      ...box("iprp", ...box("ipco", ...box("ispe", ...be(0), ...be(avif ? 64 : 24), ...be(avif ? 64 : 16)),
        ...(avif ? box("av1C", 129, 0, 12, 0) : box("hvcC", ...config)), ...box("colr", ...ascii("prof"), ...icc), ...box("irot", 3), ...box("pixi", ...be(0), 3, 8, 8, 8)),
        ...box("ipma", ...be(0), ...be(1), 0, 1, 5, 129, 130, 3, 132, 5)),
      ...box("iloc", ...be(0), 68, 0, 0, 3, ...ranges));
  }
  return [...ft, ...meta(ft.length + meta(0).length + 8), ...box("mdat", ...items.flat())];
}
const gifFrames = [68, 76].flatMap(code => [33, 249, 4, 0, 10, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, code, 1, 0]);
const cases = [
  { name: "jpeg", data: [255, 216, ...jpegColor, ...marker(225, [...ascii("Exif\0\0"), ...tiff]), ...jpegScan], pixels: jpegScan, color: jpegColor },
  { name: "png", data: [...hex("89504e470d0a1a0a"), ...png("IHDR", [...be(1), ...be(1), 8, 2, 0, 0, 0]),
    ...png("sRGB", [0]), ...png("eXIf", tiff), ...idat, ...png("IEND", [])], pixels: idat, color: png("sRGB", [0]) },
  { name: "webp", data: webp(false), pixels: webpFrame, color: icc },
  { name: "animated webp", data: webp(true), pixels: animated, color: icc },
  { name: "avif", data: heif(true), pixels: av1, color: icc },
  { name: "heic", data: heif(), pixels: hevc, color: icc },
  { name: "gif", data: [...ascii("GIF89a"), 1, 0, 1, 0, 128, 0, 0, 0, 0, 0, 255, 255, 255,
    33, 254, note.length, ...note, 0, ...gifFrames, 59], pixels: gifFrames, color: [0, 0, 0, 255, 255, 255] },
];

const contains = (b: Uint8Array, pattern: number[]) => b.some((v, i) =>
  v === pattern[0] && pattern.every((byte, j) => byte === b[i + j]));

describe("lossless attachment containers", () => {
  for (const { name, data, pixels, color } of cases) {
    it(name, () => {
      const original = new Uint8Array(data);
      const clean = stripImageMetadata(original)!;
      expect(original).toEqual(new Uint8Array(data));
      expect(contains(original, name === "gif" ? note : gps)).toBe(true);
      expect(parseImageBinaryInfo(clean).valid).toBe(true);
      expect(inspectImageMarkers(clean).count).toBe(0);
      for (const privateBytes of [gps, note, ascii("MakerQ7"), ascii("Serial7")]) {
        expect(contains(clean, privateBytes)).toBe(false);
      }
      expect(contains(clean, pixels)).toBe(true);
      expect(contains(clean, color)).toBe(true);
      if (name === "heic" || name === "avif") expect(contains(clean, box("irot", 3))).toBe(true);
      if (name !== "gif") expect(parseImageBinaryInfo(clean).exifOrientation).toBe(6);
      expect(stripImageMetadata(clean)).toEqual(clean);
      expect(stripImageMetadata(original.subarray(0, -1))).toBeNull();
    });
  }
  it("keeps local wallpaper animation while removing coordinates", () => {
    const result = prepareAnimatedWallpaper(new Uint8Array(webp(true)));
    expect(result.kind).toBe("animated");
    if (result.kind !== "animated") return;
    expect(contains(new Uint8Array(result.bytes), gps)).toBe(false);
    expect(contains(new Uint8Array(result.bytes), animated)).toBe(true);
  });
  it("recognizes AVIF without confusing an MP4 with a photo", () => {
    expect(photoMime(new Uint8Array(box("ftyp", ...ascii("avif"), ...be(0))))).toBe("image/avif");
    expect(photoMime(new Uint8Array(box("ftyp", ...ascii("mp42"), ...be(0))))).toBeNull();
  });
});
