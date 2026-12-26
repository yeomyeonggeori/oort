// 글꼴을 WOFF2로 압축만 한다: node woff2.mjs <글꼴.ttf> <낼 곳.woff2>
// 표는 하나도 고치지 않는다(glyf · loca도 바꾸지 않고 담는다). 그래서 D2Coding은 이름을 바꾸지 않고 담을 수 있다: 글자를 덜어 내거나 고치면
// 예약 글꼴 이름 규칙(OFL 3항)에 따라 이름을 바꿔야 한다. 쓰는 것은 Node의 brotli뿐이다.
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

/** WOFF2 5.2절의 이름표. 여기 있는 표는 번호로 적는다. */
const KNOWN_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT",
  "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH",
  "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar",
  "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];
const OTHER_TAG = 63;
/** glyf · loca를 바꾸지 않고 담았다는 표시. 다른 표는 0이 그 뜻이다. */
const UNCHANGED_OUTLINES = 3;

/** 가변 길이 수(UIntBase128): 일곱 비트씩, 끝이 아니면 맨 위 비트를 켠다. */
function base128(value) {
  const bytes = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    bytes.unshift((rest % 128) | (bytes.length > 0 ? 128 : 0));
    if (rest < 128) return Buffer.from(bytes);
  }
}

const padding = (length) => Buffer.alloc((4 - (length % 4)) % 4);

const [source, target] = process.argv.slice(2);
const font = readFileSync(source);
const tables = Array.from({ length: font.readUInt16BE(4) }, (_, i) => {
  const at = 12 + i * 16;
  return { tag: font.toString("latin1", at, at + 4), offset: font.readUInt32BE(at + 8), length: font.readUInt32BE(at + 12) };
}).sort((a, b) => a.offset - b.offset);
// loca는 glyf 바로 뒤에 와야 한다.
const loca = tables.splice(tables.findIndex((table) => table.tag === "loca"), 1)[0];
tables.splice(tables.findIndex((table) => table.tag === "glyf") + 1, 0, loca);

const directory = Buffer.concat(
  tables.flatMap(({ tag, length }) => {
    const known = KNOWN_TAGS.indexOf(tag);
    const version = tag === "glyf" || tag === "loca" ? UNCHANGED_OUTLINES : 0;
    const flags = Buffer.from([(known < 0 ? OTHER_TAG : known) | (version << 6)]);
    return [flags, ...(known < 0 ? [Buffer.from(tag, "latin1")] : []), base128(length)];
  })
);
const raw = Buffer.concat(tables.map(({ offset, length }) => font.subarray(offset, offset + length)));
const packed = brotliCompressSync(raw, {
  params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_FONT,
    [constants.BROTLI_PARAM_QUALITY]: 11,
    [constants.BROTLI_PARAM_LGWIN]: 24,
    [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
  },
});

const HEADER = 48;
const body = Buffer.concat([directory, packed]);
const file = Buffer.concat([Buffer.alloc(HEADER), body, padding(HEADER + body.length)]);
file.write("wOF2", 0, "latin1");
file.writeUInt32BE(font.readUInt32BE(0), 4);
file.writeUInt32BE(file.length, 8);
file.writeUInt16BE(tables.length, 12);
// 푼 크기: 머리 + 표마다 4바이트로 채운 길이.
file.writeUInt32BE(tables.reduce((sum, { length }) => sum + length + padding(length).length, 12 + 16 * tables.length), 16);
file.writeUInt32BE(packed.length, 20);
file.writeUInt16BE(1, 24);
writeFileSync(target, file);
console.log(basename(target), font.length, "→", file.length);
