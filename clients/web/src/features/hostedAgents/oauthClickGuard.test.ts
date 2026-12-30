// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  CLICK_SWAP_GUARD_MS,
  createClickSwapGuard,
  isRepeatActivationKey,
} from "./oauthClickGuard";

describe("createClickSwapGuard — 0.4초 안의 자리 바뀜 두 번째 누름 막기", () => {
  it("같은 좌표(28px 안)에서 다른 단추가 0.4초 안에 눌리면 막고, 지나면 허용한다", () => {
    let now = 1000;
    const guard = createClickSwapGuard(() => now);
    const btnA = document.createElement("button");
    const btnB = document.createElement("button");
    document.body.append(btnA, btnB);

    expect(guard.accept("login", { detail: 1, clientX: 200, clientY: 500, currentTarget: btnA })).toBe(true);
    now = 1200;
    expect(guard.accept("approve", { detail: 1, clientX: 210, clientY: 505, currentTarget: btnB })).toBe(false);
    now = 1000 + CLICK_SWAP_GUARD_MS;
    expect(guard.accept("approve", { detail: 1, clientX: 210, clientY: 505, currentTarget: btnB })).toBe(true);

    btnA.remove();
    btnB.remove();
  });

  it("앞 단추가 화면에서 내려간 뒤 0.4초 안에 새 단추가 눌리면 막는다(로그인 → 승인 전환)", () => {
    let now = 2000;
    const guard = createClickSwapGuard(() => now);
    const loginBtn = document.createElement("button");
    const approveBtn = document.createElement("button");
    document.body.append(loginBtn);

    expect(guard.accept("login", { currentTarget: loginBtn })).toBe(true);
    loginBtn.remove();
    document.body.append(approveBtn);

    now = 2250;
    expect(guard.accept("approve", { currentTarget: approveBtn })).toBe(false);
    now = 2400;
    expect(guard.accept("approve", { currentTarget: approveBtn })).toBe(true);

    approveBtn.remove();
  });

  it("서로 다른 자리에 함께 떠 있는 단추는 연속으로 눌러도 허용한다", () => {
    let now = 3000;
    const guard = createClickSwapGuard(() => now);
    const pill = document.createElement("button");
    const approve = document.createElement("button");
    document.body.append(pill, approve);

    expect(guard.accept("channel:ch-1", { detail: 1, clientX: 80, clientY: 300, currentTarget: pill })).toBe(true);
    now = 3100;
    expect(guard.accept("approve", { detail: 1, clientX: 280, clientY: 620, currentTarget: approve })).toBe(true);

    pill.remove();
    approve.remove();
  });

  it("같은 단추를 다시 누르는 것은 막지 않는다", () => {
    let now = 4000;
    const guard = createClickSwapGuard(() => now);
    const pill = document.createElement("button");
    document.body.append(pill);

    expect(guard.accept("channel:ch-1", { detail: 1, clientX: 80, clientY: 300, currentTarget: pill })).toBe(true);
    now = 4150;
    expect(guard.accept("channel:ch-1", { detail: 1, clientX: 80, clientY: 300, currentTarget: pill })).toBe(true);

    pill.remove();
  });
});

describe("isRepeatActivationKey", () => {
  it("Enter/Space 키 반복만 막고 조합 중이거나 첫 입력은 허용한다", () => {
    expect(isRepeatActivationKey({ key: "Enter", repeat: true })).toBe(true);
    expect(isRepeatActivationKey({ key: " ", repeat: true })).toBe(true);
    expect(isRepeatActivationKey({ key: "Enter", repeat: false })).toBe(false);
    expect(isRepeatActivationKey({ key: "Enter", repeat: true, isComposing: true })).toBe(false);
    expect(isRepeatActivationKey({ key: "Tab", repeat: true })).toBe(false);
  });
});
