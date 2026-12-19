// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, type UseQueryResult } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkHost } from "@momo/core/features/settings/api";
import type { LocalWorkHostStatus } from "@momo/core/features/settings/thisMacHost";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// =============================================================================
// #2778 설정 › 기기 › 이 맥의 작업 호스트 (#3578 S4가 코드 실행 호스트에서 옮겼다).
//
// 사보타주로 붉어지는 규율:
//   ① 「등록됐지만 오프라인」과 「아직 없음」이 같은 화면이 되면
//   ② 등록 해제가 서버 해지보다 로컬 삭제를 먼저 하면
//   ③ 등록에 이 세션의 토큰·워크스페이스·서버가 아닌 값이 실리면
// =============================================================================

const WS = "0f8fad5b-d9cb-469f-a165-70867728950e";
const HOST = "019a0000-0000-7000-8000-00000000abcd";
const ORIGIN = "https://oort-team.example";

const calls: string[] = [];
const bridge = vi.hoisted(() => ({
  status: vi.fn(),
  register: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  forget: vi.fn(),
  syncTools: vi.fn(),
}));
const revoke = vi.hoisted(() => vi.fn());
const fetchWorkSessionsMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", () => ({ desktopWorkHost: bridge, isDesktop: () => true }));
// The account on screen and the device's ledger (ADR-0227 마3-23). Slot 1 = one sign-in.
const accounts = vi.hoisted(() => ({ slot: 1, ledger: null as unknown }));
vi.mock("@/lib/session", async (importOriginal) => {
  type Line = { slot: number; generation: string; origin: string; workspaceId: string; memberId: string; removing?: true };
  const claimOf = (slot: number) => {
    const line = ((accounts.ledger as { rows?: Line[] } | null)?.rows ?? []).find((each) => each.slot === slot);
    return line && !line.removing
      ? { slot: line.slot, generation: line.generation, workspaceId: line.workspaceId, memberId: line.memberId, origin: line.origin }
      : null;
  };
  return {
    ...(await importOriginal<typeof import("@/lib/session")>()),
    getCurrentSlot: () => accounts.slot,
    getAccountLedger: () => accounts.ledger,
    accountClaimOf: claimOf,
    currentAccountClaim: () => claimOf(accounts.slot),
  };
});
const pinned = vi.hoisted(() => ({ origin: "https://oort-team.example" }));
vi.mock("@momo/core/lib/requestBinding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/requestBinding")>()),
  bindCredential: () => ({
    token: "access-token-of-sj",
    base: ORIGIN,
    pin: { origin: pinned.origin, pageOrigin: ORIGIN },
  }),
}));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  resolveServerBaseUrl: () => ORIGIN,
  revokeWorkHost: revoke,
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchWorkSessions: (...args: unknown[]) => fetchWorkSessionsMock(...args),
}));

import { ThisMacHostBlock } from "./ThisMacHostBlock";

function local(over: Partial<LocalWorkHostStatus> = {}): LocalWorkHostStatus {
  return {
    sidecar: true,
    registered: { hostId: HOST, workspaceId: WS, ownerMemberId: "m1", serverUrl: ORIGIN },
    running: true,
    heartbeat: { lastOkAtMs: Date.now(), failing: false },
    adapters: [
      { key: "claude", executable: "/opt/homebrew/bin/claude-agent-acp", found: true },
      { key: "codex", executable: "codex-acp", found: false },
    ],
    allowedTools: ["claude"],
    workFolder: "/Users/me/oort-work",
    displayNameSuggestion: "지후의 MacBook Pro",
    ...over,
  };
}

function row(over: Partial<WorkHost> = {}): WorkHost {
  return {
    id: HOST,
    workspaceId: WS,
    scope: "member",
    ownerMemberId: "m1",
    type: "workd",
    displayName: "지후 맥북, 집 작업실",
    publicKey: "PK",
    capabilities: {},
    createdAtMs: 1,
    online: true,
    lastSeenAtMs: Date.now() - 5 * 60_000,
    ...over,
  };
}

let root: Root;
let container: HTMLDivElement;
let ko: AppLocale;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

beforeEach(() => {
  accounts.slot = 1;
  // One sign-in: the account that registered this Mac in the fixtures below.
  accounts.ledger = { version: 1, lastSlot: 1, rows: [{ slot: 1, generation: "g1", origin: ORIGIN, workspaceId: WS, memberId: "m1", addedAtMs: 1, state: "ok" }] };
  calls.length = 0;
  for (const fn of Object.values(bridge)) fn.mockReset();
  revoke.mockReset();
  fetchWorkSessionsMock.mockReset();
  fetchWorkSessionsMock.mockResolvedValue([]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(
  status: LocalWorkHostStatus,
  hosts: WorkHost[] | undefined,
  offline = false,
  workspaceId = WS,
  locale: AppLocale = ko
) {
  bridge.status.mockResolvedValue(status);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const query = { data: hosts } as UseQueryResult<WorkHost[], unknown>;
  await act(async () => {
    root.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(ThisMacHostBlock, { workspaceId, hosts: query, offline })
        ),
      })
    );
  });
  await flush();
}

const state = () => container.querySelector("[data-testid=this-mac]")?.getAttribute("data-this-mac-state");
const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(element: HTMLElement | null) {
  expect(element).not.toBeNull();
  // 첫 act에서 비동기 핸들러·TanStack Query 마이크로태스크를 먼저 비워 notifyManager의
  // setTimeout(0)을 큐에 올린 뒤, 다음 flush의 setTimeout(0)이 그 뒤에 서게 한다.
  await act(async () => {
    element!.click();
  });
  await flush();
}

describe("이 맥 — 네 상태가 서로 다른 문장과 행동을 갖는다", () => {
  it("아직 없음: 등록 양식, 찾은 도구와 작업 폴더를 보인다", async () => {
    await render(local({ registered: null }), []);
    expect(state()).toBe("not_registered");
    expect(container.textContent).toContain("이 맥은 아직 작업 호스트가 아니에요.");
    expect(container.textContent).toContain("claude");
    expect(container.textContent).not.toContain("codex,");
    expect(container.textContent).toContain("/Users/me/oort-work");
    expect(byTestId("this-mac-register-submit")?.textContent).toBe("이 맥을 호스트로 등록");
  });

  it("등록됐지만 꺼져 있음: 켜기, 「아직 없음」 문장은 없다", async () => {
    await render(local({ running: false, heartbeat: null }), [row({ online: false })]);
    expect(state()).toBe("offline");
    expect(container.textContent).toContain("등록됨, 꺼져 있음");
    expect(container.textContent).not.toContain("아직 작업 호스트가 아니에요");
    expect(byTestId("this-mac-start")?.textContent).toBe("작업 호스트 켜기");
    bridge.start.mockResolvedValue(local());
    await click(byTestId("this-mac-start"));
    expect(bridge.start).toHaveBeenCalledTimes(1);
  });

  it("켜져 있지만 서버에 닿지 못함: 이유와 마지막 연결을 말한다", async () => {
    await render(
      local({ heartbeat: { lastOkAtMs: null, failing: true } }),
      [row({ online: false })]
    );
    expect(container.textContent).toContain("등록됨, 오프라인");
    expect(byTestId("this-mac-sentence")?.textContent).toContain("서버에 닿지 못하고 있어요. 마지막 연결 5분 전.");
    expect(byTestId("this-mac-restart")).not.toBeNull();
  });

  it("온라인: 서버 목록의 이름과 끄기", async () => {
    await render(local(), [row()]);
    expect(state()).toBe("online");
    expect(container.textContent).toContain("지후 맥북, 집 작업실");
    expect(container.textContent).toContain("온라인");
    expect(byTestId("this-mac-stop")).not.toBeNull();
  });

  it("해지됨: 등록 정보 지우기만 권한다", async () => {
    await render(local(), [row({ revokedAtMs: 1 })]);
    expect(state()).toBe("revoked");
    expect(byTestId("this-mac-revoked")).not.toBeNull();
  });

  it("어댑터가 없으면 등록 대신 설치 안내와 다시 확인", async () => {
    await render(
      local({ registered: null, adapters: [{ key: "claude", executable: "claude-agent-acp", found: false }] }),
      []
    );
    expect(byTestId("this-mac-no-adapter")).not.toBeNull();
    expect(byTestId("this-mac-register-submit")).toBeNull();
  });
});

describe("등록과 해제의 순서", () => {
  it("등록은 이 세션의 서버·워크스페이스·토큰과 적은 이름을 싣는다", async () => {
    await render(local({ registered: null }), []);
    bridge.register.mockResolvedValue(local());
    await click(byTestId("this-mac-register-submit"));
    expect(bridge.register).toHaveBeenCalledWith(
      {
        serverUrl: ORIGIN,
        workspaceId: WS,
        displayName: "지후의 MacBook Pro",
        accessToken: "access-token-of-sj",
      },
      // The registering account: its slot, generation and identity (ADR-0227 마3-23).
      { slot: 1, generation: "g1", workspaceId: WS, memberId: "m1", origin: ORIGIN }
    );
  });

  it("토큰이 고정된 서버가 아닌 곳으로는 셸에 등록을 맡기지 않는다 (ADR-0227 I-1)", async () => {
    pinned.origin = "https://another-team.example";
    try {
      await render(local({ registered: null }), []);
      await click(byTestId("this-mac-register-submit"));
      expect(bridge.register).not.toHaveBeenCalled();
    } finally {
      pinned.origin = ORIGIN;
    }
  });

  it("등록 실패는 셸 코드가 아니라 문장으로", async () => {
    await render(local({ registered: null }), []);
    bridge.register.mockRejectedValue("no_acp_adapter");
    await click(byTestId("this-mac-register-submit"));
    expect(byTestId("this-mac-register-error")?.textContent).toContain("ACP 어댑터를 찾지 못했어요");
  });

  it("해제는 서버 해지가 먼저, 그다음 로컬 삭제", async () => {
    await render(local(), [row()]);
    revoke.mockImplementation(async () => {
      calls.push("revoke");
    });
    bridge.forget.mockImplementation(async () => {
      calls.push("forget");
      return local({ registered: null, running: false, heartbeat: null });
    });
    await click(byTestId("this-mac-unregister"));
    const confirm = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "등록 해제" && button.getAttribute("data-testid") !== "this-mac-unregister"
    );
    await click(confirm ?? null);
    expect(calls).toEqual(["revoke", "forget"]);
    expect(revoke).toHaveBeenCalledWith(WS, HOST);
  });

  it("서버 해지가 실패하면 로컬 키는 지우지 않는다", async () => {
    await render(local(), [row()]);
    revoke.mockRejectedValue(new Error("HTTP 500"));
    await click(byTestId("this-mac-unregister"));
    const confirm = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "등록 해제" && button.getAttribute("data-testid") !== "this-mac-unregister"
    );
    await click(confirm ?? null);
    expect(bridge.forget).not.toHaveBeenCalled();
    expect(byTestId("this-mac-action-error")).not.toBeNull();
  });
});

// ADR-0227 마3-23 (#6176): 이 맥을 등록한 계정(칸)만 켜고 · 끄고 · 해제한다. 다른 계정의 화면은 누구의 것인지만 말한다.
describe("이 맥을 등록한 계정", () => {
  const ledger = {
    version: 1,
    lastSlot: 2,
    rows: [
      { slot: 1, generation: "g1", origin: ORIGIN, workspaceId: WS, memberId: "m1", workspaceName: "도현 팀", addedAtMs: 1, state: "ok" },
      { slot: 2, generation: "g2", origin: ORIGIN, workspaceId: "0f8fad5b-d9cb-469f-a165-70867728950f", memberId: "m2", addedAtMs: 2, state: "ok" },
    ],
  };

  it("다른 계정이 등록한 맥: 그 계정에 등록됐다는 것만 서고, 켜기 · 끄기 · 해제는 없다", async () => {
    accounts.slot = 2;
    accounts.ledger = ledger;
    await render(local(), [row()]);
    expect(state()).toBe("other_account");
    expect(byTestId("this-mac-other-account")?.textContent).toContain("도현 팀");
    for (const id of ["this-mac-stop", "this-mac-start", "this-mac-unregister", "this-mac-elsewhere-forget"]) {
      expect(byTestId(id)).toBeNull();
    }
  });

  it("등록한 계정(칸 2)의 명령에는 그 칸 · 세대 · 신원이 실린다", async () => {
    accounts.slot = 2;
    accounts.ledger = ledger;
    const ws2 = "0f8fad5b-d9cb-469f-a165-70867728950f";
    await render(
      local({ registered: { hostId: HOST, workspaceId: ws2, ownerMemberId: "m2", serverUrl: ORIGIN, accountSlot: 2, accountGeneration: "g2" } }),
      [row({ workspaceId: ws2 })],
      false,
      ws2
    );
    expect(state()).toBe("online");
    bridge.stop.mockResolvedValue(local({ running: false, heartbeat: null }));
    await click(byTestId("this-mac-stop"));
    expect(bridge.stop).toHaveBeenCalledWith({ slot: 2, generation: "g2", workspaceId: ws2, memberId: "m2", origin: ORIGIN, hostId: HOST });
  });

  // 칸 번호는 다음에 더한 계정이 다시 쓴다: 같은 칸 번호라도 세대가 다르면 등록한 계정이 아니다.
  it("칸 2를 비우고 다시 채운 계정은 세대가 달라 등록한 계정으로 통하지 않는다 — 등록 정보 지우기만 열린다", async () => {
    accounts.slot = 2;
    accounts.ledger = {
      ...ledger,
      rows: [ledger.rows[0], { ...ledger.rows[1], generation: "g2-new", workspaceId: WS, memberId: "m9" }],
    };
    await render(local({ registered: { hostId: HOST, workspaceId: WS, ownerMemberId: "m9", serverUrl: ORIGIN, accountSlot: 2, accountGeneration: "g2" } }), [row()]);
    expect(byTestId("this-mac-orphan")).not.toBeNull();
    for (const id of ["this-mac-stop", "this-mac-start", "this-mac-unregister"]) expect(byTestId(id)).toBeNull();
    bridge.forget.mockResolvedValue(local({ registered: null }));
    await click(byTestId("this-mac-orphan-forget"));
    await click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "지우기") ?? null);
    expect(bridge.forget).toHaveBeenCalledWith({ slot: 2, generation: "g2-new", workspaceId: WS, memberId: "m9", origin: ORIGIN }, true, HOST);
  });

  // 한 번에 한 사람만 로그인해도 같은 칸 1을 쓴다: 앞 사람이 등록한 맥은 다음 사람의 것이 아니다.
  it("칸 1에 다음 사람이 로그인하면 앞 사람이 등록한 맥을 켜거나 끄지 못한다", async () => {
    accounts.ledger = { version: 1, lastSlot: 1, rows: [{ slot: 1, generation: "g1b", origin: ORIGIN, workspaceId: WS, memberId: "m7", addedAtMs: 1, state: "ok" }] };
    await render(local(), [row()]);
    expect(byTestId("this-mac-orphan")).not.toBeNull();
    expect(byTestId("this-mac-stop")).toBeNull();
  });
});

// 수리 3회차 (#6176, 코드 r3 High 5 · 6 · 보안 r3 S8): 명령은 판정한 등록과 그 계정의 서버를 싣고,
// 읽지 못한 등록은 「등록 안 됨」이 아니라 읽지 못했다고 말하며 지우기만 연다.
describe("이 맥의 등록 — 판정한 등록 · 서버 · 읽지 못한 기록", () => {
  const confirmForget = async () =>
    click(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "지우기") ?? null);

  it("장부 줄이 없는 화면에서도 지울 등록을 지정해요", async () => {
    accounts.ledger = { version: 1, lastSlot: 1, rows: [] };
    await render(local(), [row()]);
    bridge.forget.mockResolvedValue(local({ registered: null }));
    await click(byTestId("this-mac-orphan-forget"));
    await confirmForget();
    expect(bridge.forget).toHaveBeenCalledWith(null, true, HOST);
  });

  it("등록한 계정의 명령은 판정한 등록(호스트 id)과 그 계정의 서버를 싣는다", async () => {
    await render(local(), [row()]);
    bridge.stop.mockResolvedValue(local({ running: false, heartbeat: null }));
    await click(byTestId("this-mac-stop"));
    expect(bridge.stop).toHaveBeenCalledWith({ slot: 1, generation: "g1", workspaceId: WS, memberId: "m1", origin: ORIGIN, hostId: HOST });
  });

  it("다른 서버에서 같은 id로 로그인한 계정은 등록한 계정이 아니다 — 켜고 끄지 못한다", async () => {
    accounts.ledger = { version: 1, lastSlot: 1, rows: [{ slot: 1, generation: "g1", origin: "https://elsewhere.example", workspaceId: WS, memberId: "m1", addedAtMs: 1, state: "ok" }] };
    await render(local(), [row()]);
    expect(byTestId("this-mac-stop")).toBeNull();
    expect(byTestId("this-mac-orphan")).not.toBeNull();
  });

  it("셸이 등록 계정 기록을 읽지 못했으면 어느 계정에도 켜고 끄는 명령을 내주지 않는다 — 읽지 못했다고 말하고 지우기만", async () => {
    await render(local({ registered: { hostId: HOST, workspaceId: WS, ownerMemberId: "m1", serverUrl: ORIGIN, ownerRecordUnreadable: true } }), [row()]);
    expect(byTestId("this-mac-unreadable")).not.toBeNull();
    for (const id of ["this-mac-stop", "this-mac-start", "this-mac-unregister", "this-mac-register"]) expect(byTestId(id)).toBeNull();
    bridge.forget.mockResolvedValue(local({ registered: null }));
    await click(byTestId("this-mac-unreadable-forget"));
    await confirmForget();
    expect(bridge.forget).toHaveBeenCalledWith({ slot: 1, generation: "g1", workspaceId: WS, memberId: "m1", origin: ORIGIN }, true, HOST);
  });

  it("등록 본체를 읽지 못하면 새 등록 양식 대신 읽지 못했다고 말하고 지우기만 연다", async () => {
    await render(local({ registered: null, registrationUnreadable: true }), [row()]);
    expect(byTestId("this-mac-unreadable")).not.toBeNull();
    expect(byTestId("this-mac-register")).toBeNull();
    expect(byTestId("this-mac-name")).toBeNull();
    bridge.forget.mockResolvedValue(local({ registered: null }));
    await click(byTestId("this-mac-unreadable-forget"));
    await confirmForget();
    expect(bridge.forget).toHaveBeenCalledWith({ slot: 1, generation: "g1", workspaceId: WS, memberId: "m1", origin: ORIGIN }, true, undefined);
  });

  it("내 등록이 해지됐을 때의 지우기는 주인 없는 등록의 정리로 나가지 않는다", async () => {
    await render(local(), []);
    expect(state()).toBe("revoked");
    bridge.forget.mockResolvedValue(local({ registered: null }));
    await click(byTestId("this-mac-revoked-forget"));
    await confirmForget();
    expect(bridge.forget).toHaveBeenCalledWith({ slot: 1, generation: "g1", workspaceId: WS, memberId: "m1", origin: ORIGIN, hostId: HOST }, false);
  });
});

// #7704: 설정 › 기기 「이 맥」의 허용 도구 줄과 「다시 맞추기」
describe("허용 도구 줄과 다시 맞추기 (#7704)", () => {
  const bothFound = [
    { key: "claude", executable: "/opt/homebrew/bin/claude-agent-acp", found: true },
    { key: "codex", executable: "/opt/homebrew/bin/codex-acp", found: true },
  ];

  it("등록된 허용 도구만 보이고, 찾았지만 허용 목록에 없는 도구가 있으면 「다시 맞추기」가 선다", async () => {
    await render(local({ adapters: bothFound, allowedTools: ["claude"] }), [row()]);
    expect(byTestId("this-mac-allowed-tools")?.textContent).toBe("claude");
    expect(byTestId("this-mac-sync-tools")?.textContent).toBe("다시 맞추기");
    // 화면 열기 · 상태 읽기만으로는 0번 호출된다.
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);
  });

  it("모든 찾은 도구가 이미 허용 목록에 있으면 「다시 맞추기」가 서지 않는다", async () => {
    await render(local({ adapters: bothFound, allowedTools: ["claude", "codex"] }), [row()]);
    expect(byTestId("this-mac-allowed-tools")?.textContent).toBe("claude, codex");
    expect(byTestId("this-mac-sync-tools")).toBeNull();
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);
  });

  it("등록 전 화면은 찾은 도구를 보이고 「다시 맞추기」는 서지 않는다", async () => {
    await render(local({ registered: null, adapters: bothFound, allowedTools: null }), []);
    expect(byTestId("this-mac-allowed-tools")?.textContent).toBe("claude, codex");
    expect(byTestId("this-mac-sync-tools")).toBeNull();
  });

  it("불러오는 중 상태에서는 뼈대가 서고 「다시 맞추기」가 호출되지 않는다", async () => {
    bridge.status.mockReturnValue(new Promise(() => {}));
    const pendingClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            QueryClientProvider,
            { client: pendingClient },
            createElement(ThisMacHostBlock, {
              workspaceId: WS,
              hosts: { data: [row()] } as UseQueryResult<WorkHost[], unknown>,
              offline: false,
            })
          ),
        })
      );
    });
    expect(byTestId("this-mac-card")).not.toBeNull();
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);
  });

  it("맞추는 중 · 실패 · 맞춘 뒤 상태가 서고, 사람이 누를 때만 호출된다", async () => {
    await render(local({ adapters: bothFound, allowedTools: ["claude"] }), [row()]);
    let rejectSync!: (reason: unknown) => void;
    bridge.syncTools.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSync = reject;
        })
    );
    await click(byTestId("this-mac-sync-tools"));
    expect(bridge.syncTools).toHaveBeenCalledTimes(1);
    expect(bridge.syncTools).toHaveBeenCalledWith({
      slot: 1,
      generation: "g1",
      workspaceId: WS,
      memberId: "m1",
      origin: ORIGIN,
      hostId: HOST,
    });
    expect(byTestId("this-mac-sync-tools")?.textContent).toBe("맞추는 중");
    expect(byTestId("this-mac-sync-tools")?.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      rejectSync("sync_tools_empty");
    });
    await flush();
    expect(byTestId("this-mac-tools-error")?.textContent).toContain("허용 목록을 바꾸지 않았어요");

    // 맞춘 뒤
    bridge.status.mockResolvedValue(local({ adapters: bothFound, allowedTools: ["claude", "codex"] }));
    bridge.syncTools.mockResolvedValue({ allowedTools: ["claude", "codex"], running: true });
    await click(byTestId("this-mac-sync-tools"));
    expect(bridge.syncTools).toHaveBeenCalledTimes(2);
    expect(byTestId("this-mac-allowed-tools")?.textContent).toBe("claude, codex");
    expect(byTestId("this-mac-sync-tools")).toBeNull();
    expect(byTestId("this-mac-tools-synced")?.textContent).toBe("허용 도구를 다시 맞췄어요.");
  });

  it("돌고 있는 원격 작업이 있으면 먼저 알리고 확인을 받은 뒤에만 다시 맞춘다", async () => {
    fetchWorkSessionsMock.mockResolvedValue([
      { id: "s1", hostId: HOST, status: "running", origin: "host" },
    ]);
    await render(local({ adapters: bothFound, allowedTools: ["claude"] }), [row()]);
    await click(byTestId("this-mac-sync-tools"));
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);
    expect(byTestId("this-mac-sync-tools-confirm-box")?.textContent).toContain("돌고 있는 원격 작업이 1개 있어요");

    // 취소하면 여전히 0번
    await click(byTestId("this-mac-sync-tools-cancel"));
    expect(byTestId("this-mac-sync-tools-confirm-box")).toBeNull();
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);

    // 다시 눌러 확인하면 1번 호출
    bridge.status.mockResolvedValue(local({ adapters: bothFound, allowedTools: ["claude", "codex"] }));
    bridge.syncTools.mockResolvedValue({ allowedTools: ["claude", "codex"], running: true });
    await click(byTestId("this-mac-sync-tools"));
    await click(byTestId("this-mac-sync-tools-confirm"));
    expect(bridge.syncTools).toHaveBeenCalledTimes(1);
  });

  it("원격 작업 조회가 실패하면 안전하게 먼저 묻고, 확인 상자가 열린 중 위 단추 재클릭을 막으며, 확인 뒤 실패 시 상자를 닫는다", async () => {
    fetchWorkSessionsMock.mockRejectedValue(new Error("network down"));
    await render(local({ adapters: bothFound, allowedTools: ["claude"] }), [row()]);
    await click(byTestId("this-mac-sync-tools"));
    expect(fetchWorkSessionsMock).toHaveBeenCalledTimes(1);
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);
    expect(byTestId("this-mac-sync-tools-confirm-box")?.textContent).toContain(
      "돌고 있는 원격 작업이 있는지 확인하지 못했어요"
    );

    // 확인 상자가 이미 열려 있을 때 위 단추를 다시 눌러도 재조회·재진입하지 않는다
    await click(byTestId("this-mac-sync-tools"));
    expect(fetchWorkSessionsMock).toHaveBeenCalledTimes(1);
    expect(bridge.syncTools).toHaveBeenCalledTimes(0);
    expect(byTestId("this-mac-sync-tools-confirm-box")).not.toBeNull();

    // 확인 눌러 실행한 syncTools가 실패하면 확인 상자가 닫히고 오류 문구가 선다
    bridge.syncTools.mockRejectedValue("start_failed");
    await click(byTestId("this-mac-sync-tools-confirm"));
    expect(bridge.syncTools).toHaveBeenCalledTimes(1);
    expect(byTestId("this-mac-sync-tools-confirm-box")).toBeNull();
    expect(byTestId("this-mac-tools-error")).not.toBeNull();
  });

  it("영어 화면에는 새 문구에 한글이 0글자다", async () => {
    const en = await createAppLocale(
      {
        readPreference: () => "en-US",
        writePreference: () => undefined,
        readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
      },
      { loadCatalog: async () => enCatalog, applyLang: () => undefined }
    );
    fetchWorkSessionsMock.mockResolvedValue([
      { id: "s1", hostId: HOST, status: "running", origin: "host" },
    ]);
    await render(local({ adapters: bothFound, allowedTools: ["claude"] }), [row()], false, WS, en);
    expect(byTestId("this-mac-sync-tools")?.textContent).toBe("Sync again");
    expect(byTestId("this-mac-tools-row")?.textContent ?? "").not.toMatch(/[가-힣]/);

    await click(byTestId("this-mac-sync-tools"));
    expect(byTestId("this-mac-sync-tools-confirm-box")?.textContent ?? "").not.toMatch(/[가-힣]/);
  });
});
