// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { RosterMember } from "@momo/core/lib/api";
import { parseJoinFromPageUrl } from "@momo/core/features/auth/deepLink";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import {
  AddWorkspaceDialog,
  type WorkspaceDraft,
} from "./AddWorkspaceDialog";
import { AddWorkspaceProvider } from "./AddWorkspaceProvider";
import { pageInvite, releaseInvite } from "@/features/auth/heldInvite";
import type { JoinTarget } from "./joinHandoff";

// 레일 「+」 완료 패널의 막다른 길 (#4198, 멀티 조직 P0-A).
//
// 옛 패널은 슬러그로 다시 로그인하라고 말하면서 ID는 보여 주지 않았다. 로그인 폼이 받는 것은
// 슬러그가 아니라 워크스페이스 ID(UUID)이고 서버는 슬러그를 400으로 거절한다. 그래서 만든
// 사람은 들어갈 방법을 얻지 못했다.

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
/**
 * 코어 타입 주석(`CreatedWorkspace.workspaceId`)은 서버 UUID가 대문자로 올 수 있다고 경고한다(옛 Swift
 * 서버). 지금 Rust 서버는 소문자를 돌려준다(`workspaces.rs` `Uuid::to_string()`). 시험은 일부러
 * 대문자 값을 써서 「받은 모양 그대로」를 못 박는다: 줄이거나 다시 쓰면(`toLowerCase` 등) 붙여 넣는
 * 값이 달라진다.
 */
const NEW_WS_ID = "019FA000-1111-7222-8333-444455556666";

const createWorkspaceMock = vi.hoisted(() => vi.fn());
// 계정 더하기(#6849): 대화상자가 부르는 두 길과 「칸이 다 찼나」 판정. 지금 칸 · 구독은 진짜를 쓴다.
const addAccountMock = vi.hoisted(() => vi.fn());
const addAccountByInviteMock = vi.hoisted(() => vi.fn());
const slots = vi.hoisted(() => ({ full: false }));
// 새 칸이 채택된 알림(#6874). 진짜 더하기는 칸을 바꾼 뒤 이 알림을 낸다: 시험의 더하기도 성공할 때만 낸다.
type AddedEvent = { slot: number; memberId: string; session: unknown };
const addedListeners = vi.hoisted(() => new Set<(event: AddedEvent) => void>());
vi.mock("@/lib/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session")>();
  return {
    ...actual,
    addAccount: (...args: unknown[]) => addAccountMock(...args) as Promise<unknown>,
    addAccountByInvite: (...args: unknown[]) => addAccountByInviteMock(...args) as Promise<unknown>,
    accountSlotsFull: () => slots.full,
    subscribeAccountAdded: (listener: (event: AddedEvent) => void) => {
      addedListeners.add(listener);
      return () => {
        addedListeners.delete(listener);
      };
    },
  };
});
const recordFreshMock = vi.hoisted(() => vi.fn());
const recordLoginMock = vi.hoisted(() => vi.fn());
vi.mock("@/features/welcome/freshSignupFirstRun", () => ({
  recordFreshSignupFirstRun: (...args: unknown[]) => recordFreshMock(...args) as unknown,
  recordLoginFirstRun: (...args: unknown[]) => recordLoginMock(...args) as unknown,
}));
const net = vi.hoisted(() => ({ offline: false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => net.offline }));
const previewJoin = vi.hoisted(() => vi.fn());
const fetchRosterMock = vi.hoisted(() => vi.fn());
const logoutMock = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    previewJoin,
    fetchRoster: (...args: unknown[]) => fetchRosterMock(...args) as Promise<unknown>,
  };
});

// 닿는지 보는 걸음은 진짜 fetch를 타지 않는다(jsdom): 시험마다 답을 정한다.
const probeMock = vi.hoisted(() => vi.fn());
vi.mock("./joinHandoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./joinHandoff")>();
  return { ...actual, probeServerReachable: (...args: unknown[]) => probeMock(...args) as Promise<boolean> };
});

// 셸 판정: 웹(false)은 다른 서버를 새 탭으로 열고, 데스크탑(true)은 확인 → 로그아웃 → 넘김이다.
const shell = vi.hoisted(() => ({ tauri: false }));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return shell.tauri;
    },
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    createWorkspace: (...args: unknown[]) => createWorkspaceMock(...args) as Promise<unknown>,
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
const writeText = vi.fn();
let korean: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});

/** 명부의 내 줄. 역할이 「만들기」 카드의 말을 가른다(소유자·관리자 / 멤버·게스트). */
function selfRow(role: RosterMember["role"]): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "김도현",
    handle: "dohyeon",
    role,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    email: "dohyeon@example.test",
  };
}

beforeEach(() => {
  onOpenChange.mockReset();
  createWorkspaceMock.mockReset();
  createWorkspaceMock.mockResolvedValue({
    schema: "momo.workspace.created.v1",
    workspaceId: NEW_WS_ID,
    slug: "design-team",
    name: "디자인팀",
  });
  previewJoin.mockReset().mockResolvedValue([]);
  fetchRosterMock.mockReset();
  fetchRosterMock.mockResolvedValue([selfRow("owner")]);
  logoutMock.mockReset();
  addAccountMock.mockReset();
  addAccountMock.mockResolvedValue({ kind: "added", slot: 2 });
  addAccountByInviteMock.mockReset();
  addAccountByInviteMock.mockResolvedValue({ kind: "added", slot: 2 });
  slots.full = false;
  recordFreshMock.mockReset();
  recordLoginMock.mockReset();
  net.offline = false;
  shell.tauri = false;
  probeMock.mockReset();
  probeMock.mockResolvedValue(true);
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: { writeText },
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
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  releaseInvite();
  Reflect.deleteProperty(window.navigator, "clipboard");
  vi.unstubAllGlobals();
});

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "김도현",
        handle: "dohyeon",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: logoutMock,
    replaceSessionMember: () => undefined,
  };
}

/**
 * 초안은 호출자(AddWorkspaceProvider)가 들고 있다. 같은 모양으로 상태를 들고 선다. `open`은 늘 참이라
 * 닫으려는 시도는 `onOpenChange(false)` 호출로만 보인다.
 */
function Harness({
  onOpenChange,
  initialLink = null,
}: {
  onOpenChange: (open: boolean) => void;
  initialLink?: JoinTarget | null;
}) {
  const [draft, setDraft] = useState<WorkspaceDraft>({ name: "", slug: "" });
  return createElement(AddWorkspaceDialog, {
    open: true,
    onOpenChange,
    draft,
    setDraft,
    initialLink,
  });
}

const onOpenChange = vi.fn();

function mount(locale = korean, initialLink: JoinTarget | null = null, provider = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() =>
    mountedRoot?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          SessionProvider,
          { value: sessionValue() },
          createElement(
            LocaleContext.Provider,
            { value: locale },
            provider
              ? createElement(AddWorkspaceProvider, null, null)
              : createElement(Harness, { onOpenChange, initialLink })
          )
        )
      )
    )
  );
}

/** 대화상자는 포털로 body에 선다. */
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * 스크림을 누른다. 이 Radix 판은 바깥 누름의 해제를 pointerdown이 아니라 이어지는 click까지
 * 미루고(`deferPointerDownOutside`), 누른 자리가 해제 면(스크림)이 아니면 그 상호작용을 다른 곳이
 * 가져간 것으로 보고 해제하지 않는다. 그래서 `body`가 아니라 스크림에 두 이벤트를 모두 보낸다.
 */
function clickScrim() {
  const scrim = document.querySelector('[data-overlay-layer="scrim"]');
  if (!scrim) throw new Error("scrim not found");
  act(() => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      scrim.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
    }
  });
}

/** 첫 화면의 「새 워크스페이스 만들기」 카드를 눌러 폼으로 들어간다. */
async function openCreateForm() {
  await vi.waitFor(() => {
    expect(q("add-workspace-choose-create")).not.toBeNull();
  });
  await act(async () => {
    q("add-workspace-choose-create")?.click();
  });
  await vi.waitFor(() => {
    expect(q("add-workspace-name")).not.toBeNull();
  });
}

async function createThroughTheDialog(locale?: AppLocale) {
  mount(locale);
  await openCreateForm();
  act(() => setInputValue(q("add-workspace-name") as HTMLInputElement, "디자인팀"));
  act(() => setInputValue(q("add-workspace-slug") as HTMLInputElement, "design-team"));
  await act(async () => {
    q("add-workspace-submit")?.click();
  });
  await vi.waitFor(() => {
    expect(q("add-workspace-created")).not.toBeNull();
  });
}

describe("워크스페이스 추가 완료 패널 (#4198)", () => {
  it("shows the created panel in English: name, server and the one-password sign-in guide (X8)", async () => {
    const locale = await createAppLocale({
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["ko-KR"] }),
    }, { applyLang: () => undefined });
    await createThroughTheDialog(locale);

    expect(q("add-workspace-created-notice")?.textContent).toBe(
      "Others join with an invite link. “Sign in” asks for your password once."
    );
    expect(text("add-workspace-enter")).toBe("Sign in");
    expect(text("add-workspace-done")).toBe("Sign in later");
    // 영어 화면에 한글 0(사람이 지은 워크스페이스 이름 「디자인팀」은 빼고 잰다).
    expect(text("add-workspace-dialog").replaceAll("디자인팀", "")).not.toMatch(/[\uAC00-\uD7A3]/);
  });

  it("완료 패널은 영문 이름 · 서버를 보이고, 날 ID · 「로그아웃한 뒤」 안내 · 「레일에 타일이 생겼어요」를 두지 않는다(X8)", async () => {
    await createThroughTheDialog();
    expect(createWorkspaceMock).toHaveBeenCalledWith("design-team", "디자인팀");
    expect(text("add-workspace-created-slug")).toBe("design-team");
    expect(text("add-workspace-created-server")).toBe(window.location.host);
    const dialog = text("add-workspace-dialog");
    expect(dialog).not.toContain(NEW_WS_ID);
    expect(dialog).not.toContain("로그아웃한 뒤");
    expect(dialog).not.toContain("타일이 생겼어요");
    expect(q("add-workspace-created-notice")?.textContent).toBe(
      "다른 사람은 초대 링크로 들어와요. 「들어가기」를 누르면 비밀번호를 한 번 확인해요."
    );
    // 설정 화면의 합쇼체 금지와 같은 문체 규칙: 해요체.
    expect(dialog).not.toMatch(/(습니다|됩니다|십시오)/);
  });

  it("안내는 스크롤 상자 밖 고정 머리에 있고, 초점이 묶음에 들어올 때 이름 다음에 읽힌다", async () => {
    await createThroughTheDialog();
    const group = q("add-workspace-created");
    const notice = q("add-workspace-created-notice");
    const scroller = group?.closest(".overflow-y-auto") ?? null;
    expect(scroller).not.toBeNull();
    expect(scroller?.contains(notice ?? null)).toBe(false);
    expect(group?.getAttribute("aria-describedby")).toBe(notice?.id);
  });

  it("완료 직후 초점이 이름 붙은 완료 묶음으로 간다(눌렀던 만들기 단추는 사라졌다)", async () => {
    await createThroughTheDialog();
    const group = q("add-workspace-created");
    // status(live region)가 아니라 group이다: 36자 ID와 안내가 뜨는 순간 통째로 낭독되지 않는다.
    expect(group?.getAttribute("role")).toBe("group");
    expect(document.activeElement).toBe(group);
    const labelledBy = group?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(labelledBy)?.textContent).toBe("디자인팀 워크스페이스를 만들었어요.");
  });

  it("나가는 길 「닫기」는 스크롤 상자 밖 바닥에 있다(낮은 창에서 내용만 스크롤된다)", async () => {
    await createThroughTheDialog();
    // Esc·바깥 클릭을 막은 분기의 유일한 출구다. 스크롤 상자 안에 있거나 상자가 없으면 패널 높이
    // 상한 아래로 흘러내려 낮은 창(가로 폰 667x375, 브라우저 200%)에서 화면 밖에 걸린다
    // (design-review 2차 B1, 실측). jsdom은 레이아웃을 재지 못하므로 구조로 못 박고, 높이 축의
    // 실측은 capture-4198.mjs의 낮은 창 장면이 진다.
    const group = q("add-workspace-created");
    const done = q("add-workspace-done");
    const scroller = group?.closest(".overflow-y-auto") ?? null;
    expect(scroller).not.toBeNull();
    expect(scroller?.contains(done ?? null)).toBe(false);
    // 공용 DialogFooter(D7 #7492): 출구는 스크롤 상자 밖 바닥에 있고 고정 border-t 대신
    // DialogBody(dialog-scroll-edge)가 넘칠 때만 가려진 쪽 선을 보인다.
    const footer = done?.closest("[data-dialog-footer]") ?? null;
    expect(footer).not.toBeNull();
    expect(footer?.className).not.toContain("border-t");
    expect(q("add-workspace-dialog")?.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
  });

  it("만드는 중에도 Esc와 바깥 클릭으로는 닫히지 않는다", async () => {
    let resolveCreate: (value: unknown) => void = () => undefined;
    createWorkspaceMock.mockReturnValue(
      new Promise((resolve) => {
        resolveCreate = resolve;
      })
    );
    mount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await openCreateForm();
    act(() => setInputValue(q("add-workspace-name") as HTMLInputElement, "디자인팀"));
    act(() => setInputValue(q("add-workspace-slug") as HTMLInputElement, "design-team"));
    await act(async () => {
      q("add-workspace-submit")?.click();
    });
    expect(q("add-workspace-submit")?.getAttribute("aria-busy")).toBe("true");

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    clickScrim();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 응답이 오면 완료 묶음이 선다(요청이 날아가는 동안 닫히지 않았으므로 ID를 받는다).
    await act(async () => {
      resolveCreate({
        schema: "momo.workspace.created.v1",
        workspaceId: NEW_WS_ID,
        slug: "design-team",
        name: "디자인팀",
      });
    });
    await vi.waitFor(() => {
      expect(text("add-workspace-created-slug")).toBe("design-team");
    });
  });

  it("완료 패널이 떠 있는 동안 Esc와 바깥 클릭으로는 닫히지 않고 「닫기」만 닫는다", async () => {
    mount();
    // 라이브러리가 바깥 누름 리스너를 다음 틱에 단다.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 대조군: 폼이 떠 있을 때는 Esc가 닫는다(이 시험대가 닫으려는 시도를 볼 수 있다는 증거).
    // 실제 키 이벤트처럼 cancelable이어야 한다: cancelable이 아니면 `preventDefault()`가 아무것도
    // 막지 못해서 아래 단정이 거짓으로 빨개진다.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    onOpenChange.mockClear();
    // 바깥 누름도 같다. 이 대조군이 없으면 아래 「닫히지 않는다」는 라이브러리가 이 이벤트를 아예
    // 못 듣는 시험대에서도 초록이다.
    clickScrim();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    onOpenChange.mockClear();

    await openCreateForm();
    act(() => setInputValue(q("add-workspace-name") as HTMLInputElement, "디자인팀"));
    act(() => setInputValue(q("add-workspace-slug") as HTMLInputElement, "design-team"));
    await act(async () => {
      q("add-workspace-submit")?.click();
    });
    await vi.waitFor(() => {
      expect(q("add-workspace-created")).not.toBeNull();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 그 ID는 다른 어디에도 없다. 반사적인 Esc·바깥 클릭이 지우지 못한다.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    clickScrim();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(q("add-workspace-created")).not.toBeNull();

    // 나가는 길은 이름 붙은 하나다.
    act(() => q("add-workspace-done")?.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

// =============================================================================
// #5785 (QA 14 1단): 첫 화면은 두 카드다. 만들기 / 이미 있는 곳에 참여.
// =============================================================================

const text = (id: string) => q(id)?.textContent ?? "";
const press = (key: string) =>
  act(() => {
    (document.activeElement as HTMLElement | null)?.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    );
  });

async function waitForRoster() {
  await vi.waitFor(() => expect(fetchRosterMock).toHaveBeenCalled());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openJoin() {
  await vi.waitFor(() => expect(q("add-workspace-choose-join")).not.toBeNull());
  await act(async () => {
    q("add-workspace-choose-join")?.click();
  });
  await vi.waitFor(() => expect(q("add-workspace-join-link")).not.toBeNull());
}

async function submitJoin(value: string) {
  act(() => setInputValue(q("add-workspace-join-link") as HTMLInputElement, value));
  await act(async () => {
    q("add-workspace-join-next")?.click();
  });
}

describe("워크스페이스 추가: 두 카드 (#5785)", () => {
  it("첫 화면은 큰 제목 + 한 줄 설명 아래 길 셋(초대로 참여 · 이미 계정이 있어요 · 새로 만들기)이고, 폼은 아직 없다", async () => {
    mount();
    await waitForRoster();
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("choose");
    expect(text("add-workspace-dialog")).toContain("워크스페이스 추가");
    const cards = Array.from(
      q("add-workspace-choices")?.querySelectorAll<HTMLButtonElement>("button") ?? []
    ).map((card) => card.getAttribute("data-testid"));
    expect(cards).toEqual([
      "add-workspace-choose-join",
      "add-workspace-choose-sign-in",
      "add-workspace-choose-create",
    ]);
    expect(text("add-workspace-choose-join")).toContain("초대로 참여");
    expect(text("add-workspace-choose-sign-in")).toContain("이미 계정이 있어요");
    expect(text("add-workspace-choose-create")).toContain("새 워크스페이스 만들기");
    expect(q("add-workspace-name")).toBeNull();
    // 참여 카드: 이 서버의 초대는 지금 워크스페이스를 두고 창 안에서, 웹의 다른 서버는 새 탭(#5785 r3 L2).
    expect(text("add-workspace-choose-join")).toContain("지금 워크스페이스를 그대로 두고");
    expect(text("add-workspace-choose-join")).toContain("다른 서버는 새 탭에서 열어요");
  });

  it("데스크탑의 참여 카드는 새 탭을 말하지 않는다(로그아웃 뒤 로그인 화면만)", async () => {
    shell.tauri = true;
    mount();
    await waitForRoster();
    expect(text("add-workspace-choose-join")).toContain("로그아웃한 뒤 로그인 화면");
    expect(text("add-workspace-choose-join")).not.toContain("새 탭");
  });

  it("세 카드는 Tab 순서의 단추이고 ↑/↓로 오간다(끝에서 감는다)", async () => {
    mount();
    await waitForRoster();
    const join = q("add-workspace-choose-join")!;
    const signIn = q("add-workspace-choose-sign-in")!;
    const create = q("add-workspace-choose-create")!;
    for (const card of [join, signIn, create]) {
      expect(card.tagName).toBe("BUTTON");
      expect(card.getAttribute("tabindex")).toBeNull();
    }
    act(() => join.focus());
    press("ArrowDown");
    expect(document.activeElement).toBe(signIn);
    press("ArrowDown");
    expect(document.activeElement).toBe(create);
    press("ArrowDown");
    expect(document.activeElement).toBe(join);
    press("ArrowUp");
    expect(document.activeElement).toBe(create);
    // 카드의 접근 이름은 제목이고 설명은 한 문장이다(아이콘·화살표는 읽지 않는다).
    const name = document.getElementById(join.getAttribute("aria-labelledby") ?? "");
    expect(name?.textContent).toBe("초대로 참여");
  });

  it("소유자에게 만들기 카드는 「서버 운영자만」을 말하고 누르면 폼, 초점은 이름 칸", async () => {
    mount();
    await waitForRoster();
    const card = q("add-workspace-choose-create")!;
    expect(card.getAttribute("aria-disabled")).toBeNull();
    expect(card.textContent).toContain("서버 운영자만 만들 수 있어요");
    await act(async () => card.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-name")));
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("create");
    expect(text("add-workspace-submit")).toBe("워크스페이스 만들기");
  });

  it("명부가 멤버로 확정되면 만들기 카드는 「이 계정으로는 만들 수 없어요」이고 폼으로 가지 않는다", async () => {
    fetchRosterMock.mockResolvedValue([selfRow("member")]);
    mount();
    await waitForRoster();
    await vi.waitFor(() =>
      expect(q("add-workspace-choose-create")?.getAttribute("aria-disabled")).toBe("true")
    );
    const card = q("add-workspace-choose-create")!;
    expect(card.textContent).toContain("이 계정으로는 만들 수 없어요");
    // 숨기지 않는다: 이유가 보이고 Tab으로 닿는다.
    expect(card.getAttribute("tabindex")).toBeNull();
    await act(async () => card.click());
    expect(q("add-workspace-name")).toBeNull();
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("choose");
  });

  it("명부를 아직 못 읽었으면 단정하지 않는다(누구에게나 참인 문장, 카드는 열린다)", async () => {
    fetchRosterMock.mockReturnValue(new Promise(() => undefined));
    mount();
    const card = q("add-workspace-choose-create")!;
    expect(card.getAttribute("aria-disabled")).toBeNull();
    expect(card.textContent).toContain("서버 운영자만 만들 수 있어요");
  });

  it("「뒤로」는 첫 화면으로 돌아가 눌렀던 카드에 초점을 놓고, 만들기 초안은 남는다", async () => {
    mount();
    await waitForRoster();
    await openCreateForm();
    act(() => setInputValue(q("add-workspace-name") as HTMLInputElement, "디자인팀"));
    await act(async () => q("add-workspace-back")?.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-choose-create")));
    await openCreateForm();
    expect((q("add-workspace-name") as HTMLInputElement).value).toBe("디자인팀");
  });
});

describe("워크스페이스 추가: 이미 있는 곳에 참여 (#5785)", () => {
  // 서버가 만드는 초대 코드 모양(22자 이상 base64url). 시험용 값이다.
  const INVITE = "Q".repeat(24);
  // 데스크탑 길(확인 → 확인 걸음). 이 서버의 초대만 그 자리에서 넘기고, 다른 서버는 링크를 복사하게 한 뒤 보통의
  // 로그아웃이다. 웹 길은 아래 「웹」 묶음이다.
  beforeEach(() => {
    shell.tauri = true;
  });

  it("빈 칸·읽을 수 없는 글·claim 링크는 그 칸에서 말하고 로그아웃하지 않는다", async () => {
    mount();
    await openJoin();
    expect(document.activeElement).toBe(q("add-workspace-join-link"));

    await submitJoin("");
    expect(text("add-workspace-join-link-error")).toBe("주소나 초대 링크를 넣으세요.");
    await submitJoin("그냥 글자");
    expect(text("add-workspace-join-link-error")).toContain("팀 주소나 초대 링크로 읽을 수 없어요");
    await submitJoin("https://team.example.com/claim/");
    expect(q("add-workspace-join-link-error")).not.toBeNull();
    await submitJoin(`https://team.example.com/claim/${"C".repeat(43)}`);
    expect(text("add-workspace-join-link-error")).toContain("첫 소유자 링크와 재설정 링크");
    expect(q("add-workspace-join-link")?.getAttribute("aria-invalid")).toBe("true");
    expect(logoutMock).not.toHaveBeenCalled();
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join");
  });

  it("다른 서버 주소: 확인 걸음은 넘기지 않고, 로그인 화면이 받는 링크와 「복사」를 준다(초안은 말하지 않는다), 초점은 확인 묶음이다", async () => {
    mount();
    await openJoin();
    await submitJoin("team.example.com");
    await vi.waitFor(() =>
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("confirm")
    );
    const dialog = text("add-workspace-dialog");
    expect(dialog).toContain("로그아웃할까요?");
    expect(dialog).toContain("로그인 화면에서 「바꾸기」를 누르고, 나오는 칸에 이 링크를 붙여 넣어요");
    // 로그아웃 뒤에도 초안이 남는 기존 결함이 고쳐지기 전까지 「지워져요」는 거짓이다(#5785 수리 1회차).
    expect(dialog).not.toContain("초안");
    expect(text("add-workspace-join-paste-link")).toBe("https://team.example.com/");
    // 그 자리 넘김은 없다: 「로그아웃하고 넘어가기」가 서지 않는다.
    expect(q("add-workspace-join-logout")).toBeNull();
    expect(text("add-workspace-join-signout")).toBe("로그아웃");
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-join-confirm")));
    // 확인 걸음은 아직 아무것도 하지 않았다.
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("다른 서버: 「로그아웃」은 주소에 링크를 얹지 않는 보통의 로그아웃이다(로그인 화면은 지금 서버로 선다)", async () => {
    const before = window.location.href;
    mount();
    await openJoin();
    await submitJoin("https://team.example.com");
    await vi.waitFor(() => expect(q("add-workspace-join-signout")).not.toBeNull());
    let hrefAtLogout = "";
    logoutMock.mockImplementation(() => {
      hrefAtLogout = window.location.href;
    });
    await act(async () => q("add-workspace-join-signout")?.click());
    expect(logoutMock).toHaveBeenCalledTimes(1);
    expect(hrefAtLogout).toBe(before);
    expect(parseJoinFromPageUrl(hrefAtLogout)).toBeNull();
  });

  it("다른 서버의 초대 링크: 「복사」가 코드까지 실은 링크를 클립보드에 쓴다", async () => {
    mount();
    await openJoin();
    await submitJoin(`초대 받았어요 https://team.example.com/?code=${INVITE} 여기로`);
    await vi.waitFor(() => expect(q("add-workspace-join-paste-copy")).not.toBeNull());
    const link = `https://team.example.com/#join?code=${INVITE}`;
    expect(text("add-workspace-join-paste-link")).toBe(link);
    await act(async () => q("add-workspace-join-paste-copy")?.click());
    expect(writeText).toHaveBeenCalledWith(link);
    await vi.waitFor(() => expect(text("add-workspace-join-paste-copy")).toBe("복사됨"));
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("이 서버의 초대(코드만 · 이 서버 주소의 링크)는 로그아웃 없이 창 안의 참여 칸으로 간다(주소창에 코드를 얹지 않는다)", async () => {
    const before = window.location.href;
    for (const entry of [INVITE, `${window.location.origin}/?code=${INVITE}`]) {
      logoutMock.mockReset();
      mount();
      await openJoin();
      await submitJoin(entry);
      await vi.waitFor(() =>
        expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join-account")
      );
      await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-email")));
      expect(q("add-workspace-join-logout")).toBeNull();
      expect(q("add-workspace-join-signout")).toBeNull();
      expect(text("add-workspace-dialog")).not.toContain("로그아웃하고 넘어갈까요?");
      expect(text("add-workspace-dialog")).toContain("지금 워크스페이스는 로그인한 채로 그대로 있어요.");
      expect(logoutMock).not.toHaveBeenCalled();
      expect(addAccountByInviteMock).not.toHaveBeenCalled();
      expect(window.location.href).toBe(before);
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
      mountedHost = null;
    }
  });

  it("지금 붙어 있는 서버의 주소(초대 코드 없이)는 로그아웃하지 않고 「이미 이 서버에 있어요」를 말한다", async () => {
    mount();
    await openJoin();
    // 끝 슬래시·대문자가 달라도 같은 서버다.
    await submitJoin(`${window.location.origin.toUpperCase()}/`);
    expect(text("add-workspace-join-link-error")).toContain("이미 이 서버에 있어요");
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join");
    expect(probeMock).not.toHaveBeenCalled();
    expect(logoutMock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(q("add-workspace-join-link"));
  });

  it("닿지 않는 주소는 확인 걸음에 가지 않고 로그아웃하지 않는다(사유를 그 칸에서 말한다)", async () => {
    probeMock.mockResolvedValue(false);
    mount();
    await openJoin();
    await submitJoin("tema.exmaple.com");
    await vi.waitFor(() =>
      expect(text("add-workspace-join-link-error")).toContain("tema.exmaple.com에 닿지 않아서 로그아웃하지 않았어요")
    );
    expect(probeMock).toHaveBeenCalledWith("https://tema.exmaple.com");
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join");
    expect(logoutMock).not.toHaveBeenCalled();
    // 다시 시도할 수 있다: 「계속」이 풀려 있다.
    expect(q("add-workspace-join-next")?.hasAttribute("disabled")).toBe(false);
  });

  it("확인하는 동안 「계속」은 한 번만 받고 「확인하는 중」을 말한다", async () => {
    let answer: (ok: boolean) => void = () => undefined;
    probeMock.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    mount();
    await openJoin();
    await submitJoin("team.example.com");
    expect(q("add-workspace-join-next")?.textContent).toBe("확인 중");
    expect(q("add-workspace-join-next")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => q("add-workspace-join-next")?.click());
    expect(probeMock).toHaveBeenCalledTimes(1);
    await act(async () => answer(true));
    await vi.waitFor(() =>
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("confirm")
    );
  });

  it("확인하는 중에 「뒤로」를 누르면 늦게 온 답이 걸음을 바꾸지 않는다", async () => {
    let answer: (ok: boolean) => void = () => undefined;
    probeMock.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    mount();
    await openJoin();
    await submitJoin("team.example.com");
    await act(async () => q("add-workspace-back")?.click());
    await vi.waitFor(() =>
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("choose")
    );
    await act(async () => answer(true));
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("choose");
  });

  it("확인 걸음의 「뒤로」는 칸으로 돌아가고 로그아웃하지 않는다", async () => {
    mount();
    await openJoin();
    await submitJoin("team.example.com");
    await vi.waitFor(() => expect(q("add-workspace-confirm-back")).not.toBeNull());
    await act(async () => q("add-workspace-confirm-back")?.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-join-link")));
    expect((q("add-workspace-join-link") as HTMLInputElement).value).toBe("team.example.com");
    expect(logoutMock).not.toHaveBeenCalled();
  });
});

describe("워크스페이스 추가: 웹에서 다른 서버로 참여 (#5785 수리 2회차)", () => {
  const INVITE = "Q".repeat(24);
  beforeEach(() => {
    shell.tauri = false;
  });

  it("다른 서버 주소: 확인도 로그아웃도 없이 새 탭으로 그 주소를 연다(「닿지 않아서」 0)", async () => {
    mount();
    await openJoin();
    await submitJoin("https://team.example.com");
    await vi.waitFor(() =>
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("confirm")
    );
    expect(probeMock).not.toHaveBeenCalled();
    expect(logoutMock).not.toHaveBeenCalled();
    const open = q("add-workspace-join-open") as HTMLAnchorElement;
    expect(open.getAttribute("href")).toBe("https://team.example.com/");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(q("add-workspace-join-logout")).toBeNull();
    const dialog = text("add-workspace-dialog");
    expect(dialog).toContain("새 탭에서 열까요?");
    expect(dialog).toContain("지금 워크스페이스는 그대로 있어요");
    expect(dialog).not.toContain("닿지 않아서");
    expect(text("add-workspace-join-target")).toBe("team.example.com의 로그인 화면을 새 탭에서 열어요.");
  });

  it("초대 링크: 그 서버의 주소에 초대 코드를 실어 연다", async () => {
    mount();
    await openJoin();
    await submitJoin(`https://team.example.com/?code=${INVITE}`);
    await vi.waitFor(() => expect(q("add-workspace-join-open")).not.toBeNull());
    const url = new URL(q("add-workspace-join-open")!.getAttribute("href")!);
    expect(url.origin).toBe("https://team.example.com");
    expect(url.search).toBe("");
    expect(parseJoinFromPageUrl(url.href)?.inviteCode).toBe(INVITE);
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("「새 탭에서 열기」를 누르면 창이 닫히고 로그아웃은 없다", async () => {
    mount();
    await openJoin();
    await submitJoin("https://team.example.com");
    await vi.waitFor(() => expect(q("add-workspace-join-open")).not.toBeNull());
    const open = q("add-workspace-join-open") as HTMLAnchorElement;
    open.addEventListener("click", (event) => event.preventDefault());
    await act(async () => open.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("javascript:·data:·ftp: 주소는 확인 걸음에 가지 않는다", async () => {
    mount();
    await openJoin();
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://team.example.com"]) {
      await submitJoin(bad);
      expect(q("add-workspace-join-open")).toBeNull();
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join");
      expect(q("add-workspace-join-link-error")).not.toBeNull();
    }
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("지금 서버의 주소는 웹에서도 「이미 이 서버에 있어요」다", async () => {
    mount();
    await openJoin();
    await submitJoin(window.location.origin);
    expect(text("add-workspace-join-link-error")).toContain("이미 이 서버에 있어요");
    expect(q("add-workspace-join-open")).toBeNull();
  });
});


// =============================================================================
// #6849 (ADR-0227 D8 · I-8 · I-9 · O-3): 로그아웃 없이 더하기 — 이미 계정이 있어요 · 들어가기 · 창 안의 참여 ·
// 아홉 칸 · 받은 링크의 확인 걸음.
// =============================================================================

function type(id: string, value: string) {
  act(() => setInputValue(q(id) as HTMLInputElement, value));
}

async function submitAccount() {
  await act(async () => {
    q("add-workspace-account-submit")?.click();
  });
}

async function openSignIn() {
  await vi.waitFor(() => expect(q("add-workspace-choose-sign-in")).not.toBeNull());
  await act(async () => {
    q("add-workspace-choose-sign-in")?.click();
  });
  await vi.waitFor(() => expect(q("add-workspace-sign-in-workspace")).not.toBeNull());
}

describe("#6849 이미 계정이 있어요: 창 안에서 로그인해 더한다", () => {
  it("장이 바뀌면 초점이 첫 칸(워크스페이스)으로, 서버 주소는 칸이 아니라 지금 서버로 고정이다", async () => {
    mount();
    await openSignIn();
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-sign-in-workspace")));
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("sign-in");
    const inputs = Array.from(q("add-workspace-account-form")?.querySelectorAll("input") ?? []).map((i) => i.name);
    expect(inputs).toEqual(["workspace", "email", "password"]);
    expect(text("add-workspace-dialog")).toContain(window.location.host + " · 지금 워크스페이스는 로그인한 채로 그대로 있어요.");
  });

  it("빈 이메일 · 빈 비밀번호는 그 칸에서 말하고 더하지 않는다", async () => {
    mount();
    await openSignIn();
    await submitAccount();
    expect(text("add-workspace-email-error")).toBe("이메일을 넣으세요.");
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-email")));
    type("add-workspace-email", "dohyeon@example.test");
    await submitAccount();
    expect(text("add-workspace-password-error")).toBe("비밀번호를 넣으세요.");
    expect(addAccountMock).not.toHaveBeenCalled();
  });

  it("이름 · 이메일 · 비밀번호를 그대로 더하기로 보내고(서버는 싣지 않음), 성공하면 창이 닫힌다", async () => {
    mount();
    await openSignIn();
    type("add-workspace-sign-in-workspace", " design-team ");
    type("add-workspace-email", "dohyeon@example.test");
    type("add-workspace-password", "pw-1");
    await submitAccount();
    expect(addAccountMock).toHaveBeenCalledTimes(1);
    expect(addAccountMock).toHaveBeenCalledWith({
      email: "dohyeon@example.test",
      password: "pw-1",
      workspace: "design-team",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("틀린 비밀번호(401): 창 안에서 까닭을 말하고 비밀번호를 비우며 닫히지 않는다", async () => {
    addAccountMock.mockRejectedValue(new ApiError(401, "invalid credentials"));
    mount();
    await openSignIn();
    type("add-workspace-email", "dohyeon@example.test");
    type("add-workspace-password", "wrong");
    await submitAccount();
    await vi.waitFor(() =>
      expect(text("add-workspace-account-error")).toBe("이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.")
    );
    expect((q("add-workspace-password") as HTMLInputElement).value).toBe("");
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-password")));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("sign-in");
  });

  it("시도 제한(429) · 서버 응답 없음은 그 까닭을 말하고, 응답 없음은 비밀번호를 지우지 않는다", async () => {
    addAccountMock.mockRejectedValueOnce(new ApiError(429, "too many"));
    addAccountMock.mockRejectedValueOnce(new NetworkError("unreachable", 15_000));
    mount();
    await openSignIn();
    type("add-workspace-email", "dohyeon@example.test");
    type("add-workspace-password", "pw");
    await submitAccount();
    await vi.waitFor(() => expect(text("add-workspace-account-error")).toBe("시도가 너무 많아요. 잠시 뒤에 다시 해 보세요."));
    await submitAccount();
    await vi.waitFor(() => expect(text("add-workspace-account-error")).not.toContain("시도가 너무 많아요"));
    expect(text("add-workspace-account-error")).not.toBe("");
    expect((q("add-workspace-password") as HTMLInputElement).value).toBe("pw");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("오프라인이면 까닭을 말하고 더하기 단추가 잠긴다", async () => {
    net.offline = true;
    mount();
    await openSignIn();
    expect(q("add-workspace-account-offline")).not.toBeNull();
    expect(q("add-workspace-account-submit")?.hasAttribute("disabled")).toBe(true);
    type("add-workspace-email", "dohyeon@example.test");
    type("add-workspace-password", "pw");
    await submitAccount();
    expect(addAccountMock).not.toHaveBeenCalled();
  });

  it("칸이 다 찼다는 답 · 지금 보고 있는 그 계정이라는 답", async () => {
    addAccountMock.mockResolvedValueOnce({ kind: "full" });
    mount();
    await openSignIn();
    type("add-workspace-email", "dohyeon@example.test");
    type("add-workspace-password", "pw");
    await submitAccount();
    await vi.waitFor(() =>
      expect(text("add-workspace-account-error")).toBe("이 기기에는 최대 9개의 워크스페이스만 로그인할 수 있어요.")
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    // 지금 칸(1)과 같은 계정이면 늘지도 바뀌지도 않고 창만 닫힌다.
    addAccountMock.mockResolvedValueOnce({ kind: "existing", slot: 1 });
    type("add-workspace-password", "pw");
    await submitAccount();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("#6849 새로 만들기 → 「들어가기」: 채운 로그인 한 장, 비밀번호는 한 번", () => {
  it("서버 · 영문 이름 · 이메일은 채운 줄이고 비밀번호 칸만 비어 초점을 받는다. 보내는 워크스페이스는 받은 ID 그대로다", async () => {
    await createThroughTheDialog();
    await act(async () => {
      q("add-workspace-enter")?.click();
    });
    await vi.waitFor(() => expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("enter"));
    expect(text("add-workspace-dialog")).toContain("디자인팀에 들어가기");
    expect(text("add-workspace-enter-slug")).toBe("design-team");
    expect(text("add-workspace-enter-server")).toBe(window.location.host);
    expect(text("add-workspace-enter-email")).toBe("dohyeon@example.test");
    // 채워 둔 값에 비밀번호는 0: 칸은 비어 있고 다른 입력 칸은 없다.
    const inputs = Array.from(q("add-workspace-account-form")?.querySelectorAll("input") ?? []);
    expect(inputs.map((i) => i.name)).toEqual(["password"]);
    expect((inputs[0] as HTMLInputElement).value).toBe("");
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-password")));
    expect(document.getElementById("add-workspace-password-hint")?.textContent).toContain("같은 비밀번호로 만들어졌어요");
    expect(addAccountMock).not.toHaveBeenCalled();

    type("add-workspace-password", "pw-same");
    await submitAccount();
    expect(addAccountMock).toHaveBeenCalledWith({
      email: "dohyeon@example.test",
      password: "pw-same",
      workspace: NEW_WS_ID,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("명부에 이메일이 없으면 이메일은 빈 칸으로 서고 그 칸이 초점을 받는다", async () => {
    fetchRosterMock.mockResolvedValue([{ ...selfRow("owner"), email: undefined }]);
    await createThroughTheDialog();
    await waitForRoster();
    await act(async () => {
      q("add-workspace-enter")?.click();
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-email")));
    expect((q("add-workspace-email") as HTMLInputElement).value).toBe("");
  });

  it("「뒤로」는 완료 패널로 돌아가고 입력한 비밀번호를 남기지 않는다", async () => {
    await createThroughTheDialog();
    await act(async () => {
      q("add-workspace-enter")?.click();
    });
    type("add-workspace-password", "secret");
    await act(async () => {
      q("add-workspace-account-back")?.click();
    });
    expect(q("add-workspace-created")).not.toBeNull();
    await act(async () => {
      q("add-workspace-enter")?.click();
    });
    expect((q("add-workspace-password") as HTMLInputElement).value).toBe("");
  });
});

describe("#6849 초대로 참여: 이 서버의 초대는 창 안에서 참여까지", () => {
  const INVITE = "Q".repeat(24);

  it("로그인한 채 참여해도 미리 본 회사에 답해요", async () => {
    const company = { key: "company:openai", noticeVersion: 4 };
    previewJoin.mockResolvedValue([{ ...company, label: "OpenAI" }]);
    mount();
    await openJoin();
    await submitJoin(INVITE);
    await act(async () => { await vi.waitFor(() => expect(previewJoin).toHaveBeenCalledTimes(1)); });
    const toggle = q("consent-join")!.querySelector<HTMLElement>('[role="switch"]')!;
    act(() => toggle.click());
    type("add-workspace-email", "new@example.test");
    type("add-workspace-password", "pw-new-1");
    await submitAccount();
    expect(addAccountByInviteMock).toHaveBeenCalledWith(expect.objectContaining({
      code: INVITE, aiConsents: { locale: "ko-KR", choices: [{ ...company, allowed: true }] },
    }));
  });

  it("이메일 · 비밀번호 · 팀에서 보일 이름으로 초대를 쓴다(서버는 싣지 않음), 로그아웃 0", async () => {
    mount();
    await openJoin();
    await submitJoin(INVITE);
    await vi.waitFor(() => expect(q("add-workspace-email")).not.toBeNull());
    type("add-workspace-email", "new@example.test");
    type("add-workspace-password", "pw-new-1");
    type("add-workspace-display-name", "새사람");
    await submitAccount();
    expect(addAccountByInviteMock).toHaveBeenCalledWith({
      code: INVITE,
      email: "new@example.test",
      password: "pw-new-1",
      displayName: "새사람",
    });
    expect(addAccountMock).not.toHaveBeenCalled();
    expect(logoutMock).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("이미 쓴 초대(409)는 창 안에서 까닭을 말한다", async () => {
    addAccountByInviteMock.mockRejectedValue(new ApiError(409, "invite already redeemed"));
    mount();
    await openJoin();
    await submitJoin(INVITE);
    await vi.waitFor(() => expect(q("add-workspace-email")).not.toBeNull());
    type("add-workspace-email", "new@example.test");
    type("add-workspace-password", "pw-new-1");
    await submitAccount();
    await vi.waitFor(() =>
      expect(text("add-workspace-account-error")).toBe("이미 이 초대로 가입한 계정이에요. 로그인하세요.")
    );
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("#6849 아홉 칸이 다 찼을 때", () => {
  it("「이미 계정이 있어요」는 숨기지 않고 까닭과 함께 잠기며 눌러도 가지 않는다(만들기는 칸을 쓰지 않는다)", async () => {
    slots.full = true;
    mount();
    await waitForRoster();
    expect(text("add-workspace-full")).toBe("이 기기에는 최대 9개의 워크스페이스만 로그인할 수 있어요.");
    for (const id of ["add-workspace-choose-sign-in"]) {
      const card = q(id)!;
      expect(card.getAttribute("aria-disabled")).toBe("true");
      expect(card.getAttribute("tabindex")).toBeNull();
      expect(card.textContent).toContain("최대 9개");
      await act(async () => card.click());
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("choose");
    }
    expect(q("add-workspace-choose-create")?.getAttribute("aria-disabled")).toBeNull();
    expect(addAccountMock).not.toHaveBeenCalled();
  });
});

describe("#6849 로그인한 채 받은 참여 링크: 확인 장부터, 저절로 더하거나 바꾸지 않는다(I-9)", () => {
  const INVITE = "Q".repeat(24);

  it("이 서버의 초대 링크: 확인 장이 서고 초점은 묶음, 「계속」 전에는 더하기 · 로그아웃 0", async () => {
    mount(korean, { kind: "invite", serverUrl: "", inviteCode: INVITE });
    await vi.waitFor(() => expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("link"));
    await vi.waitFor(() => expect(document.activeElement).toBe(q("add-workspace-link-confirm")));
    expect(text("add-workspace-dialog")).toContain("이 워크스페이스에 참여할까요?");
    expect(text("add-workspace-link-target")).toBe(window.location.host + " 서버의 초대 링크예요.");
    // Enter 한 번(초점 묶음)도, 시간이 흘러도 아무 일이 없다.
    press("Enter");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(addAccountMock).not.toHaveBeenCalled();
    expect(addAccountByInviteMock).not.toHaveBeenCalled();
    expect(logoutMock).not.toHaveBeenCalled();
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("link");

    const pressed = q("add-workspace-link-continue")!;
    await act(async () => pressed.click());
    await vi.waitFor(() => expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join-account"));
    // 누른 단추가 그 자리에서 다음 장의 제출 단추로 바뀌면 브라우저가 그 누름으로 빈 폼까지 보낸다(#8126). 장마다 제 단추다.
    expect([pressed.isConnected, q("add-workspace-account-submit")!.isConnected]).toEqual([false, true]);
    expect(addAccountByInviteMock).not.toHaveBeenCalled();
    // 뒤로는 확인 장으로.
    await act(async () => {
      q("add-workspace-account-back")?.click();
    });
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("link");
  });

  it("「취소」는 창을 닫을 뿐 아무것도 하지 않는다", async () => {
    mount(korean, { kind: "invite", serverUrl: "", inviteCode: INVITE });
    await vi.waitFor(() => expect(q("add-workspace-link-cancel")).not.toBeNull());
    await act(async () => {
      q("add-workspace-link-cancel")?.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(addAccountByInviteMock).not.toHaveBeenCalled();
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("다른 서버의 링크는 「계속」 뒤 지금 동작 그대로(웹은 새 탭 확인)", async () => {
    mount(korean, { kind: "invite", serverUrl: "https://team.example.com", inviteCode: INVITE });
    await vi.waitFor(() => expect(q("add-workspace-link-continue")).not.toBeNull());
    expect(text("add-workspace-link-target")).toBe("team.example.com 서버의 초대 링크예요.");
    await act(async () => {
      q("add-workspace-link-continue")?.click();
    });
    await vi.waitFor(() => expect(q("add-workspace-join-open")).not.toBeNull());
    expect(parseJoinFromPageUrl(q("add-workspace-join-open")!.getAttribute("href")!)?.inviteCode).toBe(INVITE);
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("셸에 든 공급자: 페이지 주소의 초대 코드는 확인 장으로 열리고, 주소창에서 지워지며, 더하기는 0이다", async () => {
    const before = window.location.href;
    window.history.replaceState(null, "", "/?code=" + INVITE + "#/");
    try {
      mount(korean, null, true);
      await vi.waitFor(() => expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("link"));
      expect(window.location.href).not.toContain(INVITE);
      expect(addAccountMock).not.toHaveBeenCalled();
      expect(addAccountByInviteMock).not.toHaveBeenCalled();
      expect(logoutMock).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", before);
    }
  });

  it("셸에 든 공급자: 참여 링크가 없으면 창은 열리지 않는다", async () => {
    mount(korean, null, true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(q("add-workspace-dialog")).toBeNull();
  });
});

// ADR-0243 D9 · I-10 · 받아들임 10의 로그인한 채. 로그인 전은 `ConnectPage.test.tsx`, 진짜 새로 고침과 라우터는
// `heldInvite.browser.test.ts`가 본다.
interface Settle {
  answer: (result: unknown) => void;
  refuse: (cause: unknown) => void;
}

describe("로그인한 채 받은 초대를 이 탭이 들고 있다가, 창이 놓으면 지운다", () => {
  const INVITE = "Q".repeat(24);
  const left = () => JSON.stringify([{ ...sessionStorage }, { ...localStorage }, window.location.href]);
  const step = () => q("add-workspace-dialog")?.getAttribute("data-step") ?? null;
  const leaveShell = () => {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    mountedHost?.remove();
  };
  const reload = async () => {
    leaveShell();
    mount(korean, null, true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const ARRIVALS: [string, () => Promise<void> | void][] = [
    ["새로 연 주소", () => {
      window.history.replaceState(null, "", "/#join?code=" + INVITE);
      mount(korean, null, true);
    }],
    ["열려 있던 탭에서 # 뒤만", async () => {
      mount(korean, null, true);
      await act(async () => {
        window.location.hash = "join?code=" + INVITE;
        await vi.waitFor(() => expect(window.location.href).not.toContain(INVITE));
      });
    }],
  ];
  const fillAccount = async () => {
    await act(async () => q("add-workspace-link-continue")?.click());
    await vi.waitFor(() => expect(step()).toBe("join-account"));
    type("add-workspace-email", "new@example.test");
    type("add-workspace-password", "pw-new-1");
  };

  afterEach(() => window.history.replaceState(null, "", "/"));

  describe.each(ARRIVALS)("%s", (_, arrive) => {
    it("같은 페이지에서 화면을 다시 세우면 확인 장이다. 「취소」하면 0이고 다시 묻지 않는다", async () => {
      await arrive();
      await vi.waitFor(() => expect(step()).toBe("link"));
      expect(window.location.href).not.toContain(INVITE);
      await reload();
      expect(step()).toBe("link");
      expect(addAccountByInviteMock).not.toHaveBeenCalled();
      await act(async () => q("add-workspace-link-cancel")?.click());
      expect(left()).not.toContain(INVITE);
      await reload();
      expect(step()).toBeNull();
    });

    it("참여하면 0이다. 셸이 먼저 내려가도 그렇다", async () => {
      let answer = (_: unknown) => {};
      addAccountByInviteMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      await arrive();
      await vi.waitFor(() => expect(step()).toBe("link"));
      await fillAccount();
      await submitAccount();
      expect(addAccountByInviteMock).toHaveBeenCalledWith(expect.objectContaining({ code: INVITE }));
      expect(pageInvite()?.inviteCode).toBe(INVITE);
      expect(left()).not.toContain(INVITE);
      leaveShell();
      await act(async () => answer({ kind: "added", slot: 2 }));
      expect(left()).not.toContain(INVITE);
      await reload();
      expect(step()).toBeNull();
    });

    it("그 사이 끝난 초대: 그렇게 말하고, 채운 칸은 두고, 0이다", async () => {
      addAccountByInviteMock.mockRejectedValue(new ApiError(410, "invite code is revoked"));
      await arrive();
      await vi.waitFor(() => expect(step()).toBe("link"));
      await fillAccount();
      await submitAccount();
      await vi.waitFor(() => expect(q("add-workspace-account-error")).not.toBeNull());
      expect(text("add-workspace-account-error")).toBe(
        "이 초대는 지금 쓸 수 없어요.회수된 초대예요. 워크스페이스 관리자에게 새 초대 링크를 요청하세요."
      );
      expect((q("add-workspace-email") as HTMLInputElement).value).toBe("new@example.test");
      expect((q("add-workspace-password") as HTMLInputElement).value).toBe("pw-new-1");
      expect(step()).toBe("join-account");
      expect(left()).not.toContain(INVITE);
    });
  });

  it("서버는 받았는데 이 기기에 둘 자리가 없는 참여(같은 워크스페이스의 다른 계정)도 쓴 초대다: 0이다", async () => {
    addAccountByInviteMock.mockResolvedValue({ kind: "replace-needs-confirmation", slot: 1 });
    await ARRIVALS[0]?.[1]();
    await vi.waitFor(() => expect(step()).toBe("link"));
    await fillAccount();
    await submitAccount();
    await vi.waitFor(() => expect(text("add-workspace-account-error")).toContain("다른 계정으로 이미 로그인돼 있어요"));
    expect(left()).not.toContain(INVITE);
  });

  it.each([
    ["참여가 되어도", (settle: Settle) => settle.answer({ kind: "added", slot: 2 })],
    ["끝난 초대라고 해도", (settle: Settle) => settle.refuse(new ApiError(410, "invite code is revoked"))],
  ])("답을 기다리는 사이 온 다른 초대는, 먼저 보낸 것이 %s 남는다", async (_, end) => {
    const second = "R".repeat(24);
    const settle = {} as Settle;
    addAccountByInviteMock.mockReturnValue(new Promise((answer, refuse) => Object.assign(settle, { answer, refuse })));
    await ARRIVALS[0]?.[1]();
    await vi.waitFor(() => expect(step()).toBe("link"));
    await fillAccount();
    await submitAccount();
    await act(async () => {
      window.location.hash = "join?code=" + second;
      await vi.waitFor(() => expect(window.location.href).not.toContain(second));
    });
    expect(step()).toBe("link");
    await act(async () => end(settle));
    expect(left()).not.toContain(INVITE);
    expect(pageInvite()?.inviteCode).toBe(second);
    await reload();
    expect(step()).toBe("link");
  });

  it("아직 들어가지 못했으면(칸이 다 찼다는 답) 놓지 않는다", async () => {
    addAccountByInviteMock.mockResolvedValue({ kind: "full" });
    await ARRIVALS[0]?.[1]();
    await vi.waitFor(() => expect(step()).toBe("link"));
    await fillAccount();
    await submitAccount();
    await vi.waitFor(() => expect(text("add-workspace-account-error")).toContain("최대 9개"));
    expect(text("add-workspace-account-error")).not.toContain("쓸 수 없어요");
    expect(pageInvite()?.inviteCode).toBe(INVITE);
    expect(left()).not.toContain(INVITE);
  });
});

// #6874: 아홉 칸일 때 「초대로 참여」는 열려 있고, 창 안에서 더한 계정은 로그인 화면과 같은 첫 실행 표지를 받는다.
const ADDED_MEMBER = "019FA000-2222-7333-8444-000000000909";
const addedSession = (createdMember?: boolean) => ({
  ...sessionValue().session,
  member: { ...sessionValue().session.member, id: ADDED_MEMBER, workspaceId: NEW_WS_ID },
  ...(createdMember === undefined ? {} : { createdMember }),
});
/** 진짜 더하기처럼: 칸을 바꾼 뒤 채택 알림을 내고 「더함」으로 답한다. */
const addsSlot = (session: unknown) => () => {
  for (const listener of [...addedListeners]) listener({ slot: 2, memberId: ADDED_MEMBER, session });
  return Promise.resolve({ kind: "added", slot: 2 });
};
async function joinWithInvite(code: string) {
  mount();
  await openJoin();
  await submitJoin(code);
  await vi.waitFor(() => expect(q("add-workspace-email")).not.toBeNull());
  type("add-workspace-email", "new@example.test");
  type("add-workspace-password", "pw-new-1");
  await submitAccount();
}

describe("#6874 아홉 칸: 「초대로 참여」는 열리고, 칸을 쓰는 이 서버의 초대만 보내기 전에 멈춘다", () => {
  const INVITE = "Q".repeat(24);

  it("카드는 잠기지 않고, 다른 서버의 초대는 옛 길(웹은 새 탭)이 그대로 열린다", async () => {
    slots.full = true;
    mount();
    await waitForRoster();
    expect(q("add-workspace-choose-join")?.getAttribute("aria-disabled")).toBeNull();
    expect(text("add-workspace-choose-join")).not.toContain("최대 9개");
    await openJoin();
    await submitJoin(`https://team.example.com/?code=${INVITE}`);
    await vi.waitFor(() => expect(q("add-workspace-join-open")).not.toBeNull());
    expect(parseJoinFromPageUrl(q("add-workspace-join-open")!.getAttribute("href")!)?.inviteCode).toBe(INVITE);
  });

  it("이 서버의 초대: 요청 0건으로 그 칸에서 멈추고 까닭을 말한다", async () => {
    slots.full = true;
    mount();
    await openJoin();
    await submitJoin(INVITE);
    await vi.waitFor(() => expect(text("add-workspace-join-link-error")).toContain("최대 9개"));
    expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join");
    expect(addAccountByInviteMock).not.toHaveBeenCalled();
    expect(probeMock).not.toHaveBeenCalled();
    expect(logoutMock).not.toHaveBeenCalled();
  });
});

describe("#6874 창 안에서 더한 계정의 첫 실행 표지", () => {
  const INVITE = "Q".repeat(24);

  it.each([
    ["초대가 새 멤버를 만들었으면 참여와 같은 표지", true, recordFreshMock, recordLoginMock],
    ["초대로 이미 있던 멤버면 로그인과 같은 판정", false, recordLoginMock, recordFreshMock],
  ])("%s를 한 번 찍는다", async (_name, created, called, notCalled) => {
    const session = addedSession(created);
    addAccountByInviteMock.mockImplementation(addsSlot(session));
    await joinWithInvite(INVITE);
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(called).toHaveBeenCalledTimes(1);
    expect(called).toHaveBeenCalledWith(session);
    expect(notCalled).not.toHaveBeenCalled();
  });

  it("「이미 계정이 있어요」로 더했으면 로그인과 같은 판정이다", async () => {
    const session = addedSession();
    addAccountMock.mockImplementation(addsSlot(session));
    mount();
    await openSignIn();
    type("add-workspace-email", "dohyeon@example.test");
    type("add-workspace-password", "pw-1");
    await submitAccount();
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(recordLoginMock).toHaveBeenCalledTimes(1);
    expect(recordLoginMock).toHaveBeenCalledWith(session);
    expect(recordFreshMock).not.toHaveBeenCalled();
  });

  it("실패 · 칸 없음이면 표지 0이고, 끝난 뒤 늦게 온 알림도 찍지 않는다", async () => {
    addAccountByInviteMock.mockRejectedValueOnce(new ApiError(409, "invite already redeemed"));
    await joinWithInvite(INVITE);
    await vi.waitFor(() => expect(text("add-workspace-account-error")).not.toBe(""));
    addAccountByInviteMock.mockResolvedValueOnce({ kind: "full" });
    await submitAccount();
    await vi.waitFor(() => expect(text("add-workspace-account-error")).toContain("최대 9개"));
    for (const listener of [...addedListeners]) listener({ slot: 3, memberId: ADDED_MEMBER, session: addedSession(true) });
    expect(recordFreshMock).not.toHaveBeenCalled();
    expect(recordLoginMock).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("#7492 워크스페이스 추가 창 공용 부품과 D7 정적 가드", () => {
  function assertDialogChrome(
    expectedStep: string,
    expectedFooterTestIds: readonly string[]
  ) {
    const dialog = q("add-workspace-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("data-step")).toBe(expectedStep);
    const header = dialog?.querySelector("[data-dialog-header]") ?? null;
    const body = dialog?.querySelector("[data-dialog-body]") ?? null;
    const footer = dialog?.querySelector("[data-dialog-footer]") ?? null;
    expect(header).not.toBeNull();
    expect(body).not.toBeNull();
    expect(footer).not.toBeNull();
    // 기존 ChoiceCard 정체 타일과 중복해 머리에 타일을 그리지 않는다.
    expect(header?.querySelector("[data-dialog-header-tile]")).toBeNull();
    expect(header?.querySelector("[data-dialog-close]")).toBeNull();
    expect(header?.className).not.toContain("border-b");
    expect(footer?.className).not.toContain("border-t");
    expect(body?.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);

    const footerControls = Array.from(
      footer?.querySelectorAll<HTMLElement>("button, a[href]") ?? []
    );
    expect(footerControls.map((control) => control.getAttribute("data-testid"))).toEqual(
      expectedFooterTestIds
    );
    for (const testId of expectedFooterTestIds) {
      const control = q(testId);
      expect(control, `${expectedStep}: ${testId} missing`).not.toBeNull();
      expect(footer?.contains(control), `${expectedStep}: ${testId} in footer`).toBe(true);
      expect(body?.contains(control), `${expectedStep}: ${testId} outside body`).toBe(false);
      expect((control as HTMLElement).hidden, `${expectedStep}: ${testId} not hidden`).toBe(false);
      expect(control?.getAttribute("aria-hidden"), `${expectedStep}: ${testId} aria-hidden`).not.toBe("true");
      expect(control?.textContent?.trim().length ?? 0, `${expectedStep}: ${testId} label`).toBeGreaterThan(0);
    }
  }

  it("단계 7곳 모두 공용 머리·몸·발을 쓰고 고정 선 0곳 · 중복 정체 타일 0곳이며 모든 발 단추가 발 안에 선다", async () => {
    // 1) choose — 발에는 취소 1개, 선택 카드 3개는 몸 안에 선다.
    mount();
    assertDialogChrome("choose", ["add-workspace-cancel"]);
    const body = q("add-workspace-dialog")?.querySelector("[data-dialog-body]") ?? null;
    for (const choiceId of [
      "add-workspace-choose-join",
      "add-workspace-choose-sign-in",
      "add-workspace-choose-create",
    ]) {
      expect(body?.contains(q(choiceId)), choiceId).toBe(true);
    }

    // 2) join — 이전 + 계속 두 단추 모두 발 안에 선다.
    await act(async () => q("add-workspace-choose-join")?.click());
    assertDialogChrome("join", ["add-workspace-back", "add-workspace-join-next"]);

    // 3) confirm (웹, 다른 서버 초대 링크) — 뒤로 + 새 탭에서 열기 링크 단추 모두 발 안에 선다.
    type("add-workspace-join-link", "https://other.example.test/join/ABCDEFGHIJKLMNOPQRSTUVWX");
    await act(async () => q("add-workspace-join-next")?.click());
    await vi.waitFor(() => expect(q("add-workspace-join-confirm")).not.toBeNull());
    assertDialogChrome("confirm", ["add-workspace-confirm-back", "add-workspace-join-open"]);

    // 4) join-account (같은 서버 초대 코드) — 뒤로 + 참여하기 두 단추 모두 발 안에 선다.
    await act(async () => q("add-workspace-confirm-back")?.click());
    type("add-workspace-join-link", "ABCDEFGHIJKLMNOPQRSTUVWX");
    await act(async () => q("add-workspace-join-next")?.click());
    await vi.waitFor(() =>
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("join-account")
    );
    assertDialogChrome("join-account", [
      "add-workspace-account-back",
      "add-workspace-account-submit",
    ]);

    // 5) sign-in (account step) — 뒤로 + 로그인 두 단추 모두 발 안에 선다.
    await act(async () => q("add-workspace-account-back")?.click());
    await act(async () => q("add-workspace-back")?.click());
    await act(async () => q("add-workspace-choose-sign-in")?.click());
    assertDialogChrome("sign-in", [
      "add-workspace-account-back",
      "add-workspace-account-submit",
    ]);

    // 6) create -> created -> enter — 각 단계의 모든 발 단추가 발 안에 선다.
    await act(async () => q("add-workspace-account-back")?.click());
    await act(async () => q("add-workspace-choose-create")?.click());
    assertDialogChrome("create", ["add-workspace-back", "add-workspace-submit"]);

    createWorkspaceMock.mockResolvedValueOnce({
      schema: "momo.workspace.created.v1",
      workspaceId: "019fa000-1111-7222-8333-444455556666",
      slug: "design-team",
      name: "디자인팀",
    });
    type("add-workspace-name", "디자인팀");
    type("add-workspace-slug", "design-team");
    await act(async () => {
      q("add-workspace-submit")?.closest("dialog, [role=dialog]")
        ?.querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(q("add-workspace-created")).not.toBeNull());
    assertDialogChrome("create", ["add-workspace-done", "add-workspace-enter"]);

    await act(async () => q("add-workspace-enter")?.click());
    await vi.waitFor(() =>
      expect(q("add-workspace-dialog")?.getAttribute("data-step")).toBe("enter")
    );
    assertDialogChrome("enter", [
      "add-workspace-account-back",
      "add-workspace-account-submit",
    ]);
  });

  it("link 단계(7번째 단계)도 모든 발 단추가 발 안에 선다", () => {
    mount(korean, { kind: "invite", serverUrl: "", inviteCode: "Q".repeat(24) });
    assertDialogChrome("link", ["add-workspace-link-cancel", "add-workspace-link-continue"]);
  });

  it("Tauri confirm 분기도 뒤로·로그아웃 두 단추가 모두 발 안에 서고 복사 단추는 몸 안에 선다", async () => {
    shell.tauri = true;
    mount();
    await act(async () => q("add-workspace-choose-join")?.click());
    type("add-workspace-join-link", "https://other.example.test/join/ABCDEFGHIJKLMNOPQRSTUVWX");
    await act(async () => q("add-workspace-join-next")?.click());
    await vi.waitFor(() => expect(q("add-workspace-join-signout")).not.toBeNull());
    assertDialogChrome("confirm", ["add-workspace-confirm-back", "add-workspace-join-signout"]);
    expect(
      q("add-workspace-dialog")
        ?.querySelector("[data-dialog-body]")
        ?.contains(q("add-workspace-join-paste-copy"))
    ).toBe(true);
  });

  it("create 운영자 거절(403) 분기도 뒤로·닫기 두 단추가 모두 발 안에 선다", async () => {
    mount();
    await act(async () => q("add-workspace-choose-create")?.click());
    createWorkspaceMock.mockRejectedValueOnce(new ApiError(403, "operator only"));
    type("add-workspace-name", "디자인팀");
    type("add-workspace-slug", "design-team");
    await act(async () => {
      q("add-workspace-submit")?.closest("dialog, [role=dialog]")
        ?.querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(q("add-workspace-close")).not.toBeNull());
    assertDialogChrome("create", ["add-workspace-back", "add-workspace-close"]);
  });

  it("D7 대상 세 파일에 모달 고정 머리/발 선 · 회색 안내 상자 · 직접 alertdialog가 0곳이다", () => {
    const webSrc = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const files = [
      "features/plugins/PluginSection.tsx",
      "features/settings/DevAccessReveal.tsx",
      "features/workspace/AddWorkspaceDialog.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(join(webSrc, rel), "utf8");
      // 모달 머리/발의 고정 선 패턴이 없어야 한다.
      expect(src, `${rel} fixed header border-b`).not.toMatch(/border-b border-line p-4/);
      expect(src, `${rel} fixed footer border-t`).not.toMatch(/border-t border-line p-4/);
      // 직접 role="alertdialog" 0곳.
      expect(src, `${rel} direct alertdialog`).not.toContain('role="alertdialog"');
      // 안내 문단을 감싼 rounded-md/lg + bg-surface-muted 조합 0곳 (ChoiceCard 정체 타일 size-control-lg 제외).
      for (const line of src.split("\n")) {
        if (line.includes("bg-surface-muted") && /rounded-(md|lg)/.test(line)) {
          expect(line, `${rel} gray info box`).toContain("size-control-lg");
        }
      }
    }
  });
});
