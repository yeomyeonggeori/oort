import { describe, expect, it } from "vitest";
import {
  agentLivenessFromWire,
  ApiError,
  type AgentLivenessState,
} from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { createMessageCopy } from "../../testkit";
import { agentLivenessDot } from "../presence/statusDot";
import * as liveness from "./liveness";
import {
  canOfferWake,
  livenessAccessibleName,
  livenessToneFor,
  livenessView,
  mayActOnLiveness,
  toolErrorText,
  wakeCooldownLabel,
  wakeFailureText,
  wakeLabel,
  wakeLimitedText,
  wakeRequestedSentence,
} from "./liveness";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const view = (state: AgentLivenessState, minutesAgo?: number) =>
  livenessView(
    {
      state,
      ...(minutesAgo === undefined ? {} : { lastSignalAtMs: NOW - minutesAgo * MIN }),
    },
    NOW
  );

describe("생존 라벨 (ADR-0200 D4): 「연결됨」이 아니라 「지금 살아 있는가」", () => {
  it("다섯 라벨", () => {
    expect(view("responsive", 3).text).toBe("응답함 3분 전");
    expect(view("alive_idle", 2).text).toBe("살아 있음 · 대기 중");
    expect(view("work_waiting").text).toBe("일이 기다리는 중");
    expect(view("woken_not_collected").text).toBe("깨웠지만 아직 안 가져감");
    expect(view("unresponsive", 95).text).toBe("응답 없음 1시간");
    expect(view("unresponsive", 12).text).toBe("응답 없음 12분");
  });

  it("나머지 상태도 낱말이 있다", () => {
    expect(view("quiet", 40).text).toBe("조용함 · 마지막 응답 40분 전");
    expect(view("error").text).toBe("호출이 거절됨");
    expect(view("inactive").text).toBe("연결이 꺼져 있어요");
  });

  it("n분은 서버가 알린 마지막 신호에서 온다: 신호가 없으면 숫자를 지어내지 않는다", () => {
    expect(view("unresponsive").text).toBe("응답 없음");
    expect(view("quiet").text).toBe("조용함");
    // 1분 미만은 「0분 전」이 아니라 「방금」이다.
    expect(livenessView({ state: "responsive", lastSignalAtMs: NOW - 20_000 }, NOW).text).toBe(
      "방금 응답함"
    );
  });

  it("「응답함」은 서버가 알린 응답 상태에만 쓴다", () => {
    for (const state of [
      "alive_idle",
      "work_waiting",
      "woken_not_collected",
      "unresponsive",
      "quiet",
      "error",
      "inactive",
    ] as const) {
      expect(view(state, 1).text).not.toContain("응답함");
    }
  });

  it("색은 사람이 할 일이 있는 상태만 경고다", () => {
    const tone = (s: AgentLivenessState) => view(s, 5).tone;
    expect(tone("responsive")).toBe("ok");
    expect(tone("alive_idle")).toBe("neutral");
    expect(tone("quiet")).toBe("neutral");
    expect(tone("inactive")).toBe("neutral");
    for (const s of ["work_waiting", "woken_not_collected", "unresponsive", "error"] as const) {
      expect(tone(s)).toBe("warn");
    }
  });

  it("좁은 자리용 낱말이 있고 접근성 이름은 뜻을 덧붙인다", () => {
    expect(view("responsive", 3).short).toBe("응답함");
    // 사이드바의 다른 알약(「대기 n번째」)과 낱말이 겹치지 않는다.
    expect(view("work_waiting").short).toBe("일이 밀림");
    expect(view("work_waiting").short).not.toContain("대기");
    expect(view("woken_not_collected").short).toBe("안 가져감");
    expect(livenessAccessibleName(view("alive_idle"))).toContain("일은 가져가지 않고 있어요");
  });

  it("관리자 상세의 닫힌 거절 코드만 문장이 된다", () => {
    expect(toolErrorText("unavailable")).toContain("지금은 쓸 수 없다");
    expect(toolErrorText("not_authorized")).toContain("권한이 없다고");
    expect(toolErrorText("brand_new")).toBeUndefined();
    expect(toolErrorText(undefined)).toBeUndefined();
  });
});

describe("다시 깨우기", () => {
  it("이미 응답하는 에이전트와 꺼진 연결에는 권하지 않는다", () => {
    expect(canOfferWake("responsive")).toBe(false);
    expect(canOfferWake("inactive")).toBe(false);
    for (const s of ["alive_idle", "work_waiting", "woken_not_collected", "quiet", "unresponsive", "error"] as const) {
      expect(canOfferWake(s)).toBe(true);
    }
  });

  it("쿨다운은 서버가 준 때까지 남은 시간이다", () => {
    expect(wakeCooldownLabel(NOW + 42_000, NOW)).toBe("42초 뒤에 다시 깨울 수 있어요");
    expect(wakeCooldownLabel(NOW + 60_000, NOW)).toBe("60초 뒤에 다시 깨울 수 있어요");
    expect(wakeCooldownLabel(NOW + 61_000, NOW)).toBe("2분 뒤에 다시 깨울 수 있어요");
    expect(wakeCooldownLabel(NOW, NOW)).toBeUndefined();
    expect(wakeCooldownLabel(NOW - 1, NOW)).toBeUndefined();
  });

  it("거절은 상태별 문장이다", () => {
    expect(wakeFailureText(new ApiError(404, "x"))).toContain("권한이 없을 수 있어요");
    expect(wakeFailureText(new ApiError(404, "x"))).toContain("도어벨을 쓰지 않거나");
    expect(wakeFailureText(new ApiError(409, "x"))).toContain("도어벨");
    expect(wakeFailureText(new Error("network"))).toContain("잠시 뒤에");
  });

  it("429는 60초 쿨다운과 시간당 한도를 가른다", () => {
    expect(liveness.wakeLimitedText(42)).toBe("방금 깨웠어요.");
    expect(liveness.wakeLimitedText(60)).toBe("방금 깨웠어요.");
    expect(liveness.wakeLimitedText(2700)).toBe("시간당 깨우기 한도에 닿았어요.");
  });

  it("문장 상수는 해요체다", () => {
    for (const [name, value] of Object.entries(liveness)) {
      if (typeof value !== "string") continue;
      expect({ name, value }).not.toMatchObject({ value: expect.stringMatching(/(습니다|합니다)[.]?$/) });
    }
  });
});

describe("응답 파서", () => {
  it("id는 소문자로 접고 모르는 상태는 통과시키지 않는다", () => {
    const parsed = agentLivenessFromWire({
      agentMemberId: "ABC",
      state: "alive_idle",
      lastSignalAtMs: NOW,
    });
    expect(parsed).toEqual({ agentMemberId: "abc", state: "alive_idle", lastSignalAtMs: NOW });
    expect(() => agentLivenessFromWire({ agentMemberId: "a", state: "online" })).toThrow(WireShapeError);
    expect(() => agentLivenessFromWire({ state: "quiet" })).toThrow(WireShapeError);
  });
});

describe("보는 사람에게 맞춘 톤 (#3964): 경고는 할 수 있는 사람에게만", () => {
  it("경고 톤은 owner/admin 에게만 경고이고, 그 밖에는 같은 사실이 중립이다", () => {
    const warn = view("work_waiting");
    expect(warn.tone).toBe("warn");
    expect(livenessToneFor(warn, true)).toBe("warn");
    expect(livenessToneFor(warn, false)).toBe("neutral");
  });

  it("ok 와 neutral 은 보는 사람과 무관하다", () => {
    for (const mayAct of [true, false]) {
      expect(livenessToneFor(view("responsive", 1), mayAct)).toBe("ok");
      expect(livenessToneFor(view("inactive"), mayAct)).toBe("neutral");
    }
  });

  it("다시 깨울 수 있는 역할은 owner/admin 이다", () => {
    expect(mayActOnLiveness("owner")).toBe(true);
    expect(mayActOnLiveness("admin")).toBe(true);
    expect(mayActOnLiveness("member")).toBe(false);
    expect(mayActOnLiveness("guest")).toBe(false);
    expect(mayActOnLiveness(undefined)).toBe(false);
  });
});

describe("생존 라벨 다국어 (#5800): 영어 화면에서 한글이 남지 않는다", () => {
  const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

  it("8개 상태 모두 text·short·meaning 에 한글이 없고 경과 시간도 영어다", () => {
    const states: AgentLivenessState[] = [
      "responsive",
      "alive_idle",
      "work_waiting",
      "woken_not_collected",
      "unresponsive",
      "quiet",
      "error",
      "inactive",
    ];
    for (const state of states) {
      const v = livenessView({ state, lastSignalAtMs: NOW - 3 * MIN }, NOW, en);
      expect(v.text, state).not.toMatch(/[가-힣]/);
      expect(v.short, state).not.toMatch(/[가-힣]/);
      expect(v.meaning, state).not.toMatch(/[가-힣]/);
    }
    expect(livenessView({ state: "responsive", lastSignalAtMs: NOW - 20_000 }, NOW, en).text).toBe(
      "Responded just now"
    );
    expect(livenessView({ state: "responsive", lastSignalAtMs: NOW - 3 * MIN }, NOW, en).text).toBe(
      "Responded 3 min ago"
    );
    expect(livenessView({ state: "unresponsive", lastSignalAtMs: NOW - 95 * MIN }, NOW, en).text).toBe(
      "No response for 1 h"
    );
    expect(livenessView({ state: "quiet", lastSignalAtMs: NOW - 48 * 60 * MIN }, NOW, en).text).toBe(
      "Quiet · Last response 2 d ago"
    );
  });

  it("agentLivenessDot 도 formatMessage 를 넘기면 영어 낱말과 뜻을 돌려준다", () => {
    const dot = agentLivenessDot({ state: "alive_idle", lastSignalAtMs: NOW - 2 * MIN }, NOW, true, en);
    expect(dot.label).toBe("Alive · Idle");
    expect(dot.label).not.toMatch(/[가-힣]/);
    expect(dot.meaning).not.toMatch(/[가-힣]/);
  });

  it("#6473: 다시 깨우기 단추·접수·쿨다운·한도·거절 문장이 영어 사전에서 나온다", () => {
    const samples = [
      wakeLabel(en),
      wakeRequestedSentence(en),
      wakeCooldownLabel(NOW + 45_000, NOW, en) ?? "",
      wakeCooldownLabel(NOW + 180_000, NOW, en) ?? "",
      wakeLimitedText(45, en),
      wakeLimitedText(45, en, true),
      wakeLimitedText(120, en),
      wakeLimitedText(120, en, true),
      wakeFailureText(new ApiError(404, "not found"), en),
      wakeFailureText(new ApiError(409, "conflict"), en),
      wakeFailureText(new ApiError(403, "forbidden"), en),
      wakeFailureText(new Error("boom"), en),
    ];
    for (const s of samples) {
      expect(s.length).toBeGreaterThan(0);
      expect(s).not.toMatch(/[가-힣]/);
    }
    expect(wakeLabel(en)).toBe("Wake again");
    expect(wakeCooldownLabel(NOW + 45_000, NOW, en)).toBe("You can wake it again in 45 seconds");
    expect(wakeCooldownLabel(NOW + 180_000, NOW, en)).toBe("You can wake it again in 3 minutes");
    expect(wakeLimitedText(120, en)).toBe("Hourly wake limit reached.");
    expect(wakeLimitedText(120, en, true)).toBe("Hourly wake limit reached");
    expect(wakeFailureText(new ApiError(409, "conflict"), en)).toBe(
      "Can't wake it. The connection is off or no doorbell is registered."
    );
  });
});
