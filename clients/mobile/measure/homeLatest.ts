import type {QueryClient} from '@tanstack/react-query';

import type {ChannelRail} from '../src/realtime/channelRail';
import {apiBase} from '../src/storage/serverBase';

// =============================================================================
// 폰 첫 화면 2판의 캡처 하네스 (#8126, ADR-0239). 실제 셸 · 실제 목록이고 서버와 소켓만 가짜다. 인물과 글은 모두 지어낸 것이다.
//
//   `shell-latest`        대화 마흔: 고정 셋 · 나를 기다리는 일 셋 · 일하는 에이전트
//   `shell-latest-live`   같은 판에 10초마다 새 글이 온다(내려가 있으면 「새 글」 알약)
//   `shell-latest-few`    작은 팀(대화 다섯, 고정 없음)
//   `shell-latest-read`   다 읽은 날
//   `shell-latest-busy`   마지막 글을 못 읽는다(503) — 이름만 선다
//   `shell-latest-en`     같은 판을 영어로
//   `shell-latest-vivid` 얼굴이 모두 진한 색 — 하단 유리의 왼쪽 끝에 얼룩이 서는지 본다
//   `shell-latest-off` · `-off-vivid`  배치를 끈 채 같은 판 — 지금 나가는 홈(채널 · DM 묶음)
//   `shell-latest-fail`   읽음 · 고정 · 알림이 모두 실패한다
// =============================================================================

type Listener = {onMessage?: (event: unknown) => void; onSubscribed?: () => void};
const rooms = new Map<string, Set<Listener>>();
export const LATEST_RAIL = new Proxy(
  {},
  {
    get: (_target, name) => (...args: unknown[]) => {
      if (name !== 'subscribeChannel') return () => undefined;
      const id = String(args[1]).toLowerCase();
      const listener = args[2] as Listener;
      const set = rooms.get(id) ?? new Set<Listener>();
      set.add(listener);
      rooms.set(id, set);
      return () => set.delete(listener);
    },
  },
) as unknown as ChannelRail;

function answer(status: number, body: unknown): Response {
  const text = status === 204 ? '' : JSON.stringify(body);
  return {status, ok: status >= 200 && status < 300, headers: {get: () => null}, text: async () => text, json: async () => body} as unknown as Response;
}

const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const NAMES = '사진 인쇄 재고 후기 단골-모임 시식 포장 새-메뉴 매장 고객-문의 정산 채용 출시-준비 제휴 행사 장비 원두 밀가루 디자인 글감 안전 휴가 제안 배움 냉장고 노래 카드 택배 api general'.split(' ');
/** 진한 단색 얼굴(1×1). 유리 뒤로 비치는 가장 나쁜 경우다. */
const VIVID = ['iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4YaMBAANcAU0NZ2INAAAAAElFTkSuQmCC', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQiToBAAG8ATdzgsyDAAAAAElFTkSuQmCC', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQk1MCAAC8AF+C2CX5AAAAAElFTkSuQmCC', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4dUIDAASqAeto92A9AAAAAElFTkSuQmCC', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQ6YkCAAGyAPu1N9l7AAAAAElFTkSuQmCC'].map(data => `data:image/png;base64,${data}`);
const SAYS = ['사진 다섯 장 올렸어요', '내일 다시 볼게요', '확인했어요', '수량 맞췄어요', '좋아요, 그렇게 해요', '표로 정리했어요'];

export function seedHomeLatest(client: QueryClient, surface: string, ws: string, self: string): void {
  const now = Date.now();
  const few = surface.endsWith('-few');
  const calm = surface.endsWith('-read');
  let face = 0;
  const vivid = surface.endsWith('-vivid') ? () => ({avatarUrl: VIVID[face++ % VIVID.length]}) : () => ({});
  const person = (id: string, displayName: string, handle: string, extra: object = {}) => ({
    ...vivid(),
    id, workspaceId: ws, kind: 'human', status: 'active', role: 'member', displayName, handle, online: true,
    channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  });
  const agent = (id: string, displayName: string, handle: string, extra: object = {}) =>
    person(id, displayName, handle, {kind: 'agent', classification: 'team', ownerHumanId: self, paused: false, ...extra});
  const DOYUN = 'm-doyun', JIAN = 'm-jian', HARIN = 'm-harin', TAEGYEONG = 'm-taegyeong', SEOU = 'm-seou', COMETTO = 'a-cometto', RECIPE = 'a-recipe', ROUTE = 'a-route';
  client.setQueryData(['roster', ws], [
    person(self, '한여름', 'yeoreum', {role: 'owner'}),
    person(DOYUN, '강도윤', 'doyun'), person(JIAN, '백지안', 'jian'), person(HARIN, '오하린', 'harin', {online: false}),
    person(TAEGYEONG, '문태경', 'taegyeong', {presenceStatus: 'dnd'}), person(SEOU, '윤서우', 'seou'),
    agent(COMETTO, '코메토', 'cometto', {defaultIdentity: true}), agent(RECIPE, '레시피 봇', 'recipe', {channelIds: ['ch-x0']}), agent(ROUTE, '배송 길잡이', 'route'),
  ]);
  client.setQueryData(['settings', 'workspace', ws], {id: ws, slug: 'morning', name: '아침상자', updatedAtMs: 0});

  type Seed = {id: string; name?: string; peer?: string; who: string; text?: string; at: number; unread?: number; calls?: number; muted?: boolean; lock?: boolean; extra?: object};
  const base: Seed[] = [
    {id: 'ch-box', name: '겨울-상자', who: DOYUN, text: '리본은 빨강으로 가요. 안내문만 확정되면 오늘 인쇄 넘길게요', at: 4 * MINUTE, unread: 3, calls: 1},
    {id: 'ch-all', name: '전체', who: HARIN, text: '점심 뒤에 시식 있어요. 작업실로 오세요', at: 12 * MINUTE, unread: 5},
    {id: 'dm-jian', peer: JIAN, who: JIAN, text: '안내문 두 번째 안 올렸어요. 첫 줄만 봐 주세요', at: 24 * MINUTE, unread: 1},
    {id: 'ch-recipe', name: '레시피', who: SEOU, text: '반죽 온도 24도로 바꿨어요', at: 32 * MINUTE, unread: 2},
    {id: 'dm-taegyeong', peer: TAEGYEONG, who: TAEGYEONG, extra: {attachments: {images: 2, videos: 0, files: 0}}, at: 40 * MINUTE, unread: 1},
    {id: 'dm-cometto', peer: COMETTO, who: COMETTO, text: '어제 배송 문의 7건을 묶어 뒀어요', at: 46 * MINUTE},
    {id: 'ch-ship', name: '배송', who: ROUTE, text: '성수 쪽 20분 늦어요', at: 64 * MINUTE},
    {id: 'dm-self', peer: self, who: self, text: '장 볼 것: 버터, 박력분, 리본', at: 75 * MINUTE},
    {id: 'dm-recipe', peer: RECIPE, who: RECIPE, text: '버터 재고가 이틀 치 남았어요', at: 90 * MINUTE, unread: 1},
    {id: 'dm-doyun', peer: DOYUN, who: self, text: '네 그 시간 좋아요', at: DAY},
    {id: 'dm-harin', peer: HARIN, who: HARIN, text: '사진 고마워요', at: DAY + 40 * MINUTE},
  ];
  const who = [HARIN, TAEGYEONG, JIAN, SEOU, DOYUN];
  const more: Seed[] = NAMES.map((name, i) => ({
    id: `ch-x${i}`, name, who: who[i % 5] ?? HARIN, text: SAYS[i % 6], at: DAY * (1 + i * 0.7), muted: i === 3, unread: i === 3 ? 4 : 0, lock: name === '정산' || name === '채용',
  }));
  const seeds = (few ? base.filter(seed => ['ch-box', 'ch-all', 'ch-ship', 'dm-jian', 'dm-cometto'].includes(seed.id)) : [...base, ...more]).map(seed => (calm ? {...seed, unread: 0, calls: 0, at: seed.at + DAY} : seed));
  const muted = new Set(seeds.filter(seed => seed.muted).map(seed => seed.id));
  const channels = () => [
    ...seeds.map(seed => ({
      id: seed.id, workspaceId: ws, kind: seed.peer ? 'dm' : seed.lock ? 'private' : 'public', name: seed.name, muted: muted.has(seed.id),
      ...(seed.peer ? {memberIds: seed.peer === self ? [self] : [self, seed.peer]} : {}),
    })),
    // 글이 하나도 없는 방: 답에 없고 이름만 선다.
    ...(few ? [] : [{id: 'ch-empty', workspaceId: ws, kind: 'public', name: '새-채널', muted: false}]),
  ];
  const HEAD = 100;
  const reads = new Map(seeds.map(seed => [seed.id, {last: HEAD - (seed.unread ?? 0), latest: HEAD, mark: null as number | null, calls: seed.calls ?? 0}]));
  const readRow = (id: string) => {
    const row = reads.get(id);
    return row === undefined ? null : {
      channel_id: id, last_read_seq: row.last, latest_seq: row.latest, unread_count: row.latest - row.last, mention_count: row.last < row.latest ? row.calls : 0,
      marked_unread_before_seq: row.mark, latest_readable_seq: row.latest, closed_at_seq: null, history_from_seq: null,
    };
  };
  const lines = new Map(seeds.map(seed => [seed.id, {
    channelId: seed.id,
    lastMessage: {id: `m-${seed.id}`, seq: HEAD, authorMemberId: seed.who, createdAtMs: now - seed.at, type: 'text', ...(seed.text ? {text: seed.text} : {}), edited: false, ...seed.extra},
  }]));
  let prefs = {version: 1, sections: [], starredChannelIds: few || calm ? [] : ['ch-box', 'dm-jian', 'ch-ship']};
  let approvals = calm ? [] : [
    {id: 'ap-1', workspace_id: ws, run_id: 'run-ap-1', channel_id: 'dm-cometto', requested_by: COMETTO, action_type: 'workspace_action', status: 'pending', created_at_ms: now - 5 * MINUTE,
      expires_at_ms: now + 60 * MINUTE, payload: {action: {id: 'channel.create', rows: [{label: '채널', value: '단골-모임'}], required_role: 'admin'}}},
    {id: 'ap-2', workspace_id: ws, run_id: 'run-ap-2', channel_id: 'ch-ship', requested_by: ROUTE, action_type: 'tool_call', status: 'pending', created_at_ms: now - 9 * MINUTE,
      expires_at_ms: now + 40 * MINUTE, payload: {}},
  ];
  const fails = surface.endsWith('-fail');
  let cancelled = false;
  client.setQueryData(['inbox-surface', apiBase(), ws], 'present');

  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const url = String(input);
    const path = url.split('?')[0] ?? url;
    const method = init?.method ?? 'GET';
    const sent = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.includes('generate_204')) return answer(204, null);
    if (path.endsWith('/conversations/latest')) return surface.endsWith('-busy') ? answer(503, {error: {code: 'conversations_busy', message: 'busy'}}) : answer(200, {conversations: [...lines.values()]});
    if (path.endsWith('/sidebar-prefs')) {
      if (method === 'PUT') {
        if (fails) return answer(500, {error: {message: 'no'}});
        prefs = (sent() as {prefs: typeof prefs}).prefs;
      }
      return answer(200, {prefs});
    }
    if (path.endsWith('/run-untaken/cancel')) {
      if (fails) return answer(500, {error: {message: 'no'}});
      cancelled = true;
      return answer(200, {runId: 'run-untaken', status: 'cancelled', linkedWorkSessionIds: [], workSessionsTerminated: false});
    }
    if (path.endsWith('/agent-runs') || (path.includes('/ch-x0/') && path.endsWith('/agent-runs/progress'))) {
      // 다섯 시간째 아무도 가져가지 않은 요청(「사진」). 줄을 누르면 그 글로 가고, 꾹 누른 메뉴의 「요청 취소」가 거둔다.
      return answer(200, {runs: few || calm || cancelled ? [] : [{
        id: 'run-untaken', channelId: 'ch-x0', agentMemberId: RECIPE, triggerMessageId: 'p-ch-x0-1', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, ahead: [],
        createdAtMs: now - 300 * MINUTE, updatedAtMs: now - 300 * MINUTE,
      }]});
    }
    if (path.endsWith('/main-agent')) return answer(200, {agentMemberId: null});
    if (path.endsWith('/read-state')) {
      const id = /channels\/([^/]+)\/read-state/.exec(path)?.[1];
      const row = id === undefined ? undefined : reads.get(id);
      if (row !== undefined && method === 'PUT') {
        if (fails) return answer(500, {error: {message: 'no'}});
        const body = sent();
        row.last = Math.max(row.last, Number(body.last_read_seq));
        row.mark = typeof body.mark_unread_before_seq === 'number' ? body.mark_unread_before_seq : body.read_intent === 'explicit_open' ? null : row.mark;
        return answer(200, readRow(id as string));
      }
      return answer(200, {read_states: [...reads.keys()].map(readRow)});
    }
    if (path.includes('/notification')) {
      if (fails) return answer(500, {error: {message: 'no'}});
      const id = /channels\/([^/]+)\//.exec(path)?.[1];
      if (id !== undefined) (JSON.stringify(sent()).includes('true') ? muted.add(id) : muted.delete(id));
      return answer(200, {muted: id !== undefined && muted.has(id)});
    }
    if (path.includes('/decision')) {
      const id = /approvals\/([^/]+)\//.exec(path)?.[1];
      approvals = approvals.filter(row => row.id !== id);
      return answer(200, {approval_id: id, status: 'approved', decided_by: self, decided_at_ms: Date.now()});
    }
    if (path.endsWith('/approvals')) return answer(200, {approvals});
    if (path.endsWith('/channels')) return answer(200, {channels: channels()});
    if (path.endsWith('/messages')) {
      const id = /channels\/([^/]+)\/messages/.exec(path)?.[1] ?? '';
      const last = lines.get(id)?.lastMessage as {authorMemberId: string; text?: string; createdAtMs: number} | undefined;
      const talk: [string, string][] = [[last?.authorMemberId ?? HARIN, '오전에 정리해서 보낼게요'], [self, '확인했어요. 수량은 120개로 해요'], [SEOU, '네, 120개로 넣을게요'], [last?.authorMemberId ?? HARIN, last?.text ?? '사진 보내 주세요']];
      return answer(200, {messages: last === undefined ? [] : talk.map(([author, body], i) => ({
        id: `p-${id}-${i}`, channelId: id, seq: HEAD - 3 + i, hlcTs: i, hlcCount: 0, authorMemberId: author, type: 'text', body, state: 'sent', createdAtMs: last.createdAtMs - (3 - i) * 7 * MINUTE,
      }))});
    }
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;

  for (const key of [['channels', ws], ['read-state', ws], ['conversations-latest', ws], ['sidebar-prefs', ws], ['home-active-rooms', ws], ['approvals', ws], ['home-peek', ws], ['main-agent', ws]]) {
    client.removeQueries({queryKey: key});
    client.setQueryDefaults(key, {enabled: true, staleTime: 0});
  }

  if (surface.endsWith('-live')) {
    let turn = 0;
    setInterval(() => {
      const seed = more[(turn * 5 + 6) % more.length];
      turn += 1;
      const row = seed === undefined ? undefined : reads.get(seed.id);
      if (seed === undefined || row === undefined) return;
      row.latest += 1;
      const made = {id: `live-${turn}`, seq: row.latest, authorMemberId: TAEGYEONG, createdAtMs: Date.now(), type: 'text', text: '인쇄소에서 전화 왔어요', edited: false};
      lines.set(seed.id, {channelId: seed.id, lastMessage: made});
      for (const listener of rooms.get(seed.id) ?? []) {
        listener.onMessage?.({type: 'message.new', v: 1, ts: Date.now(), seq: made.seq, payload: {
          id: made.id, channel_id: seed.id, seq: made.seq, type: 'text', body: made.text, author_member_id: TAEGYEONG, hlc_ts: made.seq, hlc_count: 0, created_at_ms: made.createdAtMs,
        }});
      }
    }, 10_000);
  }
}
