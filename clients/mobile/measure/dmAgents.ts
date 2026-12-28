import {HOSTED_AGENT_SCOPES} from '@momo/core/features/hostedAgents/model';
import type {QueryClient} from '@tanstack/react-query';

import {pushToRoom, seedHomeLatest} from './homeLatest';

// =============================================================================
// 에이전트가 함께 있는 대화의 캡처 하네스 (#8126, 확정 시안 phone-1228 2 B). 실제 셸 · 실제 홈 · 실제 대화 화면이고 서버와 소켓만 가짜다. 인물과 글은 모두
// 지어낸 것이다.
//
//   `shell-latest-agents`        에이전트 하나 · 둘 · 넷, 긴 이름, 같은 사람과의 방 둘, 그룹, 나뿐인 방, 에이전트와의 1:1. 숨긴 그룹 하나와 나간 사람과의
//                                1:1 하나는 찾기로만 나온다
//       `-old`   에이전트를 부르고 답하는 방식을 바꾸는 길이 없는 서버(404)
//       `-live`  열어 둔 대화에 6초마다 닷츠가 들어왔다 나간다
//       `-full`  부르면 「자리가 없어요」로 거절된다
//   `shell-latest-agents-door`   이름 옆의 ＋(확정 시안 phone-1228 5 B): 시안의 사람 · 에이전트 셋 · 대화 그대로다. 코메토는 서버가 돌리고 닷츠와 뮤즈는 바깥이다
//       `-member` 관리자가 아닌 멤버. 제 바깥 에이전트(피클) 하나가 있다 · `-guest` 게스트 · `-shut` 게스트가 있는 채널 · `-old` · `-full` 은 위와 같다
// =============================================================================

const SEQ0 = 100;
const MINUTE = 60_000;

function answer(status: number, body: unknown): Response {
  const text = status === 204 ? '' : JSON.stringify(body);
  return {status, ok: status >= 200 && status < 300, headers: {get: () => null}, text: async () => text, json: async () => body} as unknown as Response;
}
const missing = () => answer(404, {error: {code: 'not_found', message: 'no'}});

interface Line {
  who: string;
  body: string;
  type?: string;
  props?: Record<string, unknown>;
  runId?: string;
}

export function seedDmAgents(client: QueryClient, surface: string, ws: string, self: string): void {
  seedHomeLatest(client, 'shell-latest-members', ws, self);
  const base = globalThis.fetch;
  const old = surface.includes('-old');
  const door = surface.includes('-door');
  const member = surface.includes('-member');
  const YUN = 'm-yun', MUN = 'm-mun', HAN = 'm-han', LONG = 'm-long', GONE = 'm-gone';
  const COMETTO = 'a-cometto', DOTS = 'a-dots', MUSE = 'a-muse', HERMES = 'a-hermes', WEEKLY = 'a-weekly', PICKLE = 'a-pickle';
  const person = (id: string, displayName: string, handle: string, extra: object = {}) => ({
    id, workspaceId: ws, kind: 'human', status: 'active', role: 'member', displayName, handle, online: true,
    channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  });
  const agent = (id: string, displayName: string, handle: string, extra: object = {}) =>
    person(id, displayName, handle, {kind: 'agent', role: undefined, online: undefined, classification: 'team', callableBy: 'everyone', ownerHumanId: self, paused: false, ...extra});
  const outside = {brain: 'external', agentModel: 'hosted-agent', executionPlace: 'external_connection', classificationStatus: 'classified'};
  let roster = [
    person(self, '정하윤', 'hayun', {role: member ? 'member' : surface.includes('-guest') ? 'guest' : 'owner', channelIds: ['ch-ship', 'ch-work']}), person(YUN, '윤서', 'yunseo'), person(MUN, '문태경', 'taekyung', {online: false, ...(member ? {role: 'admin', channelIds: ['ch-ship']} : {})}),
    person(HAN, '한지후', 'jihu', {presenceStatus: 'away'}), person(LONG, '김하늘바람별구름이정답고운사람들모임', 'haneulbaram'),
    agent(COMETTO, '코메토', 'cometto', {defaultIdentity: true, channelIds: door ? ['ch-ship'] : []}), agent(DOTS, '닷츠', 'dots', outside),
    agent(MUSE, '뮤즈', 'muse', outside), agent(HERMES, '헤르메스', 'hermes'), agent(WEEKLY, '주간 보고 정리 도우미', 'weekly-report-helper'),
    ...(door && member ? [agent(PICKLE, '피클', 'pickle', {...outside, classification: 'personal', callableBy: 'owner_only'})] : []),
  ];
  if (door) roster = roster.filter(one => one.id !== HERMES && one.id !== WEEKLY);
  const nameOf = (id: string) => roster.find(one => one.id === id)?.displayName ?? '';
  const isAgent = (id: string) => id.startsWith('a-');
  client.setQueryData(['roster', ws], roster);

  const say = (who: string, body: string): Line => ({who, body});
  const seat = (id: string, event: 'joined' | 'removed', by: string): Line => ({
    who: by, type: 'system', body: `${nameOf(id)}가 ${event === 'joined' ? '들어왔어요 · 이후 대화를 봐요' : '나갔어요 · 이제 이 대화를 보지 못해요'}`,
    props: {kind: 'dm_agent_membership', event, agent_member_id: id},
  });
  const talk = new Map<string, {ago: number; lines: Line[]}>([
    ['dm-duo1', {ago: 1, lines: [
      say(YUN, '새해 상자 사진 정리 끝났어요?'), say(self, '코메토랑 같이 해 볼까요?'), seat(COMETTO, 'joined', YUN), say(self, '@cometto 사진을 날짜별로 나눠 줘'),
      say(COMETTO, '나눴어요. 모두 48장이에요.'), say(self, '12월 것만 따로 모아 줘'), say(COMETTO, '아홉 장이에요. 폴더를 만들어 뒀어요.'), say(YUN, '오, 빠르네요!'),
    ]}],
    ['dm-solo', {ago: 9, lines: [say(self, '늦는 상자만 모아 줘'), say(COMETTO, '늦는 상자는 열두 개예요')]}],
    ['dm-plain', {ago: 21, lines: [say(self, '사진은 어디 있어요?'), say(YUN, '사진은 폴더에 올려 뒀어요')]}],
    ['dm-duo2', {ago: 34, lines: [say(HAN, '내일 회의 준비 같이 봐요.'), seat(COMETTO, 'joined', HAN), seat(DOTS, 'joined', HAN), say(self, '@dots 내일 회의 알려 줘'), say(DOTS, '오전 10시에 하나 있어요. 배송 회의예요.')]}],
    ['dm-duo4', {ago: 47, lines: [say(MUN, '다 불러 놓고 한 번에 볼까요?'), ...[COMETTO, DOTS, MUSE, HERMES].map(id => seat(id, 'joined', MUN)), say(self, '@muse 딸기 상자 사진 찾아 줘'), say(MUSE, '세 장 찾았어요. 여기 둘게요.')]}],
    ['dm-long', {ago: 58, lines: [say(LONG, '이번 주 보고는 같이 써요.'), seat(WEEKLY, 'joined', LONG), seat(COMETTO, 'joined', LONG), say(WEEKLY, '지난주 글을 모아 두었어요.')]}],
    ['dm-group', {ago: 73, lines: [say(YUN, '이 방에서 배송 이야기만 해요.'), seat(COMETTO, 'joined', MUN), say(COMETTO, '늦는 상자는 열두 개예요.'), say(MUN, '제가 볼게요.')]}],
    ['dm-mine', {ago: 88, lines: [say(self, '@cometto 오늘 할 일 모아 줘'), say(COMETTO, '세 가지예요.'), say(DOTS, '회의는 두 개예요.')]}],
    ['dm-self', {ago: 120, lines: [say(self, '포장 끈 사기')]}],
    ['dm-hidden', {ago: 4_000, lines: [say(HAN, '시식 날짜는 목요일로 해요')]}],
    ['dm-gone', {ago: 9_000, lines: [say(GONE, '그동안 고마웠어요')]}],
    ['ch-ship', {ago: 30, lines: [say(YUN, '늦는 상자 모아 뒀어요')]}],
    ['ch-work', {ago: 60, lines: [say(MUN, '오늘은 열 시에 봐요')]}],
  ]);
  if (door) {
    talk.set('dm-plain', {ago: 2, lines: [say(YUN, '새해 상자 사진 정리 끝났어요?'), say(self, '거의요. 같이 볼까요?'), say(YUN, '좋아요. 코메토도 부르면 빠르겠네요.')]});
    talk.set('ch-ship', {ago: 3, lines: [say(MUN, '냉장 칸 비워 뒀어요.'), say(YUN, '딸기 상자 사진은 누가 갖고 있어요?'), say(self, '제가 찾아볼게요.')]});
    talk.set('dm-long', {ago: 58, lines: [say(LONG, '이번 주 보고는 같이 써요.'), seat(COMETTO, 'joined', LONG), say(COMETTO, '지난주 글을 모아 두었어요.')]});
    talk.delete('dm-duo4');
  }
  const seats: Record<string, string[]> = {
    'dm-duo1': [self, YUN, COMETTO], 'dm-solo': [self, COMETTO], 'dm-plain': [self, YUN], 'dm-duo2': [self, HAN, COMETTO, DOTS], 'dm-duo4': [self, MUN, COMETTO, DOTS, MUSE, HERMES],
    'dm-long': door ? [self, LONG, COMETTO] : [self, LONG, WEEKLY, COMETTO], 'dm-group': [self, YUN, MUN, COMETTO], 'dm-mine': [self, COMETTO, DOTS], 'dm-self': [self],
    'dm-hidden': [self, YUN, HAN, COMETTO], 'dm-gone': [self, GONE],
  };
  const NAMES: Record<string, string> = {'ch-ship': '배송', 'ch-work': '출근'};
  const closed = new Set(['dm-hidden']);
  const calledOnly = new Set<string>();
  const channels = () => [...talk.keys()].map(id => (NAMES[id] === undefined
    ? {id, workspaceId: ws, kind: 'dm', muted: false, dmKey: seats[id]!.length > 2 ? `admitted:${id}` : seats[id]!.join(':'), memberIds: seats[id]}
    : {id, workspaceId: ws, kind: 'public', name: NAMES[id], muted: false, ...(door && id === 'ch-ship' ? {memberIds: [...Array.from({length: 11}, (_, i) => `m-crew${i}`), ...roster.filter(one => one.kind === 'agent' && one.channelIds.includes(id as never)).map(one => one.id)]} : {})}));
  const now = Date.now();
  const messages = (id: string) => {
    const {ago = 0, lines = []} = talk.get(id) ?? {};
    return lines.map((line, i) => ({
      id: `p-${id}-${i}`, channelId: id, seq: SEQ0 + i, hlcTs: i, hlcCount: 0, authorMemberId: line.who, type: line.type ?? 'text', body: line.body, state: 'sent',
      createdAtMs: now - (ago + lines.length - 1 - i) * MINUTE, ...(line.props ? {props: line.props} : {}), ...(line.runId ? {runId: line.runId} : {}),
    }));
  };
  const latest = (id: string) => {
    const last = messages(id).filter(({type}) => type === 'text').at(-1);
    return last === undefined ? [] : [{channelId: id, lastMessage: {id: last.id, seq: last.seq, authorMemberId: last.authorMemberId, createdAtMs: last.createdAtMs, type: 'text', text: last.body, edited: false}}];
  };
  const readRow = (id: string) => {
    const top = SEQ0 + (talk.get(id)?.lines.length ?? 1) - 1;
    return {channel_id: id, last_read_seq: top, latest_seq: top, unread_count: 0, mention_count: 0, marked_unread_before_seq: null, latest_readable_seq: top, closed_at_seq: closed.has(id) ? top : null, history_from_seq: null};
  };
  const push = (id: string, line: Line) => {
    talk.get(id)?.lines.push(line);
    const made = messages(id).at(-1);
    if (made === undefined) return;
    pushToRoom(id, {type: 'message.new', v: 1, ts: Date.now(), seq: made.seq, payload: {
      id: made.id, channel_id: id, seq: made.seq, type: made.type, body: made.body, author_member_id: made.authorMemberId, hlc_ts: made.seq, hlc_count: 0, created_at_ms: Date.now(),
      ...(line.props ? {props: line.props} : {}), ...(line.runId ? {run_id: line.runId} : {}),
    }});
  };
  const sit = (id: string, who: string, by = self) => {
    seats[id] = [...seats[id]!, who];
    push(id, seat(who, 'joined', by));
  };
  const leave = (id: string, who: string, by = self) => {
    seats[id] = seats[id]!.filter(one => one !== who);
    push(id, seat(who, 'removed', by));
  };
  let calls = 0;
  // 바깥 연결: 닷츠는 지난 대화까지, 뮤즈는 부른 글만 읽는다. 피클은 관리자가 아닌 내 것이라 추가를 요청한다.
  const connection = (agentMemberId: string, reads: boolean) => ({
    id: `c-${agentMemberId}`, agentMemberId, status: 'active', authMode: 'static_bearer', audience: '/v1/mcp/agent-port', approvedChannelIds: [],
    approvedScopes: HOSTED_AGENT_SCOPES.filter(scope => reads || scope !== 'messages:read'), createdAtMs: 1, updatedAtMs: 1,
  });
  const seatAsks: Record<string, unknown>[] = [];

  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const url = String(input);
    const path = url.split('?')[0] ?? url;
    const method = init?.method ?? 'GET';
    const sent = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
    const room = /channels\/([^/]+)\//.exec(path)?.[1];
    if (path.endsWith('/roster')) return answer(200, {members: roster});
    if (path.endsWith('/channels')) return answer(200, {channels: channels()});
    if (path.endsWith('/conversations/latest')) return answer(200, {conversations: [...talk.keys()].flatMap(latest)});
    if (path.endsWith('/read-state')) return answer(200, room === undefined ? {read_states: [...talk.keys()].map(readRow)} : readRow(room));
    if (path.endsWith('/closure') && room !== undefined) {
      if (method === 'DELETE') closed.delete(room);
      else closed.add(room);
      return answer(200, readRow(room));
    }
    if (path.endsWith('/messages') && room !== undefined && method === 'GET') return answer(200, {messages: /before/i.test(url) ? [] : messages(room)});
    if (path.endsWith('/dms')) {
      const {memberId} = sent();
      return answer(200, {channel: channels().find(one => one.kind === 'dm' && seats[one.id]?.length === 2 && seats[one.id]?.includes(memberId ?? '')) ?? channels()[0], created: false});
    }
    if (path.endsWith('/inbox') && method === 'GET') {
      // 남이 남긴 마지막 글 하나씩. 받은 편지함의 이름과 얼굴도 대화와 같은 규칙이다.
      const items = ['dm-duo1', 'dm-duo2', 'dm-duo4', 'dm-long', 'dm-group', 'dm-plain'].flatMap(id => {
        const last = messages(id).filter(({type, authorMemberId}) => type === 'text' && authorMemberId !== self).at(-1);
        return last === undefined ? [] : [{
          id: `in-${id}`, kind: 'dm', actorMemberId: last.authorMemberId, createdAt: new Date(last.createdAtMs).toISOString(), channel: {id, name: null, kind: 'dm'},
          message: {id: last.id, seq: last.seq, authorMemberId: last.authorMemberId, preview: last.body},
        }];
      });
      return answer(200, {items, nextCursor: null, unreadCount: items.length, todoCount: 0});
    }
    if (path.endsWith('/liveness')) return answer(200, {agentMemberId: /agents\/([^/]+)\/liveness/.exec(path)?.[1], state: 'alive_idle'});
    if (door && path.endsWith('/hosted-agent-connections')) return answer(200, {connections: member ? [connection(PICKLE, false)] : [connection(DOTS, true), connection(MUSE, false)]});
    if (door && path.endsWith('/seat-requests')) {
      const connectionId = /connections\/([^/]+)\//.exec(path)?.[1];
      if (method === 'GET') return answer(200, {connectionId, seatRequests: seatAsks});
      const {channelId = 'ch-ship'} = sent();
      seatAsks.unshift({seatRequestId: `s-${seatAsks.length}`, channelId, status: 'pending', requestedAt: new Date().toISOString(), decidedAt: null});
      return answer(201, {...seatAsks[0], hasGuests: false});
    }
    if (door && path.endsWith('/hosted-team-agents/addable')) {
      const shut = surface.includes('-shut');
      return answer(200, {maxApprovedChannels: 50, candidates: [], channel: {
        channelId: room, channelName: NAMES[room ?? ''] ?? '', kind: 'public', browseListed: true, memberCount: 12, hasGuests: shut, isConfidential: false, archived: false,
        eligibleForQuickAdd: !shut, ineligibleReason: shut ? 'has_guests' : null,
      }});
    }
    if (door && path.endsWith('/members') && method === 'POST' && room !== undefined) {
      const {memberId = ''} = sent();
      roster = roster.map(one => (one.id === memberId ? {...one, channelIds: [...one.channelIds, room] as never[], channelCount: 1} : one));
      return answer(200, {membership: {id: `ms-${memberId}`, workspaceId: ws, channelId: room, memberId, role: 'member', joinedAtMs: Date.now()}, ...(memberId === COMETTO ? {} : {hostedApproval: {approved: true, effectiveReadTier: 'history'}})});
    }
    const seated = room === undefined ? undefined : seats[room];
    if (path.includes('/dm-agents') && room !== undefined && seated !== undefined) {
      const target = /dm-agents\/([^/]+)/.exec(path)?.[1];
      if (method === 'DELETE' && target !== undefined) {
        leave(room, target);
        return answer(200, {});
      }
      if (old) return missing();
      const people = seated.filter(id => !isAgent(id)).length;
      if (method === 'GET') {
        return answer(200, {agents: seated.filter(isAgent).map(id => ({agentMemberId: id, answerMode: people > 2 || calledOnly.has(room + id) ? 'called_only' : 'follow_up', changeable: people <= 2 && seated.length > 2}))});
      }
      if (method === 'PUT' && target !== undefined) {
        if (sent().answerMode === 'called_only') calledOnly.add(room + target);
        else calledOnly.delete(room + target);
        return answer(200, {agentMemberId: target, answerMode: sent().answerMode, changeable: true});
      }
      if (surface.includes('-full')) return answer(409, {error: {code: 'dm_agent_room_full', message: 'full'}});
      const {agentMemberId = DOTS} = sent();
      const asked = seated.find(id => id !== self && !isAgent(id)) ?? YUN;
      calls += 1;
      const admissionId = `adm-${calls}`;
      setTimeout(() => push(room, {who: self, type: 'approval_request', runId: admissionId, body: `${nameOf(agentMemberId)} 들이기 허락을 기다려요`, props: {
        approval_id: `ap-${admissionId}`, run_id: admissionId, action_type: 'workspace_action', status: 'pending', title: '에이전트를 이 대화에 들이기', expires_at_ms: Date.now() + 20 * 60 * MINUTE,
        summary: `모두 허락하면 ${nameOf(agentMemberId)}가 이 대화에 들어와 이후 대화를 보고 답해요.`, origin: 'dm_agent_admission', target_member_id: asked, requested_for: self, decision_mode: 'open',
        action: {id: 'dm.agent.admit', title: '에이전트 들이기', required_role: 'dm_participant', target_member_id: asked, rows: [{label: '에이전트', value: nameOf(agentMemberId)}]},
        dm_admission_id: admissionId, agent_member_id: agentMemberId, requested_by: self, waiting_member_ids: [asked],
      }}), 600);
      return answer(201, {status: 'waiting', created: true, agentMemberId, request: {admissionId, agentMemberId, requestedByMemberId: self, expiresAtMs: Date.now() + 20 * 60 * MINUTE, waitingMemberIds: [asked], approvalIds: [`ap-${admissionId}`], runId: admissionId}});
    }
    return base(input as RequestInfo, init as RequestInit);
  }) as unknown as typeof fetch;

  if (surface.includes('-live')) {
    setInterval(() => {
      if (seats['dm-duo1']!.includes(DOTS)) leave('dm-duo1', DOTS, YUN);
      else sit('dm-duo1', DOTS, YUN);
    }, 6_000);
  }
}
