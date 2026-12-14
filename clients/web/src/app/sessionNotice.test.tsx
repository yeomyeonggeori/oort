// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { applyLogin, clearSession, markAuthExpired } from "@/lib/session";
import {
  clearSessionNotices,
  getBootUnreachableNotice,
  getServerSwitchSignedOutNotice,
  getSessionExpiredNotice,
  markBootUnreachableNotice,
  markServerSwitchSignedOutNotice,
  markSessionExpiredNotice,
  splitNoticeSentence,
} from "@/lib/sessionNotice";
import { SessionNotice } from "@/app/SessionNotice";
import { useRestoredSession, type SessionLifecycle } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";

// #5221: 로그인 만료와 콜드 스타트의 서버 안 닿음을 로그인 화면이 말한다. 웹·데스크탑은 둘 다 말없이 로그인 화면으로 갔다.
//   - 만료: 세션을 비우면 `authExpired`도 같이 꺼지므로 사실은 **비우기 전에** 남아야 한다(세션 훅이 남기는지를 잰다).
//   - 문장은 사전의 해요체 문장이고 상태 코드·서버 원문이 없다.

const restore = vi.hoisted(() => ({ restoreSession: vi.fn() }));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  logout: vi.fn(async () => undefined),
  restoreSession: restore.restoreSession,
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let lifecycle: SessionLifecycle | null = null;
let ko: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocaleForTest();
});
beforeEach(() => {
  clearSessionNotices();
  restore.restoreSession.mockReset();
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  lifecycle = null;
  clearSession();
  clearSessionNotices();
});

function Probe() {
  lifecycle = useRestoredSession();
  return null;
}

async function mountNode(node: ReturnType<typeof createElement>): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(node);
  });
}

const LOGIN = {
  accessToken: "access",
  refreshToken: "refresh",
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  member: {
    id: "00000000-0000-7000-8000-0000000001ff",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "이도현",
    handle: "dohyun",
  },
} as unknown as LoginResponse;

function notice(onRetryRestore = vi.fn()) {
  return createElement(LocaleProvider, { locale: ko, children: createElement(SessionNotice, { onRetryRestore }) });
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("세션 훅: 만료는 비우기 전에 남는다", () => {
  // 지키는 것: 로그인 만료가 서면 세션은 비워지지만(`authExpired`도 꺼진다) 로그인 화면이 말할 사실은 남는다.
  it("로그인 만료가 서면 세션이 비워지고 만료 안내가 남는다. 다시 로그인하면 걷힌다", async () => {
    await mountNode(createElement(Probe));
    await act(async () => {
      lifecycle?.signIn(LOGIN);
    });
    expect(getSessionExpiredNotice()).toBe(false);
    await act(async () => {
      markAuthExpired();
    });
    expect(lifecycle?.status).toBe("anonymous");
    expect(getSessionExpiredNotice()).toBe(true);
    await act(async () => {
      lifecycle?.signIn(LOGIN);
    });
    expect(getSessionExpiredNotice()).toBe(false);
  });

  // 지키는 것: 직접 나간 사람에게는 만료 안내가 서지 않는다.
  it("직접 로그아웃하면 안내가 서지 않고 남아 있던 안내도 걷힌다", async () => {
    await mountNode(createElement(Probe));
    markBootUnreachableNotice();
    await act(async () => {
      lifecycle?.signIn(LOGIN);
    });
    expect(getBootUnreachableNotice()).toBe(false);
    markSessionExpiredNotice();
    await act(async () => {
      lifecycle?.signOut();
    });
    expect(getSessionExpiredNotice()).toBe(false);
    expect(getBootUnreachableNotice()).toBe(false);
  });
});

describe("세션 훅: 콜드 스타트 복원이 끝나지 못하면 말한다", () => {
  // 지키는 것: 응답이 없어 복원하지 못했고 저장된 로그인은 그대로일 때만 「서버에 닿지 못했어요」다.
  it("복원이 응답 없이 끝나면(저장된 로그인은 남는다) 안내가 서고, 죽은 토큰이라 지워졌거나 복원되면 서지 않는다", async () => {
    // 1) 응답 없음: 자격은 남는다.
    applyLogin(LOGIN);
    restore.restoreSession.mockResolvedValue(null);
    await mountNode(createElement(Probe));
    expect(lifecycle?.status).toBe("anonymous");
    expect(getBootUnreachableNotice()).toBe(true);
    await act(async () => root?.unmount());
    root = null;
    host?.remove();
    clearSession();
    clearSessionNotices();

    // 2) 죽은 토큰: 복원이 자격을 지우고 null 을 준다. 말할 것이 없다(로그인 폼이 정직한 다음 걸음이다).
    applyLogin(LOGIN);
    restore.restoreSession.mockImplementation(async () => {
      clearSession();
      return null;
    });
    await mountNode(createElement(Probe));
    expect(getBootUnreachableNotice()).toBe(false);
    await act(async () => root?.unmount());
    root = null;
    host?.remove();
    clearSession();

    // 3) 복원됨.
    applyLogin(LOGIN);
    restore.restoreSession.mockResolvedValue(LOGIN);
    await mountNode(createElement(Probe));
    expect(lifecycle?.status).toBe("signed-in");
    expect(getBootUnreachableNotice()).toBe(false);
  });

  // 지키는 것: 서버가 느려 시간 예산(2.5초)이 지났을 때도 말하고, 늦게 닿으면 안내가 걷히고 로그인된다.
  it("느려서 시간 예산이 지나면 안내가 서고, 늦게 복원되면 걷히고 로그인된다", async () => {
    vi.useFakeTimers();
    try {
      applyLogin(LOGIN);
      let landLate: (value: LoginResponse) => void = () => undefined;
      restore.restoreSession.mockReturnValue(new Promise<LoginResponse>((resolve) => (landLate = resolve)));
      await mountNode(createElement(Probe));
      expect(lifecycle?.status).toBe("restoring");
      expect(getBootUnreachableNotice()).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(2_600);
      });
      expect(lifecycle?.status).toBe("anonymous");
      expect(getBootUnreachableNotice()).toBe(true);
      await act(async () => landLate(LOGIN));
      expect(lifecycle?.status).toBe("signed-in");
      expect(getBootUnreachableNotice()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SessionNotice: 로그인 화면 위의 한 줄", () => {
  // #7126: 「다시 시도」의 도는 값은 모듈 값이에요. 보류한 요청이 단정 실패로 끝나지 못하면 값이 남아 뒤 시험의 첫 클릭이 막혀요.
  //   그래서 보류한 요청을 여기에 모으고, 시험이 어떻게 끝나든 끝낸 뒤 도는 값이 풀릴 때까지 기다려요.
  const heldRetries: { finish: () => void; settled: Promise<void> }[] = [];
  function holdRetry(): Promise<void> {
    let finish: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => (finish = resolve));
    heldRetries.push({ finish, settled });
    return settled;
  }
  // 줄은 누를 때 `settled`에 정리를 먼저 걸어 두므로, 여기서 `settled`를 기다리면 도는 값이 풀린 뒤에 돌아와요.
  async function finishHeldRetries(): Promise<void> {
    const held = heldRetries.splice(0);
    await act(async () => {
      for (const { finish } of held) finish();
      await Promise.all(held.map(({ settled }) => settled));
    });
  }
  afterEach(finishHeldRetries);

  it("안내가 없으면 아무것도 그리지 않는다", async () => {
    await mountNode(notice());
    expect(q("session-expired-notice")).toBeNull();
    expect(q("boot-unreachable-notice")).toBeNull();
  });

  // 지키는 것: 만료 문장(해요체)과 단추 없음.
  it("만료되면 해요체 문장 하나가 서고 단추는 없다", async () => {
    markSessionExpiredNotice();
    await mountNode(notice());
    const banner = q("session-expired-notice");
    expect(banner?.textContent).toBe("로그인이 만료됐어요. 다시 로그인해 주세요.");
    expect(banner?.querySelector("button")).toBeNull();
    expect(banner?.textContent).not.toMatch(/\d{3}/);
  });

  // 지키는 것: 서버가 안 닿는 콜드 스타트는 저장된 로그인이 그대로임을 말하고 다시 시도가 있다. 누르면 한 번만 불린다.
  it("콜드 스타트에 서버가 안 닿으면 저장된 로그인이 그대로임을 말하고, 다시 시도는 도는 동안 한 번만 불린다", async () => {
    markBootUnreachableNotice();
    const onRetryRestore = vi.fn(holdRetry);
    await mountNode(notice(onRetryRestore));
    const banner = q("boot-unreachable-notice");
    expect(banner?.textContent).toContain("서버에 닿지 못했어요. 저장된 로그인은 그대로 있고, 연결되면 이어서 시도해요.");
    const button = banner?.querySelector("button");
    expect(button?.textContent).toBe("다시 시도");
    await act(async () => {
      button?.click();
      button?.click();
    });
    expect(onRetryRestore).toHaveBeenCalledTimes(1);
    await finishHeldRetries();
  });

  // 지키는 것: 둘이 겹치면 만료가 이긴다(세션이 이미 끝났다).
  it("둘이 겹치면 만료 안내만 선다", async () => {
    markSessionExpiredNotice();
    markBootUnreachableNotice();
    await mountNode(notice());
    expect(q("session-expired-notice")).not.toBeNull();
    expect(q("boot-unreachable-notice")).toBeNull();
  });

  // 지키는 것(#5816): 서버를 바꿔 앞 서버의 로그인을 끝냈으면 어느 서버의 로그인이 끝났는지 말하고(호스트만), 단추는 없다.
  // 「저장된 로그인은 그대로」는 걷히고, 뒤에 서는 만료·서버 안 닿음 안내보다 이 문장이 이긴다.
  it("서버를 바꿔 앞 서버의 로그인을 끝냈으면 그 서버 이름과 함께 말하고, 다른 두 안내보다 앞선다", async () => {
    markBootUnreachableNotice();
    markServerSwitchSignedOutNotice("https://old.oort.test/momo");
    expect(getBootUnreachableNotice()).toBe(false);
    markSessionExpiredNotice();
    markBootUnreachableNotice();
    await mountNode(notice());
    const banner = q("server-switch-signed-out-notice");
    expect(banner?.textContent).toBe(
      "다른 서버로 바꿔서 앞 서버(old.oort.test)의 로그인은 끝났어요. 돌아가려면 다시 로그인해 주세요."
    );
    expect(banner?.querySelector("button")).toBeNull();
    expect(q("session-expired-notice")).toBeNull();
    expect(q("boot-unreachable-notice")).toBeNull();
  });

  // 지키는 것(#6879, 위쪽 띠 시안 12-11 B-2 · C-1 ~ C-3): 세 안내 모두 창 맨 위에 고정으로 서지 않고, 로그인 열 안의 둥근 안내 줄이다.
  // 그릇은 같은 화면 서버 줄의 면(`bg-surface shadow-sm` = `--surface` + `--elevation-rest`), 단추는 서버 줄 「선택」의 `onboarding-action-sm`.
  // 사전 문장은 그대로이고 화면에서만 첫 문장(굵게)과 나머지(보조 줄)로 나뉜다.
  it.each([
    {
      name: "서버 안 닿음",
      mark: () => markBootUnreachableNotice(),
      testId: "boot-unreachable-notice",
      lead: "서버에 닿지 못했어요. ",
      rest: "저장된 로그인은 그대로 있고, 연결되면 이어서 시도해요.",
      action: true,
    },
    {
      name: "만료",
      mark: () => markSessionExpiredNotice(),
      testId: "session-expired-notice",
      lead: "로그인이 만료됐어요. ",
      rest: "다시 로그인해 주세요.",
      action: false,
    },
    {
      name: "서버를 바꿔 끝남",
      mark: () => markServerSwitchSignedOutNotice("https://old.oort.test"),
      testId: "server-switch-signed-out-notice",
      lead: "다른 서버로 바꿔서 앞 서버(old.oort.test)의 로그인은 끝났어요. ",
      rest: "돌아가려면 다시 로그인해 주세요.",
      action: false,
    },
  ])("$name 안내는 창 맨 위 고정 띠가 아니라 열 안의 둥근 안내 줄이다", async ({ mark, testId, lead, rest, action }) => {
    mark();
    await mountNode(notice());
    const row = q(testId);
    expect(row).not.toBeNull();
    const classes = (row?.className ?? "").split(/\s+/);
    for (const pinned of ["fixed", "absolute", "sticky", "inset-x-0", "top-0", "layer-content-float"]) {
      expect(classes, pinned).not.toContain(pinned);
    }
    expect(row?.getAttribute("data-inline-banner-variant")).toBe("band");
    expect(classes).toEqual(expect.arrayContaining(["rounded-lg", "bg-surface", "shadow-sm"]));
    expect(classes).not.toContain("bg-surface-muted");
    expect(row?.querySelector("[data-inline-banner-message]")?.textContent).toBe(lead);
    expect(row?.querySelector("[data-inline-banner-detail]")?.textContent).toBe(rest);
    expect(row?.textContent?.startsWith(lead + rest)).toBe(true);
    const button = row?.querySelector("button") ?? null;
    if (action) {
      expect(button?.className.split(/\s+/)).toContain("onboarding-action-sm");    } else {
      expect(button).toBeNull();
    }
  });

  // 지키는 것(#6879): 줄이 로그인 열 안으로 내려와 화면 단계가 바뀌면 다시 그려진다. 그래도 「다시 시도」는 도는 동안 한 번만 불리고 표시가 이어진다.
  it("다시 시도가 도는 동안 줄이 다시 그려져도 도는 표시가 이어지고 또 눌러도 한 번만 불린다", async () => {
    markBootUnreachableNotice();
    const onRetryRestore = vi.fn(holdRetry);
    await mountNode(notice(onRetryRestore));
    await act(async () => {
      q("boot-unreachable-notice")?.querySelector("button")?.click();
    });
    act(() => root?.unmount());
    root = null;
    host?.remove();
    await mountNode(notice(onRetryRestore));
    const button = q("boot-unreachable-notice")?.querySelector("button");
    expect(button?.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      button?.click();
    });
    expect(onRetryRestore).toHaveBeenCalledTimes(1);
    await finishHeldRetries();
    expect(q("boot-unreachable-notice")?.querySelector("button")?.getAttribute("aria-busy")).toBeNull();
  });

  // 지키는 것(#6879): 화면에서 나눌 뿐 사전 문장은 그대로다. 주소 안의 점에서는 나누지 않고, 전각 부호에서는 나누며, 나눌 곳이 없으면 한 문장이다.
  it("문장 나누기는 원문을 그대로 두고 주소 안의 점에서는 나누지 않는다", () => {
    const cases = [
      "You switched servers, so you're signed out of the previous one (old.oort.test). Sign in again to go back.",
      "サーバーに接続できませんでした。保存されたログインはそのままです。",
      "로그인이 만료됐어요.",
      "old.oort.test",
    ];
    for (const text of cases) {
      const { lead, rest } = splitNoticeSentence(text);
      expect(lead + (rest ?? "")).toBe(text);
    }
    expect(splitNoticeSentence(cases[0]).lead).toBe(
      "You switched servers, so you're signed out of the previous one (old.oort.test). "
    );
    expect(splitNoticeSentence(cases[1]).lead).toBe("サーバーに接続できませんでした。");
    expect(splitNoticeSentence(cases[2]).rest).toBeNull();
    expect(splitNoticeSentence(cases[3]).rest).toBeNull();
  });

  // 지키는 것(#5816): 그 사실은 아무것도 남지 않은 복원이 끝나도 남고, 다시 로그인하면 걷힌다.
  it("서버를 바꿔 끝낸 사실은 빈 복원 뒤에도 남고 다시 로그인하면 걷힌다", async () => {
    markServerSwitchSignedOutNotice("https://old.oort.test");
    clearSessionNotices({ keepServerSwitch: true });
    expect(getServerSwitchSignedOutNotice()).toBe("https://old.oort.test");
    await mountNode(createElement(Probe));
    await act(async () => {
      lifecycle?.signIn(LOGIN);
    });
    expect(getServerSwitchSignedOutNotice()).toBeNull();
  });
});


// #7072(로그인 안내 후속 ②, 위쪽 띠 시안 12-11 B-2): 「다시 시도」로 보낸 복원 요청이 끝나기 전에 기기가 오프라인이 됐다가 돌아와요.
// 오프라인 동안은 서버 안내가 쉬고(#6919) 사실만 남아요. 돌아와 안내가 다시 서도 도는 요청은 하나이고, 같은 요청을 두 번 보내지 않아요.
// 「다시 시도」 · 도는 표시는 모듈 값이라, 보류한 요청과 모의 연결 상태를 시험마다 풀어 다음 시험으로 새지 않게 해요.
describe("SessionNotice: 다시 시도 중 연결이 끊겼다가 돌아와요", () => {
  let browserOnline = true;
  let settlePending: ((value: LoginResponse | null) => void) | null = null;
  // App의 다시 시도처럼 복원을 한 번 부르고, 실패(null)면 사실을 걷지 않아요(저장된 로그인이 그대로예요).
  const onRetryRestore = vi.fn(async () => {
    await restore.restoreSession();
  });

  beforeEach(() => {
    browserOnline = true;
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => browserOnline });
    restore.restoreSession.mockImplementation(
      () => new Promise<LoginResponse | null>((resolve) => (settlePending = resolve))
    );
  });
  afterEach(async () => {
    const settle = settlePending;
    settlePending = null;
    await act(async () => settle?.(null));
    Reflect.deleteProperty(window.navigator, "onLine");
  });

  async function setBrowserOnline(next: boolean): Promise<void> {
    await act(async () => {
      browserOnline = next;
      window.dispatchEvent(new Event(next ? "online" : "offline"));
    });
  }
  const serverNotices = () => document.querySelectorAll('[data-testid="boot-unreachable-notice"]');

  async function retryWhileUnreachable(): Promise<void> {
    markBootUnreachableNotice();
    await mountNode(notice(onRetryRestore));
    await act(async () => {
      q("boot-unreachable-notice")?.querySelector("button")?.click();
    });
    expect(restore.restoreSession).toHaveBeenCalledTimes(1);
    expect(settlePending).not.toBeNull();
  }

  it("첫 요청을 보류한 채 오프라인이 되면 서버 안내는 0개이고 실패 사실은 남는다", async () => {
    await retryWhileUnreachable();
    await setBrowserOnline(false);
    expect(serverNotices()).toHaveLength(0);
    expect(getBootUnreachableNotice()).toBe(true);
    expect(restore.restoreSession).toHaveBeenCalledTimes(1);
  });

  it("요청이 끝나기 전에 온라인으로 돌아오면 안내 1개 · 도는 단추 1개이고, 다시 눌러도 복원은 합계 1회다", async () => {
    await retryWhileUnreachable();
    await setBrowserOnline(false);
    await setBrowserOnline(true);
    expect(serverNotices()).toHaveLength(1);
    const buttons = host?.querySelectorAll("button") ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      buttons[0]?.click();
      buttons[0]?.click();
    });
    expect(restore.restoreSession).toHaveBeenCalledTimes(1);
  });

  it("첫 요청이 실패로 끝나 사실이 남아 있으면 다음 클릭으로 복원은 합계 2회다", async () => {
    await retryWhileUnreachable();
    await setBrowserOnline(false);
    await setBrowserOnline(true);
    const settle = settlePending;
    settlePending = null;
    await act(async () => settle?.(null));
    expect(getBootUnreachableNotice()).toBe(true);
    const button = q("boot-unreachable-notice")?.querySelector("button");
    expect(button?.getAttribute("aria-busy")).toBeNull();
    await act(async () => {
      button?.click();
    });
    expect(restore.restoreSession).toHaveBeenCalledTimes(2);
    expect(q("boot-unreachable-notice")?.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
  });
});
