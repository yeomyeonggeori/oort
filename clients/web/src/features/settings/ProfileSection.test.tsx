// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Member, type RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ProfileSection } from "./ProfileSection";
import {
  clearOwnerOnboardingPending,
  hasOwnerOnboardingSettingsDoor,
  markOwnerOnboardingPending,
} from "@/features/onboarding/ownerOnboardingStore";
import { clearS1Draft, readS1Draft, writeS1Draft } from "@/features/onboarding/s1Draft";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// 화면 문장을 한국어로 단정한다: 공급자가 없으면 번들된 영어로 물러난다.
const ko = await koreanLocale();

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";

const changeMyProfile = vi.hoisted(() => vi.fn());
const fetchRoster = vi.hoisted(() => vi.fn());
const uploadAvatar = vi.hoisted(() => vi.fn());
const removeMyAvatar = vi.hoisted(() => vi.fn());
const leaveWorkspace = vi.hoisted(() => vi.fn());

vi.mock("./uploadMyAvatar", () => ({
  uploadMyAvatar: (...a: unknown[]) => uploadAvatar(...a),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    changeMyProfile: (
      workspaceId: string,
      patch: { displayName?: string; handle?: string }
    ) => changeMyProfile(workspaceId, patch) as Promise<Member>,
    fetchRoster: (workspaceId: string) =>
      fetchRoster(workspaceId) as Promise<RosterMember[]>,
    removeMyAvatar: (...a: unknown[]) => removeMyAvatar(...a),
    leaveWorkspace: (...a: unknown[]) => leaveWorkspace(...a),
    fetchMemberAvatar: async () => new Blob(["x"]),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  changeMyProfile.mockReset();
  fetchRoster.mockReset();
  uploadAvatar.mockReset().mockResolvedValue({
    id: "m",
    memberId: MEMBER_ID,
    status: "ready",
    avatarUrl: "/v1/avatar?v=m",
  });
  removeMyAvatar.mockReset().mockResolvedValue(undefined);
  leaveWorkspace.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  clearOwnerOnboardingPending();
  clearS1Draft();
  vi.unstubAllGlobals();
});

function rosterMember(displayName = "한지후"): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName,
    handle: "jihu",
    role: "owner",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function sessionMember(displayName = "한지후"): Member {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    displayName,
    handle: "jihu",
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function mountSection(options?: {
  /** 끄면 공급자 없이 번들된 영어로 그린다(영어 화면을 재는 시험). */
  korean?: boolean;
  client?: QueryClient;
  offline?: boolean;
  logout?: () => void;
  avatarUrl?: string;
}): {
  host: HTMLElement;
  client: QueryClient;
  replaceSessionMember: ReturnType<typeof vi.fn>;
} {
  const client =
    options?.client ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
  client.setQueryData(
    ["roster", WS],
    [{ ...rosterMember(), ...(options?.avatarUrl ? { avatarUrl: options.avatarUrl } : {}) }]
  );
  fetchRoster.mockResolvedValue([rosterMember("지후")]);
  const replaceSessionMember = vi.fn();
  const session: SessionContextValue = {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: sessionMember(),
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: options?.logout ?? (() => undefined),
    replaceSessionMember,
  };
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: session },
      createElement(ProfileSection, { offline: options?.offline ?? false })
    )
  );
  act(() =>
    mountedRoot?.render(
      (options?.korean ?? true) ? createElement(LocaleProvider, { locale: ko, children: tree }) : tree
    )
  );
  return { host, client, replaceSessionMember };
}

describe("ProfileSection", () => {
  it("표시 이름 저장은 PATCH 1회이고 성공 시에만 invalidate한다", async () => {
    const member = sessionMember("지후");
    changeMyProfile.mockResolvedValue(member);
    const { host, client, replaceSessionMember } = mountSection();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const setQueryData = vi.spyOn(client, "setQueryData");

    const input = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "지후"));
    const save = host.querySelector(
      '[data-testid="profile-save"]'
    ) as HTMLButtonElement;
    await act(async () => {
      save.click();
    });

    await vi.waitFor(() => {
      expect(changeMyProfile).toHaveBeenCalledTimes(1);
    });
    expect(changeMyProfile).toHaveBeenCalledWith(WS, { displayName: "지후" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["roster", WS] });
    expect(replaceSessionMember).toHaveBeenCalledTimes(1);
    expect(replaceSessionMember).toHaveBeenCalledWith(member);
    expect(
      setQueryData.mock.calls.some(
        (call) =>
          JSON.stringify(call[0]) === JSON.stringify(["roster", WS]) &&
          Array.isArray(call[1]) &&
          (call[1] as RosterMember[])[0]?.displayName === "지후"
      )
    ).toBe(false);
    expect(
      (host.querySelector('[data-testid="profile-handle"]') as HTMLInputElement)
        .value
    ).toBe("jihu");
    expect(host.querySelectorAll('[data-testid="profile-save"]').length).toBe(1);
  });

  it("저장하면 단추 곁에서 저장했다고 말하고, 다시 고치면 그 말이 걷힌다", async () => {
    // 이 시험의 세션은 답을 받아 적지 않으므로, 서버가 지금 이름으로 답하게 해 「고친 것 없음」으로 돌아온다.
    changeMyProfile.mockResolvedValue(sessionMember());
    const { host } = mountSection();
    const name = tid(host, "profile-display-name") as HTMLInputElement;
    act(() => setInputValue(name, " 한지후 "));
    expect(tid(host, "profile-saved")?.textContent).toBe("");
    await act(async () => tid(host, "profile-save")!.click());
    await vi.waitFor(() => expect(tid(host, "profile-saved")?.textContent).toBe("저장했어요"));
    act(() => setInputValue(name, "지후"));
    expect(tid(host, "profile-saved")?.textContent).toBe("");
  });

  it("낙관 갱신 없이 PATCH가 끝날 때까지 이전 이름을 유지한다", async () => {
    let resolvePatch: ((member: Member) => void) | undefined;
    changeMyProfile.mockReturnValue(
      new Promise<Member>((resolve) => {
        resolvePatch = resolve;
      })
    );
    const { host, client, replaceSessionMember } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "지후"));
    await act(async () => {
      (
        host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement
      ).click();
    });

    expect(changeMyProfile).toHaveBeenCalledTimes(1);
    expect(replaceSessionMember).not.toHaveBeenCalled();
    expect(
      (client.getQueryData(["roster", WS]) as RosterMember[])[0].displayName
    ).toBe("한지후");

    await act(async () => {
      resolvePatch?.(sessionMember("지후"));
    });
    await vi.waitFor(() => {
      expect(replaceSessionMember).toHaveBeenCalledTimes(1);
    });
  });

  it("빈 이름과 공백만 있는 이름은 제출에서 막고 PATCH를 보내지 않는다", async () => {
    const { host, replaceSessionMember } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "   "));
    expect(host.querySelector("#profile-display-name-error")).toBeNull();
    const save = host.querySelector(
      '[data-testid="profile-save"]'
    ) as HTMLButtonElement;
    await act(async () => {
      save.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.querySelector("#profile-display-name-error")?.textContent).toBe(
      "표시 이름을 비울 수 없어요. 한 글자 이상 적으세요."
    );
    expect(changeMyProfile).not.toHaveBeenCalled();
    expect(replaceSessionMember).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
  });

  it("매핑되지 않은 오류는 와이어 문장 대신 일반 폴백을 쓴다", async () => {
    changeMyProfile.mockRejectedValue(new ApiError(500, "engine boom"));
    const { host } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "지후"));
    await act(async () => {
      (
        host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="profile-save-error"]')?.textContent).toBe(
        "저장하지 못했어요"
      );
    });
    // 쓰던 값이 남고 「다시」가 같은 것을 보낸다.
    expect(input.value).toBe("지후");
    await act(async () => {
      tid(host, "profile-save-error-retry")!.click();
      // 「다시」는 사라진다. 초점은 고친 칸에 있다.
      expect(document.activeElement).toBe(input);
    });
    expect(changeMyProfile.mock.calls).toEqual([[WS, { displayName: "지후" }], [WS, { displayName: "지후" }]]);
    expect(host.querySelector("#profile-display-name-error")?.textContent ?? "").toBe("");
    expect(
      host.querySelector('[data-testid="profile-display-name"]')?.getAttribute("aria-invalid")
    ).toBeNull();
    expect(host.textContent).not.toContain("engine boom");
  });

  it("101자는 제출에서 문장형으로 막고 PATCH를 보내지 않는다", async () => {
    const { host } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "가".repeat(101)));
    expect(host.querySelector("#profile-display-name-error")).toBeNull();
    const save = host.querySelector(
      '[data-testid="profile-save"]'
    ) as HTMLButtonElement;
    await act(async () => {
      save.click();
    });
    expect(host.querySelector("#profile-display-name-error")?.textContent).toBe(
      "표시 이름은 100자까지 쓸 수 있어요."
    );
    expect(changeMyProfile).not.toHaveBeenCalled();
  });

  it("핸들 저장은 E2 PATCH 1회이고 성공 시에만 세션을 갱신한다", async () => {
    const member = sessionMember();
    changeMyProfile.mockResolvedValue({ ...member, handle: "han" });
    const { host, replaceSessionMember } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "han"));
    await act(async () => {
      (
        host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(changeMyProfile).toHaveBeenCalledTimes(1);
    });
    expect(changeMyProfile).toHaveBeenCalledWith(WS, { handle: "han" });
    expect(replaceSessionMember).toHaveBeenCalledWith({
      ...member,
      handle: "han",
    });
  });

  it("핸들 409는 필드 옆 제품 한국어이고 와이어 문장을 그리지 않는다", async () => {
    changeMyProfile.mockRejectedValue(new ApiError(409, "handle is already in use"));
    const { host } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "taken"));
    await act(async () => {
      (
        host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-testid="profile-handle-error"]')?.textContent
      ).toBe("이미 쓰는 핸들이에요. 다른 핸들을 골라주세요.");
    });
    expect(host.textContent).not.toContain("handle is already in use");
    const field = host.querySelector('label[for="profile-handle"]');
    expect(field?.className).toContain("gap-1");
    expect(input.getAttribute("aria-describedby")).toContain("profile-handle-error");
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(input);
  });

  it("핸들은 첫 키입력에서 alert를 띄우지 않고 blur에서 검증한다", () => {
    const { host } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "k"));
    expect(host.querySelector('[data-testid="profile-handle-error"]')?.textContent ?? "").toBe(
      ""
    );
    expect(input.getAttribute("aria-invalid")).toBeNull();
    act(() => {
      input.focus();
      input.blur();
    });
    expect(host.querySelector('[data-testid="profile-handle-error"]')?.textContent).toBe(
      "핸들은 영문 소문자·숫자·하이픈 2~32자예요."
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("여러 칸이 틀리면 첫 칸으로 포커스를 옮긴다", async () => {
    const { host } = mountSection();
    const display = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    const handle = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(display, "   "));
    act(() => setInputValue(handle, "k"));
    await act(async () => {
      (
        host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(display);
  });

  it("표시 이름과 핸들을 같이 바꾸면 PATCH 1회 (M-R3-5)", async () => {
    changeMyProfile.mockResolvedValue({
      ...sessionMember("한지후2"),
      handle: "han",
    });
    const { host } = mountSection();
    const display = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    const handle = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(display, "한지후2"));
    act(() => setInputValue(handle, "han"));
    await act(async () => {
      (host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement).click();
    });
    await vi.waitFor(() => {
      expect(changeMyProfile).toHaveBeenCalledTimes(1);
    });
    expect(changeMyProfile).toHaveBeenCalledWith(WS, {
      displayName: "한지후2",
      handle: "han",
    });
  });

  it("프로필 500은 배너만 쓰고 표시 이름에 aria-invalid를 달지 않는다 (M-R3-4)", async () => {
    changeMyProfile.mockRejectedValue(new ApiError(500, "engine boom"));
    const { host } = mountSection();
    const display = host.querySelector(
      '[data-testid="profile-display-name"]'
    ) as HTMLInputElement;
    const handle = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(display, "한지후2"));
    act(() => setInputValue(handle, "han"));
    await act(async () => {
      (host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement).click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="profile-save-error"]')).not.toBeNull();
    });
    expect(display.getAttribute("aria-invalid")).toBeNull();
    expect(handle.getAttribute("aria-invalid")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(
      document.activeElement?.querySelector('[data-testid="profile-save-error"]')
    ).not.toBeNull();
  });

  it("핸들 blur 오류 칸은 높이를 남겨 저장 클릭이 제출된다 (M-R3-3)", async () => {
    const { host } = mountSection();
    const handle = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    const save = host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement;
    const slot = host.querySelector('[data-testid="profile-handle-error"]');
    expect(slot).not.toBeNull();
    expect(slot?.className).toContain("min-h-6");
    expect(slot?.textContent ?? "").toBe("");
    act(() => {
      handle.focus();
      setInputValue(handle, "k");
    });
    await act(async () => {
      handle.dispatchEvent(
        new FocusEvent("blur", { bubbles: true, relatedTarget: save })
      );
      save.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(changeMyProfile).not.toHaveBeenCalled();
    expect(handle.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(handle);
  });

  it("프로필 저장은 pending S1 플래그와 초안 핸들을 갱신한다 (M-R3-5)", async () => {
    markOwnerOnboardingPending();
    writeS1Draft({
      workspaceName: "여명거리",
      displayName: "한지후",
      handle: "jihu",
    });
    changeMyProfile.mockResolvedValue({ ...sessionMember(), handle: "han" });
    const { host } = mountSection();
    const input = host.querySelector(
      '[data-testid="profile-handle"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "han"));
    await act(async () => {
      (host.querySelector('[data-testid="profile-save"]') as HTMLButtonElement).click();
    });
    await vi.waitFor(() => {
      expect(changeMyProfile).toHaveBeenCalledTimes(1);
    });
    expect(hasOwnerOnboardingSettingsDoor("profile")).toBe(true);
    expect(readS1Draft()?.handle).toBe("");
    expect(readS1Draft()?.workspaceName).toBe("여명거리");
  });
});

// =============================================================================
// 프로필 + 계정 한 페이지 (#3578 S2). 옛 「계정」 페이지가 흡수된 뒤의 계약.
// =============================================================================

const tid = (host: HTMLElement, id: string) =>
  host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function pickPng(host: HTMLElement) {
  const input = tid(host, "profile-avatar-input") as HTMLInputElement;
  Object.defineProperty(input, "files", {
    value: [new File([new Uint8Array(8)], "a.png", { type: "image/png" })],
    configurable: true,
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe("ProfileSection 한 페이지", () => {
  it("히어로가 이름·핸들·역할을 큰 글씨로 말하고 계정 정보 카드는 두 ID만 든다", () => {
    const { host } = mountSection();
    expect(tid(host, "profile-hero-name")?.textContent).toBe("한지후");
    expect(tid(host, "profile-hero-handle")?.textContent).toContain("@jihu");
    expect(tid(host, "profile-hero-role")?.textContent).toBe("소유자");
    expect(tid(host, "profile-avatar")?.getAttribute("data-avatar-size")).toBe("hero");
    const account = tid(host, "profile-account-card")!;
    expect(account.textContent).toContain(WS);
    expect(account.textContent).toContain(MEMBER_ID);
    // 이름·핸들은 프로필 카드와 히어로가 이미 말한다: 계정 카드에서 되풀이하지 않는다.
    expect(account.textContent).not.toContain("한지후");
    expect(account.textContent).not.toContain("@jihu");
  });

  it("로그아웃은 로그인 카드의 한 행이고 누르면 세션 logout을 한 번 부른다", () => {
    const logout = vi.fn();
    const { host } = mountSection({ logout });
    const button = tid(host, "logout") as HTMLButtonElement;
    expect(tid(host, "profile-login-card")?.contains(button)).toBe(true);
    act(() => button.click());
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("워크스페이스 나가기는 페이지 맨 아래 위험 행이고 로그아웃보다 뒤에 있다", () => {
    const { host } = mountSection();
    const leave = tid(host, "workspace-leave")!;
    const logout = tid(host, "logout")!;
    expect(tid(host, "profile-danger-card")?.contains(leave)).toBe(true);
    expect(
      logout.compareDocumentPosition(leave) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // 별도의 「위험 구역」 상자는 만들지 않는다(장식 박스 금지).
    expect(host.textContent).not.toContain("위험 구역");
  });

  it("사진 올리기: 카메라 손잡이와 「사진 올리기」 단추가 같은 파일 입력을 열고 업로드 후 로스터를 다시 받는다", async () => {
    const { host, client } = mountSection();
    const spy = vi.spyOn(client, "invalidateQueries");
    const input = tid(host, "profile-avatar-input") as HTMLInputElement;
    const click = vi.spyOn(input, "click").mockImplementation(() => undefined);
    act(() => (tid(host, "profile-hero-camera") as HTMLButtonElement).click());
    act(() => (tid(host, "profile-avatar-change") as HTMLButtonElement).click());
    expect(click).toHaveBeenCalledTimes(2);
    await pickPng(host);
    expect(uploadAvatar).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["roster", WS] });
  });

  it("사진 지우기: 사진이 있을 때만 보이고 제자리 확인 뒤에야 지운다", async () => {
    const without = mountSection();
    expect(tid(without.host, "profile-avatar-remove")).toBeNull();
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();

    const { host } = mountSection({ avatarUrl: "/v1/avatar?v=m" });
    await act(async () => {
      tid(host, "profile-avatar-remove")!.click();
    });
    expect(removeMyAvatar).not.toHaveBeenCalled();
    const confirm = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "지우기"
    );
    expect(confirm).toBeTruthy();
    await act(async () => {
      confirm!.click();
    });
    expect(removeMyAvatar).toHaveBeenCalledTimes(1);
  });

  it("오프라인이면 사진·이름·핸들·카메라가 잠기고 이유를 한 번 말한다", () => {
    const { host } = mountSection({ offline: true, avatarUrl: "/v1/avatar?v=m" });
    expect(tid(host, "profile-offline-banner")).not.toBeNull();
    expect((tid(host, "profile-display-name") as HTMLInputElement).disabled).toBe(true);
    expect((tid(host, "profile-handle") as HTMLInputElement).disabled).toBe(true);
    expect((tid(host, "profile-hero-camera") as HTMLButtonElement).disabled).toBe(true);
    expect(tid(host, "profile-avatar-change")?.getAttribute("aria-disabled")).toBe("true");
    expect(tid(host, "profile-avatar-remove")?.getAttribute("aria-disabled")).toBe("true");
    expect(tid(host, "profile-save")?.getAttribute("aria-disabled")).toBe("true");
    // 나가기도 오프라인에서는 잠긴다.
    expect(tid(host, "workspace-leave")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("핸들 409 뒤 칸에서 포커스가 빠져도 서버 오류가 남고, 값을 고치면 사라진다 (M2)", async () => {
    changeMyProfile.mockRejectedValue(new ApiError(409, "handle is already in use"));
    const { host } = mountSection();
    const input = tid(host, "profile-handle") as HTMLInputElement;
    act(() => input.focus());
    act(() => setInputValue(input, "taken"));
    await act(async () => {
      (tid(host, "profile-save") as HTMLButtonElement).click();
    });
    const message = "이미 쓰는 핸들이에요. 다른 핸들을 골라주세요.";
    await vi.waitFor(() => {
      expect(tid(host, "profile-handle-error")?.textContent).toBe(message);
    });
    act(() => input.blur());
    await act(async () => {
      await Promise.resolve();
    });
    expect(tid(host, "profile-handle-error")?.textContent).toBe(message);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    // 값이 바뀌면 서버 오류는 낡은 것이므로 걷힌다.
    act(() => setInputValue(input, "taken2"));
    expect(tid(host, "profile-handle-error")?.textContent ?? "").not.toContain("이미 쓰는");
  });

  it("올리는 중에는 카메라 손잡이가 잠겨 파일 창을 열지 않는다 (L1)", async () => {
    uploadAvatar.mockReturnValue(new Promise(() => undefined));
    const { host } = mountSection();
    const camera = tid(host, "profile-hero-camera") as HTMLButtonElement;
    expect(camera.disabled).toBe(false);
    await pickPng(host);
    await vi.waitFor(() => expect(camera.disabled).toBe(true));
    const input = tid(host, "profile-avatar-input") as HTMLInputElement;
    const click = vi.spyOn(input, "click").mockImplementation(() => undefined);
    act(() => camera.click());
    expect(click).not.toHaveBeenCalled();
  });

  it("지우는 중에도 카메라 손잡이가 잠긴다 (L1)", async () => {
    removeMyAvatar.mockReturnValue(new Promise(() => undefined));
    const { host } = mountSection({ avatarUrl: "/v1/avatar?v=m" });
    await act(async () => {
      tid(host, "profile-avatar-remove")!.click();
    });
    const confirm = [...host.querySelectorAll("button")].find((b) => b.textContent === "지우기");
    await act(async () => {
      confirm!.click();
    });
    await vi.waitFor(() => {
      expect((tid(host, "profile-hero-camera") as HTMLButtonElement).disabled).toBe(true);
    });
  });
});

/** 영어 화면에 남은 한글 낱말(글 · 접근 이름 · 툴팁 · 자리표시). 사람이 정한 이름(`allowed`)은 뺀다. */
function hangulLeft(root: Element, allowed: readonly string[] = []): string[] {
  const parts = [root.textContent ?? ""];
  for (const el of root.querySelectorAll("*")) {
    for (const name of ["aria-label", "title", "placeholder", "aria-description", "alt"]) {
      const value = el.getAttribute(name);
      if (value) parts.push(value);
    }
  }
  let text = parts.join("\n");
  for (const name of allowed) text = text.split(name).join("");
  return text.match(/\p{Script=Hangul}+/gu) ?? [];
}

describe("영어 화면 (#6848): 설정 › 프로필에 한글이 없다", () => {
  it("사진 지우기 확인에서 취소까지 영어다", async () => {
    const { host } = mountSection({ korean: false, avatarUrl: "/v1/avatar?v=m" });
    await act(async () => tid(host, "profile-avatar-remove")!.click());
    const question = tid(host, "profile-avatar-remove-question")!;
    expect([...question.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Cancel", "Remove",
    ]);
    expect(hangulLeft(question)).toEqual([]);
  });

  it("프로필 저장 실패 배너도 영어다", async () => {
    changeMyProfile.mockRejectedValue(new ApiError(500, "failed"));
    const { host } = mountSection({ korean: false });
    act(() => setInputValue(tid(host, "profile-display-name") as HTMLInputElement, "River"));
    await act(async () => tid(host, "profile-save")!.click());
    await vi.waitFor(() => expect(tid(host, "profile-save-error")).not.toBeNull());
    expect(tid(host, "profile-save-error")?.textContent).toBe(
      "Couldn't save"
    );
    expect(hangulLeft(tid(host, "profile-save-error")!)).toEqual([]);
  });

  it("히어로 · 사진 · 프로필 · 계정 정보 · 로그인 · 나가기가 영어 사전에서 나온다(사람 이름만 그대로)", async () => {
    const { host } = mountSection({ korean: false, avatarUrl: "https://example.test/a.png" });
    await act(async () => {
      await Promise.resolve();
    });
    const names = [rosterMember().displayName, rosterMember("지후").displayName, sessionMember().displayName];
    expect(host.querySelector('[data-testid="profile-hero-role"]')?.textContent).toMatch(/^[A-Za-z]+$/);
    // 아바타 자리의 이름 첫 글자도 사람이 정한 값이다.
    expect(hangulLeft(host, [...names, ...names.map((name) => name.slice(0, 1))])).toEqual([]);
  });
});
