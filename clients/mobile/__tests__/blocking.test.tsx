import '../src/boot/polyfills';
import '../src/boot/coreHost';

import type {RosterMember} from '@momo/core/lib/api';
import {onlineManager} from '@tanstack/react-query';
import {act, fireEvent, screen} from '@testing-library/react-native';
import React from 'react';
import {Dimensions, StyleSheet} from 'react-native';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {ConversationInfoPage} from '../src/features/conversation/ConversationInfoPage';
import {Timeline} from '../src/features/conversation/Timeline';
import {HiddenProvider} from '../src/features/moderation/HiddenProvider';
import {useDirectory} from '../src/features/workspace/queries';
import {SessionProvider} from '../src/session/useSession';
import {BOT, CH, leaks, loud, LOUD, MARK, ME, NOW, roster, say, SELF, words, WS} from './fixtures/hidden';
import {menuRow} from './fixtures/moreMenu';
import {createDeferred, drainRender, installAppClock, installFetch, jsonResponse, renderWithQuery, resetSession, settle, signIn} from './testkit';

// 차단하기와 풀기 (ADR-0241 D6 · D11, 시안 「신고와 차단」 물음 3). 글의 메뉴 · 신고한 뒤 · 프로필이 모두 같은 길을 지난다. 꾹 눌러 여는 것부터 제품의
// 길 그대로이고 서버만 가짜다. 서버는 차단한 사람을 기억한다.

const BAD = 2;
const ok = (body: unknown) => jsonResponse(200, body);
const refuse = (status: number, code: string) => jsonResponse(status, {error: {code, message: 'x'}});

let server: {has: boolean; put: () => Response | Promise<Response> | null; remove: () => Response | null; members: RosterMember[]};
let blocked: string[];
let changes: string[];
const {default: NATIVE} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {measureInWindow: jest.Mock}};

beforeEach(() => {
  installAppClock();
  resetSession();
  signIn(SELF);
  blocked = [];
  changes = [];
  server = {has: true, put: () => null, remove: () => null, members: roster};
  installFetch(async (url, init) => {
    const {pathname} = new URL(url);
    const target = /\/blocks\/(.+)$/.exec(pathname)?.[1];
    if (pathname.includes('/members/me/blocks') && !server.has) return refuse(404, 'not_found');
    if (target !== undefined) {
      changes.push(`${init!.method} ${target}`);
      const said = await (init!.method === 'PUT' ? server.put() : server.remove());
      if (said) return said;
      blocked = blocked.filter(id => id !== target);
      if (init!.method === 'DELETE') return jsonResponse(204, {});
      blocked.unshift(target);
      return ok({memberId: target, blockedAtMs: 5});
    }
    if (pathname.endsWith('/members/me/blocks')) return ok({blocks: blocked.map(memberId => ({memberId, blockedAtMs: 5}))});
    if (pathname.endsWith('/reports/mine')) return ok({reports: []});
    if (pathname.endsWith('/reports/check')) return ok({nameHidden: false});
    if (pathname.endsWith('/moderation/reports')) return ok({sent: true, nameHidden: false, noteDropped: false});
    if (pathname.endsWith('/roster')) return ok({members: server.members});
    if (pathname.endsWith('/channels')) return ok({channels: [{id: CH, workspaceId: WS, kind: 'public', name: '제품', muted: false, memberIds: [ME, LOUD]}]});
    return refuse(404, 'not_found');
  });
  // Jest의 재기는 답하지 않는다. 기기처럼 바로 답하게 한다.
  NATIVE.measureInWindow.mockImplementation((done: (...at: number[]) => void) => done(0, 300, 390, 60));
});
afterEach(async () => {
  NATIVE.measureInWindow.mockReset();
  onlineManager.setOnline(true);
  await drainRender();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const by = (id: string) => screen.getByTestId(id);
const gone = (id: string) => screen.queryByTestId(id) === null;
const press = (id: string) => fireEvent.press(by(id));
/** 문장마다 줄을 나눠 그린다. 낱말은 그대로다. */
const textOf = (id: string) => {
  const gather = (node: unknown): string => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(gather).join('|') : gather((node as {children?: unknown} | null)?.children ?? ''));
  return gather(by(id)).split('\n').join(' ');
};
/** 메뉴가 선 자리. 자리는 메뉴를 감싼 그릇이 든다. */
function menuSpot(): {left: number; width: number} {
  for (let node = by('press-menu').parent; node !== null; node = node.parent) {
    const style = StyleSheet.flatten(node.props.style) as {left?: number; width?: number} | undefined;
    if (style?.left !== undefined && style.width !== undefined) return {left: style.left, width: style.width};
  }
  throw new Error('메뉴의 자리를 찾지 못했다');
}
const armed = () => settle(CONFIRM_ARM_MS + 40);

const actions = {myMemberId: ME, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}, onOpenThread: () => {}, onReplyInline: () => {}};
function Room() {
  const {directory} = useDirectory(WS);
  return <Timeline messages={[say(1, ME, '내 글'), loud(BAD), say(3, BOT, '에이전트의 글')]} directory={directory} channelId={CH} channelKind="public" status="ready" reachedStart myMemberId={ME} nowMs={NOW} actions={actions as never} />;
}
const shell = (node: React.ReactNode) => renderWithQuery(<SessionProvider member={SELF}><HiddenProvider>{node}</HiddenProvider></SessionProvider>);
async function room() {
  shell(<Room />);
  await settle(50);
  expect(screen.getAllByTestId('message-row')).toHaveLength(3);
}
/** 그 글을 꾹 눌러 선 메뉴의 둘째 장까지. */
async function menu(at: number) {
  fireEvent(screen.getAllByTestId('message-row')[at]!, 'touchStart', {nativeEvent: {pageX: 200, pageY: 320, locationX: 200, locationY: 20}});
  fireEvent(screen.getAllByTestId('message-press')[at]!, 'longPress');
  await settle(50);
  if (!gone('sheet-more')) press('sheet-more');
  await settle(50);
}
async function closeMenu() {
  press('sheet-backdrop');
  await settle(600);
  expect(gone('press-menu')).toBe(true);
}
async function ask() {
  await room();
  await menu(1);
  press('sheet-block');
  await settle(50);
  expect(gone('block-ask')).toBe(false);
}
async function confirm() {
  await armed();
  press('block-confirm');
  await settle(50);
}

describe('글의 메뉴', () => {
  it('다른 사람의 글에만 있고, 신고하기 바로 아래다. 내 글과 에이전트의 글에는 없다', async () => {
    await room();
    for (const [at, has] of [[0, false], [1, true], [2, false]] as const) {
      await menu(at);
      expect([at, !gone('sheet-block')]).toEqual([at, has]);
      if (has) {
        const rows = screen.getAllByTestId(/^sheet-/).map(({props}) => props.testID);
        expect(rows.indexOf('sheet-block')).toBe(rows.indexOf('sheet-report') + 1);
      }
      await closeMenu();
    }
  });

  it('묻는 한 장에 세 줄이 서고, 차단하면 닫는 순간 그 글이 가려진다', async () => {
    await ask();
    expect(textOf('block-title')).toBe(`${MARK.name} 님을 차단할까요?`);
    expect(textOf('block-lines').split('|').filter(Boolean)).toEqual([
      '1:1은 서로 보낼 수 없어요. 알리지는 않지만 짐작할 수 있어요',
      '이 사람의 글과 알림을 가려요',
      '업무와 승인은 그대로예요',
    ]);
    expect(changes).toEqual([]);
    await confirm();
    expect(changes).toEqual([`PUT ${LOUD}`]);
    expect(textOf('block-done')).toContain(`${MARK.name} 님을 차단했어요`);
    // 떠 있는 글은 벌써 무늬다.
    expect(screen.getAllByTestId('hidden-message', {includeHiddenElements: true}).length).toBeGreaterThan(0);
    await closeMenu();
    expect(leaks()).toEqual([]);
    expect(by('hidden-message').props.accessibilityLabel).toBe('차단한 사람의 글 보기');
  });

  it('차단한 자리에서 바로 푼다. 두 번 누른 손이 「차단 풀기」까지 누르지는 않는다', async () => {
    await ask();
    await confirm();
    press('block-undo');
    await settle(50);
    expect(changes).toHaveLength(1);
    await armed();
    press('block-undo');
    await settle(700);
    expect(changes).toEqual([`PUT ${LOUD}`, `DELETE ${LOUD}`]);
    expect(gone('press-menu')).toBe(true);
    expect(leaks()).toContain(MARK.body);
  });

  it('「차단하기」를 두 번 누른 손이 확인까지 누르지 않는다', async () => {
    await ask();
    press('block-confirm');
    await settle(50);
    expect(changes).toEqual([]);
  });

  it('그만두면 메뉴로 돌아가고 아무것도 가지 않는다', async () => {
    await ask();
    press('block-cancel');
    await settle(50);
    expect([gone('sheet-block'), gone('block-ask'), changes]).toEqual([false, true, []]);
    await closeMenu();
    expect(leaks()).toContain(MARK.body);
  });

  it.each(['admin', 'owner'] as const)('관리자나 소유자면 공지도 가린다고 말한다 — %s', async role => {
    server.members = roster.map(one => (one.id === LOUD ? {...one, role} : one));
    await ask();
    expect(textOf('block-lines')).toContain('이 사람의 글과 공지, 알림을 가려요');
  });

  it.each([
    ['차단하지 못했어요', 500, 'internal'],
    ['더 차단할 수 없어요', 409, 'block_limit_reached'],
    ['지금은 차단할 수 없는 멤버예요', 404, 'not_found'],
  ])('안 됐으면 까닭을 한 줄로 말하고 글은 그대로다 — %s', async (line, status, code) => {
    server.put = () => refuse(status, code);
    await ask();
    await confirm();
    expect(textOf('block-error')).toBe(line);
    await closeMenu();
    expect(leaks()).toContain(MARK.body);
  });

  it('보내는 동안에는 두 번 나가지 않고, 바깥을 눌러도 닫히지 않는다', async () => {
    const answer = createDeferred<Response>();
    server.put = () => answer.promise;
    await ask();
    await confirm();
    press('block-confirm');
    press('sheet-backdrop');
    await settle(600);
    expect([changes.length, gone('block-ask')]).toEqual([1, false]);
    await act(async () => answer.resolve(ok({memberId: LOUD, blockedAtMs: 5})));
    await settle(50);
    expect(gone('block-done')).toBe(false);
  });

  it('끊긴 채 누르면 바로 안 됐다고 한다. 이어진 뒤에 혼자 나가지 않는다', async () => {
    await ask();
    onlineManager.setOnline(false);
    server.put = () => {
      throw new TypeError('Network request failed');
    };
    await confirm();
    expect(textOf('block-error')).toBe('차단하지 못했어요');
    server.put = () => null;
    act(() => onlineManager.setOnline(true));
    await settle(200);
    expect(changes).toHaveLength(1);
  });
});

describe('차단이 없는 옛 서버(404)', () => {
  it('글의 메뉴에도 프로필에도 없다. 신고는 그대로 있다', async () => {
    server.has = false;
    await room();
    await menu(1);
    expect([gone('sheet-report'), gone('sheet-block')]).toEqual([false, true]);
    await closeMenu();
    await drainRender();
    await profile(LOUD);
    expect([gone('conversation-info-report'), gone('conversation-info-block')]).toEqual([false, true]);
  });
});

describe('신고한 뒤', () => {
  const report = async (at: number) => {
    await room();
    await menu(at);
    press('sheet-report');
    await settle(50);
    press('report-reason-spam');
    press('report-send');
    await settle(50);
    expect(gone('report-sent')).toBe(false);
  };

  it('「○○ 님 차단하기」로 같은 물음에 이어진다. 묻지 않고 차단하지는 않고, 무르면 결과로 돌아온다', async () => {
    await report(1);
    expect(textOf('report-then-block')).toContain(`${MARK.name} 님 차단하기`);
    // 「신고하기」를 두 번 누른 손은 여기까지 오지 않는다.
    press('report-then-block');
    await settle(50);
    expect(gone('block-ask')).toBe(true);
    await armed();
    press('report-then-block');
    await settle(50);
    press('block-cancel');
    await settle(50);
    expect([gone('report-sent'), changes]).toEqual([false, []]);
    await armed();
    press('report-then-block');
    await settle(50);
    await confirm();
    expect(changes).toEqual([`PUT ${LOUD}`]);
    expect(gone('block-done')).toBe(false);
    await closeMenu();
    expect(leaks()).toEqual([]);
  });

  it('에이전트의 글이면 권하지 않는다', async () => {
    await report(2);
    expect(gone('report-then-block')).toBe(true);
  });
});

function Info({id}: {id: string}) {
  const {directory} = useDirectory(WS);
  const peer = directory.members.find(one => one.id === id) ?? null;
  return peer === null ? null : (
    <ConversationInfoPage
      kind="dm" title={peer.displayName} directory={directory} items={[]} confirmingLeave={false} isPending={() => false} error={null} leave={{pending: false, error: null}}
      onRun={() => {}} onConfirmLeave={() => {}} onCancelLeave={() => {}} onClose={() => {}} peer={peer} status={{tone: 'online', label: '온라인'} as never} nowMs={NOW}
    />
  );
}
async function profile(id: string) {
  shell(<Info id={id} />);
  await settle(50);
  press('conversation-info-more');
  await settle(50);
}

describe('프로필', () => {
  it('차단하면 「차단했어요」와 금지 표시가 서고, 같은 메뉴에서 바로 푼다', async () => {
    await profile(LOUD);
    fireEvent.press(menuRow('conversation-info-block', 'conversation-info-more'));
    await settle(50);
    expect(textOf('block-title')).toBe(`${MARK.name} 님을 차단할까요?`);
    // 메뉴보다 넓은 한 장이라 누른 단추의 끝이 아니라 화면 가운데에 선다.
    const spot = menuSpot();
    expect(Math.abs(spot.left + spot.width / 2 - Dimensions.get('window').width / 2)).toBeLessThanOrEqual(0.5);
    await confirm();
    await settle(600);
    expect(gone('press-menu')).toBe(true);
    expect(textOf('blocked-tag')).toContain('차단했어요');
    expect([gone('conversation-info-status'), screen.queryByTestId('barred-face', {includeHiddenElements: true}) === null]).toEqual([true, false]);

    press('conversation-info-more');
    await settle(50);
    expect(gone('conversation-info-block')).toBe(true);
    fireEvent.press(menuRow('conversation-info-unblock', 'conversation-info-more'));
    await settle(700);
    expect(changes).toEqual([`PUT ${LOUD}`, `DELETE ${LOUD}`]);
    expect([gone('blocked-tag'), gone('press-menu')]).toEqual([true, true]);
  });

  it('신고한 뒤에도 이어서 차단할 수 있고, 결과는 프로필이 말한다', async () => {
    await profile(LOUD);
    fireEvent.press(menuRow('conversation-info-report', 'conversation-info-more'));
    await settle(50);
    press('report-reason-spam');
    press('report-send');
    await settle(50);
    await armed();
    press('report-then-block');
    await settle(50);
    await confirm();
    await settle(600);
    expect([changes, gone('press-menu'), gone('blocked-tag')]).toEqual([[`PUT ${LOUD}`], true, false]);
  });

  it('못 풀었으면 메뉴가 그대로 서서 그렇다고 말한다', async () => {
    blocked = [LOUD];
    server.remove = () => refuse(500, 'internal');
    await profile(LOUD);
    fireEvent.press(menuRow('conversation-info-unblock', 'conversation-info-more'));
    await settle(100);
    expect(words()).toContain('차단을 풀지 못했어요');
    expect(gone('blocked-tag')).toBe(false);
  });

  it('에이전트에게는 없고 신고만 있다', async () => {
    await profile(BOT);
    expect([gone('conversation-info-report'), gone('conversation-info-block')]).toEqual([false, true]);
  });
});
