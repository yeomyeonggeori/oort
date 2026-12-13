// @vitest-environment jsdom

import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse, Member } from "@momo/core/lib/api";

// =============================================================================
// #6657 (Acceptance #4 · #5 · ADR-0227 D4) — 실제 AccountQueryProvider · App ·
// session.ts · workspaceSwitch.ts · WorkspaceRail · WorkspaceSwitchingScreen 연동 시험.
//
// 검증 항목:
//   1. 전환 직후 첫 프레임부터 앞 워크스페이스의 대화 · 초안 · 이름이 화면과 DOM에 0건
//      (전환 때 앞 화면 비우기 단계를 지우면 즉시 빨강).
//   2. 20초 초과 시 안내 문장과 「이전 워크스페이스로 돌아가기」 표시.
//   3. 연결 실패(unreachable) · 만료(reauth) 시 앞 워크스페이스로 복귀 + 인라인 오류 배너 + 다시 시도.
//   4. 전환 중 다른 타일 클릭 시 마지막 선택 승리(실패 시 최초 출발 칸으로 복귀).
//   5. 장부 이름 사본 갱신(`updateLedgerWorkspaceCopy`)과 스냅샷 참조 안정성.
// =============================================================================

const mocks = vi.hoisted(() => ({
  restoreImpl: null as (() => Promise<LoginResponse | null>) | null,
  listChannelsImpl: null as ((workspaceId: string) => Promise<unknown[]>) | null,
  restoreCalls: 0,
  listChannelsCalls: 0,
  realtimeDisposed: [] as string[],
}));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    restoreSession: () => {
      mocks.restoreCalls += 1;
      if (mocks.restoreImpl) return mocks.restoreImpl();
      return Promise.resolve(null);
    },
    listChannels: (workspaceId: string) => {
      mocks.listChannelsCalls += 1;
      if (mocks.listChannelsImpl) return mocks.listChannelsImpl(workspaceId);
      return Promise.resolve([]);
    },
    logout: vi.fn(async () => undefined),
  };
});

vi.mock("@/features/updates/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/updates/store")>();
  return {
    ...actual,
    startUpdateWatch: () => () => undefined,
  };
});
vi.mock("@/features/updates/localWorkSource", () => ({
  localWorkSource: () => false,
}));
vi.mock("@/features/onboarding/seedWorkspace", () => ({
  useSeedWorkspaceRejudge: () => undefined,
}));
vi.mock("@/features/onboarding/ownerOnboardingStore", () => ({
  finishOwnerOnboardingInvite: () => undefined,
  ownerOnboardingShouldMount: () => false,
  subscribeOwnerOnboarding: () => () => undefined,
}));
vi.mock("@/features/welcome/firstRunGate", () => ({
  decideFirstRunForSession: () => "app",
  snapshotFirstRun: () => true,
  subscribeFirstRun: () => () => undefined,
}));
vi.mock("@/features/github/GithubReturnLanding", () => ({
  GithubReturnLanding: () => null,
}));
vi.mock("@/features/sidebar/useWorkspaceAvatar", () => ({
  useWorkspaceAvatar: () => undefined,
}));
vi.mock("@/features/workspace/useAddWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useAddWorkspace")>();
  return {
    ...actual,
    useOpenAddWorkspace: () => () => undefined,
  };
});

// 실제 AppShell의 하위 라우트 · 소켓 의존 대신, 실제 WorkspaceRail · WorkspaceSwitchErrorBanner ·
// 워크스페이스 이름 · 대화 · 초안 · 실시간 정리 수명을 그대로 재현하는 경량 셸.
const WORKSPACE_FIXTURES: Record<
  string,
  { name: string; message: string; draft: string }
> = {
  "00000000-0000-7000-8000-0000000000a1": {
    name: "알파디자인팀",
    message: "알파 비밀 회의 안건",
    draft: "알파 작성 중인 초안",
  },
  "00000000-0000-7000-8000-0000000000a2": {
    name: "베타엔지니어링",
    message: "베타 배포 체크리스트",
    draft: "베타 초안",
  },
  "00000000-0000-7000-8000-0000000000a3": {
    name: "감마플랫폼",
    message: "감마 아키텍처 메모",
    draft: "감마 초안",
  },
  "00000000-0000-7000-8000-0000000000a4": {
    name: "델타연구소",
    message: "델타 실험 일지",
    draft: "델타 초안",
  },
};

vi.mock("@/app/AppShell", async () => {
  const { WorkspaceRail } = await import("@/features/sidebar/WorkspaceRail");
  const { WorkspaceSwitchErrorBanner } = await import("@/app/WorkspaceSwitchingScreen");
  const {
    beginWorkspaceReauth,
    dismissWorkspaceSwitchError,
    requestWorkspaceSwitch,
    useWorkspaceSwitch,
  } = await import("@/app/workspaceSwitch");
  const { getCurrentSlot, getRailAccountsSnapshot, subscribeSession } = await import(
    "@/lib/session"
  );

  function MockAppShell({
    session,
  }: {
    session: LoginResponse;
    onLogout: () => void;
    replaceSessionMember: (member: Member) => void;
  }) {
    const wsId = session.member.workspaceId;
    const fixture = WORKSPACE_FIXTURES[wsId]!;
    const rail = useSyncExternalStore(
      subscribeSession,
      getRailAccountsSnapshot,
      getRailAccountsSnapshot
    );
    const sw = useWorkspaceSwitch();
    const switchError = sw.phase === "idle" ? sw.error : null;

    useEffect(() => {
      return () => {
        mocks.realtimeDisposed.push(wsId);
      };
    }, [wsId]);

    return (
      <div data-testid="active-app-shell" data-workspace-id={wsId}>
        <WorkspaceRail
          workspace={{ name: fixture.name, isPending: false, isError: false }}
          workspaceId={wsId}
          accounts={rail.accounts}
          currentSlot={rail.currentSlot}
          onSelectSlot={(targetSlot, targetLabel, viaKeyboard) => {
            requestWorkspaceSwitch({
              targetSlot,
              targetLabel,
              fromSlot: rail.currentSlot,
              fromSession: session,
              focusTarget: viaKeyboard,
            });
          }}
          active="chat"
        />
        <div id="sidebar-channel-pane" data-testid="sidebar-workspace-name">
          {fixture.name}
        </div>
        <main data-testid="active-main">
          {switchError && (
            <WorkspaceSwitchErrorBanner
              error={switchError}
              onRetry={() =>
                requestWorkspaceSwitch({
                  targetSlot: switchError.targetSlot,
                  targetLabel: switchError.targetLabel,
                  fromSlot: getCurrentSlot(),
                  fromSession: session,
                })
              }
              onReauth={() =>
                beginWorkspaceReauth({
                  targetSlot: switchError.targetSlot,
                  targetLabel: switchError.targetLabel,
                  fromSlot: getCurrentSlot(),
                  fromSession: session,
                })
              }
              onDismiss={dismissWorkspaceSwitchError}
            />
          )}
          <div data-testid="timeline-message">{fixture.message}</div>
          <textarea
            data-testid="composer-input"
            readOnly
            value={fixture.draft}
          />
        </main>
      </div>
    );
  }

  return { AppShell: MockAppShell };
});

import "@/lib/coreHost";
import "@/app/accountData";
import { AccountQueryProvider } from "@/app/AccountQueryProvider";
import { App } from "@/app/App";
import {
  WORKSPACE_SWITCH_SLOW_MS,
  beginWorkspaceAdd,
  cancelSlowWorkspaceSwitch,
  endWorkspaceAdd,
  resetWorkspaceSwitchForTest,
} from "@/app/workspaceSwitch";
import { signOutOfWorkspace } from "@/features/sidebar/workspaceTileActions";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { setServerBase } from "@/lib/serverBase";
import * as sessionMod from "@/lib/session";
import { koreanLocale } from "@/testing/koLocale";

const SERVER = "https://oort.example.test";
const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";
const WS3 = "00000000-0000-7000-8000-0000000000a3";
const WS4 = "00000000-0000-7000-8000-0000000000a4";
const M1 = "00000000-0000-7000-8000-000000000101";
const M2 = "00000000-0000-7000-8000-000000000102";
const M3 = "00000000-0000-7000-8000-000000000103";
const M4 = "00000000-0000-7000-8000-000000000104";

function loginFor(
  memberId: string,
  workspaceId: string,
  handle: string,
  displayName: string,
  tokenTag: string
): LoginResponse {
  return {
    accessToken: `at-${tokenTag}`,
    refreshToken: `rt-${tokenTag}`,
    realtimeWebSocketUrl: "wss://oort.example.test/ws",
    member: {
      id: memberId,
      workspaceId,
      kind: "human",
      displayName,
      handle,
    },
  };
}

const SESSION_1 = loginFor(M1, WS1, "alpha", "구성원1", "1");
const SESSION_2 = loginFor(M2, WS2, "beta", "구성원2", "2");
const SESSION_3 = loginFor(M3, WS3, "gamma", "구성원3", "3");
const SESSION_4 = loginFor(M4, WS4, "delta", "구성원4", "4");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let koLocale!: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
});

async function seedThreeAccounts() {
  localStorage.clear();
  sessionStorage.clear();
  setServerBase(SERVER);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/v1/auth/login")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string; password?: string };
        if (body.password === "wrong") {
          return new Response(JSON.stringify({ error: { message: "invalid credentials" } }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        const res = body.email?.startsWith("gamma@")
          ? SESSION_3
          : body.email?.startsWith("delta@")
            ? SESSION_4
            : SESSION_2;
        return new Response(JSON.stringify(res), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    })
  );

  sessionMod.applyLogin(SESSION_1);
  sessionMod.updateLedgerWorkspaceCopy(1, WS1, { workspaceName: "알파디자인팀" });
  expect(
    await sessionMod.addAccount({
      email: "beta@example.test",
      password: "pw",
      workspace: "beta",
    })
  ).toEqual({ kind: "added", slot: 2 });
  sessionMod.updateLedgerWorkspaceCopy(2, WS2, { workspaceName: "베타엔지니어링" });
  expect(
    await sessionMod.addAccount({
      email: "gamma@example.test",
      password: "pw",
      workspace: "gamma",
    })
  ).toEqual({ kind: "added", slot: 3 });
  sessionMod.updateLedgerWorkspaceCopy(3, WS3, { workspaceName: "감마플랫폼" });
  expect(sessionMod.switchAccount(1)).toBe(true);
}

async function mountOnSlot1() {
  mocks.restoreImpl = async () => SESSION_1;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <LocaleProvider locale={koLocale}>
        <AccountQueryProvider>
          <App />
        </AccountQueryProvider>
      </LocaleProvider>
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(host.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);
}

beforeEach(async () => {
  vi.useRealTimers();
  mocks.restoreImpl = null;
  mocks.listChannelsImpl = null;
  mocks.restoreCalls = 0;
  mocks.listChannelsCalls = 0;
  mocks.realtimeDisposed = [];
  window.location.hash = "#/c/ch-alpha-1";
  resetWorkspaceSwitchForTest();
  await seedThreeAccounts();
});

afterEach(async () => {
  vi.useRealTimers();
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  root = null;
  host?.remove();
  host = null;
  resetWorkspaceSwitchForTest();
  await sessionMod.forgetAllAccounts();
  vi.unstubAllGlobals();
});

describe("Acceptance #4 — 전환 직후 첫 프레임부터 앞 워크스페이스의 대화 · 초안 · 이름 DOM 0건", () => {
  it("타일 2를 누른 직후 첫 프레임(복원 완료 전)부터 앞 워크스페이스 흔적 0건 · 뼈대 표시 · 실시간 정리, 완료 뒤 새 워크스페이스 표시", async () => {
    await mountOnSlot1();
    // 전환 전: 알파 워크스페이스의 이름·대화·초안이 DOM에 있다
    expect(host!.textContent).toContain("알파디자인팀");
    expect(host!.textContent).toContain("알파 비밀 회의 안건");
    expect((host!.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement).value).toBe(
      "알파 작성 중인 초안"
    );

    const gate = deferred<LoginResponse | null>();
    mocks.restoreImpl = () => gate.promise;

    const tile2 = host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!;
    await act(async () => {
      tile2.click();
    });

    // === 전환 직후 첫 프레임 (restoreSession 미완료 상태) ===
    // 1) 앞 워크스페이스 셸이 즉시 내려가고 뼈대 화면이 선다
    expect(host!.querySelector('[data-testid="active-app-shell"]')).toBeNull();
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="workspace-switching-pane"] .skel')).not.toBeNull();
    // 2) 앞 워크스페이스의 실시간 연결이 즉시 끊겼다
    expect(mocks.realtimeDisposed).toContain(WS1);
    // 3) 앞 워크스페이스의 대화 · 초안 · 이름이 화면과 DOM(전환 본문/사이드바 + 보이는 글자)에 0건
    expect(host!.innerHTML).not.toContain("알파 비밀 회의 안건");
    expect(host!.innerHTML).not.toContain("알파 작성 중인 초안");
    expect(host!.querySelector('[data-testid="workspace-switching-pane"]')!.innerHTML).not.toContain("알파디자인팀");
    expect(host!.querySelector('[data-testid="workspace-switching-list-skeleton"]')!.innerHTML).not.toContain("알파디자인팀");
    expect(host!.textContent).not.toContain("알파디자인팀");
    // 4) 레일 타일 aria-current="true"는 정확히 1개(목적지 2번)
    const switchingCurrent = host!.querySelectorAll("[aria-current]");
    expect(switchingCurrent).toHaveLength(1);
    expect(switchingCurrent[0]!.getAttribute("data-workspace-slot")).toBe("2");

    // === 복원 완료 뒤 ===
    await act(async () => {
      gate.resolve(SESSION_2);
      await gate.promise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host!.querySelector('[data-testid="workspace-switching"]')).toBeNull();
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
    expect(host!.textContent).toContain("베타엔지니어링");
    expect(host!.textContent).toContain("베타 배포 체크리스트");
    expect((host!.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement).value).toBe("베타 초안");
    // 앞 워크스페이스의 대화 · 초안 · 이름 여전히 0건
    expect(host!.innerHTML).not.toContain("알파 비밀 회의 안건");
    expect(host!.innerHTML).not.toContain("알파 작성 중인 초안");
    expect(host!.textContent).not.toContain("알파디자인팀");
    // 워크스페이스 고유 채널 해시는 기본 경로로 초기화됐다
    expect(window.location.hash).toBe("#/");
    // 현재 타일 aria-current="true" 정확히 1개(2번)
    const afterCurrent = host!.querySelectorAll("[aria-current]");
    expect(afterCurrent).toHaveLength(1);
    expect(afterCurrent[0]!.getAttribute("data-workspace-slot")).toBe("2");
  });
});

describe("Acceptance #5 — 20초 초과 안내 · 실패 복귀 · 전환 중 마지막 선택 승리", () => {
  it("전환이 20초를 넘기면 안내 문장이 서고, 「이전 워크스페이스로 돌아가기」로 앞 워크스페이스에 복귀한다", async () => {
    vi.useFakeTimers();
    await mountOnSlot1();

    const neverResolves = deferred<LoginResponse | null>();
    mocks.restoreImpl = () => neverResolves.promise;
    const callsBeforeSwitch = mocks.restoreCalls;

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
    });

    // 19,999ms까지는 느림 안내가 서지 않는다 (계약 상한 20초 고정)
    expect(WORKSPACE_SWITCH_SLOW_MS).toBe(20_000);
    await act(async () => {
      vi.advanceTimersByTime(19_999);
    });
    expect(host!.querySelector('[data-testid="workspace-switch-slow-notice"]')).toBeNull();

    // 20,000ms 도달 시 안내 문장과 돌아가기 단추가 선다
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    const slowBanner = host!.querySelector('[data-testid="workspace-switch-slow-notice"]');
    expect(slowBanner).not.toBeNull();
    expect(slowBanner!.textContent).toContain("전환이 평소보다 오래 걸리고 있어요");

    const returnButton = slowBanner!.querySelector("button")!;
    expect(returnButton.textContent).toBe("이전 워크스페이스로 돌아가기");
    await act(async () => {
      returnButton.click();
    });

    // 앞 워크스페이스(1번)로 추가 네트워크 복원 없이 즉시 돌아온다
    expect(sessionMod.getCurrentSlot()).toBe(1);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);
    expect(mocks.restoreCalls).toBe(callsBeforeSwitch + 1);
    expect(host!.querySelector('[data-testid="workspace-switch-error"]')).toBeNull();
  });

  it("연결 실패(unreachable) 시 앞 워크스페이스로 돌아오고 오류 배너 · 다시 시도가 동작한다", async () => {
    await mountOnSlot1();
    const callsBeforeSwitch = mocks.restoreCalls;
    mocks.restoreImpl = async () => null;

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 앞 워크스페이스(1번)로 즉시 복귀하고, 추가 복원 호출 없이 오류 배너를 띄운다
    expect(sessionMod.getCurrentSlot()).toBe(1);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);
    expect(mocks.restoreCalls).toBe(callsBeforeSwitch + 1);
    const errorBanner = host!.querySelector('[data-testid="workspace-switch-error"]');
    expect(errorBanner).not.toBeNull();
    expect(errorBanner!.getAttribute("role")).toBe("alert");
    expect(errorBanner!.textContent).toContain("베타엔지니어링에 연결하지 못해 이전 워크스페이스로 돌아왔어요");

    // 다시 시도로 성공하면 2번 워크스페이스로 넘어가고 오류 배너가 걷힌다
    mocks.restoreImpl = async () => SESSION_2;
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="workspace-switch-retry"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionMod.getCurrentSlot()).toBe(2);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
    expect(host!.querySelector('[data-testid="workspace-switch-error"]')).toBeNull();
  });

  it("⑥(토큰 복원)이 끝난 뒤 ⑦(첫 내용 응답)까지 전환 중이 이어져 전체 20초 초과 시 안내가 서고 끝나면 사라진다", async () => {
    vi.useFakeTimers();
    await mountOnSlot1();

    const refreshGate = deferred<LoginResponse | null>();
    const channelsGate = deferred<unknown[]>();
    mocks.restoreImpl = () => refreshGate.promise;
    mocks.listChannelsImpl = () => channelsGate.promise;

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
    });
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();

    // 12초 시점에 ⑥(토큰 복원)은 끝나지만 ⑦(채널 목록)은 아직 응답 전이다
    await act(async () => {
      vi.advanceTimersByTime(12_000);
      refreshGate.resolve(SESSION_2);
      await refreshGate.promise;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="active-app-shell"]')).toBeNull();
    expect(host!.querySelector('[data-testid="workspace-switch-slow-notice"]')).toBeNull();
    expect(mocks.listChannelsCalls).toBe(1);

    // 합 20초(추가 8초) 도달 시 느림 안내가 선다
    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });
    const slowBanner = host!.querySelector('[data-testid="workspace-switch-slow-notice"]');
    expect(slowBanner).not.toBeNull();
    expect(slowBanner!.textContent).toContain("전환이 평소보다 오래 걸리고 있어요");

    // 24초(추가 4초) 시점에 ⑦이 응답하면 안내와 뼈대가 사라지고 2번 워크스페이스가 열린다
    await act(async () => {
      vi.advanceTimersByTime(4_000);
      channelsGate.resolve([]);
      await channelsGate.promise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host!.querySelector('[data-testid="workspace-switch-slow-notice"]')).toBeNull();
    expect(host!.querySelector('[data-testid="workspace-switching"]')).toBeNull();
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
  });

  it("⑦(첫 내용 응답)이 실패해도 ⑥이 성공했으므로 새 워크스페이스에 남는다(앞 워크스페이스로 되돌리지 않음)", async () => {
    await mountOnSlot1();
    mocks.restoreImpl = async () => SESSION_2;
    mocks.listChannelsImpl = async () => {
      throw new Error("channels failed");
    };

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sessionMod.getCurrentSlot()).toBe(2);
    expect(host!.querySelector('[data-testid="workspace-switching"]')).toBeNull();
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
    expect(host!.querySelector('[data-testid="workspace-switch-error"]')).toBeNull();
  });

  it("목적지 계정의 로그인이 만료(reauth)돼 실패해도 앞 워크스페이스로 돌아오고, 「다시 로그인」으로 복구하면 평상 상태로 열린다", async () => {
    const { createWebRememberedLogin } = await import("@/features/auth/rememberedLogin");
    const remembered = createWebRememberedLogin({ defaultEnabled: true });
    remembered.setEnabled(true);
    remembered.remember(SERVER, "beta@example.test");

    await mountOnSlot1();
    mocks.restoreImpl = async () => {
      // 코어의 401 거절 경로와 동일하게 타깃 칸을 만료 표시 후 정리해 reauth로 남긴다
      sessionMod.markAuthExpired();
      sessionMod.clearSession();
      return null;
    };

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sessionMod.getCurrentSlot()).toBe(1);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);
    const errorBanner = host!.querySelector('[data-testid="workspace-switch-error"]');
    expect(errorBanner).not.toBeNull();
    expect(errorBanner!.className).not.toContain("border-danger");
    expect(errorBanner!.className).not.toContain("text-danger");
    expect(errorBanner!.className).toContain("border-line");
    expect(errorBanner!.textContent).toContain("베타엔지니어링 계정은 다시 로그인이 필요해요");
    expect(host!.querySelector('[data-testid="workspace-switch-retry"]')).toBeNull();
    expect(host!.querySelector('[data-testid="workspace-switch-reauth"]')?.textContent).toBe("다시 로그인");
    // 2번 타일은 reauth 상태로 남고, 닫기 버튼으로 배너를 걷을 수 있다
    expect(host!.querySelector('[data-workspace-slot="2"]')?.getAttribute("data-account-state")).toBe("reauth");

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="workspace-switch-dismiss"]')!.click();
    });
    expect(host!.querySelector('[data-testid="workspace-switch-error"]')).toBeNull();

    // reauth 타일을 다시 누르면 앞 화면을 지우지 않고 바로 재로그인 안내를 보인다
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
    });
    expect(sessionMod.getCurrentSlot()).toBe(1);
    const reauthButton = host!.querySelector<HTMLButtonElement>('[data-testid="workspace-switch-reauth"]');
    expect(reauthButton).not.toBeNull();

    // 「다시 로그인」을 누르면 기존 로그인 화면(ConnectPage)이 서버 주소 · 기억된 이메일 · 워크스페이스 ID만 채워 열린다(비밀번호 비움)
    await act(async () => {
      reauthButton!.click();
    });
    expect(host!.querySelector('[data-testid="onboarding-sign-in"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="connect-server-chip-host"]')?.textContent).toBe("oort.example.test");
    expect(host!.querySelector('[data-testid="connect-server-change"]')).toBeNull();
    const emailInput = host!.querySelector<HTMLInputElement>('[data-testid="login-email"]')!;
    const passwordInput = host!.querySelector<HTMLInputElement>('[data-testid="login-password"]')!;
    const workspaceInput = host!.querySelector<HTMLInputElement>('[data-testid="login-workspace"]')!;
    expect(emailInput.value).toBe("beta@example.test");
    expect(passwordInput.value).toBe("");
    // #6849: 칸은 날 ID가 아니라 이 기기 장부의 이름을 보이고 고칠 수 없다(보내는 값은 그대로 ID).
    expect(workspaceInput.value).toBe("베타엔지니어링");
    expect(workspaceInput.value).not.toBe(WS2);
    expect(workspaceInput.readOnly).toBe(true);
    expect(host!.querySelector("#connect-workspace-hint")?.textContent).toBe(
      "이 기기에 로그인해 두었던 워크스페이스예요. 다시 로그인할 때는 바꿀 수 없어요."
    );
    expect(host!.querySelector('[data-testid="login-workspace-toggle"]')).toBeNull();

    // 「뒤로」를 누르면 앞 워크스페이스(1번)가 그대로 유지된다
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="onboarding-back"]')!.click();
    });
    expect(sessionMod.getCurrentSlot()).toBe(1);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);

    // 다시 「다시 로그인」으로 들어가 비밀번호를 입력해 로그인하면 2번 타일이 ok로 돌아오고 2번 워크스페이스가 열린다
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
    });
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="workspace-switch-reauth"]')!.click();
    });
    const pw = host!.querySelector<HTMLInputElement>('[data-testid="login-password"]')!;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeSetter.call(pw, "pw-reauth");
      pw.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="login-submit"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sessionMod.getCurrentSlot()).toBe(2);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
    const recoveredTile = host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]');
    expect(recoveredTile?.getAttribute("data-account-state")).toBe("ok");
    expect(recoveredTile?.getAttribute("aria-current")).toBe("true");
    expect(recoveredTile?.className).not.toContain("border-dashed");
  });

  it("전환 중 다른 타일(3번)을 누르면 마지막 선택이 이기고, 3번도 실패하면 최초 출발 칸(1번)으로 돌아온다", async () => {
    await mountOnSlot1();

    const gate2 = deferred<LoginResponse | null>();
    const gate3 = deferred<LoginResponse | null>();
    mocks.restoreImpl = () =>
      sessionMod.getCurrentSlot() === 2 ? gate2.promise : gate3.promise;

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="2"]')!.click();
    });
    expect(sessionMod.getCurrentSlot()).toBe(2);
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();

    // 전환 중 3번 타일 클릭 → 마지막 선택(3번)이 이긴다
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="3"]')!.click();
    });
    expect(sessionMod.getCurrentSlot()).toBe(3);

    // 2번의 늦은 응답은 무시된다
    await act(async () => {
      gate2.resolve(SESSION_2);
      await gate2.promise;
      await Promise.resolve();
    });
    expect(sessionMod.getCurrentSlot()).toBe(3);
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();

    // 3번이 실패하면 2번이 아니라 최초 출발 칸(1번)으로 복귀한다
    await act(async () => {
      gate3.resolve(null);
      await gate3.promise;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionMod.getCurrentSlot()).toBe(1);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);
    expect(host!.querySelector('[data-testid="workspace-switch-error"]')?.textContent).toContain("감마플랫폼");
  });
});

describe("장부 이름 사본과 스냅샷 참조 안정성", () => {
  it("같은 이름 갱신은 스냅샷 참조를 유지하고 기존 단일 로그인 열쇠를 건드리지 않는다", () => {
    const rawSessionBefore = localStorage.getItem("momo.web.session.v1");
    const firstSnap = sessionMod.getRailAccountsSnapshot();
    sessionMod.updateLedgerWorkspaceCopy(1, WS1, { workspaceName: "알파디자인팀" });
    expect(sessionMod.getRailAccountsSnapshot()).toBe(firstSnap);

    sessionMod.updateLedgerWorkspaceCopy(1, WS1, { workspaceName: "새이름팀" });
    const updatedSnap = sessionMod.getRailAccountsSnapshot();
    expect(updatedSnap).not.toBe(firstSnap);
    expect(updatedSnap.accounts[0]?.workspaceName).toBe("새이름팀");
    expect(localStorage.getItem("momo.web.session.v1")).toBe(rawSessionBefore);
  });
});

// =============================================================================
// #6849 (ADR-0227 D8 · I-8) — 로그인한 채 「워크스페이스 추가」가 계정을 더한다. 대화상자가 하는 일 그대로
// (`beginWorkspaceAdd` → `addAccount` → `endWorkspaceAdd`)를 실제 App · session.ts 위에서 돌린다.
// =============================================================================

async function addLikeTheDialog(
  credentials: { email: string; password: string; workspace?: string },
  label: string
) {
  const fromSlot = sessionMod.getCurrentSlot();
  expect(beginWorkspaceAdd({ fromSession: SESSION_1, fromSlot, targetLabel: label })).toBe(true);
  try {
    return await sessionMod.addAccount(credentials);
  } finally {
    endWorkspaceAdd();
  }
}

describe("#6849 — 로그아웃 없이 더하기: 타일 +1 · 새 워크스페이스로 전환 · 앞 계정 그대로", () => {
  it("더한 순간 앞 셸이 내려가고(첫 그림부터 앞 내용 0) 새 칸이 열린다. 방금 받은 로그인을 써서 회전을 더 하지 않는다", async () => {
    await mountOnSlot1();
    const restoresBefore = mocks.restoreCalls;
    const gate = deferred<unknown[]>();
    mocks.listChannelsImpl = () => gate.promise;
    let result: Awaited<ReturnType<typeof addLikeTheDialog>> | null = null;

    await act(async () => {
      result = await addLikeTheDialog({ email: "delta@example.test", password: "pw", workspace: "delta" }, "delta");
      await Promise.resolve();
    });

    expect(result).toEqual({ kind: "added", slot: 4 });
    expect(sessionMod.getCurrentSlot()).toBe(4);
    // 전환 상태로 올라가 앞 워크스페이스의 셸 · 대화 · 초안이 DOM에 없다(첫 내용 응답 전).
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="active-app-shell"]')).toBeNull();
    expect(host!.textContent).not.toContain("알파 비밀 회의 안건");
    expect(host!.textContent).not.toContain("알파 작성 중인 초안");
    expect(mocks.realtimeDisposed).toContain(WS1);

    await act(async () => {
      gate.resolve([]);
      await gate.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS4);
    // 더하기가 받은 로그인으로 열었다: 새 칸에서 복원 회전을 하지 않았다.
    expect(mocks.restoreCalls).toBe(restoresBefore);
    // 타일이 하나 늘고, 앞 계정(1번)은 로그인한 채 그대로다.
    const tiles = host!.querySelectorAll("[data-workspace-slot]");
    expect(tiles.length).toBe(4);
    expect(host!.querySelector('[data-workspace-slot="4"]')?.getAttribute("aria-current")).toBe("true");
    expect(host!.querySelector('[data-workspace-slot="1"]')?.getAttribute("data-account-state")).toBe("ok");

    // 앞 타일로 돌아가면 다시 로그인 없이 열린다(복원이 그 칸의 토큰으로 돈다).
    mocks.restoreImpl = async () => (sessionMod.getCurrentSlot() === 1 ? SESSION_1 : null);
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="1"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS1);
    expect(host!.querySelector('[data-testid="onboarding-sign-in"]')).toBeNull();
  });

  it("이미 이 기기에 든 계정을 다시 더하면 타일 수는 그대로이고 그 계정으로 바뀐다", async () => {
    await mountOnSlot1();
    mocks.restoreImpl = async () => (sessionMod.getCurrentSlot() === 2 ? SESSION_2 : null);
    let result: Awaited<ReturnType<typeof addLikeTheDialog>> | null = null;
    await act(async () => {
      result = await addLikeTheDialog({ email: "beta@example.test", password: "pw", workspace: "beta" }, "beta");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result).toEqual({ kind: "existing", slot: 2 });
    expect(sessionMod.getCurrentSlot()).toBe(2);
    expect(host!.querySelectorAll("[data-workspace-slot]").length).toBe(3);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
  });

  it("더하다 거절되면(틀린 비밀번호) 지금 워크스페이스의 화면 · 세션 · 칸은 그대로다", async () => {
    await mountOnSlot1();
    const shellBefore = host!.querySelector('[data-testid="active-app-shell"]');
    const ledgerBefore = localStorage.getItem("momo.accounts.ledger.v1");
    await act(async () => {
      await expect(
        addLikeTheDialog({ email: "delta@example.test", password: "wrong", workspace: "delta" }, "delta")
      ).rejects.toThrow();
    });
    expect(sessionMod.getCurrentSlot()).toBe(1);
    expect(host!.querySelector('[data-testid="workspace-switching"]')).toBeNull();
    // 같은 셸 노드가 그대로다(내렸다 다시 세우지도 않았다).
    expect(host!.querySelector('[data-testid="active-app-shell"]')).toBe(shellBefore);
    expect(host!.querySelectorAll("[data-workspace-slot]").length).toBe(3);
    expect(sessionMod.getAccessToken()).toBe("at-1");
    if (ledgerBefore !== null) expect(localStorage.getItem("momo.accounts.ledger.v1")).toBe(ledgerBefore);
  });

  it("더하기가 아닌 칸 바뀜(타일 누름)은 더하기 표지를 쓰지 않는다: 끝난 더하기 뒤의 전환은 평소대로 복원한다", async () => {
    await mountOnSlot1();
    const restoresBefore = mocks.restoreCalls;
    mocks.restoreImpl = async () => (sessionMod.getCurrentSlot() === 3 ? SESSION_3 : null);
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-workspace-slot="3"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.restoreCalls).toBe(restoresBefore + 1);
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS3);
  });
});

describe("#7173 — 레일 메뉴로 지금 워크스페이스에서 로그아웃: 남은 칸으로, 돌아갈 곳이 없으면 로그인 화면", () => {
  async function flush() {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  }

  function startSignOutOfSlot1(): ReturnType<typeof signOutOfWorkspace> {
    const logoutCurrent = vi.fn();
    const landing = signOutOfWorkspace(1, { session: SESSION_1, logoutCurrent });
    expect(logoutCurrent).not.toHaveBeenCalled();
    return landing;
  }

  it("복원이 되면 남은 칸(2번)의 셸이 서고, 지운 칸의 이름 · 대화 · 초안과 장부 줄이 0이다", async () => {
    await mountOnSlot1();
    const gate = deferred<LoginResponse | null>();
    mocks.restoreImpl = () => gate.promise;
    await act(async () => {
      expect(startSignOutOfSlot1()).toBe("switched");
    });
    expect(host!.querySelector('[data-testid="workspace-switching"]')).not.toBeNull();
    expect(host!.innerHTML).not.toContain("알파 비밀 회의 안건");
    expect(sessionMod.getAccountLedger()?.rows.some((row) => row.slot === 1 && !row.removing)).toBe(false);
    await act(async () => {
      gate.resolve(SESSION_2);
      await gate.promise;
      await flush();
    });
    expect(host!.querySelector('[data-testid="active-app-shell"]')?.getAttribute("data-workspace-id")).toBe(WS2);
    expect(host!.innerHTML).not.toContain("알파디자인팀");
    expect(host!.innerHTML).not.toContain("알파 비밀 회의 안건");
    expect(host!.innerHTML).not.toContain("알파 작성 중인 초안");
    expect(host!.querySelector('[data-workspace-slot="1"]')).toBeNull();
    expect(host!.querySelector('[data-testid="workspace-switch-error"]')).toBeNull();
  });

  it("남은 칸 복원이 실패하면(서버 꺼짐) 「복원 중」에 머물지 않고 로그인 화면이다", async () => {
    await mountOnSlot1();
    const gate = deferred<LoginResponse | null>();
    mocks.restoreImpl = () => gate.promise;
    await act(async () => {
      startSignOutOfSlot1();
    });
    await act(async () => {
      gate.reject(new Error("unreachable"));
      await gate.promise.catch(() => undefined);
      await flush();
    });
    expect(host!.querySelector('[data-testid="workspace-switching"]')).toBeNull();
    expect(host!.querySelector('[data-testid="session-restoring"]')).toBeNull();
    expect(host!.querySelector('[data-testid="login-email"]')).not.toBeNull();
    expect(host!.innerHTML).not.toContain("알파디자인팀");
  });

  it("느림 안내의 「이전 워크스페이스로 돌아가기」도 돌아갈 곳이 없으면 로그인 화면이다(갇히지 않음)", async () => {
    await mountOnSlot1();
    const gate = deferred<LoginResponse | null>();
    mocks.restoreImpl = () => gate.promise;
    await act(async () => {
      startSignOutOfSlot1();
    });
    await act(async () => {
      cancelSlowWorkspaceSwitch();
      await flush();
    });
    expect(host!.querySelector('[data-testid="workspace-switching"]')).toBeNull();
    expect(host!.querySelector('[data-testid="session-restoring"]')).toBeNull();
    expect(host!.querySelector('[data-testid="login-email"]')).not.toBeNull();
    gate.resolve(null);
  });
});
