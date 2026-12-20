// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse, MembershipRole, RosterMember } from "@momo/core/lib/api";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { catalog as en } from "@momo/core/i18n/generated/en-US";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import {
  APPEARANCE_STORAGE_KEY,
  getAppearance,
  isFollowingWorkspaceDefault,
  reloadAppearanceForTest,
  setWorkspaceDefaultAppearance,
  updateAppearance,
} from "@/design/theme";
import { rosterQueryKey, workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { WorkspaceDefaultAppearanceSync } from "@/features/workspace/WorkspaceDefaultAppearanceSync";
import { WorkspaceDefaultAppearanceCard } from "./WorkspaceDefaultAppearanceCard";
import { ThemeCard } from "./appearance/ThemeCard";

const patchWorkspaceSettings = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    patchWorkspaceSettings: (...args: unknown[]) => patchWorkspaceSettings(...args),
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args),
  };
});

const WS_A = "00000000-0000-0000-0000-000000000001";
const WS_B = "00000000-0000-0000-0000-000000000002";
const SELF_ID = "00000000-0000-0000-0000-000000000010";

function makeSession(workspaceId = WS_A): LoginResponse {
  return {
    accessToken: "tok",
    refreshToken: "ref",
    realtimeWebSocketUrl: "ws://localhost/connection/websocket",
    member: {
      id: SELF_ID,
      workspaceId,
      kind: "human",
      handle: "admin",
      displayName: "관리자",
    },
  };
}

function makeRoster(role: MembershipRole, workspaceId = WS_A): RosterMember[] {
  return [
    {
      id: SELF_ID,
      workspaceId,
      kind: "human",
      handle: "admin",
      displayName: "관리자",
      role,
      status: "active",
      channelCount: 0,
      channelIds: [],
      capabilities: [],
      online: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  ];
}

function makeWorkspace(id: string, defaultAppearance?: WorkspaceIdentity["defaultAppearance"]): WorkspaceIdentity {
  const ws: WorkspaceIdentity = {
    id,
    slug: id === WS_A ? "team-a" : "team-b",
    name: id === WS_A ? "팀 A" : "팀 B",
    updatedAtMs: 1_700_000_000_000,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    subscriptionAgentsEnabled: false,
  };
  if (defaultAppearance) ws.defaultAppearance = defaultAppearance;
  return ws;
}

async function makeAppLocale(locale: "ko-KR" | "en-US"): Promise<AppLocale> {
  if (locale === "ko-KR") return koreanLocale();
  return createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => en, applyLang: () => undefined }
  );
}

let koLocale: AppLocale;

function makeSessionValue(workspaceId = WS_A): SessionContextValue {
  return {
    session: makeSession(workspaceId),
    workspaceId,
    realtime: null,
    connStatus: "connected",
    logout: vi.fn(),
    replaceSessionMember: vi.fn(),
  };
}

function renderWithProviders(
  ui: React.ReactElement,
  {
    role = "owner",
    workspaceId = WS_A,
    workspace = makeWorkspace(workspaceId),
    appLocale = koLocale,
  }: {
    role?: MembershipRole;
    workspaceId?: string;
    workspace?: WorkspaceIdentity;
    appLocale?: AppLocale;
  } = {}
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(rosterQueryKey(workspaceId), makeRoster(role, workspaceId));
  client.setQueryData(workspaceIdentityKey(workspaceId), workspace);
  return {
    client,
    ...render(
      <LocaleProvider locale={appLocale}>
        <QueryClientProvider client={client}>
          <SessionProvider value={makeSessionValue(workspaceId)}>
            {ui}
          </SessionProvider>
        </QueryClientProvider>
      </LocaleProvider>
    ),
  };
}

beforeEach(async () => {
  koLocale = await koreanLocale();
  localStorage.clear();
  reloadAppearanceForTest();
  patchWorkspaceSettings.mockReset();
  patchWorkspaceSettings.mockResolvedValue({});
  fetchWorkspace.mockReset();
});

afterEach(() => {
  cleanup();
  setWorkspaceDefaultAppearance(null, undefined);
});

describe("WorkspaceDefaultAppearanceCard — 권한과 저장 계약(#7478)", () => {
  it("관리자(owner/admin)에게 기본 테마 카드 1개가 서고, 저장 시 색 모드 없이 default_appearance만 보낸다", async () => {
    const { client } = renderWithProviders(
      <WorkspaceDefaultAppearanceCard workspaceId={WS_A} defaultAppearance={undefined} offline={false} />,
      { role: "admin" }
    );

    expect(screen.getAllByTestId("workspace-default-appearance-card")).toHaveLength(1);
    expect(screen.queryByTestId("theme-choice")).toBeNull();

    // 테마를 흑연으로 선택
    fireEvent.click(screen.getByTestId("workspace-default-theme"));
    fireEvent.click(screen.getByRole("option", { name: "흑연" }));

    // 강조색을 성운으로 선택
    fireEvent.click(screen.getByTestId("workspace-default-accent"));
    fireEvent.click(screen.getByRole("option", { name: "성운" }));

    fireEvent.click(screen.getByTestId("workspace-default-appearance-save"));

    await waitFor(() => expect(patchWorkspaceSettings).toHaveBeenCalledTimes(1));
    const [calledWs, body] = patchWorkspaceSettings.mock.calls[0];
    expect(calledWs).toBe(WS_A);
    expect(body).toEqual({
      default_appearance: { theme: "graphite", accent: "seongun" },
    });
    expect(body.default_appearance).not.toHaveProperty("scheme");

    // 저장 성공 후 쿼리 캐시가 갱신된다
    const cached = client.getQueryData<WorkspaceIdentity>(workspaceIdentityKey(WS_A));
    expect(cached?.defaultAppearance).toEqual({ theme: "graphite", accent: "seongun" });
  });

  it("일반 멤버와 게스트에게는 기본 테마 카드와 편집 단추가 0개다", () => {
    for (const role of ["member", "guest"] as const) {
      const { unmount } = renderWithProviders(
        <WorkspaceDefaultAppearanceCard workspaceId={WS_A} defaultAppearance={{ theme: "graphite" }} offline={false} />,
        { role }
      );
      expect(screen.queryByTestId("workspace-default-appearance-card")).toBeNull();
      expect(screen.queryByTestId("workspace-default-appearance-save")).toBeNull();
      expect(screen.queryByTestId("workspace-default-appearance-reset")).toBeNull();
      unmount();
    }
  });

  it("관리자가 기본으로를 누르면 null을 보내고 캐시에서 기본을 지운다", async () => {
    const ws = makeWorkspace(WS_A, { theme: "graphite", accent: "seongun" });
    const { client } = renderWithProviders(
      <WorkspaceDefaultAppearanceCard
        workspaceId={WS_A}
        defaultAppearance={ws.defaultAppearance}
        offline={false}
      />,
      { role: "owner", workspace: ws }
    );

    fireEvent.click(screen.getByTestId("workspace-default-appearance-reset"));
    await waitFor(() => expect(patchWorkspaceSettings).toHaveBeenCalledTimes(1));
    expect(patchWorkspaceSettings).toHaveBeenCalledWith(WS_A, { default_appearance: null });
    const cached = client.getQueryData<WorkspaceIdentity>(workspaceIdentityKey(WS_A));
    expect(cached?.defaultAppearance).toBeUndefined();
  });

  it("영어 화면에서 카드와 따르는 줄에 새 한글 문구가 0개다", async () => {
    const enLocale = await makeAppLocale("en-US");
    setWorkspaceDefaultAppearance(WS_A, { theme: "graphite" });
    const { container } = renderWithProviders(
      <>
        <WorkspaceDefaultAppearanceCard workspaceId={WS_A} defaultAppearance={{ theme: "graphite" }} offline={false} />
        <ThemeCard />
      </>,
      { role: "owner", appLocale: enLocale }
    );
    const cardText = screen.getByTestId("workspace-default-appearance-card").textContent ?? "";
    const noticeText = screen.getByTestId("workspace-default-following-notice").textContent ?? "";
    expect(cardText).not.toMatch(/[가-힣]/);
    expect(noticeText).not.toMatch(/[가-힣]/);
    expect(noticeText).toBe("Using the workspace default appearance");
    expect(container).toBeTruthy();
  });
});

describe("웹 스토어 · ThemeCard · WorkspaceDefaultAppearanceSync — 세 경우와 경계(#7478)", () => {
  it("세 경우(내 값 있음 · 공간 값만 있음 · 둘 다 없음)에서 따르는 줄은 두 번째만 보이고, 따르는 동안 개인 설정 쓰기는 0회다", () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    // 1) 둘 다 없음 → 앱 기본, 안내 줄 없음
    const { rerender } = renderWithProviders(<ThemeCard />);
    expect(getAppearance().theme).toBe("dawnsky");
    expect(isFollowingWorkspaceDefault()).toBe(false);
    expect(screen.queryByTestId("workspace-default-following-notice")).toBeNull();

    // 2) 공간 값만 있음 → 공간 기본 적용, 안내 줄 표시, localStorage 쓰기 0회
    setWorkspaceDefaultAppearance(WS_A, { theme: "graphite", accent: "seongun", wallpaper: "slate" });
    rerender(
      <LocaleProvider locale={koLocale}>
        <QueryClientProvider client={new QueryClient()}>
          <SessionProvider value={makeSessionValue(WS_A)}>
            <ThemeCard />
          </SessionProvider>
        </QueryClientProvider>
      </LocaleProvider>
    );
    expect(getAppearance().theme).toBe("graphite");
    expect(getAppearance().signal).toEqual({ preset: "seongun" });
    expect(getAppearance().wallpaper).toEqual({ kind: "solid", id: "slate" });
    expect(isFollowingWorkspaceDefault()).toBe(true);
    expect(screen.getByTestId("workspace-default-following-notice").textContent).toBe(
      "워크스페이스 기본 모양을 쓰고 있어요"
    );
    expect(setItemSpy.mock.calls.filter(([key]) => key === APPEARANCE_STORAGE_KEY)).toHaveLength(0);

    // 3) 직접 고른 뒤(내 값 있음) → 내 값 유지, 안내 줄 사라짐, 관리자가 바꿔도 변경 0건
    act(() => {
      updateAppearance({ theme: "noeul" });
    });
    expect(getAppearance().theme).toBe("noeul");
    expect(isFollowingWorkspaceDefault()).toBe(false);
    expect(screen.queryByTestId("workspace-default-following-notice")).toBeNull();

    setWorkspaceDefaultAppearance(WS_A, { theme: "graphite", accent: "hongyeom" });
    expect(getAppearance().theme).toBe("noeul");
    expect(getAppearance().signal).toEqual({ preset: "seongun" });

    setItemSpy.mockRestore();
  });

  it("공간 전환 때 이전 기본이 남지 않고, 로그아웃(언마운트) 시 로그인 전 화면 차이가 0건이다", async () => {
    fetchWorkspace.mockImplementation(async (wsId: string) =>
      wsId === WS_A ? makeWorkspace(WS_A, { theme: "graphite" }) : makeWorkspace(WS_B)
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender, unmount } = render(
      <QueryClientProvider client={client}>
        <WorkspaceDefaultAppearanceSync workspaceId={WS_A} />
      </QueryClientProvider>
    );

    await waitFor(() => expect(getAppearance().theme).toBe("graphite"));
    expect(isFollowingWorkspaceDefault()).toBe(true);

    // 기본이 없는 공간 B로 전환 → 이전 공간 A의 흑연이 남지 않음
    rerender(
      <QueryClientProvider client={client}>
        <WorkspaceDefaultAppearanceSync workspaceId={WS_B} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(getAppearance().theme).toBe("dawnsky"));
    expect(isFollowingWorkspaceDefault()).toBe(false);

    // 다시 A로 간 뒤 로그아웃(언마운트) → 로그인 전 화면 기본값 복귀
    rerender(
      <QueryClientProvider client={client}>
        <WorkspaceDefaultAppearanceSync workspaceId={WS_A} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(getAppearance().theme).toBe("graphite"));
    unmount();
    expect(getAppearance().theme).toBe("dawnsky");
    expect(isFollowingWorkspaceDefault()).toBe(false);
  });

  it("모르는 테마 id는 해당 칸만 앱 기본으로 돌아간다", () => {
    setWorkspaceDefaultAppearance(WS_A, { theme: "catalog:unknown-xyz", accent: "gamram" });
    expect(getAppearance().theme).toBe("dawnsky");
    expect(getAppearance().signal).toEqual({ preset: "gamram" });
    expect(isFollowingWorkspaceDefault()).toBe(true);
  });
});
