import {aiConsentOff} from '@momo/core/testkit';
import type {Member} from '@momo/core/lib/api';
import {QueryClientProvider} from '@tanstack/react-query';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {FixedScheme} from '../../src/design/theme';
import {INITIAL_NAV, type NavState} from '../../src/nav/state';
import AppShell from '../../src/shell/AppShell';
import {NON_SECRET_KEYS} from '../../src/storage/kv';
import {drainRender, installFetch, jsonResponse, makeQueryClient, mmkvStore, resetSession, signIn, WS_ID} from '../testkit';

/**
 * 홈의 두 칸(멤버 · 채널)을 채울 하루를 가진 가짜 서버와, 그 위에 세운 진짜 셸 (#8126). 가짜는 `fetch` 의 답뿐이고, 쓰면 서버처럼 기억한다.
 * 이름과 글은 모두 지어낸 것이다.
 */

export const ME = '11111111-1111-4111-8111-111111111111';
export const JIAN = 'aaaaaaaa-1111-4111-8111-111111111111';
export const DOYUN = 'bbbbbbbb-1111-4111-8111-111111111111';
export const HARIN = 'cccccccc-1111-4111-8111-111111111111';
export const TAEGYEONG = 'dddddddd-1111-4111-8111-111111111111';
export const SEOU = 'eeeeeeee-1111-4111-8111-111111111111';
/** 에이전트: 1:1 이 있는 하나와 아직 없는 하나. */
export const ROUTE = 'ffffffff-1111-4111-8111-111111111111';
export const COMETTO = 'ffffffff-2222-4222-8222-222222222222';
export const SELF: Member = {id: ME, workspaceId: WS_ID, kind: 'human', displayName: '한여름', handle: 'yeoreum'};
export const LONG = '여섯이 다 모이는 날은 목요일뿐이에요. 두 시부터 네 시까지 작업실에서 보고, 그 전에 견본을 하나씩 가져와 주세요';

type Wire = Record<string, unknown>;
export interface Call {method: string; path: string; body: Wire | null}
export interface Room {
  id: string;
  kind: 'public' | 'private' | 'dm';
  name?: string;
  /** 나 말고 함께 있는 사람. */
  others?: string[];
  /** 허락을 받고 에이전트가 들어온 대화(#8126). */
  admitted?: boolean;
  muted?: boolean;
  mutedUntilMs?: number;
  unread?: number;
  calls?: number;
  /** 목록에서 숨긴 대화. */
  closed?: boolean;
  /** 글이 하나도 없는 방. */
  blank?: boolean;
  said?: {who: string; text?: string; ago: number; seq?: number; type?: string; attachments?: {images: number; videos: number; files: number}; refs?: Wire[]};
}
export interface HomeWorld {
  rooms: Room[];
  /** 마지막 글의 길이 답하는 상태. 404 는 이 길을 모르는 옛 서버, 503 은 이 길을 알지만 바쁜 서버, 502 는 서버 앞의 문이 대신 준 답이다. */
  latest: number;
  pins: string[];
  approvals: Wire[];
  confirmations: Wire[];
  runs: Wire[];
  /** 방금 끝난 일까지 주는 진행 목록. 없으면 `runs` 다. */
  progress: Wire[] | null;
  /** 배송 길잡이가 바깥에서 붙은 에이전트다: 생존 판정이 있다. 우리 워커가 돌리는 에이전트에게는 없다(404). */
  outside?: boolean;
  /** 내 역할. */
  role: 'member' | 'guest' | 'admin';
  /** 명부의 그 사람 줄에 더할 값(접속 상태 등). */
  seats?: Record<string, Wire>;
  /** 명부에 더 있는 에이전트. */
  crew?: {id: string; displayName: string; over?: Wire}[];
  /** 답을 갈음한다. 던지면 서버에 닿지 못한 것이다. */
  answer?: (call: Call) => Response | Promise<Response> | undefined;
  calls: Call[];
}

const MINUTE = 60_000;
const HEAD = 100;
export const said = (who: string, text: string | undefined, ago: number, seq = HEAD) => ({who, text, ago, seq});
export const approval = (id: string, over: Wire = {}): Wire => ({
  id, workspaceId: WS_ID, runId: `run-${id}`, channelId: 'dm-route', requestedBy: ROUTE, actionType: 'tool_call', status: 'pending',
  requestMessageId: `m-${id}`, payload: {tool_call: {name: 'work.session.end'}}, createdAtMs: Date.now(), expiresAtMs: Date.now() + 60 * MINUTE, ...over,
});
export const confirmation = (stepId: string, title = '안내문 마지막 확인'): Wire =>
  ({number: 31, title, projectId: 'p-1', projectName: '겨울 상자', stageName: '확인', stepId, requestedAt: new Date(Date.now()).toISOString()});
export const run = (channelId: string, over: Wire = {}): Wire => ({
  id: `run-${channelId}`, channelId, agentMemberId: ROUTE, triggerMessageId: `m-${channelId}`, status: 'running', phase: 'running', leaseState: 'live', stepCount: 1, ahead: [],
  createdAtMs: Date.now(), updatedAtMs: Date.now(), ...over,
});

export function world(over: Partial<HomeWorld> = {}): HomeWorld {
  return {
    rooms: [
      {id: 'dm-jian', kind: 'dm', others: [JIAN], unread: 2, said: said(JIAN, '첫 줄만 봐 주세요', 5)},
      {id: 'dm-route', kind: 'dm', others: [ROUTE], unread: 1, said: said(ROUTE, '송장은 48건이에요', 9)},
      {id: 'dm-doyun', kind: 'dm', others: [DOYUN], said: said(ME, '네, 이따 볼게요', 12)},
      {id: 'dm-group', kind: 'dm', others: [DOYUN, JIAN, HARIN, TAEGYEONG, SEOU], muted: true, unread: 6, said: said(SEOU, LONG, 20)},
      {id: 'dm-seou', kind: 'dm', others: [SEOU]},
      {id: 'ch-box', kind: 'public', name: '겨울-상자', unread: 3, said: said(DOYUN, '안내문만 정해지면 오늘 인쇄 넘길게요', 4)},
      {id: 'ch-ship', kind: 'public', name: '배송', said: said(ROUTE, '성수 쪽 20분 늦어요', 30)},
      {id: 'ch-pay', kind: 'private', name: '정산', muted: true, unread: 4, said: said(HARIN, LONG, 40)},
    ],
    latest: 200, pins: [], approvals: [], confirmations: [], runs: [], progress: null, role: 'member', calls: [], ...over,
  };
}

const no = (status: number, code = 'x') => jsonResponse(status, {error: {code, message: 'x'}});

function reply(state: HomeWorld, {method, path, body}: Call): Response {
  const room = state.rooms.find(({id}) => path.includes(`/channels/${id}/`));
  const readRow = ({id, unread = 0, calls = 0, closed = false, blank = false}: Room) => {
    const head = blank ? 0 : HEAD;
    return {channel_id: id, last_read_seq: head - unread, latest_seq: head, unread_count: unread, mention_count: calls, latest_readable_seq: head, closed_at_seq: closed ? head : null};
  };
  if (path.endsWith('/conversations/latest')) {
    if (state.latest !== 200) return no(state.latest, state.latest === 503 ? 'conversations_busy' : undefined);
    return jsonResponse(200, {conversations: state.rooms.flatMap(({id, said: last}) => (last === undefined ? [] : [{
      channelId: id,
      lastMessage: {
        id: `m-${id}`, seq: last.seq ?? HEAD, authorMemberId: last.who, createdAtMs: Date.now() - last.ago * MINUTE,
        type: last.type ?? 'text', ...(last.text === undefined ? {} : {text: last.text}), ...(last.attachments === undefined ? {} : {attachments: last.attachments}), ...(last.refs === undefined ? {} : {refs: last.refs}), edited: false,
      },
    }]))});
  }
  if (path.endsWith('/sidebar-prefs')) {
    if (method === 'PUT') state.pins = (body!.prefs as {starredChannelIds: string[]}).starredChannelIds;
    return jsonResponse(200, {prefs: {version: 1, sections: [], starredChannelIds: state.pins}});
  }
  if (path.endsWith('/notification-pref') && room !== undefined) {
    room.muted = body?.muted === true;
    room.mutedUntilMs = body?.mutedUntilMs as number | undefined;
    return jsonResponse(200, {muted: room.muted});
  }
  if (path.endsWith('/read-state')) {
    if (method === 'PUT' && room !== undefined) {
      const mark = body?.mark_unread_before_seq;
      room.unread = typeof mark === 'number' ? HEAD + 1 - mark : Math.min(room.unread ?? 0, HEAD - Number(body?.last_read_seq));
      return jsonResponse(200, readRow(room));
    }
    // 목록의 줄에만 있는 열쇠다: 1:1 에서 나가기를 아는 서버라는 뜻이다.
    return jsonResponse(200, {read_states: state.rooms.map(one => ({...readRow(one), history_from_seq: null}))});
  }
  if (path.endsWith('/members/me') && method === 'DELETE' && room !== undefined) {
    state.rooms = state.rooms.filter(one => one !== room);
    return jsonResponse(200, {channelId: room.id, memberId: ME, archived: false});
  }
  // 1:1 열기는 숨김을 건드리지 않는다. 숨김을 푸는 길은 `DELETE …/closure` 하나다.
  if (path.endsWith('/dms') && method === 'POST') {
    const peer = String(body?.memberId);
    const known = state.rooms.find(({kind, others}) => kind === 'dm' && others?.length === 1 && others[0] === peer);
    const opened = known ?? {id: `dm-of-${peer}`, kind: 'dm' as const, others: [peer], blank: true};
    if (known === undefined) state.rooms.push(opened);
    return jsonResponse(200, {channel: {id: opened.id, workspaceId: WS_ID, kind: 'dm', muted: false, memberIds: [ME, peer]}, created: known === undefined});
  }
  if (path.endsWith('/closure') && method === 'DELETE' && room !== undefined) {
    room.closed = false;
    return jsonResponse(204, null);
  }
  if (path.endsWith('/decision')) {
    const id = /approvals\/([^/]+)\//.exec(path)?.[1];
    state.approvals = state.approvals.filter(row => row.id !== id);
    return jsonResponse(200, {approvalId: id, status: body?.approve === true ? 'approved' : 'rejected', decidedBy: ME, decidedAtMs: Date.now()});
  }
  if (path.endsWith('/cancel')) return jsonResponse(200, {runId: 'run-ch-ship', status: 'cancelled', linkedWorkSessionIds: [], workSessionsTerminated: false});
  if (path.endsWith('/approvals')) return jsonResponse(200, {approvals: state.approvals});
  if (path.endsWith('/inbox')) return jsonResponse(200, {items: [], nextCursor: null, unreadCount: 0, workConfirmationsPending: state.confirmations});
  if (path.endsWith('/agent-runs/progress')) return jsonResponse(200, {runs: (state.progress ?? state.runs).filter(({channelId}) => channelId === room?.id)});
  if (path.endsWith('/agent-runs')) return jsonResponse(200, {runs: state.runs});
  if (state.outside === true && path.endsWith(`/agents/${ROUTE}/liveness`)) return jsonResponse(200, {agentMemberId: ROUTE, state: 'alive_idle', lastSignalAtMs: Date.now()});
  const consent = aiConsentOff(path, method);
  if (consent) return jsonResponse(200, consent);
  if (path.endsWith('/roster')) {
    const seat = (id: string, displayName: string, over: Wire = {}) => ({
      id, workspaceId: WS_ID, kind: 'human', displayName, handle: id.slice(0, 8), role: 'member', status: 'active', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over, ...state.seats?.[id],
    });
    return jsonResponse(200, {members: [
      seat(ME, '한여름', {role: state.role}), seat(JIAN, '백지안', {statusText: '오전엔 촬영장'}), seat(DOYUN, '강도윤'), seat(HARIN, '오하린'), seat(TAEGYEONG, '문태경'), seat(SEOU, '윤서우'),
      seat(ROUTE, '배송 길잡이', {kind: 'agent', ownerHumanId: ME, channelIds: ['ch-box', 'ch-ship']}), seat(COMETTO, '코메토', {kind: 'agent', ownerHumanId: ME}),
      ...(state.crew ?? []).map(({id, displayName, over}) => seat(id, displayName, {kind: 'agent', ownerHumanId: ME, ...over})),
    ]});
  }
  if (path.endsWith('/messages') && room?.said !== undefined) {
    const {who, text, ago, seq = HEAD} = room.said;
    return jsonResponse(200, {messages: [{id: `m-${room.id}`, channelId: room.id, seq, hlcTs: 1, hlcCount: 0, authorMemberId: who, type: 'text', body: text, state: 'sent', createdAtMs: Date.now() - ago * MINUTE}]});
  }
  if (path.endsWith('/messages')) return jsonResponse(200, {messages: []});
  if (path.endsWith('/channels')) {
    return jsonResponse(200, {channels: state.rooms.map(({id, kind, name, others, admitted, muted = false, mutedUntilMs}) => ({id, workspaceId: WS_ID, kind, name, muted, mutedUntilMs, ...(kind === 'dm' ? {memberIds: [ME, ...(others ?? [])]} : {}), ...(admitted ? {dmKey: `admitted:${id}`} : {})}))});
  }
  return no(404, 'not_found');
}

export function serve(state: HomeWorld): void {
  installFetch(async (address, init) => {
    const call: Call = {method: init?.method ?? 'GET', path: new URL(address).pathname, body: init?.body ? (JSON.parse(String(init.body)) as Wire) : null};
    state.calls.push(call);
    return (await state.answer?.(call)) ?? reply(state, call);
  });
}
export const sent = (state: HomeWorld, method: string, end: string) => state.calls.filter(call => call.method === method && call.path.endsWith(end));

/** 로그인한 셸을 세운다. 기기에 적힌 것은 비운다. */
export function launch(state: HomeWorld, nav: Partial<NavState> = {}, known?: string, dark = false) {
  resetSession();
  signIn(SELF);
  if (known !== undefined) mmkvStore.set(NON_SECRET_KEYS.knownServer, known);
  serve(state);
  const client = makeQueryClient();
  const shell = (
    <QueryClientProvider client={client}>
      <AppShell member={SELF} initialNav={{...INITIAL_NAV, ...nav}} />
    </QueryClientProvider>
  );
  const shown = render(dark ? <FixedScheme scheme="dark">{shell}</FixedScheme> : shell);
  return {client, ...shown};
}
/** 앱을 다시 켠다: 이 서버를 두고 기기에 적어 둔 것은 그대로이고 화면과 캐시는 새것이다. */
export async function relaunch(state: HomeWorld) {
  const known = mmkvStore.get(NON_SECRET_KEYS.knownServer);
  await drainRender();
  return launch(state, {}, known);
}
/** 새 홈이 선 뒤까지 기다린다. */
export async function openHome(state: HomeWorld, nav: Partial<NavState> = {}) {
  const shown = launch(state, nav);
  await waitFor(() => expect(screen.getByTestId('home-list')).toBeTruthy());
  return shown;
}

export const HIDDEN = {includeHiddenElements: true} as const;
export type Pane = 'people' | 'rooms';
export const toPane = (pane: Pane) => fireEvent.press(screen.getByTestId(`home-pane-title-${pane}`));
/** 보고 있는 칸의 줄, 위에서부터. */
export const rowIds = () => screen.queryAllByTestId(/^home-row-(dm|ch)-/).map(node => String(node.props.testID).slice('home-row-'.length));
export const flatOf = (node: {props: {style?: unknown}}) => (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, any>;
/** 세로로 이만큼 굴렸다. */
export const scrollTo = (pane: Pane, y: number) =>
  fireEvent.scroll(screen.getByTestId(`home-list-${pane}`), {nativeEvent: {contentOffset: {x: 0, y}, contentSize: {width: 750, height: 4_000}, layoutMeasurement: {width: 750, height: 900}}});
/** 옆으로 이만큼 넘겼다(시험의 화면 폭은 750). */
export const swipeTo = (x: number, width = 750) =>
  fireEvent.scroll(screen.getByTestId('home-list'), {nativeEvent: {contentOffset: {x, y: 0}, contentSize: {width: 1_500, height: 900}, layoutMeasurement: {width, height: 900}}});
/** 열린 대화가 찾아간 글. 그냥 연 대화면 없다. */
export const landedOn = (): string | undefined =>
  (screen.UNSAFE_root.findAll((node: {props: {jumpTarget?: unknown}}) => node.props.jumpTarget !== undefined)[0]?.props.jumpTarget as {messageId: string} | null)?.messageId;
/** 다녀와서 비춘 줄. 빛이 옅어지는 동안은 Jest 에 없어, 비추라고 한 줄을 본다. */
export const lit = (): string[] => {
  const rows: {props: {row?: {id: string}}}[] = screen.UNSAFE_root.findAll((node: {props: {flash?: unknown}}) => Number(node.props.flash) > 0);
  return [...new Set(rows.flatMap(({props}) => (props.row === undefined ? [] : [props.row.id])))];
};
export function hold(id: string): void {
  const row = screen.getByTestId(`home-row-${id}`);
  fireEvent(row, 'touchStart', {nativeEvent: {pageX: 100, pageY: 300}});
  fireEvent(row, 'longPress');
}
/** 꾹 눌러 메뉴의 한 줄을 고른다. */
/** `then`: 누르면 그 자리에서 펼쳐지는 줄(「알림 끄기」)에서 고를 것. */
export async function choose(id: string, item: string, then?: string): Promise<void> {
  hold(id);
  fireEvent.press(await screen.findByTestId(`channel-sheet-${item}`));
  if (then !== undefined) fireEvent.press(screen.getByTestId(`channel-sheet-${then}`));
  await act(async () => { await jest.advanceTimersByTimeAsync(600); });
}
