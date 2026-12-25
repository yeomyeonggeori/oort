import type {Member} from '@momo/core/lib/api';
import type {QueryClient} from '@tanstack/react-query';

// =============================================================================
// 「내 업무」의 캡처 하네스 (#8202, 확정 시안 B). 실제 셸 · 실제 화면이고 서버만 가짜다: `homeLatest.ts`가 세운 가짜 서버 앞에서 업무의 길만 답한다.
// 인물과 글은 시안의 지어낸 것 그대로다. 하단 줄의 「내 업무」를 눌러 들어가고, 답하면 서버처럼 다음 단계로 넘어간다.
//
//   `shell-latest-work`        시안의 다섯 업무(응답 필요 2 · 하고 있음 2 · 기다림 1)
//   `shell-latest-work-empty`  맡은 업무가 없다
//   `shell-latest-work-long`   단계 열 개 · 긴 이름 · 긴 쪽지
//   `shell-latest-work-given`  남이 맡겨 받을 업무 둘(둘째는 받는 사이 글이 바뀐다) · 긴 제목의 확인과 결과물 주소 · 보관한 프로젝트
//   `-off`를 붙이면 지금 나가는 홈, `-360`을 붙이면 폭 360 안에 세운다
// =============================================================================

type Wire = Record<string, unknown>;
const GARAM = 'a-garam', DODAM = 'a-dodam', MOA = 'a-moa', HANEUL = 'a-haneul';
const PAY = 'p-pay', JOIN = 'p-join', PAST = 'p-past';
const DAY = 86_400_000;
const LONG = '해외에서 만든 카드와 이름이 아주 긴 법인 카드까지 한 번에 등록하고 바로 결제하는 화면';

export function seedMyWork(client: QueryClient, surface: string, ws: string, self: string): void {
  const now = Date.now();
  const long = surface.includes('-long');
  const given = surface.includes('-given');
  const roster = client.getQueryData<Member[]>(['roster', ws]) ?? [];
  const agent = (id: string, displayName: string) => ({
    id, workspaceId: ws, kind: 'agent', status: 'active', role: 'member', displayName, handle: id.slice(2), online: true, classification: 'team', ownerHumanId: self,
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
  });
  client.setQueryData(['roster', ws], [
    ...roster.map(one => (one.id === self ? {...one, displayName: '한지후'} : one)),
    agent(GARAM, long ? '아주 긴 이름을 가진 정리 도우미' : '가람'), agent(DODAM, '도담'), agent(MOA, '모아'), agent(HANEUL, '하늘'),
  ]);

  const byAgent = (memberId: string) => ({kind: 'agent', memberId, available: true});
  const person = {kind: 'person', memberId: self, available: true};
  const plan: [string, Wire][] = long
    ? ['정하기', '그림 그리기', '만들기', '시험', '검토', '글 다듬기', '번역', '마지막 확인', '출시', '돌아보기'].map((name, i) => [name, i === 7 ? person : byAgent([GARAM, DODAM, MOA, HANEUL][i % 4] ?? MOA)])
    : [['정하기', byAgent(GARAM)], ['만들기', byAgent(DODAM)], ['검토', byAgent(MOA)], ['확인', person], ['출시', byAgent(HANEUL)]];
  const stages = plan.map(([name, handler], i) => ({id: `s-${i}`, name, position: i + 1, handler}));
  const confirmAt = stages.findIndex(stage => stage.handler === person);
  const project = (id: string, name: string) => ({id, name, state: 'active', paused: false, myRole: 'lead'});
  const projects = [project(PAY, '결제 새로 짓기'), project(JOIN, '가입 첫 10분'), ...(given ? [{...project(PAST, '지난 행사 페이지'), state: 'archived'}] : [])];
  const flow = (at: number, over: Wire = {}) => ({stageId: `s-${at}`, held: false, blocked: false, textVersion: 'v1', assigneeAccepted: true, ...over});
  const calm = {waitsFor: [], waitsForHidden: false, yourTurn: false};
  const item = (number: number, projectId: string, title: string, over: Wire): Wire => ({
    id: `wi-${number}`, number, title, projectId, state: 'open', openStatus: 'in_progress', assigneeMemberId: self, requestedByMemberId: self, onBehalfOfMemberId: self,
    createdAtMs: now - 5 * DAY, activity: 'none', now: calm, ...over,
  });
  const asks = (number: number) => ({flow: flow(confirmAt, {stepId: `st-${number}`, reviewerMemberId: self, reviewerAvailable: true}), now: {...calm, yourTurn: true}});
  const pay = {priority: 'high', milestoneId: 'ms-1', dueDate: '2026-12-28'};
  let items: Wire[] = surface.includes('-empty') ? [] : [
    item(31, PAY, long || given ? LONG : '카드 등록 화면', {...pay, ...asks(31), priority: 'urgent', dueDate: '2026-12-26', description: '사진으로도 카드를 넣을 수 있게 해요.'}),
    item(32, JOIN, '초대 링크 여는 화면', asks(32)),
    item(33, PAY, '결제 승인 서버', {...pay, description: '승인이 늦어도 두 번 결제되지 않게 해요.', flow: flow(1, {stepId: 'st-33', held: true})}),
    item(34, JOIN, '가입 메일 다시 보내기', {flow: flow(1, {stepId: 'st-34', held: true})}),
    item(35, PAY, '저장한 카드로 바로 결제', {flow: flow(0, {stepId: 'st-35', blocked: true}), now: {...calm, waitsFor: [{number: 31, title: '카드 등록 화면', state: 'open'}]}}),
    ...(given ? [
      item(36, PAY, '영수증 번호 규칙 정하기', {openStatus: 'open', description: '달마다 1번부터 다시 세요.\n환불한 영수증은 앞 번호를 그대로 쓰고, 번호를 건너뛰지 않아요. 바꾼 규칙은 다음 달 1일부터 써요.', flow: flow(0, {stepId: 'st-36', assigneeAccepted: false})}),
      item(37, JOIN, '환영 메일 글 고치기', {openStatus: 'open', description: '첫 줄에 이름을 넣어요.', flow: flow(0, {stepId: 'st-37', assigneeAccepted: false})}),
      item(38, PAST, '행사 사진 고르기', {flow: flow(1, {stepId: 'st-38', held: true})}),
      item(39, PAST, '신청 마감 안내', {flow: flow(confirmAt, {stepId: 'st-39', reviewerMemberId: self, reviewerAvailable: true})}),
    ] : []),
  ];
  const step = (id: string, at: number, over: Wire): Wire => ({
    id, seq: at + 1, stageId: `s-${at}`, stageName: plan[at]?.[0], actor: 'agent', outcome: 'handed_on', agentReport: true, note: {}, holderMemberId: (plan[at]?.[1] as Wire).memberId, ...over,
  });
  const NOTE = {done: '카드 열두 종류를 넣어 보고 한 번에 되는지 봤어요', results: given ? '시험 48개: https://github.com/acme/pay/pull/214' : '등록 화면 시안과 시험 48개', left: '사진이 흐릴 때의 안내', caution: '법인 카드 세 종류는 못 해 봤어요'};
  const steps = new Map<number, Wire[]>();
  for (const one of items) {
    const number = one.number as number;
    const at = Number(String((one.flow as Wire).stageId).slice(2));
    const open = at === confirmAt
      ? {actor: 'person', holderMemberId: undefined, reviewerMemberId: self, outcome: 'open', agentReport: false}
      : {outcome: 'open', agentReport: false, holderMemberId: (one.flow as Wire).held ? self : undefined};
    steps.set(number, [step(`st-${number}`, at, open), ...Array.from({length: at}, (_, i) => step(`st-${number}-${i}`, i, {note: i === at - 1 ? NOTE : {}, endedAtMs: Date.UTC(2026, 11, 23, 3)})).reverse()]);
  }
  const links = [{id: 'l-1', url: 'https://github.com/acme/pay/pull/214', system: 'github', kind: 'pr', state: 'ci_passed', stateOrigin: 'agent', stateAtMs: now, attachedByKind: 'agent', attachedByMemberId: MOA, countsForSignal: false, createdAtMs: now}];

  const answer = (status: number, body: unknown): Response => {
    const text = JSON.stringify(body);
    return {status, ok: status < 300, headers: {get: () => null}, text: async () => text, json: async () => body} as unknown as Response;
  };
  const rest = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    const url = String(input);
    const path = url.split('?')[0] ?? url;
    const method = init?.method ?? 'GET';
    if (path.endsWith('/projects')) return answer(200, {projects: projects.filter(one => one.state === (url.includes('state=archived') ? 'archived' : 'active'))});
    const projectId = /\/projects\/([^/]+)$/.exec(path)?.[1];
    if (projectId !== undefined) {
      return answer(200, {
        project: projects.find(one => one.id === projectId), stages, milestones: [{id: 'ms-1', name: '간편결제', position: 1}],
        members: [{memberId: self, kind: 'human', role: 'lead', available: true}, ...[GARAM, DODAM, MOA, HANEUL].map(memberId => ({memberId, kind: 'agent', role: 'member', available: true}))],
      });
    }
    if (path.endsWith('/inbox')) {
      const ago: Record<number, number> = {31: 9, 32: 18};
      return answer(200, {items: [], nextCursor: null, unreadCount: 0, workConfirmationsPending: items.filter(one => (one.now as Wire).yourTurn === true).map(one => ({
        number: one.number, title: one.title, projectId: one.projectId, projectName: projects.find(p => p.id === one.projectId)?.name, stageName: '확인',
        stepId: (one.flow as Wire).stepId, requestedAt: new Date(now - (ago[one.number as number] ?? 1) * 60_000).toISOString(),
      }))});
    }
    if (!path.includes('/work-items')) return rest(input as string, init as RequestInit);
    if (path.endsWith('/work-items')) return answer(200, {workItems: items, counts: {open: items.length, done: 0}});
    const number = Number(/work-items\/(\d+)/.exec(path)?.[1]);
    const one = items.find(row => row.number === number);
    if (one === undefined) return answer(404, {error: {code: 'not_found', message: 'x'}});
    if (path.endsWith('/steps')) return answer(200, {steps: steps.get(number) ?? [], needs: (one.now as Wire).waitsFor, stageChoices: number === 33 ? [{stageId: 's-1', current: true, handler: {kind: 'connection', ownerMemberId: self, tool: 'claude_code'}}] : [], skippedStageIds: []});
    if (path.endsWith('/links')) return answer(200, {links: (one.now as Wire).yourTurn === true ? links : []});
    if (method === 'GET') return answer(200, {workItem: one});
    const body = JSON.parse(String(init?.body ?? '{}')) as Wire;
    await new Promise<void>(resolve => setTimeout(resolve, 400));
    let next: Wire = one;
    if (path.endsWith('/confirm')) {
      const to = body.decision === 'pass' ? confirmAt + 1 : confirmAt - 2;
      next = {...one, flow: flow(to, {stepId: `st-${number}-next`}), now: calm};
      steps.set(number, [step(`st-${number}-next`, to, {outcome: 'open', holderMemberId: undefined}), ...(steps.get(number) ?? []).map(row => (row.outcome === 'open' ? {...row, outcome: body.decision === 'pass' ? 'handed_on' : 'returned', reason: body.reason, endedByMemberId: self, endedAtMs: Date.now()} : row))]);
    } else if (path.endsWith('/assignee/accept')) {
      const was = one.flow as Wire;
      if (number === 37 && was.textVersion === 'v1') {
        // 받는 사이 맡긴 사람이 글을 고쳤다.
        items = items.map(row => (row === one ? {...row, description: '첫 줄에 이름을 넣고, 둘째 줄에는 첫 주에 할 일 셋을 적어요.', flow: {...was, textVersion: 'v2'}} : row));
        return answer(409, {error: {code: 'work_item_text_changed', message: 'x'}});
      }
      next = {...one, flow: {...was, assigneeAccepted: true}};
    } else if (path.endsWith('/release')) {
      next = {...one, flow: {...(one.flow as Wire), held: false}};
      steps.set(number, (steps.get(number) ?? []).map(row => (row.outcome === 'open' ? {...row, holderMemberId: undefined} : row)));
    } else if (method === 'PATCH') {
      next = {...one, ...body};
    }
    items = items.map(row => (row === one ? next : row));
    return answer(200, {workItem: next});
  }) as unknown as typeof fetch;
  for (const key of [['projects', ws], ['work-items', ws]]) client.setQueryDefaults(key, {enabled: true, staleTime: 0});
}
