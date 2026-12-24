import type {QueryClient} from '@tanstack/react-query';

import type {ChannelRail} from '../src/realtime/channelRail';

// =============================================================================
// 「코메토에게 시키기」 캡처 하네스 (#8125). 실제 셸 · 실제 시트이고 서버만 가짜다.
//
//   `shell-ask`           시킨 말에 답 한 줄과 승인 카드가 바로 온다
//   `shell-ask-waiting`   답이 오지 않는다(기다리는 줄)
//   `shell-ask-two`       시킬 상대가 둘(얼굴을 눌러 고른다)
//   `shell-ask-offline`   대화를 열지 못한다
//
//   `shell-ask-resting`   코메토가 쉰다(쓸 AI 가 없다)
//
// 띄운 뒤 하단 줄의 부르기 칸(`shell-ask`)부터 손이나 Maestro 로 누른다. 글자는 `quick-ask-input` · 보내기는 `quick-ask-send` 다.
// =============================================================================

/** 구독한 화면에 새 글을 건네는 가짜 실시간. 나머지 구독은 아무것도 보내지 않는다. */
type Listener = {onMessage?: (event: unknown) => void};
const listeners = new Set<Listener>();
export const ASK_RAIL = new Proxy(
  {},
  {
    get: (_target, name) => (...args: unknown[]) => {
      if (name !== 'subscribeChannel') return () => undefined;
      const listener = args[2] as Listener;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
) as unknown as ChannelRail;

const COMETTO = 'measure-agent-cometto';
const DM = 'dm-measure-cometto';
const APPROVAL = 'measure-ask-approval';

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

export function seedQuickAsk(client: QueryClient, surface: string, workspaceId: string, selfId: string): void {
  const roster = (client.getQueryData<{id: string; kind: string}[]>(['roster', workspaceId]) ?? []).filter(
    member => member.kind !== 'agent',
  );
  const agent = (id: string, extra: object) => ({
    id, workspaceId, kind: 'agent', status: 'active', role: 'member', classification: 'team', ownerHumanId: selfId,
    channelCount: 1, channelIds: ['ch-general'], capabilities: [], createdAtMs: 0, updatedAtMs: 0, paused: false, ...extra,
  });
  client.setQueryData(['roster', workspaceId], [
    ...roster.map(member => (member.id === selfId ? {...member, role: 'owner'} : member)),
    agent(COMETTO, {displayName: '코메토', handle: 'cometto', defaultIdentity: true, asleep: surface === 'shell-ask-resting'}),
    ...(surface === 'shell-ask-two' ? [agent('measure-agent-hermes', {displayName: 'Hermes', handle: 'hermes'})] : []),
  ]);
  client.setQueryData<{memberIds?: string[]}[]>(['channels', workspaceId], known =>
    (known ?? []).filter(channel => channel.memberIds === undefined || roster.some(member => member.id !== selfId && channel.memberIds?.includes(member.id))),
  );
  const rows: object[] = [];
  let decided = false;
  const row = (author: string, body: string, extra: object = {}) => {
    const seq = rows.length + 1;
    const made = {
      id: `measure-ask-${seq}`, channelId: DM, seq, hlcTs: seq, hlcCount: 0, authorMemberId: author,
      type: 'text', body, state: 'sent', createdAtMs: Date.now(), ...extra,
    };
    rows.push(made);
    return made;
  };
  /** 답은 잠시 뒤 실시간으로 온다. */
  const arrive = (author: string, body: string, extra: {type?: string; props?: object} = {}) => {
    const made = row(author, body, extra);
    for (const listener of [...listeners]) {
      listener.onMessage?.({
        type: 'message.new', v: 1, ts: Date.now(), seq: made.seq,
        payload: {
          id: made.id, channel_id: DM, seq: made.seq, type: made.type, body, props: extra.props, author_member_id: author,
          hlc_ts: made.seq, hlc_count: 0, created_at_ms: made.createdAtMs,
        },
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
      return answer(200, {created: false, channel: {id: DM, workspaceId, kind: 'dm', muted: false, memberIds: [selfId, COMETTO]}});
    }
    if (url.includes(`/channels/${DM}/messages`)) {
      if (method !== 'POST') return answer(200, {messages: url.includes('after=') ? [] : url.endsWith('limit=1') ? rows.slice(-1) : rows});
      const sent = row(selfId, (JSON.parse(String(init?.body)) as {body: string}).body);
      if (surface !== 'shell-ask-waiting') setTimeout(() => {
        arrive(COMETTO, '「디자인-리뷰」 채널을 만들게요. 확인해 주세요.');
        arrive(COMETTO, '채널 만들기', {
          type: 'approval_request',
          props: {
            approval_id: APPROVAL, run_id: 'measure-ask-run', status: 'pending', title: '채널 만들기', action_type: 'workspace_action', channel_id: DM,
            action: {id: 'channel.create', rows: [{label: '채널', value: '디자인-리뷰'}, {label: '공개', value: '누구나'}], required_role: 'admin'},
          },
        });
        void client.invalidateQueries({queryKey: ['approvals', workspaceId]});
      }, 1_500);
      return answer(200, sent);
    }
    if (url.includes('/decision')) {
      decided = true;
      return answer(200, {approval_id: APPROVAL, status: 'approved', decided_by: selfId, decided_at_ms: Date.now()});
    }
    if (url.includes('/approvals')) {
      return answer(200, {approvals: rows.length === 0 || decided ? [] : [{
        id: APPROVAL, workspace_id: workspaceId, run_id: 'measure-ask-run', channel_id: DM, requested_by: COMETTO,
        action_type: 'workspace_action', status: 'pending', expires_at_ms: Date.now() + 600_000, created_at_ms: Date.now(), payload: {},
      }]});
    }
    if (url.includes(DM)) return answer(200, {});
    // 그 밖의 읽기는 씨앗이 답이다. 끝나지 않는 약속으로 둔다(`seedShell` 과 같은 까닭).
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  client.setQueryDefaults(['approvals', workspaceId], {enabled: true, staleTime: 0});
}
