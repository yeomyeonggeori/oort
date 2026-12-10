// node scripts/external_host/event_receiver.test.mjs
// #6740 모의 ③ 사건 수신기의 자기 시험. 네트워크 밖으로 나가지 않아요(루프백만).
// 비밀은 돌릴 때마다 새로 만들어요 — 소스에 비밀 모양의 글자가 없어요.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createReceiver,
  MAX_BODY_BYTES,
  secretKey,
  signStandardWebhook,
  verifyStandardWebhook,
} from './event_receiver.mjs';

const freshSecret = () => 'whsec_' + crypto.randomBytes(32).toString('base64');
const SECRET = freshSecret();
const now = () => String(Math.floor(Date.now() / 1000));

function post(port, { body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: '/hooks/mcp', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function signed(body, { secret = SECRET, id = 'evt_' + crypto.randomUUID(), timestamp = now(), signature } = {}) {
  return {
    body,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signature ?? signStandardWebhook({ secret, id, timestamp, body }),
      'x-mcp-subscription-id': 'sub_' + crypto.randomUUID(),
    },
  };
}

async function start(options) {
  const records = [];
  const server = createReceiver({ secret: SECRET, onRecord: (record) => records.push(record), ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, records, close: () => new Promise((resolve) => server.close(resolve)) };
}

const EVENT = JSON.stringify({ eventId: 'evt_1', name: 'inbox/updated', timestamp: '2026-01-01T00:00:00Z', data: {} });

test('the secret format is whsec_ plus base64 of at least 16 bytes', () => {
  assert.ok(secretKey(SECRET));
  assert.equal(secretKey('whsec_' + Buffer.alloc(8).toString('base64')), null);
  assert.equal(secretKey(crypto.randomBytes(32).toString('base64')), null);
  assert.equal(secretKey(undefined), null);
});

test('a signature verifies only for the same id, timestamp, body and secret', () => {
  const id = 'evt_a';
  const timestamp = now();
  const body = Buffer.from(EVENT);
  const signature = signStandardWebhook({ secret: SECRET, id, timestamp, body });
  const headers = { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature };
  assert.deepEqual(verifyStandardWebhook({ secret: SECRET, headers, body }), { ok: true, reason: 'verified' });
  assert.equal(verifyStandardWebhook({ secret: SECRET, headers, body: Buffer.from(EVENT + ' ') }).reason, 'bad_signature');
  assert.equal(verifyStandardWebhook({ secret: freshSecret(), headers, body }).reason, 'bad_signature');
  assert.equal(verifyStandardWebhook({ secret: SECRET, headers: { ...headers, 'webhook-id': 'evt_b' }, body }).reason, 'bad_signature');
  assert.equal(
    verifyStandardWebhook({ secret: SECRET, headers, body, now: (Number(timestamp) + 301) * 1000 }).reason,
    'stale_timestamp',
  );
  assert.equal(verifyStandardWebhook({ secret: SECRET, headers: { ...headers, 'webhook-signature': undefined }, body }).reason, 'missing_headers');
  // 여러 서명 가운데 하나만 맞아도 받아요(열쇠를 바꾸는 사이).
  const several = { ...headers, 'webhook-signature': 'v1,' + crypto.randomBytes(32).toString('base64') + ' ' + signature };
  assert.equal(verifyStandardWebhook({ secret: SECRET, headers: several, body }).ok, true);
  // v1이 아닌 꼴은 세지 않아요.
  const otherVersion = { ...headers, 'webhook-signature': 'v1a,' + signature.slice(3) };
  assert.equal(verifyStandardWebhook({ secret: SECRET, headers: otherVersion, body }).reason, 'bad_signature');
});

test('the first confirmation is answered with the same value, and only when signed', async () => {
  const receiver = await start({});
  try {
    const value = crypto.randomUUID();
    const ok = await post(receiver.port, signed(JSON.stringify({ challenge: value })));
    assert.equal(ok.status, 200);
    assert.equal(ok.text, value);
    const unsigned = await post(receiver.port, { body: JSON.stringify({ challenge: value }) });
    assert.equal(unsigned.status, 401);
    assert.notEqual(unsigned.text, value);
    assert.deepEqual(receiver.records.map((r) => [r.kind, r.verified, r.status]), [['challenge', true, 200], ['event', false, 401]]);
  } finally {
    await receiver.close();
  }
});

test('--no-echo answers the confirmation without the value', async () => {
  const receiver = await start({ echoChallenge: false });
  try {
    const value = crypto.randomUUID();
    const answer = await post(receiver.port, signed(JSON.stringify({ challenge: value })));
    assert.equal(answer.status, 200);
    assert.equal(answer.text, '');
  } finally {
    await receiver.close();
  }
});

test('each mode answers the way it says', async () => {
  const cases = [
    ['accept', {}, 200],
    ['gone', {}, 410],
    ['fail', {}, 500],
    ['redirect', { redirectTo: 'http://127.0.0.1:9/next' }, 307],
    ['slow', { slowMs: 300 }, 200],
  ];
  for (const [mode, extra, status] of cases) {
    const receiver = await start({ mode, ...extra });
    try {
      const started = Date.now();
      const answer = await post(receiver.port, signed(EVENT));
      assert.equal(answer.status, status, mode);
      if (mode === 'redirect') assert.equal(answer.headers.location, 'http://127.0.0.1:9/next');
      if (mode === 'slow') assert.ok(Date.now() - started >= 280, 'slow waits before answering');
      // 서명이 틀리면 고른 답보다 먼저 401이에요.
      const forged = await post(receiver.port, signed(EVENT, { signature: 'v1,' + crypto.randomBytes(32).toString('base64') }));
      assert.equal(forged.status, 401, mode);
    } finally {
      await receiver.close();
    }
  }
});

test('a body over 256 KiB is 413', async () => {
  const receiver = await start({});
  try {
    const answer = await post(receiver.port, signed('x'.repeat(MAX_BODY_BYTES + 1)));
    assert.equal(answer.status, 413);
    assert.equal(receiver.records[0].reason, 'too_large');
  } finally {
    await receiver.close();
  }
});

test('a record carries the body and header names, never a header value or the secret', async () => {
  const receiver = await start({});
  try {
    const request = signed(EVENT);
    await post(receiver.port, request);
    const [record] = receiver.records;
    assert.equal(record.verified, true);
    assert.deepEqual(record.body, JSON.parse(EVENT));
    for (const name of ['webhook-id', 'webhook-signature', 'webhook-timestamp', 'x-mcp-subscription-id']) {
      assert.ok(record.headerNames.includes(name), name);
    }
    const line = JSON.stringify(receiver.records);
    assert.ok(!line.includes(SECRET), 'no secret');
    assert.ok(!line.includes(SECRET.slice('whsec_'.length)), 'no secret body');
    for (const [name, value] of Object.entries(request.headers)) {
      assert.ok(!line.includes(value), 'no value of ' + name);
    }
  } finally {
    await receiver.close();
  }
});

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'event_receiver.mjs');

function run(args, env) {
  return spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

test('the command refuses to start without a secret and says so without echoing anything', async () => {
  const child = run(['--port', '0'], {});
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 2);
  assert.match(stderr, /MOCK_RECEIVER_SECRET/);
});

test('the command logs one line per request to --log and never the secret', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-'));
  const log = path.join(dir, 'records.jsonl');
  const child = run(['--port', '0', '--mode', 'gone', '--log', log], { MOCK_RECEIVER_SECRET: SECRET });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const line = out.split('\n')[0];
        if (out.includes('\n')) resolve(Number(new URL(JSON.parse(line).listening).port));
      });
      child.on('close', () => reject(new Error('receiver exited early')));
    });
    const answer = await post(port, signed(EVENT));
    assert.equal(answer.status, 410);
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).status, 410);
    assert.ok(!lines[0].includes(SECRET.slice('whsec_'.length)));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.on('close', resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
