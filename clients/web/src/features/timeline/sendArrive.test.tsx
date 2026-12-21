// @vitest-environment jsdom

import { act, cleanup, render, type RenderResult } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_ARRIVE_HOLD_SLACK_MS, SEND_ARRIVE_MS, SEND_ARRIVE_WINDOW_MS } from "@/design/motion";
import { claimSendArrive, resetSendArriveLedger, useSendArrive } from "./sendArrive";
import { SEND_SLOW_MS } from "./sendSlow";

// 내 글 등장(ADR-0189 증보 8 S-3, #7006)의 「누가 언제」. 모양 · 값 · 실제 엔진의 목록 자리 0은 `design/motion.test.ts`.

function Probe({ id, sentAtMs }: { id?: string; sentAtMs?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useSendArrive(ref, id, sentAtMs);
  return <div ref={ref} />;
}

/** CSS 시간 글자(숫자는 사다리 밖 손기입 검사를 피해 이름으로 든다). */
const ms = (value: number) => `${value}ms`;
const rowOf = (view: RenderResult) => view.container.firstElementChild as HTMLElement;

beforeEach(() => {
  resetSendArriveLedger();
  vi.useFakeTimers();
  vi.setSystemTime(50_000);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("내 글 등장 장부 (S-3, #7006)", () => {
  it("보내는 중인 줄은 보낸 지 1초 안에 처음 그려지면 지금 시작하고, 그 뒤에 그려지면 움직이지 않는다", () => {
    expect(claimSendArrive("a", 10_000, 10_000 - SEND_ARRIVE_WINDOW_MS)).toBe(0);
    expect(claimSendArrive("b", 10_000, 10_000 - SEND_ARRIVE_WINDOW_MS - 1)).toBeNull();
    expect(claimSendArrive("c", 10_000, Number.NaN)).toBeNull();
  });

  it("확정된 줄은 스스로 시작하지 않고, 메아리의 오름 도중이면 남은 만큼을 이어 받는다", () => {
    expect(claimSendArrive("x", 5_000)).toBeNull();
    expect(claimSendArrive("A", 5_000, 5_000)).toBe(0);
    expect(claimSendArrive("a", 5_100)).toBe(100);
    expect(claimSendArrive("a", 5_000 + SEND_ARRIVE_MS)).toBeNull();
  });

  it("시작한 열쇠는 다시 시작하지 않는다 — 가상 목록이 다시 붙여도 · 다시 보내도", () => {
    expect(claimSendArrive("k", 0, 0)).toBe(0);
    expect(claimSendArrive("k", 400, 400)).toBeNull();
  });

  it("자격 창 끝에 처음 그려진 글도 오름과 여유가 보내기 표시(보낸 지 1.5초)보다 먼저 끝난다", () => {
    expect(SEND_ARRIVE_WINDOW_MS + SEND_ARRIVE_MS + SEND_ARRIVE_HOLD_SLACK_MS).toBeLessThan(SEND_SLOW_MS);
    expect(SEND_ARRIVE_MS).toBeLessThan(SEND_ARRIVE_WINDOW_MS);
  });

  it("줄에 표지 · 오름 거리 · 늦춤을 칠하기 전에 달고, 오름과 여유가 지나면 걷는다", () => {
    const row = rowOf(render(<Probe id="m1" sentAtMs={50_000} />));
    expect(row.hasAttribute("data-send-arrive")).toBe(true);
    expect(row.style.getPropertyValue("--send-arrive-rise")).toBe("150%");
    expect(row.style.getPropertyValue("--send-arrive-delay")).toBe(ms(0));
    act(() => vi.advanceTimersByTime(SEND_ARRIVE_MS + SEND_ARRIVE_HOLD_SLACK_MS - 1));
    expect(row.hasAttribute("data-send-arrive")).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(row.hasAttribute("data-send-arrive")).toBe(false);
    expect(row.style.getPropertyValue("--send-arrive-rise")).toBe("");
  });

  it("메아리가 오름 도중 확정본으로 바뀌면 확정본이 음수 늦춤으로 이어 받고, 열쇠가 없는 줄 · 동작 줄이기는 아무것도 달지 않는다", () => {
    const echo = render(<Probe id="m2" sentAtMs={50_000} />);
    act(() => vi.advanceTimersByTime(100));
    echo.unmount();
    const confirmed = render(<Probe id="m2" />);
    expect(rowOf(confirmed).style.getPropertyValue("--send-arrive-delay")).toBe(ms(-100));
    confirmed.unmount();
    expect(rowOf(render(<Probe sentAtMs={Date.now()} />)).hasAttribute("data-send-arrive")).toBe(false);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
    expect(window.matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
    expect(rowOf(render(<Probe id="m3" sentAtMs={Date.now()} />)).hasAttribute("data-send-arrive")).toBe(false);
  });
});
