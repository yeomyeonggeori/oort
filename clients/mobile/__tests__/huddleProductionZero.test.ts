import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {fetchActiveHuddle, type Huddle, type Member, type RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import {readdirSync, readFileSync, statSync} from 'fs';
import path from 'path';
import React from 'react';

import {HuddleHost} from '../src/features/huddle/HuddleHost';
import {HuddleRecordRow} from '../src/features/huddle/HuddleRecordRow';
import {HuddleRoot} from '../src/features/huddle/HuddleRoot';
import {useHuddleCall, type HuddleCallValue} from '../src/features/huddle/huddleCallSession';
import {productionHuddleRuntime} from '../src/features/huddle/productionRuntime';
import {useHuddleHeaderSlot} from '../src/features/huddle/useHuddleHeaderSlot';
import {SessionProvider} from '../src/session/useSession';

// 1단계의 약속(#2768): 가짜 통화 런타임은 시험과 측정 표면만 쓰고, 제품 번들(`src/`)에는 통화 부품도 가짜도 들어가지 않는다.
// 실제 앱의 런타임은 `null`(「아직 연결되지 않음」)이라 허들 단추 · 띠 · 참가 단추가 하나도 서지 않는다.

const WS = 'ws-prod-zero';
const CH = 'cccccccc-0000-4000-8000-000000000099';
const ME_ID = 'aaaaaaaa-0000-4000-8000-000000000091';
const PEER_ID = 'aaaaaaaa-0000-4000-8000-000000000092';
const HUDDLE_ID = 'hhhhhhhh-0000-4000-8000-000000000099';

const ACTIVE_HUDDLE: Huddle = {
  id: HUDDLE_ID,
  workspaceId: WS,
  channelId: CH,
  startedBy: ME_ID,
  startedAtMs: Date.now() - 60_000,
  participants: [
    {memberId: ME_ID, displayName: '참가자1', joinedAtMs: 0},
    {memberId: PEER_ID, displayName: '참가자2', joinedAtMs: 0},
  ],
};

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchActiveHuddle: jest.fn(),
  startHuddle: jest.fn(),
  joinHuddle: jest.fn(),
  leaveHuddle: jest.fn(),
}));

jest.mock('../src/features/workspace/queries', () => {
  const {makeDirectory: buildDirectory} = jest.requireActual('@momo/core/features/workspace/directory');
  const directory = buildDirectory([
    {
      id: 'aaaaaaaa-0000-4000-8000-000000000091',
      workspaceId: 'ws-prod-zero',
      kind: 'human',
      status: 'active',
      displayName: '참가자1',
      handle: 'p1',
      channelCount: 0,
      channelIds: [],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    },
  ]);
  const groups = {channels: [], dms: []};
  return {
    ...jest.requireActual('../src/features/workspace/queries'),
    useChannels: () => ({groups, refetch: jest.fn()}),
    useDirectory: () => ({directory, isLoading: false, isError: false, error: null, refetch: jest.fn()}),
  };
});

const SRC = path.resolve(__dirname, '../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

/**
 * 파일 전체에서 정적 import/export(여러 줄 포함) · 부작용 import · 동적 `import(` · `require(` 의 모듈 경로를 뽑는다.
 * 주석에 파일 이름을 적어 둔 것은 건드리지 않고, 실제 모듈 가져오기만 잡는다.
 */
function importedSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const pattern =
    /\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
  for (const match of source.matchAll(pattern)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec !== undefined) specs.push(spec);
  }
  return specs;
}

const FAKE_OR_MEASURE = /(?:huddleFakeRuntime|(?:^|\/)measure(?:\/|$))/;
const LIVEKIT_PKG = /^(?:@livekit\/|livekit-client(?:\/|$))/;

describe('폰 허들 1단계의 제품 번들', () => {
  afterEach(cleanup);

  it('실제 런타임은 없다(null)', () => {
    expect(productionHuddleRuntime()).toBeNull();
  });

  it('src 어디도 가짜 런타임이나 measure/를 가져오지 않는다(여러 줄 import · 동적 import 포함)', () => {
    const offenders = sourceFiles(SRC).filter(file =>
      importedSpecifiers(readFileSync(file, 'utf8')).some(spec => FAKE_OR_MEASURE.test(spec)),
    );
    expect(offenders).toEqual([]);
  });

  it('src 어디도 통화 부품(@livekit/*)을 가져오지 않는다 — 네이티브 의존은 2단계 몫이다', () => {
    const offenders = sourceFiles(SRC).filter(file =>
      importedSpecifiers(readFileSync(file, 'utf8')).some(spec => LIVEKIT_PKG.test(spec)),
    );
    expect(offenders).toEqual([]);
  });

  it('package.json에 통화 부품이 없다(설치하지 않았다)', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).filter(name => /livekit/.test(name))).toEqual([]);
  });

  it('실제 연결 경로(HuddleRoot)에서는 서버에 허들이 서 있어도 띠 · 통화 화면 · 참가 단추 · 머리 자리가 0개다', async () => {
    (fetchActiveHuddle as jest.Mock).mockResolvedValue(ACTIVE_HUDDLE);
    const member = {
      id: ME_ID,
      workspaceId: WS,
      kind: 'human',
      status: 'active',
      displayName: '참가자1',
      handle: 'p1',
    } as Member;
    const directory = makeDirectory([
      {
        id: ME_ID,
        workspaceId: WS,
        kind: 'human',
        status: 'active',
        displayName: '참가자1',
        handle: 'p1',
        channelCount: 0,
        channelIds: [],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
      } as RosterMember,
    ]);
    const liveRecord = huddleRecordOf({
      type: 'system',
      state: 'sent',
      props: {
        kind: 'huddle',
        v: 1,
        huddle_id: HUDDLE_ID,
        state: 'live',
        started_by: ME_ID,
        started_at: '2026-12-06T01:00:00Z',
        ended_at: null,
        duration_s: null,
        participant_count: 1,
        participant_ids: [ME_ID],
      },
    })!;
    const box: {call: HuddleCallValue | null; slot: unknown} = {call: null, slot: 'unset'};
    function Probe() {
      box.call = useHuddleCall();
      box.slot = useHuddleHeaderSlot({channelId: CH, selfMemberId: ME_ID});
      return null;
    }

    const rootChildren = [
      React.createElement(Probe, {key: 'probe'}),
      React.createElement(HuddleHost, {
        key: 'host',
        openChannelId: null,
        selfMemberId: ME_ID,
        directory,
        onOpenChannel: jest.fn(),
      }),
      React.createElement(HuddleRecordRow, {
        key: 'record',
        record: liveRecord,
        channelId: CH,
        directory,
      }),
    ];
    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}});
    try {
      render(
        React.createElement(QueryClientProvider, {
          client: queryClient,
          children: React.createElement(SessionProvider, {
            member,
            children: React.createElement(HuddleRoot, {children: rootChildren}),
          }),
        }),
      );
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(box.call?.available).toBe(false);
      expect(box.slot).toBeUndefined();
      await act(async () => {
        await box.call?.startOrJoin(CH, ACTIVE_HUDDLE);
      });
      expect(box.call?.call).toBeNull();
      expect(screen.queryByTestId('huddle-band')).toBeNull();
      expect(screen.queryByTestId('huddle-call-screen')).toBeNull();
      expect(screen.queryByTestId('huddle-record-join')).toBeNull();
      expect(screen.getByTestId('huddle-record-live')).toBeTruthy();
    } finally {
      queryClient.clear();
    }
  });
});
