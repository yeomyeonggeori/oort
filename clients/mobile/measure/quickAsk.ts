import type {QueryClient} from '@tanstack/react-query';

import {clearAgentWorking, markAgentWorking} from '../src/features/agents/workingSignal';
import {dictationNative, type DictationEnd, type DictationEvents, type MomoDictationNative} from '../src/lib/dictation';
import type {ChannelRail} from '../src/realtime/channelRail';

// =============================================================================
// 「코메토에게 시키기」 캡처 하네스 (#8125 · #8126). 실제 셸 · 실제 층이고 서버만 가짜다.
//
//   `shell-ask`           시킨 말에 답 한 줄과 승인 카드가 바로 온다
//   `shell-ask-waiting`   답이 오지 않는다(20초 뒤 닫아도 된다고 말한다)
//   `shell-ask-ahead`     앞에 두 건 → 한 건 → 차례가 와 답한다(18초). 진짜 서버처럼 진행 읽기가 앞의 수를 주고 시작은 에이전트 토픽이 알린다
//   `shell-ask-ahead-slow`  같은 것을 네 배 느리게(「코메토 대화 열기」로 대화에 가서 본다)
//   `shell-ask-code`      에이전트 데려오기: 승인하면 한 번만 보이는 연결 코드가 선다
//   `shell-ask-bundle`    바깥 에이전트의 승인 카드: 값 다섯이 접히지 않는다
//   `shell-ask-long`      긴 답과 카드 둘(넘치는 위아래가 흐려진다)
//   `shell-ask-two`       시킬 상대가 둘(위쪽의 이름을 눌러 고른다)
//   `shell-ask-crew`      다섯이 선다: 코메토 · Hermes(공식 표시) · 그록봇(첫 글자, 쉬는 중) · 레시피 봇(사진) · 배송 길잡이(일시정지). 코메토 · Hermes · 그록봇은
//                         계속 일하고(그록봇은 받은 뒤 하는 일을 알린다) 레시피 봇은 바로 답한다. 그록봇에게는 전에 시킨 일 둘이 있다
//   `shell-ask-crew-answer`  Hermes 와 그록봇이 20초 뒤에 답한다(닫고 기다리면 반기고 점이 선다)
//   `shell-ask-crew-wait` · `-late` · `-cut`  그록봇이 받기만 했다 · 5분 넘게 받지 않는다 · 연결이 끊겨 있다
//   `shell-ask-crew-eight`  여덟이 선다(목록이 안에서 구른다)
//   `shell-ask-crew-denied` · `-fail` · `-deaf`  마이크 권한이 꺼져 있다 · 듣다가 멈춘다 · 이 기기로는 안 된다(마이크가 없다)
//   `shell-ask-offline`   대화를 열지 못한다
//   `shell-ask-fail`      글이 나가지 못한다(다시 보내기)
//   `shell-ask-cut`       카드가 선 뒤 연결이 끊긴다(승인이 잠긴다)
//   `shell-ask-resting`   코메토가 쉰다(쓸 AI 가 없다). `-member` 는 관리자가 아닌 사람, `-paused` 는 일시정지
//
// **마이크는 진짜가 아니다.** 어느 표면에서나 정해진 한 문장이 낱말마다 들려온다: 시뮬레이터의 마이크는 맥의 마이크라 열지 않는다(`pretendToHear`).
//
// 띄운 뒤 하단 줄의 부르기 칸(`shell-ask`)부터 손이나 Maestro 로 누른다. 글자는 `quick-ask-input` · 보내기는 `quick-ask-send` 다.
// =============================================================================

/** 구독한 화면에 새 글을, 에이전트를 듣는 레일에 턴의 소식을 건네는 가짜 실시간. 나머지 구독은 아무것도 보내지 않는다. */
type Listener = {onMessage?: (event: unknown) => void; onEvent?: (event: unknown) => void};
const listeners = new Map<Listener, string>();
export const ASK_RAIL = new Proxy(
  {},
  {
    get: (_target, name) => (...args: unknown[]) => {
      if (name !== 'subscribeChannel' && name !== 'subscribeAgent') return () => undefined;
      const listener = args[name === 'subscribeAgent' ? 3 : 2] as Listener;
      listeners.set(listener, String(args[1]));
      return () => listeners.delete(listener);
    },
  },
) as unknown as ChannelRail;

/** 진짜 받아쓰기 부품 자리에 앉는 가짜. 훅(`useDictation`)과 화면은 실제 것이다. */
function pretendToHear(kind: string): void {
  if (dictationNative === null) return;
  const hears = new Map<keyof DictationEvents, Set<(event: never) => void>>();
  const tell = <K extends keyof DictationEvents>(event: K, body: DictationEvents[K]) => hears.get(event)?.forEach(listener => listener(body as never));
  const words = '다음 주 배송이 늦는 주문만 골라 줘'.split(' ');
  let timers: ReturnType<typeof setInterval>[] = [];
  let text = '';
  const end = (id: number, why: DictationEnd) => {
    timers.forEach(clearInterval);
    tell('onClosing', {id, why});
    setTimeout(() => tell('onEnded', {id, text: why === 'failed' ? '' : text, why}), 300);
  };
  const fake: MomoDictationNative = {
    availability: async () => ({onDevice: kind !== 'deaf', permission: kind === 'denied' ? 'denied' : 'granted'}),
    askPermission: async () => 'granted',
    start: async id => {
      text = '';
      let ticks = 0;
      timers = [
        setInterval(() => {
          ticks += 1;
          const heard = Math.min(words.length, Math.floor((ticks - 6) / 7));
          tell('onLevel', {id, level: 0.6 + 0.25 * Math.sin(ticks / 2) + 0.15 * Math.sin(ticks / 5), left: 60 - ticks / 15});
          if (heard > 0 && words.slice(0, heard).join(' ') !== text) tell('onHeard', {id, text: (text = words.slice(0, heard).join(' '))});
          if (kind === 'fail' && ticks === 30) end(id, 'failed');
        }, 67),
      ];
    },
    stop: async id => end(id, 'stopped'),
    cancel: async () => timers.forEach(clearInterval),
    addListener: (event, listener) => {
      const all = hears.get(event) ?? new Set();
      hears.set(event, all.add(listener as (event: never) => void));
      return {remove: () => void all.delete(listener as (event: never) => void)};
    },
  };
  Object.assign(dictationNative, fake);
}

const COMETTO = 'measure-agent-cometto';
const DM = 'dm-measure-cometto';
const APPROVAL = 'measure-ask-approval';
const HERMES = 'measure-agent-hermes';
const GROK = 'measure-agent-grokbot';
const RECIPE = 'measure-agent-recipe';
const dmOf = (agentId: string) => (agentId === COMETTO ? DM : `dm-${agentId}`);
/** 레시피 봇의 얼굴(잼 병을 위에서 본 그림, 64px). */
const JAM =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABABAMAAABYR2ztAAAAMFBMVEX67Nb2' +
  'vnj2vnb2vnX2vnT2vnL2vnD2vm32vmn2vmT2vmH2vl72vlz2vlv2vlrWSDqOVow5AAABAklEQVR42u2UMW7DMAxFH42gBZwAku6SA+UIOULWbp47uTfI3qUH' +
  '6GGkrc6iDm4iSrKLBk2KIoimb/HrkZQIi+P71XB1w8LdAuE27uECXWRfzwA8bOYIY5xDP9PF01EcXrZThGFSKkMHJsYY46grwwDGAxA1otEA/yW9QjQKEI/a' +
  '+IRoEsCkckxC/Pg1P1IFAN4OriQYfc5UXewq9q4k+Czs/3BgfjHV4v5NkWcYbLZvS0NXHe3ye3gk6GiAYh7aPIelPbvIXucI0JeGFuQUTxlUij5VYRNAvaaD' +
  'YD2AwNJN3OQegoiIjLo2LCelbvP1FN+ruXnXTa8BWL0xZ7j/7WfXJ5UINBi/x0UbAAAAAElFTkSuQmCC';
const LONG_ANSWER = [
  '지난주 「general」 이야기를 세 줄로 줄였어요.',
  '1. 새 판을 금요일에 올려요. 맥과 폰을 같은 날 내요.',
  '2. 초대 링크의 글을 짧게 고쳤어요. 받는 사람이 무엇을 눌러야 하는지 먼저 보여요.',
  '3. 알림이 두 번 오던 것은 고쳤고, 월요일까지 지켜봐요.',
  '더 볼 것이 있으면 이어서 말해 주세요.',
].join('\n\n');

function answer(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {get: () => null},
    text: async () => text,
    json: async () => body,
  } as unknown as Response;
}

export function seedQuickAsk(
  client: QueryClient,
  surface: string,
  workspaceId: string,
  selfId: string,
  setOnline: (online: boolean) => void,
): void {
  pretendToHear(surface.slice('shell-ask-crew-'.length));
  const resting = surface === 'shell-ask-resting' || surface === 'shell-ask-member';
  const crew = surface.startsWith('shell-ask-crew');
  const ahead = surface.startsWith('shell-ask-ahead');
  const kind = surface.slice('shell-ask-crew-'.length);
  const roster = (client.getQueryData<{id: string; kind: string}[]>(['roster', workspaceId]) ?? []).filter(
    member => member.kind !== 'agent',
  );
  const agent = (id: string, extra: object) => ({
    id, workspaceId, kind: 'agent', status: 'active', role: 'member', classification: 'team', ownerHumanId: selfId,
    channelCount: 1, channelIds: ['ch-general'], capabilities: [], createdAtMs: 0, updatedAtMs: 0, paused: false, ...extra,
  });
  client.setQueryData(['roster', workspaceId], [
    ...roster.map(member => (member.id === selfId ? {...member, role: surface === 'shell-ask-member' ? 'member' : 'owner'} : member)),
    agent(COMETTO, {
      displayName: '코메토', handle: 'cometto', defaultIdentity: true, asleep: resting, paused: surface === 'shell-ask-paused',
      ...(ahead ? {channelIds: ['ch-general', DM]} : {}),
    }),
    ...(surface === 'shell-ask-two' || crew ? [agent(HERMES, {displayName: 'Hermes', handle: 'hermes', ...(crew ? {executionPlace: 'same_server', authLocation: 'hermes'} : {})})] : []),
    ...(crew
      ? [
          agent(GROK, {displayName: '그록봇', handle: 'grokbot', hostOnline: false}),
          agent(RECIPE, {displayName: '레시피 봇', handle: 'recipe', avatarUrl: JAM}),
          agent('measure-agent-ship', {displayName: '배송 길잡이', handle: 'ship', paused: true}),
        ]
      : []),
    ...(kind === 'eight'
      ? ['릴리즈 지킴이', '번역 도우미', '일정 봇'].map((displayName, at) => agent(`measure-agent-more-${at}`, {displayName, handle: `more${at}`}))
      : []),
  ]);
  client.setQueryData<{memberIds?: string[]}[]>(['channels', workspaceId], known =>
    [
      ...(known ?? []).filter(channel => channel.memberIds === undefined || roster.some(member => member.id !== selfId && channel.memberIds?.includes(member.id))),
      ...(crew ? [{id: dmOf(GROK), workspaceId, kind: 'dm', muted: false, memberIds: [selfId, GROK]}] : []),
      ...(ahead ? [{id: DM, workspaceId, kind: 'dm', muted: false, memberIds: [selfId, COMETTO]}] : []),
    ],
  );
  /** 대화마다 제 글과 제 차례. */
  const stores: Record<string, object[]> = {};
  const rowsOf = (channelId: string) => (stores[channelId] ??= []);
  const decided = new Set<string>();
  const open: string[] = [];
  const row = (author: string, body: string, extra: object = {}, channelId = DM) => {
    const rows = rowsOf(channelId);
    const seq = rows.length + 1;
    const made = {
      id: `measure-ask-${channelId}-${seq}`, channelId, seq, hlcTs: seq, hlcCount: 0, authorMemberId: author,
      type: 'text', body, state: 'sent', createdAtMs: Date.now(), ...extra,
    };
    rows.push(made);
    return made;
  };
  /** 답은 잠시 뒤 실시간으로 온다. */
  const arrive = (author: string, body: string, extra: {type?: string; props?: object} = {}, channelId = DM) => {
    const made = row(author, body, extra, channelId);
    for (const [listener, hears] of [...listeners]) {
      if (hears !== channelId) continue;
      listener.onMessage?.({
        type: 'message.new', v: 1, ts: Date.now(), seq: made.seq,
        payload: {
          id: made.id, channel_id: channelId, seq: made.seq, type: made.type, body, props: extra.props, author_member_id: author,
          hlc_ts: made.seq, hlc_count: 0, created_at_ms: made.createdAtMs,
        },
      });
    }
  };
  const card = (id: string, name: string, action: string, facts: [string, string][], extra: object = {}) => {
    open.push(id);
    arrive(COMETTO, name, {
      type: 'approval_request',
      props: {
        approval_id: id, run_id: 'measure-ask-run', status: 'pending', title: name, action_type: 'workspace_action', channel_id: DM,
        action: {id: action, rows: facts.map(([label, value]) => ({label, value})), required_role: 'admin'},
        ...extra,
      },
    });
  };
  const reply = () => {
    if (surface === 'shell-ask-long') {
      arrive(COMETTO, LONG_ANSWER);
      card(APPROVAL, '채널 만들기', 'channel.create', [['채널', '#디자인-리뷰'], ['공개 범위', '공개']]);
      card(`${APPROVAL}-2`, '채널 만들기', 'channel.create', [['채널', '#디자인-공지'], ['공개 범위', '공개']]);
    } else if (surface === 'shell-ask-bundle') {
      card(APPROVAL, '에이전트 데려오기', 'agent.invite', [['이름', 'Hermes'], ['하는 일', '포장 사례 조사'], ['채널', '#general'], ['권한', '글 읽기와 쓰기'], ['비용', '한 달 2만 원']],
        {intent: '새 에이전트를 데려오려고 해요', can_decide: true, decision_mode: 'inline'});
    } else if (surface === 'shell-ask-code') {
      arrive(COMETTO, '「Hermes」 에이전트를 데려올게요. 확인해 주세요.');
      card(APPROVAL, '외부 에이전트 데려오기', 'agent.invite', [['새 에이전트', 'Hermes (@hermes)'], ['소유자', '승인한 사람'], ['연결', '연결 코드가 발급돼요']]);
    } else {
      arrive(COMETTO, '「디자인-리뷰」 채널을 만들게요. 확인해 주세요.');
      card(APPROVAL, '채널 만들기', 'channel.create', [['채널', '#디자인-리뷰'], ['공개 범위', '공개']]);
    }
    void client.invalidateQueries({queryKey: ['approvals', workspaceId]});
    if (surface === 'shell-ask-cut') setTimeout(() => setOnline(false), 1_500);
  };
  if (crew) {
    row(selfId, '카드 인사말 써 줘', {}, dmOf(GROK));
    row(GROK, '두 줄로 썼어요.', {}, dmOf(GROK));
    row(selfId, '배송 안내 문장 짧게 줄여 줘', {}, dmOf(GROK));
    row(GROK, '한 줄로 줄였어요.', {}, dmOf(GROK));
  }
  /** 여럿 가운데 하나에게 시켰을 때 그 에이전트가 하는 일. */
  const crewWork = (agentId: string) => {
    const channelId = dmOf(agentId);
    const runId = `measure-ask-run-${agentId}`;
    const mark = (state: 'queued' | 'working', facts: object | undefined, headlines: string[] = []) =>
      markAgentWorking({
        memberId: agentId, channelId, state, source: 'run', runId, headlines, lastActivityAtMs: Date.now(),
        ...(facts === undefined ? {} : {server: {phase: 'queued', leaseState: 'none', queuedAtMs: Date.now(), ...facts} as never}),
      });
    const done = (body: string, afterMs: number) =>
      setTimeout(() => {
        clearAgentWorking(channelId, agentId);
        arrive(agentId, body, {}, channelId);
      }, afterMs);
    if (agentId === RECIPE) return void done('딸기와 레몬을 3 대 1로 넣어요. 끓이는 시간은 18분이에요.', 1_500);
    if (agentId !== GROK) {
      mark('working', undefined);
      if (kind === 'answer' && agentId === HERMES) done('열두 곳 가운데 아홉 곳이 종이 상자예요.', 20_000);
      return;
    }
    if (kind === 'cut') {
      setTimeout(
        () =>
          arrive(
            GROK, '그록봇의 연결이 끊겨 있어서 답하지 못했어요. 워크스페이스 관리자가 AI › 외부 연결에서 다시 연결할 수 있어요.',
            {type: 'system', props: {kind: 'agent_hosted_skip', source: 'server.hosted_agent.notice.v1', reason: 'hosted_connection_unavailable'}},
            channelId,
          ),
        500,
      );
      return;
    }
    if (kind === 'late') return mark('queued', {aheadTotal: 0, queuePosition: 1, queuedAtMs: Date.now() - 6 * 60_000});
    mark('queued', {aheadTotal: 0, queuePosition: 1});
    setTimeout(() => mark('queued', {phase: 'claimed', leaseState: 'live'}), 1_000);
    if (kind === 'wait') return;
    setTimeout(() => mark('working', {phase: 'running', leaseState: 'live'}, ['포장 사례 다섯 곳 보는 중']), 3_000);
    if (kind === 'answer') done('포장 사례를 네 가지로 모았어요.', 20_000);
  };
  /** 우리 서버의 줄. 앞의 수는 앱이 물을 때만 답하고(5초마다 다시 묻는다), 줄에 섰다 · 시작했다는 소식만 에이전트 토픽으로 간다. */
  let line: {asked: string; turnsAhead: number; atMs: number} | null = null;
  const tell = (runStatus: 'queued' | 'running', phase: string) => {
    for (const [listener, hears] of [...listeners]) {
      if (hears !== DM) continue;
      listener.onEvent?.({
        type: 'agent.status', v: 1, ts: Date.now(),
        payload: {run_id: 'measure-ask-run', agent_member_id: COMETTO, channel_id: DM, run_status: runStatus, phase},
      });
    }
  };
  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('generate_204')) return answer(204, '');
    if (url.endsWith('/members/me/main-agent')) {
      return answer(200, method === 'PUT' ? JSON.parse(String(init?.body)) : {agentMemberId: null});
    }
    if (url.endsWith('/dms') && method === 'POST') {
      if (surface === 'shell-ask-offline') throw new TypeError('Network request failed');
      const {memberId} = JSON.parse(String(init?.body)) as {memberId: string};
      return answer(200, {created: false, channel: {id: dmOf(memberId), workspaceId, kind: 'dm', muted: false, memberIds: [selfId, memberId]}});
    }
    // 우리 서버의 에이전트에는 생존 판정이 없다(404).
    if (url.includes('/liveness')) {
      return url.includes(COMETTO) ? answer(404, {error: {code: 'not_found', message: 'not found'}}) : answer(200, {agentMemberId: GROK, state: 'unresponsive'});
    }
    const channelId = /\/channels\/(dm-measure-[^/]+)/.exec(url)?.[1];
    if (channelId !== undefined && url.includes('/messages')) {
      const rows = rowsOf(channelId);
      if (method !== 'POST') return answer(200, {messages: url.includes('after=') ? [] : url.endsWith('limit=1') ? rows.slice(-1) : rows});
      if (surface === 'shell-ask-fail') return answer(422, {error: {code: 'invalid', message: 'nope'}});
      const sent = row(selfId, (JSON.parse(String(init?.body)) as {body: string}).body, {}, channelId);
      if (crew) {
        const agentId = [COMETTO, HERMES, GROK, RECIPE].find(each => dmOf(each) === channelId) ?? COMETTO;
        setTimeout(() => crewWork(agentId), 300);
        return answer(200, sent);
      }
      const pace = surface === 'shell-ask-ahead-slow' ? 4 : 1;
      if (ahead) {
        setTimeout(() => {
          line = {asked: sent.id, turnsAhead: 2, atMs: Date.now()};
          tell('queued', 'queued');
        }, 300);
        setTimeout(() => void (line = line && {...line, turnsAhead: 1}), 8_000 * pace);
        setTimeout(() => {
          line = null;
          tell('running', 'thinking');
        }, 14_000 * pace);
      }
      if (surface !== 'shell-ask-waiting') setTimeout(reply, ahead ? 18_000 * pace : 1_500);
      return answer(200, sent);
    }
    if (url.includes('/decision')) {
      const id = open.find(each => url.includes(`/${each}/`)) ?? APPROVAL;
      decided.add(id);
      const {approve} = JSON.parse(String(init?.body)) as {approve: boolean};
      return answer(200, {
        approval_id: id, status: approve ? 'approved' : 'rejected', decided_by: selfId, decided_at_ms: Date.now(),
        ...(approve && surface === 'shell-ask-code'
          ? {result: {actionId: 'agent.invite', secretOnce: {kind: 'pairing_code', value: '캡처에-쓰는-보기-코드-1234-5678-진짜-연결-코드가-아니에요'}}}
          : {}),
      });
    }
    if (url.includes('/approvals')) {
      return answer(200, {approvals: open.filter(id => !decided.has(id)).map(id => ({
        id, workspace_id: workspaceId, run_id: 'measure-ask-run', channel_id: DM, requested_by: COMETTO,
        action_type: 'workspace_action', status: 'pending', expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {},
      }))});
    }
    if (url.includes(`/${DM}/agent-runs/progress`) && url.includes('include=waiting') && line !== null) {
      return answer(200, {runs: [{
        id: 'measure-ask-run', channelId: DM, agentMemberId: COMETTO, triggerMessageId: line.asked, status: 'queued', phase: 'queued', leaseState: 'none',
        stepCount: 0, turnsAhead: line.turnsAhead, createdAtMs: line.atMs, updatedAtMs: line.atMs,
      }]});
    }
    if (channelId !== undefined) return url.includes('/agent-dm-delivery') ? answer(404, {error: {code: 'not_found', message: 'not found'}}) : answer(200, url.includes('/agent-runs') ? {runs: []} : {});
    // 그 밖의 읽기는 씨앗이 답이다. 끝나지 않는 약속으로 둔다(`seedShell` 과 같은 까닭).
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  client.setQueryDefaults(['approvals', workspaceId], {enabled: true, staleTime: 0});
}
