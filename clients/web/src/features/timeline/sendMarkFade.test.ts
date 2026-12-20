// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fadeConfirmedMark, noteSendConfirmed } from "./sendMarkFade";

// =============================================================================
// 보내진 글의 시계가 제자리에서 흐리게 사라진다 (#6852). 확정으로 내려가는 대기 줄만 — 지우기 · 대화 바꾸기는 곧바로 사라진다.
// =============================================================================

function mark(rect: Partial<DOMRect> = { left: 120, top: 40, width: 33, height: 16 }): HTMLElement {
  const el = document.createElement("span");
  el.setAttribute("data-send-pending", "");
  el.setAttribute("data-testid", "pending-mark");
  el.innerHTML = '<span role="img" aria-label="전송 중" tabindex="0" data-testid="pending-slow"><svg></svg></span>';
  el.getBoundingClientRect = () => ({ x: 0, y: 0, right: 0, bottom: 0, toJSON: () => ({}), left: 0, top: 0, width: 0, height: 0, ...rect }) as DOMRect;
  document.body.append(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("보내진 글의 시계 흐림", () => {
  it("확정 알림이 있는 줄만 같은 화면 자리에 표시의 그림을 띄우고, 흐림이 끝나면 뗀다", () => {
    noteSendConfirmed("k1", 1_000);
    const ghost = fadeConfirmedMark("k1", mark(), 1_100);
    expect(ghost).not.toBeNull();
    expect(ghost!.hasAttribute("data-send-fade")).toBe(true);
    expect(ghost!.getAttribute("aria-hidden")).toBe("true");
    expect(ghost!.style.getPropertyValue("--send-fade-x")).toBe("120");
    expect(ghost!.style.getPropertyValue("--send-fade-y")).toBe("40");
    // 줄의 표시로 읽히지 않는다: 시험 id · 초점 · 낭독 이름 · 배치 표지 0.
    expect(ghost!.querySelector("[data-testid], [tabindex], [role], [aria-label]")).toBeNull();
    expect(ghost!.hasAttribute("data-send-pending")).toBe(false);
    expect(document.querySelectorAll("[data-send-fade]")).toHaveLength(1);
    ghost!.dispatchEvent(new Event("animationend"));
    expect(document.querySelectorAll("[data-send-fade]")).toHaveLength(0);
  });

  it("흐림이 끝났다는 사건이 오지 않아도 잠시 뒤 뗀다", () => {
    vi.useFakeTimers();
    noteSendConfirmed("k2", Date.now());
    fadeConfirmedMark("k2", mark());
    expect(document.querySelectorAll("[data-send-fade]")).toHaveLength(1);
    vi.advanceTimersByTime(400);
    expect(document.querySelectorAll("[data-send-fade]")).toHaveLength(0);
  });

  it("확정 알림이 없으면(지우기 · 대화 바꾸기) · 오래됐으면 · 그릴 자리가 없으면 띄우지 않고, 알림은 한 번만 쓴다", () => {
    expect(fadeConfirmedMark("none", mark(), 1_000)).toBeNull();
    noteSendConfirmed("old", 1_000);
    expect(fadeConfirmedMark("old", mark(), 2_100)).toBeNull();
    noteSendConfirmed("empty", 1_000);
    expect(fadeConfirmedMark("empty", mark({ width: 0, height: 0 }), 1_100)).toBeNull();
    noteSendConfirmed("once", 1_000);
    expect(fadeConfirmedMark("once", mark(), 1_100)).not.toBeNull();
    expect(fadeConfirmedMark("once", mark(), 1_150)).toBeNull();
  });
});
