// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { isBackKey, isWorkItemNotFound, LINK_STATUS_TONE, listReturnState, parseWorkItemNumber, RUN_STATE } from "./workItemDetailModel";

// #7270: 업무 상세의 순수 판정 — 주소 번호 · 같은 404 한 줄 · 칩 뜻 색 · 돌아가는 키.

describe("parseWorkItemNumber", () => {
  it("1 이상 정수 글자만 번호로 읽는다", () => {
    expect(parseWorkItemNumber("7")).toBe(7);
    expect(parseWorkItemNumber("3071")).toBe(3071);
    expect(parseWorkItemNumber("1")).toBe(1);
  });
  it("그 밖은 null(없는 번호와 같은 한 줄)", () => {
    for (const raw of [undefined, "", "0", "-3", "01", "1.5", "abc", "12a", "99999999999"]) {
      expect(parseWorkItemNumber(raw)).toBeNull();
    }
  });
});

describe("isWorkItemNotFound", () => {
  it("서버 404만 찾을 수 없음(볼 수 없음 · 없음 같은 답)", () => {
    expect(isWorkItemNotFound(new ApiError(404, "not found"))).toBe(true);
  });
  it("403 · 500 · 네트워크 실패는 다시 시도 쪽", () => {
    expect(isWorkItemNotFound(new ApiError(500, "boom"))).toBe(false);
    expect(isWorkItemNotFound(new ApiError(403, "forbidden"))).toBe(false);
    expect(isWorkItemNotFound(new TypeError("fetch failed"))).toBe(false);
    expect(isWorkItemNotFound(null)).toBe(false);
  });
});

describe("칩 뜻 색(시안 W7)", () => {
  it("리뷰 기다림 = 주의, 열림 = 좋음, 진행 중 = 에이전트, 멈춤 = 위험", () => {
    expect(LINK_STATUS_TONE.reviewWaiting).toBe("warn");
    expect(LINK_STATUS_TONE.open).toBe("ok");
    expect(RUN_STATE.running.tone).toBe("agent");
    expect(RUN_STATE.paused.tone).toBe("danger");
  });
});

describe("주소와 돌아가기", () => {
  it("상세 주소와 목록의 같은 줄 표시", () => {
    expect(listReturnState(7)).toEqual({ workItemFocus: 7 });
    expect(listReturnState(null)).toBeNull();
  });
});

describe("isBackKey", () => {
  const key = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, "target", { value: target });
    return event;
  };
  it("← · Esc는 돌아간다", () => {
    expect(isBackKey(key({ key: "Escape" }))).toBe(true);
    expect(isBackKey(key({ key: "ArrowLeft" }))).toBe(true);
  });
  it("다른 키 · 보조 키 · 입력 칸 · 조합 중 · 이미 처리된 키는 물러난다", () => {
    expect(isBackKey(key({ key: "ArrowRight" }))).toBe(false);
    expect(isBackKey(key({ key: "ArrowLeft", metaKey: true }))).toBe(false);
    expect(isBackKey(key({ key: "ArrowLeft" }, document.createElement("input")))).toBe(false);
    expect(isBackKey(key({ key: "Escape", isComposing: true }))).toBe(false);
    const handled = key({ key: "Escape" });
    handled.preventDefault();
    expect(isBackKey(handled)).toBe(false);
  });
  it("범위를 주면 그 안이나 바탕에서만(사이드바의 ←는 가져가지 않는다)", () => {
    const scope = document.createElement("div");
    const inside = document.createElement("button");
    const outside = document.createElement("button");
    scope.append(inside);
    document.body.append(scope, outside);
    try {
      expect(isBackKey(key({ key: "ArrowLeft" }, inside), scope)).toBe(true);
      expect(isBackKey(key({ key: "ArrowLeft" }, document.body), scope)).toBe(true);
      expect(isBackKey(key({ key: "ArrowLeft" }, outside), scope)).toBe(false);
    } finally {
      scope.remove();
      outside.remove();
    }
  });
  it("열린 다이얼로그가 있으면 Esc는 그 다이얼로그 것", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.append(dialog);
    try {
      expect(isBackKey(key({ key: "Escape" }))).toBe(false);
    } finally {
      dialog.remove();
    }
  });
});
