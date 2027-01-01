import type {AgentRunProgress} from '@momo/core/lib/api';
import type {MemoryProposal, MemoryReceipt} from '@momo/core/features/memory/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {RequestThinkingLine} from '../src/features/agents/RequestThinkingLine';
import {MemoryProposalCards} from '../src/features/memory/MemoryProposalCard';
import {MemoryReceiptChip} from '../src/features/memory/MemoryReceiptChip';
import {flat} from './testkit';

// =============================================================================
// #6413 — 내 글에 딸린 것 가운데 jest 가 한 줄로 세울 수 있는 셋(「일의 상태」 줄 · 기억 영수증 · 제안 카드)의 `end` 계약.
//
// `end`(폭 상한)가 있으면 그 부품 자신의 상자가 오른쪽 끝에 서고, 없으면(남의 글 · 줄로 보기) 예전 스타일 그대로다. 내용 폭 상자 안에서
// 폭 0 이 되는 결함의 원인은 안쪽 `flex: 1`(basis 0)이다 — jest 는 Yoga 를 돌리지 않아 pt 를 못 재므로 **그 원인이 없는지**를 스타일로
// 재고, 실제 폭은 시뮬레이터 캡처가 잰다. 감싸는 빈 상자가 없다는 것(null 이면 아무것도 안 그린다)도 여기서 잰다.
// =============================================================================

const WS = '00000000-0000-7000-8000-000000000001';
const AGENT = '00000000-0000-7000-8000-000000000301';
const CH = '00000000-0000-7000-8000-000000000201';
const RUN = '0199aa11-2222-7000-8000-0000000000c1';
const END = 230;

const mockFetchEvents = jest.fn();
const mockReceipt = jest.fn<Promise<MemoryReceipt>, [string, string]>();
const mockProposals = jest.fn<Promise<MemoryProposal[]>, [string, string, Record<string, unknown>]>();

jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({
    workspaceId: '00000000-0000-7000-8000-000000000001',
    member: {id: '00000000-0000-7000-8000-000000000101'},
  }),
}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchAgentRunEvents: (ws: string, run: string, options?: unknown) => mockFetchEvents(ws, run, options),
}));
jest.mock('@momo/core/features/memory/api', () => ({
  getRunMemoryReceipt: (ws: string, run: string) => mockReceipt(ws, run),
  listMemoryProposals: (ws: string, ch: string, options: Record<string, unknown>) => mockProposals(ws, ch, options),
  acceptMemoryProposal: async () => {
    throw new Error('not used');
  },
  rejectMemoryProposal: async () => {
    throw new Error('not used');
  },
}));

const directory = makeDirectory([
  {
    id: AGENT,
    workspaceId: WS,
    kind: 'agent',
    status: 'active',
    displayName: '달무리봇',
    handle: 'dalmuri',
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  },
]);

let client: QueryClient | null = null;
afterEach(() => {
  cleanup();
  client?.clear();
  client = null;
  mockFetchEvents.mockReset();
  mockReceipt.mockReset();
  mockProposals.mockReset();
});

function withClient(node: React.ReactElement) {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false}}});
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

const MIN = 60_000;
function agentRun(finishedRun: boolean): AgentRunProgress {
  const t = Date.now();
  return {
    id: RUN,
    channelId: CH,
    agentMemberId: AGENT,
    triggerMessageId: '00000000-0000-7000-8000-0000000a0001',
    triggerSummary: '리포트 정리해 줘',
    status: finishedRun ? 'succeeded' : 'running',
    phase: finishedRun ? 'succeeded' : 'running',
    leaseState: finishedRun ? 'none' : 'live',
    stepCount: 3,
    ahead: [],
    createdAtMs: t - 20 * MIN,
    claimedAtMs: t - 20 * MIN,
    startedAtMs: t - 20 * MIN,
    ...(finishedRun ? {finishedAtMs: t - 7 * MIN} : {}),
    lastEventAtMs: t - 7 * MIN,
    updatedAtMs: t - 7 * MIN,
  } as AgentRunProgress;
}

const grows = (style: Record<string, any>) => style.flex !== undefined && style.flex > 0;

describe('「일의 상태」 줄 — end', () => {
  beforeEach(() => {
    mockFetchEvents.mockResolvedValue(
      jest.requireActual('@momo/core/lib/api').agentRunLedgerFromWire({runId: RUN, events: [], activityTally: [{kind: 'read', completed: 1, failed: 0}], toolTally: []}),
    );
  });
  const slot = () => flat(screen.getByTestId('request-thinking-slot').props.style);

  it('일하는 줄: end 면 줄이 오른쪽 끝 · 상한 안이고 글자가 flex: 1 이 아니다. end 가 없으면 예전 그대로', () => {
    const mine = withClient(<RequestThinkingLine progress={agentRun(false)} directory={directory} nowMs={Date.now()} end={END} />);
    const text = () => flat(screen.getByText(/달무리봇 · /).props.style);
    expect(slot().alignSelf).toBe('flex-end');
    expect(slot().maxWidth).toBe(END);
    expect(grows(text())).toBe(false);
    expect(text().flexShrink).toBe(1);
    mine.unmount();
    withClient(<RequestThinkingLine progress={agentRun(false)} directory={directory} nowMs={Date.now()} />);
    expect(slot().alignSelf).toBeUndefined();
    expect(slot().maxWidth).toBeUndefined();
    expect(text().flex).toBe(1);
  });

  it('끝난 줄(요약 칩): end 면 칩 줄이 flex: 1 이 아니고 몸은 줄어들 수 있다. end 가 없으면 예전 그대로', async () => {
    const mine = withClient(<RequestThinkingLine progress={agentRun(true)} directory={directory} nowMs={Date.now()} end={END} />);
    await waitFor(() => expect(screen.getByTestId('request-thinking-chip-body')).toBeTruthy());
    const line = () => {
      for (let at: any = screen.getByTestId('request-thinking-chip-body').parent; at; at = at.parent) {
        const style = flat(at.props?.style);
        if (style.alignItems === 'baseline') return style;
      }
      throw new Error('chipLine not found');
    };
    expect(grows(line())).toBe(false);
    expect(line().flexShrink).toBe(1);
    mine.unmount();
    withClient(<RequestThinkingLine progress={agentRun(true)} directory={directory} nowMs={Date.now()} />);
    await waitFor(() => expect(screen.getByTestId('request-thinking-chip-body')).toBeTruthy());
    expect(line().flex).toBe(1);
  });
});

describe('기억 영수증 칩 — end', () => {
  const receipt = {
    runId: RUN,
    channelId: CH,
    servedCount: 2,
    digestIds: ['d-1'],
    digests: [],
    budgetChars: 6000,
    usedChars: 900,
    createdAtMs: 1,
  } as unknown as MemoryReceipt;

  it('end 면 칩 자신이 오른쪽 끝 · 상한 안(감싸는 상자 없음 — hitSlop 이 잘리지 않는다), 없으면 왼쪽 그대로', async () => {
    mockReceipt.mockResolvedValue(receipt);
    const mine = withClient(<MemoryReceiptChip workspaceId={WS} runId={RUN} end={END} />);
    await waitFor(() => expect(screen.getByTestId('memory-receipt-chip')).toBeTruthy());
    const chip = () => flat(screen.getByTestId('memory-receipt-chip').props.style);
    expect(chip().alignSelf).toBe('flex-end');
    expect(chip().maxWidth).toBe(END);
    expect(screen.getByTestId('memory-receipt-chip').parent!.parent!.props.testID).not.toBe('message-end-box');
    mine.unmount();
    withClient(<MemoryReceiptChip workspaceId={WS} runId={RUN} />);
    await waitFor(() => expect(screen.getByTestId('memory-receipt-chip')).toBeTruthy());
    expect(chip().alignSelf).toBe('flex-start');
    expect(chip().maxWidth).toBeUndefined();
  });

  it('영수증이 없으면 end 여도 아무것도 그리지 않는다 — 줄 사이 틈을 먹는 빈 상자가 없다', async () => {
    mockReceipt.mockResolvedValue({...receipt, servedCount: 0, digests: [], digestIds: []});
    const view = withClient(<MemoryReceiptChip workspaceId={WS} runId={RUN} end={END} />);
    await waitFor(() => expect(mockReceipt).toHaveBeenCalled());
    await waitFor(() => expect(view.toJSON()).toBeNull());
  });
});

describe('제안 카드 묶음 — end', () => {
  const proposal = {
    id: 'p-1',
    channelId: CH,
    runId: RUN,
    agentMemberId: AGENT,
    requesterMemberId: AGENT,
    kind: 'decision',
    status: 'pending',
    text: '배포는 매주 금요일 오후에 해요.',
    evidenceMessageIds: [],
    evidence: [],
    callerIsRequester: false,
    createdAtMs: Date.now() - 1000,
    expiresAtMs: Date.now() + 86_400_000,
  } as unknown as MemoryProposal;
  const cards = (end?: number) => (
    <MemoryProposalCards workspaceId={WS} channelId={CH} runId={RUN} directory={directory} role="member" end={end} />
  );

  it('end 면 묶음이 오른쪽 끝에서 상한 폭을 다 쓰고(안쪽 단추가 flex: 1 이라 확정 폭이 필요), 없으면 예전 그대로', async () => {
    mockProposals.mockResolvedValue([proposal]);
    const mine = withClient(cards(END));
    await waitFor(() => expect(screen.getByTestId('memory-proposals')).toBeTruthy());
    const stack = () => flat(screen.getByTestId('memory-proposals').props.style);
    expect(stack().alignSelf).toBe('flex-end');
    expect(stack().width).toBe(END);
    mine.unmount();
    withClient(cards());
    await waitFor(() => expect(screen.getByTestId('memory-proposals')).toBeTruthy());
    expect(stack().alignSelf).toBeUndefined();
    expect(stack().width).toBeUndefined();
  });

  it('제안이 없으면 end 여도 아무것도 그리지 않는다', async () => {
    mockProposals.mockResolvedValue([]);
    const view = withClient(cards(END));
    await waitFor(() => expect(mockProposals).toHaveBeenCalled());
    await waitFor(() => expect(view.toJSON()).toBeNull());
  });
});
