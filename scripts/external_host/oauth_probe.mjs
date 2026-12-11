#!/usr/bin/env node
// #6740 모의 ② 탐침 — 주소 하나(에이전트 문의 MCP 주소)를 받아, 밖에서 MCP 인가 규격의 앞 차례를
// 걸어 보고 「통과 / 끊김(상태 코드와 까닭)」 표를 내요. 엣지(역방향 프록시)와 설치 설정까지 함께
// 보는 것이 라우터 시험과 다른 점이에요.
//
// 쓰는 법:
//   node scripts/external_host/oauth_probe.mjs https://<호스트>/v1/mcp/agent-port [--json]
//        [--client-id <운영자 목록의 id> --redirect-uri <그 id의 돌아갈 주소>]
//
// 걷는 차례: 자격 없이 호출(401과 WWW-Authenticate) → 자원 알림 문서(401이 가리키는 주소 · 경로가 붙은
// 주소 · 경로 없는 주소) → 인가 서버 알림 문서 → 등록 끝점 유무 → 인가 끝점(등록 안 된 클라이언트,
// 그리고 --client-id를 주면 등록된 클라이언트) → 토큰 끝점(가짜 코드) → Origin 있는 호출.
// 사람의 동의 · 코드 교환 · 도구 목록 · 갱신 · 폐기는 사람이 있어야 해서 라우터 시험
// (external_host_oauth_mock_pg)이 맡아요.
//
// 지키는 것:
//   * 요청은 인자로 받은 주소의 출처(scheme+host+port)에만 보내요. 알림 문서가 다른 출처를 가리키면
//     부르지 않고 「다른 출처」로 적어요. 리다이렉트를 따라가지 않아요. http는 루프백일 때만 받아요.
//   * 토큰 · 인가 코드 · 비밀 값을 받지도 만들지도 않아요. 출력에는 상태 코드와 닫힌 낱말만 싣고,
//     응답 본문 · Location의 쿼리 · 헤더 값을 그대로 옮기지 않아요. 파일을 쓰지 않아요.

import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const TIMEOUT_MS = 10_000;
const MODERN = '2026-07-28';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 닫힌 낱말만 통과시켜요(서버가 준 글자를 그대로 옮기지 않으려고). */
const safeWord = (value) => (typeof value === 'string' && /^[a-z0-9_.-]{1,40}$/.test(value) ? value : 'other');

export function checkTarget(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('the argument is not a URL');
  }
  if (url.username || url.password) throw new Error('the URL must not carry credentials');
  if (url.search || url.hash) throw new Error('the URL must not carry a query or fragment');
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('https only (http for a loopback host)');
  }
  return url;
}

/** 같은 출처에만 나가는 fetch. 다른 출처면 부르지 않고 null. */
function guardedFetch(fetchImpl, origin) {
  return async (raw, init = {}) => {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.origin !== origin) return null;
    try {
      return await fetchImpl(url.toString(), { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      return { status: 0, headers: new Headers(), text: async () => '' };
    }
  };
}

async function readJson(response) {
  if (!response || response.status === 0) return null;
  const type = response.headers.get('content-type') || '';
  const text = await response.text().catch(() => '');
  if (!type.includes('json')) return { notJson: true };
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : { notJson: true };
  } catch {
    return { notJson: true };
  }
}

const sameResource = (a, b) => typeof a === 'string' && a.replace(/\/$/, '') === b.replace(/\/$/, '');

/** 탐침 본체. 표의 줄 목록을 돌려줘요: { step, verdict: '통과'|'끊김'|'참고', status, note }. */
export async function probe(rawUrl, { fetchImpl = globalThis.fetch, clientId, redirectUri } = {}) {
  const target = checkTarget(rawUrl);
  const origin = target.origin;
  const resource = target.toString();
  const get = guardedFetch(fetchImpl, origin);
  const rows = [];
  const row = (step, verdict, status, note) => rows.push({ step, verdict, status, note });

  // 1. 자격 없이 호출.
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} } },
  });
  const mcpHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': MODERN,
    'mcp-method': 'tools/list',
  };
  const first = await get(resource, { method: 'POST', headers: mcpHeaders, body });
  const challenge = first?.headers.get('www-authenticate') || '';
  await first?.text().catch(() => '');
  if (first?.status === 401 && /^Bearer\b/i.test(challenge)) row('자격 없이 호출', '통과', 401, 'Bearer 도전 있음');
  else if (first?.status === 401) row('자격 없이 호출', '끊김', 401, 'WWW-Authenticate가 Bearer가 아님');
  else row('자격 없이 호출', '끊김', first?.status ?? 0, first?.status === 0 ? '닿지 않음' : '401이 아님');

  // 2. 자원 알림 문서 셋.
  let prm = null;
  const prmRow = async (step, url) => {
    if (!url) return row(step, '끊김', null, '401에 resource_metadata 없음');
    const response = await get(url);
    if (!response) return row(step, '끊김', null, '다른 출처라 묻지 않음');
    const json = await readJson(response);
    if (response.status !== 200) return row(step, '끊김', response.status, response.status === 0 ? '닿지 않음' : '문서 없음');
    if (!json || json.notJson) return row(step, '끊김', 200, 'JSON 아님(웹 앱이 답한 듯)');
    if (!sameResource(json.resource, resource)) return row(step, '끊김', 200, 'resource가 이 주소와 다름');
    if (!prm) prm = json;
    return row(step, '통과', 200, '자원 맞음');
  };
  const pointed = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? null;
  await prmRow('알림 문서 · 401이 가리키는 주소', pointed);
  const pathPart = target.pathname === '/' ? '' : target.pathname.replace(/\/$/, '');
  await prmRow('알림 문서 · 경로가 붙은 주소', origin + '/.well-known/oauth-protected-resource' + pathPart);
  await prmRow('알림 문서 · 경로 없는 주소', origin + '/.well-known/oauth-protected-resource');

  // 3. 인가 서버 알림 문서.
  let as = null;
  const issuer = Array.isArray(prm?.authorization_servers) ? prm.authorization_servers[0] : null;
  if (!prm) {
    row('인가 서버 알림 문서', '끊김', null, '자원 문서를 못 찾아 멈춤');
  } else if (typeof issuer !== 'string') {
    row('인가 서버 알림 문서', '끊김', null, '자원 문서에 인가 서버 없음');
  } else {
    let issuerUrl = null;
    try {
      issuerUrl = new URL(issuer);
    } catch {
      issuerUrl = null;
    }
    if (!issuerUrl || issuerUrl.origin !== origin) {
      row('인가 서버 알림 문서', '끊김', null, '다른 출처라 묻지 않음');
    } else {
      const issuerPath = issuerUrl.pathname === '/' ? '' : issuerUrl.pathname.replace(/\/$/, '');
      const candidates = [
        origin + '/.well-known/oauth-authorization-server' + issuerPath,
        origin + '/.well-known/openid-configuration' + issuerPath,
      ];
      let lastStatus = null;
      for (const url of candidates) {
        const response = await get(url);
        const json = await readJson(response);
        lastStatus = response?.status ?? null;
        if (response?.status === 200 && json && !json.notJson) {
          as = json;
          break;
        }
      }
      if (!as) {
        row('인가 서버 알림 문서', '끊김', lastStatus, '문서 없음');
      } else {
        const s256 = Array.isArray(as.code_challenge_methods_supported) && as.code_challenge_methods_supported.includes('S256');
        const issuerOk = typeof as.issuer === 'string' && as.issuer.replace(/\/$/, '') === issuer.replace(/\/$/, '');
        row('인가 서버 알림 문서', s256 && issuerOk ? '통과' : '끊김', 200, (s256 ? 'S256 있음' : 'S256 없음') + (issuerOk ? '' : ' · issuer 다름'));
      }
    }
  }
  if (as) {
    row('스스로 등록(DCR) 끝점', '참고', null, typeof as.registration_endpoint === 'string' ? '있음' : '없음');
    row('주소 꼴 클라이언트 문서(CIMD)', '참고', null, as.client_id_metadata_document_supported === true ? '있음' : '없음');
  }

  // 4. 인가 끝점 · 토큰 끝점(사람 없이 볼 수 있는 만큼).
  const endpoint = (key) => {
    const value = as?.[key];
    if (typeof value !== 'string') return null;
    try {
      return new URL(value).origin === origin ? value : 'other-origin';
    } catch {
      return null;
    }
  };
  const authorize = endpoint('authorization_endpoint');
  const token = endpoint('token_endpoint');
  const authorizeWith = async (id, redirect) => {
    const url = new URL(authorize);
    const verifier = crypto.randomBytes(32).toString('base64url');
    const params = {
      response_type: 'code',
      client_id: id,
      redirect_uri: redirect,
      scope: 'agent:port:connect',
      state: crypto.randomBytes(12).toString('hex'),
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource,
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return get(url.toString());
  };
  if (!authorize || authorize === 'other-origin') {
    if (as) row('인가 끝점 · 등록 안 된 클라이언트', '끊김', null, authorize ? '다른 출처라 묻지 않음' : '끝점 없음');
  } else {
    const stranger = await authorizeWith('probe-' + crypto.randomBytes(6).toString('hex'), 'https://probe.invalid/callback');
    const json = await readJson(stranger);
    const location = stranger?.headers.get('location');
    if (location) row('인가 끝점 · 등록 안 된 클라이언트', '끊김', stranger.status, '등록 안 된 클라이언트를 돌려보냄');
    else if (stranger?.status === 400 && json && !json.notJson) row('인가 끝점 · 등록 안 된 클라이언트', '통과', 400, safeWord(json.error));
    else row('인가 끝점 · 등록 안 된 클라이언트', '끊김', stranger?.status ?? null, json?.notJson ? 'JSON 아님' : '400이 아님');
    if (clientId && redirectUri) {
      const asked = await authorizeWith(clientId, redirectUri);
      await asked?.text().catch(() => '');
      const where = asked?.headers.get('location');
      let note = 'Location 없음';
      let verdict = '끊김';
      if (where) {
        let parsed = null;
        try {
          parsed = new URL(where, origin);
        } catch {
          parsed = null;
        }
        if (parsed && where.startsWith(redirectUri)) {
          note = '돌아갈 주소로 오류: ' + safeWord(parsed.searchParams.get('error'));
        } else if (parsed && parsed.searchParams.has('request')) {
          verdict = '통과';
          note = '동의 화면으로' + (parsed.origin === origin ? '(같은 출처)' : '(다른 출처)');
        } else {
          note = '알 수 없는 곳으로';
        }
      }
      row('인가 끝점 · 등록된 클라이언트', verdict, asked?.status ?? null, note);
    }
  }
  if (!token || token === 'other-origin') {
    if (as) row('토큰 끝점 · 가짜 코드', '끊김', null, token ? '다른 출처라 묻지 않음' : '끝점 없음');
  } else {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'probe-' + crypto.randomBytes(6).toString('hex'),
      code: 'probe-not-a-code',
      code_verifier: crypto.randomBytes(32).toString('base64url'),
      redirect_uri: 'https://probe.invalid/callback',
      resource,
    });
    const answer = await get(token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString() });
    const json = await readJson(answer);
    if (answer && answer.status >= 400 && answer.status < 500 && json && !json.notJson && typeof json.error === 'string') {
      row('토큰 끝점 · 가짜 코드', '통과', answer.status, safeWord(json.error));
    } else {
      row('토큰 끝점 · 가짜 코드', '끊김', answer?.status ?? null, json?.notJson ? 'JSON 아님' : 'OAuth 오류 꼴이 아님');
    }
  }

  // 5. 브라우저처럼 Origin을 싣고 부르면.
  const withOrigin = await get(resource, { method: 'POST', headers: { ...mcpHeaders, origin: 'https://probe.invalid' }, body });
  await withOrigin?.text().catch(() => '');
  row('Origin 있는 호출(자격 없음)', '참고', withOrigin?.status ?? null, withOrigin?.status === 401 ? '인가 차례로 감' : '인가 차례 전에 막힘');
  return rows;
}

export function render(rows) {
  const lines = ['| 걸음 | 결과 | 상태 | 까닭 |', '|---|---|---|---|'];
  for (const { step, verdict, status, note } of rows) lines.push('| ' + step + ' | ' + verdict + ' | ' + (status ?? '-') + ' | ' + note + ' |');
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const value = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const positional = args.filter((arg, index) => !arg.startsWith('--') && !['--client-id', '--redirect-uri'].includes(args[index - 1]));
  if (positional.length !== 1) {
    process.stderr.write('usage: node scripts/external_host/oauth_probe.mjs <agent-port URL> [--json] [--client-id ID --redirect-uri URI]\n');
    process.exit(2);
  }
  let rows;
  try {
    rows = await probe(positional[0], { clientId: value('--client-id'), redirectUri: value('--redirect-uri') });
  } catch (error) {
    process.stderr.write('oauth_probe: ' + error.message + '\n');
    process.exit(2);
  }
  process.stdout.write((json ? JSON.stringify(rows, null, 2) : render(rows)) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await main();
}
