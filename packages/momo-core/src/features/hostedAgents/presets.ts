import koHosted from "../../i18n/catalogs/ko-KR/hostedAgents.json";
import { boundedLabel, HOSTED_AGENT_PORT_AUDIENCE } from "./model";

// =============================================================================
// provider preset 과 설정 안내 (ADR-0162 D8, goal HAP-UX1 / #1360).
//
// preset 은 **검증된 setup recipe 이지 코어 프로토콜이 아니다.** 그래서 이 파일이
// 하는 일은 두 가지뿐이다: 붙일 주소와 값을 정확히 말하는 것, 그리고 아직 실측되지
// 않은 것을 실측된 것처럼 말하지 않는 것.
//
// ## 왜 Grok 줄에 "확인되지 않음"이 붙어 있나
//
// #1344 는 공식 Grok Bot 앱으로 private plugin 등록과 manual routine 실행까지
// 실제로 했다. 그런데 loader 의 요청은 아직 없던 route 에서 404 로 끝났고, 그
// 404 는 **auth challenge 보다 먼저** 일어났다. 즉 Grok 이 bearer 헤더를 어떻게
// 보내는지, `oauth` 와 `static_bearer` 중 무엇을 고르는지는 한 번도 관측되지
// 않았다. ADR-0162 D8 이 그래서 "폐곡선 전에는 즉시·seamless·최소 응답 시간 같은
// 표현을 쓰지 않는다"고 못 박았고, 이 파일의 `verified: false` 한 줄이 그 문장을
// 코드로 옮긴 것이다. 실계정 E2E 가 닫히면 그 줄만 뒤집는다.
// =============================================================================

export type HostedPresetId = "generic" | "grok";

export interface HostedPreset {
  id: HostedPresetId;
  label: string;
  /** 이 preset 이 무엇인지 한 문장. 상시 노출된다. */
  detail: string;
  /**
   * 이 preset 의 setup 이 실제 provider 에서 폐곡선으로 확인됐는가.
   *
   * 거짓이면 화면이 그 사실을 말한다. 값을 감추는 것이 아니라, 성공을 미리
   * 선언하지 않는 것이다.
   */
  verified: boolean;
  /** 아직 확인되지 않은 것. `verified` 가 참이면 없다. */
  unverifiedNote?: string;
  /** provider 설정 화면에서 밟는 순서. 각 줄이 한 동작이다. */
  steps: readonly string[];
  /** 이 setup 이 남기는 것 중 나중에 따로 지워야 하는 것. */
  leavesBehind?: string;
}

/**
 * routine 이름은 결정적이다 (ADR-0162 D6). cleanup 매니페스트가 이 문자열을
 * 그대로 찾으므로 카피가 아니라 식별자다.
 *
 * 핸들이 있으면 출력은 예전과 바이트가 같다. 핸들이 비면 구분자를 끝에 남기지
 * 않고, member id 의 hex 앞 8자리 단축형(`m-019f9a01`)을 세그먼트로 쓴다
 * (개정 2026-09-10). 단축형을 쓸 수 없으면 워크스페이스 세그먼트만 남긴다.
 */
export const HOSTED_ROUTINE_LABEL_PREFIX = "Oort Inbox: ";
const HOSTED_ROUTINE_LABEL_SEP = " / ";
const HOSTED_MEMBER_ID_SHORT_HEX = 8;

/** 레포에 단축 id 헬퍼가 없어 여기가 정본이다. hex 가 8자리 미만이면 없다. */
export function hostedMemberIdShort(memberId: string): string | null {
  let hex = "";
  for (const character of memberId) {
    const code = character.charCodeAt(0);
    const isDigit = code >= 48 && code <= 57;
    const isLowerHex = code >= 97 && code <= 102;
    const isUpperHex = code >= 65 && code <= 70;
    if (!isDigit && !isLowerHex && !isUpperHex) continue;
    hex += isUpperHex ? String.fromCharCode(code + 32) : character;
    if (hex.length === HOSTED_MEMBER_ID_SHORT_HEX) return `m-${hex}`;
  }
  return null;
}

export function hostedRoutineLabel(
  workspaceSlug: string,
  handle: string,
  memberId?: string
): string {
  const workspace = boundedLabel(workspaceSlug, 40);
  const trimmedHandle = boundedLabel(handle, 40);
  const identifier =
    trimmedHandle !== ""
      ? trimmedHandle
      : memberId === undefined
        ? ""
        : (hostedMemberIdShort(memberId) ?? "");
  if (identifier === "") {
    return `${HOSTED_ROUTINE_LABEL_PREFIX}${workspace}`;
  }
  return `${HOSTED_ROUTINE_LABEL_PREFIX}${workspace}${HOSTED_ROUTINE_LABEL_SEP}${identifier}`;
}

export interface ParsedHostedRoutineLabel {
  workspace: string;
  /** 핸들, 또는 빈 핸들일 때의 `m-<hex8>`. 세그먼트가 없으면 빈 문자열. */
  identifier: string;
}

/**
 * cleanup 매니페스트·도어벨/스윕 조회가 같은 식별자를 되찾게 하는 파서.
 * `m-<hex8>` 세그먼트를 핸들과 같은 칸으로 받는다. 끝에 ` / ` 만 있는
 * 문자열(개정 전의 빈 핸들 버그)은 식별자가 아니므로 거절한다.
 */
export function parseHostedRoutineLabel(
  label: string
): ParsedHostedRoutineLabel | null {
  if (!label.startsWith(HOSTED_ROUTINE_LABEL_PREFIX)) return null;
  const rest = label.slice(HOSTED_ROUTINE_LABEL_PREFIX.length);
  if (rest === "") return null;
  const at = rest.lastIndexOf(HOSTED_ROUTINE_LABEL_SEP);
  if (at === -1) return { workspace: rest, identifier: "" };
  const workspace = rest.slice(0, at);
  const identifier = rest.slice(at + HOSTED_ROUTINE_LABEL_SEP.length);
  if (workspace === "" || identifier === "") return null;
  return { workspace, identifier };
}

/**
 * routine 이 시킬 일. ADR-0162 D8 의 template 문장에 ADR-0200 증보 5(#4622)가 행동 규칙을
 * 더했다: 진행은 stage, 대화에는 결과·막힌 점·사람이 할 일만, 빈 인사 금지, 직접 올리는
 * 메시지의 자리. 최종 답은 `oort_run_complete` 의 body 이고 자리는 oort 가 정하므로 「원래
 * thread에 게시한다」는 뺐다(그 문장은 서버가 하는 일과 달랐다). AI 회사의 routine 에 붙여
 * 넣는 지시문이라 화면 문장(해요체)이 아니다. 정본은 한국어 사전이고 화면은 그 언어의 사전 글을
 * 싣는다(#8037). 낱말 집합은 presets.test.ts 가 잠근다.
 */
export const HOSTED_ROUTINE_TEMPLATE = koHosted["hostedAgents.prompt.task"];

export const HOSTED_PRESETS: readonly HostedPreset[] = [
  {
    id: "generic",
    label: "일반 MCP 에이전트",
    detail:
      "원격 MCP 서버를 등록할 수 있는 에이전트라면 무엇이든 이 순서로 붙어요.",
    verified: true,
    steps: [
      "AI 회사의 MCP 커넥터 설정에서 원격 서버를 하나 추가해요.",
      "주소 칸에 아래 Agent Port 주소를 그대로 넣어요.",
      "인증 헤더의 bearer 값에 아래 연결 값을 넣어요.",
      "저장한 뒤 커넥터를 한 번 실행하면 이 화면이 감지 상태로 넘어가요.",
    ],
  },
  {
    id: "grok",
    label: "Grok Bot",
    detail:
      "Grok Bot은 아래 값을 말로 전하는 것이 기본이에요. 직접 붙여 넣는 순서는 다른 방법이에요.",
    verified: false,
    unverifiedNote:
      "Grok이 이 인증 헤더를 실제로 보내는지는 아직 확인되지 않았어요. 감지가 되지 않으면 값이 아니라 이 방식이 원인일 수 있어요.",
    steps: [
      "그록봇에게 아래 주소와 연결 값을 말로 전하세요. 그록봇이 직접 붙여요.",
      "말로 전하지 못하면 Grok의 Create Plugin으로 비공개 플러그인을 만들어요.",
      "그 플러그인의 mcp.json에 아래 Agent Port 주소를 원격 서버로 적어요.",
      "인증 헤더의 bearer 값에 아래 연결 값을 넣고 커넥터를 설치해요.",
      "아래 이름으로 routine을 만들고 아래 문장을 넣은 뒤 한 번 수동 실행하면 이 화면이 감지 상태로 넘어가요.",
    ],
    leavesBehind:
      "이 방식은 로컬에 플러그인 소스를 남겨요. 나중에 연결을 해제할 때 커넥터 제거와 별개로 그 소스도 지워야 해요.",
  },
];

export function hostedPreset(id: HostedPresetId): HostedPreset {
  return (
    HOSTED_PRESETS.find((preset) => preset.id === id) ??
    (HOSTED_PRESETS[0] as HostedPreset)
  );
}

// ---- Agent Port 주소 --------------------------------------------------------

/**
 * provider 설정에 붙일 정규 주소.
 *
 * 서버가 문자열로 주지 않는 값이라 클라이언트가 조립한다. 조립인 이상 틀릴 수
 * 있고, 이 값이 틀리면 사람은 자기 비밀값을 남의 호스트에 붙인다. 그래서 웹훅
 * 수신 URL 이 이미 세워 둔 거절 규칙을 그대로 쓴다:
 *
 *   - http/https 가 아니면 거절. 다른 scheme 은 이 주소가 될 수 없다.
 *   - 계정 정보(userinfo)가 붙어 있으면 거절. 그것은 자격증명이지 주소가 아니다.
 *   - 질의·조각이 붙어 있으면 거절. Agent Port 주소에는 둘 다 없다.
 *
 * `null` 이면 화면은 복사 버튼 대신 이유를 그린다. 추측한 주소를 내미는 것보다
 * 낫다.
 */
export function agentPortEndpoint(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return null;
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(trimmed);
    resolved = new URL(HOSTED_AGENT_PORT_AUDIENCE, base);
  } catch {
    return null;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return null;
  if (resolved.origin !== base.origin) return null;
  if (resolved.username !== "" || resolved.password !== "") return null;
  if (resolved.search !== "" || resolved.hash !== "") return null;
  return resolved.toString();
}
