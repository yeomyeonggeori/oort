import { describe, expect, it } from "vitest";
import { contrast } from "../../design/color";
import { CANVAS_STOPS, MODES, THEME_IDS, THEMES } from "../../design/themes";
import {
  ONBOARDING_DOT_ROLES,
  GUIDE_STATE_TABLE,
  GUIDE_STATES,
  KOMETTO_EXPRESSIONS,
  assertGuideLine,
  expressionForState,
  isKomettoExpression,
  onboardingDotScreens,
  onboardingDots,
  type OnboardingDots,
} from "./guide";

import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";

// 문장은 사전(`onboarding.json`)에 있다(#6064). 시험은 제품과 같은 한국어 생성물로 키를 풀어 예전 한국어를 그대로 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const stepLabel = (dots: OnboardingDots | null): string => {
  if (dots === null) throw new Error("no dots");
  return ko(dots.labelRef.key, dots.labelRef.values);
};

describe("상태 → 표정 표 (ADR-0193 D11)", () => {
  it("has the six rows of the decision table, in order", () => {
    expect(GUIDE_STATE_TABLE.map((r) => [r.state, r.expression])).toEqual([
      ["awaiting", "idle"],
      ["checking", "thinking"],
      ["success", "happy"],
      ["trouble", "flustered"],
      ["preparing", "working"],
      ["skipped", "sleepy"],
    ]);
  });

  it("is one-to-one: every expression appears exactly once, every state exactly once", () => {
    const expressions = GUIDE_STATE_TABLE.map((r) => r.expression);
    expect(new Set(expressions).size).toBe(6);
    expect([...expressions].sort()).toEqual([...KOMETTO_EXPRESSIONS].sort());
    expect(GUIDE_STATE_TABLE.map((r) => r.state)).toEqual([...GUIDE_STATES]);
  });

  it("keeps the #2806 expression ids", () => {
    expect([...KOMETTO_EXPRESSIONS]).toEqual([
      "idle",
      "thinking",
      "happy",
      "flustered",
      "working",
      "sleepy",
    ]);
    expect(isKomettoExpression("happy")).toBe(true);
    expect(isKomettoExpression("joy")).toBe(false);
  });

  it("resolves a state to its expression", () => {
    expect(expressionForState("checking")).toBe("thinking");
    expect(expressionForState("trouble")).toBe("flustered");
  });
});

describe("말풍선 문장 (표정만 있고 문장이 빈 사용 거부)", () => {
  it("rejects an empty line", () => {
    expect(() => assertGuideLine("")).toThrow(/needs a line/);
  });

  it("rejects a whitespace-only line", () => {
    expect(() => assertGuideLine("   \n ")).toThrow(/needs a line/);
  });

  it("passes a real sentence through, trimmed", () => {
    expect(assertGuideLine(" 어디로 갈까요? ")).toBe("어디로 갈까요?");
  });
});

describe("진행 점 흐름 모델 (ADR-0193 D10)", () => {
  it("counts dots per route: login 1~2, invite 2, claim 3", () => {
    expect(onboardingDotScreens("login")).toHaveLength(1);
    expect(onboardingDotScreens("login", { aiConnect: true })).toHaveLength(2);
    expect(onboardingDotScreens("invite")).toHaveLength(2);
    // 초대 · 팀 AI는 첫 대화의 시작 카드로 내려갔다(ADR-0185 2026-12-10 증보, #6840): 5 → 3.
    expect(onboardingDotScreens("claim")).toHaveLength(3);
  });

  it("shares one line from before sign-in through AI 연결 on the claim route", () => {
    expect(onboardingDotScreens("claim")).toEqual([
      "claim",
      "workspace-profile",
      "ai-connect",
    ]);
    // 초대 · 팀 AI는 더는 claim 경로의 화면이 아니다(시작 카드, #6840).
    expect(onboardingDotScreens("claim")).not.toContain("invite");
    expect(onboardingDotScreens("claim")).not.toContain("team-ai");
    expect(onboardingDotScreens("invite").at(-1)).toBe("ai-connect");
  });

  it("draws nothing on the first screen (D0) and the first conversation (D5)", () => {
    for (const route of ["login", "invite", "claim"] as const) {
      expect(onboardingDots(route, "welcome")).toBeNull();
      expect(onboardingDots(route, "first-conversation")).toBeNull();
    }
  });

  it("draws nothing for a screen that is not on the route", () => {
    expect(onboardingDots("login", "workspace-profile")).toBeNull();
    expect(onboardingDots("login", "ai-connect")).toBeNull();
  });

  it("marks done / current / todo and names the step for a screen reader", () => {
    expect(onboardingDots("claim", "workspace-profile")).toEqual({
      total: 3,
      current: 2,
      dots: ["done", "current", "todo"],
      labelRef: { key: "onboarding.guide.stepLabel", values: { total: "3", current: "2" } },
    });
    expect(stepLabel(onboardingDots("claim", "workspace-profile"))).toBe("3단계 중 2단계");
    expect(stepLabel(onboardingDots("claim", "ai-connect"))).toBe("3단계 중 3단계");
    // 내려간 단계에는 점이 없다(그 장이 서면 점 줄 밖이라는 뜻, #6840).
    expect(onboardingDots("claim", "team-ai")).toBeNull();
    expect(onboardingDots("claim", "invite")).toBeNull();
    expect(onboardingDots("invite", "team-ai")).toBeNull();
    expect(onboardingDots("invite", "join")).toEqual({
      total: 2,
      current: 1,
      dots: ["current", "todo"],
      labelRef: { key: "onboarding.guide.stepLabel", values: { total: "2", current: "1" } },
    });
    expect(stepLabel(onboardingDots("login", "sign-in", { aiConnect: true }))).toBe(
      "2단계 중 1단계"
    );
    // claim 경로는 claim · S1 · AI 연결 셋(초대 · 팀 AI는 시작 카드로, #6840).
    expect(onboardingDots("claim", "ai-connect")?.dots).toEqual([
      "done",
      "done",
      "current",
    ]);
  });
});

describe("진행 점 색은 바닥 위에서 비텍스트 3:1 (WCAG 1.4.11, #2807 M3)", () => {
  it("maps todo to line-strong, not the mockup muted-soft", () => {
    expect(ONBOARDING_DOT_ROLES).toEqual({
      done: "ink-muted",
      current: "signal",
      todo: "line-strong",
    });
  });

  for (const theme of THEME_IDS) {
    for (const mode of MODES) {
      it(`${theme}/${mode}: every dot role clears 3:1 on all three canvas stops`, () => {
        const t = THEMES[theme][mode];
        const roles: Record<string, string> = { ...t.color, ...t.derived };
        const failures: string[] = [];
        for (const [state, role] of Object.entries(ONBOARDING_DOT_ROLES)) {
          const fg = roles[role];
          expect(fg, role).toBeTruthy();
          CANVAS_STOPS.forEach((stop, i) => {
            const ratio = contrast(fg, t.canvas[i]);
            if (ratio < 3) failures.push(`${state}(${role}) on ${stop}: ${ratio.toFixed(2)}`);
          });
        }
        expect(failures).toEqual([]);
      });
    }
  }
});
