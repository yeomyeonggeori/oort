// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdInvite, INVITE_HOLD_MS, onInviteLink, pageInvite, releaseInvite, startHeldInvite } from "./heldInvite";

// 웹으로 온 초대를 이 탭이 30분 들고 있는 자리 (ADR-0243 D9 · I-10 · 받아들임 10). 화면이 언제 놓는지는 `ConnectPage.test.tsx`와
// `AddWorkspaceDialog.test.tsx`가, 진짜 새로 고침과 라우터는 `heldInvite.browser.test.ts`가 본다. 코드는 모두 지어낸 것이다.

const shell = vi.hoisted(() => ({ tauri: false }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  get IS_TAURI() {
    return shell.tauri;
  },
}));

const CODE = "Ab3-_xYz0123456789abcdefghij01";
const NEXT = "Zq7-_kW2mN8vB4xC1yT6uR3e";
const MINUTE = 60_000;

const open = (address: string) => window.history.replaceState(null, "", address);
/** 이 탭이 들고 있는 글 모두: 두 저장소. */
const kept = () => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]);
const heldCode = () => pageInvite()?.inviteCode ?? null;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
});

afterEach(() => {
  shell.tauri = false;
  vi.unstubAllGlobals();
  releaseInvite();
  open("/");
  vi.useRealTimers();
});

describe("주소로 온 초대", () => {
  it.each([
    ["옛 모양", `/?code=${CODE}`, "/"],
    ["초대 페이지의 「웹에서 참여」", `/#join?code=${CODE}`, "/#join"],
    ["초대 페이지 대신 앱이 뜬 자리", `/join?code=${CODE}`, "/"],
    ["그 아래 길", `/join/team?from=chat&code=${CODE}`, "/?from=chat"],
    ["감싼 링크", `/?join=${encodeURIComponent(`oort://join?server=https%3A%2F%2Fx.example&code=${CODE}`)}`, "/"],
  ])("%s: 꺼내 들고 주소에서는 지운다", (_, address, after) => {
    open(address);
    expect(heldCode()).toBe(CODE);
    startHeldInvite();
    expect(window.location.href).toBe(window.location.origin + after);
    expect(window.history.state).toBeNull();
    // 새로 고친 것과 같다: 이제 주소에는 없고, 탭이 들고 있는 것을 읽는다.
    startHeldInvite();
    expect(pageInvite()).toEqual({ serverUrl: "", inviteCode: CODE });
    expect(kept()).toContain(CODE);
    expect(localStorage).toHaveLength(0);
  });

  it("코드가 없는 초대 페이지의 길도 앱의 길로 옮긴다: 새로 고치면 서버의 「잘려서 왔어요」가 된다", () => {
    open("/join");
    startHeldInvite();
    expect(window.location.pathname).toBe("/");
    expect(pageInvite()).toBeNull();
  });

  it("처음 온 때부터 30분이다. 새로 고쳐도 늘지 않고, 아무도 읽지 않아도 지워진다", () => {
    open(`/?code=${CODE}`);
    startHeldInvite();
    vi.advanceTimersByTime(29 * MINUTE);
    startHeldInvite();
    expect(heldCode()).toBe(CODE);
    vi.advanceTimersByTime(MINUTE);
    expect(kept()).not.toContain(CODE);
    expect(INVITE_HOLD_MS).toBe(30 * MINUTE);
  });

  // 새로 고친 페이지에는 앞 페이지의 시계가 없다: 저장소의 글만 있고, 다시 거는 것은 `startHeldInvite` 하나다.
  it("새로 고친 페이지도 남은 때가 지나면 아무도 읽지 않아도 지운다", () => {
    sessionStorage.setItem("momo.join.invite.v1", JSON.stringify({ code: CODE, until: Date.now() + 10 * MINUTE }));
    startHeldInvite();
    vi.advanceTimersByTime(10 * MINUTE - 1);
    expect(kept()).toContain(CODE);
    vi.advanceTimersByTime(1);
    expect(kept()).not.toContain(CODE);
  });

  it("닫아 둔 컴퓨터처럼 시계만 흐른 뒤에도, 때가 지난 것은 읽지 않고 지운다", () => {
    holdInvite(CODE);
    vi.setSystemTime(Date.now() + 31 * MINUTE);
    expect(pageInvite()).toBeNull();
    expect(kept()).not.toContain(CODE);
  });

  it("시계가 뒤로 맞춰져도 방금 온 초대를 잃지 않는다", () => {
    holdInvite(CODE);
    vi.setSystemTime(Date.now() - 5_000);
    startHeldInvite();
    expect(heldCode()).toBe(CODE);
  });

  it("새 초대가 앞의 것을 대신하고 다시 30분을 센다", () => {
    holdInvite(CODE);
    vi.advanceTimersByTime(20 * MINUTE);
    open(`/?code=${NEXT}`);
    startHeldInvite();
    expect(kept()).not.toContain(CODE);
    vi.advanceTimersByTime(29 * MINUTE);
    expect(heldCode()).toBe(NEXT);
  });

  it("지울 초대를 말하면 그 초대만 지운다: 참여하는 사이 온 다른 초대는 남는다", () => {
    holdInvite(NEXT);
    releaseInvite(CODE);
    expect(heldCode()).toBe(NEXT);
    releaseInvite(NEXT);
    expect(kept()).not.toContain(NEXT);
  });

  it.each([
    ["글이 아닌 것", "{"],
    ["빈 것", "null"],
    ["코드가 아닌 것", JSON.stringify({ code: 7, until: 1_800_000_060_000 })],
    ["때가 없는 것", JSON.stringify({ code: CODE })],
    ["너무 먼 때", JSON.stringify({ code: CODE, until: 1_800_000_000_000 + 60 * MINUTE })],
  ])("탭에 이상한 것이 남아 있으면 없는 것으로 본다: %s", (_, raw) => {
    sessionStorage.setItem("momo.join.invite.v1", raw);
    startHeldInvite();
    expect(pageInvite()).toBeNull();
    expect(kept()).not.toContain(CODE);
  });
});

describe("열려 있던 탭에서 # 뒤만 바뀔 때", () => {
  it("읽어서 알리고, 들고, 주소에서 지운다. 한 번에 한 번만 알린다", async () => {
    vi.useRealTimers();
    startHeldInvite();
    startHeldInvite();
    const arrived: string[] = [];
    const stop = onInviteLink(({ serverUrl, inviteCode }) => arrived.push(serverUrl + inviteCode));
    window.location.hash = `join?code=${NEXT}`;
    await vi.waitFor(() => expect(arrived).toEqual([NEXT]));
    expect(window.location.href).not.toContain(NEXT);
    expect(heldCode()).toBe(NEXT);
    // 초대가 아닌 자리로 가는 것은 주소도 라우터의 표지도 건드리지 않는다.
    window.history.pushState({ idx: 3 }, "", "/#/search?q=a%20b");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { idx: 3 } }));
    expect(window.location.hash).toBe("#/search?q=a%20b");
    expect(window.history.state).toEqual({ idx: 3 });
    stop();
    window.location.hash = `join?code=${CODE}`;
    await vi.waitFor(() => expect(heldCode()).toBe(CODE));
    expect(arrived).toEqual([NEXT]);
  });
});

describe("들지 않는 자리", () => {
  it.each(["/claim/AbCdEf", "/oauth/consent?request=a%20b", "/oauth/cli?request=a%20b", "/github/handoff#a?b=%20"])(
    "이 탭이 %s로 옮겨 가면 들고 있던 것을 지우고, 그 주소는 건드리지 않는다",
    (address) => {
      holdInvite(CODE);
      open(address);
      expect(pageInvite()).toBeNull();
      startHeldInvite();
      expect(kept()).not.toContain(CODE);
      expect(window.location.href).toBe(window.location.origin + address);
    }
  );

  it.each([
    ["쓰기만 막힌 것", () => vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: refuse, removeItem: () => undefined })],
    ["닿을 수도 없는 것", () => vi.stubGlobal("sessionStorage", new Proxy({}, { get: refuse }))],
  ])("저장소가 막힌 브라우저(%s)에서는 이 페이지 안에서만 이어진다", (_, block) => {
    block();
    open(`/?code=${CODE}`);
    startHeldInvite();
    expect(window.location.href).not.toContain(CODE);
    expect(heldCode()).toBe(CODE);
    vi.advanceTimersByTime(INVITE_HOLD_MS);
    expect(heldCode()).toBeNull();
    holdInvite(NEXT);
    releaseInvite();
    expect(heldCode()).toBeNull();
  });

  it("데스크탑 앱은 아무것도 적지 않는다(#5785)", () => {
    shell.tauri = true;
    open(`/?code=${CODE}`);
    expect(heldCode()).toBe(CODE);
    startHeldInvite();
    holdInvite(CODE);
    expect(kept()).not.toContain(CODE);
  });
});

function refuse(): never {
  throw new DOMException("denied", "SecurityError");
}
