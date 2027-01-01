import {aiConsentOff} from '@momo/core/testkit';
import type {Member} from '@momo/core/lib/api';
import NetInfo from '@react-native-community/netinfo';
import {onlineManager, QueryClientProvider} from '@tanstack/react-query';
import {act, render} from '@testing-library/react-native';
import React from 'react';

import {INITIAL_NAV, type NavState} from '../../src/nav/state';
import AppShell from '../../src/shell/AppShell';
import {installFetch, jsonResponse, makeQueryClient, resetSession, signIn, WS_ID} from '../testkit';

/**
 * 프로젝트의 업무를 가진 가짜 서버와, 그 위에 세운 진짜 셸 (#8202). 가짜는 `fetch`의 답뿐이다. 서버처럼 답하면 다음 단계로 넘어가고,
 * 이미 끝난 줄(`stepId`)에 온 답은 409다. 이름과 글은 모두 지어낸 것이다.
 */

export const ME = '11111111-1111-4111-8111-111111111111';
export const LEAD = '22222222-1111-4111-8111-111111111111';
export const MOA = 'aaaaaaaa-1111-4111-8111-111111111111';
export const RUMI = 'bbbbbbbb-1111-4111-8111-111111111111';
export const PROJECT = 'cccccccc-1111-4111-8111-111111111111';
export const STAGES = ['정하기', '만들기', '검토', '확인', '출시'] as const;
export const stageId = (i: number) => `dddddddd-0000-4000-8000-00000000000${i}`;
export const SELF: Member = {id: ME, workspaceId: WS_ID, kind: 'human', displayName: '한지후', handle: 'jihu'};
export const NOTE = {done: '환불 단추와 확인 창을 넣었어요', results: '시험 결제 12건을 모두 돌려봤어요', left: '없어요', caution: '취소한 주문도 환불돼요'};

type Wire = Record<string, unknown>;
export interface Write {method: string; path: string; body: Wire | null}
export interface WorkWorld {
  /** `null`이면 기능을 켜지 않은 서버다: 프로젝트의 길이 모두 404. */
  projects: Wire[] | null;
  detail: Wire;
  items: Wire[];
  steps: Wire[];
  needs: Wire[];
  /** 이 업무만의 맡는 쪽. */
  choices: Wire[];
  links: Wire[];
  confirmations: Wire[];
  /** 나에게 온 업무. 실제 서버처럼 비면 칸이 아예 없다. */
  arrivals: Wire[];
  /** 관리자에게 온 팀 기억 알림. 있으면 나는 이 공간의 소유자다. */
  notices?: Wire[];
  guest: boolean;
  /** 모아가 코메토(기본 신원)다. */
  cometto?: boolean;
  /** 이 서버가 아는 보기. 옛 서버는 `mine`만 안다. */
  views: string[];
  /** 길의 끝(`/steps` …) → 그 읽기의 실패. */
  broken: Record<string, number>;
  /** 인박스의 답을 이것이 끝날 때까지 붙들어 둔다. */
  slowInbox?: Promise<unknown>;
  /** 이 끝을 가진 읽기는 `release` 를 부를 때까지 답하지 않는다. */
  hold?: string;
  release?: () => void;
  /** 쓰기의 답을 갈음한다. */
  answer?: (write: Write) => Response | Promise<Response> | undefined;
  writes: Write[];
  reads: string[];
}

export const handler = {
  agent: (memberId: string) => ({kind: 'agent', memberId, available: true}),
  person: (memberId?: string) => ({kind: 'person', ...(memberId ? {memberId} : {}), available: true}),
};

export function flow(over: Wire = {}): Wire {
  return {stageId: stageId(3), stepId: 'step-4', reviewerMemberId: ME, reviewerAvailable: true, held: false, blocked: false, textVersion: 'v1', assigneeAccepted: true, ...over};
}

export function item(number: number, over: Wire = {}): Wire {
  return {
    id: `wi-${number}`, number, title: `업무 ${number}`, projectId: PROJECT, state: 'open', openStatus: 'in_progress',
    assigneeMemberId: ME, requestedByMemberId: ME, onBehalfOfMemberId: ME, createdAtMs: 0, activity: 'none', flow: flow(), ...over,
  };
}

export function step(seq: number, over: Wire = {}): Wire {
  return {id: `step-${seq}`, seq, stageId: stageId(seq - 1), stageName: STAGES[seq - 1], actor: 'agent', holderMemberId: MOA, outcome: 'handed_on', agentReport: true, note: {}, ...over};
}

export function world(over: Partial<WorkWorld> = {}): WorkWorld {
  const project = {id: PROJECT, name: '결제 화면 새로 만들기', state: 'active', paused: false, myRole: 'member'};
  return {
    projects: [project],
    detail: {
      project,
      members: [
        {memberId: ME, kind: 'human', role: 'member', available: true},
        {memberId: LEAD, kind: 'human', role: 'lead', available: true},
        {memberId: MOA, kind: 'agent', role: 'member', available: true},
        {memberId: RUMI, kind: 'agent', role: 'member', available: false},
      ],
      stages: STAGES.map((name, i) => ({id: stageId(i), name, position: i + 1, handler: i === 3 || i === 0 ? handler.person() : handler.agent(MOA)})),
      milestones: [{id: 'ms-1', name: '베타', position: 1}],
    },
    items: [item(12, {title: '환불 화면 만들기', description: '주문 상세에서 바로 환불할 수 있게 해요.'})],
    steps: [
      step(4, {actor: 'person', holderMemberId: undefined, reviewerMemberId: ME, outcome: 'open', agentReport: false}),
      step(3, {note: NOTE}),
      step(2),
      step(1, {actor: 'person', holderMemberId: undefined, reviewerMemberId: ME, endedByMemberId: ME, agentReport: false, endedAtMs: Date.UTC(2026, 11, 20, 3)}),
    ],
    needs: [], choices: [], links: [], confirmations: [], arrivals: [], guest: false, views: ['mine', 'mine_or_confirm'], broken: {}, writes: [], reads: [],
    ...over,
  };
}

/** 기기의 연결을 끊고 잇는다: 화면이 보는 것(NetInfo)과 읽기가 멈추는 것(react-query)을 함께. */
export function connect(online: boolean): void {
  act(() => {
    onlineManager.setOnline(online);
    (NetInfo as unknown as {__emit: (state: unknown) => void}).__emit({isConnected: online, isInternetReachable: online});
  });
}

export const refuse = (status: number, code: string) => jsonResponse(status, {error: {code, message: 'x'}});

/** 서버가 답한 뒤의 업무: 확인을 통과하면 다음 단계를 에이전트가 기다린다. */
function settleWrite(state: WorkWorld, write: Write): Response {
  const seen = /\/inbox\/([^/]+)\/read$/.exec(write.path)?.[1];
  if (seen !== undefined) {
    const row = state.arrivals.find(one => one.kind === 'joined' && one.projectId === seen);
    if (row === undefined) return refuse(404, 'not_found');
    state.arrivals = state.arrivals.filter(one => one !== row);
    return jsonResponse(200, {id: seen, readAt: new Date(0).toISOString(), unreadCount: 0});
  }
  const number = Number(/work-items\/(\d+)/.exec(write.path)?.[1]);
  const at = state.items.findIndex(one => one.number === number);
  const now = state.items[at];
  if (now === undefined) return refuse(404, 'not_found');
  const was = now.flow as Wire;
  let next: Wire = now;
  if (write.path.endsWith('/confirm')) {
    if (was.stepId !== write.body?.stepId || was.reviewerMemberId == null) return refuse(409, 'work_item_step_closed');
    const passed = write.body?.decision === 'pass';
    next = {...now, flow: flow({stageId: stageId(passed ? 4 : 1), stepId: 'step-5', reviewerMemberId: undefined})};
    state.steps = [
      step(5, {stageId: stageId(passed ? 4 : 1), stageName: STAGES[passed ? 4 : 1], outcome: 'open', holderMemberId: undefined}),
      ...state.steps.map(row => (row.id === was.stepId ? {...row, outcome: passed ? 'handed_on' : 'returned', reason: write.body?.reason, endedByMemberId: ME} : row)),
    ];
  } else if (write.path.endsWith('/assignee/accept')) {
    // 본 글의 판이 지금의 글이 아니면 받지 않은 것이다.
    if (write.body?.textVersion !== was.textVersion) return refuse(409, 'work_item_text_changed');
    next = {...now, flow: {...was, assigneeAccepted: true}};
    // 맡음은 걷히고, 되돌아옴은 받을 것만 빠진 채 남는다.
    state.arrivals = state.arrivals.flatMap(({hasDescription, textVersion, ...row}) =>
      row.number !== number ? [{...row, hasDescription, textVersion}] : row.kind === 'returned' ? [row] : []);
  } else if (write.path.endsWith('/next')) {
    next = {...now, flow: flow({stageId: stageId(1), stepId: 'step-5', reviewerMemberId: undefined})};
  } else if (write.path.endsWith('/release')) {
    if (was.held !== true) return refuse(409, 'work_item_step_closed');
    next = {...now, flow: {...was, held: false}};
  } else if (write.method === 'PATCH') {
    next = {...now, ...write.body};
  }
  state.items = state.items.map((one, i) => (i === at ? next : one));
  return jsonResponse(200, {workItem: next});
}

function read(state: WorkWorld, url: URL, method: string): Response {
  const {pathname, searchParams} = url;
  const broken = Object.entries(state.broken).find(([end]) => pathname.endsWith(end));
  if (broken) return refuse(broken[1], 'x');
  if (pathname.endsWith('/projects')) {
    return state.projects === null ? refuse(404, 'not_found') : jsonResponse(200, {projects: state.projects.filter(p => p.state === searchParams.get('state'))});
  }
  if (pathname.includes('/projects/')) return jsonResponse(200, state.detail);
  if (pathname.endsWith('/work-items')) {
    const view = searchParams.get('view') ?? 'team';
    if (searchParams.get('project')) return jsonResponse(200, {workItems: state.items, counts: {}});
    if (!state.views.includes(view)) return refuse(400, 'bad_request');
    return jsonResponse(200, {workItems: view === 'mine' ? state.items.map(({now: _now, ...row}) => row) : state.items, counts: {}});
  }
  if (pathname.endsWith('/steps')) return jsonResponse(200, {steps: state.steps, needs: state.needs, stageChoices: state.choices, skippedStageIds: []});
  if (pathname.endsWith('/links')) return jsonResponse(200, {links: state.links});
  if (pathname.endsWith('/events')) return jsonResponse(200, {events: [], nextCursor: null});
  const number = /\/work-items\/(\d+)$/.exec(pathname)?.[1];
  if (number) {
    const one = state.items.find(row => row.number === Number(number));
    return one ? jsonResponse(200, {workItem: one}) : refuse(404, 'not_found');
  }
  if (pathname.endsWith('/conversations/latest')) {
    return jsonResponse(200, {conversations: [{channelId: 'ch-1', lastMessage: {id: 'm-1', seq: 1, authorMemberId: LEAD, createdAtMs: 1, type: 'text', text: '점심 뒤에 봐요', edited: false}}]});
  }
  if (pathname.endsWith('/inbox')) return jsonResponse(200, {items: [], nextCursor: null, unreadCount: 0, workConfirmationsPending: state.confirmations, ...(state.arrivals.length > 0 ? {workArrivalsPending: state.arrivals} : {}), ...(state.notices ? {teamMemoryNotices: state.notices} : {})});
  if (pathname.includes('/approvals')) return jsonResponse(200, {approvals: []});
  if (pathname.includes('/read-state')) return jsonResponse(200, {read_states: []});
  if (pathname.includes('/work-sessions/shared')) return jsonResponse(200, {sessions: [], nextCursor: null});
  const consent = aiConsentOff(pathname, method);
  if (consent) return jsonResponse(200, consent);
  if (pathname.includes('/roster')) {
    const seat = (id: string, displayName: string, kind: string, role?: string) =>
      ({id, workspaceId: WS_ID, kind, displayName, handle: id.slice(0, 8), role, status: 'active', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0});
    return jsonResponse(200, {members: [
      seat(ME, '한지후', 'human', state.guest ? 'guest' : state.notices ? 'owner' : 'member'), seat(LEAD, '윤서아', 'human', 'member'), {...seat(MOA, '모아', 'agent'), ...(state.cometto ? {displayName: '코메토', defaultIdentity: true} : {})}, seat(RUMI, '루미', 'agent'),
    ]});
  }
  if (pathname.includes('/channels')) return jsonResponse(200, {channels: [{id: 'ch-1', workspaceId: WS_ID, kind: 'public', name: '일반', muted: false}]});
  return refuse(404, 'not_found');
}

export function serve(state: WorkWorld): jest.Mock {
  const gate = new Promise<void>(resolve => { state.release = resolve; });
  return installFetch(async (address, init) => {
    const url = new URL(address);
    const method = init?.method ?? 'GET';
    if (method === 'GET' || !/\/work-items|\/inbox\/[^/]+\/read$/.test(url.pathname)) {
      state.reads.push(url.pathname + url.search);
      if (url.pathname.endsWith('/inbox')) await state.slowInbox;
      if (state.hold !== undefined && url.pathname.endsWith(state.hold)) await gate;
      return read(state, url, method);
    }
    const write: Write = {method, path: url.pathname, body: init?.body ? (JSON.parse(String(init.body)) as Wire) : null};
    state.writes.push(write);
    return (await state.answer?.(write)) ?? settleWrite(state, write);
  });
}

/** 로그인한 셸을 이 자리에서 연다. */
export function openShell(state: WorkWorld, nav: Partial<NavState> = {}, client = makeQueryClient()) {
  resetSession();
  signIn(SELF);
  serve(state);
  const shown = render(
    <QueryClientProvider client={client}>
      <AppShell member={SELF} initialNav={{...INITIAL_NAV, ...nav}} />
    </QueryClientProvider>,
  );
  return {client, ...shown};
}
