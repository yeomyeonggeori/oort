#!/usr/bin/env node
// #6740 모의 ③ — 사건 수신기(작은 받는 서버).
//
// 바깥 호스트가 사건 구독에 건네는 「받을 주소」를 흉내 내요. oort 쪽 보내는 프로세스가 이 주소로
// 보내는 것을 받아서:
//   * 처음 확인: 본문 JSON에 문자열 칸 'challenge'가 있으면 그 값을 그대로 돌려줘요(본문 = 그 값,
//     text/plain). --no-echo 를 주면 돌려주지 않아요(확인 실패를 재현).
//   * 표준 웹훅 서명을 검증해요: 헤더 webhook-id · webhook-timestamp · webhook-signature("v1,<base64>",
//     빈칸으로 여럿 가능). 서명 대상은 "<id>.<timestamp>.<본문 바이트>", 열쇠는 비밀 "whsec_<base64>"의
//     base64를 푼 바이트, HMAC-SHA256. 시각은 앞뒤 5분 안이어야 해요. 틀리면 401.
//   * 사건에는 고른 답을 해요: accept(200) · gone(410, 「영영 없음」) · slow(--slow-ms 뒤 200) ·
//     redirect(307, --redirect-to) · fail(500).
//   * 본문이 256 KiB를 넘으면 413.
//
// 기록: 한 요청에 JSON 한 줄(--log 파일에 덧붙이거나 표준 출력). 싣는 것은 시각 · 경로 · 헤더 **이름**
// · 서명 검증 결과와 까닭 · 종류 · 답한 상태 코드 · 본문뿐이에요. 헤더 값(서명 포함)과 서명 비밀은
// 싣지 않아요.
//
// 비밀은 인자로 받지 않아요(프로세스 목록에 보여요): 환경 변수 MOCK_RECEIVER_SECRET 또는
// --secret-file <경로>(첫 줄). 없으면 시작하지 않아요.
//
// 루프백(127.0.0.1)에만 열고, 밖으로는 아무 요청도 보내지 않아요.
//
// 쓰는 법:
//   MOCK_RECEIVER_SECRET=whsec_... node scripts/external_host/event_receiver.mjs \
//     --port 0 --mode accept [--slow-ms 15000] [--redirect-to URL] [--log FILE] [--no-echo]
//   시작하면 표준 출력 첫 줄에 {"listening":"http://127.0.0.1:<port>"} 를 써요.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const MODES = ['accept', 'gone', 'slow', 'redirect', 'fail'];
export const MAX_BODY_BYTES = 256 * 1024;
export const TOLERANCE_SECONDS = 5 * 60;
const SECRET_PREFIX = 'whsec_';

/** "whsec_<base64>" → 열쇠 바이트. 꼴이 틀리면 null. */
export function secretKey(secret) {
  if (typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= 16 ? key : null;
}

/** 표준 웹훅 서명 하나(v1)를 만들어요. 시험과 손 점검용. */
export function signStandardWebhook({ secret, id, timestamp, body }) {
  const key = secretKey(secret);
  if (!key) throw new Error('secret must be whsec_<base64> of at least 16 bytes');
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const mac = crypto.createHmac('sha256', key);
  mac.update(String(id) + '.' + String(timestamp) + '.');
  mac.update(payload);
  return 'v1,' + mac.digest('base64');
}

/** 헤더(이름은 소문자)와 본문 바이트를 검증해요. { ok, reason } — reason은 닫힌 낱말이에요. */
export function verifyStandardWebhook({ secret, headers, body, now = Date.now() }) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  if (typeof id !== 'string' || typeof timestamp !== 'string' || typeof signature !== 'string') {
    return { ok: false, reason: 'missing_headers' };
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) return { ok: false, reason: 'bad_timestamp' };
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > TOLERANCE_SECONDS) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  const expected = Buffer.from(signStandardWebhook({ secret, id, timestamp, body }).slice(3), 'base64');
  for (const part of signature.split(' ')) {
    const [version, value] = part.split(',', 2);
    if (version !== 'v1' || typeof value !== 'string') continue;
    const presented = Buffer.from(value, 'base64');
    if (presented.length === expected.length && crypto.timingSafeEqual(presented, expected)) {
      return { ok: true, reason: 'verified' };
    }
  }
  return { ok: false, reason: 'bad_signature' };
}

/**
 * 받는 서버를 만들어요(아직 열지 않아요).
 * onRecord(record)는 요청마다 한 번 불려요. record에는 헤더 값과 비밀이 없어요.
 */
export function createReceiver({
  secret,
  mode = 'accept',
  slowMs = 15_000,
  redirectTo = 'http://127.0.0.1:9/elsewhere',
  echoChallenge = true,
  onRecord = () => {},
}) {
  if (!secretKey(secret)) throw new Error('secret must be whsec_<base64> of at least 16 bytes');
  if (!MODES.includes(mode)) throw new Error('unknown mode');
  const timers = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const record = {
        at: new Date().toISOString(),
        method: req.method,
        path: req.url.split('?')[0],
        headerNames: Object.keys(req.headers).sort(),
        verified: false,
        reason: null,
        kind: 'event',
        mode,
        status: 0,
        body: null,
      };
      const finish = (status, headers = {}, text = '') => {
        record.status = status;
        onRecord(record);
        res.writeHead(status, headers);
        res.end(text);
      };
      if (tooLarge) {
        record.reason = 'too_large';
        return finish(413);
      }
      const body = Buffer.concat(chunks);
      const text = body.toString('utf8');
      try {
        record.body = JSON.parse(text);
      } catch {
        record.body = text;
      }
      if (req.method !== 'POST') {
        record.reason = 'not_post';
        return finish(405);
      }
      const verdict = verifyStandardWebhook({ secret, headers: req.headers, body });
      record.verified = verdict.ok;
      record.reason = verdict.reason;
      if (!verdict.ok) return finish(401);
      const challenge =
        record.body && typeof record.body === 'object' && typeof record.body.challenge === 'string'
          ? record.body.challenge
          : null;
      if (challenge !== null) {
        record.kind = 'challenge';
        if (!echoChallenge) return finish(200, { 'content-type': 'text/plain' }, '');
        return finish(200, { 'content-type': 'text/plain' }, challenge);
      }
      switch (mode) {
        case 'accept':
          return finish(200);
        case 'gone':
          return finish(410);
        case 'fail':
          return finish(500);
        case 'redirect':
          return finish(307, { location: redirectTo });
        case 'slow': {
          const timer = setTimeout(() => {
            timers.delete(timer);
            finish(200);
          }, slowMs);
          timers.add(timer);
          return undefined;
        }
        default:
          return finish(500);
      }
    });
  });
  server.on('close', () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  return server;
}

function parseArgs(argv) {
  const options = { port: 0, mode: 'accept', slowMs: 15_000, redirectTo: undefined, log: null, echo: true, secretFile: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(flag + ' needs a value');
      return argv[index];
    };
    if (flag === '--port') options.port = Number(next());
    else if (flag === '--mode') options.mode = next();
    else if (flag === '--slow-ms') options.slowMs = Number(next());
    else if (flag === '--redirect-to') options.redirectTo = next();
    else if (flag === '--log') options.log = next();
    else if (flag === '--secret-file') options.secretFile = next();
    else if (flag === '--no-echo') options.echo = false;
    else throw new Error('unknown argument');
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('bad --port');
  if (!MODES.includes(options.mode)) throw new Error('bad --mode (' + MODES.join('|') + ')');
  if (!Number.isFinite(options.slowMs) || options.slowMs < 0) throw new Error('bad --slow-ms');
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write('event_receiver: ' + error.message + '\n');
    process.exit(2);
  }
  let secret = process.env.MOCK_RECEIVER_SECRET;
  if (options.secretFile) {
    try {
      secret = fs.readFileSync(options.secretFile, 'utf8').split('\n')[0].trim();
    } catch {
      process.stderr.write('event_receiver: cannot read --secret-file\n');
      process.exit(2);
    }
  }
  if (!secretKey(secret)) {
    // 값을 되풀이하지 않아요.
    process.stderr.write('event_receiver: set MOCK_RECEIVER_SECRET (or --secret-file) to whsec_<base64>\n');
    process.exit(2);
  }
  const write = options.log
    ? (line) => fs.appendFileSync(options.log, line + '\n', { mode: 0o600 })
    : (line) => process.stdout.write(line + '\n');
  const server = createReceiver({
    secret,
    mode: options.mode,
    slowMs: options.slowMs,
    redirectTo: options.redirectTo,
    echoChallenge: options.echo,
    onRecord: (record) => write(JSON.stringify(record)),
  });
  server.listen(options.port, '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ listening: 'http://127.0.0.1:' + server.address().port }) + '\n');
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await main();
}
