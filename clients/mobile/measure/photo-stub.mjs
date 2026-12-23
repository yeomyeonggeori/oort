#!/usr/bin/env node
/**
 * 사진 장면 캡처용 첨부 스텁 (#4293 · #6560). 의존성 0 — `origin-stub.mjs` 와 같은 종류다.
 *
 * 폰의 사진 행·사진 뷰어는 첨부 바이트를
 * `GET {apiBase}/v1/workspaces/{ws}/channels/{ch}/attachments/{id}/content`
 * 로 받아 앱 캐시에 쓴다(`src/features/attachments/content.ts`). 하네스에는 서버가 없으므로 이 스텁이
 * 그 한 길만 대신 답한다. 그래서 **배송되는 내려받기 코드가 그대로 돈다** — 앱 코드에 시험용 틈을
 * 내지 않았다.
 *
 * 답하는 그림은 **요청 때 만든 그라데이션 PNG** 다(저장소에 사진 파일이 없다). 하늘(위가 밝고 아래가 어둡다) · 어두운 땅(아래 1/3) · 오른쪽 위의
 * 해 모양 하이라이트가 있어서, 사진 **위에 뜬 반투명 유리**(#4297)가 무엇을 흐리는지 캡처에서 읽힌다 — 단색 위의 유리는 흐림이 보이지 않는다.
 * 첨부 id 가 색과 비율을 정한다:
 *   photo-solo   세로 3:4   청록
 *   photo-a      가로 4:3   주황
 *   photo-b      가로 4:3   남색
 *   photo-c      가로 4:3   겨자
 *   photo-tall   세로 9:19.5 밝은 모래색 — 화면을 거의 채워 유리 조작이 사진 위에 겹친다(흰 글자·글리프의 최악)
 *   photo-wide   가로 2072×110 (약 18.8:1) — 가로로 엄청 긴 화면 캡처. 100px 칸마다 구분선과 칸 번호(0~20)가 있다(#5224 — 얇은 선일 때는 안 읽히고,
 *                높이 맞춤으로 키우면 번호가 읽힌다)
 *   photo-narrow 세로 110×2072 — 세로로 엄청 긴 캡처. 같은 칸 번호가 세로로 놓인다
 *
 *   photo-d ~ photo-h  대화 · 채널 정보의 격자용(#8126)
 *
 * `GET …/attachments?kind=media` 에는 이 그림들로 만든 목록 한 쪽을 답한다(#8126, 채널 id 가 `empty` 로 끝나면 빈 목록).
 *
 * 그 밖의 id 는 404 다 — 실패 상태를 찍을 때 쓴다.
 *
 * Run:  node clients/mobile/measure/photo-stub.mjs   (포트 18993, `PHOTO_STUB_PORT` 로 바꾼다)
 */
import {createServer} from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {deflateSync} from 'node:zlib';

export const DEFAULT_PHOTO_STUB_PORT = 18993;

export const PICTURES = {
  'photo-solo': {width: 900, height: 1200, rgb: [62, 142, 134]},
  'photo-a': {width: 1200, height: 900, rgb: [217, 123, 79]},
  'photo-b': {width: 1200, height: 900, rgb: [108, 123, 217]},
  'photo-c': {width: 1200, height: 900, rgb: [201, 180, 88]},
  // 대화 · 채널 정보의 격자(#8126)가 쓰는 다섯 장 — 색과 비율이 다 달라 열림 · 닫힘에서 어느 칸인지 읽힌다.
  'photo-d': {width: 900, height: 1200, rgb: [196, 92, 118]},
  'photo-e': {width: 1200, height: 900, rgb: [92, 158, 96]},
  'photo-f': {width: 1000, height: 1000, rgb: [138, 104, 186]},
  'photo-g': {width: 1200, height: 800, rgb: [74, 134, 196]},
  'photo-h': {width: 900, height: 1200, rgb: [190, 140, 92]},
  'photo-tall': {width: 900, height: 1950, rgb: [226, 206, 168]},
  'photo-wide': {width: 2072, height: 110, rgb: [217, 123, 79], ticks: 'x', ink: [30, 26, 70]},
  'photo-narrow': {width: 110, height: 2072, rgb: [108, 123, 217], ticks: 'y', ink: [250, 250, 250]},
};

// 긴 그림의 칸 번호(#5224): 3×5 점 글꼴을 8배로 그린다(숫자 하나가 24×40px, 한 칸 100px 안에 두 자리까지 든다).
const DIGITS = {
  0: [7, 5, 5, 5, 7], 1: [2, 6, 2, 2, 7], 2: [7, 1, 7, 4, 7], 3: [7, 1, 7, 1, 7], 4: [5, 5, 7, 1, 1],
  5: [7, 4, 7, 1, 7], 6: [7, 4, 7, 5, 7], 7: [7, 1, 1, 1, 1], 8: [7, 5, 7, 5, 7], 9: [7, 5, 7, 1, 7],
};
const DOT = 8;

/** (x, y) 가 칸 번호의 글자 점에 드는가. 가로로 긴 그림은 칸이 x 로, 세로로 긴 그림은 y 로 이어진다. */
function onDigit(ticks, x, y) {
  const along = ticks === 'x' ? x : y;
  const cell = Math.floor(along / 100);
  const label = String(cell);
  const lx = ticks === 'x' ? x - cell * 100 - 12 : x - 10;
  const ly = ticks === 'x' ? y - 35 : y - cell * 100 - 30;
  if (lx < 0 || ly < 0 || ly >= 5 * DOT) return false;
  const digit = Math.floor(lx / (4 * DOT));
  if (digit >= label.length) return false;
  const column = Math.floor((lx % (4 * DOT)) / DOT);
  if (column > 2) return false;
  return ((DIGITS[label[digit]][Math.floor(ly / DOT)] >> (2 - column)) & 1) === 1;
}

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const clamp = value => Math.max(0, Math.min(255, Math.round(value)));

/** 8비트 RGB 그라데이션 PNG 한 장(위 머리말의 하늘·땅·해). */
export function picturePng({width, height, rgb, ticks, ink}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 비트 깊이
  header[9] = 2; // 색 유형: RGB
  const stride = 1 + width * 3; // 첫 바이트는 필터 0
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const t = y / (height - 1);
    // 하늘: 위가 밝고 아래가 어둡다. 아래 1/3 은 땅이라 한 단 더 어둡다.
    const base = (1.3 - 0.75 * t) * (t > 0.68 ? 0.62 : 1);
    for (let x = 0; x < width; x += 1) {
      // 오른쪽 위의 해: 부드러운 원형 하이라이트(가로 폭 비율을 보정해 원으로 둔다).
      const reach = Math.hypot((x / width - 0.78) * (width / height), t - 0.2) / 0.22;
      const glow = Math.max(0, 1 - reach);
      const k = base + 0.5 * glow * glow;
      const at = y * stride + 1 + x * 3;
      raw[at] = clamp(rgb[0] * k);
      raw[at + 1] = clamp(rgb[1] * k);
      raw[at + 2] = clamp(rgb[2] * k);
      // 긴 그림의 칸 구분선과 번호(#5224): 얼마나 키웠는지·어디를 보고 있는지 캡처에서 읽힌다.
      if (ticks !== undefined) {
        const along = ticks === 'x' ? x : y;
        if (along % 100 < 3) {
          raw[at] = clamp(raw[at] * 0.3);
          raw[at + 1] = clamp(raw[at + 1] * 0.3);
          raw[at + 2] = clamp(raw[at + 2] * 0.3);
        } else if (onDigit(ticks, x, y)) {
          raw[at] = ink[0];
          raw[at + 1] = ink[1];
          raw[at + 2] = ink[2];
        }
      }
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 격자 한 쪽 — 사진 여덟과 앱 안에서 재생하는 영상 하나, 그리지 못하는 형식 하나. 보낸 사람은 하네스 명부의 두 사람이다. */
const MEDIA_AUTHORS = ['00000000-0000-7000-8000-000000004c02', '00000000-0000-7000-8000-000000004c01'];
const MEDIA_FILES = [
  ['photo-d', '포스터.png', 'image/png'],
  ['clip-a', '손 흔들기.mp4', 'video/mp4'],
  ['photo-g', '바다.png', 'image/png'],
  ['photo-a', '입구.png', 'image/png'],
  ['photo-f', '패턴.png', 'image/png'],
  ['photo-solo', '화분.png', 'image/png'],
  ['photo-e', '들판.png', 'image/png'],
  ['clip-b', '녹화.webm', 'video/webm'],
  ['photo-c', '책상.png', 'image/png'],
  ['photo-h', '계단.png', 'image/png'],
  ['photo-b', '회의실.png', 'image/png'],
];
export const MEDIA_ITEMS = MEDIA_FILES.map(([id, name, mime], index) => ({
  attachment: {
    id,
    name,
    mime,
    sizeBytes: 48_000,
    ...(mime === 'video/mp4' ? {media: {kind: 'video', durationMs: 3_000, width: 720, height: 1280, hasPoster: false}} : {}),
  },
  message: {
    id: `00000000-0000-7000-8000-00000000e${String(100 + index)}`,
    seq: 40 - index,
    authorMemberId: MEDIA_AUTHORS[index % 2],
    createdAtMs: Date.UTC(2026, 9, 27, 2, 0) - index * 5_400_000,
  },
}));

const CONTENT = /\/attachments\/([^/]+)\/content$/;
const MAX_LOG_BYTES = 16 * 1024;

export function handlePhotoStubRequest(
  request,
  response,
  {log = line => process.stdout.write(`${line}\n`)} = {},
) {
  const url = new URL(request.url ?? '/', 'http://stub');

  // #5224 measure-only: the harness posts where each finger landed so an automated pinch can be checked against the picture.
  if (url.pathname === '/log' && request.method === 'POST') {
    let body = '';
    let size = 0;
    request.on('data', part => {
      size += part.length;
      if (size <= MAX_LOG_BYTES) body += part;
    });
    request.on('end', () => {
      log(`LOG ${body}`);
      response.writeHead(204).end();
    });
    return;
  }

  if (/\/attachments$/.test(url.pathname) && url.searchParams.get('kind') === 'media') {
    const items = url.pathname.includes('empty/') ? [] : MEDIA_ITEMS;
    log(`200 ${url.pathname} (media ${items.length})`);
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.end(JSON.stringify({items, nextCursor: null, total: items.length, totalCapped: false}));
    return;
  }

  const id = CONTENT.exec(url.pathname)?.[1];
  let picture;
  if (id !== undefined) {
    try {
      picture = PICTURES[decodeURIComponent(id)];
    } catch {
      picture = undefined;
    }
  }
  if (picture === undefined) {
    log(`404 ${url.pathname}`);
    response.writeHead(404).end();
    return;
  }
  const png = picturePng(picture);
  log(`200 ${url.pathname} (${png.length} bytes)`);
  response.writeHead(200, {'Content-Type': 'image/png', 'Content-Length': png.length});
  response.end(png);
}

export function createPhotoStubServer(options = {}) {
  return createServer((request, response) =>
    handlePhotoStubRequest(request, response, options),
  );
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const port = Number(process.env.PHOTO_STUB_PORT ?? DEFAULT_PHOTO_STUB_PORT);
  createPhotoStubServer().listen(port, '127.0.0.1', () => {
    process.stdout.write(`photo stub on 127.0.0.1:${port}\n`);
  });
}
