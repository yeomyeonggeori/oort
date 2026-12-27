// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { FakeAppRunsShell } from "@/testing/appRunsShell";
import { koreanLocale } from "@/testing/koLocale";

// 「앱이 꺼진 횟수를 보내요」 카드 · 앞에 올 때 보내기 · 설정 줄 (#8174, 시안 crash-notice A · ADR-0238 D4와 증보 1 · 2).
// 언제 서고 언제 나가는지를 화면으로 잰다. 묶음과 서버의 규칙은 `appRuns.test.ts` 가 잰다. 사람 · 서버는 가상이다.

const app = vi.hoisted(() => ({ shell: null as unknown as FakeAppRunsShell }));
vi.mock("@/lib/tauri", async (original) => {
  const bridge = (name: string) => (...args: unknown[]) =>
    (app.shell.bridge as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(...args);
  return {
    ...(await original<typeof import("@/lib/tauri")>()),
    desktopAppRuns: new Proxy({}, { get: (_target, name: string) => bridge(name) }),
  };
});

import "@/lib/coreHost";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { noteUpdateCardClosed, resetUpdateStoreForTest, seedUpdateStateForTest } from "@/features/updates/store";
import { applyLogin, clearSession, markAuthExpired } from "@/lib/session";
import { setServerBase } from "@/lib/serverBase";
import { AppRunsNotice } from "./AppRunsNotice";
import { AppRunsSettingSection } from "./AppRunsSettingSection";
import { noteAppRunsSession, resetAppRunsForTest, setAppRunsOn } from "./appRuns";
import { AppRunsSync } from "./AppRunsSync";

const WS = "00000000-0000-7000-8000-0000000000a1";
const INSTALLED = {
  kind: "installed" as const,
  update: { version: "0.1.53", currentVersion: "0.1.52", notes: null, publishedAt: null },
};

let shell: FakeAppRunsShell;
/** 서버가 받는가. `undefined` 는 칸이 없는 옛 서버, `null` 은 답을 못 받은 것. */
let takes: boolean | undefined | null;
let postStatus: number;
let posts: string[];
let reads: number;
let locale: AppLocale;

beforeEach(async () => {
  locale = await koreanLocale();
  localStorage.clear();
  sessionStorage.clear();
  app.shell = shell = new FakeAppRunsShell();
  takes = true;
  postStatus = 204;
  posts = [];
  reads = 0;
  resetAppRunsForTest();
  resetUpdateStoreForTest();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/v1/app-runs")) {
        posts.push(String(init?.body));
        return new Response(null, { status: postStatus });
      }
      reads += 1;
      if (takes === null) throw new TypeError("Load failed");
      return new Response(JSON.stringify({ workspace: { id: WS, name: "아침상자", appRunsEnabled: takes } }), { status: 200 });
    })
  );
  setServerBase("https://oort.example.com");
  signIn("00000000-0000-7000-8000-0000000000b1", "김도현", "dohyeon");
});
function signIn(id: string, displayName: string, handle: string) {
  applyLogin({
    accessToken: "at",
    refreshToken: "rt",
    realtimeWebSocketUrl: "wss://oort.example.com/ws",
    member: { id, workspaceId: WS, kind: "human", displayName, handle },
  });
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answered = vi.fn();
/** 로그인한 맥 앱: 셸이 앞서 센 것이 있고, 화면이 뜬다. */
async function open({ ready = true } = {}) {
  answered.mockClear();
  const client = new QueryClient();
  const tree = (isReady: boolean) => (
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={client}>
        <SessionProvider value={{ workspaceId: WS } as SessionContextValue}>
          <AppRunsNotice workspaceId={WS} ready={isReady} onAnswered={answered} />
          <AppRunsSync workspaceId={WS} />
          <AppRunsSettingSection />
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
  noteAppRunsSession(true);
  await act(async () => {});
  shell.used(3, { day: new Date().toISOString().slice(0, 10) });
  const view = render(tree(ready));
  await act(async () => new Promise((done) => setTimeout(done, 20)));
  return { rerender: (isReady: boolean) => view.rerender(tree(isReady)) };
}
async function goBack() {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  act(() => void window.dispatchEvent(new Event("blur")));
  await act(async () => new Promise((done) => setTimeout(done, 5)));
}
/** 창이 뒤로 갔다가 앞에 온다. */
async function comeBack(times = 1) {
  for (let turn = 0; turn < times; turn += 1) {
    await goBack();
    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("focus")));
    await act(async () => new Promise((done) => setTimeout(done, 5)));
  }
}
const notice = () => screen.queryByTestId("app-runs-notice");
const row = () => screen.queryByTestId("app-runs-setting");
const finishClosing = async () => {
  await waitFor(() => expect(notice()?.hasAttribute("data-closing")).toBe(true), { timeout: 3_000 });
  fireEvent.animationEnd(notice()!);
};

describe("답하기 전", () => {
  it("카드가 서고, 떠 있기만 할 때는 창을 몇 번 오가도 아무것도 보내지 않는다", async () => {
    await open();
    expect(notice()!.textContent).toBe(
      "앱이 꺼진 횟수를 보내요" +
        "쓴 횟수와 함께 로그인한 서버의 운영자에게만 가요. 글이나 이름은 보내지 않아요." +
        "끄기" +
        "확인"
    );
    await comeBack(5);
    expect(posts).toEqual([]);
    expect(notice()).not.toBeNull();
    expect(shell.holds).toBe(true);
  });

  it("카드는 이름이 있는 자리이고, 초점을 가져가지 않는다", async () => {
    await open();
    expect(screen.getByRole("region", { name: "앱이 꺼진 횟수를 보내요" })).toBe(notice());
    expect(document.activeElement).toBe(document.body);
  });
});

describe("「확인」", () => {
  it("그때 처음 보내고, 카드는 접힌 뒤 DOM에 아무것도 남기지 않는다", async () => {
    await open();
    fireEvent.click(screen.getByTestId("app-runs-ok"));
    expect(answered).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.parse(posts[0]!)).toMatchObject({ lines: [{ surface: "macos", sessions: 3 }] });
    await finishClosing();
    expect(notice()).toBeNull();
  });

  it("다시 켜도 묻지 않고, 앞에 올 때 끝난 몫만 보낸다", async () => {
    await open();
    fireEvent.click(screen.getByTestId("app-runs-ok"));
    await waitFor(() => expect(posts).toHaveLength(1));
    cleanup();
    await open();
    expect(notice()).toBeNull();
    await waitFor(() => expect(posts).toHaveLength(2));
    await comeBack(5);
    expect(posts).toHaveLength(2);
  });

  it("로그인이 만료된 뒤 다른 사람이 같은 서버에 들어오면 다시 묻고, 그 사람이 답하기 전에는 아무것도 나가지 않는다", async () => {
    await open();
    fireEvent.click(screen.getByTestId("app-runs-ok"));
    await waitFor(() => expect(posts).toHaveLength(1));
    cleanup();
    markAuthExpired();
    clearSession();
    noteAppRunsSession(false);
    signIn("00000000-0000-7000-8000-0000000000c9", "백지안", "jian");
    await open();
    expect(notice()).not.toBeNull();
    await comeBack(5);
    expect(posts).toHaveLength(1);
    fireEvent.click(screen.getByTestId("app-runs-ok"));
    await waitFor(() => expect(posts).toHaveLength(2));
  });

  it("뒤에 있는 동안 끝난 몫은 앞에 올 때 간다", async () => {
    await open();
    fireEvent.click(screen.getByTestId("app-runs-ok"));
    await waitFor(() => expect(posts).toHaveLength(1));
    shell.used(1, { day: new Date().toISOString().slice(0, 10) });
    await goBack();
    expect(posts).toHaveLength(1);
    await comeBack();
    expect(posts).toHaveLength(2);
  });

  it("그 사이에 받지 않게 된 서버(404)면 남은 것을 버리고, 설정 줄이 그렇게 말한다", async () => {
    await open();
    postStatus = 404;
    fireEvent.click(screen.getByTestId("app-runs-ok"));
    await waitFor(() => expect(row()!.textContent).toContain("이 서버는 받지 않아요"));
    expect(shell.holds).toBe(false);
    await comeBack(3);
    expect(posts).toHaveLength(1);
  });
});

describe("「끄기」", () => {
  it("한 번도 보내지 않고 셈을 지우며, 「보내지 않을게요」가 잠깐 섰다가 접힌다", async () => {
    await open();
    fireEvent.click(screen.getByTestId("app-runs-off"));
    expect(screen.getByTestId("app-runs-off-done").textContent).toBe("보내지 않을게요");
    expect(screen.queryByRole("button")).toBeNull();
    expect(answered).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(shell.holds).toBe(false));
    await comeBack(3);
    await finishClosing();
    expect(notice()).toBeNull();
    expect(posts).toEqual([]);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
    // 다시 켜도 같은 것을 또 묻지 않고, 그때부터 센 것만 간다.
    await act(() => setAppRunsOn(true));
    await comeBack();
    expect(notice()).toBeNull();
    expect(posts).toEqual([]);
  });

  it("셸이 적지 못하면 다시 묻는다. 그래도 나가지 않는다", async () => {
    await open();
    vi.spyOn(shell.bridge, "setOn").mockRejectedValueOnce("app-runs-write-failed");
    fireEvent.click(screen.getByTestId("app-runs-off"));
    expect(screen.queryByRole("button")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "끄기" })).toBeTruthy());
    expect(screen.queryByTestId("app-runs-off-done")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("끄지 못했어요. 다시 눌러 주세요.");
    await comeBack();
    expect(posts).toEqual([]);
    // 다시 누르면 그 말은 거두고, 이번에 되면 끈 것으로 끝난다(#8126).
    fireEvent.click(screen.getByTestId("app-runs-off"));
    expect(screen.queryByTestId("app-runs-off-failed")).toBeNull();
    await waitFor(() => expect(shell.holds).toBe(false));
    await finishClosing();
    expect(notice()).toBeNull();
  });
});

describe("언제 서나", () => {
  it.each([
    ["거짓", false],
    ["칸이 없는 옛 서버", undefined],
  ])("서버가 받지 않으면(%s) 카드도 보내기도 없고, 센 것을 버린다", async (_why, answer) => {
    takes = answer;
    await open();
    await comeBack(3);
    expect(notice()).toBeNull();
    expect(posts).toEqual([]);
    expect(shell.holds).toBe(false);
  });

  it("서버의 답을 못 읽으면 아무것도 하지 않고 버리지도 않는다. 앞에 올 때 다시 읽는다", async () => {
    takes = null;
    await open();
    expect(notice()).toBeNull();
    expect(shell.holds).toBe(true);
    // 못 읽은 것은 받지 않는 것이 아니다.
    expect(row()!.textContent).toContain("글이나 이름은 보내지 않아요");
    takes = true;
    await comeBack();
    await waitFor(() => expect(notice()).not.toBeNull());
    const before = reads;
    await comeBack(3);
    expect(reads).toBe(before);
  });

  it("끈 맥은 서버의 답을 못 읽었어도 앞에 올 때마다 다시 읽지 않는다. 켜면 다시 읽는다", async () => {
    shell.on = false;
    takes = null;
    await open();
    const before = reads;
    expect(before).toBeGreaterThan(0);
    await comeBack(5);
    expect(reads).toBe(before);
    await act(() => setAppRunsOn(true));
    await comeBack();
    expect(reads).toBe(before + 1);
  });

  it("「다시 시작할까요?」가 떠 있으면 그것이 닫힌 뒤에 선다. 먼저 선 카드는 밀려나지 않는다", async () => {
    seedUpdateStateForTest(INSTALLED);
    await open();
    expect(notice()).toBeNull();
    act(() => noteUpdateCardClosed());
    expect(notice()).not.toBeNull();
    act(() => {
      resetUpdateStoreForTest();
      seedUpdateStateForTest(INSTALLED);
    });
    expect(notice()).not.toBeNull();
  });

  it("대화가 그려진 뒤에 선다. 한번 서면 다른 대화를 여는 동안에도 그대로다", async () => {
    const view = await open({ ready: false });
    expect(notice()).toBeNull();
    view.rerender(true);
    expect(notice()).not.toBeNull();
    view.rerender(false);
    expect(notice()?.hasAttribute("data-closing")).toBe(false);
  });

  it("세지 않는 판(브라우저 · 개발용 빌드)에는 카드도 설정 줄도 없고, 서버에 묻지도 않는다", async () => {
    shell.counts = false;
    await open();
    await comeBack(3);
    expect([notice(), row()]).toEqual([null, null]);
    expect([posts, reads]).toEqual([[], 0]);
  });
});

describe("설정 줄", () => {
  it("켬 · 끔 · 받지 않는 서버마다 정해진 말이고, 받지 않으면 누를 스위치가 없다", async () => {
    await open();
    const toggle = () => screen.getByRole("switch", { name: "앱이 꺼진 횟수 보내기" });
    const said = () => document.getElementById(toggle().getAttribute("aria-describedby")!)!.textContent;
    expect([toggle().getAttribute("aria-checked"), said()]).toEqual(["true", "글이나 이름은 보내지 않아요"]);
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
    expect(said()).toBe("이미 보낸 것은 누구 것인지 몰라 지울 수 없어요");
    expect(shell.holds).toBe(false);
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    // 여기서 켠 것은 카드에 답한 것이 아니다. 누구에게 가는지는 카드가 말한다.
    expect(posts).toEqual([]);

    // 셸이 적지 못하면 스위치는 그대로이고 한 줄로 말한다. 다시 눌러 되면 거둔다(#8126).
    const failed = () => screen.queryByTestId("app-runs-switch-failed")?.textContent;
    const setOn = vi.spyOn(shell.bridge, "setOn");
    setOn.mockRejectedValueOnce("app-runs-write-failed");
    fireEvent.click(toggle());
    await waitFor(() => expect(failed()).toBe("끄지 못했어요. 다시 눌러 주세요."));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
    expect(failed()).toBeUndefined();
    setOn.mockRejectedValueOnce("app-runs-write-failed");
    fireEvent.click(toggle());
    await waitFor(() => expect(failed()).toBe("켜지 못했어요. 다시 눌러 주세요."));

    cleanup();
    takes = false;
    await open();
    expect(row()!.textContent).toBe("앱이 꺼진 횟수 보내기이 서버는 받지 않아요");
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
