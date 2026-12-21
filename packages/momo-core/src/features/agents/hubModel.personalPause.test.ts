import { describe, expect, it } from "vitest";
import {
  createMessageService,
  loadMessageCatalog,
  supportedLocales,
  type CatalogLocale,
} from "../../i18n";
import {
  ApiError,
  isPersonalAgentAdminPausedError,
  PERSONAL_AGENT_ADMIN_PAUSED_CODE,
  sanitizeAgentProfile,
  type AgentProfile,
} from "../../lib/api";
import {
  personalAgentResumeLock,
  personalAgentResumeLockReasonKey,
  type PersonalAgentFacts,
} from "./hubModel";

const PERSONAL_AGENT: PersonalAgentFacts = {
  classification: "personal",
  classificationStatus: "classified",
  brain: "team_key",
  callableBy: "everyone",
  executionPlace: "shared_runner",
};

const TEAM_AGENT: PersonalAgentFacts = {
  classification: "team",
  classificationStatus: "classified",
  brain: "team_key",
  callableBy: "everyone",
  executionPlace: "same_server",
};

const LEGACY_UNCLASSIFIED_AGENT: PersonalAgentFacts = {};

const PENDING_AGENT: PersonalAgentFacts = {
  classificationStatus: "pending",
  brain: "personal_key",
};

function makeProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agentMemberId: "00000000-0000-7000-8000-000000000301",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    instructions: "개인 지시",
    enabledTools: [],
    triggers: { mention: true },
    paused: false,
    version: 1,
    updatedBy: "00000000-0000-7000-8000-000000000101",
    updatedAtMs: 1,
    ...overrides,
  };
}

describe("personalAgentResumeLock (#7996)", () => {
  it("관리자 중지(pausedByAdmin: true)일 때 개인 에이전트 재개를 admin_paused로 잠근다", () => {
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, makeProfile({ paused: true, pausedByAdmin: true }))
    ).toBe("admin_paused");
  });

  it("구분값이 없거나 불리언이 아닌 서버 응답은 확인 전까지 unverified로 잠근다", () => {
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, makeProfile({ paused: true }))
    ).toBe("unverified");
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, {
        paused: true,
        pausedByAdmin: null as unknown as boolean,
      })
    ).toBe("unverified");
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, {
        paused: true,
        pausedByAdmin: "false" as unknown as boolean,
      })
    ).toBe("unverified");
    expect(personalAgentResumeLock(PERSONAL_AGENT, null, true)).toBe("unverified");
    expect(
      personalAgentResumeLock(
        { brain: "personal_key" },
        makeProfile({ paused: true })
      )
    ).toBe("unverified");
  });

  it("주인이 직접 멈춘 경우(pausedByAdmin: false)와 활성 상태에서는 재개/일시정지를 잠그지 않는다", () => {
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, makeProfile({ paused: true, pausedByAdmin: false }))
    ).toBeNull();
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, makeProfile({ paused: false }))
    ).toBeNull();
    expect(
      personalAgentResumeLock(PERSONAL_AGENT, makeProfile({ paused: false, pausedByAdmin: false }))
    ).toBeNull();
    expect(personalAgentResumeLock(PERSONAL_AGENT, null, false)).toBeNull();
  });

  it("팀 · 미분류 · 분류 대기 에이전트에는 개인 재개 잠금을 걸지 않는다", () => {
    expect(
      personalAgentResumeLock(TEAM_AGENT, makeProfile({ paused: true, pausedByAdmin: true }))
    ).toBeNull();
    expect(
      personalAgentResumeLock(TEAM_AGENT, makeProfile({ paused: true }))
    ).toBeNull();
    expect(
      personalAgentResumeLock(LEGACY_UNCLASSIFIED_AGENT, makeProfile({ paused: true }))
    ).toBeNull();
    expect(
      personalAgentResumeLock(PENDING_AGENT, makeProfile({ paused: true }))
    ).toBeNull();
  });
});

describe("sanitizeAgentProfile & isPersonalAgentAdminPausedError (#7996)", () => {
  it("pausedByAdmin 불리언만 보존하고 누락·비불리언 값은 undefined로 유지한다", () => {
    expect(sanitizeAgentProfile(makeProfile({ paused: true, pausedByAdmin: true })).pausedByAdmin).toBe(true);
    expect(sanitizeAgentProfile(makeProfile({ paused: true, pausedByAdmin: false })).pausedByAdmin).toBe(false);
    const omitted = sanitizeAgentProfile(makeProfile({ paused: true }));
    expect("pausedByAdmin" in omitted).toBe(false);
    const malformed = sanitizeAgentProfile(
      makeProfile({ paused: true, pausedByAdmin: "false" as unknown as boolean })
    );
    expect("pausedByAdmin" in malformed).toBe(false);
  });

  it("409 personal_agent_admin_paused만 관리자 중지 거절로 판정한다", () => {
    expect(
      isPersonalAgentAdminPausedError(
        new ApiError(409, "stopped by admin", PERSONAL_AGENT_ADMIN_PAUSED_CODE)
      )
    ).toBe(true);
    expect(
      isPersonalAgentAdminPausedError(new ApiError(409, "other conflict", "other_code"))
    ).toBe(false);
    expect(
      isPersonalAgentAdminPausedError(
        new ApiError(403, "forbidden", PERSONAL_AGENT_ADMIN_PAUSED_CODE)
      )
    ).toBe(false);
    expect(isPersonalAgentAdminPausedError(new Error("network"))).toBe(false);
  });
});

describe("개인 에이전트 재개 잠금 이유 7개 언어 사전 (#7996)", () => {
  it("일곱 언어 모두 admin_paused와 unverified 사유 문구를 갖는다", async () => {
    const adminKey = personalAgentResumeLockReasonKey("admin_paused");
    const unverifiedKey = personalAgentResumeLockReasonKey("unverified");
    expect(supportedLocales).toHaveLength(7);

    for (const locale of supportedLocales as readonly CatalogLocale[]) {
      const catalog = await loadMessageCatalog(locale);
      const service = createMessageService({ messageLocale: locale, catalog });
      const adminText = service.formatMessage(adminKey);
      const unverifiedText = service.formatMessage(unverifiedKey);
      expect(adminText, `${locale} admin_paused`).toBeTruthy();
      expect(adminText, `${locale} admin_paused`).not.toBe(adminKey);
      expect(unverifiedText, `${locale} unverified`).toBeTruthy();
      expect(unverifiedText, `${locale} unverified`).not.toBe(unverifiedKey);
      expect(adminText, `${locale} distinct`).not.toBe(unverifiedText);
    }
  });
});
