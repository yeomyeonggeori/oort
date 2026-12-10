// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import {
  clearPhoneLinkCardForTests,
  phoneLinkCardKey,
  readPhoneLinkCard,
} from "./phoneLinkCardStore";
import { clearAllFirstAgentMarkers, firstAgentIsPending } from "./firstAgentStore";
import { forgetStartCards, readStartCards, startCardsKey } from "./startCardsStore";
import { clearFreshSignup, peekFreshSignup } from "./freshSignup";
import { peekKickoffSettled, resetKickoffHoldForTests } from "./firstRunGate";
import {
  recordFirstRunPending,
  recordFreshSignupFirstRun,
  recordLoginFirstRun,
} from "./freshSignupFirstRun";

// 저장소 슬롯 이름은 각 스토어의 비공개 상수다. ConnectPage.test.tsx 가 그러듯
// 여기 그대로 적어 쓰기 순서를 잰다 — 이름이 바뀌면 이 시험이 먼저 붉다.
const FIRST_AGENT_PENDING_SLOT = "momo.web.firstAgentPending.v1";
const FRESH_SIGNUP_SLOT = "oort.freshSignup.v1";

const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "한지후",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

function reset() {
  sessionStorage.clear();
  clearPhoneLinkCardForTests(session.member.workspaceId);
  forgetStartCards(1, session.member.workspaceId);
  clearAllFirstAgentMarkers();
  clearFreshSignup();
  resetKickoffHoldForTests();
}

beforeEach(reset);
afterEach(() => {
  vi.restoreAllMocks();
  reset();
});

/** 실행 중 sessionStorage/localStorage 에 쓰인 키를 순서대로 모은다. */
function recordWrites(run: () => void): string[] {
  const keys: string[] = [];
  const orig = Storage.prototype.setItem;
  const spy = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      keys.push(key);
      return orig.call(this, key, value);
    });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return keys;
}

describe("recordFreshSignupFirstRun (#2301)", () => {
  it("invite-join 이 찍던 순서 그대로 찍는다: 폰 → 첫 에이전트 → 시작 카드 → fresh-signup → 킥오프 홀드", () => {
    expect(peekKickoffSettled()).toBe(true);
    const keys = recordWrites(() => recordFreshSignupFirstRun(session));
    // 시작 카드 문서(#6840)는 새로 들어온 사람에게만 — fresh-signup 앞에 한 번 찍힌다.
    expect(keys).toEqual([
      phoneLinkCardKey(session.member.workspaceId),
      FIRST_AGENT_PENDING_SLOT,
      startCardsKey(session.member.workspaceId),
      FRESH_SIGNUP_SLOT,
    ]);
    expect(readStartCards(session.member.workspaceId)).toEqual({});
    expect(readPhoneLinkCard(session.member.workspaceId)).toBe("pending");
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
    expect(peekFreshSignup()).toEqual({
      workspaceId: session.member.workspaceId,
      memberId: session.member.id,
    });
    expect(peekKickoffSettled()).toBe(false);
  });

  it("recordFirstRunPending 은 pending 둘만 찍고 fresh-signup·홀드는 건드리지 않는다", () => {
    const keys = recordWrites(() =>
      recordFirstRunPending(session.member.workspaceId)
    );
    expect(keys).toEqual([
      phoneLinkCardKey(session.member.workspaceId),
      FIRST_AGENT_PENDING_SLOT,
    ]);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
    expect(peekFreshSignup()).toBeNull();
    expect(peekKickoffSettled()).toBe(true);
    // 같은 링크로 다시 들어온 기존 멤버(`createdMember=false`)에게는 시작 카드 문서가 생기지 않는다(#6840).
    expect(readStartCards(session.member.workspaceId)).toBeNull();
  });

  it("이미 계정이 있는 사람의 새 맥 로그인은 온보딩만 열고 시작 카드 문서는 찍지 않는다 (ADR-0193 D20, #6840)", () => {
    // 양성 대조: 규칙이 열렸다(온보딩 대기 표지가 섰다). 음성 대조: 시작 카드 문서는 없다.
    expect(recordLoginFirstRun(session, { desktop: true })).toBe(true);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
    expect(readStartCards(session.member.workspaceId)).toBeNull();
  });
});
