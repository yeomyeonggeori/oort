// The QR code of this invite's address: byte mode, error correction M, versions 1 to 16.
//
// The app's own encoder (packages/momo-core/src/lib/qr.ts) without its types, so that the code here and the one in the
// app's invite window are the same picture. Change both: join-page-scripts.json holds the digest of this file, and the
// core's joinPageScripts.test.ts holds the two to the same modules.
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733];
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28];
const ECC_BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10];
const ALIGNMENT_CENTERS = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74]];
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
const times = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsDivisor(degree) {
  const result = Array(degree - 1).fill(0).concat(1);
  for (let i = 0, root = 1; i < degree; i += 1, root = times(root, 2)) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = times(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
  }
  return result;
}

function rsRemainder(data, divisor) {
  const result = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    divisor.forEach((by, i) => { result[i] ^= times(by, factor); });
  }
  return result;
}

const lengthBits = (version) => (version <= 9 ? 8 : 16);
const dataCodewords = (version) => TOTAL_CODEWORDS[version] - ECC_PER_BLOCK[version] * ECC_BLOCKS[version];
function versionFor(length) {
  for (let version = 1; version <= 16; version += 1) {
    if (length <= Math.floor((dataCodewords(version) * 8 - 4 - lengthBits(version)) / 8)) return version;
  }
  throw new Error("too long for a QR code");
}
function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
}

function dataWords(data, version) {
  const bits = [];
  pushBits(bits, 0b0100, 4);
  pushBits(bits, data.length, lengthBits(version));
  for (const byte of data) pushBits(bits, byte, 8);
  const capacity = dataCodewords(version) * 8;
  pushBits(bits, 0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) pushBits(bits, pad, 8);
  const words = [];
  for (let i = 0; i < capacity; i += 8) words.push(bits.slice(i, i + 8).reduce((word, bit) => (word << 1) | bit, 0));
  return words;
}

function withCorrection(words, version) {
  const count = ECC_BLOCKS[version];
  const short = Math.floor(words.length / count);
  const shorts = count - (words.length % count);
  const divisor = rsDivisor(ECC_PER_BLOCK[version]);
  const blocks = [];
  for (let i = 0, at = 0; i < count; i += 1) {
    const data = words.slice(at, at + short + (i < shorts ? 0 : 1));
    at += data.length;
    blocks.push([data, rsRemainder(data, divisor)]);
  }
  const out = [];
  for (const part of [0, 1]) {
    const longest = Math.max(...blocks.map((block) => block[part].length));
    for (let i = 0; i < longest; i += 1) for (const block of blocks) if (i < block[part].length) out.push(block[part][i]);
  }
  return out;
}

const MASKS = [
  (row, col) => (row + col) % 2 === 0,
  (row) => row % 2 === 0,
  (row, col) => col % 3 === 0,
  (row, col) => (row + col) % 3 === 0,
  (row, col) => (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0,
  (row, col) => ((row * col) % 2) + ((row * col) % 3) === 0,
  (row, col) => (((row * col) % 2) + ((row * col) % 3)) % 2 === 0,
  (row, col) => (((row + col) % 2) + ((row * col) % 3)) % 2 === 0,
];
/** `value` with its remainder by `divisor` behind it. */
function withRemainder(value, divisor, degree, top) {
  let rest = value << degree;
  for (let i = top; i >= degree; i -= 1) if ((rest >>> i) & 1) rest ^= divisor << (i - degree);
  return (value << degree) | rest;
}

function fixedPatterns(version) {
  const size = 17 + 4 * version;
  const blank = () => Array.from({ length: size }, () => Array(size).fill(false));
  const modules = blank();
  const reserved = blank();
  const put = (row, col, dark) => {
    if (row < 0 || col < 0 || row >= size || col >= size) return;
    modules[row][col] = dark;
    reserved[row][col] = true;
  };
  for (const [row, col] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
    for (let r = -4; r <= 4; r += 1) {
      for (let c = -4; c <= 4; c += 1) {
        const ring = Math.max(Math.abs(r), Math.abs(c));
        put(row + r, col + c, ring !== 2 && ring !== 4);
      }
    }
  }
  for (const row of ALIGNMENT_CENTERS[version]) {
    for (const col of ALIGNMENT_CENTERS[version]) {
      if ((row <= 6 && (col <= 6 || col >= size - 7)) || (row >= size - 7 && col <= 6)) continue;
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) put(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
      }
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  for (let i = 0; i < 9; i += 1) {
    reserved[8][i] = true;
    reserved[i][8] = true;
    if (i < 8) {
      reserved[8][size - 1 - i] = true;
      reserved[size - 1 - i][8] = true;
    }
  }
  if (version >= 7) {
    const bits = withRemainder(version, 0x1f25, 12, 17);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1;
      put(Math.floor(i / 3), size - 11 + (i % 3), dark);
      put(size - 11 + (i % 3), Math.floor(i / 3), dark);
    }
  }
  return { size, modules, reserved };
}

function drawn({ size, modules, reserved }, stream, mask) {
  const out = modules.map((row) => row.slice());
  let bit = 0;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let down = 0; down < size; down += 1) {
      const row = ((right + 1) & 2) === 0 ? size - 1 - down : down;
      for (const col of [right, right - 1]) {
        if (reserved[row][col]) continue;
        out[row][col] = (stream[bit] === 1) !== MASKS[mask](row, col);
        bit += 1;
      }
    }
  }
  const format = withRemainder(mask, 0x537, 10, 14) ^ 0x5412;
  const dark = (i) => ((format >>> i) & 1) === 1;
  const around = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  around.forEach(([row, col], i) => {
    out[row][col] = dark(i);
    if (i < 8) out[8][size - 1 - i] = dark(i);
    else out[size - 15 + i][8] = dark(i);
  });
  out[size - 8][8] = true;
  return out;
}

const FINDER = "1011101";
function penalty(modules) {
  const size = modules.length;
  const text = (line) => line.map((dark) => (dark ? "1" : "0")).join("");
  const rows = modules.map(text);
  const cols = modules.map((_, col) => text(modules.map((row) => row[col])));
  let score = 0;
  for (const line of [...rows, ...cols]) {
    for (const run of line.match(/0{5,}|1{5,}/g) || []) score += run.length - 2;
    for (let i = line.indexOf(FINDER); i >= 0; i = line.indexOf(FINDER, i + 1)) {
      if (line.slice(Math.max(0, i - 4), i) === "0000" || line.slice(i + 7, i + 11) === "0000") score += 40;
    }
  }
  let dark = 0;
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const one = modules[row][col];
      if (one) dark += 1;
      if (row + 1 < size && col + 1 < size && one === modules[row][col + 1] && one === modules[row + 1][col] && one === modules[row + 1][col + 1]) score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs((100 * dark) / (size * size) - 50) / 5);
}

/** The modules of the code for `text`, row by row, `true` for a dark one. No quiet zone. */
function qrModules(text) {
  const data = new TextEncoder().encode(text);
  const version = versionFor(data.length);
  const stream = [];
  for (const word of withCorrection(dataWords(data, version), version)) pushBits(stream, word, 8);
  const base = fixedPatterns(version);
  let best = null;
  let least = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = drawn(base, stream, mask);
    const score = penalty(candidate);
    if (score < least) {
      least = score;
      best = candidate;
    }
  }
  return best;
}
