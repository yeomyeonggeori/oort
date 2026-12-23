import type { PlainMessageKey } from "../../i18n/keys";
import {
  isHostedTerminal,
  type HostedAgentConnection,
} from "./model";

// =============================================================================
// "Bring your hosted agent" 마법사의 단계 기계 (ADR-0162 D6, goal HAP-UX1 / #1360).
//
// 서버 상태 하나에서 화면 하나를 도출한다. 마법사가 자기 진행도를 따로 세지 않는
// 이유는 이 흐름의 절반이 **다른 프로세스가 일으키는 사건**이기 때문이다:
// 감지는 provider 의 에이전트가 다이얼인해야 일어나고, 활성은 그 에이전트가 새
// 자격증명으로 증명해야 일어난다. 로컬 카운터를 두면 새로고침·재접속·다른 탭이
// 각자 다른 진행도를 들고 같은 커넥션을 설명하게 된다.
//
// ## 지역 상태는 정확히 하나다 — "지금 비밀값이 화면에 떠 있는가"
//
// 그것은 서버가 알 수 없는 사실이고(서버는 값을 발급했는지만 안다), 그 값이
// 떠 있는 동안은 화면을 바꾸면 안 되는 유일한 구간이라 단계 함수의 인자로 받는다.
//
// ## `detected` 는 화면 둘이다
//
// 승인(`confirm`)은 자격증명을 발급할 뿐 상태를 바꾸지 않는다. 그래서
// `detected` 는 `activeCredentialId` 의 유무로 두 화면을 가른다: 승인 전(4단계)과
// 증명 대기(5단계). 상태 이름만 보고 화면을 고르면 승인 직후 화면이 4단계로
// 되돌아가고, 사람은 방금 한 승인을 한 번 더 하려 든다.
//
// ## 만료는 단계가 아니라 **가로막힘**이다
//
// `expired` 는 자기 번호를 갖지 않는다. 그것이 가로막는 「붙여 넣기」의 번호를 그대로
// 쓰고, 화면은 "여기서 막혔고 이렇게 푼다"를 말한다. 새 번호를 주면 진행 표시가
// 뒤로 가는 것처럼 보이는데 실제로는 같은 자리에 서 있는 것이다.
// =============================================================================

export type HostedWizardStep =
  | "identity"
  | "pairing"
  | "detecting"
  | "approval"
  | "activation"
  | "doorbell"
  | "expired"
  /** cleanup_pending·disconnected. 이 마법사의 것이 아니다 (UX2 / #1362). */
  | "closed";

/** 단계 하나의 제목과, 그 아래에 상시 서는 한 문장. 화면이 그 언어의 사전에서 읽는다(#8037). */
export interface HostedStepCopy {
  titleKey: PlainMessageKey;
  leadKey: PlainMessageKey;
}

const STEP_COPY: Record<Exclude<HostedWizardStep, "closed">, HostedStepCopy> = {
  identity: { titleKey: "hostedAgents.wizard.identityTitle", leadKey: "hostedAgents.wizard.identityLead" },
  pairing: { titleKey: "hostedAgents.wizard.pairingTitle", leadKey: "hostedAgents.wizard.pairingLead" },
  detecting: { titleKey: "hostedAgents.wizard.detectingTitle", leadKey: "hostedAgents.wizard.detectingLead" },
  approval: { titleKey: "hostedAgents.wizard.approvalTitle", leadKey: "hostedAgents.wizard.approvalLead" },
  activation: { titleKey: "hostedAgents.wizard.activationTitle", leadKey: "hostedAgents.wizard.activationLead" },
  doorbell: { titleKey: "settings.doorbell.wizardStepTitle", leadKey: "settings.doorbell.wizardStepPurpose" },
  expired: { titleKey: "hostedAgents.wizard.expiredTitle", leadKey: "hostedAgents.wizard.expiredLead" },
};

/**
 * 지금 단계의 글. 인자가 단계 이름과 연결뿐이라 비밀값이 들어갈 자리가 없다.
 *
 * 활성(`active`)이 된 5단계는 앞으로 할 일이 없으므로 이 표를 쓰지 않는다(`null`): 화면이
 * 「연결됐어요」를 세운다. 해제 계열도 이 마법사의 단계가 아니다.
 */
export function hostedStepCopy(
  step: HostedWizardStep,
  connection: HostedAgentConnection | null
): HostedStepCopy | null {
  if (step === "closed") return null;
  if (step === "activation" && connection?.status === "active") return null;
  return STEP_COPY[step];
}

/**
 * 진행 표시 (#3773 → #8037 모든 종류). 서버 상태 기계(아래 `hostedWizardStep`)는 그대로이고,
 * 사람에게 보이는 번호만 묶는다.
 *
 *   1. 붙여 넣기          = 이름 · 연결 값 발급 · 접속 기다리기 · 만료 막힘
 *   2. 승인               = 사람 확인 (ADR-0162 D6-4, 줄이지 않는다)
 *   3. 한 번 더 붙여 넣기 = 새 자격증명 교체 · 증명 대기 · 활성
 *   4. 초인종 (선택)
 *
 * 묶는 것은 같은 사람의 같은 자리에서 이어지는 단계뿐이다. 사람이 결정하는 승인은
 * 홀로 선다.
 */
export interface HostedRailStep {
  number: number;
  titleKey: PlainMessageKey;
  covers: readonly HostedWizardStep[];
}

export const HOSTED_RAIL_STEPS: readonly HostedRailStep[] = [
  {
    number: 1,
    titleKey: "hostedAgents.wizard.railPaste",
    covers: ["identity", "pairing", "detecting", "expired"],
  },
  { number: 2, titleKey: "hostedAgents.wizard.railApprove", covers: ["approval"] },
  { number: 3, titleKey: "hostedAgents.wizard.railSwap", covers: ["activation", "closed"] },
  {
    number: 4,
    titleKey: "settings.doorbell.wizardStepCompactTitle",
    covers: ["doorbell"],
  },
];

export function railStepNumber(step: HostedWizardStep): number {
  const found = HOSTED_RAIL_STEPS.find((item) => item.covers.includes(step));
  return (found ?? HOSTED_RAIL_STEPS[HOSTED_RAIL_STEPS.length - 1])!.number;
}

/**
 * 지금 서 있는 단계.
 *
 * @param connection 서버가 아는 커넥션. 아직 만들지 않았으면 `null`.
 * @param pairingRevealed 연결 값이 지금 화면에 떠 있는가. 서버가 알 수 없는
 *   유일한 사실이고, 그것이 켜져 있는 동안 2단계를 떠나지 않는다.
 */
export function hostedWizardStep(
  connection: HostedAgentConnection | null,
  pairingRevealed: boolean,
  doorbellStepOpen = false
): HostedWizardStep {
  if (connection === null) return "identity";
  if (isHostedTerminal(connection.status)) return "closed";
  switch (connection.status) {
    case "pairing_pending":
      return pairingRevealed ? "pairing" : "detecting";
    case "detected":
      // 승인은 상태를 바꾸지 않는다(머리말). 자격증명 id 가 그 경계다.
      return connection.activeCredentialId === undefined ? "approval" : "activation";
    case "active":
      return doorbellStepOpen ? "doorbell" : "activation";
    case "expired":
      return "expired";
    default:
      return "closed";
  }
}

/** 5단계 안에서 증명이 아직 안 왔는가. 활성 문장과 테스트 멘션이 이걸로 갈린다. */
export function awaitingProof(connection: HostedAgentConnection | null): boolean {
  return (
    connection !== null &&
    connection.status === "detected" &&
    connection.activeCredentialId !== undefined
  );
}

/**
 * 지금 이 연결이 **남의 프로세스가 일으킬 사건**을 기다리는가.
 *
 * 되묻기(폴링)의 유일한 근거다. 이 흐름에서 그런 자리는 정확히 둘이고, 머리말이
 * 세는 그 둘과 같다:
 *
 *   1. `pairing_pending` — 상대 에이전트의 **다이얼인**을 기다린다
 *   2. `detected` + 자격증명 발급됨 — 그 에이전트의 **증명**을 기다린다
 *
 * 나머지는 기다릴 상대가 없다. 승인 화면(`detected` 이고 자격증명 전)에서 다음
 * 수를 두는 것은 화면 앞의 사람이고, `active` 는 도착한 상태이며, `expired` 와
 * 해제 계열은 사람이 손을 대야 움직인다. 이 함수가 따로 있는 이유가 그것이다:
 * "연결을 하나 골랐는가"로 되물으면 활성 연결을 열어 둔 탭이 아무도 기다리지
 * 않는 사건을 위해 5초마다 서버를 두드린다.
 */
export function hostedAwaitsRemoteEvent(
  connection: HostedAgentConnection | null
): boolean {
  if (connection === null) return false;
  if (connection.status === "pairing_pending") return true;
  return awaitingProof(connection);
}

// ---- 게이트 -----------------------------------------------------------------

export interface HostedGate {
  allowed: boolean;
  /** 막힌 이유 한 문장. 허용되면 없다. 화면은 이 문장을 **감추지 않는다**. */
  blockedCopy?: string;
}

/**
 * 지금 연결 값을 다시 발급할 수 있는가.
 *
 * 서버 `regenerate_pairing_in_tx` 가 받는 상태 셋을 그대로 비춘다. 활성 연결의
 * 재발급은 409 이고, 그 거절을 화면이 미리 말하지 않으면 사람은 살아 있는 연결을
 * 끊으려 시도한 뒤에야 이유를 듣는다.
 */
export function regenerateGate(connection: HostedAgentConnection | null): HostedGate {
  if (connection === null) {
    return { allowed: false, blockedCopy: "아직 연결을 만들지 않았어요." };
  }
  switch (connection.status) {
    case "pairing_pending":
    case "detected":
    case "expired":
      // 초대로 만든 연결에는 다시 받을 연결 값이 없다(409 `agent_invite_managed`). 멤버 추가 창의 초대 줄이 새로 복사한다.
      return { allowed: connection.inviteId === undefined };
    case "active":
      return {
        allowed: false,
        blockedCopy:
          "이미 활성인 연결이에요. 값을 다시 발급하려면 먼저 이 연결을 해제해야 해요.",
      };
    case "cleanup_pending":
    case "disconnected":
      return {
        allowed: false,
        blockedCopy: "해제된 연결이에요. 다시 쓰려면 새 연결을 만드세요.",
      };
  }
}

/**
 * 지금 승인을 저장할 수 있는가.
 *
 * 상태 조건만 본다. 고른 채널·권한이 유효한지는 `approval.ts` 의 몫이고, 두
 * 판정을 한 함수에 섞으면 "왜 저장 버튼이 죽어 있나"의 답이 두 곳으로 갈린다.
 */
export function confirmStateGate(connection: HostedAgentConnection | null): HostedGate {
  if (connection === null) {
    return { allowed: false, blockedCopy: "아직 연결을 만들지 않았어요." };
  }
  if (connection.status === "pairing_pending") {
    return {
      allowed: false,
      blockedCopy:
        "아직 이 에이전트가 접속하지 않았어요. 접속한 뒤에 승인할 수 있어요.",
    };
  }
  if (connection.status === "expired") {
    return {
      allowed: false,
      blockedCopy: "연결 값이 만료됐어요. 새 값을 발급한 뒤 다시 승인하세요.",
    };
  }
  if (connection.status !== "detected") {
    return {
      allowed: false,
      blockedCopy: "이 연결은 지금 승인할 수 있는 상태가 아니에요.",
    };
  }
  if (connection.activeCredentialId !== undefined) {
    return {
      allowed: false,
      blockedCopy:
        "이미 승인해 새 연결 값을 발급했어요. 승인을 바꾸려면 연결 값을 다시 발급해 처음부터 진행하세요.",
    };
  }
  return { allowed: true };
}

/**
 * 테스트 멘션을 열 수 있는가.
 *
 * ADR-0162 D6 의 마지막 관문이다: 자격증명 증명이 성공한 뒤에만 연다. 승인만으로
 * 여는 화면은 아직 아무 도구도 열리지 않은 에이전트를 부르라고 권하는 것이고,
 * 그 멘션은 답이 오지 않는다(전용 멤버가 아직 pause 상태다).
 */
export function testMentionGate(connection: HostedAgentConnection | null): HostedGate {
  if (connection === null || connection.status !== "active") {
    return {
      allowed: false,
      blockedCopy:
        "아직 새 연결 값으로 접속하지 않았어요. 접속한 뒤에 테스트 멘션을 보낼 수 있어요.",
    };
  }
  if (connection.approvedChannelIds.length === 0) {
    return {
      allowed: false,
      blockedCopy:
        "승인한 채널이 없어요. 이 에이전트가 닿을 채널이 없으므로 멘션할 자리도 없어요.",
    };
  }
  return { allowed: true };
}

// ---- 만료 -------------------------------------------------------------------

/** 서버 `HOSTED_PAIRING_TTL_SECONDS`. 화면이 자기 숫자를 지어내지 않는다. */
export const HOSTED_PAIRING_TTL_MS = 15 * 60 * 1000;

export interface PairingExpiry {
  expired: boolean;
  /** 남은 분. 1분 아래도 1로 말한다(「1분 안에」). 지났으면 0. */
  minutes: number;
}

/**
 * 연결 값이 언제까지 유효한가.
 *
 * 초를 주지 않는 이유는 이 값이 사람의 손 속도로 소비되기 때문이다. 매초 바뀌는
 * 숫자는 읽는 사람을 재촉할 뿐이고, 이 표면의 모션 규율(피드백만)과도 어긋난다.
 */
export function pairingExpiry(expiresAtMs: number, nowMs: number): PairingExpiry {
  const remaining = expiresAtMs - nowMs;
  if (remaining <= 0) return { expired: true, minutes: 0 };
  return { expired: false, minutes: Math.max(1, Math.floor(remaining / 60_000)) };
}

// ---- 자격증명 교체 체크리스트 · 멈춤 원인 (#3521) -----------------------------
//
// 이 마법사에서 가장 많이 이탈하는 자리는 두 번째 교체다(AT-7 점검 마찰 1·2). 첫
// 글만 붙인 채 승인 뒤에 멈춘다. 첫 글을 붙이는 자리가 「한 번 더 붙여 넣는다」고 미리
// 말하고, 여기서는 하는 중에 보이게 하고, 놓쳤을 때 이름을 붙여 알린다.

export type HostedSwapItemId = "replace" | "run" | "proof";

export interface HostedSwapItem {
  id: HostedSwapItemId;
  labelKey: PlainMessageKey;
  /** 사람이 직접 표시하는 줄인가. `false` 면 서버 상태가 채운다. */
  manual: boolean;
}

export const HOSTED_SWAP_ITEMS: readonly HostedSwapItem[] = [
  { id: "replace", labelKey: "hostedAgents.wizard.checkReplace", manual: true },
  { id: "run", labelKey: "hostedAgents.wizard.checkRun", manual: true },
  { id: "proof", labelKey: "hostedAgents.wizard.checkProof", manual: false },
];

export interface HostedSwapTicks {
  replace: boolean;
  run: boolean;
}

export interface HostedSwapRow extends HostedSwapItem {
  done: boolean;
}

/**
 * 체크리스트의 각 줄이 끝났는가.
 *
 * 마지막 줄은 사람이 표시하지 않는다: 활성은 서버만 아는 사실이다. 활성이면 앞의
 * 두 줄도 반드시 일어난 일이므로(증명이 새 자격증명으로 왔다) 표시 여부와 무관하게
 * 끝으로 본다. 화면을 닫았다 다시 열어 표시가 사라져도 활성 연결이 빈 칸으로
 * 보이지 않게 하는 것이 이유다.
 */
export function hostedSwapRows(
  connection: HostedAgentConnection | null,
  ticks: HostedSwapTicks
): HostedSwapRow[] {
  const active = connection?.status === "active";
  return HOSTED_SWAP_ITEMS.map((item) => ({
    ...item,
    done: active ? true : item.id === "proof" ? false : ticks[item.id],
  }));
}

/** 연결이 마지막으로 바뀐 뒤(승인으로 자격증명을 발급한 시각) 이만큼 증명이 없으면 멈춘 것으로 본다. */
export const HOSTED_SWAP_STALL_MS = 3 * 60 * 1000;

/**
 * 5단계가 길어지는데 증명이 오지 않을 때의 원인과 다음 행동 한 줄.
 *
 * 서버는 거절 사유를 상태로 내주지 않으므로(AT-7 제안 3은 서버 변경이다) 이 판정은
 * 사람이 남긴 표시와 시간으로만 말한다. 그래서 단정하지 않고 가장 흔한 원인을
 * 앞에 둔다. 교체했다고 표시한 사람과 안 한 사람의 다음 행동이 달라 문장이 둘이다.
 */
export function hostedSwapStall(
  connection: HostedAgentConnection | null,
  nowMs: number,
  replaced: boolean
): PlainMessageKey | null {
  if (!awaitingProof(connection) || connection === null) return null;
  if (nowMs - connection.updatedAtMs < HOSTED_SWAP_STALL_MS) return null;
  return replaced
    ? "hostedAgents.wizard.stallReplaced"
    : "hostedAgents.wizard.stallNotReplaced";
}

// ---- 3단계 감지 대기: 만료 카운트다운과 오지 않는 원인 (#3522) ------------------
//
// AT-7 점검 마찰 3·4. 3단계는 "아직 오지 않았어요"만 말했고, 연결 값이 15분 뒤
// 죽는다는 사실은 2단계 카드 안에만 살았다. 사람이 값을 넣고 돌아왔을 때 이 화면
// 에는 시계도, 안 오는 이유의 후보도 없었다.
//
// ## 서버가 아는 것과 모르는 것
//
// 연결(`HostedAgentConnection`)은 만료 시각을 싣지 않는다. 만료 시각
// (`pairingExpiresAtMs`)은 **발급 응답에만** 있고, 그 응답을 받은 탭만 안다. 그래서
// 시계는 두 출처를 가진다:
//
//   1. 이 탭이 발급을 받았다 → 응답의 `pairingExpiresAtMs` (서버가 정한 정확한 시각)
//   2. 아니다(새로고침·다른 탭·이어서 진행) → `updatedAtMs + TTL`
//
// 2번이 근사인 까닭: 서버는 `pairing_pending` 으로 들어갈 때(생성·재발급) 마다
// `updated_at` 을 갱신하지만, 같은 상태에서 다른 사건(예: 도어벨 등록)이 갱신할
// 수도 있다. 그 경우 실제 만료보다 늦게 계산된다. 그래서 2번 출처는 「길어야 N분」이라고
// 상한으로 말한다.
//
// 또 하나: 서버는 만료를 **게으르게** 적는다. 시각이 지나도 상태는 누가 그 값으로
// 다이얼인을 시도하는 순간까지 `pairing_pending` 이다. 그래서 화면은 서버 상태가
// `expired` 가 되기를 기다리지 않고 시각이 지난 순간 먼저 재발급을 말한다.
//
// ## 원인을 단정하지 않는다
//
// 서버는 거절된 다이얼인을 상태로 남기지 않는다(헤더 누락·값 오타·벤더 미실행이
// 모두 "아무 일도 안 일어남"으로 보인다). 그래서 이 화면은 어느 원인인지 말할 수
// 없고, 확인하기 쉬운 순서로 **확인할 것**을 적는다.

export type HostedDeadlineBasis = "issued" | "recorded";

export interface HostedPairingDeadline {
  expiresAtMs: number;
  /** `issued` 는 서버가 발급 응답에 적은 시각, `recorded` 는 기록 시각에서 계산한 근사. */
  basis: HostedDeadlineBasis;
}

/**
 * 연결 값이 언제 죽는가. 대기 중(`pairing_pending`)이 아니면 `null`.
 *
 * @param issuedExpiresAtMs 이 탭이 이 연결의 발급 응답에서 받은 만료 시각. 없으면 `null`.
 */
export function hostedPairingDeadline(
  connection: HostedAgentConnection | null,
  issuedExpiresAtMs: number | null
): HostedPairingDeadline | null {
  if (connection === null || connection.status !== "pairing_pending") return null;
  // 다른 탭·기기가 재발급하면 `updatedAtMs` 가 새 발급을 따라간다. 캐시한 시각이 기록과
  // 1분 넘게 어긋나면 낡은 것이므로 버리고 기록에서 계산한다.
  const recordedExpiry = connection.updatedAtMs + HOSTED_PAIRING_TTL_MS;
  if (
    issuedExpiresAtMs !== null &&
    Math.abs(issuedExpiresAtMs - recordedExpiry) <= 60_000
  ) {
    return { expiresAtMs: issuedExpiresAtMs, basis: "issued" };
  }
  return { expiresAtMs: recordedExpiry, basis: "recorded" };
}

/** 남은 시간이 이만큼 이하면 서두르라고 말한다. */
export const HOSTED_DEADLINE_URGENT_MS = 3 * 60 * 1000;

export interface HostedDetectCountdown extends PairingExpiry {
  /** 곧 만료다. */
  urgent: boolean;
  /** 근사 출처다. 실제보다 늦게 잡힐 수만 있어(머리말) 남은 시간을 상한으로 말한다. */
  atMost: boolean;
}

export function hostedDetectCountdown(
  deadline: HostedPairingDeadline,
  nowMs: number
): HostedDetectCountdown {
  const expiry = pairingExpiry(deadline.expiresAtMs, nowMs);
  return {
    ...expiry,
    urgent: !expiry.expired && deadline.expiresAtMs - nowMs <= HOSTED_DEADLINE_URGENT_MS,
    atMost: !expiry.expired && deadline.basis === "recorded",
  };
}

const DETECT_CAUSES: readonly PlainMessageKey[] = [
  "hostedAgents.wizard.causeNotRun",
  "hostedAgents.wizard.causeValue",
  "hostedAgents.wizard.causeNetwork",
  "hostedAgents.wizard.causeVendor",
];

/**
 * 접속이 오지 않을 때 확인할 것. 확인되지 않은 프리셋이면 그 사실을 마지막 후보로 더한다.
 *
 * 순서는 사람이 가장 싸게 확인할 수 있는 것부터다: 실행 여부 → 값 → 주소 → 상대 쪽.
 * 발생 빈도 자료는 없고, 확인 비용만으로 줄을 세운다.
 */
export function hostedDetectCauses(verifiedPreset: boolean): PlainMessageKey[] {
  return verifiedPreset
    ? [...DETECT_CAUSES]
    : [...DETECT_CAUSES, "hostedAgents.wizard.grokNote"];
}
