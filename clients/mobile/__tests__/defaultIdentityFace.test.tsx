import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {THREAD_FACE_SIZE} from '@momo/core/features/timeline/threadSummary';
import {AVATAR_SIZE} from '@momo/core/features/workspace/avatar';
import {act, cleanup, fireEvent, render, within} from './fixtures/darkWorld';
import React from 'react';

import {Avatar, BADGE_SET_MAX} from '../src/features/conversation/Avatar';
import {CONV} from '../src/features/conversation/convDesign';
import {MessageRow} from '../src/features/conversation/MessageRow';
import {PROFILE_FACE} from '../src/features/profile/ProfileFace';
import {HOME} from '../src/screens/SidebarScreen';
import {__setNonSecretStore} from '../src/storage/kv';
import {__resetServerBaseCache} from '../src/storage/serverBase';

// =============================================================================
// #6826 (ADR-0201 증보 2026-12-10 KM14) — 폰의 기본 신원(코메토) 얼굴.
// 자리마다의 **실제 한 변**(앱의 크기 상수)으로 배지와 작은 마크가 갈린다. 32 미만 자리에 배지 래스터가 서면 빨갛다.
// =============================================================================

const KOMETTO = 'aaaaaaaa-1111-4111-8111-0000000006a1';
const LEO = 'aaaaaaaa-1111-4111-8111-0000000006a2';
const OWNER = '11111111-1111-4111-8111-111111111111';
const HIDDEN = {includeHiddenElements: true} as const;
const BADGE_SMALL = require('../src/design/brand/kometto-badge.png');
const BADGE_LARGE = require('../src/design/brand/kometto-faces/idle.png');

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws',
    kind: 'agent',
    status: 'active',
    displayName: '코메토',
    handle: 'kometto',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const directory = (over: Partial<RosterMember> = {}) =>
  makeDirectory([
    member({id: OWNER, kind: 'human', displayName: '김도현', handle: 'dohyeon'}),
    member({id: KOMETTO, defaultIdentity: true, ownerHumanId: OWNER, ...over}),
    member({id: LEO, displayName: '레오', handle: 'leo'}),
  ]);

beforeEach(() => {
  const map = new Map<string, string>();
  __setNonSecretStore({
    getString: (key: string) => map.get(key),
    set: (key: string, value: string) => void map.set(key, String(value)),
    remove: (key: string) => map.delete(key),
  });
  __resetServerBaseCache();
});

afterEach(() => {
  cleanup();
  __setNonSecretStore(null);
  __resetServerBaseCache();
});

function faceAt(size: number, dir = directory(), id = KOMETTO) {
  const view = render(<Avatar directory={dir} memberId={id} size={size} />);
  const badge = view.queryByTestId('avatar-default-identity-badge', HIDDEN);
  const mark = view.queryByTestId('avatar-default-identity-mark', HIDDEN);
  return {view, badge, mark};
}

describe('기본 신원의 얼굴 — 자리의 실제 한 변으로', () => {
  it('32 미만 자리(스레드 얼굴 22 · 사이드바 줄 28)는 작은 마크, 배지 래스터 0', () => {
    for (const size of [THREAD_FACE_SIZE.phone, HOME.rowFace]) {
      const {view, badge, mark} = faceAt(size);
      expect(size).toBeLessThan(32);
      expect(badge).toBeNull();
      expect(mark).not.toBeNull();
      view.unmount();
    }
  });

  it('32 이상 자리(기본 32 · 대화 줄 40 · 카드 36 · 내 얼굴 42)는 배지, 44 이하는 배지 세트를 늘이지 않고 싣는다', () => {
    for (const size of [AVATAR_SIZE, CONV.avatar, HOME.cardFace, HOME.selfFace]) {
      const {view, badge, mark} = faceAt(size);
      expect(size).toBeGreaterThanOrEqual(32);
      expect(size).toBeLessThanOrEqual(BADGE_SET_MAX);
      expect(mark).toBeNull();
      expect(badge?.props.source).toBe(BADGE_SMALL);
      expect(badge?.props.resizeMode).toBe('contain');
      view.unmount();
    }
  });

  it('프로필 시트의 큰 얼굴(112)은 같은 그림의 600px 판 — 132px 세트를 키우지 않는다', () => {
    const {badge} = faceAt(PROFILE_FACE);
    expect(badge?.props.source).toBe(BADGE_LARGE);
  });

  it('틀은 에이전트의 둥근 사각 그대로이고, 다른 에이전트는 이니셜 그대로다', () => {
    const {view} = faceAt(CONV.avatar);
    expect(view.getByTestId('avatar-agent', HIDDEN)).toBeTruthy();
    view.unmount();
    const other = faceAt(CONV.avatar, directory(), LEO);
    expect(other.badge).toBeNull();
    expect(other.mark).toBeNull();
    expect(other.view.getByTestId('avatar-initial', HIDDEN).props.children).toBe('레');
  });

  it('잠든 때와 깨어난 때 같은 그림', () => {
    const asleep = faceAt(CONV.avatar, directory({asleep: true}));
    const awake = faceAt(CONV.avatar, directory({asleep: false}));
    expect(asleep.badge?.props.source).toBe(awake.badge?.props.source);
  });

  it('배지가 못 뜨면 같은 상자에 지금의 이니셜', () => {
    const {view, badge} = faceAt(CONV.avatar);
    act(() => {
      fireEvent(badge!, 'error');
    });
    expect(view.queryByTestId('avatar-default-identity-badge', HIDDEN)).toBeNull();
    expect(view.getByTestId('avatar-initial', HIDDEN).props.children).toBe('코');
  });

  it('관리자가 올린 사진이 있으면 사진이 먼저다', () => {
    const {badge, mark, view} = faceAt(
      CONV.avatar,
      directory({avatarUrl: '/v1/media/avatars/k.png'}),
    );
    expect(badge).toBeNull();
    expect(mark).toBeNull();
    // 서버를 아직 고르지 않은 기기라 사진 주소를 못 만든다 — 지금 규칙대로 이니셜(배지가 대신 서지 않는다).
    expect(view.getByTestId('avatar-initial', HIDDEN)).toBeTruthy();
  });
});

describe('대화 줄의 이름은 서버가 준 이름 · 핸들을 지금 규칙대로 — 코메토만의 예외 0', () => {
  // 폰의 지금 규칙(`memberNameParts`): 이름이 겹칠 때만 핸들을 붙인다. 그래서 겹치지 않으면 「코메토」, 겹치면 「코메토 @kometto」다.
  it('폰 대화 줄', () => {
    const message: Message = {
      id: 'msg-1',
      channelId: 'ch',
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: KOMETTO,
      type: 'text',
      body: '안녕하세요.',
      state: 'sent',
      createdAtMs: 1_700_000_000_000,
    };
    const view = render(
      <MessageRow message={message} startsGroup directory={directory()} chips={[]} nowMs={1_700_000_000_000} />,
    );
    const row = within(view.getByTestId('message-row'));
    expect(row.getByText('코메토', HIDDEN)).toBeTruthy();
    expect(row.queryByText('@kometto', HIDDEN)).toBeNull();
    // 대화 줄 얼굴(40)은 배지.
    expect(row.getByTestId('avatar-default-identity-badge', HIDDEN)).toBeTruthy();
    view.unmount();

    // 같은 이름의 멤버가 있으면 지금 규칙대로 핸들이 붙는다 — 「코메토 @kometto」.
    const twin = makeDirectory([
      ...directory().members,
      member({id: 'aaaaaaaa-1111-4111-8111-0000000006a3', kind: 'human', displayName: '코메토', handle: 'kometo-fan'}),
    ]);
    const twinView = render(
      <MessageRow message={message} startsGroup directory={twin} chips={[]} nowMs={1_700_000_000_000} />,
    );
    const twinRow = within(twinView.getByTestId('message-row'));
    expect(twinRow.getByText('코메토', HIDDEN)).toBeTruthy();
    expect(twinRow.getByText('@kometto', HIDDEN)).toBeTruthy();
  });
});
