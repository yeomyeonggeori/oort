import '../src/boot/polyfills';
import '../src/boot/coreHost';

import type {RosterMember} from '@momo/core/lib/api';
import {onlineManager} from '@tanstack/react-query';
import {act, fireEvent, screen} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Dimensions, Keyboard, Linking, StyleSheet} from 'react-native';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {ConversationInfoPage} from '../src/features/conversation/ConversationInfoPage';
import {PRESS_MENU} from '../src/features/conversation/pressMenuLayout';
import {Timeline} from '../src/features/conversation/Timeline';
import {HiddenProvider} from '../src/features/moderation/HiddenProvider';
import {useDirectory} from '../src/features/workspace/queries';
import {SessionProvider} from '../src/session/useSession';
import {BOT, CH, leaks, loud, LOUD, MARK, ME, messageId, NOW, roster, say, SELF, WS} from './fixtures/hidden';
import {menuRow} from './fixtures/moreMenu';
import {createDeferred, drainRender, installAppClock, installFetch, jsonResponse, renderWithQuery, resetSession, settle, signIn} from './testkit';

// 신고하기 (ADR-0241 D1 · D2 · D11, 시안 「신고와 차단」 물음 1의 B). 꾹 눌러 여는 것부터 보낸 뒤까지 제품의 길 그대로이고 서버만 가짜다. 문장의
// 글자는 코어의 `report.test.ts`가 D11과 맞춰 본다: 여기는 어느 문장이 언제 서고, 언제 보낼 수 있는지다.

const BAD = 2;
const ok = (body: unknown) => jsonResponse(200, body);
const refuse = (status: number, code: string) => jsonResponse(status, {error: {code, message: 'x'}});
const outcome = (over: object = {}) => ok({sent: true, nameHidden: false, noteDropped: false, ...over});

let server: {mine: () => Response; check: () => Response | Promise<Response>; send: () => Response | Promise<Response>; members: RosterMember[]; kind: string};
let sent: unknown[];
let checks: unknown[];
const {default: NATIVE} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {measureInWindow: jest.Mock}};

beforeEach(() => {
  installAppClock();
  resetSession();
  signIn(SELF);
  sent = [];
  checks = [];
  server = {mine: () => ok({reports: []}), check: () => ok({nameHidden: false}), send: () => outcome(), members: roster, kind: 'public'};
  installFetch((url, init) => {
    const {pathname} = new URL(url);
    if (pathname.endsWith('/reports/mine')) return server.mine();
    if (pathname.endsWith('/reports/check')) {
      checks.push(JSON.parse(String(init!.body)));
      return server.check();
    }
    if (pathname.endsWith('/moderation/reports')) {
      sent.push(JSON.parse(String(init!.body)));
      return server.send();
    }
    if (pathname.endsWith('/roster')) return ok({members: server.members});
    if (pathname.endsWith('/channels')) return ok({channels: [{id: CH, workspaceId: WS, kind: server.kind, name: '제품', muted: false, memberIds: [ME, LOUD]}]});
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
const line = () => by('report-notice');
/** 문장마다 줄을 나눠 그린다. 낱말은 그대로다. */
const oneLine = (id: string) => String(by(id).props.children).split('\n').join(' ');
const press = (id: string) => fireEvent.press(by(id));
const pick = (reason: string) => press(`report-reason-${reason}`);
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
async function openCard() {
  await room();
  await menu(1);
  press('sheet-report');
  await settle(50);
  return by('report-card');
}

describe('메뉴', () => {
  it('남의 글에만 있고 내 글에는 없다. 사람 · 에이전트를 가리지 않는다', async () => {
    await room();
    for (const [at, has] of [[0, false], [1, true], [2, true]] as const) {
      await menu(at);
      expect([at, !gone('sheet-report')]).toEqual([at, has]);
      await closeMenu();
    }
  });

  it('신고가 없는 옛 서버(404)에서는 없다', async () => {
    server.mine = () => refuse(404, 'not_found');
    await room();
    await menu(1);
    expect([gone('press-menu'), gone('sheet-report')]).toEqual([false, true]);
  });
});

describe('글 신고', () => {
  it('이름을 가리는지 답이 오기 전에는 보낼 수 없다. 답이 오면 누가 무엇을 보는지 말하고, 보내면 닫는 순간 그 글이 가려진다', async () => {
    const asked = createDeferred<Response>();
    server.check = () => asked.promise;
    await openCard();
    pick('harassment');
    expect(line()).toHaveTextContent('확인하고 있어요');
    expect(by('report-send').props.accessibilityState).toMatchObject({disabled: true});
    press('report-send');
    await settle(50);
    expect([checks, sent]).toEqual([[{target: {kind: 'message', id: messageId(BAD)}}], []]);

    await act(async () => asked.resolve(ok({nameHidden: false})));
    await settle(50);
    expect(oneLine('report-notice')).toBe(`관리자에게 이 글과 내 이름만 보여요. ${MARK.name} 님에게는 알리지 않아요`);
    press('report-send');
    await settle(50);
    expect(sent).toEqual([{target: {kind: 'message', id: messageId(BAD)}, reason: 'harassment'}]);
    expect(by('report-sent').props.accessibilityLabel).toBe('신고했어요');
    // 떠 있는 글은 벌써 무늬다.
    expect(screen.getAllByTestId('hidden-message', {includeHiddenElements: true}).length).toBeGreaterThan(0);
    await closeMenu();
    expect(leaks()).toEqual([]);
    expect(by('hidden-message').props.accessibilityLabel).toBe('신고한 글 보기');
  });

  it('맨 아래 글이어도 한 장은 그 글 바로 아래에 서고, 「기타」의 자판이 오르면 글과 함께 자판 위로 올라간다', async () => {
    const tall = Dimensions.get('window').height;
    const y = tall - 120;
    NATIVE.measureInWindow.mockImplementation((done: (...at: number[]) => void) => done(0, y, 390, 60));
    // 옮긴 거리는 네이티브가 움직인다. 「동작 줄이기」면 그 값이 바로 화면 나무에 선다.
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    await openCard();
    await settle(400);
    type Node = {type: unknown; parent: Node | null; props: {style?: unknown}};
    /** 한 장과 떠 있는 글을 함께 옮기는 칸의 거리, 한 장의 자리와 키. */
    const placed = () => {
      const styles: {top?: number; bottom?: number; height?: number; transform?: {translateY?: number}[]}[] = [];
      for (let node = by('press-menu') as unknown as Node | null; node !== null; node = node.parent) {
        if (typeof node.type === 'string') styles.push(StyleSheet.flatten(node.props.style as never) ?? {});
      }
      const [card, spot, layer] = styles;
      return {top: spot!.top, tall: card!.height, shift: layer!.transform![0]!.translateY};
    };
    const first = placed();
    expect(first.top).toBe(y + 60 + PRESS_MENU.gap);
    expect(first.top! + first.shift! + first.tall!).toBeLessThanOrEqual(tall);

    pick('other');
    act(() => (Keyboard as unknown as {_emitter: {emit(name: string, event: object): void}})._emitter.emit('keyboardWillShow', {endCoordinates: {height: 336, screenX: 0, screenY: 0, width: 390}, duration: 250, easing: 'keyboard'}));
    await settle(400);
    const lifted = placed();
    expect(lifted.top).toBe(first.top);
    expect(lifted.top! + lifted.shift! + lifted.tall!).toBeLessThanOrEqual(tall - 336);
  });

  it('보내지 않고 닫으면 글은 그대로다', async () => {
    await openCard();
    pick('spam');
    await closeMenu();
    expect([sent, leaks().includes(MARK.body), gone('hidden-message')]).toEqual([[], true, true]);
  });

  it('사유를 고르기 전에는 보낼 수 없다', async () => {
    await openCard();
    expect(line()).toHaveTextContent(/관리자에게/);
    press('report-send');
    await settle(50);
    expect(sent).toEqual([]);
  });

  it('못 물었으면 보낼 수 없고, 다시 물을 수 있다', async () => {
    server.check = () => refuse(503, 'unavailable');
    await openCard();
    pick('spam');
    press('report-ask-again');
    await settle(50);
    press('report-send');
    await settle(50);
    expect([sent, checks.length]).toEqual([[], 2]);
    server.check = () => ok({nameHidden: false});
    press('report-ask-again');
    await settle(50);
    press('report-send');
    await settle(50);
    expect(sent).toHaveLength(1);
  });

  it('한 줄 칸은 「기타」에서만 서고, 다른 사유로 바꾸면 쓴 말도 가지 않는다', async () => {
    await openCard();
    for (const reason of ['harassment', 'sexual', 'spam', 'violence', 'privacy']) {
      pick(reason);
      expect([reason, gone('report-note')]).toEqual([reason, true]);
    }
    pick('other');
    fireEvent.changeText(by('report-note'), '자꾸 이래요');
    pick('spam');
    press('report-send');
    await settle(50);
    expect(sent).toEqual([{target: {kind: 'message', id: messageId(BAD)}, reason: 'spam'}]);
  });

  it('이름을 가리는 신고에는 「기타」에도 칸이 없고, 보낸 뒤 그렇다고 말한다', async () => {
    server.check = () => ok({nameHidden: true});
    server.send = () => outcome({nameHidden: true});
    server.kind = 'dm';
    await openCard();
    expect(oneLine('report-notice')).toBe('관리자에게 이 글만 보이고, 내 이름은 가려요. 그래도 짐작할 수 있어요');
    pick('other');
    expect(gone('report-note')).toBe(true);
    press('report-send');
    await settle(50);
    expect(by('report-sent').props.accessibilityLabel).toBe('신고했어요. 내 이름은 가렸어요');
  });

  it('관리자의 글이면 그 관리자를 뺀다고 말한다', async () => {
    server.members = roster.map(one => (one.id === LOUD ? {...one, role: 'admin' as const} : one));
    await openCard();
    expect(oneLine('report-notice')).toBe(`${MARK.name} 님을 뺀 관리자에게 이 글과 내 이름만 보여요. 본인에게는 알리지 않아요`);
  });

  it('볼 사람이 없으면 그렇다고 말하고 문의처를 준다. 그래도 내 화면에서는 가려진다', async () => {
    server.send = () => outcome({sent: false, operatorContactUrl: 'https://example.test/help'});
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
    await openCard();
    pick('spam');
    press('report-send');
    await settle(50);
    expect(by('report-not-sent').props.accessibilityLabel).toBe('보내지 못했어요. 이 신고를 볼 사람이 없어요. 내 화면에서는 가렸어요');
    // 「신고하기」를 두 번 누른 손이 그 자리에 선 단추로 앱 밖에 나가지 않는다.
    press('report-contact');
    expect(open).not.toHaveBeenCalled();
    await armed();
    press('report-contact');
    expect(open).toHaveBeenCalledWith('https://example.test/help');
    await closeMenu();
    expect(leaks()).toEqual([]);
  });

  it('하루 한도를 넘었으면 그렇다고 말하고 다시 보낼 수 없다. 글은 그대로다', async () => {
    server.send = () => refuse(429, 'report_limit_reached');
    await openCard();
    pick('spam');
    press('report-send');
    await settle(50);
    expect(oneLine('report-refusal')).toBe('오늘은 더 신고할 수 없어요. 내일 다시 신고해 주세요');
    press('report-send');
    await settle(50);
    expect(sent).toHaveLength(1);
    await closeMenu();
    expect(leaks()).toContain(MARK.body);
  });

  it('보내는 동안에는 두 번 나가지 않고, 바깥을 눌러도 닫히지 않는다', async () => {
    const answer = createDeferred<Response>();
    server.send = () => answer.promise;
    await openCard();
    pick('spam');
    press('report-send');
    await settle(50);
    press('report-send');
    press('sheet-backdrop');
    await settle(600);
    expect([sent.length, gone('report-card')]).toEqual([1, false]);
    await act(async () => answer.resolve(outcome()));
    await settle(50);
    expect(gone('report-sent')).toBe(false);
  });

  it('끊긴 채 누르면 바로 안 됐다고 한다. 이어진 뒤에 혼자 나가지 않는다', async () => {
    await openCard();
    pick('spam');
    onlineManager.setOnline(false);
    server.send = () => {
      throw new TypeError('Network request failed');
    };
    press('report-send');
    await settle(50);
    expect(by('report-refusal')).toHaveTextContent('신고하지 못했어요');
    server.send = () => outcome();
    act(() => onlineManager.setOnline(true));
    await settle(200);
    expect(sent).toHaveLength(1);
  });
});

describe('사람 신고', () => {
  function Info({id}: {id: string}) {
    const {directory} = useDirectory(WS);
    const peer = directory.members.find(one => one.id === id) ?? null;
    return peer === null ? null : (
      <ConversationInfoPage
        kind="dm" title={peer.displayName} directory={directory} items={[]} confirmingLeave={false} isPending={() => false} error={null} leave={{pending: false, error: null}}
        onRun={() => {}} onConfirmLeave={() => {}} onCancelLeave={() => {}} onClose={() => {}} peer={peer} status={null} nowMs={NOW}
      />
    );
  }
  async function openForm(id: string) {
    shell(<Info id={id} />);
    await settle(50);
    press('conversation-info-more');
    await settle(50);
    fireEvent.press(menuRow('conversation-info-report', 'conversation-info-more'));
    await settle(50);
  }

  it('프로필의 「더 보기」가 한 장으로 바뀌어 같은 차례로 묻고 보낸다. 가려지는 글이 없으니 가렸다고도 말하지 않는다', async () => {
    const asked = createDeferred<Response>();
    server.check = () => asked.promise;
    server.send = () => outcome({sent: false, operatorContactUrl: 'https://example.test/help'});
    await openForm(LOUD);
    pick('other');
    press('report-send');
    await settle(50);
    expect(sent).toEqual([]);
    await act(async () => asked.resolve(ok({nameHidden: false})));
    await settle(50);
    expect(oneLine('report-notice')).toBe(`관리자에게 이 사람의 이름과 사진과 내 이름만 보여요. ${MARK.name} 님에게는 알리지 않아요`);
    fireEvent.changeText(by('report-note'), '사진이 이상해요');
    press('report-send');
    await settle(50);
    expect(sent).toEqual([{target: {kind: 'member', id: LOUD}, reason: 'other', note: '사진이 이상해요'}]);
    expect(by('report-not-sent').props.accessibilityLabel).toBe('보내지 못했어요. 이 신고를 볼 사람이 없어요');
  });

  it('에이전트면 알리고 말고를 말하지 않는다', async () => {
    await openForm(BOT);
    expect(oneLine('report-notice')).toBe('관리자에게 이 에이전트의 이름과 사진과 내 이름만 보여요');
  });

  it('신고가 없는 옛 서버에서는 메뉴에 없다', async () => {
    server.mine = () => refuse(404, 'not_found');
    shell(<Info id={LOUD} />);
    await settle(50);
    if (!gone('conversation-info-more')) press('conversation-info-more');
    await settle(50);
    expect(gone('conversation-info-report')).toBe(true);
  });
});
