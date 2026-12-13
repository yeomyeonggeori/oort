import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import type { LocaleService } from "../../i18n/context";
import { takesFinalForm } from "../../lib/koreanParticle";
import { LOCAL_TOOL_NAME } from "../hostedAgents/detect";
import type { AiDefaultRowId, AiDefaultsTeamKey } from "../settings/aiDefaults";
import { teamKeyHost } from "../settings/aiDefaults";

/** 사전 키만 든 표(가지가 있어도 잎은 모두 값 없는 키). 화면이 그릴 때 `formatMessage`로 푼다(#6831). */
type PlainKeyTree = { readonly [name: string]: PlainMessageKey | PlainKeyTree };

// =============================================================================
// 「AI」 허브 용어·라벨 모델 (AIH-1, #3391, claudedocs/ai-hub-2026-10/plan.md).
//
// 화면이 「누가 어떤 AI를 쓰고, 누가 부를 수 있고, 비용이 누구 몫인가」를 말하는
// 모든 문장을 한 곳에 둔다. 에이전트 표, 멘션 자동완성, 비소유자 안내가 같은
// 사실을 서로 다른 말로 하는 일(팀 키로 대신 답한다는 거짓 약속 포함)을 구조로
// 막는 것이 목적이다. UI 없음, 플랫폼 API 없음, 순수 함수.
//
// ## 입력: 오늘의 서버 필드와 AIH-2의 미래 필드
//
// 서버가 `brain`·`callable_by`·`owner`·`host_online`을 내려주는 것은 AIH-2(공개 API
// 변경, ADR 증보)다. 그 전에도, 그 뒤에도 같은 함수가 돈다.
//
//   · 미래 필드(brain, callableBy, ownerDisplayName, hostOnline)가 있으면 그 값이 먼저다.
//   · 없으면 오늘 있는 값으로 추론한다: `invocationScope === "owner_only"` 또는
//     `subscriptionHarness` 가 있으면 내 구독, `hostedConnection === true` 면 외부,
//     `hostedConnection === false` 면 팀 키.
//   · 둘 다 없으면 `unknown`. unknown 은 「모른다」이지 기본값이 아니다. 라벨 함수는
//     unknown 에 대해 아무 문장도 만들지 않는다(null). 플랜 §9: 구버전 서버에서는
//     보조 줄을 그리지 않는다. 모르는 것을 팀 키 · 누구나 로 읽으면 구독 에이전트를
//     누구나 부를 수 있다고 약속하게 된다.
//
// ## 약관 선을 모델이 지킨다 (플랜 §4-3, §4-5)
//
// 내 구독 에이전트는 서버가 뭐라고 내려주든 「만든 사람만」이다. brain 이 구독인데
// callable_by 가 everyone 이면 서버 값을 믿지 않고 owner 로 읽는다. 그리고 구독
// 에이전트의 맥이 꺼져 있을 때 어떤 문장도 「팀 키로 대신 답한다」고 하지 않는다.
//
// ## 소유자를 모를 때
//
// 보는 사람이 소유자인지 알 수 없으면(ownerHumanId 또는 viewerHumanId 부재) 「내 구독」
// 도 「지후 님만」도 말하지 않고 「개인 구독 · 만든 사람만」이라 한다. 소유자 본인에게
// 자물쇠와 「보내도 답하지 않아요」를 보이는 쪽이 훨씬 나쁜 오류라서 비소유자 안내는
// ownership === "other" 일 때만 만든다.
// =============================================================================

// ---------------------------------------------------------------------------
// 용어집 (9개)
// ---------------------------------------------------------------------------

export type AiGlossaryId =
  | "myAiAccount"
  | "teamAiKey"
  | "personalKey"
  | "defaultAi"
  | "agent"
  | "callableBy"
  | "cost"
  | "externalConnection"
  | "myWork";

export interface AiGlossaryEntry {
  id: AiGlossaryId;
  /**
   * 용어의 한국어 글. 화면은 `termKey`를 읽는다. 이 글은 메신저 지도 추출기와 ⌘K 명령 표(`commands/registry`)가
   * 아직 고정 글자로 읽어서 남겨 둔다(추출기의 사전 키 지원 뒤 지운다, #6831). 사전 값과 같다는 것은 시험이 고정한다.
   */
  term: string;
  /** 한 줄 뜻의 한국어 글. `term`과 같은 까닭으로 남겨 둔다. 화면은 `meaningKey`를 읽는다. */
  meaning: string;
  /** 화면에 쓰는 말의 사전 키. */
  termKey: PlainMessageKey;
  /** 화면에 쓰는 한 줄의 사전 키. */
  meaningKey: PlainMessageKey;
}

export const AI_GLOSSARY: readonly AiGlossaryEntry[] = [
  {
    id: "myAiAccount",
    term: "내 AI 계정",
    meaning: "내가 로그인한 Claude Code·Codex CLI 구독과 내 API 키. 나만 써요.",
    termKey: "aiHub.glossary.myAiAccountTerm",
    meaningKey: "aiHub.glossary.myAiAccountMeaning",
  },
  {
    id: "teamAiKey",
    term: "팀 AI 키",
    meaning: "운영자가 넣은 API 키. 팀이 같이 쓰고 비용은 팀 몫이에요.",
    termKey: "aiHub.glossary.teamAiKeyTerm",
    meaningKey: "aiHub.glossary.teamAiKeyMeaning",
  },
  {
    id: "personalKey",
    term: "개인 키 · 나만",
    meaning: "운영자가 한 사람에게 발급한 API 키. 그 사람의 본인 전용 에이전트만 써요.",
    termKey: "aiHub.glossary.personalKeyTerm",
    meaningKey: "aiHub.glossary.personalKeyMeaning",
  },
  {
    id: "defaultAi",
    term: "기본 AI",
    meaning: "기능마다 먼저 쓸 AI. 표에서 기능별로 골라요.",
    termKey: "aiHub.glossary.defaultAiTerm",
    meaningKey: "aiHub.glossary.defaultAiMeaning",
  },
  {
    id: "agent",
    term: "에이전트",
    meaning: "@로 부르는 AI 멤버. 쓰는 AI는 내 구독, 팀 키, 외부 중 하나예요.",
    termKey: "aiHub.glossary.agentTerm",
    meaningKey: "aiHub.glossary.agentMeaning",
  },
  {
    id: "callableBy",
    term: "부를 수 있는 사람",
    meaning: "누구나 또는 한 사람만. 에이전트마다 하나예요.",
    termKey: "aiHub.glossary.callableByTerm",
    meaningKey: "aiHub.glossary.callableByMeaning",
  },
  {
    id: "cost",
    term: "비용",
    meaning: "답할 때 나가는 돈이 누구 몫인지: 내 구독, 팀, 외부 운영자.",
    termKey: "aiHub.glossary.costTerm",
    meaningKey: "aiHub.glossary.costMeaning",
  },
  {
    id: "externalConnection",
    term: "외부 연결",
    meaning: "oort 밖과 주고받는 통로. 앱 · 채널로 들어오는 주소 · 밖으로 보내는 알림 · 외부 에이전트 연결.",
    termKey: "aiHub.glossary.externalConnectionTerm",
    meaningKey: "aiHub.glossary.externalConnectionMeaning",
  },
  {
    id: "myWork",
    term: "내 작업",
    meaning: "내 맥 터미널에서 내 계정으로 직접 하는 일.",
    termKey: "aiHub.glossary.myWorkTerm",
    meaningKey: "aiHub.glossary.myWorkMeaning",
  },
];

/**
 * 각 용어가 흡수하는 지금의 말(시안 용어집 오른쪽 열). 화면에 그려지지 않는 데이터라 옛 말 글자가 그대로 있다.
 * design-preflight-allow: 옛 말을 정의하는 표(#3445). 제목·설명을 든 `AI_GLOSSARY`는 마커 없이 게이트를 받는다.
 */
export const AI_GLOSSARY_ABSORBS: Readonly<Record<AiGlossaryId, readonly string[]>> = {
  myAiAccount: ["내 계정", "이 맥", "구독", "구독 추가", "로그인(단독)", "개인 구독", "내 설정", "로컬 터미널 기본 로그인"],
  personalKey: ["개인 API 키", "owner_only 키", "본인 키"],
  teamAiKey: ["팀 연결", "팀 API 키", "팀 키", "팀 기본", "운영자 설정"],
  defaultAi: ["기본 AI(유지)", "앱 명령", "원격 작업 기본 계정", "팀 에이전트 대답", "로컬 터미널 새 세션"],
  agent: ["호스티드 에이전트", "구독 에이전트", "합류/합류시키기", "봇(AI 봇)", "에이전트 초대(초대하기만 유지)"],
  callableBy: ["owner_only", "오너 전용", "소유자 전용", "본인 1인"],
  cost: ["과금", "사용량 소스", "팀 키만"],
  externalConnection: ["웹훅", "이벤트 구독", "에이전트 자격", "MCP", "Agent Port", "1회용 연결 값(발급 화면에서만 사용)", "앱"],
  myWork: ["내 작업(유지)", "로컬 터미널", "코드 실행 호스트(설정에 유지)"],
};

/** 시안 용어집 아래 「금지」 줄. **화면에 렌더하면 안 된다**(옛 말을 인용하는 문장이다). design-preflight-allow: 금지어를 말하는 문장이라 옛 말을 인용한다(화면에는 그려지지 않는다, #3445). */
export const AI_GLOSSARY_BANS =
  "「AI 연결」은 허브 이름 「AI」로 흡수해요. 「합류」는 화면에서 안 써요(만들기·초대). 영어 약자 MCP·Agent Port는 외부 에이전트 연결 상세 화면의 괄호 안에서만 써요.";

export function glossaryEntry(id: AiGlossaryId): AiGlossaryEntry {
  const found = AI_GLOSSARY.find((entry) => entry.id === id);
  // 위 표가 AiGlossaryId 를 전부 덮는다는 것은 시험이 고정한다.
  if (!found) throw new Error(`unknown glossary id: ${id}`);
  return found;
}

/** 외부 연결 하위 이름 (플랜 §2). */
export const AI_EXTERNAL_SUBSECTIONS = {
  apps: "앱",
  github: "GitHub 알림",
  incoming: "채널로 들어오는 주소",
  outgoing: "밖으로 보내는 알림",
  externalAgents: "외부 에이전트 연결",
  hostedBotInvite: "호스티드 봇 초대",
} as const;

export type AiExternalRowId = keyof typeof AI_EXTERNAL_SUBSECTIONS;

/** 외부 연결 구획의 한 줄 (AIH-8, #3438, 시안 panel-external). */
export interface AiExternalRow {
  id: AiExternalRowId;
  /** 용어집 이름. */
  title: string;
  /** 줄 머리의 작은 옛 이름. 영어 약자는 넣지 않는다(상세 화면 괄호에서만). */
  legacy: string | null;
  /** 상세 화면 머리의 괄호. 영어 약자가 여기서만 선다. */
  detailLegacy: string | null;
  /** 줄 아래 한 문장. */
  summary: string;
  /** 상세 화면 머리 설명(옛 구획 설명을 해요체로 옮긴 것). */
  detail: readonly string[];
  /** 개수 칩의 단위. 센 값이 없는 줄은 null. */
  countNoun: string | null;
  /** 상세 화면 주소. 상세 본문이 없는 줄은 null. */
  path: string | null;
  /** 이 줄로 옮겨 온 옛 설정 구획 id. */
  fromSettings: string | null;
  /** 설정의 옛 구획 자리에 서는 한 문장. 옮겨 온 줄이 없으면 null. */
  settingsLine: string | null;
  // ---- 화면이 읽는 사전 키(#6831). 위의 한국어 글은 메신저 지도 추출기가 고정 글자로 읽어 남겨 둔다
  // (추출기의 사전 키 지원 뒤 지운다). 사전 한국어 값이 위 글과 같다는 것은 시험이 고정한다.
  titleKey: PlainMessageKey;
  legacyKey: PlainMessageKey | null;
  detailLegacyKey: PlainMessageKey | null;
  summaryKey: PlainMessageKey;
  detailKeys: readonly PlainMessageKey[];
  /** 개수 칩(「설치 3」). 센 값이 없는 줄은 null. */
  countKey: AiExternalCountKey | null;
  settingsLineKey: PlainMessageKey | null;
}

/** 외부 연결 줄의 개수 칩 사전 키(값 `count`). */
export type AiExternalCountKey =
  | "aiHub.externalRow.appsCount"
  | "aiHub.externalRow.incomingCount"
  | "aiHub.externalRow.outgoingCount"
  | "aiHub.externalRow.externalAgentsCount"
  | "aiHub.externalRow.hostedBotInviteCount";

export const AI_EXTERNAL_BASE_PATH = "/ai/external";

export const AI_EXTERNAL_ROWS: readonly AiExternalRow[] = [
  {
    id: "apps",
    titleKey: "aiHub.externalRow.appsTitle",
    legacyKey: null,
    detailLegacyKey: null,
    summaryKey: "aiHub.externalRow.appsSummary",
    detailKeys: ["aiHub.externalRow.appsDetail1"],
    countKey: "aiHub.externalRow.appsCount",
    settingsLineKey: "aiHub.externalRow.appsSettingsLine",
    title: AI_EXTERNAL_SUBSECTIONS.apps,
    legacy: null,
    detailLegacy: null,
    // 설치·권한 변경은 서버가 그 경로를 싣고 있을 때만 열린다(`pluginInstall`, #3860).
    // 이 문구는 두 경우에 모두 참이어야 해서 「관리해요」를 쓰지 않는다. 읽기만 되는
    // 서버에서 관리한다고 말하면 이 줄이 화면의 첫 거짓말이 된다.
    summary: "공식 앱이 할 수 있는 일과 내가 허용한 권한을 확인해요.",
    detail: ["공식 앱이 할 수 있는 일, 연결하는 곳, 내가 허용한 권한을 확인해요."],
    countNoun: "설치",
    path: `${AI_EXTERNAL_BASE_PATH}/apps`,
    fromSettings: "plugins",
    settingsLine: "앱은 AI › 외부 연결의 「앱」으로 옮겼어요.",
  },
  {
    id: "github",
    titleKey: "aiHub.externalRow.githubTitle",
    legacyKey: null,
    detailLegacyKey: null,
    summaryKey: "aiHub.externalRow.githubSummary",
    detailKeys: ["aiHub.externalRow.githubDetail1", "aiHub.externalRow.githubDetail2"],
    countKey: null,
    settingsLineKey: null,
    title: AI_EXTERNAL_SUBSECTIONS.github,
    legacy: null,
    detailLegacy: null,
    // 서버가 GitHub 알림을 싣지 않으면 이 줄은 접힌다(`githubNotifications`, #3955).
    summary: "저장소의 PR, 이슈, 체크 소식을 채널로 받아요. 연결과 구독을 여기서 확인해요.",
    detail: [
      "저장소의 PR, 이슈, 체크 소식이 「GitHub」 이름으로 채널에 와요. 서버에 앱을 한 번 만들고, 워크스페이스마다 연결해요.",
      "구독은 채널 헤더의 ⋮ 메뉴에서 더해요. 서버가 내려가 있는 동안의 알림은 다시 오지 않아요.",
    ],
    countNoun: null,
    path: `${AI_EXTERNAL_BASE_PATH}/github`,
    fromSettings: null,
    settingsLine: null,
  },
  {
    id: "incoming",
    titleKey: "aiHub.externalRow.incomingTitle",
    legacyKey: "aiHub.externalRow.incomingLegacy",
    detailLegacyKey: "aiHub.externalRow.incomingDetailLegacy",
    summaryKey: "aiHub.externalRow.incomingSummary",
    detailKeys: ["aiHub.externalRow.incomingDetail1", "aiHub.externalRow.incomingDetail2"],
    countKey: "aiHub.externalRow.incomingCount",
    settingsLineKey: "aiHub.externalRow.incomingSettingsLine",
    title: AI_EXTERNAL_SUBSECTIONS.incoming,
    legacy: "웹훅",
    detailLegacy: "웹훅",
    summary: "외부 서비스가 채널에 메시지를 보낼 때 써요. 주소와 비밀값을 발급해요.",
    detail: [
      "외부 서비스가 이 워크스페이스의 채널로 알림을 보내도록 받는 주소를 발급해요.",
      "비밀값은 발급 직후 한 번만 보여요. 서버는 원문을 보관하지 않아요.",
    ],
    countNoun: "주소",
    path: `${AI_EXTERNAL_BASE_PATH}/incoming`,
    fromSettings: "webhooks",
    settingsLine: "웹훅은 AI › 외부 연결의 「채널로 들어오는 주소」로 옮겼어요.",
  },
  {
    id: "outgoing",
    titleKey: "aiHub.externalRow.outgoingTitle",
    legacyKey: "aiHub.externalRow.outgoingLegacy",
    detailLegacyKey: "aiHub.externalRow.outgoingDetailLegacy",
    summaryKey: "aiHub.externalRow.outgoingSummary",
    detailKeys: ["aiHub.externalRow.outgoingDetail1", "aiHub.externalRow.outgoingDetail2"],
    countKey: "aiHub.externalRow.outgoingCount",
    settingsLineKey: "aiHub.externalRow.outgoingSettingsLine",
    title: AI_EXTERNAL_SUBSECTIONS.outgoing,
    legacy: "이벤트 구독",
    detailLegacy: "이벤트 구독",
    summary: "워크스페이스에서 일어난 일을 외부 HTTPS 주소로 보내요. 슬랙 알림, 대시보드에 써요.",
    detail: [
      "워크스페이스에서 일어난 일을 외부 HTTPS 주소로 보내요. 슬랙 알림, 사내 대시보드, 자동화 스크립트를 붙일 때 써요.",
      "구독은 워크스페이스 전체에 걸려요. 채널 하나만 골라 보낼 수는 없어요.",
    ],
    countNoun: "구독",
    path: `${AI_EXTERNAL_BASE_PATH}/outgoing`,
    fromSettings: "events",
    settingsLine: "이벤트 구독은 AI › 외부 연결의 「밖으로 보내는 알림」으로 옮겼어요.",
  },
  {
    id: "externalAgents",
    titleKey: "aiHub.externalRow.externalAgentsTitle",
    legacyKey: "aiHub.externalRow.externalAgentsLegacy",
    detailLegacyKey: "aiHub.externalRow.externalAgentsDetailLegacy",
    summaryKey: "aiHub.externalRow.externalAgentsSummary",
    detailKeys: ["aiHub.externalRow.externalAgentsDetail1", "aiHub.externalRow.externalAgentsDetail2"],
    countKey: "aiHub.externalRow.externalAgentsCount",
    settingsLineKey: "aiHub.externalRow.externalAgentsSettingsLine",
    title: AI_EXTERNAL_SUBSECTIONS.externalAgents,
    legacy: "에이전트 자격",
    detailLegacy: "에이전트 자격 · MCP · Agent Port",
    summary: "다른 곳에서 도는 에이전트를 멤버로 들여요. 연결 값은 발급할 때 한 번만 보여요.",
    detail: [
      "다른 인프라에서 도는 에이전트를 이 워크스페이스의 멤버로 들이는 연결이에요.",
      "연결 값은 발급 직후 한 번만 보여요. 해제는 서버가 끊겼다고 답한 뒤에야 끝나요.",
    ],
    countNoun: "연결",
    path: `${AI_EXTERNAL_BASE_PATH}/agents`,
    fromSettings: "agents",
    settingsLine: "에이전트 자격은 AI › 외부 연결의 「외부 에이전트 연결」로 옮겼어요.",
  },
  {
    id: "hostedBotInvite",
    titleKey: "aiHub.externalRow.hostedBotInviteTitle",
    legacyKey: null,
    detailLegacyKey: null,
    summaryKey: "aiHub.externalRow.hostedBotInviteSummary",
    detailKeys: [],
    countKey: "aiHub.externalRow.hostedBotInviteCount",
    settingsLineKey: null,
    title: AI_EXTERNAL_SUBSECTIONS.hostedBotInvite,
    legacy: null,
    detailLegacy: null,
    summary: "서버가 대신 돌려 주는 봇을 초대해요. 에이전트 만들기 목록에서도 열려요.",
    detail: [],
    countNoun: "봇",
    path: null,
    fromSettings: null,
    settingsLine: null,
  },
];

/** 외부 연결 구획 문구의 사전 키 (AIH-8, #6831). 화면이 그릴 때 `formatMessage`로 푼다. */
export const AI_EXTERNAL_KEYS = {
  permission: "aiHub.external.permission",
  open: "aiHub.overview.open",
  back: "aiHub.tabs.external",
  codeHostText: "aiHub.external.codeHostText",
  codeHostAction: "aiHub.external.codeHostAction",
  notFound: "aiHub.external.notFound",
} as const satisfies Record<string, PlainMessageKey>;

/** 외부 연결 구획의 링크 주소(문구가 아니다). */
export const AI_EXTERNAL_LINKS = {
  inviteHref: "/ai/agents?create=1",
  codeHostHref: "/settings?section=code",
} as const;

export function aiExternalRow(id: AiExternalRowId): AiExternalRow {
  const found = AI_EXTERNAL_ROWS.find((row) => row.id === id);
  if (!found) throw new Error(`unknown external row: ${id}`);
  return found;
}

/** 옛 설정 구획 id(`?section=`)가 옮겨 간 외부 연결 줄. 없으면 null. */
export function aiExternalRowFromSettings(section: string): AiExternalRow | null {
  return AI_EXTERNAL_ROWS.find((row) => row.fromSettings === section) ?? null;
}

// ---------------------------------------------------------------------------
// 화면 문구 상수 (플랜 §5)
// ---------------------------------------------------------------------------

/** 허브 이름(고유 이름, 문구가 아니다). */
export const AI_HUB_COPY = {
  name: "AI",
} as const;

/** 허브 화면 문구의 사전 키(#6831). */
export const AI_HUB_KEYS = {
  subtitle: "aiHub.hub.subtitle",
  webAccountsNotice: "aiHub.hub.webAccountsNotice",
  phoneAccountsNotice: "aiHub.hub.phoneAccountsNotice",
  loginNotStored: "aiHub.hub.loginNotStored",
  defaultAiDescription: "aiHub.hub.defaultAiDescription",
  agentsPageTagline: "aiHub.hub.agentsPageTagline",
  subscriptionHostOfflineDetail: "aiHub.labels.macOffDetail",
  /** 에이전트 만들기 2종. 내 구독은 에이전트가 아니라 「내 도구」다(ADR-0198 D1). */
  createKinds: {
    team: {
      title: "aiHub.create.teamTitle",
      description: "aiHub.create.teamDescription",
      audience: "aiHub.create.audienceOperators",
    },
    external: {
      title: "aiHub.create.externalTitle",
      description: "aiHub.create.externalDescription",
      audience: "aiHub.create.audienceOperators",
    },
  },
} as const satisfies PlainKeyTree;

/**
 * 「에이전트」 구획(/ai/agents) 화면 문구 (AIH-7, #3428). 표 머리·상태·만들기 3종 선택.
 * 칸의 값은 `aiAgentLabels` 가 만든다; 여기는 표 둘레의 말만 둔다.
 */
export const AI_AGENTS_PANE_KEYS = {
  columns: {
    agent: "aiHub.agents.columnAgent",
    brain: "aiHub.agents.columnBrain",
    callable: "aiHub.agents.columnCallable",
    cost: "aiHub.agents.columnCost",
    status: "aiHub.agents.columnStatus",
  },
  tableLabel: "aiHub.agents.tableLabel",
  loading: "aiHub.agents.loading",
  error: "aiHub.agents.loadFailed",
  retry: "common.action.reload",
  empty: "aiHub.agents.empty",
  emptyCanCreate: "aiHub.agents.emptyCanCreate",
  emptyCannotCreate: "aiHub.agents.emptyCannotCreate",
  unknownBrain: "aiHub.overview.chipKindNotKnown",
  locked: "aiHub.agents.locked",
  inactive: "aiHub.agents.inactive",
  paused: "aiHub.agents.paused",
  active: "aiHub.agents.active",
  statusUnknown: "aiHub.agents.statusUnknown",
  manageLine: "aiHub.agents.manageLine",
  manageLink: "aiHub.overview.openAgents",
  offline: "aiHub.agents.offline",
  create: {
    button: "aiHub.overview.createAgent",
    title: "aiHub.overview.createAgent",
    description: "aiHub.create.description",
    cancel: "common.action.close",
    desktopHint: "aiHub.create.desktopHint",
    webReason: "aiHub.create.webReason",
    pending: "aiHub.create.pending",
    serverOff: "aiHub.create.serverOff",
    unavailable: "aiHub.create.unavailable",
    denied: "aiHub.create.denied",
    externalOff: "aiHub.create.externalOff",
  },
} as const satisfies PlainKeyTree;

/** 팀 키 비운영자 안내. 운영자 이름을 모르면 「운영자」로 말한다(이름이 있는 꼴과 없는 꼴은 다른 문장). */
export function teamKeyOperatorOnlyNotice(
  operatorName?: string | null
): MessageRef<"aiHub.teamKeys.operatorOnlyNamed" | "aiHub.teamKeys.operatorOnly"> {
  const name = cleanName(operatorName);
  return name
    ? { key: "aiHub.teamKeys.operatorOnlyNamed", values: { name } }
    : { key: "aiHub.teamKeys.operatorOnly" };
}

// ---------------------------------------------------------------------------
// 「팀 AI 키」 구획과 「기본 AI」 표 (AIH-6, #3400, 플랜 §5·§8-6)
//
// 화면 문장은 여기서 나온다. 「고르지 않으면」 문장은 서버가 실제로 하는 일을
// 옮긴 것이다(2026-10-03 코드 확인):
//   · 팀 에이전트 줄이 비어 있으면 `resolve_default_ai_role` 이 NotApplicable 을 돌려주고
//     턴은 그대로 간다: 연결 순서 맨 위 키(위치 0)와 서버 기본 모델. 팀 키가 없으면
//     `provider_required` 로 대답하지 못한다(내 구독으로 넘어가지 않는다).
//   · 첫 인사도 같은 길이다(`is_welcome` 은 summary 줄을 읽고, 줄이 없으면 맨 위 키).
//   · 채널 요약은 다르다: `summary.rs resolve_summary_model` 은 줄이 없으면
//     `no_summary_row` 로 모델을 부르지 않는다(「대신 다른 걸로 간다」가 없다).
//     그래서 플랜의 한 문장 「고르지 않으면 팀 AI 키로 답해요」는 채널 요약에는 거짓이다.
//   · 개인 줄 셋은 이 기기 저장이고 서버가 모른다(`aiDefaults.ts`).
// 표의 「고르지 않으면」 칸은 이 파일의 구조(kind)에서 문장을 만들고, 시험이 코어
// 판정(`resolveRow`)과 어긋나지 않는지 본다.
// ---------------------------------------------------------------------------

/** 팀 AI 키 구획의 화면 문구 사전 키(#6831). */
export const AI_TEAM_KEYS_KEYS = {
  keysHeading: "aiHub.teamKeys.keysHeading",
  addKey: "aiHub.teamKeys.addKey",
  columns: {
    company: "aiHub.teamKeys.columnCompany",
    key: "aiHub.teamKeys.columnKey",
    usedBy: "aiHub.teamKeys.columnUsedBy",
    status: "aiHub.teamKeys.columnStatus",
  },
  keyNone: "aiHub.teamKeys.keyNone",
  emptyLine: "aiHub.teamKeys.emptyLine",
  mockLine: "aiHub.teamKeys.mockLine",
  noAnswerLine: "aiHub.teamKeys.noAnswerLine",
  fallbackBadge: "aiHub.teamKeys.fallbackBadge",
  firstKeyBadge: "aiHub.teamKeys.firstKeyBadge",
  firstKeyNote: "aiHub.teamKeys.firstKeyNote",
  lastCheckUnknown: "aiHub.teamKeys.lastCheckUnknown",
  usedByNobody: "aiHub.teamKeys.usedByNobody",
  usedByUnknown: "aiHub.teamKeys.usedByUnknown",
  agentsUnknown: "aiHub.teamKeys.agentsUnknown",
  chainToggle: "aiHub.teamKeys.chainToggle",
  requestHeading: "aiHub.teamKeys.requestHeading",
  requestNoOperator: "aiHub.teamKeys.requestNoOperator",
  requestHint: "aiHub.teamKeys.requestHint",
  checkFirst: "aiHub.teamKeys.checkFirst",
  defaultsColumns: {
    feature: "aiHub.defaults.columnFeature",
    serves: "aiHub.defaults.columnServes",
    uses: "aiHub.defaults.columnUses",
    unset: "aiHub.defaults.columnUnset",
  },
  defaultsFootTeam: "aiHub.defaults.footTeam",
  defaultsFootPersonal: "aiHub.defaults.footPersonal",
} as const satisfies PlainKeyTree;

/**
 * 키를 쓰는 에이전트 줄(「@가, @나 외 2명」). 이름은 값으로 넣고 문장 틀은 사전에 둔다(#6831).
 * 이름이 없으면 null(줄을 그리지 않는다).
 */
export function teamKeyUsedByAgents(
  names: readonly string[]
): MessageRef<"aiHub.teamKeys.usedByOne" | "aiHub.teamKeys.usedByTwo" | "aiHub.teamKeys.usedByMore"> | null {
  if (names.length === 0) return null;
  if (names.length === 1) return { key: "aiHub.teamKeys.usedByOne", values: { first: names[0] } };
  if (names.length === 2) return { key: "aiHub.teamKeys.usedByTwo", values: { first: names[0], second: names[1] } };
  return { key: "aiHub.teamKeys.usedByMore", values: { first: names[0], second: names[1], count: names.length - 2 } };
}

/**
 * 서버가 알려준 주소로 AI 회사 이름을 붙인다. 모르는 주소는 주소 이름 그대로(값), 주소가 비면 「알 수 없는 주소」.
 * 이름이 사전 문장일 수도, 주소 값일 수도 있어서 화면 언어의 `formatMessage`를 받는다(#6831).
 */
export function teamKeyCompany(
  formatMessage: FormatMessage,
  baseUrl: string
): { name: string; models: string | null } {
  const host = teamKeyHost(baseUrl);
  if (host === "api.anthropic.com") {
    return { name: AI_HUB_OVERVIEW_COPY.providerLabel.anthropic, models: formatMessage("aiHub.teamKeys.modelsClaude") };
  }
  if (host === "api.openai.com") {
    return { name: AI_HUB_OVERVIEW_COPY.providerLabel.openai, models: formatMessage("aiHub.teamKeys.modelsGpt") };
  }
  return { name: host === "" ? formatMessage("aiHub.teamKeys.unknownAddress") : host, models: null };
}

export type AiTeamFeatureId = "appCommand" | "teamAgent" | "greeting" | "channelSummary";

/** 연결 순서의 한 자리가 쓰이는 기능 이름의 사전 키. */
export const AI_TEAM_FEATURE_KEYS = {
  appCommand: "aiHub.teamKeys.featureAppCommand",
  teamAgent: "aiHub.teamKeys.featureTeamAgent",
  greeting: "aiHub.teamKeys.featureGreeting",
  channelSummary: "aiHub.teamKeys.featureChannelSummary",
} as const satisfies Record<AiTeamFeatureId, PlainMessageKey>;

/**
 * 연결 순서의 한 자리(위치)가 쓰이는 기능(이름의 사전 키). `defaultAi` 는 서버에 저장된 팀 줄이 가리키는 위치
 * (없으면 null = 고르지 않음). 위치 0 은 맨 위 키라서 고르지 않은 기능이 모두 거기로 간다.
 * 채널 요약은 줄을 고른 위치에서만 돈다(고르지 않으면 어디서도 돌지 않는다).
 */
export function teamKeyFeatureUses(
  position: number,
  defaultAi: { teamAgent: number | null; summary: number | null } | null
): PlainMessageKey[] {
  const out: AiTeamFeatureId[] = [];
  const teamAgent = defaultAi?.teamAgent ?? null;
  const summary = defaultAi?.summary ?? null;
  if (position === 0) out.push("appCommand");
  if (teamAgent === null ? position === 0 : teamAgent === position) out.push("teamAgent");
  if (summary === null ? position === 0 : summary === position) out.push("greeting");
  if (summary !== null && summary === position) out.push("channelSummary");
  return out.map((id) => AI_TEAM_FEATURE_KEYS[id]);
}

/** 「고르지 않으면」 일이 어떻게 되는지의 구조. 문장은 여기서 고른다. */
export type AiDefaultUnsetKind =
  | "teamKeyFirst" // 팀 AI 키 맨 위 키로 답한다. 키가 없으면 못 한다.
  | "greetingFirstSummaryOff" // 첫 인사는 맨 위 키, 채널 요약은 돌지 않는다.
  | "macDefaultLogin" // 이 맥 기본 로그인
  | "askEachTime" // 매번 묻는다
  | "off"; // 꺼져 있다

export interface AiDefaultFeatureRow {
  readonly rowId: AiDefaultRowId;
  /** 기능 이름(평문) 사전 키. */
  readonly featureKey: PlainMessageKey;
  /** 어디서 쓰는지 한 줄 사전 키. */
  readonly hintKey: PlainMessageKey;
  /** 누구를 위한 줄인가: 나만(이 기기) / 팀 모두. */
  readonly serves: "me" | "team";
  readonly servesTextKey: PlainMessageKey;
  readonly whenUnset: AiDefaultUnsetKind;
}

export const AI_HUB_DEFAULT_ROWS: readonly AiDefaultFeatureRow[] = [
  { rowId: "teamAgent", featureKey: "aiHub.defaults.featureTeamAgent", hintKey: "aiHub.defaults.hintTeamAgent", serves: "team", servesTextKey: "aiHub.defaults.servesTeam", whenUnset: "teamKeyFirst" },
  { rowId: "summary", featureKey: "aiHub.defaults.featureSummary", hintKey: "aiHub.defaults.hintSummary", serves: "team", servesTextKey: "aiHub.defaults.servesTeam", whenUnset: "greetingFirstSummaryOff" },
  { rowId: "appCommand", featureKey: "aiHub.teamKeys.featureAppCommand", hintKey: "aiHub.defaults.hintAppCommand", serves: "me", servesTextKey: "aiHub.defaults.servesMe", whenUnset: "teamKeyFirst" },
  { rowId: "localTerminal", featureKey: "aiHub.defaults.featureLocalTerminal", hintKey: "aiHub.defaults.hintLocalTerminal", serves: "me", servesTextKey: "aiHub.defaults.servesMe", whenUnset: "macDefaultLogin" },
  { rowId: "remoteWork", featureKey: "aiHub.defaults.featureRemoteWork", hintKey: "aiHub.defaults.hintRemoteWork", serves: "me", servesTextKey: "aiHub.defaults.servesMe", whenUnset: "askEachTime" },
  { rowId: "guardrail", featureKey: "aiHub.defaults.featureGuardrail", hintKey: "aiHub.defaults.hintGuardrail", serves: "team", servesTextKey: "aiHub.defaults.servesTeam", whenUnset: "off" },
];

/**
 * 「팀 에이전트가 대답할 때」 줄 이름의 한국어 글. 아직 한국어로만 쓰인 `settings/teamAiNextStep` 문장이
 * 표와 같은 이름을 부르게 잇는 다리다. 그 문장이 사전으로 옮겨 가면(설정 문구 칸) `featureKey`를 쓰고 이것은 지운다.
 * 표의 키(`aiHub.defaults.featureTeamAgent`)의 한국어 값과 같다는 것은 시험이 고정한다.
 */
export const AI_TEAM_AGENT_ROW_NAME_KO = "팀 에이전트가 대답할 때";

export function aiDefaultFeatureRow(rowId: AiDefaultRowId): AiDefaultFeatureRow {
  const found = AI_HUB_DEFAULT_ROWS.find((row) => row.rowId === rowId);
  if (!found) throw new Error(`unknown default ai row: ${rowId}`);
  return found;
}

/**
 * 「고르지 않으면」 문장의 사전 키. 팀 키 상태(`absent`/`mock`)에 따라 달라지는 것만 갈라진다.
 * 상태를 모를 때(`hidden`·`loading`·`error`)는 키가 있다고도 없다고도 하지 않는다.
 */
export function defaultAiUnsetSentence(
  rowId: AiDefaultRowId,
  teamKey: AiDefaultsTeamKey["status"]
): PlainMessageKey {
  const kind = aiDefaultFeatureRow(rowId).whenUnset;
  const noKey = teamKey === "absent" || teamKey === "mock";
  switch (kind) {
    case "teamKeyFirst":
      if (rowId === "appCommand") {
        return noKey ? "aiHub.defaults.unsetAppCommandNoKey" : "aiHub.defaults.unsetAppCommandTopKey";
      }
      if (teamKey === "mock") return "aiHub.defaults.unsetTeamAgentMock";
      if (teamKey === "absent") return "aiHub.defaults.unsetTeamAgentAbsent";
      return "aiHub.defaults.unsetTeamAgentTopKey";
    case "greetingFirstSummaryOff":
      return noKey ? "aiHub.defaults.unsetSummaryNoKey" : "aiHub.defaults.unsetSummaryTopKey";
    case "macDefaultLogin":
      return "aiHub.defaults.unsetMacDefaultLogin";
    case "askEachTime":
      return "aiHub.defaults.unsetAskEachTime";
    case "off":
      return "aiHub.defaults.unsetOff";
  }
}

// ---------------------------------------------------------------------------
// 입력 사실과 분류
// ---------------------------------------------------------------------------

export type AiBrain = "subscription" | "team_key" | "external" | "personal_key";
export type AiCallableBy = "owner" | "everyone";
export type AiCostOwner = "owner" | "team" | "external";

/**
 * 서버 `brain_unavailable_reason` 의 값. Claude Code 구독 대행(서버가 사용자 대신 구독 세션에
 * 말을 거는 길)이 Anthropic 약관 확인 전까지 꺼져 있을 때 서버가 내려준다
 * (`momo_agent::CLAUDE_SUBSCRIPTION_AGENT_PAUSED`, #3401). 모르는 값은 상태를 만들지 않는다.
 */
export const CLAUDE_SUBSCRIPTION_AGENT_PAUSED = "claude_subscription_agent_paused";
export type AiHarness = "claude_code" | "codex";
export type AiOwnership = "mine" | "other" | "unknown";

/**
 * 에이전트 한 명에 대해 클라이언트가 가진 사실. 모든 필드가 선택이다.
 *
 * 앞 묶음은 AIH-2 의 미래 필드이고 서버 값(문자열)을 그대로 받는다. 모르는 값은
 * 부재와 같다. 뒤 묶음은 오늘 서버가 이미 내려주는 값이다.
 */
export interface AiAgentFacts {
  // --- AIH-2 (아직 서버에 없음) ---
  brain?: string | null;
  callableBy?: string | null;
  /** 소유자 표시 이름(멤버 표시 이름). */
  ownerDisplayName?: string | null;
  hostOnline?: boolean | null;
  /** `brain_unavailable_reason`. 있으면 이 에이전트의 brain 이 지금은 답하지 않는다는 서버의 말. */
  brainUnavailableReason?: string | null;
  // --- 오늘 있는 값 ---
  /** `RosterMember.ownerHumanId`. */
  ownerHumanId?: string | null;
  /** `HostedAgentConnection.invocationScope`. */
  invocationScope?: string | null;
  /** `HostedAgentConnection.subscriptionHarness`. */
  subscriptionHarness?: string | null;
  /**
   * 호스티드 연결(외부 에이전트)이 있는가. true=있음, false=연결 목록을 읽었고 없음,
   * undefined=읽지 못함. false 와 undefined 는 다른 사실이다.
   */
  hostedConnection?: boolean | null;
  /** 팀 키 줄의 괄호 안(예: Anthropic). 있을 때만 쓴다. */
  providerLabel?: string | null;
}

export interface AiViewer {
  /** 보는 사람의 사람 멤버 id. 없으면 소유 여부를 모른다. */
  humanId?: string | null;
}

export interface AiAgentClassification {
  brain: AiBrain | "unknown";
  /** brain 을 서버가 말했는지, 오늘 값에서 추론했는지, 모르는지. */
  brainSource: "server" | "inferred" | "unknown";
  harness: AiHarness | null;
  callableBy: AiCallableBy | "unknown";
  cost: AiCostOwner | "unknown";
  ownership: AiOwnership;
  ownerName: string | null;
  hostOnline: boolean | null;
  /** 서버가 알려준 사유 중 이 모듈이 아는 것만. 모르는 사유는 null. */
  unavailableReason: typeof CLAUDE_SUBSCRIPTION_AGENT_PAUSED | null;
  providerLabel: string | null;
}

const BRAINS: readonly AiBrain[] = ["subscription", "team_key", "external", "personal_key"];

function cleanName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

function toBrain(raw: string | null | undefined): AiBrain | null {
  return BRAINS.find((brain) => brain === raw) ?? null;
}

function toHarness(raw: string | null | undefined): AiHarness | null {
  return raw === "claude_code" || raw === "codex" ? raw : null;
}

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function classifyAiAgent(facts: AiAgentFacts, viewer: AiViewer = {}): AiAgentClassification {
  const harness = toHarness(facts.subscriptionHarness);

  let brain: AiBrain | null = toBrain(facts.brain);
  let brainSource: AiAgentClassification["brainSource"] = brain ? "server" : "unknown";
  if (!brain) {
    if (facts.invocationScope === "owner_only" || harness) brain = "subscription";
    else if (facts.hostedConnection === true) brain = "external";
    else if (facts.hostedConnection === false) brain = "team_key";
    if (brain) brainSource = "inferred";
  }

  // 구독은 서버 값과 무관하게 소유자만. 그 밖에는 서버 값 > 오늘 값 > brain 에서 유도.
  let callableBy: AiCallableBy | "unknown";
  // 개인 키도 발급받은 사람의 본인 전용 에이전트만 쓴다(#3396, 서버가 팀 키로 대신하지 않는다).
  if (brain === "subscription" || brain === "personal_key") callableBy = "owner";
  // 서버(`callable_by`)는 `owner_only` | `everyone` 을 내려준다. 코어 안에서는 `owner` 로 읽는다.
  else if (facts.callableBy === "owner" || facts.callableBy === "owner_only") callableBy = "owner";
  else if (facts.callableBy === "everyone") callableBy = "everyone";
  else if (facts.invocationScope === "owner_only") callableBy = "owner";
  else if (facts.invocationScope === "workspace") callableBy = "everyone";
  else if (brain === "team_key" || brain === "external") callableBy = "everyone";
  else callableBy = "unknown";

  const cost: AiAgentClassification["cost"] =
    brain === "subscription" || brain === "personal_key" ? "owner" : brain === "team_key" ? "team" : brain === "external" ? "external" : "unknown";

  let ownership: AiOwnership = "unknown";
  const ownerId = cleanName(facts.ownerHumanId);
  const viewerId = cleanName(viewer.humanId);
  if (ownerId && viewerId) ownership = sameId(ownerId, viewerId) ? "mine" : "other";

  return {
    brain: brain ?? "unknown",
    brainSource,
    harness,
    callableBy,
    cost,
    ownership,
    ownerName: cleanName(facts.ownerDisplayName),
    hostOnline: typeof facts.hostOnline === "boolean" ? facts.hostOnline : null,
    // 이 사유는 Claude 구독 대행에만 붙는다. 다른 brain 에 잘못 내려와도 「문의 중」을 만들지 않는다.
    unavailableReason:
      brain === "subscription" && facts.brainUnavailableReason === CLAUDE_SUBSCRIPTION_AGENT_PAUSED ? facts.brainUnavailableReason : null,
    providerLabel: cleanName(facts.providerLabel),
  };
}

// ---------------------------------------------------------------------------
// 라벨
// ---------------------------------------------------------------------------

export const HARNESS_LABEL: Readonly<Record<AiHarness, string>> = {
  claude_code: LOCAL_TOOL_NAME.claude,
  codex: LOCAL_TOOL_NAME.codex,
};

/** 화면 문장을 사전에서 꺼내는 함수(언어 서비스의 `formatMessage`). 화면이 그리는 언어로 넘긴다(#6831). */
type FormatMessage = LocaleService["formatMessage"];

/** 은/는 같은 조사는 받침으로 가려 `josa`로 넘기고, 사전의 `select`가 고른다(한국어 값만 쓴다). */
function josaOf(name: string): "final" | "other" {
  return takesFinalForm(name) ? "final" : "other";
}

/** 에이전트 상태 칸의 서버 사유 표시. 회색(muted) 한 가지 톤이다. */
export interface AiAgentStatusLabel {
  label: string;
  tone: "muted";
  /** 칩 옆 보조 줄 · 툴팁 본문. */
  detail: string;
}

/** 「문의 중」 상태의 사전 키(#6831). `aiAgentLabels`가 화면 언어로 푼다. */
export const AI_AGENT_PAUSED_STATUS_KEYS = {
  label: "aiHub.status.inquiry",
  tone: "muted",
  detail: "aiHub.labels.pausedDetail",
} as const satisfies { label: PlainMessageKey; tone: "muted"; detail: PlainMessageKey };

export interface AiAgentLabels {
  /** 표 「쓰는 AI」 열. */
  brain: string | null;
  /** 표 「부를 수 있는 사람」 열(칩). */
  callable: string | null;
  /** 표 「비용」 열. */
  cost: string | null;
  /** 표 「상태」 열의 맥 켜짐/꺼짐. 구독 에이전트가 아니거나 모르면 null. */
  host: { label: string; detail: string | null } | null;
  /**
   * 서버가 이 에이전트의 brain 이 지금 답하지 않는다고 알린 경우의 상태(회색 칩 + 설명).
   * 이게 있으면 `host`(맥 켜짐/꺼짐)는 null 이다: 맥을 켜도 답하지 않으니 「켜지면 답해요」를 말하지 않는다.
   */
  status: AiAgentStatusLabel | null;
  /** 멘션 후보의 보조 줄(`쓰는 AI · 부를 수 있는 사람`). null 이면 줄을 그리지 않는다. */
  mentionLine: string | null;
  /** 멘션 후보 오른쪽 칩. */
  mentionBadge: string | null;
  /**
   * 보조 줄이 한 줄로 접히는 큰 글자용: **상태(문의 중·맥 꺼짐)를 앞에** 둔 같은 사실.
   * 말줄임은 꼬리를 자르므로 「문의 중」/「맥 꺼짐」이 꼬리에 있으면 정작 둘을 가르는 말이 사라진다.
   * 상태가 없으면 `mentionLine` 과 같다.
   */
  mentionLineStatusFirst: string | null;
  /** 멘션 후보에 자물쇠를 붙이고 흐리게: 보는 사람이 못 부르는 에이전트. */
  lockedForViewer: boolean;
}

/**
 * 표 · 멘션 후보의 칸 문장. 보조 줄은 여러 문장을 한 틀에 넣어 만들므로 화면 언어의 `formatMessage`를 받는다(#6831).
 * 소유자 이름을 알면 「<이름> 님」, 모르면 「만든 사람」 꼴의 키를 고른다(이름을 값으로 넣고 말은 사전에 둔다).
 */
export function aiAgentLabels(formatMessage: FormatMessage, c: AiAgentClassification): AiAgentLabels {
  const mine = c.ownership === "mine";
  const other = c.ownership === "other";
  // 소유자 이름을 알거나 남의 것이면 이름(또는 「만든 사람」)으로 말한다. 둘 다 아니면 중립.
  const named = c.ownerName !== null || other;
  const owner = c.ownerName;
  const harness = c.harness ? HARNESS_LABEL[c.harness] : null;
  const onlyOwner = () =>
    owner ? formatMessage("aiHub.labels.onlyOwnerNamed", { owner }) : formatMessage("aiHub.labels.onlyOwnerCreator");
  const onlyMe = () => formatMessage("aiHub.labels.onlyMe");
  const anyone = () => formatMessage("aiHub.labels.anyone");

  let brain: string | null = null;
  let callable: string | null = null;
  let cost: string | null = null;
  let mentionBrain: string | null = null;
  let mentionCallable: string | null = null;
  let mentionBadge: string | null = null;

  switch (c.brain) {
    case "subscription": {
      const mySub = formatMessage("aiHub.labels.mySubscription");
      const personalSub = formatMessage("aiHub.labels.personalSubscription");
      brain = harness
        ? formatMessage(mine ? "aiHub.labels.mySubscriptionHarness" : "aiHub.labels.personalSubscriptionHarness", { harness })
        : mine
          ? mySub
          : personalSub;
      callable = mine ? onlyMe() : onlyOwner();
      cost = mine
        ? mySub
        : owner
          ? formatMessage("aiHub.labels.costOwnerNamed", { owner })
          : formatMessage("aiHub.labels.costOwnerCreator");
      mentionBrain = mine
        ? mySub
        : named
          ? owner
            ? formatMessage("aiHub.labels.ownerSubscriptionNamed", { owner })
            : formatMessage("aiHub.labels.ownerSubscriptionCreator")
          : personalSub;
      mentionCallable = mine
        ? formatMessage("aiHub.labels.callableOnlyMe")
        : owner
          ? formatMessage("aiHub.labels.callableOnlyOwnerNamed", { owner })
          : formatMessage("aiHub.labels.callableOnlyOwnerCreator");
      mentionBadge = mine ? mySub : named ? onlyOwner() : personalSub;
      break;
    }
    case "personal_key": {
      // 운영자가 사람마다 발급한 API 키. 그 사람의 본인 전용 에이전트만 쓴다. 구독이 아니다.
      const personalKey = formatMessage("aiHub.labels.personalKey");
      brain = personalKey;
      callable = mine ? onlyMe() : onlyOwner();
      cost = personalKey;
      mentionBrain = personalKey;
      mentionCallable = mine ? onlyMe() : onlyOwner();
      mentionBadge = personalKey;
      break;
    }
    case "team_key": {
      const teamKey = formatMessage("aiHub.labels.teamKey");
      brain = c.providerLabel
        ? formatMessage("aiHub.labels.teamAiKeyProvider", { provider: c.providerLabel })
        : formatMessage("aiHub.labels.teamAiKey");
      callable = anyone();
      cost = formatMessage("aiHub.labels.costTeam");
      mentionBrain = teamKey;
      mentionCallable = anyone();
      mentionBadge = teamKey;
      break;
    }
    case "external": {
      const external = formatMessage("aiHub.labels.external");
      brain = formatMessage("aiHub.labels.externalSelfRun");
      callable = anyone();
      cost = formatMessage("aiHub.labels.costExternal");
      mentionBrain = external;
      mentionCallable = anyone();
      mentionBadge = external;
      break;
    }
    default:
      break;
  }

  // brain 을 모르는 채 callable 만 아는 경우(서버가 callable_by 만 내려준 경우)에도
  // 표의 칩은 그린다. 보조 줄은 두 값을 다 알 때만.
  if (callable === null && c.callableBy === "everyone") callable = anyone();
  if (callable === null && c.callableBy === "owner") callable = onlyOwner();

  const status: AiAgentStatusLabel | null =
    c.unavailableReason === CLAUDE_SUBSCRIPTION_AGENT_PAUSED
      ? {
          label: formatMessage(AI_AGENT_PAUSED_STATUS_KEYS.label),
          tone: AI_AGENT_PAUSED_STATUS_KEYS.tone,
          detail: formatMessage(AI_AGENT_PAUSED_STATUS_KEYS.detail),
        }
      : null;

  // 「문의 중」이면 맥 상태는 말하지 않는다(위 status 주석).
  let host: AiAgentLabels["host"] = null;
  const hostOff = status === null && c.brain === "subscription" && c.hostOnline === false;
  if (status === null && c.brain === "subscription" && c.hostOnline === true) {
    host = { label: formatMessage(mine ? "aiHub.labels.myMacOn" : "aiHub.labels.macOn"), detail: null };
  } else if (hostOff) {
    host = { label: formatMessage("aiHub.labels.macOff"), detail: formatMessage("aiHub.labels.macOffDetail") };
  }

  const statusWord = status ? status.label : hostOff && host ? host.label : null;
  const mentionLine =
    mentionBrain !== null && mentionCallable !== null
      ? statusWord !== null
        ? formatMessage("aiHub.labels.mentionLineStatus", { brain: mentionBrain, callable: mentionCallable, status: statusWord })
        : formatMessage("aiHub.labels.mentionLine", { brain: mentionBrain, callable: mentionCallable })
      : null;

  return {
    brain,
    callable,
    cost,
    host,
    status,
    mentionLine,
    mentionBadge,
    mentionLineStatusFirst:
      mentionLine !== null && statusWord !== null && mentionBrain !== null && mentionCallable !== null
        ? formatMessage("aiHub.labels.mentionLineStatusFirst", {
            status: statusWord,
            brain: mentionBrain,
            callable: mentionCallable,
          })
        : mentionLine,
    lockedForViewer: (c.brain === "subscription" || c.brain === "personal_key") && other,
  };
}

// ---------------------------------------------------------------------------
// 안내 문구 (보낸 사람에게만 보이는 정적 문구)
// ---------------------------------------------------------------------------

/** 비소유자가 부를 수 없는 에이전트인가(구독 · 개인 키 + 남의 것). */
function isNonOwnerLocked(c: AiAgentClassification): boolean {
  return (c.brain === "subscription" || c.brain === "personal_key") && c.ownership === "other";
}

/**
 * 비소유자가 구독 에이전트를 멘션한 뒤 타임라인에 보이는 안내(나만 보여요).
 * 비소유자가 아니거나 구독 에이전트가 아니면 null. 팀 에이전트가 없으면 앞 문장만.
 */
export function nonOwnerNotice(
  formatMessage: FormatMessage,
  c: AiAgentClassification,
  agentName: string,
  teamAgentName?: string | null
): string | null {
  if (!isNonOwnerLocked(c)) return null;
  const base = {
    agent: agentName,
    josa: josaOf(agentName),
    kind: c.brain === "personal_key" ? "personalKey" : "subscription",
  } as const;
  const team = cleanName(teamAgentName);
  const owner = c.ownerName;
  if (owner) {
    return team
      ? formatMessage("aiHub.notice.nonOwnerTeamNamed", { ...base, owner, team })
      : formatMessage("aiHub.notice.nonOwnerNamed", { ...base, owner });
  }
  return team
    ? formatMessage("aiHub.notice.nonOwnerTeamCreator", { ...base, team })
    : formatMessage("aiHub.notice.nonOwnerCreator", base);
}

/** 작성 중 composer 위 한 줄에서 가장 먼저 읽혀야 하는 말의 사전 키(큰 글자에서 꼬리가 잘려도 남는다). */
export const COMPOSER_WILL_NOT_ANSWER_KEY = "aiHub.notice.willNotAnswer" satisfies PlainMessageKey;

/**
 * 작성 중 composer 위 한 줄. 비소유자일 때만.
 * `essentialFirst`: 큰 글자에서 두 줄에 안 드는 폰용 — 「보내도 답하지 않아요」를 문장 앞으로 올린다.
 */
export function nonOwnerComposerNotice(
  formatMessage: FormatMessage,
  c: AiAgentClassification,
  agentName: string,
  essentialFirst = false
): string | null {
  if (!isNonOwnerLocked(c)) return null;
  const values = { agent: agentName, josa: josaOf(agentName), order: essentialFirst ? "essentialFirst" : "reasonFirst" } as const;
  return c.ownerName
    ? formatMessage("aiHub.notice.composerNonOwnerNamed", { ...values, owner: c.ownerName })
    : formatMessage("aiHub.notice.composerNonOwnerCreator", values);
}

/** 구독 에이전트의 맥이 꺼져 있을 때. 어떤 경우에도 팀 키로 대신한다고 하지 않는다. */
export function hostOfflineNotice(formatMessage: FormatMessage, c: AiAgentClassification): string | null {
  if (c.brain !== "subscription" || c.hostOnline !== false || c.unavailableReason !== null) return null;
  if (c.ownership === "mine") return formatMessage("aiHub.notice.hostOfflineMine");
  return c.ownerName
    ? formatMessage("aiHub.notice.hostOfflineNamed", { owner: c.ownerName })
    : formatMessage("aiHub.notice.hostOfflineCreator");
}

// ---------------------------------------------------------------------------
// 에이전트 기본 이름 (결재 2026-10-03, 플랜 §10-2)
// ---------------------------------------------------------------------------

/** 서버 `DISPLAY_NAME_MAX`(문자 수)와 같다. 기본 이름이 그 한도를 넘지 않게 한다. */
const NAME_MAX_CHARS = 100;

function nameToken(raw: string | null | undefined): string {
  return (raw ?? "")
    .trim()
    .replace(/^@+/, "")
    .replace(/\s+/g, "-")
    .replace(/\p{Cc}/gu, "");
}

export interface DefaultAgentNameInput {
  /** 만드는 사람의 표시 이름. */
  displayName: string;
  harness: AiHarness;
  /** 이미 쓰는 이름·핸들 전부. 대소문자는 가리지 않는다. */
  takenNames: readonly string[];
  /** 이 맥의 기기 이름. `multipleDevices` 일 때만 쓴다. */
  deviceName?: string | null;
  /** 이 사람이 에이전트를 만든 맥이 여러 대인가. */
  multipleDevices?: boolean;
}

/**
 * `<표시이름>-claude` / `-codex`. 맥이 여러 대면 뒤에 `-<기기이름>`. 겹치면 `-2`, `-3`.
 * 만들기 전에 사용자가 고칠 수 있는 기본값일 뿐이고, 최종 검증은 서버 몫이다.
 */
export function defaultAgentName(input: DefaultAgentNameInput): string {
  const who = nameToken(input.displayName) || "me";
  const kind = input.harness === "codex" ? "codex" : "claude";
  const device = input.multipleDevices ? nameToken(input.deviceName) : "";
  const tail = device ? `-${kind}-${device}` : `-${kind}`;

  // 한도에 걸리면 표시이름 쪽을 깎는다. 꼬리(종류·기기)가 이름의 뜻이다.
  // `-99` 같은 중복 번호가 붙을 자리 5자를 남긴다.
  const roomForWho = Math.max(1, NAME_MAX_CHARS - [...tail].length - 5);
  const base = `${[...who].slice(0, roomForWho).join("")}${tail}`;

  const taken = new Set(input.takenNames.map((name) => name.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// ---------------------------------------------------------------------------
// 옛 말 → 새 말 (AIH-10 grep 게이트의 입력)
// ---------------------------------------------------------------------------

export interface LegacyTermEntry {
  /** 사용자에게 보이는 글에서 없애거나 바꿀 말. */
  old: string;
  /** 대신 쓸 말. */
  next: string;
  /**
   * true: 사용자에게 보이는 글에 이 글자열이 있으면 그대로 위반(grep 게이트 대상).
   * false: 새 문구도 같은 글자를 쓰거나(「팀 키」, 「개인 구독」), 다른 뜻으로 흔히 쓰여서
   * 글자 검사로는 판정할 수 없다. 사람이 문맥으로 본다.
   */
  grepGate: boolean;
  note?: string;
}

// design-preflight-allow: 옛 말을 정의하는 표. 게이트(design_preflight_ast.mjs loadLegacyTerms)의 정본이라 옛 말 글자가 여기 있어야 한다(#3445)
export const LEGACY_TERM_MAP: readonly LegacyTermEntry[] = [
  { old: "AI 연결", next: "AI", grepGate: true, note: "허브 이름으로 흡수" },
  { old: "합류", next: "만들기 · 초대", grepGate: true, note: "합류시키기 포함. 화면에서 쓰지 않아요" },
  { old: "호스티드 에이전트", next: "에이전트", grepGate: true },
  { old: "구독 에이전트", next: "에이전트", grepGate: true, note: "쓰는 AI 열이 내 구독을 말해요" },
  { old: "owner_only", next: "부를 수 있는 사람", grepGate: true, note: "코드·API 값은 유지, 화면 문구만" },
  { old: "오너 전용", next: "부를 수 있는 사람", grepGate: true },
  { old: "소유자 전용", next: "부를 수 있는 사람", grepGate: true },
  { old: "본인 1인", next: "부를 수 있는 사람", grepGate: true },
  { old: "과금", next: "비용", grepGate: true },
  { old: "사용량 소스", next: "비용", grepGate: true },
  { old: "팀 연결", next: "팀 AI 키", grepGate: true },
  { old: "팀 API 키", next: "팀 AI 키", grepGate: true },
  { old: "팀 기본", next: "기본 AI", grepGate: true },
  { old: "운영자 설정", next: "팀 AI 키", grepGate: true },
  { old: "앱 명령", next: "기본 AI (기능 이름은 평문)", grepGate: true },
  { old: "원격 작업 기본 계정", next: "기본 AI (기능 이름은 평문)", grepGate: true },
  { old: "팀 에이전트 대답", next: "기본 AI (기능 이름은 평문)", grepGate: true },
  { old: "로컬 터미널 새 세션", next: "기본 AI (기능 이름은 평문)", grepGate: true },
  { old: "로컬 터미널 기본 로그인", next: "내 AI 계정", grepGate: true },
  { old: "구독 추가", next: "내 AI 계정", grepGate: true },
  { old: "1회용 연결 값", next: "외부 에이전트 연결", grepGate: true, note: "발급 화면에서만 사용" },
  { old: "오너", next: "소유자", grepGate: true, note: "워크스페이스 역할 이름은 화면에서 「소유자」로 써요" },
  { old: "구독 붙이기", next: "에이전트 만들기", grepGate: true },
  { old: "owner·admin", next: "소유자·관리자", grepGate: true, note: "한글 문장 안의 영문 역할 이름" },
  { old: "뿌리", next: "서명 기기", grepGate: true, note: "서명을 맡는 맥은 「서명 기기」로 써요(#3573)" },
  { old: "붙인 세션", next: "QR로 연결한 로그인", grepGate: true },
  { old: "내 계정", next: "내 AI 계정", grepGate: false, note: "프로필 화면의 「내 계정」과 겹쳐요" },
  { old: "이 맥", next: "내 AI 계정", grepGate: false, note: "「이 맥의 Claude Code」 같은 정상 문장이 있어요" },
  { old: "구독", next: "내 AI 계정 · 내 구독", grepGate: false, note: "새 문구도 「내 구독」을 써요" },
  { old: "개인 구독", next: "내 AI 계정", grepGate: false, note: "남의 구독을 말하는 새 문구가 이 글자를 써요" },
  { old: "내 설정", next: "내 AI 계정", grepGate: false },
  { old: "팀 키", next: "팀 AI 키", grepGate: false, note: "멘션 칩 「팀 키」는 새 문구예요" },
  { old: "로그인", next: "내 AI 계정 (Claude Code로 로그인)", grepGate: false, note: "단독 사용만 바꿔요" },
  { old: "봇", next: "에이전트", grepGate: false, note: "「호스티드 봇 초대」 이름은 유지해요" },
  { old: "웹훅", next: "채널로 들어오는 주소", grepGate: false, note: "상세 화면 괄호 안은 허용" },
  { old: "이벤트 구독", next: "밖으로 보내는 알림", grepGate: false, note: "상세 화면 괄호 안은 허용" },
  { old: "에이전트 자격", next: "외부 에이전트 연결", grepGate: false, note: "상세 화면 괄호 안은 허용" },
  { old: "MCP", next: "외부 에이전트 연결", grepGate: false, note: "외부 에이전트 연결 상세 괄호 안에서만" },
  { old: "Agent Port", next: "외부 에이전트 연결", grepGate: false, note: "외부 에이전트 연결 상세 괄호 안에서만" },
];

/**
 * 글에 남은 옛 말(grepGate 항목만)을 찾는다. AIH-10 의 게이트가 쓰고, 이 모듈의
 * 새 문구가 옛 말을 되살리지 않는다는 시험이 쓴다.
 */
export function findLegacyTerms(text: string): LegacyTermEntry[] {
  return LEGACY_TERM_MAP.filter((entry) => entry.grepGate && text.includes(entry.old));
}

// ---------------------------------------------------------------------------
// 허브 구획과 주소 (AIH-3, #3393, 플랜 §1·§7)
// ---------------------------------------------------------------------------

export type AiHubSectionId = "accounts" | "teamKeys" | "agents" | "external";

export interface AiHubSection {
  id: AiHubSectionId;
  /** 허브 안 상대 주소가 아니라 앱의 절대 주소(해시 라우터 기준). */
  path: string;
  /** 용어집 이름. 화면의 제목이다. */
  glossaryId: AiGlossaryId;
  /** ⌘K 항목의 검색 낱말. */
  keywords: readonly string[];
}

export const AI_HUB_PATH = "/ai";

export const AI_HUB_SECTIONS: readonly AiHubSection[] = [
  { id: "accounts", path: "/ai/accounts", glossaryId: "myAiAccount", keywords: ["구독", "로그인", "claude", "codex", "api 키"] },
  { id: "teamKeys", path: "/ai/team-keys", glossaryId: "teamAiKey", keywords: ["팀", "api 키", "기본 ai", "운영자"] },
  { id: "agents", path: "/ai/agents", glossaryId: "agent", keywords: ["에이전트", "비용", "부를 수 있는 사람"] },
  { id: "external", path: "/ai/external", glossaryId: "externalConnection", keywords: ["앱", "웹훅", "이벤트", "mcp", "외부"] },
];

export function aiHubSection(id: AiHubSectionId): AiHubSection {
  const found = AI_HUB_SECTIONS.find((section) => section.id === id);
  if (!found) throw new Error(`unknown AI hub section: ${id}`);
  return found;
}

export const AI_HUB_MEMORY_PATH = "/ai/memory";

export type AiHubTabId = "overview" | AiHubSectionId | "memory";
export type AiHubTabSlot = "main" | "trailing";

export interface AiHubTabSpec {
  readonly id: AiHubTabId;
  /** 이동할 라우트 주소. */
  readonly path: string;
  /** 화면에 보이는 탭 이름 사전 키(용어집 낱말과 따로 읽는다, ADR-0198 증보 3). */
  readonly labelKey: PlainMessageKey;
  /** 줄 앞쪽 묶음(`main`)인지 오른쪽 끝 개인 전용 칸(`trailing`)인지. */
  readonly slot: AiHubTabSlot;
  /** 하위 경로(`/ai/external/...`)까지 이 탭에 묶는가. */
  readonly matchSubpaths: boolean;
}

/** AI 화면 한 줄 탭 `<nav>` 랜드마크 이름 사전 키(ADR-0198 증보 3). */
export const AI_HUB_TABS_NAV_LABEL_KEY: PlainMessageKey = "aiHub.tabs.navLabel";

/**
 * AI 화면 한 줄 탭 차례와 자리(ADR-0198 증보 3, 시안 10 H1 · H5).
 * - 앞 다섯 칸: 개요 · 에이전트 · 모델과 키 · 외부 연결 · 기억
 * - 줄 끝 칸: 내 도구(구분선과 사람 아이콘 뒤)
 * - 서버가 팀 기억을 싣지 않는 환경에서는 `aiHubTabs({ memoryProvided: false })`로 「기억」 탭을 접는다.
 * - 탭 이름 「모델과 키」는 용어집 낱말(「팀 AI 키」)과 따로 사전 키로 읽는다.
 */
export const AI_HUB_TABS: readonly AiHubTabSpec[] = [
  { id: "overview", path: AI_HUB_PATH, labelKey: "aiHub.tabs.overview", slot: "main", matchSubpaths: false },
  { id: "agents", path: aiHubSection("agents").path, labelKey: "aiHub.tabs.agents", slot: "main", matchSubpaths: false },
  { id: "teamKeys", path: aiHubSection("teamKeys").path, labelKey: "aiHub.tabs.modelsAndKeys", slot: "main", matchSubpaths: false },
  { id: "external", path: aiHubSection("external").path, labelKey: "aiHub.tabs.external", slot: "main", matchSubpaths: true },
  { id: "memory", path: AI_HUB_MEMORY_PATH, labelKey: "aiHub.tabs.memory", slot: "main", matchSubpaths: false },
  { id: "accounts", path: aiHubSection("accounts").path, labelKey: "aiHub.tabs.myTools", slot: "trailing", matchSubpaths: false },
];

/**
 * 현재 환경에 보이는 AI 화면 한 줄 탭 목록(ADR-0198 증보 3).
 * 팀 기억을 싣지 않는 서버에서는 「기억」 탭을 접어 다섯 칸을 돌려준다.
 */
export function aiHubTabs(options?: { memoryProvided?: boolean }): readonly AiHubTabSpec[] {
  if (options?.memoryProvided === false) {
    return AI_HUB_TABS.filter((tab) => tab.id !== "memory");
  }
  return AI_HUB_TABS;
}

/**
 * 현재 `/ai/*` 경로에서 고른 탭 id를 푼다. React Router의 `<Routes>` 매칭과 같은 규칙이다:
 * - `matchSubpaths: true`(`external`)는 `/ai/external`과 `/ai/external/...` 모두 매칭한다.
 * - 나머지 구획 탭은 해당 주소(`/ai/agents`, `/ai/memory` 등)와 끝 슬래시만 매칭한다.
 * - 팀 기억을 싣지 않는 환경(`memoryProvided: false`)에서는 `/ai/memory`도 개요(`overview`)로 접힌다.
 * - `/ai`, `/ai/`, 그리고 알 수 없는 `/ai/...` 주소는 모두 개요(`overview`)다.
 */
export function resolveAiHubTab(
  pathname: string,
  options?: { memoryProvided?: boolean }
): AiHubTabId {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const tab of aiHubTabs(options)) {
    if (tab.id === "overview") continue;
    if (normalized === tab.path) return tab.id;
    if (tab.matchSubpaths && normalized.startsWith(`${tab.path}/`)) return tab.id;
  }
  return "overview";
}

/**
 * 「같은 서버의 Hermes」 카드를 표시하는 AI 화면 구획 판정(ADR-0203 증보 2026-12-05, #6554).
 * 개요(`overview`)와 「모델과 키」(`teamKeys`) 두 곳에만 세운다.
 */
export function showsCohostedHermesInAiHubTab(tab: AiHubTabId): boolean {
  return tab === "overview" || tab === "teamKeys";
}

/** 옛 입구(설정 섹션 id)가 옮겨 간 허브 구획. 설정 쪽의 한 줄 링크가 쓴다. */
export const AI_HUB_FROM_SETTINGS: Readonly<Record<string, AiHubSectionId>> = {
  ai: "accounts",
  agents: "external",
  plugins: "external",
  webhooks: "external",
  events: "external",
};

/** 허브 화면과 옛 입구의 안내 문구 사전 키 (플랜 §7, #6831). 한 줄 탭 문구는 `AI_HUB_TABS`·사전 키를 쓴다. */
export const AI_HUB_NAV_KEYS = {
  movedToHub: "aiHub.nav.movedToHub",
  movedToHubAction: "aiHub.nav.openInAi",
  agentsPageLine: "aiHub.nav.agentsPageLine",
  openAiAction: "aiHub.nav.openInAi",
  paneNote: "aiHub.nav.paneNote",
} as const satisfies Record<string, PlainMessageKey>;

/** 허브 개요 카드의 고유 이름(문구가 아니다). 팀 키 연결 종류는 서버가 알려준 와이어 이름일 때만 쓴다. */
export const AI_HUB_OVERVIEW_COPY = {
  providerLabel: {
    anthropic: "Anthropic",
    openai: "OpenAI",
  },
} as const;

/**
 * 허브 개요 카드의 문구 사전 키(#6831). 숫자가 없으면 없다고 말하고 0으로 채우지 않는다.
 * 수가 끼는 말(「3명」 · 「6개」)은 `aiHub.overview.countPeople` · `countItems`를 바로 쓴다.
 */
export const AI_HUB_OVERVIEW_KEYS = {
  cardBadge: {
    accounts: "aiHub.overview.personalOnly",
    teamKeys: "aiHub.overview.sharedByTeam",
  },
  openLink: {
    accounts: "aiHub.overview.openMyTools",
    teamKeys: "aiHub.overview.openTeamKeys",
    agents: "aiHub.overview.openAgents",
    external: "aiHub.overview.openExternal",
  },
  chip: {
    ready: "aiHub.overview.chipReady",
    loginNeeded: "aiHub.overview.chipLoginNeeded",
    checking: "aiHub.overview.chipChecking",
    connected: "common.state.connected",
    notConnected: "aiHub.overview.chipNotConnected",
    desktopOnly: "aiHub.overview.chipDesktopOnly",
    operatorOnly: "aiHub.overview.chipOperatorOnly",
    readFailed: "aiHub.overview.chipReadFailed",
    onlyMe: "aiHub.overview.chipOnlyMe",
    everyone: "aiHub.overview.chipEveryone",
    kindUnknown: "aiHub.overview.chipKindNotKnown",
  },
  nextAction: {
    loginNeeded: "aiHub.overview.nextLoginNeeded",
    goAccounts: "aiHub.overview.nextGoMyTools",
  },
  webNote: "aiHub.overview.webNote",
  createAgent: "aiHub.overview.createAgent",
} as const satisfies PlainKeyTree;

// ---------------------------------------------------------------------------
// 내 AI 계정 구획 (AIH-4, #3399)
// ---------------------------------------------------------------------------

/** 내 AI 계정 구획 문구의 사전 키(#6831). */
export const AI_HUB_ACCOUNTS_KEYS = {
  /** 데스크탑 머리 아래 한 줄(시안 2-a). */
  desktopSubtitle: "aiHub.accounts.desktopSubtitle",
  /** 웹 머리 아래 한 줄(시안 2-b). */
  webSubtitle: "aiHub.accounts.webSubtitle",
  subscriptionHead: "aiHub.accounts.subscriptionHead",
  subscriptionScope: "aiHub.accounts.subscriptionScope",
  /** 구독 줄 옆 연결된 에이전트가 없을 때. */
  noAgent: "aiHub.accounts.noAgent",
  /** 웹: 로그인은 못 하지만 길이 있다(막다른 길 금지). */
  web: {
    myAgentsHead: "aiHub.accounts.myAgentsHead",
    myAgentsScope: "aiHub.accounts.myAgentsScope",
    myAgentsEmpty: "aiHub.accounts.myAgentsEmpty",
    myAgentsLoading: "aiHub.accounts.myAgentsLoading",
    myAgentsFailed: "aiHub.accounts.myAgentsFailed",
    apiKeyNote: "aiHub.accounts.webApiKeyNote",
  },
  /** 폰: 같은 상태를 작게. */
  phone: {
    myAgentsHead: "aiHub.accounts.myAgentsHead",
    apiKeyNote: "aiHub.accounts.phoneApiKeyNote",
  },
} as const satisfies PlainKeyTree;

/** 데스크탑 앱을 받는 곳과 이미 설치한 앱을 여는 주소(`oort` 스킴은 tauri.conf.json deep-link). */
export const AI_HUB_DESKTOP_APP = {
  downloadUrl: "https://github.com/yeomyeonggeori/oort/releases/latest",
  openUrl: "oort://open",
} as const;

/** 구독 줄 옆의 「에이전트 @이름」 또는 「아직 에이전트 없음」. */
export function subscriptionAgentText(
  agentName: string | null | undefined
): MessageRef<"aiHub.accounts.agentNamed" | "aiHub.accounts.noAgent"> {
  const name = cleanName(agentName)?.replace(/^@/, "") ?? null;
  return name ? { key: "aiHub.accounts.agentNamed", values: { name } } : { key: AI_HUB_ACCOUNTS_KEYS.noAgent };
}

export type SubscriptionAgentTone = "ok" | "neutral";

export interface SubscriptionAgentStatus {
  /** 줄 오른쪽 칩(사전 키). 에이전트가 없으면 null. */
  chip: { textKey: PlainMessageKey; tone: SubscriptionAgentTone } | null;
  /** 칩으로 못 담는 설명 한 줄(사전 키). 없으면 null. */
  detailKey: PlainMessageKey | null;
  /** 이 구독 에이전트를 지금 부를 수 있다고 말해도 되는가. */
  callable: boolean;
}

/**
 * Claude 구독 에이전트 대행 보수 모드 (#3397, owner 2026-10-03). Anthropic 해석 답이 올 때까지
 * oort가 `claude -p`/ACP로 대신 구동하는 @내-claude는 「회색 · 문의 중」이다. 오류가 아니다.
 * 서버가 대행을 명시적으로 켠 값(`claudeDriveEnabled === true`)을 내려줄 때만 풀린다. 값이 없거나
 * 모르면 보수 모드다(AIH-2 전에는 서버 필드가 없다). Codex는 영향이 없다.
 * 내 작업의 직접 PTY 로그인은 이 상태와 무관하다.
 */
export function subscriptionAgentStatus(
  harness: AiHarness,
  hasAgent: boolean,
  opts: { claudeDriveEnabled?: boolean | null } = {}
): SubscriptionAgentStatus {
  if (harness === "claude_code" && opts.claudeDriveEnabled !== true) {
    return {
      chip: hasAgent ? { textKey: "aiHub.status.inquiry", tone: "neutral" } : null,
      detailKey: "aiHub.accounts.claudeDrivePausedDetail",
      callable: false,
    };
  }
  return {
    chip: hasAgent ? { textKey: AI_HUB_OVERVIEW_KEYS.chip.onlyMe, tone: "ok" } : null,
    detailKey: null,
    callable: hasAgent,
  };
}

/**
 * 구독 줄 한 줄: 「Claude Code · 에이전트 @이름 · 문의 중. <설명>」(#6831). 조각을 화면에서 잇지 않도록 여기서
 * 문장 틀(`aiHub.accounts.line*`)에 넣어 만든다. 다른 메시지를 값으로 넣으므로 formatter를 받는다.
 */
export function subscriptionAgentLine(
  formatMessage: LocaleService["formatMessage"],
  harness: AiHarness,
  mine: { name: string } | null,
  opts: { claudeDriveEnabled?: boolean | null } = {}
): string {
  const agentRef = subscriptionAgentText(mine?.name);
  const agent = formatMessage(agentRef.key, agentRef.values as never);
  const status = subscriptionAgentStatus(harness, mine !== null, opts);
  const line = status.chip
    ? formatMessage("aiHub.accounts.lineWithChip", {
        harness: HARNESS_LABEL[harness],
        agent,
        chip: formatMessage(status.chip.textKey),
      })
    : formatMessage("aiHub.accounts.line", { harness: HARNESS_LABEL[harness], agent });
  return status.detailKey
    ? formatMessage("aiHub.accounts.lineWithDetail", { line, detail: formatMessage(status.detailKey) })
    : line;
}

export interface MySubscriptionAgent {
  agentId: string;
  name: string;
  harness: AiHarness;
}

/**
 * 내가 만든 구독 에이전트: 명부의 에이전트 중 소유자가 나이고 호스티드 연결에 구독
 * 하니스가 적힌 것(끊긴 연결 제외). 소유자나 하니스를 모르면 넣지 않는다(남의 것을 내 줄에 올리지 않는다).
 * 같은 하니스에 여럿이면 이름순 첫 번째가 앞에 온다.
 */
export function mySubscriptionAgents(
  roster: ReadonlyArray<{ id: string; displayName: string; ownerHumanId?: string | null }>,
  connections: ReadonlyArray<{ agentMemberId: string; subscriptionHarness?: string | null; status?: string | null }>,
  viewerHumanId: string | null | undefined
): MySubscriptionAgent[] {
  const viewer = cleanName(viewerHumanId);
  if (!viewer) return [];
  const harnessByAgent = new Map<string, AiHarness>();
  for (const conn of connections) {
    // 끊겼거나 정리 중인 연결의 에이전트는 내 줄에 올리지 않는다.
    if (conn.status === "disconnected" || conn.status === "cleanup_pending") continue;
    const harness = toHarness(conn.subscriptionHarness);
    if (harness) harnessByAgent.set(conn.agentMemberId.toLowerCase(), harness);
  }
  const found: MySubscriptionAgent[] = [];
  for (const agent of roster) {
    const owner = cleanName(agent.ownerHumanId);
    const harness = harnessByAgent.get(agent.id.toLowerCase());
    if (!owner || !harness || !sameId(owner, viewer)) continue;
    found.push({ agentId: agent.id, name: agent.displayName, harness });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name, "ko"));
}

// ---------------------------------------------------------------------------
// 작성 중 composer 위 한 줄: Claude 구독 대행이 쉬는 중일 때 (AIH-9, #3439)
// ---------------------------------------------------------------------------

/**
 * 서버가 「Claude 구독 대행은 확인 전까지 쉰다」(`brain_unavailable_reason`)고 알린 에이전트를
 * 부르는 글을 쓰는 중에 composer 위에 올리는 한 줄. 소유자든 아니든 같다: 이 에이전트는 지금
 * 아무에게도 답하지 않는다. 사유가 없으면 null. 팀 키로 대신 답한다고 말하지 않는다.
 */
export function pausedComposerNotice(
  formatMessage: FormatMessage,
  c: AiAgentClassification,
  agentName: string,
  essentialFirst = false
): string | null {
  if (!isAgentPaused(c)) return null;
  return formatMessage("aiHub.notice.composerPaused", {
    agent: agentName,
    josa: josaOf(agentName),
    order: essentialFirst ? "essentialFirst" : "reasonFirst",
  });
}

/** 이 에이전트는 Claude 구독 대행이 쉬는 중이라 지금 아무에게도 답하지 않는다. */
export function isAgentPaused(c: AiAgentClassification): boolean {
  return c.unavailableReason === CLAUDE_SUBSCRIPTION_AGENT_PAUSED;
}

/** 보는 사람이 불러도 답하지 않는다(못 부름 또는 Claude 문의 중). 문장 없이 사실만 본다. */
export function willNotAnswer(c: AiAgentClassification): boolean {
  return isNonOwnerLocked(c) || isAgentPaused(c);
}
