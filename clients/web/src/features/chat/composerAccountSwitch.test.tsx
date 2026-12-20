// @vitest-environment jsdom

import { act, createElement, Fragment, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";

// =============================================================================
// #6368 수용기준 1 — 실제 <Composer> 컴포넌트가 AccountQueryProvider(<Fragment key={slot}>)
// 아래에서 계정을 두 번 왕복 전환할 때:
//   - switchAccount(2) 로 currentSlot 이 2로 바뀐 직후 1번 칸 <Composer>가 언마운트되며
//     정리 저장(save)이 돌아도, 1번 칸 열쇠에만 적히고 2번 칸으로 새지 않는다(음성 대조).
//   - 다시 1번·2번 칸으로 두 번 전환해도 원래 초안이 누락 없이 그대로 돌아온다(양성 대조).
// =============================================================================

const scheduledApi = vi.hoisted(() => ({
  listAllScheduledMessages: vi.fn(),
  createScheduledMessage: vi.fn(),
  updateScheduledMessage: vi.fn(),
  sendScheduledMessageNow: vi.fn(),
  deleteScheduledMessage: vi.fn(),
}));
vi.mock("@momo/core/features/scheduled/api", () => scheduledApi);

const api = vi.hoisted(() => ({
  listChannels: vi.fn(),
  fetchRoster: vi.fn(),
  createAttachmentUpload: vi.fn(),
  completeAttachmentUpload: vi.fn(),
  fetchWorkHosts: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

const transport = vi.hoisted(() => ({ putAttachmentBytes: vi.fn() }));
vi.mock("@/features/attachments/uploadTransport", () => transport);

import "@/lib/coreHost";
import "@/app/accountData";
import * as sessionMod from "@/lib/session";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { resetAttachmentDraftsForTest } from "@/features/attachments/draftStore";
import { resetSchedulerDisabledForTest } from "@/features/scheduled/useScheduled";
import { openDraftsForSignIn, readDraft } from "@/features/chat/draftStore";
import { Composer } from "./Composer";

const SERVER = "https://oort.example.test";
const WS1 = "00000000-0000-7000-8000-000000000001";
const WS2 = "00000000-0000-7000-8000-000000000002";
const CH = "00000000-0000-7000-8000-000000000201";
const M1 = "00000000-0000-7000-8000-000000000101";
const M2 = "00000000-0000-7000-8000-000000000102";

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

function memberFor(id: string, workspaceId: string, handle: string, displayName: string) {
  return { id, workspaceId, kind: "human" as const, displayName, handle };
}

function sessionContext(slot: 1 | 2): SessionContextValue {
  const workspaceId = slot === 1 ? WS1 : WS2;
  const member =
    slot === 1
      ? memberFor(M1, WS1, "alpha", "계정 하나")
      : memberFor(M2, WS2, "beta", "계정 둘");
  return {
    workspaceId,
    session: {
      accessToken: `at-${slot}`,
      refreshToken: `rt-${slot}`,
      realtimeWebSocketUrl: "wss://oort.example.test/ws",
      member,
    },
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  for (const fn of Object.values(scheduledApi)) fn.mockReset();
  for (const fn of Object.values(api)) fn.mockReset();
  api.listChannels.mockResolvedValue([]);
  api.fetchRoster.mockResolvedValue([]);
  api.fetchWorkHosts.mockResolvedValue([]);
  scheduledApi.listAllScheduledMessages.mockResolvedValue([]);
  transport.putAttachmentBytes.mockReset();
  resetSchedulerDisabledForTest();
  resetAttachmentDraftsForTest();
  onlineManager.setOnline(true);

  localStorage.setItem("momo.web.server.v1", SERVER);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/auth/login")
        ? new Response(
            JSON.stringify({
              accessToken: "at-2",
              refreshToken: "rt-2",
              realtimeWebSocketUrl: "wss://oort.example.test/ws",
              member: memberFor(M2, WS2, "beta", "계정 둘"),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        : new Response("{}", { status: 200 })
    )
  );

  sessionMod.applyLogin({
    accessToken: "at-1",
    refreshToken: "rt-1",
    realtimeWebSocketUrl: "wss://oort.example.test/ws",
    member: memberFor(M1, WS1, "alpha", "계정 하나"),
  } as never);
  openDraftsForSignIn(M1, 1);
  const added = await sessionMod.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
  expect(added).toEqual({ kind: "added", slot: 2 });
  openDraftsForSignIn(M2, 2);
  sessionMod.switchAccount(1);
});

afterEach(async () => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
  await sessionMod.forgetAllAccounts();
  vi.unstubAllGlobals();
});

describe("<Composer> 계정 전환 언마운트 격리 (#6368)", () => {
  it("계정 1에서 초안을 적은 뒤 계정 2로 두 번 왕복 전환해도 언마운트 저장이 새 칸으로 새지 않고 노출 0건·누락 0건이다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    let setActiveSlot!: (next: 1 | 2) => void;

    function SwitchableHarness() {
      const [slot, setSlot] = useState<1 | 2>(1);
      setActiveSlot = setSlot;
      const ws = slot === 1 ? WS1 : WS2;
      const channels: Channel[] = [{ id: CH, workspaceId: ws, kind: "public", name: "일반", muted: false } as Channel];
      return createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          { initialEntries: [`/c/${CH}`] },
          createElement(
            OpenAgentProfileContext.Provider,
            { value: () => undefined },
            // AccountQueryProvider 와 똑같이 key={slot}으로 아래 트리를 다시 붙인다.
            createElement(
              Fragment,
              { key: slot },
              createElement(
                SessionProvider,
                { value: sessionContext(slot) },
                createElement(Composer, {
                  workspaceId: ws,
                  channelId: CH,
                  directory: makeDirectory([]),
                  channels,
                  channelLabel: "일반",
                  recipient: "place",
                  dmAgent: null,
                  quote: null,
                  onCancelQuote: () => undefined,
                  onSend: () => undefined,
                })
              )
            )
          )
        )
      );
    }

    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    await act(async () => {
      mountedRoot?.render(createElement(SwitchableHarness));
    });

    const textarea = () => host!.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!;

    // 1) 계정 1에서 초안을 타이핑한다(글자마다 바로 저장되고, 아래 전환 때 언마운트 save도 마운트 시 잡은 칸으로 돈다).
    await act(async () => {
      setTextareaValue(textarea(), "계정1 언마운트 직전 초안");
    });
    expect(textarea().value).toBe("계정1 언마운트 직전 초안");

    // 2) 실제 앱과 같은 순서: switchAccount(2)로 currentSlot 이 먼저 2가 된 뒤 React 가 1번 칸을 언마운트하고 2번 칸을 마운트한다!
    await act(async () => {
      expect(sessionMod.switchAccount(2)).toBe(true);
      setActiveSlot(2);
    });
    // 음성 대조: 1번 칸의 언마운트 flush가 2번 칸의 저장소 어디로도 새지 않아야 한다.
    expect(textarea().value).toBe("");
    expect(readDraft(WS2, CH, Date.now(), 2)).toBe("");
    expect(readDraft(WS1, CH, Date.now(), 2)).toBe("");
    expect(Object.keys(localStorage).filter((key) => key.startsWith("momo.draft.v1.slot2:"))).toEqual([]);
    // 양성 대조: 1번 칸의 언마운트 flush가 1번 칸에 정상 저장돼 있어야 한다.
    expect(readDraft(WS1, CH, Date.now(), 1)).toBe("계정1 언마운트 직전 초안");

    // 3) 계정 2에서도 다른 초안을 타이핑하고 즉시 1번 칸으로 전환!
    await act(async () => {
      setTextareaValue(textarea(), "계정2 언마운트 직전 초안");
    });
    expect(textarea().value).toBe("계정2 언마운트 직전 초안");

    // 4) 두 번 왕복 전환 (2 → 1 → 2 → 1 → 2) 동안 노출 0건 · 누락 0건
    for (let round = 0; round < 2; round++) {
      await act(async () => {
        expect(sessionMod.switchAccount(1)).toBe(true);
        setActiveSlot(1);
      });
      expect(textarea().value).toBe("계정1 언마운트 직전 초안");

      await act(async () => {
        expect(sessionMod.switchAccount(2)).toBe(true);
        setActiveSlot(2);
      });
      expect(textarea().value).toBe("계정2 언마운트 직전 초안");
    }
  });
});
