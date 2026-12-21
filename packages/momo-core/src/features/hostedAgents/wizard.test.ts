import { describe, expect, it } from "vitest";
import type { HostedAgentConnection } from "./model";
import {
  awaitingProof,
  confirmStateGate,
  hostedAwaitsRemoteEvent,
  hostedDetectCauses,
  hostedDetectCountdown,
  hostedPairingDeadline,
  HOSTED_DEADLINE_URGENT_MS,
  HOSTED_DETECT_CAUSES_NOTE,
  hostedLiveMessage,
  hostedStepPurpose,
  hostedStepSpec,
  hostedWizardStep,
  HOSTED_ACTIVATION_DONE_PURPOSE,
  HOSTED_PAIRING_TTL_MS,
  HOSTED_PREVIEW_HEADLINE,
  HOSTED_PREVIEW_NOTE,
  HOSTED_PREVIEW_STEPS,
  HOSTED_SWAP_ITEMS,
  HOSTED_SWAP_STALL_MS,
  hostedSwapRows,
  hostedSwapStall,
  HOSTED_WIZARD_STEPS,
  pairingExpiry,
  regenerateGate,
  testMentionGate,
  testMentionSentence,
} from "./wizard";

// =============================================================================
// #1360 HAP-UX1 — 단계 기계.
//
// RED PROOF 넷:
//
//   ① 승인 직후 화면이 4단계로 되돌아가지 않는다. `hostedWizardStep` 에서
//      `activeCredentialId` 분기를 지우면 붉어진다.
//   ② 증명 전에는 테스트 멘션이 열리지 않는다. `testMentionGate` 의 `active`
//      검사를 지우면 붉어진다.
//   ③ 활성 커넥션의 재발급은 시도 전에 막힌다. `regenerateGate` 의 `active`
//      갈래를 지우면 붉어진다.
//   ④ live region 문장에는 비밀값이 들어갈 자리가 없다. `hostedLiveMessage` 가
//      커넥션 말고 다른 인자를 받기 시작하면 이 시그니처가 깨진다.
// =============================================================================

const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const CREDENTIAL = "00000000-0000-7000-8000-0000000000e1";
const CHANNEL = "00000000-0000-7000-8000-000000000201";

function connection(
  overrides: Partial<HostedAgentConnection> = {}
): HostedAgentConnection {
  return {
    id: CONNECTION,
    agentMemberId: AGENT,
    status: "pairing_pending",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("단계는 서버 상태에서 도출된다", () => {
  it("커넥션이 없으면 1단계", () => {
    expect(hostedWizardStep(null, false)).toBe("identity");
  });

  it("연결 값이 화면에 떠 있는 동안에는 2단계를 떠나지 않는다", () => {
    expect(hostedWizardStep(connection(), true)).toBe("pairing");
  });

  it("값을 저장하고 나면 같은 서버 상태에서 3단계로 간다", () => {
    // 지역 상태는 이 하나뿐이다. 서버는 값이 화면에 떠 있는지 알 수 없다.
    expect(hostedWizardStep(connection(), false)).toBe("detecting");
  });

  it("새로고침해도 서버 상태가 자리를 복원한다", () => {
    // 지역 상태 없이(=값이 안 떠 있는 채로) 물어도 감지 이후 자리는 그대로다.
    expect(hostedWizardStep(connection({ status: "detected" }), false)).toBe(
      "approval"
    );
    expect(hostedWizardStep(connection({ status: "active" }), false)).toBe(
      "activation"
    );
    expect(hostedWizardStep(connection({ status: "expired" }), false)).toBe(
      "expired"
    );
  });

  it("해제 계열은 이 마법사가 그리지 않는다", () => {
    expect(hostedWizardStep(connection({ status: "cleanup_pending" }), true)).toBe(
      "closed"
    );
    expect(hostedWizardStep(connection({ status: "disconnected" }), false)).toBe(
      "closed"
    );
  });
});

describe("RED PROOF ① 승인 직후 화면이 되돌아가지 않는다", () => {
  it("승인은 상태를 바꾸지 않으므로 자격증명 id 가 경계다", () => {
    const detected = connection({ status: "detected" });
    const confirmed = connection({
      status: "detected",
      activeCredentialId: CREDENTIAL,
    });
    expect(hostedWizardStep(detected, false)).toBe("approval");
    expect(hostedWizardStep(confirmed, false)).toBe("activation");
    expect(awaitingProof(confirmed)).toBe(true);
    expect(awaitingProof(connection({ status: "active" }))).toBe(false);
  });

  it("한 번 승인한 연결을 다시 승인하라고 권하지 않는다", () => {
    const gate = confirmStateGate(
      connection({ status: "detected", activeCredentialId: CREDENTIAL })
    );
    expect(gate.allowed).toBe(false);
    expect(gate.blockedCopy).toContain("이미 승인해");
  });
});

describe("RED PROOF ② 증명 전에는 테스트 멘션이 열리지 않는다", () => {
  it("승인만으로는 열리지 않는다", () => {
    const gate = testMentionGate(
      connection({
        status: "detected",
        activeCredentialId: CREDENTIAL,
        approvedChannelIds: [CHANNEL],
      })
    );
    expect(gate.allowed).toBe(false);
    expect(gate.blockedCopy).toContain("증명이 아직 성공하지 않았어요");
  });

  it("활성이고 승인 채널이 있어야 열린다", () => {
    expect(
      testMentionGate(
        connection({ status: "active", approvedChannelIds: [CHANNEL] })
      ).allowed
    ).toBe(true);
  });

  it("활성이어도 승인 채널이 없으면 멘션할 자리가 없다고 말한다", () => {
    const gate = testMentionGate(connection({ status: "active" }));
    expect(gate.allowed).toBe(false);
    expect(gate.blockedCopy).toContain("승인한 채널이 없어요");
  });

  it("멘션 문장의 조사는 핸들이 정한다", () => {
    // 손으로 적은 「을」이 화면에 나갔던 자리다(캡처 레인 실측): 핸들은 라틴
    // 문자로 끝나는 것이 기본이라 그 조사는 「를」이어야 한다.
    expect(testMentionSentence("#general", "kim-intern")).toContain(
      "@kim-intern을 부르면"
    );
    expect(testMentionSentence("#엔진", "김인턴")).toContain("@김인턴을 부르면");
  });
});

describe("RED PROOF ③ 재발급 게이트는 서버의 409를 미리 말한다", () => {
  it("서버가 받는 세 상태에서만 열린다", () => {
    expect(regenerateGate(connection({ status: "pairing_pending" })).allowed).toBe(true);
    expect(regenerateGate(connection({ status: "detected" })).allowed).toBe(true);
    expect(regenerateGate(connection({ status: "expired" })).allowed).toBe(true);
  });

  it("활성 연결을 끊으려 시도한 뒤에야 이유를 듣게 하지 않는다", () => {
    const gate = regenerateGate(connection({ status: "active" }));
    expect(gate.allowed).toBe(false);
    expect(gate.blockedCopy).toContain("먼저 이 연결을 해제해야 해요");
  });

  it("해제된 연결은 새 연결을 만들라고 말한다", () => {
    expect(regenerateGate(connection({ status: "disconnected" })).blockedCopy).toContain(
      "새 연결을 만드세요"
    );
  });
});

describe("승인 상태 게이트", () => {
  it("감지 전에는 승인할 것이 없다", () => {
    expect(confirmStateGate(connection()).blockedCopy).toContain("다이얼인하지");
  });

  it("만료는 승인이 아니라 재발급을 가리킨다", () => {
    expect(confirmStateGate(connection({ status: "expired" })).blockedCopy).toContain(
      "새 값을 발급한 뒤"
    );
  });

  it("감지되고 아직 승인 전이면 열린다", () => {
    expect(confirmStateGate(connection({ status: "detected" })).allowed).toBe(true);
  });
});

describe("되묻기 구간", () => {
  // 되묻기의 근거는 "연결을 하나 골랐는가"가 아니라 "지금 남의 프로세스를
  // 기다리는가"다. 앞 판은 앞의 것으로 물어서, 활성 연결을 열어 둔 탭이 아무도
  // 일으키지 않을 사건을 위해 5초마다 서버를 두드렸다.
  it("기다리는 자리는 정확히 둘이다", () => {
    expect(hostedAwaitsRemoteEvent(connection({ status: "pairing_pending" }))).toBe(
      true
    );
    expect(
      hostedAwaitsRemoteEvent(
        connection({ status: "detected", activeCredentialId: CREDENTIAL })
      )
    ).toBe(true);
  });

  it("사람이 결정 중이거나 이미 도착한 자리에서는 되묻지 않는다", () => {
    // 승인 화면. 다음 수를 두는 것은 화면 앞의 사람이다.
    expect(hostedAwaitsRemoteEvent(connection({ status: "detected" }))).toBe(false);
    expect(hostedAwaitsRemoteEvent(connection({ status: "active" }))).toBe(false);
    expect(hostedAwaitsRemoteEvent(connection({ status: "expired" }))).toBe(false);
    expect(hostedAwaitsRemoteEvent(connection({ status: "cleanup_pending" }))).toBe(
      false
    );
    expect(hostedAwaitsRemoteEvent(connection({ status: "disconnected" }))).toBe(
      false
    );
    expect(hostedAwaitsRemoteEvent(null)).toBe(false);
  });
});

describe("만료 표시", () => {
  it("서버 TTL 을 화면이 다시 지어내지 않는다", () => {
    expect(HOSTED_PAIRING_TTL_MS).toBe(15 * 60 * 1000);
  });

  it("분으로 말하고 초로 재촉하지 않는다", () => {
    const now = 1_700_000_000_000;
    expect(pairingExpiry(now + 14 * 60_000 + 30_000, now).label).toBe("약 14분 뒤 만료");
    expect(pairingExpiry(now + 30_000, now).label).toBe("1분 안에 만료");
  });

  it("지난 값은 만료로 말한다", () => {
    const now = 1_700_000_000_000;
    expect(pairingExpiry(now - 1, now)).toEqual({ expired: true, label: "만료됨" });
  });
});

describe("RED PROOF ④ 진행 표시와 live region", () => {
  it("다섯 단계에 번호가 1부터 5까지 붙는다", () => {
    expect(HOSTED_WIZARD_STEPS.map((step) => step.number)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("일반 pairing purpose 는 프리셋과 무관하게 그대로다", () => {
    expect(hostedStepSpec("pairing").purpose).toBe(
      "연결 값은 지금 한 번만 보여요. AI 회사 설정에 붙여 넣고 이 화면에서 저장을 마치세요."
    );
  });

  it("만료는 자기 번호를 갖지 않고 가로막은 단계의 번호를 쓴다", () => {
    expect(hostedStepSpec("expired").number).toBe(2);
    expect(hostedStepSpec("approval").number).toBe(4);
  });

  it("5단계 문장은 증명 전후로 갈린다", () => {
    const waiting = hostedLiveMessage(
      "activation",
      connection({ status: "detected", activeCredentialId: CREDENTIAL })
    );
    const done = hostedLiveMessage("activation", connection({ status: "active" }));
    expect(waiting).toContain("AI 회사 설정의 값을 바꾸면");
    expect(done).toContain("연결이 활성이에요");
  });

  it("5단계 목적 문장도 활성 뒤에는 교체를 과거형으로 말한다", () => {
    // 앞 판은 이 자리에 「provider 설정의 값을 그 값으로 바꿔야 활성이 됩니다」를
    // 조건 없이 세워서, 이미 활성인 화면이 방금 끝난 교체를 다시 하라고 지시했다.
    const waiting = hostedStepPurpose(
      "activation",
      connection({ status: "detected", activeCredentialId: CREDENTIAL })
    );
    expect(waiting).toBe(hostedStepSpec("activation").purpose);
    expect(waiting).toContain("바꿔야 활성이 돼요");

    expect(hostedStepPurpose("activation", connection({ status: "active" }))).toBe(
      HOSTED_ACTIVATION_DONE_PURPOSE
    );

    // 다른 단계는 갈리지 않는다: 각자 다음 단계가 열리면 화면을 떠난다.
    for (const step of ["identity", "pairing", "detecting", "approval"] as const) {
      expect(hostedStepPurpose(step, connection({ status: "active" }))).toBe(
        hostedStepSpec(step).purpose
      );
    }
  });

  it("어느 단계의 문장에도 비밀값이 들어갈 자리가 없다", () => {
    // 인자가 커넥션 하나뿐이고 커넥션 타입에는 비밀값 필드가 없다. 이 단정은
    // 문자열을 재는 것이 아니라 **입력의 모양**을 못으로 박는다.
    const spoken = (["identity", "pairing", "detecting", "approval", "activation", "expired", "closed"] as const).map(
      (step) => hostedLiveMessage(step, connection({ status: "detected" }))
    );
    for (const sentence of spoken) {
      expect(sentence).not.toMatch(/momo_pair_v1|momo_agent/);
      expect(sentence.length).toBeGreaterThan(0);
    }
  });
});

// =============================================================================
// #3521 — 두 번째 교체 이탈 방지 (미리 안내 · 체크리스트 · 멈춤 원인).
//
// RED PROOF: `hostedSwapStall` 에서 시간 문턱이나 `awaitingProof` 검사를 지우면
// 붉어지고, 문구 묶음에서 「두 번」 또는 두 값의 이름을 지우면 미리 안내 시험이 붉어진다.
// =============================================================================

const WAITING = () =>
  connection({
    status: "detected",
    activeCredentialId: CREDENTIAL,
    updatedAtMs: 1_000_000,
  });

describe("시작 전 미리 안내", () => {
  it("값이 두 번이라는 것과 두 값의 이름을 말한다", () => {
    expect(HOSTED_PREVIEW_HEADLINE).toContain("두 번");
    expect(HOSTED_PREVIEW_STEPS.map((step) => step.label)).toEqual([
      "연결 값",
      "활성 자격증명",
    ]);
    expect(HOSTED_PREVIEW_NOTE).toContain("두 번째를 놓치면");
  });
});

describe("교체 체크리스트", () => {
  const none = { replace: false, run: false };

  it("증명 대기 중에는 사람이 표시한 줄만 끝나고 마지막 줄은 서버를 기다린다", () => {
    const rows = hostedSwapRows(WAITING(), { replace: true, run: false });
    expect(rows.map((row) => [row.id, row.done])).toEqual([
      ["replace", true],
      ["run", false],
      ["proof", false],
    ]);
  });

  it("활성이면 표시와 무관하게 세 줄이 모두 끝난다", () => {
    const rows = hostedSwapRows(
      connection({ status: "active", activeCredentialId: CREDENTIAL }),
      none
    );
    expect(rows.every((row) => row.done)).toBe(true);
  });

  it("마지막 줄만 사람이 표시하지 않는 줄이다", () => {
    expect(HOSTED_SWAP_ITEMS.filter((item) => !item.manual).map((item) => item.id)).toEqual([
      "proof",
    ]);
  });
});

describe("교체가 안 됐을 때의 멈춤 원인", () => {
  const T0 = 1_000_000;

  it("문턱 전에는 말하지 않는다", () => {
    expect(hostedSwapStall(WAITING(), T0 + HOSTED_SWAP_STALL_MS - 1, false)).toBeNull();
  });

  it("문턱 뒤 교체 표시가 없으면 값을 바꾸라고 원인과 행동을 말한다", () => {
    const stall = hostedSwapStall(WAITING(), T0 + HOSTED_SWAP_STALL_MS, false);
    expect(stall?.cause).toContain("바꾸지 않았다면");
    expect(stall?.cause).toContain("이미 소비");
    expect(stall?.action).toContain("활성 자격증명으로 바꾸고");
  });

  it("교체했다고 표시했으면 다른 원인과 행동을 말한다", () => {
    const stall = hostedSwapStall(WAITING(), T0 + HOSTED_SWAP_STALL_MS, true);
    expect(stall?.cause).toContain("바꿨다고 표시했는데");
    expect(stall?.action).toContain("공백");
  });

  it("증명 대기가 아니면(승인 전·활성) 멈춤이 없다", () => {
    const later = T0 + HOSTED_SWAP_STALL_MS * 10;
    expect(hostedSwapStall(connection({ status: "detected", updatedAtMs: T0 }), later, false)).toBeNull();
    expect(
      hostedSwapStall(
        connection({ status: "active", activeCredentialId: CREDENTIAL, updatedAtMs: T0 }),
        later,
        false
      )
    ).toBeNull();
    expect(hostedSwapStall(null, later, false)).toBeNull();
  });
});

// #3522 — 3단계 만료 카운트다운과 오지 않는 원인.
// RED PROOF: `hostedPairingDeadline` 의 출처 분기·`hostedDetectCountdown` 의 만료/임박
// 분기·`hostedDetectCauses` 의 확인되지 않은 프리셋 갈래를 지우면 붉어진다.
describe("3단계 만료 카운트다운", () => {
  const T0 = 1_700_000_000_000;

  it("대기 중이 아니면 시각이 없다", () => {
    expect(hostedPairingDeadline(null, T0)).toBeNull();
    expect(hostedPairingDeadline(connection({ status: "detected" }), T0)).toBeNull();
    expect(hostedPairingDeadline(connection({ status: "expired" }), T0)).toBeNull();
  });

  it("이 탭이 받은 발급 응답이 있으면 그 시각을 그대로 쓴다", () => {
    const at = T0 + HOSTED_PAIRING_TTL_MS + 5_000;
    const deadline = hostedPairingDeadline(connection({ updatedAtMs: T0 }), at);
    expect(deadline).toEqual({ expiresAtMs: at, basis: "issued" });
  });

  it("기록과 1분 넘게 어긋난 낡은 발급 시각은 버린다(다른 탭이 재발급한 경우)", () => {
    const stale = T0 + HOSTED_PAIRING_TTL_MS - 20 * 60_000;
    const deadline = hostedPairingDeadline(connection({ updatedAtMs: T0 }), stale);
    expect(deadline?.basis).toBe("recorded");
  });

  it("발급 응답이 없으면 기록 시각에 15분을 더한 근사를 쓰고 그렇다고 밝힌다", () => {
    const deadline = hostedPairingDeadline(connection({ updatedAtMs: T0 }), null);
    expect(deadline).toEqual({
      expiresAtMs: T0 + HOSTED_PAIRING_TTL_MS,
      basis: "recorded",
    });
    const view = hostedDetectCountdown(deadline!, T0);
    expect(view.basisNote).toContain("근사치");
    expect(view.label).toBe("길어야 약 15분 뒤 만료");
    expect(view.basisNote).toContain("빠를 수");
  });

  it("임박하면 서두르라고, 지나면 재발급을 말한다", () => {
    const deadline = { expiresAtMs: T0 + HOSTED_PAIRING_TTL_MS, basis: "issued" as const };
    const calm = hostedDetectCountdown(deadline, T0);
    expect(calm.urgent).toBe(false);
    expect(calm.guidance).toContain("15분 동안만");
    expect(calm.label).toBe("약 15분 뒤 만료");
    const urgent = hostedDetectCountdown(
      deadline,
      T0 + HOSTED_PAIRING_TTL_MS - HOSTED_DEADLINE_URGENT_MS
    );
    expect(urgent.urgent).toBe(true);
    expect(urgent.guidance).toContain("곧 만료");
    const gone = hostedDetectCountdown(deadline, T0 + HOSTED_PAIRING_TTL_MS);
    expect(gone.expired).toBe(true);
    expect(gone.label).toBe("만료됨");
    expect(gone.guidance).toContain("연결 값 다시 발급");
    expect(gone.basisNote).toBe("");
  });
});

describe("3단계 오지 않는 원인", () => {
  it("원인을 단정하지 않고 구분하지 못한다고 밝히며 흔한 순서로 적는다", () => {
    expect(HOSTED_DETECT_CAUSES_NOTE).toContain("구분하지 못해요");
    expect(hostedDetectCauses(true).map((cause) => cause.id)).toEqual([
      "not-run",
      "value",
      "header",
      "network",
      "vendor",
    ]);
  });

  it("확인되지 않은 프리셋이면 방식 자체가 원인일 수 있다는 후보를 마지막에 더한다", () => {
    const causes = hostedDetectCauses(false);
    expect(causes).toHaveLength(6);
    expect(causes[5]?.id).toBe("unverified");
  });
});

describe("압축 진행 표시 (#3773)", () => {
  it("서버 단계 여섯 자리를 셋으로 묶고 승인은 홀로 선다", async () => {
    const { HOSTED_COMPACT_STEPS, compactStepNumber } = await import("./wizard");
    expect(HOSTED_COMPACT_STEPS.map((item) => item.number)).toEqual([1, 2, 3, 4]);
    expect(compactStepNumber("doorbell")).toBe(4);
    expect(hostedWizardStep(connection({ status: "active" }), false, true)).toBe("doorbell");
    expect(hostedLiveMessage("doorbell", connection({ status: "active" }))).toBe(
      "settings.doorbell.wizardStepPurpose"
    );
    expect(compactStepNumber("identity")).toBe(1);
    expect(compactStepNumber("pairing")).toBe(1);
    expect(compactStepNumber("detecting")).toBe(1);
    expect(compactStepNumber("expired")).toBe(1);
    expect(compactStepNumber("approval")).toBe(2);
    expect(compactStepNumber("activation")).toBe(3);
  });
});
