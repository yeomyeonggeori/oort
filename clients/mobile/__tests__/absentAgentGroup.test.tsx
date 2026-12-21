import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {myExternalAgentsOutsideChannel} from '@momo/core/features/hostedAgents/entry';
import type {Channel, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';

import {Composer} from '../src/features/conversation/Composer';
import * as policy from '../src/features/hostedAgents/queries';
import {__setNonSecretStore} from '../src/storage/kv';

// E-5a3 · ADR-0162 증보 14 EN1 ② (#7157): 폰 멘션 시트의 「이 채널에 없는 내 에이전트」 묶음.
// 화면 트랙 서버의 명부에는 아직 executionPlace가 없어 명부 목으로만 잰다(runtime-unverified).

const koFm = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const VIEWER = 'viewer-human';
const OTHER = 'other-human';
const CH = 'channel-product';

function member(over: Partial<RosterMember> & {handle: string}): RosterMember {
  return {
    id: `id-${over.handle}`,
    workspaceId: 'ws',
    kind: 'agent',
    status: 'active',
    displayName: over.displayName ?? over.handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as unknown as RosterMember;
}

const self = member({handle: 'me', kind: 'human', displayName: '나', id: VIEWER, role: 'member'} as never);
const external = {executionPlace: 'external_connection'} as Partial<RosterMember>;
const mine = member({handle: 'translate', displayName: '번역 비서', ownerHumanId: VIEWER, ...external});
const minePaused = member({handle: 'resting', displayName: '쉬는 비서', ownerHumanId: VIEWER, status: 'disabled', ...external} as never);
const othersAgent = member({handle: 'calendar', displayName: '일정 비서', ownerHumanId: OTHER, ...external});
const mineSeated = member({handle: 'seated', displayName: '앉은 비서', ownerHumanId: VIEWER, channelIds: [CH], ...external});
const teamAgent = member({handle: 'helper', displayName: '팀 도우미'});
const roster = [self, teamAgent, mine, minePaused, othersAgent, mineSeated];

const channel = (kind: Channel['kind']): Channel => ({id: CH, workspaceId: 'ws', kind, muted: false});

const store = new Map<string, string>();
const registration = jest.spyOn(policy, 'useRegistrationEnabled');
beforeEach(() => {
  registration.mockReturnValue(true);
  store.clear();
  __setNonSecretStore({
    getString: (k: string) => store.get(k),
    set: (k: string, v: string) => void store.set(k, String(v)),
    remove: (k: string) => store.delete(k),
  } as never);
});
afterEach(() => {
  cleanup();
  __setNonSecretStore(null);
});
afterAll(() => registration.mockRestore());

function composer(members: RosterMember[], props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  return render(
    <Composer recipient="place" channelLabel="제품" channel={channel('public')}
      directory={makeDirectory(members)} viewerHumanId={VIEWER} onSend={() => {}} {...props} />,
  );
}
function openSheet(text = '@') {
  fireEvent.changeText(screen.getByTestId('composer-input'), text);
}
const optionNames = () =>
  screen.queryAllByTestId('mention-option').map(row => String(row.props.accessibilityLabel).split(' ')[0]);

describe('E-5a3 — 이 채널에 없는 내 에이전트', () => {
  it('내 바깥 에이전트만 묶이고, 남의 것 · 이미 이 채널에 있는 것은 그대로 부를 수 있다', () => {
    composer(roster);
    openSheet();
    // 판정은 코어 하나다 — 화면 묶음과 코어 결과가 같은 사람들이다.
    expect(myExternalAgentsOutsideChannel(roster, VIEWER, CH).map(m => m.id)).toEqual([mine.id]);
    const group = within(screen.getByTestId('absent-agent-group'));
    expect(group.getByText(koFm('hostedAgents.entry.absentGroup'))).toBeTruthy();
    expect(koFm('hostedAgents.entry.absentGroup')).toBe('이 채널에 없는 내 에이전트');
    const rows = screen.getAllByTestId('absent-agent');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('번역 비서')).toBeTruthy();
    expect(within(rows[0]).getByText(koFm('hostedAgents.entry.absent'))).toBeTruthy();
    // 묶음의 줄은 멘션 후보가 아니다. 남의 것 · 앉은 것은 후보로 남는다.
    expect(optionNames()).toEqual(expect.arrayContaining(['팀', '일정', '앉은']));
    expect(optionNames()).not.toContain('번역');
    expect(optionNames()).not.toContain('쉬는');
  });

  it('묶음의 줄은 눌러도 멘션을 넣지 않고, 콜백이 없으면 단추 없이 덧말만 선다', () => {
    composer(roster);
    openSheet('글 @');
    const row = screen.getByTestId('absent-agent');
    expect(row.props.onPress).toBeUndefined();
    expect(row.props.accessibilityRole).toBeUndefined();
    expect(screen.queryByTestId('absent-agent-request')).toBeNull();
    expect(screen.queryByText(koFm('hostedAgents.entry.addToChannel'))).toBeNull();
    expect(screen.getByTestId('composer-input').props.value).toBe('글 @');
  });

  it('콜백이 있으면 「채널에 추가 요청」이 서고 그 에이전트로 부르며, 쓰던 글은 남는다', () => {
    const onRequest = jest.fn();
    composer(roster, {onRequestChannelAddition: onRequest});
    openSheet('글 @');
    const button = within(screen.getByTestId('absent-agent')).getByTestId('absent-agent-request');
    expect(within(button).getByText(koFm('hostedAgents.entry.addToChannel'))).toBeTruthy();
    fireEvent.press(button);
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(onRequest.mock.calls[0][0].id).toBe(mine.id);
    expect(screen.getByTestId('composer-input').props.value).toBe('글 @');
  });

  it('맨 아래 「내 에이전트 연결」 줄(#7024)은 묶음 뒤에 그대로 선다', () => {
    composer(roster);
    openSheet();
    const list = screen.getByTestId('mention-list');
    const ids: string[] = [];
    const walk = (node: {props?: {testID?: string}; children?: unknown[]}) => {
      if (node.props?.testID) ids.push(node.props.testID);
      for (const child of node.children ?? []) if (typeof child === 'object') walk(child as never);
    };
    walk(list as never);
    expect(ids.indexOf('absent-agent-group')).toBeGreaterThan(ids.lastIndexOf('mention-option'));
    expect(ids.indexOf('phone-entry')).toBeGreaterThan(ids.indexOf('absent-agent-group'));
  });

  it('검색어로 걸러지고, 묶음만 맞아도 시트가 열리며, 아무것도 안 맞으면 닫혀 있다', () => {
    composer(roster);
    openSheet('@trans');
    expect(screen.getAllByTestId('absent-agent')).toHaveLength(1);
    expect(screen.queryAllByTestId('mention-option')).toHaveLength(0);
    openSheet('@help');
    expect(screen.queryByTestId('absent-agent-group')).toBeNull();
    expect(optionNames()).toEqual(['팀']);
    openSheet('@zzz');
    expect(screen.queryByTestId('mention-list')).toBeNull();
  });

  it.each(['guest', undefined] as const)('역할 %s 에게는 묶음이 없고 그 에이전트는 예전처럼 후보다', role => {
    composer([{...self, role} as RosterMember, teamAgent, mine]);
    openSheet();
    expect(screen.queryByTestId('absent-agent-group')).toBeNull();
    expect(optionNames()).toContain('번역');
  });

  it.each([[[VIEWER, OTHER]], [[VIEWER, OTHER, 'third']]])('DM · 그룹 DM(%j)에서는 묶음이 없다', memberIds => {
    composer(roster, {channel: {...channel('dm'), memberIds}});
    openSheet();
    expect(screen.queryByTestId('absent-agent-group')).toBeNull();
  });
});
