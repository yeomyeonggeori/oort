import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {deskKey} from '@momo/core/features/moderation/deskList';
import {memberFor} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import {nextSessionEpoch} from '@momo/core/lib/sessionStamp';
import {onlineManager, QueryClient} from '@tanstack/react-query';
import {act, fireEvent, screen, within} from '@testing-library/react-native';
import React, {useState} from 'react';
import {AppState, Linking, RefreshControl} from 'react-native';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {Avatar} from '../src/features/conversation/Avatar';
import {HiddenProvider} from '../src/features/moderation/HiddenProvider';
import {ReportsDesk} from '../src/features/moderation/ReportsDesk';
import {useOpenReports} from '../src/features/moderation/useOpenReports';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';
import {SessionProvider} from '../src/session/useSession';
import {SHELL} from '../src/shell/ShellChrome';
import {ME, PEER, roster, SELF, words, WS} from './fixtures/hidden';
import {modalLowered} from './fixtures/moreMenu';
import {createDeferred, drainRender, installAppClock, installFetch, jsonResponse, renderWithQuery, resetSession, settle, signIn} from './testkit';

// 처리함 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 서버만 가짜다: 목록은 아무것도 열지 않고, 자세히를 부른 것만 「열어 본 것」으로
// 세고, 끝난 것을 또 누르면 409다. 문장의 글자는 코어의 `desk.test.ts`가 D11과 맞춰 본다: 여기는 어느 말과 단추가 언제 서고, 무엇이 서버로 가는지다.

interface Case {
  id: string;
  target: {kind: string; id: string};
  openedAtMs: number;
  outcome: string | null;
  history: {action: string; by?: {memberId: string; name: string}; atMs: number; messageDeleted: boolean; note?: string}[];
  [key: string]: unknown;
}
interface Press {action: string; seen?: string; deleteMessage?: boolean; note?: string}
const ok = (body: unknown) => jsonResponse(200, body);
const refuse = (status: number, code = 'x') => jsonResponse(status, {error: {code, message: 'x'}});

const NOW = Date.UTC(2026, 11, 26, 3);
const HOUR = 3_600_000;
const id = (n: number) => `0199cccc-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TAE = id(101), OTHER = id(102), SHIP = id(103);
const other = {memberId: OTHER, name: '강도윤'}, mine = {memberId: ME.toUpperCase(), name: '서하늘'};
const report = (n: number, over: object = {}) => ({
  id: id(700 + n), reason: 'harassment', reportedAtMs: NOW, by: {memberId: PEER, name: '도윤재'}, changed: false,
  copy: {name: '문태경', messageType: 'text', body: `${n}번 글`, cardWords: [], edited: false, files: []}, ...over,
});
const made = (n: number, over: Partial<Case> = {}): Case => ({
  id: id(n), target: {kind: 'message', id: id(500 + n)}, openedAtMs: NOW - 10 * HOUR + n, outcome: null, nameHidden: false, gone: false,
  whose: {memberId: TAE, name: '문태경', kind: 'human'}, place: {kind: 'public', channelId: id(900), name: '낭독회'}, reports: [report(n)],
  takeDown: 'you', removal: 'allowed', history: [], ...over,
});
const ended = (n: number, outcome: string, by: typeof other, action: string): Case =>
  made(n, {outcome, history: [{action, by, atMs: NOW - 26 * HOUR, messageDeleted: false}]});
const OUTCOME: Record<string, string> = {keep: 'kept', delete_message: 'message_deleted', restore_expression: 'expression_restored', delete_expression: 'expression_deleted'};
function finish(found: Case, by: typeof other, press: Press) {
  found.outcome = press.action === 'remove_member' ? (press.deleteMessage ? 'message_deleted_member_removed' : 'member_removed') : OUTCOME[press.action]!;
  found.history.push({action: press.action, by, atMs: Date.now(), messageDeleted: false});
}

let cases: Case[];
let more: boolean;
let role: RosterMember['role'];
let answer: {
  list?: () => Response;
  detail?: (n: number) => Response | Promise<Response> | undefined;
  press?: (found: Case, press: Press) => Response | 'cut' | undefined | Promise<undefined>;
  contact?: string;
};
let opened: number[];
let presses: (Press & {of: number})[];
let files: number;
let rosters: number;
let lists: number;
let personal: {onFrame(frame: unknown): void} | null;
let app: (state: string) => void;

beforeEach(() => {
  installAppClock();
  jest.setSystemTime(NOW);
  resetSession();
  signIn(SELF);
  cases = [made(1), made(2), made(3)];
  more = false;
  role = 'admin';
  answer = {contact: 'https://ops.example.test'};
  opened = [];
  presses = [];
  files = rosters = lists = 0;
  const watching: ((state: string) => void)[] = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, tell: (state: string) => void) => {
    watching.push(tell);
    return {remove: () => watching.splice(watching.indexOf(tell), 1)};
  }) as never);
  AppState.currentState = 'active';
  app = state => act(() => {
    AppState.currentState = state as never;
    [...watching].forEach(tell => tell(state));
  });
  installFetch((url, init) => reply(new URL(url), init));
});
afterEach(async () => {
  AppState.currentState = 'active';
  onlineManager.setOnline(true);
  await drainRender();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function reply({pathname, searchParams}: URL, init?: RequestInit): Promise<Response> {
  if (pathname.endsWith(`/workspaces/${WS}`)) return ok({workspace: {id: WS, slug: 'w', name: '낭독 모임', updatedAtMs: 1, ...(answer.contact ? {operatorContactUrl: answer.contact} : {})}});
  if (pathname.endsWith('/roster')) {
    rosters += 1;
    return ok({members: [
      ...roster.map(one => (one.id === ME ? {...one, role} : one)),
      {...roster[1]!, id: TAE, displayName: '문태경', handle: 'taekyung', avatarUrl: '/now.png'},
      {...roster[1]!, id: SHIP, kind: 'agent', displayName: '배송 길잡이', handle: 'ship'},
    ]});
  }
  if (pathname.endsWith('/reports/mine')) return ok({reports: []});
  if (!pathname.includes('/moderation/cases')) return refuse(404);
  const [, caseId, tail] = pathname.split('/moderation/cases')[1]!.split('/');
  if (caseId === undefined) {
    if (searchParams.get('list') === 'open') lists += 1;
    const list = answer.list?.();
    if (list) return list;
    const rows = cases.filter(one => (one.outcome !== null) === (searchParams.get('list') === 'ended'));
    return ok({openCount: cases.filter(one => one.outcome === null).length, cases: rows.map(one => ({id: one.id, kind: one.target.kind, openedAtMs: one.openedAtMs, outcome: one.outcome})), ...(more ? {nextCursor: 'next'} : {})});
  }
  const found = cases.find(one => one.id === caseId);
  if (tail === 'files') {
    files += 1;
    return refuse(500);
  }
  if (tail === 'actions') {
    const press = JSON.parse(String(init!.body)) as Press;
    presses.push({of: Number(caseId.slice(-3)), ...press});
    if (!found) return refuse(404);
    const special = await answer.press?.(found, press);
    if (special === 'cut') throw new TypeError('Network request failed');
    if (special) return special;
    if (press.action === 'note') {
      found.history.push({action: 'note', by: mine, atMs: Date.now(), messageDeleted: false, note: press.note});
      return ok({outcome: found.outcome});
    }
    if ((found.outcome ?? 'open') !== press.seen) return refuse(409, 'case_closed');
    finish(found, mine, press);
    return ok({outcome: found.outcome});
  }
  const n = Number(caseId.slice(-3));
  opened.push(n);
  return (await answer.detail?.(n)) ?? (found ? ok(found) : refuse(404));
}

// ---- 기기의 레이아웃 대신 ------------------------------------------------------------------------------------------------------------
const CARD = /^case-(card|waiting|failed|missing)$/;
/** 카드 하나의 키와 화면의 키. 카드 셋이 다 보이려면 700이다. */
const TALL = 236;
const cards = () => screen.queryAllByTestId(CARD);
const frame = (y: number, height: number) => ({nativeEvent: {layout: {x: 0, y, width: 366, height}}});
const place = () => cards().forEach((card, at) => fireEvent(card, 'layout', frame(at * TALL, TALL)));
/** 그려진 카드를 위에서부터 쌓고, 자리가 가라앉은 뒤까지 간다. */
async function go(ms = 100) {
  await settle(ms);
  place();
  await settle(100);
}
/** 펴진 끝난 신고의 자리마다 하나. 줄은 읽기 전이라 이름표가 없다. */
interface Spot {
  props: {onLayout?: (event: ReturnType<typeof frame>) => void; children?: {props?: {id?: string; still?: unknown}}};
}
function endedSpots(): {props: {onLayout: (event: ReturnType<typeof frame>) => void}}[] {
  const all: Spot[] = screen.UNSAFE_root.findAll((node: Spot) => node.props.onLayout !== undefined && node.props.children?.props?.still !== undefined);
  return [...new Map(all.map(node => [node.props.children!.props!.id, node])).values()] as never;
}
const scroll = async (y: number) => {
  fireEvent.scroll(screen.getByTestId('reports-desk'), {nativeEvent: {contentOffset: {x: 0, y}, contentSize: {width: 390, height: 2000}, layoutMeasurement: {width: 390, height: 236}}});
  await settle(100);
};
const signal = async () => {
  act(() => personal!.onFrame({type: 'moderation.changed'}));
  await go();
};
/** 끝난 말을 보여 둔 카드가 접혀 사라질 때까지. */
const fold = async () => {
  await settle(1300);
  await settle(400);
};
/** 누른 뒤 새로 선 단추가 눌림을 받을 때까지. */
const armed = () => settle(CONFIRM_ARM_MS + 40);
const at = (n: number) => within(cards()[n - 1]!);
const has = (n: number, testID: string) => at(n).queryByTestId(testID) !== null;
const press = async (n: number, testID: string) => {
  fireEvent.press(at(n).getByTestId(testID));
  await settle(50);
};
const text = (node: ReturnType<typeof screen.getByTestId>) => {
  const read = (one: unknown): string => (typeof one === 'string' ? one : one === null || one === undefined ? '' : ((one as {children?: unknown[]}).children ?? []).map(read).join(''));
  return read(node);
};
const said = (n: number, testID: string) => (has(n, testID) ? text(at(n).getByTestId(testID)) : null);
const menu = async (n: number) => {
  await press(n, 'case-more');
  return screen.getAllByTestId(/^case-menu-(note|remove|owner)$/).map(row => [row.props.testID, row.props.accessibilityLabel ?? text(row), row.props.accessibilityState?.disabled === true] as const);
};
const choose = async (n: number, testID: string) => {
  await press(n, 'case-more');
  fireEvent.press(screen.getByTestId(testID));
  await settle(700);
  modalLowered();
  await armed();
};
const closeMenu = async () => {
  fireEvent.press(screen.getByTestId('case-menu-backdrop'));
  await settle(700);
};

let client: QueryClient;
let reports!: ReturnType<typeof useOpenReports>;
let leaveDesk!: () => void;
let show!: (visible: boolean) => void;
/** 배지는 늘 서 있고, 처리함은 인박스를 볼 때만 선다. */
function Place({visible, clearance}: {visible: boolean; clearance: number}) {
  const [there, setThere] = useState(true);
  const [seen, setSeen] = useState(visible);
  leaveDesk = () => setThere(false);
  show = setSeen;
  reports = useOpenReports();
  return there ? <ReportsDesk visible={seen} clearance={clearance} pull={{onScroll: () => {}, scrollEventThrottle: 16} as never} refreshControl={<RefreshControl refreshing={false} />} /> : null;
}
const rail = {subscribePersonal: (_id: string, on: NonNullable<typeof personal>) => {
  personal = on;
  return () => {
    personal = null;
  };
}};
async function desk({view = 700, visible = true, wait = 1200, clearance = 0, cache = undefined as QueryClient | undefined} = {}) {
  ({client} = renderWithQuery(
    <SessionProvider member={SELF}>
      <RealtimeContext.Provider value={{rail: rail as never, status: 'connected', subscriptionsWanted: true}}>
        <HiddenProvider><Place visible={visible} clearance={clearance} /></HiddenProvider>
      </RealtimeContext.Provider>
    </SessionProvider>,
    cache,
  ));
  await settle(50);
  if (screen.queryByTestId('reports-desk') !== null) fireEvent(screen.getByTestId('reports-desk'), 'layout', frame(0, view));
  await go();
  // 카드는 위에서부터 하나씩 열린다. 막 선 단추의 0.5초도 넘긴다.
  for (let step = 0; step < 4 && wait > 0; step += 1) await go();
  await settle(wait);
}

describe('열어 본 것 (D7)', () => {
  it('화면에 보인 카드만, 위에서부터 하나씩 읽는다. 목록을 읽은 것과 안 보인 카드는 열어 본 것이 아니다', async () => {
    const first = createDeferred<Response>();
    answer.detail = n => (n === 1 ? first.promise : undefined);
    await desk({view: 2 * TALL, wait: 0});
    // 위 카드의 키를 알기 전에는 아래를 열지 않는다: 자라며 화면 밖으로 밀 수 있다.
    expect(opened).toEqual([1]);
    await act(async () => first.resolve(ok(cases[0])));
    await go();
    await go();
    expect(opened).toEqual([1, 2]);
    expect(cards().map(({props}) => props.testID)).toEqual(['case-card', 'case-card', 'case-waiting']);
    await scroll(TALL);
    expect(opened).toEqual([1, 2, 3]);
  });

  it('하단 줄이 덮은 만큼만 안 보인 것이다. 목록 끝에 비워 둔 자리까지 빼면 눈앞의 카드가 끝내 안 열린다', async () => {
    const line = 2 * TALL + SHELL.bottom + SHELL.barHeight + TALL * 0.3;
    await desk({view: Math.floor(line), clearance: SHELL.clearance});
    expect(opened).toEqual([1, 2]);
    fireEvent(screen.getByTestId('reports-desk'), 'layout', frame(0, Math.ceil(line)));
    await go();
    expect(opened).toEqual([1, 2, 3]);
  });

  it('위 카드의 답이 늦으면 아래 카드를 끝까지 세워 두지는 않는다', async () => {
    answer.detail = n => (n === 1 ? new Promise<Response>(() => undefined) : undefined);
    await desk({wait: 0});
    expect(opened).toEqual([1]);
    await settle(1500);
    for (let step = 0; step < 3; step += 1) await go();
    expect(opened).toEqual([1, 2, 3]);
  });

  it('인박스가 앞이 아니거나 앱이 뒤에 있으면 하나도 열지 않는다', async () => {
    await desk({visible: false});
    expect([opened, cards()].map(({length}) => length)).toEqual([0, 3]);
    app('background');
    act(() => show(true));
    await go();
    expect(opened).toEqual([]);
    app('active');
    for (let step = 0; step < 4; step += 1) await go();
    expect(opened).toEqual([1, 2, 3]);
  });

  it('끝난 신고는 접혀 있고, 펴서 보인 줄만 읽는다. 그때의 글은 줄을 눌러야 보인다', async () => {
    cases = [ended(11, 'message_deleted', other, 'delete_message'), ended(12, 'kept', mine, 'keep')];
    await desk();
    const head = screen.getByTestId('desk-ended');
    expect([text(head), head.props.accessibilityState, opened]).toEqual(['끝난 신고 2', expect.objectContaining({expanded: false}), []]);
    fireEvent.press(head);
    await settle(200);
    // 자리가 없는 줄은 아직 읽지 않았다.
    expect(opened).toEqual([]);
    act(() => endedSpots()[1]!.props.onLayout(frame(60, 48)));
    await settle(200);
    expect(opened).toEqual([12]);
    act(() => endedSpots()[0]!.props.onLayout(frame(12, 48)));
    await settle(200);
    expect(opened).toEqual([12, 11]);
    const [first, second] = screen.getAllByTestId('case-ended');
    expect(text(first!)).toContain('글을 지웠어요 · 강도윤 · 어제');
    expect(text(second!)).toContain('그대로 뒀어요 · 서하늘 · 어제');
    expect(words()).not.toContain('11번 글');
    fireEvent.press(first!);
    await settle(50);
    expect(text(screen.getByTestId('case-again'))).toContain('11번 글');
    expect(screen.queryByTestId('case-actions')).toBeNull();
  });
});

describe('카드의 속 (D11)', () => {
  it('「신고한 뒤 고친 글」은 바뀌었을 때만, 「이미 지워진 글」은 지워졌을 때만 붙는다', async () => {
    cases = [made(1, {reports: [report(1, {changed: true})]}), made(2), made(3, {gone: true, reports: [report(3, {changed: true})]})];
    await desk();
    expect([1, 2, 3].map(n => said(n, 'case-mark'))).toEqual(['신고한 뒤 고친 글', null, '이미 지워진 글']);
  });

  it('누구의 것 · 어디 · 언제 · 사유 · 누가 · 한 줄이 서고, 「하루 지남」은 하루가 지났을 때만 붙는다', async () => {
    cases = [made(1, {openedAtMs: NOW - 24 * HOUR, reports: [report(1, {reason: 'other', note: '또 그래요'})]}), made(2, {place: {kind: 'private'}, nameHidden: true, reports: [report(2, {by: undefined})]})];
    await desk();
    for (const part of ['문태경', '#낭독회 · 어제 신고', '하루 지남', '1번 글', '기타', '도윤재 님이 신고', '또 그래요']) expect(text(cards()[0]!)).toContain(part);
    for (const part of ['비공개 채널 · 10시간 전 신고', '이름을 가린 신고 · 누가 시킨 글인지 몰라서예요']) expect(text(cards()[1]!)).toContain(part);
    expect(has(2, 'case-late')).toBe(false);
  });

  it('신고된 글의 링크는 눌리지 않고, 붙은 그림은 누르기 전에는 받지도 않는다', async () => {
    const file = {id: id(801), name: '사진.png', mime: 'image/png', sizeBytes: 100};
    cases = [made(1, {reports: [report(1, {copy: {name: '문태경', body: '[여기](https://bad.example.test) https://bad.example.test', cardWords: ['https://card.example.test'], edited: false, files: [file]}})]})];
    await desk();
    expect(text(cards()[0]!)).toContain('[여기](https://bad.example.test)');
    expect(at(1).queryAllByRole('link')).toEqual([]);
    expect(files).toBe(0);
    await press(1, 'case-file');
    expect([files, at(1).getByTestId('case-file').props.accessibilityState]).toEqual([1, expect.objectContaining({expanded: true})]);
  });

  it('사람의 신고에는 신고한 때의 모습만 선다. 그때 사진이 없었으면 지금의 사진을 대신 보이지 않는다', async () => {
    cases = [made(1, {target: {kind: 'member', id: TAE}, place: undefined, takeDown: undefined})];
    await desk();
    expect(at(1).getByTestId('case-subject').props.accessibilityLabel).toBe('문태경, @taekyung · 멤버');
    // 카드의 머리는 지금의 얼굴이고, 신고된 모습에는 지금의 사진 주소가 가지 않는다.
    const [head, subject] = screen.UNSAFE_getAllByType(Avatar).map(({props}) => memberFor(props.directory, props.memberId)?.avatarUrl);
    expect([head, subject]).toEqual(['/now.png', undefined]);
  });
});

describe('끝내기 (D7)', () => {
  it('「그대로 두기」는 묻지 않고 끝난다. 끝낸 말은 서버가 한 것이고, 카드는 접히고 남은 수가 준다', async () => {
    cases = [made(1)];
    await desk();
    expect(reports.count).toBe(1);
    const sent = createDeferred<undefined>();
    answer.press = () => sent.promise;
    await press(1, 'case-keep');
    // 보내는 동안에는 또 눌러도 한 번이고, 다른 것도 누를 수 없다.
    await press(1, 'case-keep');
    await press(1, 'case-delete');
    expect(has(1, 'case-ask')).toBe(false);
    await act(async () => sent.resolve(undefined));
    await settle(50);
    expect(presses).toEqual([{of: 1, action: 'keep', seen: 'open'}]);
    expect([said(1, 'case-done'), has(1, 'case-actions'), reports.count]).toEqual(['그대로 뒀어요', false, 0]);
    await fold();
    expect(cards()).toEqual([]);
    expect(text(screen.getByTestId('desk-empty'))).toBe('확인할 신고가 없어요');
  });

  it('「글 지우기」는 한 번 더 묻는다. 물리면 아무것도 나가지 않는다', async () => {
    await desk();
    await press(1, 'case-delete');
    expect(said(1, 'case-ask')?.replace(/\n/g, ' ')).toBe('쓴 사람도 지워진 것을 알게 돼요. 되돌릴 수 없어요');
    await armed();
    await press(1, 'case-cancel');
    expect([has(1, 'case-ask'), has(1, 'case-delete'), presses]).toEqual([false, true, []]);
    await armed();
    await press(1, 'case-delete');
    await armed();
    await press(1, 'case-confirm');
    expect(presses).toEqual([{of: 1, action: 'delete_message', seen: 'open'}]);
    expect(said(1, 'case-done')).toBe('글을 지웠어요');
  });

  it('두 번 이어 누르기는 확인을 건너뛰지 않는다. 물린 자리에 다시 선 단추도 같다', async () => {
    expect(CONFIRM_ARM_MS).toBeGreaterThanOrEqual(400);
    await desk();
    fireEvent.press(at(1).getByTestId('case-delete'));
    fireEvent.press(at(1).getByTestId('case-confirm'));
    await settle(CONFIRM_ARM_MS - 60);
    fireEvent.press(at(1).getByTestId('case-confirm'));
    await settle(50);
    expect(presses).toEqual([]);
    await armed();
    fireEvent.press(at(1).getByTestId('case-cancel'));
    fireEvent.press(at(1).getByTestId('case-keep'));
    await settle(50);
    expect(presses).toEqual([]);
    await armed();
    await press(1, 'case-keep');
    expect(presses).toHaveLength(1);
  });

  it('윗 카드가 빠져 손 밑으로 막 올라온 카드의 누름은 버린다', async () => {
    await desk();
    await press(1, 'case-keep');
    await fold();
    expect(cards()).toHaveLength(2);
    place();
    await press(1, 'case-keep');
    expect(presses.map(({of}) => of)).toEqual([1]);
    await armed();
    await press(1, 'case-keep');
    expect(presses.map(({of}) => of)).toEqual([1, 2]);
  });

  it('남이 먼저 끝냈으면(409) 다시 읽어 누가 무엇을 했는지 보이고, 「확인」을 누를 때까지 서 있다', async () => {
    await desk();
    finish(cases[0]!, other, {action: 'delete_message'});
    const again = createDeferred<Response>();
    answer.detail = n => (n === 1 ? again.promise : undefined);
    await press(1, 'case-keep');
    expect(presses).toEqual([{of: 1, action: 'keep', seen: 'open'}]);
    // 다시 읽는 동안에는 아직 보내는 중이다. 「확인하지 못했어요. 다시 눌러 주세요」가 스쳐 지나가지 않는다.
    expect([has(1, 'case-failure'), has(1, 'case-raced'), at(1).getByTestId('case-keep').props.accessibilityState?.busy]).toEqual([false, false, true]);
    await act(async () => again.resolve(ok(cases[0])));
    await settle(50);
    expect([said(1, 'case-raced'), has(1, 'case-actions')]).toEqual(['강도윤 님이 먼저 끝냈어요글을 지웠어요확인', false]);
    await settle(5000);
    expect(has(1, 'case-raced')).toBe(true);
    await press(1, 'case-seen');
    await settle(400);
    expect(cards()).toHaveLength(2);
  });

  it('답을 기다리는 사이 다른 계정으로 옮겼으면 409를 받아도 다시 읽지 않는다 (#4289, ADR-0227 I-2)', async () => {
    await desk();
    finish(cases[0]!, other, {action: 'keep'});
    const late = createDeferred<undefined>();
    answer.press = () => late.promise;
    await press(1, 'case-keep');
    act(() => leaveDesk());
    nextSessionEpoch();
    const read = opened.length;
    await act(async () => late.resolve(undefined));
    await settle(50);
    expect([presses.length, opened.length - read]).toEqual([1, 0]);
  });

  it('답을 못 받아 다시 누르면 성공으로 보인다: 409를 받고 다시 읽으니 끝낸 사람이 나이고 한 일이 같다', async () => {
    let lost = true;
    answer.press = (found, sent) => {
      if (!lost) return undefined;
      lost = false;
      finish(found, mine, sent);
      return 'cut';
    };
    await desk();
    // 다시 읽기가 먼저 답을 알려 주지 않게 붙든다: 누른 사람이 보는 것은 「확인하지 못했어요」뿐이다.
    answer.detail = n => (n === 1 && !lost && presses.length < 2 ? refuse(503) : undefined);
    await press(1, 'case-delete');
    await armed();
    await press(1, 'case-confirm');
    expect([said(1, 'case-failure'), has(1, 'case-raced')]).toEqual(['끝났는지 확인하지 못했어요. 다시 눌러 주세요', false]);
    await press(1, 'case-confirm');
    expect(presses.map(({action}) => action)).toEqual(['delete_message', 'delete_message']);
    expect(said(1, 'case-done')).toBe('글을 지웠어요');
  });

  it('끝낸 사람이 나여도 한 일이 다르면 성공으로 보이지 않는다', async () => {
    await desk();
    finish(cases[0]!, mine, {action: 'keep'});
    await press(1, 'case-delete');
    await armed();
    await press(1, 'case-confirm');
    expect([has(1, 'case-done'), said(1, 'case-raced')]).toEqual([false, '서하늘 님이 먼저 끝냈어요그대로 뒀어요확인']);
  });

  it('끊긴 채 누르면 바로 못 했다고 말하고, 이어진 뒤에 혼자 나가지 않는다', async () => {
    await desk();
    answer.press = () => 'cut';
    act(() => onlineManager.setOnline(false));
    await press(1, 'case-keep');
    expect(said(1, 'case-failure')).toBe('끝났는지 확인하지 못했어요. 다시 눌러 주세요');
    answer.press = undefined;
    act(() => onlineManager.setOnline(true));
    await go();
    expect(presses).toHaveLength(1);
  });

  it('개인 통로의 신호가 오면 다시 읽는다: 보고 있던 카드가 끝나 있으면 누르기 전에 말하고, 새 신고가 오면 카드가 선다', async () => {
    cases = [made(1)];
    await desk({view: TALL});
    finish(cases[0]!, other, {action: 'keep'});
    cases.push(made(4));
    await signal();
    expect(said(1, 'case-raced')).toBe('강도윤 님이 먼저 끝냈어요그대로 뒀어요확인');
    // 카드의 단추를 누르려던 손이 그 자리에 막 선 「확인」을 누르지 않는다.
    await press(1, 'case-seen');
    await settle(400);
    expect(cards()).toHaveLength(2);
    expect(reports.count).toBe(1);
    // 화면에 없는 새 카드는 신호가 와도 열지 않는다.
    expect(opened).toEqual([1, 1]);
  });

  it('볼 수 없게 된 신고는 그렇다고 말하고 「확인」으로 거둔다', async () => {
    answer.detail = n => (n === 1 ? refuse(404) : undefined);
    await desk();
    expect([cards()[0]!.props.testID, text(cards()[0]!)]).toEqual(['case-missing', '이제 볼 수 없는 신고예요확인']);
    await press(1, 'case-seen');
    await settle(400);
    expect(cards()).toHaveLength(2);
  });
});

describe('더 보기', () => {
  it('메모는 끝내지 않고 바로 카드에 선다. 빈 메모는 보내지 않는다. 못 남겼으면 적은 말이 칸에 남는다', async () => {
    await desk();
    await choose(1, 'case-menu-note');
    const field = () => at(1).getByTestId('case-note');
    expect(field().props.placeholder).toBe('메모 (관리자만 봐요)');
    answer.press = () => refuse(500);
    fireEvent.changeText(field(), ' 내일 다시 볼게요 ');
    await press(1, 'case-note-save');
    expect([said(1, 'case-failure'), field().props.value]).toEqual(['메모를 남기지 못했어요', ' 내일 다시 볼게요 ']);
    answer.press = undefined;
    const again = createDeferred<Response>();
    answer.detail = () => again.promise;
    await press(1, 'case-note-save');
    expect(presses.at(-1)).toEqual({of: 1, action: 'note', note: '내일 다시 볼게요'});
    // 카드에 설 때까지는 칸에 그대로 있다. 적은 말이 아무 데도 없는 때가 없다.
    expect([has(1, 'case-notes'), field().props.value]).toEqual([false, ' 내일 다시 볼게요 ']);
    await act(async () => again.resolve(ok(cases[0])));
    await settle(50);
    expect([said(1, 'case-notes'), has(1, 'case-note'), has(1, 'case-keep')]).toEqual(['서하늘 내일 다시 볼게요', false, true]);
    await armed();
    await choose(1, 'case-menu-note');
    await press(1, 'case-note-save');
    expect(presses).toHaveLength(2);
  });

  it('내보내기는 한 번 더 묻고, 「이 글도 지우기」는 처음에 켜져 있다. 끝낸 말은 서버가 한 것이다', async () => {
    await desk();
    expect((await menu(1)).at(-1)?.[1]).toBe('문태경 님 내보내기');
    await closeMenu();
    await choose(1, 'case-menu-remove');
    expect(said(1, 'case-ask')?.replace(/\n/g, ' ')).toBe('모든 채널에서 빠지고 바로 로그아웃돼요. 같은 이메일로는 다시 못 들어와요');
    const checked = (n: number) => at(n).getByTestId('case-also-delete').props.accessibilityState.checked;
    expect(checked(1)).toBe(true);
    const before = rosters;
    await press(1, 'case-confirm');
    expect(presses).toEqual([{of: 1, action: 'remove_member', deleteMessage: true, seen: 'open'}]);
    // 나간 사람이 멤버 목록에도 남지 않게 명부를 다시 읽는다.
    expect(rosters).toBeGreaterThan(before);
    expect(said(1, 'case-done')).toBe('문태경 님을 내보내고 글도 지웠어요');
    await fold();
    place();
    await armed();

    // 껐다가 물린 다음 다시 물으면 처음처럼 켜져 있다.
    await choose(1, 'case-menu-remove');
    await press(1, 'case-also-delete');
    expect(checked(1)).toBe(false);
    await press(1, 'case-cancel');
    await armed();
    await choose(1, 'case-menu-remove');
    expect(checked(1)).toBe(true);
    await press(1, 'case-also-delete');
    await press(1, 'case-confirm');
    expect(presses.at(-1)).toEqual({of: 2, action: 'remove_member', deleteMessage: false, seen: 'open'});
    expect(said(1, 'case-done')).toBe('문태경 님을 내보냈어요');
  });

  it('소유자는 못 내보낸다고 말한다. 에이전트와 나보다 아래가 아닌 사람에게는 내보내기가 없다', async () => {
    cases = [made(1, {removal: 'owner'}), made(2, {removal: undefined, whose: {memberId: SHIP, name: '배송 길잡이', kind: 'agent'}}), made(3, {removal: 'rank'})];
    await desk();
    expect((await menu(1)).at(-1)).toEqual(['case-menu-owner', '소유자는 내보낼 수 없어요', true]);
    await closeMenu();
    for (const n of [2, 3]) {
      expect((await menu(n)).map(([testID]) => testID)).toEqual(['case-menu-note']);
      await closeMenu();
    }
  });
});

describe('지우기 자리', () => {
  it('내가 신고했고 볼 사람이 또 있으면 못 지운다고 말하고, 내보내기에도 「이 글도 지우기」가 없다', async () => {
    cases = [made(1, {takeDown: 'another'})];
    await desk();
    expect([said(1, 'case-another'), has(1, 'case-delete')]).toEqual(['내가 신고한 글이라 다른 관리자가 지워야 해요', false]);
    await choose(1, 'case-menu-remove');
    expect(has(1, 'case-also-delete')).toBe(false);
    await press(1, 'case-confirm');
    expect(presses).toEqual([{of: 1, action: 'remove_member', deleteMessage: false, seen: 'open'}]);
  });

  it('나 혼자 보는 내 신고와 사람의 신고에는 운영자 문의처가 선다. 문의처가 없는 서버면 글에서만 없다고 말한다', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
    cases = [made(1, {takeDown: 'nobody'}), made(2, {target: {kind: 'member', id: TAE}, place: undefined, takeDown: undefined})];
    await desk();
    for (const n of [1, 2]) {
      expect([n, has(n, 'case-delete')]).toEqual([n, false]);
      await press(n, 'report-contact');
      expect(open).toHaveBeenLastCalledWith('https://ops.example.test');
    }
    await drainRender();
    answer.contact = undefined;
    await desk();
    expect([said(1, 'report-contact-address'), has(2, 'report-contact'), has(2, 'report-contact-address')]).toEqual(['운영자 연락처가 없어요', false, false]);
  });

  it('이모티콘은 숨긴 채 두기 · 되살리기 · 지우기다. 사유에 「기타」 아닌 것이 있으면 되살리기가 없다', async () => {
    const expression = (n: number, reason: string) => made(n, {target: {kind: 'expression', id: id(600 + n)}, place: undefined, removal: undefined, reports: [report(n, {reason, copy: {name: '졸린 고양이', cardWords: [], edited: false, files: []}})]});
    cases = [expression(1, 'other'), expression(2, 'copyright')];
    await desk();
    expect([said(1, 'case-keep'), said(1, 'case-restore'), said(1, 'case-delete')]).toEqual(['숨긴 채 두기', '되살리기', '이모티콘 지우기']);
    expect(has(2, 'case-restore')).toBe(false);
    await press(1, 'case-restore');
    await press(2, 'case-delete');
    expect(said(2, 'case-ask')).toBe('되돌릴 수 없어요');
    await armed();
    await press(2, 'case-confirm');
    expect(presses.map(({of, action}) => [of, action])).toEqual([[1, 'restore_expression'], [2, 'delete_expression']]);
  });
});

describe('끝난 신고에서', () => {
  it('「그대로 두기」였으면 마저 지울 수 있고, 앱이 본 상태(`kept`)를 함께 보낸다', async () => {
    cases = [ended(12, 'kept', other, 'keep')];
    await desk();
    fireEvent.press(screen.getByTestId('desk-ended'));
    await settle(50);
    act(() => endedSpots()[0]!.props.onLayout(frame(12, 48)));
    await settle(200);
    fireEvent.press(screen.getByTestId('case-ended'));
    await armed();
    const again = within(screen.getByTestId('case-again'));
    expect(again.queryByTestId('case-keep')).toBeNull();
    fireEvent.press(again.getByTestId('case-delete'));
    await armed();
    fireEvent.press(again.getByTestId('case-confirm'));
    await settle(100);
    expect(presses).toEqual([{of: 12, action: 'delete_message', seen: 'kept'}]);
    expect(text(screen.getByTestId('case-ended'))).toContain('글을 지웠어요 · 서하늘 · 방금');
    expect(screen.queryByTestId('case-actions')).toBeNull();
  });

  it('받은 것보다 더 있으면 수를 지어내지 않고 더 있다고만 한다', async () => {
    cases = [ended(12, 'kept', other, 'keep')];
    more = true;
    await desk();
    expect(text(screen.getByTestId('desk-ended'))).toBe('끝난 신고 1+');
  });
});

describe('칩이 서는 때 (D11)', () => {
  const states = () => [reports.desk, reports.count];

  it('관리자와 소유자만 묻는다', async () => {
    role = 'member';
    await desk();
    expect([states(), lists]).toEqual([['none', 0], 0]);
    await drainRender();
    role = 'owner';
    await desk();
    expect(states()).toEqual(['reports', 3]);
  });

  it('처리함이 없는 옛 서버(404)와 볼 수 없다는 답(403)이면 칩이 없다. 못 읽은 것은 없는 것이 아니다', async () => {
    for (const [status, expected] of [[404, 'none'], [403, 'none'], [500, 'reports']] as const) {
      answer.list = () => refuse(status);
      await desk();
      expect([status, ...states()]).toEqual([status, expected, 0]);
      if (status === 500) {
        // 「확인할 신고가 없어요」가 아니라 못 읽었다고 말한다.
        expect([screen.queryByTestId('desk-empty'), text(screen.getByTestId('desk-failed'))]).toEqual([null, expect.stringContaining('신고를 불러오지 못했어요')]);
      }
      await drainRender();
    }
  });

  it('볼 수 없게 되면(403) 받아 둔 글도 함께 버린다. 처리함을 떠난 뒤에도 같다', async () => {
    // 앱처럼, 화면을 떠난 뒤에도 받아 둔 것이 남는 클라이언트다.
    await desk({cache: new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})});
    const kept = () => JSON.stringify(client.getQueryCache().findAll({queryKey: deskKey(WS, ME)}).map(({state}) => state.data));
    expect(kept()).toContain('1번 글');
    act(() => leaveDesk());
    await settle(1000);
    expect(kept()).toContain('1번 글');
    answer.list = () => refuse(403);
    await signal();
    expect(states()).toEqual(['none', 0]);
    expect(kept()).not.toContain('번 글');
  });
});
