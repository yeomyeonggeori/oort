import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchRoster, type RosterMember } from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import { memberRowLabel } from "../directory/model";
import { THREAD_FACE_SIZE } from "../timeline/threadSummary";
import { DENSITY, DENSITY_IDS } from "../../design/density";
import {
  avatarIdentity,
  BRAND_FACE_MIN_SIZE,
  DEFAULT_IDENTITY_ASLEEP_KEY,
  defaultIdentityFace,
  defaultIdentityStatusKey,
  isDefaultIdentity,
} from "./avatar";

// =============================================================================
// 기본 신원(코메토)의 얼굴 · 상태 글 판정 (#6826, ADR-0201 증보 2026-12-10 KM14 · KM-V1 · KM-V2)
// 서버 값의 꼴은 #6772의 openapi `RosterMember.defaultIdentity`(true만) · `asleep`(boolean, 없을 수 있음)이다.
// =============================================================================

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
const WS = "00000000-0000-7000-8000-000000000001";

function member(over: Partial<RosterMember> = {}): RosterMember {
  return {
    id: "00000000-0000-7000-8000-0000000006a1",
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "코메토",
    handle: "kometto",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const KOMETTO = member({ defaultIdentity: true });
const face = (m: RosterMember, size: number) => defaultIdentityFace(m, avatarIdentity(m, null), size);

describe("defaultIdentityFace — 32부터 배지, 그 아래는 작은 마크", () => {
  it("문턱은 32다(표정 규격 시트 §3)", () => {
    expect(BRAND_FACE_MIN_SIZE).toBe(32);
  });

  it("자리마다의 실제 한 변으로 갈린다 — 32 미만 자리에 캐릭터 그림 0", () => {
    // 작은 자리: 스레드 얼굴(웹 20 · 폰 22) · 멘션 고르개 · 사이드바 1:1(24) · 폰 사이드바(28) · 촘촘한 대화 줄(28)
    for (const size of [THREAD_FACE_SIZE.web, THREAD_FACE_SIZE.phone, 24, 28, 31]) {
      expect(face(KOMETTO, size), `${size}px`).toBe("mark");
    }
    // 큰 자리: 대화 줄 · 멤버 목록(32) · 대화 줄(여유롭게 36) · 프로필 카드(40 · 44 · 112) · 폰 대화 줄(40)
    for (const size of [32, 36, 40, 44, 112]) {
      expect(face(KOMETTO, size), `${size}px`).toBe("badge");
    }
  });

  it("대화 밀도 세 단계의 대화 줄: 촘촘하게(28)만 작은 마크다", () => {
    const byTier = Object.fromEntries(DENSITY_IDS.map((id) => [id, face(KOMETTO, DENSITY[id].messageAvatar)]));
    expect(byTier).toEqual({ compact: "mark", comfortable: "badge", spacious: "badge" });
  });

  it("다른 에이전트 · 사람 · 모르는 사람은 지금 규칙 그대로다(변화 0)", () => {
    expect(face(member(), 40)).toBeNull();
    expect(face(member({ kind: "human", defaultIdentity: true }), 40)).toBeNull();
    expect(defaultIdentityFace(null, avatarIdentity(null, null), 40)).toBeNull();
  });

  it("관리자가 올린 사진이 있으면 사진이 먼저다(받는 중 포함)", () => {
    const uploaded = member({
      defaultIdentity: true,
      avatarUrl: `/v1/workspaces/${WS}/members/abc/avatar/content?v=1`,
    });
    expect(face(uploaded, 40)).toBeNull();
    expect(face(member({ defaultIdentity: true, avatarUrl: "/v1/media/a.png" }), 40)).toBeNull();
  });

  it("얼굴은 잠든 때와 깨어난 때가 같다", () => {
    for (const size of [20, 40]) {
      const asleep = face(member({ defaultIdentity: true, asleep: true }), size);
      const awake = face(member({ defaultIdentity: true, asleep: false }), size);
      const unknown = face(member({ defaultIdentity: true }), size);
      expect(asleep).toBe(awake);
      expect(awake).toBe(unknown);
    }
  });

  it("값이 정확히 true일 때만 기본 신원이다", () => {
    expect(isDefaultIdentity(KOMETTO)).toBe(true);
    expect(isDefaultIdentity(member({ defaultIdentity: "true" as unknown as true }))).toBe(false);
    expect(isDefaultIdentity(member())).toBe(false);
  });
});

describe("defaultIdentityStatusKey — 잠든 동안만, 모르면 말하지 않는다", () => {
  it("asleep: true일 때만 상태 글", () => {
    expect(defaultIdentityStatusKey(member({ defaultIdentity: true, asleep: true }))).toBe(DEFAULT_IDENTITY_ASLEEP_KEY);
    expect(defaultIdentityStatusKey(member({ defaultIdentity: true, asleep: false }))).toBeNull();
    expect(defaultIdentityStatusKey(member({ defaultIdentity: true }))).toBeNull();
    // 기본 신원이 아닌 줄에 asleep이 와도(서버는 싣지 않는다) 세우지 않는다.
    expect(defaultIdentityStatusKey(member({ asleep: true }))).toBeNull();
  });

  it("관리자가 멈춘 동안은 세우지 않는다 — 멈춘 코메토는 정해진 말도 하지 않는다(KM3-5)", () => {
    expect(defaultIdentityStatusKey(member({ defaultIdentity: true, asleep: true, paused: true }))).toBeNull();
    expect(defaultIdentityStatusKey(member({ defaultIdentity: true, asleep: true, paused: false }))).toBe(
      DEFAULT_IDENTITY_ASLEEP_KEY
    );
  });

  it("글은 장면 K-10의 문장이고, 영어 화면에는 한글 0", () => {
    expect(ko(DEFAULT_IDENTITY_ASLEEP_KEY)).toBe("정해진 말만 해요 · AI를 붙이면 깨어나요");
    expect(en(DEFAULT_IDENTITY_ASLEEP_KEY)).not.toMatch(/[가-힣]/);
  });

  it("멤버 목록 줄의 접근 가능한 이름이 그 글을 이어 말한다(잠든 때만)", () => {
    const asleep = memberRowLabel(ko, member({ defaultIdentity: true, asleep: true }), "첫 주인");
    expect(asleep).toBe(
      "코메토 @kometto, 에이전트, 첫 주인 님이 관리, 정해진 말만 해요 · AI를 붙이면 깨어나요, 다이렉트 메시지 열기"
    );
    const awake = memberRowLabel(ko, member({ defaultIdentity: true, asleep: false }), "첫 주인");
    expect(awake).toBe("코메토 @kometto, 에이전트, 첫 주인 님이 관리, 다이렉트 메시지 열기");
  });
});

describe("fetchRoster — 두 값의 꼴(#6772 openapi)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCoreHost();
  });

  it("defaultIdentity는 true만, asleep은 boolean만 남고, 줄은 지우지 않는다", async () => {
    const session: SessionPort = {
      getAccessToken: () => "access-token",
      getRefreshToken: () => null,
      getPersistedSession: () => null,
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
    };
    installCoreHost({
      apiBase: () => "https://oort.test",
      absoluteApiBase: () => "https://oort.test",
      buildMode: () => "test",
      session,
    });
    const row = (n: string, over: Record<string, unknown>) => ({
      ...member({ id: `00000000-0000-7000-8000-0000000007${n}` }),
      ...over,
    });
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          members: [
            row("01", { defaultIdentity: true, asleep: true }),
            row("02", { defaultIdentity: true, asleep: false }),
            row("03", { defaultIdentity: true }),
            row("04", { defaultIdentity: "true", asleep: "true" }),
            row("05", { defaultIdentity: false, asleep: 1 }),
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const roster = await fetchRoster(WS);
    expect(roster).toHaveLength(5);
    expect(roster.map((m) => m.defaultIdentity)).toEqual([true, true, true, undefined, undefined]);
    expect(roster.map((m) => m.asleep)).toEqual([true, false, undefined, undefined, undefined]);
    expect("asleep" in roster[3]!).toBe(false);
  });
});
