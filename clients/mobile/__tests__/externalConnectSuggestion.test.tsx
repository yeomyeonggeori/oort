import {readFileSync} from 'node:fs';
import path from 'node:path';
import * as surfaces from '@momo/core/features/capabilities/serverSurfaces';
import {EXTERNAL_CONNECT_COMMAND_ID} from '@momo/core/features/commands/registry';
import {COMMAND_SUGGEST_PROP_KEY, externalConnectSuggestion} from '@momo/core/features/timeline/commandSuggest';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Message, RosterMember} from '@momo/core/lib/api';
import {cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ExternalConnectSuggestion} from '../src/features/conversation/ExternalConnectSuggestion';
import * as policy from '../src/features/hostedAgents/queries';

// 입구 덧장 E-5e — 폰의 코메토 카드. 부탁한 사람에게만 카드(누를 것 없음, 데스크탑에서 한다는 문장),
// 그 밖의 사람에게는 한 줄. 표면이 없거나 입구 판정이 「데스크탑에서」가 아니면 서지 않는다. 웹 ExternalConnectCard와 짝.

const koFm = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const flat = (node: {props: {style?: unknown}}) => StyleSheet.flatten(node.props.style as never) as Record<string, unknown>;

const ASKER = '11111111-1111-4111-8111-111111111111';
const OTHER = '11111111-1111-4111-8111-111111111112';
const AGENT = 'cccccccc-1111-4111-8111-cccccccccccc';

function person(id: string, kind: 'human' | 'agent', displayName: string, handle: string, role?: string): RosterMember {
  return {id, workspaceId: 'w', kind, status: 'active', displayName, handle, role, channelCount: 1, channelIds: [],
    capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember;
}

function directoryWith(askerRole = 'member', agentName = '도우미') {
  return makeDirectory([
    person(ASKER, 'human', '한지후', 'sj', askerRole),
    person(OTHER, 'human', '김하늘', 'sky', 'member'),
    person(AGENT, 'agent', agentName, 'helper'),
  ]);
}

function suggestionIn(directory: ReturnType<typeof makeDirectory>) {
  const message = {
    id: 'm1', channelId: 'c1', seq: 1, hlcTs: 0, hlcCount: 0, authorMemberId: AGENT, type: 'text',
    body: '연결은 카드에서 시작해요.', state: 'sent', createdAtMs: 0,
    props: {[COMMAND_SUGGEST_PROP_KEY]: {v: 1, command_id: EXTERNAL_CONNECT_COMMAND_ID, args: {}, for_member_id: ASKER}},
  } as unknown as Message;
  return externalConnectSuggestion(message, directory)!;
}

function show(viewer: string, askerRole = 'member', agentName?: string) {
  const directory = directoryWith(askerRole, agentName);
  return render(
    <ExternalConnectSuggestion suggestion={suggestionIn(directory)} directory={directory} authorMemberId={AGENT} viewerMemberId={viewer} />,
  );
}

const registration = jest.spyOn(policy, 'useRegistrationEnabled');
const surface = jest.spyOn(surfaces, 'isSurfaceProvided');
const realSurface = surfaces.isSurfaceProvided;

beforeEach(() => {
  registration.mockClear();
  registration.mockReturnValue(true);
  surface.mockImplementation(id => (id === 'hostedAgentPairing' ? true : realSurface(id)));
});
afterEach(cleanup);
afterAll(() => {
  registration.mockRestore();
  surface.mockRestore();
});

describe('E-5e 코메토 카드 (phone)', () => {
  it('부탁한 사람: 머리 · 이름 · 설명 · 데스크탑 문장, 누를 것은 없다', () => {
    show(ASKER);
    const card = screen.getByTestId('external-connect-card');
    expect(card).toBeTruthy();
    expect(screen.getByText('도우미가 제안했어요')).toBeTruthy();
    for (const key of ['channelTitle', 'cardDetail'] as const) {
      expect(screen.getByText(koFm(`hostedAgents.entry.${key}`))).toBeTruthy();
    }
    expect(screen.getByTestId('external-connect-reason').props.children)
      .toBe('연결은 데스크탑에서 해요. 데스크탑에서 이 카드를 열면 바로 시작할 수 있어요.');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('external-connect-line')).toBeNull();
    // 시안 E-5e: 머리 · 설명 · 문장 12/18, 이름 14/20.
    expect(flat(screen.getByText('도우미가 제안했어요'))).toMatchObject({fontSize: 12, lineHeight: 18});
    expect(flat(screen.getByText(koFm('hostedAgents.entry.channelTitle')))).toMatchObject({fontSize: 14, lineHeight: 20});
  });

  it('머리는 글쓴 에이전트의 지금 이름이다(이름을 바꾼 공간)', () => {
    show(ASKER, 'member', '별빛');
    expect(screen.getByText('별빛이 제안했어요')).toBeTruthy();
    expect(screen.queryByText(/코메토/)).toBeNull();
  });

  it('다른 사람: 카드 대신 한 줄, 조작 0', () => {
    show(OTHER);
    expect(screen.getByTestId('external-connect-line').props.children)
      .toBe('한지후에게 「바깥 에이전트 연결」 카드를 제안했어요');
    expect(screen.queryByTestId('external-connect-card')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(registration).not.toHaveBeenCalled();
  });

  it('보는 사람을 모르면 한 줄이다', () => {
    const directory = directoryWith();
    render(
      <ExternalConnectSuggestion suggestion={suggestionIn(directory)} directory={directory} authorMemberId={AGENT} viewerMemberId={undefined} />,
    );
    expect(screen.getByTestId('external-connect-line')).toBeTruthy();
    expect(screen.queryByTestId('external-connect-card')).toBeNull();
  });

  it('바깥 연결을 싣지 않는 서버 · 빌드면 누구에게도 서지 않는다', () => {
    surface.mockImplementation(id => (id === 'hostedAgentPairing' ? false : realSurface(id)));
    for (const viewer of [ASKER, OTHER]) {
      const view = show(viewer);
      expect(screen.queryByTestId('external-connect-card')).toBeNull();
      expect(screen.queryByTestId('external-connect-line')).toBeNull();
      view.unmount();
    }
  });

  it.each([
    ['등록 허용을 모름', undefined, 'member'],
    ['등록 꺼짐', false, 'member'],
    ['게스트', true, 'guest'],
  ] as const)('%s이면 부탁한 사람에게도 카드가 없다', (_label, enabled, role) => {
    registration.mockReturnValue(enabled);
    show(ASKER, role);
    expect(screen.queryByTestId('external-connect-card')).toBeNull();
    expect(screen.queryByTestId('external-connect-line')).toBeNull();
  });

  it('대화의 행이 이 카드를 코어 판독기 값으로 그린다', () => {
    const source = readFileSync(path.join(__dirname, '../src/features/conversation/MessageRow.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?<!:)\/\/.*$/gm, '');
    expect(source).toMatch(/externalConnectSuggestion\(message, directory\)/);
    expect(source).toMatch(/<ExternalConnectSuggestion\s+suggestion=\{externalConnect\}\s+directory=\{directory\}\s+authorMemberId=\{message\.authorMemberId\}\s+viewerMemberId=\{readerId\}/);
    // 읽는 사람은 답할 수 있는 자리면 그 사람, 아니면(폰의 시키기 시트) 넘겨받은 사람이다 (#8125).
    expect(source).toContain("const readerId = actions?.myMemberId ?? viewerMemberId;");
  });
});
