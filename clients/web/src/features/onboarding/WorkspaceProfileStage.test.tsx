// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type LoginResponse, type Member } from "@momo/core/lib/api";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import { OwnerOnboarding } from "./OwnerOnboarding";
import { WorkspaceProfileStage } from "./WorkspaceProfileStage";
import { clearFreshSignup } from "@/features/welcome/freshSignup";
import {
  clearOwnerOnboardingPending,
  hasOwnerOnboardingFlag,
  markOwnerOnboardingPending,
  OWNER_ONBOARDING_KEY,
  readOwnerOnboardingStage,
  recordOwnerOnboardingSettingsSave,
} from "./ownerOnboardingStore";
import { clearS1Draft, readS1Draft, writeS1Draft } from "./s1Draft";
import { WORD_JOINER } from "./StaleWorkspaceNameConflict";
import {
  HANDLE_TAKEN_SENTENCE,
  handleFieldError,
  handleSaveMessage,
} from "./identityCopy";
import {
  S1_FAILURE_KEY,
  S1_KEEP_MINE_KEY,
  S1_KEEP_THEIRS_KEY,
  S1_PRIMARY_RETRY_KEY,
  S1_REENTRY_KEY,
  S1_SKIP_LABEL_KEY,
  S1_STALE_LINE_KEY,
  S1_STALE_MESSAGE_ID,
  S1_DETAIL_KEY,
  S1_TITLE_KEY,
} from "./s1Copy";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";

// 진행 점의 숨김 문장 등은 사전에서 오므로(#6064) 화면을 한국어 언어 객체 아래에서 그린다.
const S1_DETAIL = koreanFormatMessage(S1_DETAIL_KEY);
const S1_FAILURE = koreanFormatMessage(S1_FAILURE_KEY);
const S1_KEEP_MINE = koreanFormatMessage(S1_KEEP_MINE_KEY);
const S1_KEEP_THEIRS = koreanFormatMessage(S1_KEEP_THEIRS_KEY);
const S1_PRIMARY_RETRY = koreanFormatMessage(S1_PRIMARY_RETRY_KEY);
const S1_REENTRY = koreanFormatMessage(S1_REENTRY_KEY);
const S1_SKIP_LABEL = koreanFormatMessage(S1_SKIP_LABEL_KEY);
const S1_STALE_LINE = koreanFormatMessage(S1_STALE_LINE_KEY);
const S1_TITLE = koreanFormatMessage(S1_TITLE_KEY);

const koLocale = await koreanLocale();

const renameWorkspace = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());
const changeMyProfile = vi.hoisted(() => vi.fn());
const changeMyHandle = vi.hoisted(() => vi.fn());
const changeMyDisplayName = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    renameWorkspace: (...args: unknown[]) =>
      renameWorkspace(...args) as Promise<WorkspaceIdentity>,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args),
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    changeMyProfile: (...args: unknown[]) =>
      changeMyProfile(...args) as Promise<Member>,
    changeMyHandle: (...args: unknown[]) =>
      changeMyHandle(...args) as Promise<Member>,
    changeMyDisplayName: (...args: unknown[]) =>
      changeMyDisplayName(...args) as Promise<Member>,
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const UPDATED_AT = 1_700_000_000_123;

const workspace: WorkspaceIdentity = {
  id: WS,
  slug: "dawn",
  name: "새벽",
  updatedAtMs: UPDATED_AT,
  roleLabels: {},
  welcomeAgentMemberId: null,
  welcomePrompt: "",
  subscriptionAgentsEnabled: false,
};

const member: Member = {
  id: "00000000-0000-7000-8000-000000000101",
  workspaceId: WS,
  kind: "human",
  displayName: "데모 사용자",
  handle: "jihu",
};

const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member,
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
const replaceSessionMember = vi.fn();

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  clearFreshSignup();
  clearOwnerOnboardingPending();
  clearS1Draft();
  markOwnerOnboardingPending();
  replaceSessionMember.mockReset();
  renameWorkspace.mockReset();
  fetchWorkspace.mockReset();
  changeMyProfile.mockReset();
  changeMyHandle.mockReset();
  changeMyDisplayName.mockReset();
  fetchWorkspace.mockResolvedValue(workspace);
  renameWorkspace.mockResolvedValue({
    ...workspace,
    name: "새벽",
    updatedAtMs: UPDATED_AT + 1,
  });
  changeMyProfile.mockResolvedValue({
    ...member,
    handle: "jihu",
    displayName: "지후",
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("navigator", {
    ...navigator,
    onLine: true,
  });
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

function visibleText(node: ParentNode | null): string {
  return (node?.textContent ?? "").replaceAll(WORD_JOINER, "");
}

function wrap(node: ReactElement): ReactElement {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return createElement(LocaleProvider, {
    locale: koLocale,
    children: createElement(QueryClientProvider, { client }, node),
  });
}

function mount(node: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(wrap(node));
  });
  return host;
}

function fill(testId: string, value: string) {
  const node = document.querySelector(
    `[data-testid="${testId}"]`
  ) as HTMLInputElement | null;
  expect(node, testId).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(node, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function click(testId: string) {
  const node = document.querySelector(`[data-testid="${testId}"]`);
  expect(node, testId).not.toBeNull();
  act(() => {
    (node as HTMLElement).click();
  });
}

async function submitFilled(host: HTMLElement) {
  fill("onboarding-s1-workspace-name", "새벽");
  fill("onboarding-s1-display-name", "지후");
  fill("onboarding-s1-handle", "jihu");
  await act(async () => {
    click("onboarding-s1-submit");
  });
  return host;
}

function mountStage(props?: {
  memberHandle?: string;
  memberDisplayName?: string;
  onComplete?: () => void;
  onSkip?: () => void;
}) {
  return mount(
    createElement(WorkspaceProfileStage, {
      workspaceId: WS,
      memberHandle: props?.memberHandle ?? "jihu",
      memberDisplayName: props?.memberDisplayName,
      workspaceName: "새벽",
      workspaceUpdatedAtMs: UPDATED_AT,
      replaceSessionMember,
      onComplete: props?.onComplete ?? vi.fn(),
      onSkip: props?.onSkip,
    })
  );
}

/** 첫 주인 장의 끝(들어오기 끝) 손. S1이 유일한 단계라(#6840) S1을 끝내거나 건너뛰면 이 손이 한 번 불린다. */
let ownerFinished = vi.fn();

function mountOwner() {
  ownerFinished = vi.fn();
  return mount(
    createElement(OwnerOnboarding, {
      session,
      replaceSessionMember,
      onFinished: ownerFinished,
    })
  );
}

describe("onboarding S1 우리 팀 이름 (#2332, 겉 #2811)", () => {
  it("renders dot 2 of 3 and has no skip until a non-field failure", async () => {
    const host = mountOwner();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1"]')).not.toBeNull();
    });
    expect(
      host.querySelector('[data-testid="onboarding-dots"]')?.getAttribute("data-current")
    ).toBe("2");
    expect(
      host.querySelector('[data-testid="onboarding-dots-label"]')?.textContent
    ).toBe("3단계 중 2단계");
    expect(host.querySelector('[data-testid="onboarding-progress"]')).toBeNull();
    expect(host.querySelector('[data-testid="onboarding-s1-title"]')?.textContent).toBe(
      S1_TITLE
    );
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(host.querySelector('[data-testid="onboarding-s1-skip"]')).toBeNull();
    expect(host.textContent).toContain(S1_REENTRY);
    expect(host.textContent).not.toMatch(/팀 규모/);
  });

  it("focuses the stage heading on mount", async () => {
    const host = mountOwner();
    const heading = host.querySelector('[data-testid="onboarding-s1-title"]');
    expect(heading).not.toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(heading);
  });

  // 2026-12-10 증보(#6840): S1 다음은 초대 장(S2)이 아니라 들어오기의 끝이다. 옛 시험의 「S2가 선다 · 점 셋째 ·
  // 표지에 초대 · 팀 AI가 남는다」 자리를 「끝 손이 한 번 · S2 없음 · 표지가 비었다」로 잰다. 저장 호출 단정은 그대로.
  it("submits E1 once and E2/E0 as one PATCH, then finishes the entry (no S2)", async () => {
    const host = mountOwner();
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(ownerFinished).toHaveBeenCalledTimes(1);
    });
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(renameWorkspace).toHaveBeenCalledTimes(1);
    expect(renameWorkspace).toHaveBeenCalledWith(WS, "새벽", UPDATED_AT);
    expect(changeMyProfile).toHaveBeenCalledTimes(1);
    expect(changeMyProfile).toHaveBeenCalledWith(WS, {
      handle: "jihu",
      displayName: "지후",
    });
    expect(changeMyHandle).not.toHaveBeenCalled();
    expect(changeMyDisplayName).not.toHaveBeenCalled();
    expect(replaceSessionMember).toHaveBeenCalledTimes(1);
    expect(replaceSessionMember).toHaveBeenCalledWith({
      ...member,
      handle: "jihu",
      displayName: "지후",
    });
    expect(host.querySelector('[data-testid="onboarding-progress"]')).toBeNull();
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBeNull();
  });

  it("answers a handle 409 in product Korean with the next move", async () => {
    changeMyProfile.mockRejectedValue(new ApiError(409, HANDLE_TAKEN_SENTENCE));
    const host = mountOwner();
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-handle-error"]')).not.toBeNull();
    });
    const text =
      host.querySelector('[data-testid="onboarding-s1-handle-error"]')?.textContent ??
      "";
    expect(text).toBe("이미 쓰는 핸들이에요. 다른 핸들을 골라주세요.");
    expect(text).toMatch(/다른 핸들/);
    expect(text).not.toMatch(/[A-Za-z]{3,}|HTTP \d+/);
    expect(text).not.toContain(HANDLE_TAKEN_SENTENCE);
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(
      host.querySelector('[data-testid="onboarding-s1-handle"]')
    );
  });

  it("does not re-send E1 after a handle 409 retry", async () => {
    changeMyProfile
      .mockRejectedValueOnce(new ApiError(409, HANDLE_TAKEN_SENTENCE))
      .mockResolvedValueOnce({
        ...member,
        handle: "jihu2",
        displayName: "지후",
      });
    const host = mountStage({ onComplete: vi.fn() });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-handle-error"]')).not.toBeNull();
    });
    expect(renameWorkspace).toHaveBeenCalledTimes(1);
    fill("onboarding-s1-handle", "jihu2");
    await act(async () => {
      click("onboarding-s1-submit");
    });
    await vi.waitFor(() => {
      expect(changeMyProfile).toHaveBeenCalledTimes(2);
    });
    expect(renameWorkspace).toHaveBeenCalledTimes(1);
  });

  it("shows the other name on a stale 409 and offers keep/save", async () => {
    renameWorkspace.mockRejectedValue(
      new ApiError(409, "workspace has been updated; refetch and retry")
    );
    fetchWorkspace.mockResolvedValue({
      ...workspace,
      name: "다른 기기에서 바꾼 이름",
      updatedAtMs: UPDATED_AT + 9,
    });
    const host = mountOwner();
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-stale"]')).not.toBeNull();
    });
    expect(visibleText(host)).toContain("다른 기기에서 바꾼 이름");
    expect(visibleText(host)).toContain(
      "워크스페이스 이름이 「다른 기기에서 바꾼 이름」으로 바뀌었어요."
    );
    expect(host.querySelector('[data-testid="onboarding-s1-keep-theirs"]')?.textContent).toBe(
      S1_KEEP_THEIRS
    );
    expect(host.querySelector('[data-testid="onboarding-s1-keep-mine"]')?.textContent).toBe(
      S1_KEEP_MINE
    );
    const filled = [...host.querySelectorAll("button")].filter((button) =>
      button.className.includes("bg-primary")
    );
    expect(filled).toHaveLength(1);
    expect(filled[0]?.textContent).toBe(S1_KEEP_MINE);
    expect(host.querySelector('[data-testid="onboarding-s1-submit"]')).toBeNull();
    expect(host.querySelector('[data-testid="onboarding-s1-keep-theirs"]')?.className).not.toContain(
      "bg-primary"
    );
    expect(
      (host.querySelector(
        '[data-testid="onboarding-s1-workspace-name"]'
      ) as HTMLInputElement).value
    ).toBe("새벽");
    const glue = host.querySelector('[data-testid="stale-name-particle"]');
    expect(glue?.className).toContain("whitespace-nowrap");
    expect(glue?.textContent).toBe("」으로");
    expect(glue?.textContent).not.toContain("다른 기기에서 바꾼 이름");
    expect(
      host
        .querySelector('[data-testid="onboarding-s1-workspace-name"]')
        ?.getAttribute("aria-describedby")
    ).toContain(S1_STALE_MESSAGE_ID);
    // 표정과 문장이 함께 바뀐다(ADR-0193 D11, #2811 review M).
    expect(
      host.querySelector('[data-testid="kometto-guide"]')?.getAttribute("data-expression")
    ).toBe("flustered");
    expect(host.querySelector('[data-testid="onboarding-s1-title"]')?.textContent).toBe(
      S1_STALE_LINE
    );
    expect(changeMyProfile).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    click("onboarding-s1-keep-theirs");
    expect(
      (host.querySelector(
        '[data-testid="onboarding-s1-workspace-name"]'
      ) as HTMLInputElement).value
    ).toBe("다른 기기에서 바꾼 이름");
    expect(document.activeElement).toBe(
      host.querySelector('[data-testid="onboarding-s1-workspace-name"]')
    );
  });

  it("keep-mine retries with the refreshed token and does not drop focus to body", async () => {
    renameWorkspace
      .mockRejectedValueOnce(
        new ApiError(409, "workspace has been updated; refetch and retry")
      )
      .mockResolvedValueOnce({
        ...workspace,
        name: "새벽",
        updatedAtMs: UPDATED_AT + 10,
      });
    fetchWorkspace.mockResolvedValue({
      ...workspace,
      name: "다른 기기에서 바꾼 이름",
      updatedAtMs: UPDATED_AT + 9,
    });
    const host = mountOwner();
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-keep-mine"]')).not.toBeNull();
    });
    await act(async () => {
      click("onboarding-s1-keep-mine");
    });
    // S1 다음은 들어오기의 끝이다(#6840). 초점은 다음 화면(들어온 뒤 온보딩)이 자기 제목으로 가져간다 —
    // 그 단정은 `OnboardingFlow.test.tsx`의 「장이 설 때 제목에 초점」이 잰다. 여기서는 새 토큰으로 다시 보내고
    // 끝 손이 한 번 불리는 것을 잰다.
    await vi.waitFor(() => {
      expect(ownerFinished).toHaveBeenCalledTimes(1);
    });
    expect(renameWorkspace).toHaveBeenLastCalledWith(WS, "새벽", UPDATED_AT + 9);
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
  });

  it("maps a workspace 400 to Korean and does not render the wire sentence", async () => {
    renameWorkspace.mockRejectedValue(
      new ApiError(400, "workspace name must be 1-80 characters")
    );
    const host = mountStage();
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-testid="onboarding-s1-workspace-error"]')
      ).not.toBeNull();
    });
    const text =
      host.querySelector('[data-testid="onboarding-s1-workspace-error"]')
        ?.textContent ?? "";
    expect(text).toBe("이름은 1~80자예요. 다시 입력해 주세요.");
    expect(text).not.toContain("workspace name must be 1-80 characters");
    expect(text).not.toMatch(/[A-Za-z]{3,}/);
  });

  it("shows retry and skip on a generic failure and keeps the S1 marker", async () => {
    renameWorkspace.mockRejectedValue(new ApiError(500, "engine boom"));
    const host = mount(
      createElement(WorkspaceProfileStage, {
        workspaceId: WS,
        memberHandle: "jihu",
        workspaceName: "새벽",
        workspaceUpdatedAtMs: UPDATED_AT,
        replaceSessionMember,
        onComplete: vi.fn(),
        onSkip: vi.fn(),
      })
    );
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-error"]')).not.toBeNull();
    });
    expect(host.textContent).toContain(S1_FAILURE);
    expect(host.textContent).not.toContain("engine boom");
    expect(host.querySelector('[data-testid="onboarding-s1-submit"]')?.textContent).toBe(
      S1_PRIMARY_RETRY
    );
    expect(host.querySelector('[data-testid="onboarding-s1-skip"]')?.textContent).toBe(
      S1_SKIP_LABEL
    );
  });

  it("skip after a non-field failure finishes this load without advancing the marker", async () => {
    renameWorkspace.mockRejectedValue(new ApiError(500, "engine boom"));
    const host = mountOwner();
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-skip"]')).not.toBeNull();
    });
    click("onboarding-s1-skip");
    // S2로 넘어가던 자리: 이제 이번 실행의 들어오기를 끝낸다(#6840). 표지는 그대로라 다음 실행이 S1을 다시 묻는다.
    await vi.waitFor(() => {
      expect(ownerFinished).toHaveBeenCalledTimes(1);
    });
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(true);
  });

  it("keeps aria-busy on the form and does not disable fields while submitting", async () => {
    let resolveRename: ((value: WorkspaceIdentity) => void) | undefined;
    renameWorkspace.mockReturnValue(
      new Promise<WorkspaceIdentity>((resolve) => {
        resolveRename = resolve;
      })
    );
    const host = mountStage();
    fill("onboarding-s1-workspace-name", "새벽");
    fill("onboarding-s1-display-name", "지후");
    fill("onboarding-s1-handle", "jihu");
    act(() => {
      click("onboarding-s1-submit");
    });
    const form = host.querySelector('[data-testid="onboarding-s1"]');
    expect(form?.getAttribute("aria-busy")).toBe("true");
    const handle = host.querySelector(
      '[data-testid="onboarding-s1-handle"]'
    ) as HTMLInputElement;
    expect(handle.disabled).toBe(false);
    await act(async () => {
      resolveRename?.({ ...workspace, name: "새벽", updatedAtMs: UPDATED_AT + 1 });
    });
  });

  it("stands on the onboarding 2.0 frame: no card, 코메토 h1 heading (#2811)", () => {
    const host = mountOwner();
    expect(host.querySelector('[data-testid="onboarding-frame"]')).not.toBeNull();
    expect(host.querySelector(".max-w-sm")).toBeNull();
    expect(host.querySelector(".brand-lockup")).toBeNull();
    const heading = host.querySelector('[data-testid="onboarding-s1-title"]');
    expect(heading?.tagName).toBe("H1");
    expect(heading?.textContent).toBe(S1_TITLE);
    expect(heading?.className).toContain("text-title");
    expect(heading?.className).toContain("font-semibold");
    expect(heading?.className).toContain("text-ink");
    expect(heading?.className).toContain("focus-visible:focus-ring");
    expect(
      host.querySelector('[data-testid="kometto-guide"]')?.getAttribute("data-expression")
    ).toBe("idle");
    expect(host.querySelector('[data-testid="kometto-guide-detail"]')?.textContent).toBe(
      S1_DETAIL
    );
    for (const id of [
      "onboarding-s1-workspace-name",
      "onboarding-s1-display-name",
      "onboarding-s1-handle",
    ]) {
      expect(host.querySelector(`[data-testid="${id}"]`)?.className, id).toContain(
        "onboarding-field"
      );
    }
    expect(
      host.querySelector('[data-testid="onboarding-s1-submit"]')?.className
    ).toContain("onboarding-action");
  });

  it("previews the typed names in the sidebar sample, hidden from assistive tech", async () => {
    const host = mountOwner();
    const preview = host.querySelector('[data-testid="onboarding-s1-preview"]');
    expect(preview?.getAttribute("aria-hidden")).toBe("true");
    fill("onboarding-s1-display-name", "지민");
    expect(
      host.querySelector('[data-testid="onboarding-s1-preview-name"]')?.textContent
    ).toBe("지민");
    expect(preview?.textContent).toContain("지");
  });

  it("starts the seed workspace name and seed handle empty", () => {
    const host = mount(
      createElement(WorkspaceProfileStage, {
        workspaceId: WS,
        memberHandle: "demo",
        workspaceName: "momo Demo Workspace",
        workspaceUpdatedAtMs: UPDATED_AT,
        replaceSessionMember,
        onComplete: vi.fn(),
      })
    );
    const input = host.querySelector(
      '[data-testid="onboarding-s1-workspace-name"]'
    ) as HTMLInputElement | null;
    expect(input?.value).toBe("");
    const handle = host.querySelector(
      '[data-testid="onboarding-s1-handle"]'
    ) as HTMLInputElement | null;
    expect(handle?.value).toBe("");
    const display = host.querySelector(
      '[data-testid="onboarding-s1-display-name"]'
    ) as HTMLInputElement | null;
    expect(display?.value).toBe("");
  });

  it("keeps the typed draft across a remount", () => {
    mountStage();
    fill("onboarding-s1-workspace-name", "여명거리");
    fill("onboarding-s1-display-name", "지후");
    fill("onboarding-s1-handle", "JiHu");
    expect(readS1Draft()).toEqual({
      workspaceName: "여명거리",
      displayName: "지후",
      handle: "JiHu",
    });
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    const remounted = mountStage();
    expect(
      (remounted.querySelector(
        '[data-testid="onboarding-s1-workspace-name"]'
      ) as HTMLInputElement).value
    ).toBe("여명거리");
    expect(
      (remounted.querySelector(
        '[data-testid="onboarding-s1-display-name"]'
      ) as HTMLInputElement).value
    ).toBe("지후");
    expect(
      (remounted.querySelector('[data-testid="onboarding-s1-handle"]') as HTMLInputElement)
        .value
    ).toBe("JiHu");
    expect(remounted.querySelector('[data-testid="onboarding-s1-handle-preview"]')?.textContent).toBe(
      "저장되는 핸들 @jihu"
    );
  });

  it("focuses the first invalid field in DOM order", async () => {
    const host = mountStage();
    fill("onboarding-s1-workspace-name", "");
    fill("onboarding-s1-display-name", "");
    fill("onboarding-s1-handle", "");
    await act(async () => {
      click("onboarding-s1-submit");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(
      host.querySelector('[data-testid="onboarding-s1-workspace-name"]')
    );
  });

  it("re-offer seeds the saved handle, not the stale draft (H-R3-1)", async () => {
    recordOwnerOnboardingSettingsSave("profile");
    writeS1Draft({
      workspaceName: "여명거리",
      displayName: "한지후",
      handle: "jihu",
    });
    const onComplete = vi.fn();
    const host = mountStage({
      memberHandle: "han",
      memberDisplayName: "한지후",
      onComplete,
    });
    expect(
      (host.querySelector('[data-testid="onboarding-s1-handle"]') as HTMLInputElement)
        .value
    ).toBe("han");
    expect(
      (host.querySelector(
        '[data-testid="onboarding-s1-display-name"]'
      ) as HTMLInputElement).value
    ).toBe("한지후");
    fill("onboarding-s1-workspace-name", "여명거리");
    await act(async () => {
      click("onboarding-s1-submit");
    });
    await vi.waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
    expect(changeMyProfile).not.toHaveBeenCalled();
    expect(renameWorkspace).toHaveBeenCalledWith(WS, "여명거리", UPDATED_AT);
  });

  it("re-offered S1 success does not re-ask a declined S2 (M-R3-1)", async () => {
    const onFinished = vi.fn();
    sessionStorage.setItem(
      OWNER_ONBOARDING_KEY,
      JSON.stringify({ "workspace-profile": true })
    );
    const host = mount(
      createElement(OwnerOnboarding, {
        session,
        replaceSessionMember,
        onFinished,
      })
    );
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // 초대 단계 표지는 더 없다(#6840). 「다시 묻지 않는다」는 S2가 서지 않고 저장소에 S1 밖의 단계가 없는 것으로 잰다.
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(onFinished).toHaveBeenCalled();
    });
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(readOwnerOnboardingStage()).toBeNull();
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(false);
  });

  it("Enter in a field while stale runs keep-mine", async () => {
    renameWorkspace
      .mockRejectedValueOnce(
        new ApiError(409, "workspace has been updated; refetch and retry")
      )
      .mockResolvedValueOnce({
        ...workspace,
        name: "새벽",
        updatedAtMs: UPDATED_AT + 10,
      });
    fetchWorkspace.mockResolvedValue({
      ...workspace,
      name: "다른 기기에서 바꾼 이름",
      updatedAtMs: UPDATED_AT + 9,
    });
    const onComplete = vi.fn();
    const host = mountStage({ onComplete });
    await submitFilled(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s1-stale"]')).not.toBeNull();
    });
    const input = host.querySelector(
      '[data-testid="onboarding-s1-workspace-name"]'
    ) as HTMLInputElement;
    await act(async () => {
      input.focus();
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await vi.waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
    expect(renameWorkspace).toHaveBeenLastCalledWith(WS, "새벽", UPDATED_AT + 9);
  });
});

describe("S1 handle copy (H-1)", () => {
  it("uses product Korean for a bad handle and never the wire sentence", () => {
    expect(handleFieldError("!")).toBe(
      "핸들은 영문 소문자·숫자·하이픈 2~32자예요."
    );
    expect(handleFieldError("!")).not.toMatch(/handle must|a-z/);
    expect(handleFieldError("jihu")).toBeNull();
    expect(handleSaveMessage(new ApiError(409, HANDLE_TAKEN_SENTENCE))).toBe(
      "이미 쓰는 핸들이에요. 다른 핸들을 골라주세요."
    );
    expect(
      handleSaveMessage(new ApiError(409, HANDLE_TAKEN_SENTENCE))
    ).not.toContain(HANDLE_TAKEN_SENTENCE);
  });
});
