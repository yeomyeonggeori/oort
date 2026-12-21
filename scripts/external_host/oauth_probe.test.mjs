// node scripts/external_host/oauth_probe.test.mjs
// #6740 탐침의 자기 시험: 루프백의 가짜 서버들에 대고 표를 확인하고, 탐침이 인자로 받은 출처 밖으로
// 나가지 않는지 · 비밀 모양의 값을 옮기지 않는지 봐요. 비밀 모양의 값은 돌릴 때마다 새로 만들어요.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

import { checkTarget, probe, render } from './oauth_probe.mjs';

const PORT_PATH = '/v1/mcp/agent-port';
const ENVELOPE = 'env' + crypto.randomBytes(24).toString('hex');
const DESCRIPTION = 'desc' + crypto.randomBytes(24).toString('hex');

async function serve(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.method + ' ' + req.url.split('?')[0]);
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => handler(req, res, body, base));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

const json = (res, status, value, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
};

/** 오늘의 서버를 흉내: 401이 알림 문서를 가리키지 않고, 경로가 붙은 알림 문서만 있어요. */
function oortToday({ pointTo = null, rootDocument = false, registration = false } = {}) {
  return (req, res, body, base) => {
    const url = new URL(req.url, base);
    const prm = { resource: base + PORT_PATH, authorization_servers: [base], scopes_supported: ['agent:port:connect'] };
    if (req.method === 'POST' && url.pathname === PORT_PATH) {
      if (req.headers.origin) return res.writeHead(403).end();
      const challenge = 'Bearer scope="agent:port:connect"' + (pointTo ? ', resource_metadata="' + pointTo(base) + '"' : '');
      return res.writeHead(401, { 'www-authenticate': challenge }).end();
    }
    if (url.pathname === '/.well-known/oauth-protected-resource' + PORT_PATH) return json(res, 200, prm);
    if (url.pathname === '/.well-known/oauth-protected-resource' && rootDocument) return json(res, 200, prm);
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: base + '/v1/oauth/authorize',
        token_endpoint: base + '/v1/oauth/token',
        code_challenge_methods_supported: ['S256'],
        ...(registration ? { registration_endpoint: base + '/v1/oauth/register' } : {}),
      });
    }
    if (url.pathname === '/v1/oauth/authorize') {
      if (url.searchParams.get('client_id') === 'registered-host' && url.searchParams.get('redirect_uri') === 'https://host.mock.test/cb') {
        return res.writeHead(302, { location: base + '/consent?request=' + ENVELOPE }).end();
      }
      return json(res, 400, { error: 'invalid_client', error_description: DESCRIPTION });
    }
    if (req.method === 'POST' && url.pathname === '/v1/oauth/token') return json(res, 401, { error: 'invalid_client', error_description: DESCRIPTION });
    return res.writeHead(404).end();
  };
}

/** 모든 GET에 웹 앱 첫 화면(HTML 200)으로 답하는 엣지. */
function spaFallback(req, res, body, base) {
  if (req.method === 'POST' && req.url.startsWith(PORT_PATH)) {
    return res.writeHead(401, { 'www-authenticate': 'Bearer scope="agent:port:connect"' }).end();
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  return res.end('<!doctype html><title>app</title>');
}

const table = (rows) => rows.map(({ step, verdict, status, note }) => [step, verdict, status, note]);

/** 탐침이 부른 주소를 모두 적는 fetch. */
function recordingFetch() {
  const urls = [];
  const fetchImpl = (url, init) => {
    urls.push(url);
    return fetch(url, init);
  };
  return { urls, fetchImpl };
}

test('the target must be https, or http on loopback, with no credentials, query or fragment', () => {
  assert.ok(checkTarget('https://oort.mock.test/v1/mcp/agent-port'));
  assert.ok(checkTarget('http://127.0.0.1:8080/v1/mcp/agent-port'));
  for (const bad of ['http://oort.mock.test/v1/mcp/agent-port', 'https://u:p@oort.mock.test/x', 'https://oort.mock.test/x?token=1', 'ftp://127.0.0.1/x', 'not a url']) {
    assert.throws(() => checkTarget(bad), undefined, bad);
  }
});

test("today's server shape: the 401 points nowhere and only the path document exists", async () => {
  const server = await serve(oortToday());
  try {
    const { urls, fetchImpl } = recordingFetch();
    const rows = await probe(server.base + PORT_PATH, { fetchImpl, clientId: 'registered-host', redirectUri: 'https://host.mock.test/cb' });
    assert.deepEqual(table(rows), [
      ['자격 없이 호출', '통과', 401, 'Bearer 도전 있음'],
      ['알림 문서 · 401이 가리키는 주소', '끊김', null, '401에 resource_metadata 없음'],
      ['알림 문서 · 경로가 붙은 주소', '통과', 200, '자원 맞음'],
      ['알림 문서 · 경로 없는 주소', '끊김', 404, '문서 없음'],
      ['인가 서버 알림 문서', '통과', 200, 'S256 있음'],
      ['스스로 등록(DCR) 끝점', '참고', null, '없음'],
      ['주소 꼴 클라이언트 문서(CIMD)', '참고', null, '없음'],
      ['인가 끝점 · 등록 안 된 클라이언트', '통과', 400, 'invalid_client'],
      ['인가 끝점 · 등록된 클라이언트', '통과', 302, '동의 화면으로(같은 출처)'],
      ['토큰 끝점 · 가짜 코드', '통과', 401, 'invalid_client'],
      ['Origin 있는 호출(자격 없음)', '참고', 403, '인가 차례 전에 막힘'],
    ]);
    for (const url of urls) assert.equal(new URL(url).origin, server.base, 'only the target origin');
    const printed = render(rows) + JSON.stringify(rows);
    assert.ok(!printed.includes(ENVELOPE), 'the consent request value is not printed');
    assert.ok(!printed.includes(DESCRIPTION), 'server text is not printed');
  } finally {
    await server.close();
  }
});

test('a conforming server passes every step', async () => {
  const server = await serve(oortToday({ pointTo: (base) => base + '/.well-known/oauth-protected-resource' + PORT_PATH, rootDocument: true, registration: true }));
  try {
    const rows = await probe(server.base + PORT_PATH);
    assert.deepEqual(rows.filter((row) => row.verdict === '끊김'), []);
    assert.equal(rows.find((row) => row.step === '스스로 등록(DCR) 끝점').note, '있음');
  } finally {
    await server.close();
  }
});

test('an edge that answers every GET with the web app is a break, not a pass', async () => {
  const server = await serve(spaFallback);
  try {
    const rows = await probe(server.base + PORT_PATH);
    const byStep = Object.fromEntries(rows.map((row) => [row.step, row]));
    assert.equal(byStep['알림 문서 · 경로가 붙은 주소'].verdict, '끊김');
    assert.equal(byStep['알림 문서 · 경로가 붙은 주소'].note, 'JSON 아님(웹 앱이 답한 듯)');
    assert.equal(byStep['인가 서버 알림 문서'].note, '자원 문서를 못 찾아 멈춤');
  } finally {
    await server.close();
  }
});

test('a metadata link to another origin is reported and never followed', async () => {
  const foreign = await serve((req, res) => res.writeHead(200).end('{}'));
  const server = await serve(oortToday({ pointTo: () => foreign.base + '/.well-known/oauth-protected-resource' }));
  try {
    const rows = await probe(server.base + PORT_PATH);
    assert.equal(rows[1].note, '다른 출처라 묻지 않음');
    assert.deepEqual(foreign.hits, [], 'the other origin got no request');
  } finally {
    await server.close();
    await foreign.close();
  }
});
