// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import {
  FOCUS_MODALITY_ATTRIBUTE,
  initFocusModality,
} from "@/design/focusModality";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { DirectoryRoute } from "./DirectoryRoute";
import { MemberProfileDialog } from "./LazyMemberProfileDialog";
import { MemberProfileProvider } from "./MemberProfileProvider";

// #5800: 멤버 탭 후속 수용 기준 검증
//   AC1: 마우스로 들어와 검색 칸 ↓ → 첫 줄(초점 고리) → Enter → 프로필(초점 고리) → Esc → 연 줄 복귀
//   AC2: 영어로 둔 멤버 탭·프로필 화면에 한국어가 남지 않음(역할 칩·접속 낱말·에이전트 생존 칩·접근 이름)
//   머리 수: 오른쪽 중복 인원 수(`directory-count`) 없음, 묶음 머리글에만 수가 선다.

const WS = "00000000-0000-7000-8000-000000000001";
const OWNER = "00000000-0000-7000-8000-000000000101";
const ADMIN = "00000000-0000-7000-8000-000000000102";
const GUEST = "00000000-0000-7000-8000-000000000103";
const AGENT = "00000000-0000-7000-8000-000000000104";
const SUSPENDED = "00000000-0000-7000-8000-000000000105";

const api = vi.hoisted(() => ({
  fetchRoster: vi.fn(),
  fetchAgentLiveness: vi.fn(),
  fetchChannels: vi.fn(),
  createInvite: vi.fn(),
}));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  createInvite: (...args: unknown[]) => api.createInvite(...args),
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: (...args: unknown[]) => api.fetchRoster(...args),
  fetchAgentLiveness: (...args: unknown[]) => api.fetchAgentLiveness(...args),
  fetchChannels: (...args: unknown[]) => api.fetchChannels(...args),
}));

vi.mock("@/app/SidebarDrawerToggle", () => ({
  SidebarDrawerToggle: () => null,
}));

vi.mock("@/features/routing/useAgentProfile", () => ({
  useOpenAgentProfile: () => () => undefined,
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let ko: AppLocale;
let en: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;
let stopModality: (() => void) | null = null;

beforeAll(async () => {
  await MemberProfileDialog.preload();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

afterEach(() => {
  stopModality?.();
  stopModality = null;
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  document.documentElement.removeAttribute(FOCUS_MODALITY_ATTRIBUTE);
  vi.unstubAllGlobals();
});

function makeMember(over: Partial<RosterMember> & { id: string }): RosterMember {
  return {
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "Alex Park",
    handle: "alex",
    role: "member",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

function defaultRoster(): RosterMember[] {
  return [
    makeMember({
      id: OWNER,
      displayName: "Alex Park",
      handle: "alex",
      role: "owner",
      email: "alex@example.com",
      online: true,
    }),
    makeMember({
      id: ADMIN,
      displayName: "Mina Cho",
      handle: "mina",
      role: "admin",
      email: "mina@example.com",
      online: false,
    }),
    makeMember({
      id: GUEST,
      displayName: "Sam Lee",
      handle: "sam",
      role: "guest",
      email: "sam@example.com",
      presenceStatus: "away",
      online: true,
    }),
    makeMember({
      id: AGENT,
      kind: "agent",
      displayName: "Hermes",
      handle: "hermes",
      role: "member",
      ownerHumanId: OWNER,
      email: "hermes@example.com",
    }),
    makeMember({
      id: SUSPENDED,
      displayName: "Pat Kim",
      handle: "pat",
      role: "member",
      status: "suspended",
      email: "pat@example.com",
    }),
  ];
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountDirectory({
  locale,
  viewerId = OWNER,
  roster = defaultRoster(),
}: {
  locale: AppLocale;
  viewerId?: string;
  roster?: RosterMember[];
}) {
  api.fetchRoster.mockResolvedValue(roster);
  api.fetchChannels.mockResolvedValue([]);
  api.fetchAgentLiveness.mockResolvedValue({
    agentMemberId: AGENT,
    state: "alive_idle",
    lastSignalAtMs: Date.now() - 120_000,
  });

  const viewer = roster.find((m) => m.id === viewerId) ?? roster[0]!;
  const session: SessionContextValue = {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: viewer.id,
        workspaceId: WS,
        kind: viewer.kind,
        displayName: viewer.displayName,
        handle: viewer.handle,
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };

  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(workspaceIdentityKey(WS), {
    id: WS,
    slug: "dawn",
    name: "Dawn Team",
    updatedAtMs: 0,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    subscriptionAgentsEnabled: false,
  });

  stopModality = initFocusModality(document);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: session },
            createElement(
              MemoryRouter,
              { initialEntries: ["/members"] },
              createElement(MemberProfileProvider, null, createElement(DirectoryRoute))
            )
          )
        ),
      })
    );
  });
  await settle();
  return host;
}

function pressKey(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    );
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("DirectoryRoute (#5800): 초점 고리 · 머리 수 · 영어 화면 · 게스트 이메일 경계", () => {
  it("마우스로 들어와 검색 칸 ↓ → 줄 → Enter → 프로필 → Esc 까지 초점 고리 모달리티가 이어진다", async () => {
    await mountDirectory({ locale: ko });

    const search = document.querySelector<HTMLInputElement>('[data-testid="directory-search"]')!;
    // 마우스 클릭으로 진입해 pointer 모달리티인 상태
    act(() => {
      document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      search.focus();
    });
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("pointer");

    // 검색 칸에서 ↓: 첫 줄에 초점이 서고 keyboard 모달리티가 올라가 초점 고리가 선다
    pressKey(search, "ArrowDown");
    const rows = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="directory-row"]')];
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(document.activeElement).toBe(rows[0]);
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("keyboard");
    // #6486 AC3: 본문 판 묶음의 첫 줄·마지막 줄 단추가 모서리 초점 고리 셀렉터 경로와 일치한다.
    const peopleSurface = document.querySelector<HTMLElement>(
      '[data-testid="directory-people"] [data-list-surface="pane"]'
    );
    expect(peopleSurface?.querySelector(":scope > ul > li:first-child > button:first-child")).toBe(rows[0]);
    expect(peopleSurface?.querySelector(":scope > ul > li:last-child > button:last-child")).not.toBeNull();

    // ↓ 로 둘째 줄 이동 뒤 Enter(detail === 0)로 프로필 창 열기
    pressKey(rows[0]!, "ArrowDown");
    expect(document.activeElement).toBe(rows[1]);
    await act(async () => {
      rows[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();

    const profile = document.querySelector<HTMLElement>('[data-testid="member-profile-dialog"]');
    expect(profile).not.toBeNull();
    expect(profile?.contains(document.activeElement)).toBe(true);
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("keyboard");

    // Esc 로 닫으면 연 줄로 초점이 돌아오고 keyboard 모달리티를 유지한다
    pressKey(document.activeElement as HTMLElement, "Escape");
    await settle();
    expect(document.querySelector('[data-testid="member-profile-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(rows[1]);
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("keyboard");
  });

  it("검색 결과가 0건이거나 한글 조합 중이면 ↓ 로 모달리티를 바꾸지 않는다", async () => {
    await mountDirectory({ locale: ko });

    const search = document.querySelector<HTMLInputElement>('[data-testid="directory-search"]')!;
    act(() => {
      document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      search.focus();
    });
    pressKey(search, "ArrowDown", { isComposing: true });
    expect(document.activeElement).toBe(search);
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("pointer");

    setInputValue(search, "no-such-person-xyz");
    await settle();
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(search);
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("pointer");
  });

  it("머리 오른쪽의 중복 인원 수(directory-count)는 걷고 묶음 머리글에만 수가 선다", async () => {
    await mountDirectory({ locale: ko });

    expect(document.querySelector('[data-testid="directory-count"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="directory-people"] h2')?.textContent
    ).toBe("사람 3");
    expect(
      document.querySelector('[data-testid="directory-agents"] h2')?.textContent
    ).toBe("에이전트 1");
  });

  it("영어로 둔 멤버 탭과 프로필 창에 한글이 한 글자도 남지 않는다", async () => {
    const el = await mountDirectory({ locale: en });

    // 화면 글·접근 이름·툴팁 전수에 한글 0건
    expect(el.textContent ?? "").not.toMatch(/[가-힣]/);
    const rows = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="directory-row"]')];
    expect(rows.length).toBe(5);
    for (const row of rows) {
      expect(row.getAttribute("aria-label") ?? "").not.toMatch(/[가-힣]/);
    }
    const roleTexts = [...document.querySelectorAll('[data-testid="directory-row-role"]')].map(
      (node) => node.textContent
    );
    expect(roleTexts).toEqual(expect.arrayContaining(["Owner", "Admin", "Guest"]));
    const liveness = document.querySelector<HTMLElement>('[data-testid="agent-liveness"]');
    expect(liveness).not.toBeNull();
    expect(liveness?.textContent).toContain("Alive · Idle");
    expect(liveness?.textContent ?? "").not.toMatch(/[가-힣]/);

    // 프로필 창을 열어도 역할·관리 안내·상태에 한글 0건
    const adminRow = rows.find((row) => row.dataset.memberId === ADMIN)!;
    await act(async () => {
      adminRow.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    await settle();
    const profile = document.querySelector<HTMLElement>('[data-testid="member-profile-dialog"]')!;
    expect(profile).not.toBeNull();
    expect(profile.textContent ?? "").not.toMatch(/[가-힣]/);
    expect(profile.textContent).toContain("Admin");
  });

  it("게스트는 이메일을 보거나 검색할 수 없고, 일반 멤버는 보고 검색할 수 있다(음성·양성 대조)", async () => {
    // 양성 대조: 일반 멤버(소유자)는 이메일 노출 및 이메일 검색 일치
    await mountDirectory({ locale: en, viewerId: OWNER });
    const searchOwner = document.querySelector<HTMLInputElement>('[data-testid="directory-search"]')!;
    setInputValue(searchOwner, "mina@example.com");
    await settle();
    expect(document.querySelectorAll('[data-testid="directory-row"]').length).toBe(1);
    expect(document.body.textContent).toContain("mina@example.com");

    // 음성 대조: 게스트는 이메일 비노출 및 이메일 검색 0건
    stopModality?.();
    stopModality = null;
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    document.body.innerHTML = "";

    await mountDirectory({ locale: en, viewerId: GUEST });
    expect(document.body.textContent).not.toContain("mina@example.com");
    const searchGuest = document.querySelector<HTMLInputElement>('[data-testid="directory-search"]')!;
    setInputValue(searchGuest, "mina@example.com");
    await settle();
    expect(document.querySelectorAll('[data-testid="directory-row"]').length).toBe(0);
    expect(document.querySelector('[data-testid="directory-no-match"]')).not.toBeNull();
  });
});

describe("「멤버 추가」 (#8124, 시안 1-5)", () => {
  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const press = async (id: string) => {
    await act(async () => byId(id)!.click());
    await settle();
  };

  /** 본문과 바닥 줄에 선 단추 · 링크, 보이는 차례대로. */
  const buttons = () => {
    const of = (place: string) => [...document.querySelectorAll(`[data-testid="add-member-dialog"] [${place}] :is(button, a)`)].map((el) => el.getAttribute("data-testid"));
    return { body: of("data-dialog-body"), foot: of("data-dialog-footer") };
  };

  it("소유자: 사람은 초대 링크, 에이전트는 Claude Code · 그록봇 · 다른 에이전트로 이어진다", async () => {
    await mountDirectory({ locale: ko });
    await press("directory-add-member");
    expect(byId("add-member-invite")?.textContent).toBe("초대 링크 만들기");
    await press("add-member-kind-agents");
    expect(byId("add-member-agent-local")?.textContent).toContain("Claude Code");
    for (const id of ["add-member-agent-grok", "add-member-agent-generic"]) {
      expect(byId(id)?.getAttribute("aria-disabled")).toBeNull();
    }
    // 이 서버에 아직 길이 없는 종류는 줄을 세우지 않는다.
    expect(byId("add-member-dialog")?.textContent).not.toContain("Hermes");
  });

  it("멤버: 내 컴퓨터의 에이전트만 열리고, 나머지는 까닭과 함께 잠긴다", async () => {
    const roster = defaultRoster().map((row) => (row.id === ADMIN ? { ...row, role: "member" as const } : row));
    await mountDirectory({ locale: ko, viewerId: ADMIN, roster });
    await press("directory-add-member");
    expect(byId("add-member-invite")).toBeNull();
    expect(byId("add-member-invite-locked")).not.toBeNull();
    await press("add-member-kind-agents");
    expect(byId("add-member-agent-local")?.getAttribute("aria-disabled")).toBeNull();
    const grok = byId("add-member-agent-grok")!;
    expect(grok.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(grok.getAttribute("aria-describedby")!)?.textContent).toContain("소유자");
  });

  it("게스트에게는 단추가 없다", async () => {
    await mountDirectory({ locale: ko, viewerId: GUEST });
    expect(byId("directory-add-member")).toBeNull();
  });

  // ADR-0243 D10 · D13 (#4253): 카드와 QR이 나란히 서고, 창을 닫으면 코드가 문서에도 쿼리 캐시에도 남지 않는다.
  it("만든 초대는 카드와 QR로 서고, 창을 닫으면 사라진다", async () => {
    const code = "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01";
    api.createInvite.mockResolvedValue({
      invite: { id: "i1", workspaceId: WS, codePreview: "SAMPLE", role: "member", maxUses: 10, usedCount: 0, expiresAtMs: Date.UTC(2027, 0, 1), createdBy: ADMIN, createdAtMs: 0, updatedAtMs: 0 },
      code,
      joinPage: true,
      publicBaseUrl: "https://team.oort.example",
    });
    await mountDirectory({ locale: en, viewerId: ADMIN });
    await press("directory-add-member");
    // 단추는 모두 창의 바닥 줄에, 주 단추가 오른쪽 끝이다 (#8126).
    expect(buttons()).toEqual({ body: [], foot: ["add-member-dialog-close", "add-member-invite"] });
    const before = Date.now();
    await press("add-member-invite");
    expect(buttons()).toEqual({ body: [], foot: ["add-member-dialog-close", "invite-mail", "invite-copy"] });
    // 멤버로, 열 명까지, 7일 동안.
    const [workspace, input] = api.createInvite.mock.calls[0] as [string, { role: string; maxUses: number; expiresAtMs: number }];
    expect([workspace, input.role, input.maxUses]).toEqual([WS, "member", 10]);
    expect(input.expiresAtMs).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(input.expiresAtMs).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
    expect(byId("invite-card-preview")?.textContent).toContain("From Mina Cho. For 10 people, until January 1");
    expect(byId("invite-qr")).not.toBeNull();
    expect(byId("add-member-dialog")?.textContent).not.toMatch(/[가-힣]/);

    await press("add-member-dialog-close");
    expect(byId("invite-qr")).toBeNull();
    expect(document.documentElement.innerHTML).not.toContain(code);
    expect(JSON.stringify(client.getMutationCache().getAll().map((mutation) => mutation.state))).not.toContain(code);
    await press("directory-add-member");
    expect(byId("add-member-invite")).not.toBeNull();
    expect(byId("invite-issued")).toBeNull();
  });

  it("초대 페이지가 꺼진 서버: 옛 글의 「초대 카드 복사」가 바닥 줄의 주 단추다. 클립보드가 막히면 글이 본문에 선다", async () => {
    api.createInvite.mockResolvedValue({
      invite: { id: "i1", workspaceId: WS, codePreview: "SAMPLE", role: "member", maxUses: 10, usedCount: 0, expiresAtMs: Date.UTC(2027, 0, 1), createdBy: ADMIN, createdAtMs: 0, updatedAtMs: 0 },
      code: "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01",
    });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await mountDirectory({ locale: ko, viewerId: ADMIN });
    await press("directory-add-member");
    await press("add-member-invite");
    expect(byId("invite-issued")?.dataset.share).toBe("app");
    expect(buttons()).toEqual({ body: [], foot: ["add-member-dialog-close", "invite-copy-card"] });
    writeText.mockRejectedValue(new Error("x"));
    await press("invite-copy-card");
    expect(byId("invite-copy-by-hand")?.closest("[data-dialog-body]")).not.toBeNull();
    expect(byId("invite-copy-by-hand")?.textContent).toContain("SAMPLE-CODE-SAMPLE-CODE-SAMPLE01");
  });
});
