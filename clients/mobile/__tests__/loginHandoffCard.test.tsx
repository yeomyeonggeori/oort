import {readFileSync} from 'node:fs';
import path from 'node:path';
import {agentCardModel, formatPayloadRow} from '@momo/core/features/timeline/agentCardModel';
import {
  LOGIN_HANDOFF_DECISION_KEY,
  LOGIN_HANDOFF_DEPLOYMENT_KEY,
  LOGIN_HANDOFF_ELSEWHERE_KEY,
  LOGIN_HANDOFF_IN_CONTROL_KEY,
  LOGIN_HANDOFF_IN_CONTROL_LEAD_KEY,
  LOGIN_HANDOFF_KIND,
  LOGIN_HANDOFF_OUTCOME_DETAIL_KEY,
  LOGIN_HANDOFF_RETURNED_WITHOUT_WINDOW_DETAIL_KEY,
  LOGIN_HANDOFF_STOPPED_KEY,
  loginHandoffOutcomeDetailKey,
  loginHandoffStatusKey,
  loginHandoffStoppedKey,
  loginHandoffWaitingKey,
} from '@momo/core/features/timeline/loginHandoffCard';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Message} from '@momo/core/lib/api';

// =============================================================================
// 로그인 핸드오프 카드의 **폰 계약** (LIVE-4).
//
// 폰이 이 카드에 대해 지는 약속은 「그리되 결정하지 않는다」이고, 그 약속은 두
// 방향으로 깨질 수 있다:
//
//   1. 폰이 재개·중단 버튼을 갖는다 — 사람이 폰에서 「개입 완료」를 눌러 놓고
//      정작 로그인은 하지 못한다. 카드가 시키는 일이 데스크톱에서만 되는데
//      완료 신호만 폰에서 나가는 것이라, 에이전트가 로그인 안 된 화면에서
//      재개한다.
//   2. 폰이 화면을 열려고 한다 — attach 내부(capability·endpoint·peer
//      connection)가 폰에 들어온다. `workConsole.test.tsx` 가 작업 콘솔 세
//      파일에 대해 이미 세워 둔 가드와 같은 것이고, 이 카드는 그 가드가 덮지
//      않는 네 번째 파일에 산다.
//
// 렌더 트리가 아니라 **소스**를 읽는 이유가 그것이다. 여기서 지켜야 하는 것은
// 「이 상태에서 무엇이 보이는가」가 아니라 「어떤 코드가 존재하지 않는가」이고,
// 부재는 밖에서 관측되지 않는다 — 나타났을 때 빨개지는 것이 유일한 방법이다.
// (`displayStream.test.ts` 머리말의 같은 논증.)
// =============================================================================

// 문장은 사전에 있다(#6044). 시험은 한국어 사전으로 풀어 예전과 같은 한국어를 단정한다.
const ko = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
const koPlain = ko as unknown as (
  key: string,
) => string;
const LOGIN_HANDOFF_DECISION = {
  lead: koPlain(LOGIN_HANDOFF_DECISION_KEY.lead),
  resume: koPlain(LOGIN_HANDOFF_DECISION_KEY.resume),
  stop: koPlain(LOGIN_HANDOFF_DECISION_KEY.stop),
};
const LOGIN_HANDOFF_DEPLOYMENT_COPY = koPlain(LOGIN_HANDOFF_DEPLOYMENT_KEY);
const LOGIN_HANDOFF_ELSEWHERE_COPY = koPlain(LOGIN_HANDOFF_ELSEWHERE_KEY);
const LOGIN_HANDOFF_IN_CONTROL_COPY = koPlain(LOGIN_HANDOFF_IN_CONTROL_KEY);
const LOGIN_HANDOFF_IN_CONTROL_LEAD = koPlain(LOGIN_HANDOFF_IN_CONTROL_LEAD_KEY);
const LOGIN_HANDOFF_OUTCOME_DETAIL = Object.fromEntries(
  Object.entries(LOGIN_HANDOFF_OUTCOME_DETAIL_KEY).map(([k, v]) => [k, koPlain(v)]),
);
const LOGIN_HANDOFF_RETURNED_WITHOUT_WINDOW_DETAIL = koPlain(LOGIN_HANDOFF_RETURNED_WITHOUT_WINDOW_DETAIL_KEY);
// 대기 문장 뒤에 이어지는 「창이 닫혔다」 꼬리. 사전은 대기 문장과 꼬리를 한 문장으로 든다.
const LOGIN_HANDOFF_WAITING_WINDOW_CLOSED = {
  returned: '직접 조작 창은 닫혔습니다. 필요하면 다시 열 수 있습니다.',
  expired: '직접 조작 창은 연결이 끊겨 닫혔습니다. 필요하면 다시 열 수 있습니다.',
  session_ended: '작업 세션이 끝나면서 직접 조작 창도 닫혔습니다.',
};
const LOGIN_HANDOFF_STOPPED_COPY = {
  cancelled: koPlain(LOGIN_HANDOFF_STOPPED_KEY.cancelled),
  neverStarted: '개입은 시작되지 않았습니다.',
};
const loginHandoffStatusLabel = (card: Parameters<typeof loginHandoffStatusKey>[0]) =>
  koPlain(loginHandoffStatusKey(card));
const loginHandoffOutcomeDetail = (card: Parameters<typeof loginHandoffOutcomeDetailKey>[0]) => {
  const key = loginHandoffOutcomeDetailKey(card);
  return key === null ? null : koPlain(key);
};
const loginHandoffStoppedCopy = (card: Parameters<typeof loginHandoffStoppedKey>[0]) =>
  koPlain(loginHandoffStoppedKey(card));
const loginHandoffWaitingCopy = (card: Parameters<typeof loginHandoffWaitingKey>[0]) =>
  koPlain(loginHandoffWaitingKey(card));

const MESSAGE_ROW = readFileSync(
  path.join(__dirname, '../src/features/conversation/MessageRow.tsx'),
  'utf8',
);

/** 이 레포는 주석에 반례를 그대로 인용한다. 스캔 전에 걷어낸다. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<!:)\/\/.*$/gm, '');
}

const MESSAGE_ROW_CODE = codeOnly(MESSAGE_ROW);

const SESSION_ID = '9a1b2c3d-4e5f-4a6b-8c7d-1e2f3a4b5c6d';

function handoffMessage(props: Record<string, unknown> = {}): Message {
  return {
    id: '0197c3aa-2f11-7a4e-9b30-8c1d2e3f4a5b',
    channelId: '0197c3aa-2f11-7a4e-9b30-8c1d2e3f4a5c',
    seq: 12,
    hlcTs: 1_760_000_000_000,
    hlcCount: 0,
    authorMemberId: '0197c3aa-2f11-7a4e-9b30-8c1d2e3f4a5d',
    type: 'approval_request',
    body: 'Approval required: work.session.login_handoff',
    createdAtMs: 1_760_000_000_000,
    props: {
      kind: LOGIN_HANDOFF_KIND,
      approval_id: '5f0d2a1e-1c4b-4c9a-9f2a-0d3c8b7e6a11',
      session_id: SESSION_ID,
      status: 'pending',
      summary: '배포 콘솔이 2단계 인증을 요구합니다.',
      ...props,
    },
  };
}

describe('폰은 그리되 결정하지 않는다', () => {
  it('두 클라가 같은 메시지에서 같은 카드를 얻는다', () => {
    const card = agentCardModel(handoffMessage());
    expect(card?.kind).toBe('login_handoff');
    // 낱말도 코어가 답한다. 폰이 자기 표를 들면 같은 상태가 두 이름을 갖는다.
    expect(loginHandoffStatusLabel({phase: 'waiting', outcome: null})).toBe(
      '개입 대기',
    );
    expect(
      loginHandoffStatusLabel({phase: 'resolved', outcome: 'expired'}),
    ).toBe('완료 불확실');
  });

  it('재개·중단 낱말이 폰 소스 어디에도 없다', () => {
    // 코어에 한 벌로 있고(`LOGIN_HANDOFF_DECISION`), 그 부재를 시험할 수 있는
    // 것도 한 벌이기 때문이다.
    for (const verb of [
      LOGIN_HANDOFF_DECISION.lead,
    ]) {
      expect(MESSAGE_ROW_CODE).not.toContain(verb);
    }
    expect(MESSAGE_ROW_CODE).not.toContain('LOGIN_HANDOFF_DECISION');
  });

  it('화면을 여는 어떤 경로도 이 파일에 들어오지 않는다', () => {
    // `workConsole.test.tsx` 의 가드와 같은 낱말 목록. 그 시험은 작업 콘솔
    // 세 파일만 읽으므로 이 카드가 사는 파일은 덮이지 않는다.
    expect(MESSAGE_ROW_CODE).not.toMatch(
      /issueDisplayAttach|DisplayAttachGrant|issueObserverTerminalAttach|TerminalAttachGrant|RTCPeerConnection|capability_token|display_endpoint|attach_endpoint|display_id|WebView/,
    );
  });

  it('배포 사실 문장은 웹의 것이고 폰은 자리 안내만 한다', () => {
    // 폰에서 「채팅에서 화면을 여는 동선이 없습니다」를 말하면 거짓 기대를
    // 만든다: 폰에는 그 동선이 배포와 무관하게 없다. 자리의 문제와 배포의
    // 문제를 구분하는 것이 정직 카피 2분법의 전부다.
    expect(MESSAGE_ROW_CODE).not.toContain(LOGIN_HANDOFF_DEPLOYMENT_COPY);
    expect(MESSAGE_ROW_CODE).toContain('LOGIN_HANDOFF_ELSEWHERE_KEY');
    expect(LOGIN_HANDOFF_ELSEWHERE_COPY).toContain('데스크탑이나 웹에서');
  });

  it('세 결과의 문장을 폰이 다시 쓰지 않는다', () => {
    expect(MESSAGE_ROW_CODE).toContain('loginHandoffOutcomeDetailKey(card)');
    for (const sentence of Object.values(LOGIN_HANDOFF_OUTCOME_DETAIL)) {
      expect(MESSAGE_ROW_CODE).not.toContain(sentence);
    }
    expect(MESSAGE_ROW_CODE).not.toContain(
      LOGIN_HANDOFF_RETURNED_WITHOUT_WINDOW_DETAIL,
    );
    // 표를 손으로 인덱싱하면 창 없는 `returned` 에서 실행기와 어긋난다
    // (freeze M2) — 조건은 코어의 것이다.
    expect(MESSAGE_ROW_CODE).not.toContain('LOGIN_HANDOFF_OUTCOME_DETAIL_KEY[');
  });

  it('창이 닫힌 뒤에도 대기인 카드가 그 사실을 말한다 (freeze M1)', () => {
    // 폰은 결정 동선이 없어 이 줄이 창의 상태를 말하는 유일한 자리다. 문장도
    // 조건도 코어에서 온다.
    expect(MESSAGE_ROW_CODE).toContain('loginHandoffWaitingKey(card)');
    for (const sentence of Object.values(LOGIN_HANDOFF_WAITING_WINDOW_CLOSED)) {
      expect(MESSAGE_ROW_CODE).not.toContain(sentence);
    }
    const card = agentCardModel(
      handoffMessage({
        approval_status: 'pending',
        control_started_at_ms: 1_760_000_100_000,
        control_ended_at_ms: 1_760_000_200_000,
        control_end_reason: 'expired',
      }),
    );
    if (card?.kind !== 'login_handoff') throw new Error('login handoff card');
    expect(card.phase).toBe('waiting');
    expect(loginHandoffWaitingCopy(card)).toContain(
      LOGIN_HANDOFF_WAITING_WINDOW_CLOSED.expired,
    );
  });

  it('창 없이 재개된 카드는 실행기와 같은 문장을 말한다 (freeze M2)', () => {
    const card = agentCardModel(handoffMessage({approval_status: 'approved'}));
    if (card?.kind !== 'login_handoff') throw new Error('login handoff card');
    expect(card.outcome).toBe('returned');
    expect(card.control).toBeNull();
    expect(loginHandoffOutcomeDetail(card)).toBe(
      LOGIN_HANDOFF_RETURNED_WITHOUT_WINDOW_DETAIL,
    );
  });

  it('진행 상황은 전부 그린다 — 결정할 수 없다는 것이 알 수 없다는 뜻은 아니다', () => {
    const card = agentCardModel(
      handoffMessage({
        approval_status: 'approved',
        control_started_at_ms: 1_760_000_100_000,
        control_ended_at_ms: 1_760_000_200_000,
        control_end_reason: 'expired',
      }),
    );
    expect(card).not.toBeNull();
    if (card?.kind !== 'login_handoff') throw new Error('login handoff card');
    expect(card.control).toEqual({
      startedAtMs: 1_760_000_100_000,
      endedAtMs: 1_760_000_200_000,
      endReason: 'expired',
    });
    expect(card.outcome).toBe('expired');
    // 폰이 그 세 값을 실제로 그리는 자리가 있다는 것까지.
    expect(MESSAGE_ROW_CODE).toContain('card-handoff-boundary');
    expect(MESSAGE_ROW_CODE).toContain('card-handoff-outcome');
  });

  it('in-control 한 줄을 부분열로 다시 쓰지 않는다', () => {
    // 폰은 결정 동선이 없으므로 코어의 **전문**을 쓸 수 없다(「여기서 재개하거나
    // 중단할 수 있습니다」가 이 화면에서 거짓이다). 그래서 앞 판은 첫 문장만
    // 손으로 베껴 두었고, 그 순간 같은 낱말이 두 곳에서 늙기 시작했다. 자를
    // 곳은 코어가 정한다(`LOGIN_HANDOFF_IN_CONTROL_LEAD`).
    expect(MESSAGE_ROW_CODE).not.toContain(LOGIN_HANDOFF_IN_CONTROL_LEAD);
    expect(MESSAGE_ROW_CODE).not.toContain(LOGIN_HANDOFF_IN_CONTROL_COPY);
    expect(MESSAGE_ROW_CODE).toContain('LOGIN_HANDOFF_IN_CONTROL_LEAD');
  });

  it('멈춘 카드의 문장도 조건도 코어에서 온다', () => {
    // 웹과 폰이 각자 적고 있던 두 문장이고, 그래서 코어가 명시적으로 허용한
    // 갈래(`stopped` + 창 기록 있음)에서 **두 화면이 같은 거짓말을 두 번** 했다.
    for (const sentence of Object.values(LOGIN_HANDOFF_STOPPED_COPY)) {
      expect(MESSAGE_ROW_CODE).not.toContain(sentence);
    }
    expect(MESSAGE_ROW_CODE).toContain('loginHandoffStoppedKey(card)');
    // 그리고 그 조건이 실제로 이 카드에서 갈린다.
    const card = agentCardModel(
      handoffMessage({
        approval_status: 'rejected',
        control_started_at_ms: 1_760_000_100_000,
      }),
    );
    if (card?.kind !== 'login_handoff') throw new Error('login handoff card');
    expect(card.phase).toBe('stopped');
    expect(loginHandoffStoppedCopy(card)).not.toContain(
      LOGIN_HANDOFF_STOPPED_COPY.neverStarted,
    );
  });

  it('세션 id 를 문자로 그리지 않는다', () => {
    const card = agentCardModel(handoffMessage());
    if (card?.kind !== 'login_handoff') throw new Error('login handoff card');
    expect(card.sessionId).toBe(SESSION_ID);
    for (const row of card.detail.rows) {
      expect(formatPayloadRow(ko, row).value).not.toContain(SESSION_ID);
    }
    // 그리고 폰 소스에도 id 를 화면에 얹는 자리가 없다.
    expect(MESSAGE_ROW_CODE).not.toContain('card.sessionId');
  });
});
