import type {QueryClient} from '@tanstack/react-query';

import {markTyping} from '../src/features/conversation/typingSignals';
import type {ChannelRail} from '../src/realtime/channelRail';
import {apiBase} from '../src/storage/serverBase';

// =============================================================================
// 폰 홈(사람 · 채널 두 칸)의 캡처 하네스 (#8126, ADR-0239). 실제 셸 · 실제 목록이고 서버와 소켓만 가짜다. 인물과 글은 모두 지어낸 것이다.
//
//   `shell-latest`        대화 마흔: 고정 셋 · 답할 것 셋(승인 둘 · 업무 확인 하나) · 일하는 에이전트
//   `shell-latest-day`    확정 시안의 하루 그대로(나란히 놓고 보는 판). 답할 것 하나
//   `shell-latest-one`    답할 것 하나 · `-late` 시간이 지난 승인 하나(「보기」)
//   `shell-latest-pins`   칸마다 고정 여럿 · `-many` 채널 예순
//   `shell-latest-new`    새 공간(나 혼자) · `-nowork` 업무를 끈 서버
//   `shell-latest-live`   같은 판에 10초마다 새 글이 온다(내려가 있으면 「새 글」 알약)
//   `shell-latest-few`    작은 팀(대화 다섯, 고정 없음)
//   `shell-latest-read`   다 읽은 날. 답할 것이 없다
//   `shell-latest-busy`   마지막 글을 못 읽는다(503) — 이름만 선다
//   `shell-latest-en`     같은 판을 영어로
//   `shell-latest-vivid` 얼굴이 모두 진한 색 — 하단 유리의 왼쪽 끝에 얼룩이 서는지 본다
//   `shell-latest-old`    마지막 글의 길이 없는 옛 서버(404) — 예전 묶음 목록
//   `shell-latest-off` · `-off-vivid`  스위치를 끈 채 같은 판
//   `shell-latest-fail`   읽음 · 고정 · 알림이 모두 실패한다
//   `shell-latest-members` 멤버 목록(확정 시안 phone-1228 3 B): 아직 말을 나누지 않은 에이전트 둘, 숨긴 1:1 하나(문태경, 찾기로 연다), 동료의 개인 에이전트 하나.
//                          글이 예순인 대화라 위로 올려 「아래로」 단추를 본다. 서버는 새 1:1과 숨김을 기억한다
//       `-nowork` 업무를 끈 서버 · `-guest` 게스트 · `-many` 에이전트 열둘 · `-alone` 사람과의 대화가 없다 · `-typing` 상대가 4초 쓰고 4초 쉰다 ·
//       `-typed` 상대가 계속 쓴다 · `-working` 에이전트가 일한다 · `-closefail` 숨김 풀기가 실패한다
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

/** 이 방을 듣는 화면들에 소켓의 사건 하나를 보낸다. */
export function pushToRoom(channelId: string, event: unknown): void {
  for (const listener of rooms.get(channelId.toLowerCase()) ?? []) listener.onMessage?.(event);
}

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
  const day = surface.endsWith('-day');
  const fresh = surface.endsWith('-new');
  const members = surface.startsWith('shell-latest-members');
  const single = day || surface.endsWith('-one') || surface.endsWith('-late');
  let face = 0;
  const vivid = surface.endsWith('-vivid') ? () => ({avatarUrl: VIVID[face++ % VIVID.length]}) : () => ({});
  const person = (id: string, displayName: string, handle: string, extra: object = {}) => ({
    ...vivid(),
    id, workspaceId: ws, kind: 'human', status: 'active', role: 'member', displayName, handle, online: true,
    channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  });
  const agent = (id: string, displayName: string, handle: string, extra: object = {}) =>
    person(id, displayName, handle, {kind: 'agent', classification: 'team', ownerHumanId: self, paused: false, ...extra});
  const YUN = 'm-yun', MUN = 'm-mun', HERMES = 'a-hermes', DOTS = 'a-dots', MUSE = 'a-muse';
  const newcomers = surface.includes('-many') ? ['가람', '나루', '다온', '라온', '마음', '바다', '새봄', '아름', '자람'] : [];
  const DOYUN = 'm-doyun', JIAN = 'm-jian', HARIN = 'm-harin', TAEGYEONG = 'm-taegyeong', SEOU = 'm-seou', MARU = 'm-maru', SOL = 'm-sol', COMETTO = 'a-cometto', RECIPE = 'a-recipe', ROUTE = 'a-route';
  client.setQueryData(['roster', ws], members ? [
    person(self, '정하윤', 'hayun', {role: surface.includes('-guest') ? 'guest' : 'owner'}), person(YUN, '윤서', 'yunseo'), person(MUN, '문태경', 'taekyung'),
    agent(COMETTO, '코메토', 'cometto', {defaultIdentity: true, channelIds: ['ch-ship']}), agent(HERMES, '헤르메스', 'hermes'),
    agent(DOTS, '닷츠', 'dots'), agent(MUSE, '뮤즈', 'muse', {paused: true}),
    // 동료의 개인 에이전트. 서버의 명부에는 있지만 내가 부를 수 없다.
    agent('a-yuns', '윤서의 비서', 'yuns', {classification: 'personal', callableBy: 'owner_only', ownerHumanId: YUN}),
    ...newcomers.map((name, i) => agent(`a-new${i}`, name, `new${i}`)),
    ...(newcomers.length > 0 ? [agent('a-mine', '내 비서', 'mine', {classification: 'personal', callableBy: 'owner_only', ownerHumanId: self})] : []),
  ] : fresh ? [person(self, '한여름', 'yeoreum', {role: 'owner'})] : [
    person(self, '한여름', 'yeoreum', {role: 'owner'}),
    person(DOYUN, '강도윤', 'doyun', {statusText: '인쇄소 다녀와요'}), person(JIAN, '백지안', 'jian', {statusText: '오전엔 촬영장'}), person(HARIN, '오하린', 'harin', {online: false, statusText: '시식 준비 중'}),
    person(TAEGYEONG, '문태경', 'taegyeong', {presenceStatus: 'dnd'}), person(SEOU, '윤서우', 'seou'),
    ...(day ? [person(MARU, '정마루', 'maru'), person(SOL, '임솔', 'sol', {statusText: '금요일은 쉬어요'})] : []),
    agent(COMETTO, '코메토', 'cometto', {defaultIdentity: true}), agent(RECIPE, '레시피 봇', 'recipe', {channelIds: ['ch-x0']}), agent(ROUTE, '배송 길잡이', 'route'),
  ]);
  client.setQueryData(['settings', 'workspace', ws], {id: ws, slug: 'morning', name: '아침상자', updatedAtMs: 0});

  type Seed = {id: string; name?: string; peer?: string; group?: string[]; who: string; text?: string; at: number; unread?: number; calls?: number; muted?: boolean; lock?: boolean; extra?: object};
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
    // 이름이 아주 긴 그룹 대화: 고정과 알림 끔이 다 붙어도 시각은 오른쪽 끝에 남는다.
    {id: 'dm-group', group: [DOYUN, JIAN, HARIN, TAEGYEONG, SEOU], who: SEOU, text: '여섯이 다 모이는 날은 목요일뿐이에요. 두 시부터 네 시까지 작업실에서 봐요', at: 28 * MINUTE, unread: 6, muted: true},
  ];
  // 확정 시안(`home.js`의 「아침상자」)의 하루. 때는 오늘 · 어제 · 그 앞날의 시각이다.
  const clock = (daysAgo: number, hour: number, minute: number) => now - (new Date(now).setHours(0, 0, 0, 0) - daysAgo * DAY + (hour * 60 + minute) * MINUTE);
  const drawn: Seed[] = [
    {id: 'ch-ship', name: '배송', who: ROUTE, text: '송장 48건을 만들어도 될까요?', at: clock(0, 9, 24), unread: 1},
    {id: 'ch-box', name: '겨울-상자', who: DOYUN, text: '안내문만 정해지면 오늘 인쇄 넘길게요', at: clock(0, 9, 38), unread: 3},
    {id: 'dm-jian', peer: JIAN, who: JIAN, text: '첫 줄만 봐 주세요', at: clock(0, 9, 32), unread: 2},
    {id: 'dm-recipe', peer: RECIPE, who: RECIPE, text: '네, 다시 재고 있어요', at: clock(0, 9, 22)},
    {id: 'ch-all', name: '전체', who: HARIN, text: '점심 뒤에 시식 있어요. 작업실로 오세요', at: clock(0, 8, 57), unread: 1, muted: true},
    {id: 'dm-taegyeong', peer: TAEGYEONG, who: self, text: '네, 이따 볼게요', at: clock(0, 8, 40), muted: true},
    {id: 'dm-cometto', peer: COMETTO, who: COMETTO, text: '어제 배송 문의 7건을 묶어 뒀어요', at: clock(0, 8, 30)},
    {id: 'ch-photo', name: '사진', who: SEOU, text: '흔들린 사진부터 뺄게요', at: clock(0, 9, 5)},
    {id: 'ch-recipe', name: '레시피', who: HARIN, text: '잼은 조금 덜 달게 해요', at: clock(1, 18, 2), muted: true},
    {id: 'ch-pack', name: '포장재', who: MARU, text: '크림색 종이 200장 들어왔어요', at: clock(1, 15, 12)},
    {id: 'dm-harin', peer: HARIN, who: HARIN, text: '내일 딸기 들어와요', at: clock(1, 19, 10), muted: true},
    {id: 'dm-doyun', peer: DOYUN, who: DOYUN, text: '사진 고맙습니다', at: clock(1, 16, 44)},
    {id: 'dm-maru', peer: MARU, who: MARU, text: '창고 열쇠는 책상 위예요', at: clock(2, 18, 20)},
    {id: 'ch-regular', name: '단골-모임', who: COMETTO, text: '12월 모임은 스물네 명이에요', at: clock(2, 15, 0)},
    {id: 'dm-seou', peer: SEOU, who: SEOU, text: '다음 주 촬영 날짜 정해요', at: clock(2, 11, 30)},
    {id: 'ch-money', name: '정산', who: SOL, text: '11월 정산 다 맞췄어요', at: clock(3, 17, 0)},
    {id: 'ch-shoot', name: '촬영', who: SEOU, text: '스튜디오는 두 시부터예요', at: clock(3, 10, 20)},
    {id: 'dm-sol', peer: SOL, who: self, text: '영수증 모아 둘게요', at: clock(3, 16, 10)},
  ];
  // 확정 시안(`phone-1228-src/home.js`)의 네 줄과 숨긴 대화 하나.
  const mates: Seed[] = [
    {id: 'dm-yun', peer: YUN, who: YUN, text: '오, 빠르네요!', at: clock(0, 9, 14)},
    {id: 'dm-cometto', peer: COMETTO, who: COMETTO, text: '늦는 상자는 열두 개예요', at: clock(0, 8, 55)},
    {id: 'dm-hermes', peer: HERMES, who: HERMES, text: '오늘 서울은 대체로 맑아요', at: clock(24, 10, 0)},
    {id: 'dm-self', peer: self, who: self, text: '포장 끈 사기', at: clock(60, 10, 0)},
    {id: 'dm-mun', peer: MUN, who: MUN, text: '냉장 칸 비워 둘게요', at: clock(1, 17, 0)},
    {id: 'ch-ship', name: '배송', who: YUN, text: '늦는 상자 모아 뒀어요', at: clock(0, 9, 2)},
    {id: 'ch-work', name: '출근', who: MUN, text: '오늘은 열 시에 봐요', at: clock(0, 8, 30)},
  ];
  const who = [HARIN, TAEGYEONG, JIAN, SEOU, DOYUN];
  const more: Seed[] = NAMES.map((name, i) => ({
    id: `ch-x${i}`, name, who: who[i % 5] ?? HARIN, text: SAYS[i % 6], at: DAY * (1 + i * 0.7), muted: i === 3, unread: i === 3 ? 4 : 0, lock: name === '정산' || name === '채용',
  }));
  if (surface.endsWith('-many')) for (let i = 0; i < 28; i += 1) more.push({id: `ch-y${i}`, name: `지난-행사-${i + 1}`, who: who[i % 5] ?? HARIN, text: SAYS[i % 6], at: DAY * (22 + i)});
  const seeds = (members ? mates.filter(seed => !surface.includes('-alone') || seed.id.startsWith('ch-')) : fresh ? [] : day ? drawn : few ? base.filter(seed => ['ch-box', 'ch-all', 'ch-ship', 'dm-jian', 'dm-cometto'].includes(seed.id)) : [...base, ...more]).map(seed => (calm ? {...seed, unread: 0, calls: 0, at: seed.at + DAY} : seed));
  const muted = new Set(seeds.filter(seed => seed.muted).map(seed => seed.id));
  const channels = () => [
    ...seeds.map(seed => ({
      id: seed.id, workspaceId: ws, kind: seed.peer || seed.group ? 'dm' : seed.lock ? 'private' : 'public', name: seed.name, muted: muted.has(seed.id),
      ...(seed.group ? {memberIds: [self, ...seed.group]} : seed.peer ? {memberIds: seed.peer === self ? [self] : [self, seed.peer]} : {}),
    })),
    // 글이 하나도 없는 방: 답에 없고 이름만 선다.
    ...(few || day || fresh || members ? [] : [{id: 'ch-empty', workspaceId: ws, kind: 'public', name: '새-채널', muted: false}]),
  ];
  const HEAD = 100;
  const reads = new Map(seeds.map(seed => [seed.id, {last: HEAD - (seed.unread ?? 0), latest: HEAD, mark: null as number | null, calls: seed.calls ?? 0}]));
  const closed = new Set(members ? ['dm-mun'] : []);
  const readRow = (id: string) => {
    const row = reads.get(id);
    return row === undefined ? null : {
      channel_id: id, last_read_seq: row.last, latest_seq: row.latest, unread_count: row.latest - row.last, mention_count: row.last < row.latest ? row.calls : 0,
      marked_unread_before_seq: row.mark, latest_readable_seq: row.latest, closed_at_seq: closed.has(id) ? HEAD : null, history_from_seq: null,
    };
  };
  const lines = new Map(seeds.map(seed => [seed.id, {
    channelId: seed.id,
    lastMessage: {id: `m-${seed.id}`, seq: HEAD, authorMemberId: seed.who, createdAtMs: now - seed.at, type: 'text', ...(seed.text ? {text: seed.text} : {}), edited: false, ...seed.extra},
  }]));
  let prefs = {version: 1, sections: [], starredChannelIds: few || calm || fresh || members ? [] : day ? ['dm-jian', 'dm-recipe', 'dm-taegyeong', 'ch-box', 'ch-ship', 'ch-all']
    : surface.endsWith('-pins') ? ['dm-group', 'dm-harin', 'dm-cometto', 'dm-jian', 'dm-doyun', 'ch-x2', 'ch-box', 'ch-x3', 'ch-ship', 'ch-x9'] : ['ch-box', 'dm-jian', 'ch-ship', 'dm-group']};
  let approvals = calm || fresh || members ? [] : surface.endsWith('-late') ? [
    {id: 'ap-late', workspace_id: ws, run_id: 'run-ap-late', channel_id: 'dm-cometto', request_message_id: 'p-dm-cometto-1', requested_by: COMETTO, action_type: 'workspace_action', status: 'pending', created_at_ms: now - 90 * MINUTE,
      expires_at_ms: now - 5 * MINUTE, payload: {action: {id: 'channel.create', rows: [{label: '채널', value: '단골-모임'}], required_role: 'admin'}}},
  ] : [
    {id: 'ap-1', workspace_id: ws, run_id: 'run-ap-1', channel_id: 'dm-cometto', request_message_id: 'p-dm-cometto-1', requested_by: COMETTO, action_type: 'workspace_action', status: 'pending', created_at_ms: now - 5 * MINUTE,
      expires_at_ms: now + 60 * MINUTE, payload: {action: {id: 'channel.create', rows: [{label: '채널', value: '단골-모임'}], required_role: 'admin'}}},
    {id: 'ap-2', workspace_id: ws, run_id: 'run-ap-2', channel_id: 'ch-ship', request_message_id: 'p-ch-ship-1', requested_by: ROUTE, action_type: 'tool_call', status: 'pending', created_at_ms: now - 9 * MINUTE,
      expires_at_ms: now + 40 * MINUTE, payload: {}},
  ].slice(0, single ? 1 : 2);
  const fails = surface.endsWith('-fail');
  let cancelled = false;
  client.setQueryData(['inbox-surface', apiBase(), ws], 'present');

  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const url = String(input);
    const path = url.split('?')[0] ?? url;
    const method = init?.method ?? 'GET';
    const sent = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.includes('generate_204')) return answer(204, null);
    if (path.endsWith('/conversations/latest') && surface.endsWith('-old')) return answer(404, {error: {code: 'not_found', message: 'no'}});
    if (path.endsWith('/projects')) return surface.includes('-nowork') ? answer(404, {error: {code: 'not_found', message: 'no'}}) : answer(200, {projects: url.includes('state=archived') ? [] : [{id: 'p-1', name: '겨울 상자', state: 'active', paused: false, myRole: 'lead'}]});
    if (path.endsWith('/work-items')) return answer(200, {workItems: [], counts: {open: 0, done: 0}});
    if (path.endsWith('/inbox')) return answer(200, {items: [], nextCursor: null, unreadCount: 0, workConfirmationsPending: single || calm || fresh || members ? [] : [{
      number: 31, title: '안내문 마지막 확인', projectId: 'p-1', projectName: '겨울 상자', stageName: '확인', stepId: 'st-31', requestedAt: new Date(now - 14 * MINUTE).toISOString(),
    }]});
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
      return answer(200, {runs: few || calm || day || fresh || members || cancelled ? [] : [{
        id: 'run-untaken', channelId: 'ch-x0', agentMemberId: RECIPE, triggerMessageId: 'p-ch-x0-1', status: 'queued', phase: 'queued', leaseState: 'none', stepCount: 0, ahead: [],
        createdAtMs: now - 300 * MINUTE, updatedAtMs: now - 300 * MINUTE,
      }]});
    }
    // 바깥 에이전트라 생존 판정이 있다. 판정이 없으면 앱은 우리 서버의 에이전트로 읽고 「아직 받지 않았어요」를 세우지 않는다(ADR-0245 CQ7-9).
    // 쉬는 에이전트도 멤버 목록에 서고, 얼굴의 점이 그것을 말한다.
    if (members && path.endsWith('/liveness')) return answer(200, {agentMemberId: /agents\/([^/]+)\/liveness/.exec(path)?.[1], state: path.includes(MUSE) ? 'inactive' : 'alive_idle'});
    if (path.endsWith(`/${RECIPE}/liveness`)) return answer(200, {agentMemberId: RECIPE, state: 'work_waiting'});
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
    if (members && path.endsWith('/dms')) {
      const {memberId} = sent() as {memberId: string};
      const known = seeds.find(seed => seed.peer === memberId);
      if (known === undefined) {
        seeds.push({id: `dm-of-${memberId}`, peer: memberId, who: memberId, at: 0});
        reads.set(`dm-of-${memberId}`, {last: 0, latest: 0, mark: null, calls: 0});
      }
      return answer(200, {channel: channels().find(one => one.memberIds?.includes(memberId)), created: known === undefined});
    }
    if (members && path.endsWith('/closure')) {
      if (surface.includes('-closefail')) return answer(500, {error: {message: 'no'}});
      const id = /channels\/([^/]+)\/closure/.exec(path)?.[1] ?? '';
      if (method === 'DELETE') closed.delete(id);
      else closed.add(id);
      return answer(200, readRow(id));
    }
    if (path.endsWith('/channels')) return answer(200, {channels: channels()});
    if (path.endsWith('/messages')) {
      const id = /channels\/([^/]+)\/messages/.exec(path)?.[1] ?? '';
      const last = lines.get(id)?.lastMessage as {authorMemberId: string; text?: string; createdAtMs: number} | undefined;
      if (members && last !== undefined) {
        return answer(200, {messages: /before/i.test(url) ? [] : Array.from({length: 60}, (_, i) => ({
          id: `p-${id}-${i}`, channelId: id, seq: HEAD - 59 + i, hlcTs: i, hlcCount: 0, authorMemberId: i % 3 === 1 ? self : last.authorMemberId, type: 'text',
          body: i === 59 ? last.text : SAYS[i % 6], state: 'sent', createdAtMs: last.createdAtMs - (59 - i) * 3 * MINUTE,
        }))});
      }
      const talk: [string, string][] = [[last?.authorMemberId ?? HARIN, '오전에 정리해서 보낼게요'], [self, '확인했어요. 수량은 120개로 해요'], [SEOU, '네, 120개로 넣을게요'], [last?.authorMemberId ?? HARIN, last?.text ?? '사진 보내 주세요']];
      return answer(200, {messages: last === undefined ? [] : talk.map(([author, body], i) => ({
        id: `p-${id}-${i}`, channelId: id, seq: HEAD - 3 + i, hlcTs: i, hlcCount: 0, authorMemberId: author, type: 'text', body, state: 'sent', createdAtMs: last.createdAtMs - (3 - i) * 7 * MINUTE,
      }))});
    }
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;

  for (const key of [['channels', ws], ['read-state', ws], ['conversations-latest', ws], ['sidebar-prefs', ws], ['home-active-rooms', ws], ['approvals', ws], ['main-agent', ws], ['projects', ws], ['work-items', ws]]) {
    client.removeQueries({queryKey: key});
    client.setQueryDefaults(key, {enabled: true, staleTime: 0});
  }

  if (surface.includes('-typing') || surface.includes('-typed')) {
    let turn = 0;
    setInterval(() => {
      turn += 1;
      if (surface.includes('-typing') && turn % 8 >= 4) return;
      const ts = Date.now();
      for (const id of ['dm-yun', 'ch-ship']) markTyping({type: 'ephemeral.typing', v: 1, ts, payload: {workspace_id: ws, channel_id: id, member_id: YUN, expires_at: ts + 1_200}});
    }, 1_000);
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
