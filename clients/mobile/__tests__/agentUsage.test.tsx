import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
const ko = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
import React from 'react';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {AccessibilityInfo, StyleSheet} from 'react-native';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import {
  AGENT_USAGE_COPY as COPY, fetchAgentUsage, saveSubscriptionFee,
  type AgentUsageResponse,
} from '@momo/core/features/settings/agentUsage';
import {formatMicroUsd} from '@momo/core/features/timeline/agentCardModel';
import {AgentMonthlyReport, AgentUsageStatus} from '../src/features/agents/AgentUsage';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {SAFE_GUTTER} from '../src/design/tokens';
import {leftEdge} from './fixtures/leftInset';
import {sweepHangulWord} from './fixtures/hangulWord';

jest.mock('@momo/core/features/settings/agentUsage', () => ({
  ...jest.requireActual('@momo/core/features/settings/agentUsage'),
  fetchAgentUsage: jest.fn(), saveSubscriptionFee: jest.fn(),
}));
jest.mock('../src/session/useSession', () => ({useSession: () => ({workspaceId: 'w'})}));
jest.mock('../src/features/workspace/queries', () => ({useDirectory: () => ({directory: jest.requireActual('@momo/core/features/workspace/directory').makeDirectory([
  {id: 'a', displayName: '기록 도우미', handle: 'scribe', kind: 'agent', callableBy: 'everyone'} as never,
])})}));

const metrics = {runs: 1, reportedRuns: 1, promptTokens: 1000, completionTokens: 20, cachedTokens: 0,
  costMicroUsd: 1000000, unpricedRuns: 0, unpricedModels: [], estimatedRuns: 1, source: 'self_reported' as const};
function data(admin = false): AgentUsageResponse {
  return {range: {from: '2026-10-01T00:00:00Z', to: '2026-10-30T00:00:00Z', bucket: 'day'},
    agents: [{...metrics, agentMemberId: 'a'}],
    totals: {mine: metrics, shared: metrics, ...(admin ? {workspace: metrics} : {})}, hiddenPersonalAgents: 3};
}
let client: QueryClient;
function mount(profile = false) {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  return render(<QueryClientProvider client={client}>{profile ? <AgentUsageStatus agentId="A" /> : <AgentMonthlyReport workspaceId="w" />}</QueryClientProvider>);
}
afterEach(() => {cleanup(); client?.clear(); jest.resetAllMocks();});

it('renders the monthly note, hidden count, and reload buttons without Hangul in English', async () => {
  jest.mocked(AccessibilityInfo.isReduceMotionEnabled).mockResolvedValue(false);
  jest.mocked(fetchAgentUsage).mockRejectedValueOnce(new Error('unavailable'));
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  render(<MobileLocaleProvider createController={() => createMobileLocaleController({
    port: {readPreference: () => 'en-US', writePreference: () => {}, readDevice: () => ({languages: ['en-US']})},
    initializeIntl: () => {},
  })}>
    <QueryClientProvider client={client}><AgentMonthlyReport workspaceId="w" /><AgentUsageStatus /></QueryClientProvider>
  </MobileLocaleProvider>);
  const error = await screen.findByTestId('agent-monthly-report-state');
  await within(error).findByText('Couldn’t load this month’s usage. Check your connection and reload.');
  const buttons = screen.getAllByRole('button');
  expect(buttons).toHaveLength(2);
  const reloads = buttons.map(button => button.props.accessibilityLabel);
  jest.mocked(fetchAgentUsage).mockResolvedValue({...data(), agents: [], hiddenPersonalAgents: 1_234});
  fireEvent.press(within(error).getByRole('button'));
  const report = await screen.findByTestId('agent-monthly-report');
  const note = within(report).getByText(/^UTC/).props.children;
  const counts = screen.getAllByText(/1,234/).map(node => node.props.children);
  expect(counts).toHaveLength(2);
  expect([...reloads, within(report).getByRole('button').props.accessibilityLabel, note, ...counts]
    .join(' ').match(/\p{Script=Hangul}/gu) ?? []).toHaveLength(0);
});

it('reads the same response and renders shared profile words without truncating the cost line', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data()); mount(true);
  await waitFor(() => expect(screen.getByTestId('agent-usage-status')).toHaveTextContent(/자기 보고.*추정/));
  expect(screen.getByTestId('agent-usage-status').props.numberOfLines).toBeUndefined();
  expect(screen.getByTestId('agent-usage-status')).not.toHaveTextContent('정확');
});
it('shows errors with retry, then an empty report; members see a count without workspace totals or fee inputs', async () => {
  jest.mocked(fetchAgentUsage).mockRejectedValueOnce(new Error('unavailable')); mount();
  await screen.findByText('이번 달 사용량을 불러오지 못했어요. 연결을 확인하고 다시 불러와 주세요.');
  jest.mocked(fetchAgentUsage).mockResolvedValue({...data(), agents: []});
  fireEvent.press(screen.getByRole('button', {name: '다시 불러오기'}));
  await screen.findByText('이번 달에 기록된 작업이 없어요.');
  expect(screen.getByText('숨겨진 개인 에이전트 3개')).toBeTruthy();
  expect(screen.queryByText(/워크스페이스 전체/)).toBeNull();
  expect(screen.queryByLabelText(COPY.subscription)).toBeNull();
});
it('lets admins set a shared fee, keeps a refused draft, and clears with null', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data(true)); mount();
  const input = await screen.findByLabelText(COPY.subscription);
  fireEvent.changeText(input, '20.000001');
  jest.mocked(saveSubscriptionFee).mockRejectedValueOnce(new Error('403'));
  fireEvent.press(screen.getByRole('button', {name: '구독 정액 저장'}));
  await screen.findByText(COPY.saveError);
  expect(input.props.value).toBe('20.000001');
  expect(saveSubscriptionFee).toHaveBeenLastCalledWith('w', 'a', 20000001);
  jest.mocked(saveSubscriptionFee).mockResolvedValue({agentMemberId: 'a', subscriptionFee: null});
  fireEvent.changeText(input, '');
  fireEvent.press(screen.getByRole('button', {name: '구독 정액 저장'}));
  await waitFor(() => expect(saveSubscriptionFee).toHaveBeenLastCalledWith('w', 'a', null));
  await screen.findByText(COPY.saved);
});
// #5132(#5099 후속): 저장하는 동안 정액 칸은 `editable={!saving}` 으로 잠기는데 알약이 평소 모양 그대로였다. 호출하는 쪽은 그대로
// (`SubscriptionEditor` 무변경)이고 `InputPill` 이 잠김을 그린다 - 값은 부품 시험(`sheetKit` 「입력 알약」)이 잠긴 행과의 등식으로 재고,
// 여기서는 **실제 저장하는 동안**에 그 길이 닿는지와 저장이 끝나면(여기서는 거절) 칸이 도로 살아나는지를 잰다.
it('dims the fee input and says it is disabled only while saving - it comes back alive when the save fails', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data(true)); mount();
  const input = await screen.findByLabelText(COPY.subscription);
  const dimmed = () => flat(screen.getByTestId('subscription-a-pill')).opacity;
  // 대조: 저장 전의 같은 칸은 흐리지 않고 잠겼다고 말하지 않는다(아래가 알약의 평소 모양에서 온 값이 아니라는 증거).
  expect(dimmed()).toBeUndefined();
  expect(input.props.accessibilityState).toBeUndefined();
  let refuse: (error: Error) => void = () => {};
  jest.mocked(saveSubscriptionFee).mockReturnValueOnce(new Promise((_, reject) => {refuse = reject;}));
  fireEvent.changeText(input, '20');
  fireEvent.press(screen.getByRole('button', {name: '구독 정액 저장'}));
  await waitFor(() => expect(dimmed()).toBeLessThan(1));
  expect(input.props.accessibilityState).toMatchObject({disabled: true});
  await act(async () => {refuse(new Error('403'));});
  await screen.findByText(COPY.saveError);
  expect(dimmed()).toBeUndefined();
  expect(input.props.accessibilityState).toBeUndefined();
  expect(input.props.value).toBe('20');
});

// #4912: 설정 안쪽 장(`SubPage`)의 스크롤은 가로 여백을 주지 않는다. 장마다 제 가터(`SAFE_GUTTER`)를 지는데
// (`ThemePage` 의 `themePage`), 월 보고만 지지 않아 안내·기간·「다시 불러오기」·정액 입력·「저장」이 화면
// 가장자리(x=0)에 붙었다. 레이아웃은 JS 렌더러에 없으므로 「그 다섯이 가터를 문 한 그릇 안에 있다」로 잰다.
const flat = (node: {props: {style?: unknown}}) =>
  (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;

it('puts the loaded report, its note, range, refresh, fee input and save inside one SAFE_GUTTER container', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data(true)); mount();
  const report = await screen.findByTestId('agent-monthly-report');
  expect(flat(report).paddingHorizontal).toBe(SAFE_GUTTER);
  const inside = within(report);
  expect(inside.getByText('UTC 기준 한 달 사용량이에요. 비용은 토큰과 등록된 가격으로 계산한 값이라 AI 서비스 청구서와 다를 수 있어요. 구독료는 더하지 않아요.')).toBeTruthy();
  expect(inside.getByText('2026-10-01 ~ 2026-10-30 (UTC)')).toBeTruthy();
  expect(inside.getByRole('button', {name: '다시 불러오기'})).toBeTruthy();
  expect(inside.getByLabelText(COPY.subscription)).toBeTruthy();
  expect(inside.getByRole('button', {name: '구독 정액 저장'})).toBeTruthy();
});
it('keeps the same gutter while the report is still loading', () => {
  jest.mocked(fetchAgentUsage).mockReturnValue(new Promise(() => {}));
  mount();
  const state = screen.getByTestId('agent-monthly-report-state');
  expect(flat(state).paddingHorizontal).toBe(SAFE_GUTTER);
  expect(within(state).getByText('이번 달 사용량을 불러오고 있어요.')).toBeTruthy();
});
it('keeps the same gutter when the report failed, retry button included', async () => {
  jest.mocked(fetchAgentUsage).mockRejectedValue(new Error('unavailable')); mount();
  await screen.findByText('이번 달 사용량을 불러오지 못했어요. 연결을 확인하고 다시 불러와 주세요.');
  const state = screen.getByTestId('agent-monthly-report-state');
  expect(flat(state).paddingHorizontal).toBe(SAFE_GUTTER);
  expect(within(state).getByRole('button', {name: '다시 불러오기'})).toBeTruthy();
});
// #4912 2차(디자인 검수 H2): 에이전트 프로필·목록에는 가로 여백을 주는 그릇이 없다(`Screen` 은 0, 상세의 스크롤은 아래
// 여백뿐 - 두 화면에서 직접 재는 시험은 `agentUsageHosts.test.tsx`). 그래서 가터는 `AgentUsageStatus` 가 스스로 진다.
// 첫 판은 「그 화면이 가터를 준다」고 적고 이 자리를 비워 두었고, 프로필의 비용 줄이 화면 왼쪽 끝(x≈1)에 붙었다.
// 재는 값은 조상 전체의 가로 여백 합이다(`leftEdge`): 가터가 비면 0, 부품과 호스트가 둘 다 지면 32 가 되어 둘 다 빨갛다.
function mountList() {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  return render(<QueryClientProvider client={client}><AgentUsageStatus /></QueryClientProvider>);
}

it('starts the profile usage line one SAFE_GUTTER in from the screen edge, once', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data()); mount(true);
  await waitFor(() => expect(screen.getByTestId('agent-usage-status')).toHaveTextContent(/자기 보고/));
  expect(leftEdge(screen.getByTestId('agent-usage-status'))).toBe(SAFE_GUTTER);
});
it('starts the list status line one SAFE_GUTTER in while loading', async () => {
  jest.mocked(fetchAgentUsage).mockReturnValue(new Promise(() => {}));
  mountList();
  expect(leftEdge(await screen.findByText('이번 달 사용량을 불러오고 있어요.'))).toBe(SAFE_GUTTER);
});
it('starts the list status line - and its retry button - one SAFE_GUTTER in when the read failed', async () => {
  jest.mocked(fetchAgentUsage).mockRejectedValue(new Error('unavailable'));
  mountList();
  expect(leftEdge(await screen.findByText('이번 달 사용량을 불러오지 못했어요. 연결을 확인하고 다시 불러와 주세요.'))).toBe(SAFE_GUTTER);
  // 「다시 불러오기」도 같은 가터 안에서 시작한다(줄만 들이고 단추는 가장자리에 두면 한 덩어리가 두 x 에서 시작한다).
  expect(leftEdge(screen.getByRole('button', {name: '다시 불러오기'}))).toBe(SAFE_GUTTER);
});
it('starts the hidden-personal-agents sentence one SAFE_GUTTER in', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data());
  mountList();
  expect(leftEdge(await screen.findByText('숨겨진 개인 에이전트 3개'))).toBe(SAFE_GUTTER);
});
it('keeps the fee editor inside the report on the report gutter alone - the editor must not add a second layer', async () => {
  // `SubscriptionEditor` 는 `group` 을 쓰고 `report` 안에 있다. `group` 이 가터를 지면 정액 칸이 32 가 된다.
  // (`status` 를 `group` 에서 떼어 낸 이유가 이것이고, 그 둘을 다시 합치면 여기서 빨개진다.)
  // 입력 칸은 알약(`InputPill`)의 상자를 잰다: 알약은 제 안쪽 padding(16)으로 글자를 밀므로 그 안의 `TextInput` 은 32 에서 시작한다.
  jest.mocked(fetchAgentUsage).mockResolvedValue(data(true)); mount();
  await screen.findByLabelText(COPY.subscription);
  expect(leftEdge(screen.getByTestId('subscription-a-pill'))).toBe(SAFE_GUTTER);
  expect(leftEdge(screen.getByRole('button', {name: '구독 정액 저장'}))).toBe(SAFE_GUTTER);
  expect(leftEdge(screen.getByText('비워서 저장하면 정액을 지워요.'))).toBe(SAFE_GUTTER);
});

// ---- 같은 비용은 한 가지로 적힌다 (#4982) -------------------------------------------------------------
// 스레드 카드·결정 무대는 `formatMicroUsd`(「$1.50」)로 적는데, 사용량 줄은 코어의 둘째 서식(Intl 통화, 「US$1.234567」)으로 적어서
// 폰 안에서 같은 금액이 두 모양이었다. 줄을 만드는 곳은 코어(`usageLine`)라 폰 쪽에서 바꿀 수 없고, 원인이 둘째 서식이다.
it('prints every cost on the usage screens with the one notation the thread cards use', async () => {
  const response = data(true);
  response.agents[0] = {...response.agents[0], costMicroUsd: 1_234_567, estimatedRuns: 0, source: 'measured',
    subscriptionFee: {monthlyMicroUsd: 20_000_000, label: null}};
  response.totals.workspace = {...metrics, costMicroUsd: 12_340_000, estimatedRuns: 0, source: 'measured'};
  jest.mocked(fetchAgentUsage).mockResolvedValue(response);
  const report = mount();
  const loaded = await screen.findByTestId('agent-monthly-report');
  expect(formatMicroUsd(1_234_567, ko)).toBe('$1.23'); // 이 시험이 헛돌지 않게: 기대값이 실제 서식이다
  const partial = {exact: false};
  expect(loaded).toHaveTextContent(`비용 ${formatMicroUsd(12_340_000, ko)}`, partial); // 워크스페이스 합계
  expect(loaded).toHaveTextContent(`비용 ${formatMicroUsd(1_234_567, ko)}`, partial); // 에이전트 줄
  expect(loaded).toHaveTextContent(`구독 ${formatMicroUsd(20_000_000, ko)}/월`, partial);
  expect(loaded).not.toHaveTextContent(/US\$/);
  report.unmount();
  // 프로필 줄도 같은 서식이다.
  jest.mocked(fetchAgentUsage).mockResolvedValue(response);
  mount(true);
  await waitFor(() => expect(screen.getByTestId('agent-usage-status')).toHaveTextContent(`비용 ${formatMicroUsd(1_234_567, ko)}`, partial));
  expect(screen.getByTestId('agent-usage-status')).not.toHaveTextContent(/US\$/);
});

// ---- 한국어 낱말 끊김 (#4982) -------------------------------------------------------------------------
it('has every Hangul text of the cost screens on hangul-word: report, rows, fee editor, buttons, states', async () => {
  jest.mocked(fetchAgentUsage).mockResolvedValue(data(true));
  const report = mount();
  const loaded = sweepHangulWord(await screen.findByTestId('agent-monthly-report'));
  expect(loaded.checked).toBeGreaterThan(8); // 안내·합계·에이전트 이름·줄·정액 머리·단추·안내
  expect(loaded.missing).toEqual([]);
  report.unmount();
  // 프로필 줄(불러온 뒤).
  jest.mocked(fetchAgentUsage).mockResolvedValue(data());
  const profile = mount(true);
  await waitFor(() => expect(screen.getByTestId('agent-usage-status')).toHaveTextContent(/자기 보고/));
  const line = sweepHangulWord(screen.getByTestId('agent-usage-status'));
  expect(line.checked).toBeGreaterThan(0);
  expect(line.missing).toEqual([]);
  profile.unmount();
  // 오류: 문장 + 「다시 불러오기」 단추.
  jest.mocked(fetchAgentUsage).mockRejectedValue(new Error('unavailable'));
  mount();
  await screen.findByText('이번 달 사용량을 불러오지 못했어요. 연결을 확인하고 다시 불러와 주세요.');
  const failed = sweepHangulWord(screen.getByTestId('agent-monthly-report-state'));
  expect(failed.checked).toBeGreaterThan(1);
  expect(failed.missing).toEqual([]);
});
