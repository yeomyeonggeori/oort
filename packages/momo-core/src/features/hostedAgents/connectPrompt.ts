import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageService } from "../../i18n/types";
import type { HostedPresetId } from "./presets";

// =============================================================================
// 「연결 프롬프트 한 덩어리」 (#3773 → #8037 모든 종류, ADR-0162 D4·D6·D8).
//
// 에이전트에게 말로 전하는 일을 한 번의 복사로 줄인다. 주소, 연결 값, 할 일을 따로 복사해
// 따로 붙이지 않는다. 글은 사전(`hostedAgents.prompt.*`)이 갖고, 여기는 순서와 비밀 자리만 정한다.
//
// ## 이 덩어리가 지키는 경계 (이 파일의 테스트가 고정한다)
//
// - 비밀값은 **커넥터 구획에 정확히 한 번**만 나온다. routine 구획에는 들어가지
//   않는다 (ADR-0162 D4: static bearer 는 URL·질의·routine prompt·일반 평문
//   설정에 넣지 않는다). routine 은 비밀 없이 도는 지시문이어야 한다.
// - 연결 값(pairing)과 active 자격증명은 서로 다른 비밀이다. 두 덩어리는 서로의
//   값을 담지 않고, 교체 덩어리는 이전 값이 더 이상 통하지 않는다고 말한다.
// - 이 문자열은 **화면과 클립보드에서만** 산다. 저장·로그·분석 이벤트로 흘리지
//   않는다 (호출부 규율). 비밀이 들어 있으므로 미리보기에는 마스킹본을 쓴다.
// - 비밀은 문장 만드는 곳(`formatMessage`)에 넘기지 않는다. 가림 표지로 글을 다 지은 뒤
//   표지 한 곳만 비밀로 바꾼다. 그래서 미리보기와 복사본은 그 자리 말고 같다.
// =============================================================================

type Format = MessageService["formatMessage"];

/** 비밀 자리를 화면 미리보기에서 대신하는 표지. */
export const CONNECT_PROMPT_SECRET_MASK = "●●●●●●●●";

/** 구획 머리의 사전 키. 테스트가 구획 경계를 같은 문장으로 찾는다. */
export const CONNECT_PROMPT_CONNECTOR_HEAD = "hostedAgents.prompt.connectorHead" satisfies PlainMessageKey;
export const CONNECT_PROMPT_ROUTINE_HEAD = "hostedAgents.prompt.routineHead" satisfies PlainMessageKey;

interface PromptBase {
  /** 이 서버의 연결 주소. */
  endpoint: string;
  /** 결정적 routine 이름 (`hostedRoutineLabel`). cleanup 매니페스트가 이 문자열을 찾는다. */
  routineLabel: string;
}

export interface ConnectPromptInput extends PromptBase {
  presetId: HostedPresetId;
  /** 첫 연결 값(pairing). 비밀이다. */
  pairingCredential: string;
}

export interface SwapPromptInput extends PromptBase {
  /** 승인 뒤 한 번만 보이는 active 자격증명. 비밀이다. */
  activeCredential: string;
}

/** 화면에 보일 본(`preview`, 비밀은 가림)과 클립보드에 갈 본(`value`). */
export interface PromptText {
  value: string;
  preview: string;
}

function withSecret(lines: readonly string[], secret: string): PromptText {
  const preview = lines.join("\n");
  return { preview, value: preview.split(CONNECT_PROMPT_SECRET_MASK).join(secret) };
}

/** 첫 번째 덩어리: 커넥터와 routine 을 한 번에 만들게 한다. */
export function buildConnectPrompt(input: ConnectPromptInput, formatMessage: Format): PromptText {
  return withSecret(
    [
      formatMessage("hostedAgents.prompt.connectIntro"),
      "",
      formatMessage(CONNECT_PROMPT_CONNECTOR_HEAD),
      formatMessage("hostedAgents.prompt.address", { endpoint: input.endpoint }),
      formatMessage("hostedAgents.prompt.auth", { secret: CONNECT_PROMPT_SECRET_MASK }),
      formatMessage("hostedAgents.prompt.secretOnce"),
      "",
      formatMessage(CONNECT_PROMPT_ROUTINE_HEAD),
      formatMessage("hostedAgents.prompt.routineName", { name: input.routineLabel }),
      formatMessage("hostedAgents.prompt.routineTask", { task: formatMessage("hostedAgents.prompt.task") }),
      formatMessage("hostedAgents.prompt.runOnce", {
        hint: formatMessage("settings.doorbell.connectPromptHint"),
      }),
      // 그록봇은 routine 이 있다. 그 밖의 에이전트는 있는지 모르므로 없을 때 할 일을 함께 적는다.
      ...(input.presetId === "grok" ? [] : [formatMessage("hostedAgents.prompt.noRoutine")]),
    ],
    input.pairingCredential
  );
}

/**
 * 두 번째 덩어리: 승인 뒤 커넥터의 값을 새 자격증명으로 바꾸게 한다.
 *
 * 정적 bearer 방식에서는 이 교체가 정직한 한 단계로 남는다 (ADR-0162 D4·D6-4).
 */
export function buildSwapPrompt(input: SwapPromptInput, formatMessage: Format): PromptText {
  return withSecret(
    [
      formatMessage("hostedAgents.prompt.swapIntro"),
      "",
      formatMessage(CONNECT_PROMPT_CONNECTOR_HEAD),
      formatMessage("hostedAgents.prompt.address", { endpoint: input.endpoint }),
      formatMessage("hostedAgents.prompt.swapAuth", { secret: CONNECT_PROMPT_SECRET_MASK }),
      formatMessage("hostedAgents.prompt.swapOld"),
      "",
      formatMessage(CONNECT_PROMPT_ROUTINE_HEAD),
      formatMessage("hostedAgents.prompt.routineName", { name: input.routineLabel }),
      formatMessage("hostedAgents.prompt.swapRun"),
    ],
    input.activeCredential
  );
}

/** 구획 하나의 본문. 머리 줄부터 다음 구획 머리 직전까지. 없으면 빈 문자열. */
export function connectPromptSection(prompt: string, head: string): string {
  const start = prompt.indexOf(head);
  if (start < 0) return "";
  const rest = prompt.slice(start + head.length);
  const next = rest.search(/\n\[\d+\] /);
  return next < 0 ? rest : rest.slice(0, next);
}
