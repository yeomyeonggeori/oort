// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { wordEditor, type WordEditor } from "@momo/core/features/moderation/wordFilter";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import type { RoleLabels } from "@momo/core/features/directory/model";
import { DEFAULT_ROLE_LABELS } from "@momo/core/features/directory/model";
import { roleLabelsSaveMessage } from "@momo/core/features/settings/model";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ConnectionContext } from "@/features/common/connectionContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { connectionScene, type ConnectionScene } from "@/testing/connectionViews";
import { koreanLocale } from "@/testing/koLocale";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { escapeIsClaimed } from "@/design/ui/escapeLayer";
import { classifyEntry } from "@/features/auth/entryInput";
import { absoluteApiBase } from "@/lib/serverBase";
import { WorkspaceSection } from "./WorkspaceSection";
import {
  clearOwnerOnboardingPending,
  hasOwnerOnboardingSettingsDoor,
  markOwnerOnboardingPending,
} from "@/features/onboarding/ownerOnboardingStore";
import { chooseListbox } from "@/design/ui/listboxTestKit";

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const AGENT_ID = "00000000-0000-7000-8000-000000000201";
const WS_TOKEN = 1_700_000_000_123;
const NEW_WORKSPACE_ENTRY_GUIDE =
  "들어가려면 로그아웃한 뒤 로그인 화면에서 「다른 워크스페이스로 로그인」을 열고, 워크스페이스 칸에 이 ID를 붙여 넣어요.";
const NEW_WORKSPACE_ID_ONCE_NOTICE =
  "이 화면을 벗어나면 ID를 다시 볼 수 없으니 지금 복사해 두세요.";

const patchWorkspaceSettings = vi.hoisted(() => vi.fn());
const renameWorkspace = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());
const createWorkspaceMock = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    patchWorkspaceSettings: (
      workspaceId: string,
      body: {
        role_labels?: RoleLabels | null;
        welcome_agent_member_id?: string | null;
        welcome_prompt?: string;
      }
    ) => patchWorkspaceSettings(workspaceId, body) as Promise<unknown>,
    renameWorkspace: (...args: unknown[]) =>
      renameWorkspace(...args) as Promise<WorkspaceIdentity>,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args),
    createWorkspace: (...args: unknown[]) => createWorkspaceMock(...args) as Promise<unknown>,
  };
});

const fetchWorkspaceUnfurlSettings = vi.hoisted(() => vi.fn());
const updateWorkspaceUnfurlSettings = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchWorkspaceUnfurlSettings: (...args: unknown[]) =>
      fetchWorkspaceUnfurlSettings(...args) as Promise<unknown>,
    updateWorkspaceUnfurlSettings: (...args: unknown[]) =>
      updateWorkspaceUnfurlSettings(...args) as Promise<unknown>,
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  patchWorkspaceSettings.mockReset();
  renameWorkspace.mockReset();
  fetchWorkspace.mockReset();
  createWorkspaceMock.mockReset();
  fetchWorkspaceUnfurlSettings.mockReset();
  updateWorkspaceUnfurlSettings.mockReset();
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
  vi.unstubAllGlobals();
});

function agentMember(): RosterMember {
  return {
    id: AGENT_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "김인턴",
    handle: "kim-intern",
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function rosterMember(role: RosterMember["role"]): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function workspace(labels: RoleLabels): WorkspaceIdentity {
  return {
    id: WS,
    slug: "dawn",
    name: "새벽팀",
    updatedAtMs: WS_TOKEN,
    roleLabels: labels,
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    subscriptionAgentsEnabled: false,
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

function mountSection(options: {
  words?: WordEditor;
  role: RosterMember["role"];
  labels?: RoleLabels;
  offline?: boolean;
  /** true면 링크 확인 설정을 캐시에 미리 두지 않고 mock 질의가 답하게 한다. */
  liveUnfurl?: boolean;
  /** true면 워크스페이스 본체를 캐시에 두지 않아 읽는 중 상태를 본다. */
  loading?: boolean;
  /** true면 워크스페이스 본체를 캐시에 두지 않고 조회가 실패한다. */
  failing?: boolean;
  /** 사전 문장을 단정하는 시험만 켠다(공급자가 없으면 번들된 영어로 물러난다). */
  korean?: boolean;
  /** 막은 원인(#5260): 코어 모델이 돌린 모습 위에 한국어 사전으로 그린다. `offline`은 모델의 게이트에서 읽는다. */
  scene?: ConnectionScene;
}): HTMLElement {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  if (options.words) client.setQueryData(["settings", "word-filter", WS, MEMBER_ID], options.words);
  if (options.loading) {
    fetchWorkspace.mockReturnValue(new Promise(() => undefined));
  } else if (options.failing) {
    fetchWorkspace.mockRejectedValue(new Error("workspace read failed"));
  } else {
    client.setQueryData(workspaceIdentityKey(WS), workspace(options.labels ?? {}));
  }
  client.setQueryData(["roster", WS], [
    rosterMember(options.role),
    agentMember(),
  ]);
  if (!options.liveUnfurl) {
    client.setQueryData(["settings", "workspace-unfurls", WS], {
      enabled: true,
    });
  }

  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: sessionValue() },
      options.scene === undefined
        ? createElement(WorkspaceSection, { workspaceId: WS, offline: options.offline ?? false })
        : createElement(LocaleProvider, {
            locale: ko,
            children: createElement(ConnectionContext.Provider, {
              value: connectionScene(options.scene),
              children: createElement(WorkspaceSection, {
                workspaceId: WS,
                offline: !connectionScene(options.scene).view.canSend,
              }),
            }),
          })
    )
  );
  act(() => mountedRoot?.render((options.korean ?? true) ? createElement(LocaleProvider, { locale: ko, children: tree }) : tree));
  return host;
}

async function saveOwnerLabel(host: HTMLElement): Promise<HTMLButtonElement> {
  const owner = host.querySelector(
    '[data-testid="role-label-owner"]'
  ) as HTMLInputElement | null;
  expect(owner).not.toBeNull();
  act(() => setInputValue(owner!, "마스터"));
  const save = host.querySelector(
    '[data-testid="workspace-role-labels-save"]'
  ) as HTMLButtonElement | null;
  expect(save).not.toBeNull();
  await act(async () => {
    save?.click();
  });
  return save!;
}

async function waitForSaveSettled(save: HTMLButtonElement) {
  await vi.waitFor(() => {
    expect(save.textContent).not.toContain("저장 중");
  });
}

describe("RoleLabelsEditor 403 고지", () => {
  it("세션 중 강등된 운영자의 저장 403을 OperatorNotice로 보여 준다", async () => {
    const denied = new ApiError(403, "operator required");
    patchWorkspaceSettings.mockRejectedValue(denied);
    const host = mountSection({ role: "admin" });
    const save = await saveOwnerLabel(host);
    await waitForSaveSettled(save);

    const notice = host.querySelector('[data-testid="operator-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(roleLabelsSaveMessage(denied));
    expect(host.querySelector('[data-testid="workspace-role-labels-save-error"]')).toBeNull();
  });

  it("403 뒤 재시도 pending 중에는 실패 고지가 없다", async () => {
    const denied = new ApiError(403, "operator required");
    patchWorkspaceSettings
      .mockRejectedValueOnce(denied)
      .mockImplementationOnce(() => new Promise(() => undefined));
    const host = mountSection({ role: "admin" });
    const save = await saveOwnerLabel(host);
    await waitForSaveSettled(save);
    expect(host.querySelector('[data-testid="operator-notice"]')).not.toBeNull();

    await act(async () => {
      save.click();
    });

    expect(save.textContent).toContain("저장 중");
    expect(host.querySelector('[data-testid="operator-notice"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-role-labels-save-error"]')).toBeNull();
  });

  it("403 뒤 500은 danger 인라인으로 보여 준다", async () => {
    const denied = new ApiError(403, "operator required");
    const serverError = new ApiError(500, "boom");
    patchWorkspaceSettings
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(serverError);
    const host = mountSection({ role: "admin" });
    const save = await saveOwnerLabel(host);
    await waitForSaveSettled(save);
    await act(async () => {
      save.click();
    });
    await waitForSaveSettled(save);

    expect(host.querySelector('[data-testid="operator-notice"]')).toBeNull();
    const inline = host.querySelector('[data-testid="workspace-role-labels-save-error"]');
    expect(inline).not.toBeNull();
    expect(inline?.textContent).toContain(roleLabelsSaveMessage(serverError));
  });
});

describe("RoleLabelsEditor 비운영자 읽기", () => {
  it("멤버에게 감쇠 입력 대신 유효 표시명을 전 대비로 보여 준다", () => {
    const host = mountSection({
      role: "member",
      labels: { owner: "마스터" },
      korean: true,
    });
    const panel = host.querySelector('[data-testid="workspace-role-labels"]');
    expect(panel).not.toBeNull();
    expect(panel?.querySelector("input")).toBeNull();
    expect(panel?.textContent).toContain("마스터");
    expect(panel?.textContent).toContain(DEFAULT_ROLE_LABELS.admin);
    expect(host.querySelector('[data-testid="operator-notice"]')?.textContent).toContain(
      "소유자와 관리자만"
    );
  });

  it("영어 화면 (#6473): 워크스페이스 역할 기본 이름(편집 라벨·플레이스홀더 · 읽기 행)이 영어 사전에서 나오고 한글이 없다", () => {
    const editableHost = mountSection({ korean: false, role: "owner", labels: {} });
    const editablePanel = editableHost.querySelector('[data-testid="workspace-role-labels"]')!;
    expect(editablePanel).not.toBeNull();
    const expected = [
      ["owner", "Owner"],
      ["admin", "Admin"],
      ["member", "Member"],
      ["guest", "Guest"],
    ] as const;
    for (const [key, word] of expected) {
      const input = editablePanel.querySelector<HTMLInputElement>(`[data-testid="role-label-${key}"]`)!;
      const label = editablePanel.querySelector<HTMLLabelElement>(`label[for="role-label-${key}"]`)!;
      expect(label.textContent).toBe(word);
      expect(input.placeholder).toBe(word);
      expect(label.textContent ?? "").not.toMatch(/[가-힣]/);
      expect(input.placeholder).not.toMatch(/[가-힣]/);
    }

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
    mountedHost = null;

    const readOnlyHost = mountSection({ korean: false, role: "member", labels: { owner: "Captain" } });
    const readOnlyPanel = readOnlyHost.querySelector('[data-testid="workspace-role-labels"]')!;
    expect(readOnlyPanel.textContent).toContain("Captain");
    expect(readOnlyPanel.textContent).toContain("Owner");
    expect(readOnlyPanel.textContent).toContain("Admin");
    expect(readOnlyPanel.textContent).toContain("Member");
    expect(readOnlyPanel.textContent).toContain("Guest");
    expect(readOnlyPanel.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value"
  );
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("WelcomeKickoffEditor (#1800 패턴)", () => {
  it("save round trip sends only welcome_agent_member_id and welcome_prompt", async () => {
    patchWorkspaceSettings.mockResolvedValue({});
    const host = mountSection({ role: "owner" });
    const select = host.querySelector(
      '[data-testid="welcome-agent"]'
    ) as HTMLElement | null;
    const prompt = host.querySelector(
      '[data-testid="welcome-prompt"]'
    ) as HTMLTextAreaElement | null;
    expect(select).not.toBeNull();
    expect(prompt).not.toBeNull();
    expect(select!.getAttribute("role")).toBe("combobox");
    chooseListbox(select, AGENT_ID);
    act(() => {
      setTextareaValue(prompt!, "직접 편집한 프롬프트");
    });
    const save = host.querySelector(
      '[data-testid="workspace-welcome-save"]'
    ) as HTMLButtonElement | null;
    expect(save).not.toBeNull();
    await act(async () => {
      save?.click();
    });
    await vi.waitFor(() => {
      expect(patchWorkspaceSettings).toHaveBeenCalled();
    });
    expect(patchWorkspaceSettings.mock.calls[0][1]).toEqual({
      welcome_agent_member_id: AGENT_ID,
      welcome_prompt: "직접 편집한 프롬프트",
    });
    expect(patchWorkspaceSettings.mock.calls[0][1]).not.toHaveProperty("role_labels");
  });

  it("shows the welcome prompt limit in English before and after invalid input", () => {
    const host = mountSection({ korean: false, role: "owner" });
    const prompt = host.querySelector<HTMLTextAreaElement>('[data-testid="welcome-prompt"]')!;
    const message = "You can enter up to 2000 characters.";
    expect(host.textContent).toContain(message);

    act(() => setTextareaValue(prompt, "가".repeat(2001)));
    expect(prompt.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent?.split(message).length - 1).toBe(1);
  });

  it("2001 characters is a sentence rejection and no PATCH", async () => {
    const host = mountSection({ role: "owner", korean: true });
    const prompt = host.querySelector(
      '[data-testid="welcome-prompt"]'
    ) as HTMLTextAreaElement | null;
    expect(prompt).not.toBeNull();
    expect(prompt?.getAttribute("maxLength")).toBeNull();
    act(() => {
      setTextareaValue(prompt!, "가".repeat(2002));
    });
    expect(prompt?.value.length).toBe(2002);
    expect(host.textContent).toContain("2000자까지 쓸 수 있어요.");
    expect(host.textContent?.split("2000자까지 쓸 수 있어요.").length - 1).toBe(1);
    const save = host.querySelector(
      '[data-testid="workspace-welcome-save"]'
    ) as HTMLButtonElement | null;
    expect(save?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      save?.click();
    });
    expect(patchWorkspaceSettings).not.toHaveBeenCalled();
  });

  // #5221: 서버 원문은 화면에 나가지 않는다(영어 검증 문장은 사용자가 할 수 있는 일을 말하지 않는다). 안전한 한 문장이 선다.
  it("server 400 surfaces a safe sentence, never the server's own wording", async () => {
    const denied = new ApiError(400, "welcome_prompt must be at most 2000 characters");
    patchWorkspaceSettings.mockRejectedValue(denied);
    const host = mountSection({ role: "owner" });
    const prompt = host.querySelector(
      '[data-testid="welcome-prompt"]'
    ) as HTMLTextAreaElement | null;
    act(() => {
      setTextareaValue(prompt!, "짧은 프롬프트");
    });
    const save = host.querySelector(
      '[data-testid="workspace-welcome-save"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      save?.click();
    });
    await vi.waitFor(() => {
      const error = host.querySelector('[data-testid="workspace-welcome-save-error"]');
      expect(error?.textContent).toContain("요청을 끝내지 못했어요. 잠시 뒤에 다시 시도해 주세요.");
      expect(error?.textContent).not.toContain("welcome_prompt");
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.className).toContain("text-meta");
      expect(error?.className).toContain("text-danger");
    });
  });

  it("non-operator sees no editor", () => {
    const host = mountSection({ role: "member" });
    expect(host.querySelector('[data-testid="welcome-agent"]')).toBeNull();
    expect(host.querySelector('[data-testid="welcome-prompt"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-welcome-save"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="workspace-welcome-kickoff"]')?.textContent
    ).toContain("기본값 (첫 활성 에이전트)");
  });
});

describe("워크스페이스 이름 E1", () => {
  it("초기 이름 칸은 aria-invalid 속성이 없다 (N-R2-1)", () => {
    const host = mountSection({ role: "owner" });
    const input = host.querySelector('[data-testid="workspace-rename-name"]');
    expect(input).not.toBeNull();
    expect(input?.hasAttribute("aria-invalid")).toBe(false);
    expect(input?.getAttribute("aria-invalid")).toBeNull();
  });

  it("소유자는 이름 저장이 E1 PATCH 1회이다", async () => {
    renameWorkspace.mockResolvedValue({
      ...workspace({}),
      name: "여명거리",
      updatedAtMs: 2,
    });
    const host = mountSection({ role: "owner" });
    const input = host.querySelector(
      '[data-testid="workspace-rename-name"]'
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    act(() => setInputValue(input!, "여명거리"));
    await act(async () => {
      (
        host.querySelector(
          '[data-testid="workspace-rename-save"]'
        ) as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(renameWorkspace).toHaveBeenCalledTimes(1);
    });
    expect(renameWorkspace).toHaveBeenCalledWith(WS, "여명거리", WS_TOKEN);
  });

  it("이름 저장은 pending S1 워크스페이스 문을 기록한다 (M-R3-5)", async () => {
    markOwnerOnboardingPending();
    renameWorkspace.mockResolvedValue({
      ...workspace({}),
      name: "여명거리",
      updatedAtMs: 2,
    });
    const host = mountSection({ role: "owner" });
    const input = host.querySelector(
      '[data-testid="workspace-rename-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "여명거리"));
    await act(async () => {
      (
        host.querySelector(
          '[data-testid="workspace-rename-save"]'
        ) as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(renameWorkspace).toHaveBeenCalledTimes(1);
    });
    expect(hasOwnerOnboardingSettingsDoor("workspace")).toBe(true);
  });

  it("409는 초안을 유지하고 S1과 같은 stale 조각을 그린다", async () => {
    renameWorkspace.mockRejectedValue(
      new ApiError(409, "workspace has been updated; refetch and retry")
    );
    fetchWorkspace.mockResolvedValue({
      ...workspace({}),
      name: "다른 기기에서 바꾼 이름",
      updatedAtMs: 9,
    });
    const host = mountSection({ role: "owner", korean: true });
    const input = host.querySelector(
      '[data-testid="workspace-rename-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "여명거리"));
    await act(async () => {
      (
        host.querySelector(
          '[data-testid="workspace-rename-save"]'
        ) as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(fetchWorkspace).toHaveBeenCalled();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="workspace-rename-stale"]')).not.toBeNull();
    });
    expect(
      (host.querySelector(
        '[data-testid="workspace-rename-name"]'
      ) as HTMLInputElement).value
    ).toBe("여명거리");
    expect(host.textContent).toContain("다른 기기에서 바꾼 이름");
    expect(host.querySelector('[data-testid="workspace-rename-keep-theirs"]')?.textContent).toBe(
      "이 이름으로 유지"
    );
    expect(host.querySelector('[data-testid="workspace-rename-keep-mine"]')?.textContent).toBe(
      "내 이름으로 저장"
    );
    const filled = [...host.querySelectorAll('[data-testid="workspace-rename"] button')].filter(
      (button) => button.className.includes("bg-primary")
    );
    expect(filled).toHaveLength(1);
    expect(filled[0]?.textContent).toBe("내 이름으로 저장");
    expect(host.querySelector('[data-testid="workspace-rename-save"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="workspace-rename-name"]')?.getAttribute("aria-describedby")
    ).toContain("workspace-rename-stale-message");
    expect(host.querySelector('[data-testid="stale-name-particle"]')?.textContent).toBe(
      "」으로"
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(
      document.activeElement?.querySelector('[data-testid="workspace-rename-stale"]')
    ).not.toBeNull();
    act(() => {
      (
        host.querySelector(
          '[data-testid="workspace-rename-keep-theirs"]'
        ) as HTMLButtonElement
      ).click();
    });
    expect(
      (host.querySelector(
        '[data-testid="workspace-rename-name"]'
      ) as HTMLInputElement).value
    ).toBe("다른 기기에서 바꾼 이름");
    expect(document.activeElement).toBe(
      host.querySelector('[data-testid="workspace-rename-name"]')
    );
  });

  it("내 이름으로 저장은 refetch한 토큰으로 초안을 다시 보낸다", async () => {
    renameWorkspace
      .mockRejectedValueOnce(
        new ApiError(409, "workspace has been updated; refetch and retry")
      )
      .mockResolvedValueOnce({
        ...workspace({}),
        name: "여명거리",
        updatedAtMs: 11,
      });
    fetchWorkspace.mockResolvedValue({
      ...workspace({}),
      name: "다른 기기에서 바꾼 이름",
      updatedAtMs: 9,
    });
    const host = mountSection({ role: "owner" });
    const input = host.querySelector(
      '[data-testid="workspace-rename-name"]'
    ) as HTMLInputElement;
    act(() => setInputValue(input, "여명거리"));
    await act(async () => {
      (
        host.querySelector(
          '[data-testid="workspace-rename-save"]'
        ) as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="workspace-rename-keep-mine"]')).not.toBeNull();
    });
    expect(renameWorkspace).toHaveBeenCalledWith(WS, "여명거리", WS_TOKEN);
    await act(async () => {
      (
        host.querySelector(
          '[data-testid="workspace-rename-keep-mine"]'
        ) as HTMLButtonElement
      ).click();
    });
    await vi.waitFor(() => {
      expect(renameWorkspace).toHaveBeenCalledTimes(2);
    });
    expect(renameWorkspace).toHaveBeenLastCalledWith(WS, "여명거리", 9);
    expect(document.activeElement).not.toBe(document.body);
  });
});


const unfurlSwitch = (host: HTMLElement) =>
  host.querySelector('[data-testid="workspace-unfurls"]') as HTMLButtonElement | null;

describe("링크 확인(서버) 스위치 (S5b)", () => {
  it("서버 값을 aria-checked로 말하고 체크박스를 쓰지 않는다", () => {
    const host = mountSection({ role: "owner" });
    const toggle = unfurlSwitch(host);
    expect(toggle?.getAttribute("role")).toBe("switch");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("input[type=checkbox]")).toBeNull();
    expect(host.querySelector('[data-testid="workspace-unfurl-card"]')?.textContent).toContain(
      "링크 확인(서버)"
    );
  });

  it("누르면 반대 값 하나만 PUT하고 저장된 값으로 바뀐다", async () => {
    updateWorkspaceUnfurlSettings.mockResolvedValue({ enabled: false });
    const host = mountSection({ role: "owner" });
    await act(async () => {
      unfurlSwitch(host)?.click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceUnfurlSettings).toHaveBeenCalledWith(WS, false);
      expect(unfurlSwitch(host)?.getAttribute("aria-checked")).toBe("false");
    });
  });

  it("GET이 403이면 스위치 대신 운영자 안내가 서고 다시 시도 단추는 없다", async () => {
    fetchWorkspaceUnfurlSettings.mockRejectedValue(new ApiError(403, "operator required"));
    const host = mountSection({ role: "member", liveUnfurl: true });
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-testid="workspace-unfurl-card"] [data-testid="operator-notice"]')
      ).not.toBeNull();
    });
    expect(unfurlSwitch(host)).toBeNull();
    expect(host.querySelector('[data-testid="workspace-unfurls-error"]')).toBeNull();
  });

  // #5242: 옛 「링크 확인 설정을 불러오지 못했어요.」 배너는 원인을 말하는 한 줄이다. 이유가 원인을 따라가고 다시 시도가 다시 읽는다.
  it("GET이 실패하면 제목 뒤에 원인이 붙고, 다시 시도가 설정을 다시 읽는다", async () => {
    const cases: [Error, string][] = [
      [new NetworkError("unreachable", 15_000), "링크 확인 설정을 불러오지 못했어요. 서버에 닿지 못했어요."],
      [new ApiError(500, "boom", "internal"), "링크 확인 설정을 불러오지 못했어요. 문제가 생겼어요."],
    ];
    for (const [error, sentence] of cases) {
      vi.spyOn(globalThis.navigator, "onLine", "get").mockReturnValue(true);
      fetchWorkspaceUnfurlSettings.mockReset();
      fetchWorkspaceUnfurlSettings.mockRejectedValue(error);
      const host = mountSection({ role: "owner", liveUnfurl: true, korean: true });
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="workspace-unfurls-error"]')).not.toBeNull();
      });
      const note = host.querySelector<HTMLElement>('[data-testid="workspace-unfurls-error"]');
      expect(note?.getAttribute("role")).toBe("alert");
      expect(note?.textContent).toContain(sentence);
      expect(note?.textContent).not.toMatch(/\d{3}/);
      const reads = fetchWorkspaceUnfurlSettings.mock.calls.length;
      await act(async () => {
        note?.querySelector("button")?.click();
      });
      await vi.waitFor(() => expect(fetchWorkspaceUnfurlSettings.mock.calls.length).toBeGreaterThan(reads));
      act(() => mountedRoot?.unmount());
      mountedHost?.remove();
      mountedRoot = null;
      mountedHost = null;
      vi.restoreAllMocks();
    }
  });

  it("GET이 500이면 403과 달리 다시 시도 단추가 있다", async () => {
    fetchWorkspaceUnfurlSettings.mockRejectedValue(new ApiError(500, "boom"));
    const host = mountSection({ role: "owner", liveUnfurl: true });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="workspace-unfurls-error"] button')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="workspace-unfurl-card"] [data-testid="operator-notice"]')).toBeNull();
  });

  it("오프라인이면 스위치가 잠기고 이유를 말하며 쓰기를 내지 않는다", () => {
    const host = mountSection({ korean: false, role: "owner", offline: true });
    const toggle = unfurlSwitch(host);
    expect(toggle?.disabled).toBe(true);
    expect(toggle?.getAttribute("aria-describedby")).toContain("workspace-unfurls-offline");
    expect(host.textContent).toContain("You're offline, so you can't change this setting right now.");
    act(() => toggle?.click());
    expect(updateWorkspaceUnfurlSettings).not.toHaveBeenCalled();
  });
});

describe("워크스페이스 페이지 상태 (S5b)", () => {
  it("읽는 중에는 일반 카드가 스켈레톤이고 편집 카드는 아직 없다", () => {
    const host = mountSection({ role: "owner", loading: true });
    expect(
      host.querySelector('[data-testid="workspace-card"] [data-testid="skeleton"][data-ready="false"]')
    ).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-role-labels"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-welcome-kickoff"]')).toBeNull();
  });

  it("오프라인이면 표시명·웰컴 저장 이유가 서고 입력이 읽기 전용이다", () => {
    const host = mountSection({ korean: false, role: "owner", offline: true });
    expect(host.textContent).toContain("You're offline, so you can't save the display name right now.");
    expect(host.textContent).toContain("You're offline, so you can't save the welcome settings right now.");
    expect(host.textContent).toContain("You're offline, so you can't create a workspace right now.");
    const owner = host.querySelector('[data-testid="role-label-owner"]') as HTMLInputElement;
    expect(owner.readOnly).toBe(true);
  });

  // #5260: 잠금 사유가 막은 원인을 말한다. 문장은 손으로 적는다(사전의 값을 되풀이하면 코드와 시험이 함께 틀려도 초록이다).
  it("기기 오프라인이면 저장 이유가 「오프라인이라 …」이다", () => {
    const host = mountSection({ role: "owner", scene: "deviceOffline" });
    expect(host.textContent).toContain("오프라인이라 지금은 표시 이름을 저장할 수 없어요.");
    expect(host.textContent).toContain("오프라인이라 지금은 첫 인사 설정을 저장할 수 없어요.");
    expect(host.textContent).toContain("오프라인이라 지금은 워크스페이스를 만들 수 없어요.");
  });

  it("서버에 닿지 못하면 저장 이유가 「서버에 닿지 못해 …」이고 오프라인이라 하지 않는다", () => {
    const host = mountSection({ role: "owner", scene: "serverUnreachable" });
    expect(host.textContent).toContain("서버에 닿지 못해 지금은 표시 이름을 저장할 수 없어요.");
    expect(host.textContent).toContain("서버에 닿지 못해 지금은 첫 인사 설정을 저장할 수 없어요.");
    expect(host.textContent).toContain("서버에 닿지 못해 지금은 워크스페이스를 만들 수 없어요.");
    expect(host.textContent).not.toContain("오프라인");
    expect((host.querySelector('[data-testid="role-label-owner"]') as HTMLInputElement).readOnly).toBe(true);
  });

  it.each(["unknown", "realtimeDown"] as const)("%s이면 모델이 막지 않는다: 이유 문장 없이 입력이 열려 있다", (scene) => {
    const host = mountSection({ role: "owner", scene });
    expect(host.textContent).not.toContain("저장할 수 없어요");
    expect(host.textContent).not.toContain("만들 수 없어요");
    expect((host.querySelector('[data-testid="role-label-owner"]') as HTMLInputElement).readOnly).toBe(false);
  });

  it("확정된 비운영자에게는 아바타 변경 단추가 없다", () => {
    expect(
      mountSection({ role: "member" }).querySelector('[data-testid="workspace-avatar-change"]')
    ).toBeNull();
  });

  it("운영자에게는 아바타 변경 단추가 있다", () => {
    expect(
      mountSection({ role: "admin" }).querySelector('[data-testid="workspace-avatar-change"]')
    ).not.toBeNull();
  });

  it("카드는 일반·금칙어·링크 확인·역할 표시명·첫 인사·새로 만들기 순이고 합쇼체가 없다", () => {
    const host = mountSection({ role: "owner" });
    const titles = [...host.querySelectorAll("h2")].map((node) => node.textContent);
    expect(titles).toEqual([
      "일반",
      "금칙어",
      "링크 확인(서버)",
      "기본 테마",
      "역할 표시명",
      "첫 인사",
      "새 워크스페이스 만들기",
    ]);
    expect(host.textContent).not.toMatch(/습니다/);
  });

  it("새 워크스페이스 만들기가 403이면 서버 운영자 안내로 바뀐다", async () => {
    createWorkspaceMock.mockRejectedValue(new ApiError(403, "instance operator required"));
    // 안내의 첫 문장은 레일 「+」 창과 같은 사전 키다(#5785): 한국어 사전으로 그려 단정한다.
    const host = mountSection({ role: "owner", korean: true });
    act(() => setInputValue(host.querySelector("#workspace-name") as HTMLInputElement, "새 팀"));
    act(() => setInputValue(host.querySelector("#workspace-slug") as HTMLInputElement, "new-team"));
    await act(async () => {
      (host.querySelector('[data-testid="workspace-create"]') as HTMLButtonElement).click();
    });
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-testid="workspace-create-card"] [data-testid="operator-notice"]')
          ?.textContent
      ).toContain("서버의 운영자만");
    });
    expect(host.querySelector('[data-testid="workspace-create-form"]')).toBeNull();
  });
});

// 「서버 주소」 줄 (#6082): 프로필 메뉴의 「서버 주소 복사」가 옮겨 온 자리다. 메뉴의 시험이 지키던 계약을 그대로 옮겼다 —
// 복사되는 글은 이 기기가 붙은 서버 주소이고, 로그인 화면의 첫 칸이 그 글을 서버 주소로 그대로 받는다.
describe("서버 주소 줄 (#6082)", () => {
  const writeText = vi.fn();

  beforeEach(() => {
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "clipboard");
  });

  it("일반 카드의 워크스페이스 ID 다음 줄이 서버 주소이고, 기본이 아닌 워크스페이스는 ID도 필요하다고 말한다", () => {
    const host = mountSection({ role: "member", korean: true });
    const row = host.querySelector('[data-testid="workspace-server-address-row"]');
    expect(row?.closest('[data-testid="workspace-card"]')).not.toBeNull();
    expect(row?.textContent).toContain("서버 주소");
    expect(row?.textContent).toContain("기본이 아닌 워크스페이스는 ID도 필요해요.");
    expect(host.querySelector('[data-testid="workspace-server-address"]')?.textContent).toBe(absoluteApiBase());
    // 바로 앞 줄이 워크스페이스 ID 다(설명이 가리키는 그 ID).
    const idRow = host.querySelector('[data-testid="workspace-id"]')?.closest(".settings-row");
    expect(idRow?.nextElementSibling).toBe(row);
  });

  it("복사는 서버 주소를 쓰고, 로그인 화면의 첫 칸이 그 글을 서버 주소로 그대로 받는다", async () => {
    const host = mountSection({ role: "member", korean: true });
    const copy = host.querySelector<HTMLButtonElement>('[data-testid="workspace-server-address-copy"]')!;
    expect(copy.getAttribute("aria-label")).toBe("서버 주소 복사");
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toBe(absoluteApiBase());
    await vi.waitFor(() => expect(copy.textContent).toBe("복사됨"));
    const decision = classifyEntry(copied);
    expect(decision.kind).toBe("server");
    expect(decision.kind === "server" ? decision.base : "").toBe(copied);
  });

  // 수리 1회차(r1 H5): 주소는 이 기기의 값이라 워크스페이스 조회를 기다리지 않는다.
  it.each<[string, { loading?: boolean; failing?: boolean }]>([
    ["조회가 아직 오지 않았을 때", { loading: true }],
    ["조회가 실패했을 때", { failing: true }],
  ])("%s도 서버 주소 줄은 서고 복사된다", async (_label, state) => {
    const host = mountSection({ role: "member", korean: true, ...state });
    if (state.failing) {
      await vi.waitFor(() => expect(host.querySelector('[data-testid="workspace-error"]')).not.toBeNull());
    }
    expect(host.querySelector('[data-testid="workspace-server-address"]')?.textContent).toBe(absoluteApiBase());
    const copy = host.querySelector<HTMLButtonElement>('[data-testid="workspace-server-address-copy"]')!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(absoluteApiBase());
  });

  // 수리 1회차(r1 H4): 복사 결과는 지금 언어로 보이고 낭독한다. 막히면 그렇다고 말한다(값은 화면에 있어 직접 고를 수 있다).
  it("클립보드가 막히면 「복사하지 못했어요」를 알리고, 단추는 「복사」 그대로다", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    const host = mountSection({ role: "member", korean: true });
    const copy = host.querySelector<HTMLButtonElement>('[data-testid="workspace-server-address-copy"]')!;
    await act(async () => copy.click());
    const failed = await vi.waitFor(() => {
      const node = host.querySelector('[data-testid="workspace-server-address-copy-failed"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(failed.getAttribute("role")).toBe("alert");
    expect(failed.textContent).toBe("복사하지 못했어요");
    expect(copy.textContent).toBe("복사");
    expect(copy.getAttribute("aria-label")).toBe("서버 주소 복사");
  });

  it("영어 화면에서는 동작 · 결과 · 실패를 영어로 보이고 읽는다", async () => {
    const host = mountSection({ korean: false, role: "member" });
    const copy = host.querySelector<HTMLButtonElement>('[data-testid="workspace-server-address-copy"]')!;
    expect(copy.textContent).toBe("Copy");
    expect(copy.getAttribute("aria-label")).toBe("Copy server address");
    await act(async () => copy.click());
    await vi.waitFor(() => expect(copy.textContent).toBe("Copied"));
    expect(copy.getAttribute("aria-label")).toBe("Server address copied");
    writeText.mockRejectedValue(new Error("denied"));
    await act(async () => copy.click());
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="workspace-server-address-copy-failed"]')?.textContent).toBe(
        "Couldn't copy"
      )
    );
  });
});

// 새 워크스페이스 완료 카드의 막다른 길 (#4198, 멀티 조직 P0-A). 레일 「+」 완료 패널
// (`AddWorkspaceDialog.test.tsx`)과 같은 사실을 같은 문장으로 말한다.
describe("새 워크스페이스 완료 카드 (#4198)", () => {
  /**
   * 코어 타입 주석(`CreatedWorkspace.workspaceId`)은 서버 UUID가 대문자로 올 수 있다고 경고한다(옛
   * Swift 서버). 지금 Rust 서버는 소문자를 돌려준다. 시험은 일부러 대문자 값으로 「받은 모양 그대로」를
   * 못 박는다.
   */
  const NEW_WS_ID = "019FA000-1111-7222-8333-444455556666";
  const writeText = vi.fn();
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    scrollIntoView.mockReset();
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    // jsdom에는 scrollIntoView가 없다. 카드는 나타나는 즉시 화면 안으로 가져온다.
    Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "clipboard");
    Reflect.deleteProperty(window.HTMLElement.prototype, "scrollIntoView");
  });

  async function createNewTeam(host: HTMLElement) {
    createWorkspaceMock.mockResolvedValue({
      schema: "momo.workspace.created.v1",
      workspaceId: NEW_WS_ID,
      slug: "new-team",
      name: "새 팀",
    });
    act(() => setInputValue(host.querySelector("#workspace-name") as HTMLInputElement, "새 팀"));
    act(() => setInputValue(host.querySelector("#workspace-slug") as HTMLInputElement, "new-team"));
    await act(async () => {
      (host.querySelector('[data-testid="workspace-create"]') as HTMLButtonElement).click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="workspace-created"]')).not.toBeNull();
    });
  }

  it("카드에 응답의 ID와 복사 단추가 있고 복사는 그 ID를 쓴다", async () => {
    const host = mountSection({ role: "owner" });
    await createNewTeam(host);

    const card = host.querySelector('[data-testid="workspace-created"]');
    expect(card?.textContent).toContain(NEW_WS_ID);
    expect(host.querySelector('[data-testid="workspace-created-id"]')?.textContent).toBe(NEW_WS_ID);

    const copy = host.querySelector('[data-testid="workspace-created-copy"]') as HTMLButtonElement | null;
    expect(copy).not.toBeNull();
    expect(copy?.getAttribute("aria-label")).toBe("워크스페이스 ID 복사");
    await act(async () => {
      copy?.click();
    });
    expect(writeText).toHaveBeenCalledWith(NEW_WS_ID);
    await vi.waitFor(() => {
      expect(copy?.textContent).toBe("복사됨");
    });
  });

  it("안내는 로그인 화면이 받는 길을 말하고, 슬러그로 다시 로그인한다고 하지 않는다", async () => {
    const host = mountSection({ role: "owner", korean: true });
    await createNewTeam(host);

    const text = host.querySelector('[data-testid="workspace-created"]')?.textContent ?? "";
    expect(host.querySelector('[data-testid="workspace-created-guide"]')?.textContent).toBe(
      NEW_WORKSPACE_ENTRY_GUIDE
    );
    expect(text).toContain(NEW_WORKSPACE_ENTRY_GUIDE);
    expect(text).toContain("「다른 워크스페이스로 로그인」");
    expect(text).toContain("워크스페이스 칸");
    expect(text).not.toContain("그 슬러그로 다시 로그인");
    expect(text).not.toMatch(/슬러그로/);
    expect(text).not.toMatch(/습니다/);
  });

  it("한 번만 보인다는 사실을 말한다: 이 화면을 벗어나면 ID를 다시 볼 수 없다", async () => {
    const host = mountSection({ role: "owner", korean: true });
    await createNewTeam(host);
    const text = host.querySelector('[data-testid="workspace-created"]')?.textContent ?? "";
    expect(text).toContain(NEW_WORKSPACE_ID_ONCE_NOTICE);
    expect(text).toContain("다시 볼 수 없");
    expect(text).toContain("복사해 두세요");
  });

  it("경고는 값보다 앞(카드 위 설명), 방법은 값 뒤다(레일 패널과 같은 자리)", async () => {
    const host = mountSection({ role: "owner", korean: true });
    await createNewTeam(host);
    const card = host.querySelector('[data-testid="workspace-created"]') as HTMLElement;
    const notice = [...card.querySelectorAll("p")].find(
      (node) => node.textContent === NEW_WORKSPACE_ID_ONCE_NOTICE
    );
    const id = host.querySelector('[data-testid="workspace-created-id"]');
    const guide = host.querySelector('[data-testid="workspace-created-guide"]');
    expect(notice && id && guide).toBeTruthy();
    // 한 번만 보이는 값의 집 모양은 경고가 값보다 앞이다. 레일 패널(`AddWorkspaceDialog.test.tsx`)과
    // 같은 자리여야 같은 문장이 두 표면에서 다른 자리에 서는 어긋남이 없다(design-review 3차 H1).
    expect(notice!.compareDocumentPosition(id!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(id!.compareDocumentPosition(guide!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("나타나는 즉시 이름 붙은 묶음으로 초점이 가고 화면 안으로 들어온다(접힌 아래에 뜨기 때문)", async () => {
    const host = mountSection({ role: "owner" });
    await createNewTeam(host);
    const group = host.querySelector('[data-testid="workspace-created"]');
    // status(live region)가 아니라 이름 붙은 group이다: ID가 뜨는 순간 통째로 낭독되지 않는다.
    expect(group?.getAttribute("role")).toBe("group");
    expect(group?.getAttribute("aria-label")).toBe("새 팀 워크스페이스를 만들었어요.");
    expect(document.activeElement).toBe(group);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("카드가 떠 있는 동안 Esc는 삼켜지고, 「닫기」가 카드를 지우고 초점을 이름 칸으로 돌려준다", async () => {
    const host = mountSection({ role: "owner" });
    expect(escapeIsClaimed()).toBe(false);
    await createNewTeam(host);

    // 설정 셸이 Esc로 라우트를 닫으면 다시 볼 수 없는 ID가 확인 없이 사라진다(웹훅 발급 카드와 같은 규칙).
    expect(escapeIsClaimed()).toBe(true);
    const reachedShell = vi.fn();
    window.addEventListener("keydown", reachedShell);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
        );
      });
    } finally {
      window.removeEventListener("keydown", reachedShell);
    }
    expect(reachedShell).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="workspace-created"]')).not.toBeNull();

    act(() => (host.querySelector('[data-testid="workspace-created-done"]') as HTMLButtonElement).click());
    expect(host.querySelector('[data-testid="workspace-created"]')).toBeNull();
    expect(escapeIsClaimed()).toBe(false);
    expect(document.activeElement).toBe(host.querySelector("#workspace-name"));
  });

  it("요청이 날아가는 동안에도 Esc는 삼켜진다(설정이 닫히면 만들어진 워크스페이스의 ID를 영영 못 본다)", async () => {
    createWorkspaceMock.mockReturnValue(new Promise(() => undefined));
    const host = mountSection({ role: "owner" });
    expect(escapeIsClaimed()).toBe(false);
    act(() => setInputValue(host.querySelector("#workspace-name") as HTMLInputElement, "새 팀"));
    act(() => setInputValue(host.querySelector("#workspace-slug") as HTMLInputElement, "new-team"));
    await act(async () => {
      (host.querySelector('[data-testid="workspace-create"]') as HTMLButtonElement).click();
    });
    expect(
      host.querySelector('[data-testid="workspace-create"]')?.getAttribute("aria-busy")
    ).toBe("true");
    expect(host.querySelector('[data-testid="workspace-created"]')).toBeNull();

    // 아직 카드가 없어도 층은 열려 있다: 요청 중에 라우트가 닫히면 POST는 이미 서버에 갔는데
    // 카드는 한 번도 그려지지 않는다.
    expect(escapeIsClaimed()).toBe(true);
    const reachedShell = vi.fn();
    window.addEventListener("keydown", reachedShell);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
        );
      });
    } finally {
      window.removeEventListener("keydown", reachedShell);
    }
    expect(reachedShell).not.toHaveBeenCalled();
  });

  it("지금 열려 있는 워크스페이스의 ID 줄에도 같은 복사 단추가 있다(같은 낱말이 두 가지로 동작하지 않는다)", async () => {
    const host = mountSection({ role: "owner" });
    expect(host.querySelector('[data-testid="workspace-id"]')?.textContent).toBe(WS);
    const copy = host.querySelector('[data-testid="workspace-id-copy"]') as HTMLButtonElement | null;
    expect(copy).not.toBeNull();
    await act(async () => {
      copy?.click();
    });
    expect(writeText).toHaveBeenCalledWith(WS);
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

describe("영어 화면 (#6848): 설정 › 워크스페이스에 한글이 없다", () => {
  it("일반 · 링크 확인 · 역할 표시명 · 웰컴 · 새로 만들기 카드가 영어 사전에서 나온다", () => {
    const host = mountSection({ korean: false, role: "owner" });
    expect(hangulLeft(host, ["새벽팀"])).toEqual([]);
  });

  it("운영자가 아닌 사람의 읽기 화면과 안내도 영어다", () => {
    const host = mountSection({ korean: false, role: "member" });
    // 「새벽팀」은 워크스페이스 이름(사람이 정한 값)이라 그대로 선다.
    expect(hangulLeft(host, ["새벽팀"])).toEqual([]);
  });
});

describe("금칙어", () => {
  it.each(["owner", "admin"] as const)("%s는 여러 줄을 붙여 넣고 걸린 낱말만 남겨요", async role => {
    const save = vi.fn(async (_words: readonly string[]) => {});
    const host = mountSection({role, words: wordEditor(["책상"], save)});
    const input = host.querySelector<HTMLInputElement>('[aria-label="금칙어 추가"]')!;
    expect(host.textContent).toContain("걸린 사람에게 이 낱말이 보여요");
    const paste = Object.assign(new Event("paste", {bubbles: true, cancelable: true}), {
      clipboardData: {getData: () => "가방\n연필、한"},
    });
    await act(async () => { input.dispatchEvent(paste); });
    expect(input.value).toBe("한");
    expect(host.textContent).toContain("두 글자부터 넣을 수 있어요");
    expect(save).toHaveBeenCalledWith(["책상", "가방", "연필"]);
    save.mockRejectedValueOnce(new ApiError(400, "unknown settings key: message_word_filter"));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="가방 빼기"]')!.click());
    expect(host.textContent).toContain("이 서버에서는 아직 쓸 수 없어요");
    expect(host.querySelector('[aria-label="가방 빼기"]')).not.toBeNull();
    expect(input.disabled).toBe(true);
  });
  it("일반 멤버에게는 저장한 목록도 보이지 않아요", () => {
    const host = mountSection({role: "member", words: wordEditor(["책상"], vi.fn())});
    expect(host.textContent).not.toContain("금칙어");
    expect(host.textContent).not.toContain("책상");
  });
});
