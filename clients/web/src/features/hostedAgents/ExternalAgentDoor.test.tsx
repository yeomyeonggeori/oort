// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { ApiError } from "@momo/core/lib/api";
import { externalAgentEntry, type ExternalAgentStart } from "@momo/core/features/hostedAgents/entry";
import { ExternalAgentDoorProvider, useOpenExternalAgentDoor, type ExternalAgentDoorEntry } from "./ExternalAgentDoor";
import { OauthConnectDialog } from "./OauthConnectDialog";

// #6957 (시안 E-1a2 · E-7a): 걸음 창을 대화 위에서 여는 문. 시작 자리 다섯이 모두 같은 창을 열고, 첫 장 아래 왼쪽의
// 한 줄은 코어 판정의 갈래(채널이면 추가 요청, 없으면 1:1)를 따른다. 닫으면 연 자리로 돌아가고 쓰던 글은 그대로다.

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: vi.fn(),
}));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: () => true,
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-0000000000c1";
const DRAFT = "쓰다 만 글";

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useChannels: () => ({
    groups: {
      channels: [{ id: CH.toUpperCase(), workspaceId: WS, kind: "public", name: "dev", muted: false }],
      dms: [],
    },
  }),
}));

const session = {
  session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS } },
  workspaceId: WS,
} as unknown as SessionContextValue;

let ko: AppLocale;
let host: HTMLElement | null = null;
let root: Root | null = null;

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.mocked(listHostedConnections).mockReset().mockResolvedValue({ connections: [], oauthAvailable: true });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = root = null;
  document.body.innerHTML = "";
});

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function openEntry(start: ExternalAgentStart): ExternalAgentDoorEntry {
  const entry = externalAgentEntry({ role: "member", registrationEnabled: true, device: "desktop", start });
  if (entry.kind !== "open") throw new Error(`entry is ${entry.kind}`);
  return entry;
}

/** 대화 화면 대역: 입력 칸 하나와 입구 단추 하나. 문은 셸(공급자)에 있다. */
function Conversation({ entry }: { entry: ExternalAgentDoorEntry }) {
  const openDoor = useOpenExternalAgentDoor();
  const composer = useRef<HTMLTextAreaElement>(null);
  return createElement(
    "div",
    null,
    createElement("textarea", { ref: composer, "data-testid": "composer", defaultValue: DRAFT }),
    createElement("button", {
      type: "button",
      "data-testid": "entry",
      onClick: () => openDoor?.({ entry, opener: composer.current }),
    })
  );
}

function wrap(node: ReturnType<typeof createElement>) {
  return createElement(LocaleProvider, {
    locale: ko,
    children: createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(SessionProvider, { value: session }, node)
      )
    ),
  });
}

function mount(node: ReturnType<typeof createElement>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(wrap(node)));
}

async function openFrom(start: ExternalAgentStart) {
  mount(createElement(ExternalAgentDoorProvider, null, createElement(Conversation, { entry: openEntry(start) })));
  act(() => fireEvent.click(q("entry") as HTMLElement));
  await waitFor(() => expect(q("oauth-connect")).not.toBeNull());
}

const CHANNEL_LEAD = "끝나면 #dev에 추가 요청으로 이어져요.";
const DM_LEAD = "끝나면 1:1 열기로 이어져요.";

describe("바깥 에이전트 걸음 창을 여는 문 (#6957, 시안 E-1a2)", () => {
  it.each<[string, ExternalAgentStart, string]>([
    ["채널(멤버 추가 창)", { source: "channel", channelId: CH }, CHANNEL_LEAD],
    ["멘션 고르개 · 채널 안", { source: "mention", channelId: CH }, CHANNEL_LEAD],
    ["1:1 · 새 대화", { source: "dm", channelId: null }, DM_LEAD],
    ["명령 팔레트 · 채널 밖", { source: "command", channelId: null }, DM_LEAD],
    ["코메토 카드 · 채널 안", { source: "card", channelId: CH }, CHANNEL_LEAD],
  ])("%s에서 열면 같은 첫 장이 대화 위에 서고, 아래 왼쪽 줄이 이어질 곳을 말한다", async (_name, start, lead) => {
    await openFrom(start);
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
    expect(q("oauth-connect-lead")?.textContent?.trim()).toBe(lead);
    // 뒤의 대화는 내려가지 않는다.
    expect((q("composer") as HTMLTextAreaElement).value).toBe(DRAFT);
  });

  it("닫으면 연 자리(입력 칸)로 초점이 돌아가고 쓰던 글은 그대로다", async () => {
    await openFrom({ source: "channel", channelId: CH });
    const composer = q("composer") as HTMLTextAreaElement;
    const close = q("oauth-connect")?.querySelector<HTMLButtonElement>('button[aria-label="닫기"]');
    expect(close).toBeTruthy();
    act(() => fireEvent.click(close as HTMLButtonElement));
    await waitFor(() => expect(q("oauth-connect")).toBeNull());
    expect(document.activeElement).toBe(composer);
    expect(q("composer")).toBe(composer);
    expect(composer.value).toBe(DRAFT);
  });

  it("첫 장을 넘기면 줄은 서지 않는다(시안은 첫 장에만 그렸다)", async () => {
    await openFrom({ source: "dm", channelId: null });
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    await waitFor(() => expect(q("oauth-connect")?.getAttribute("data-step")).toBe("name"));
    expect(q("oauth-connect-lead")).toBeNull();
  });

  it("좁은 창(E-7a): 줄은 단추 옆에서 줄을 바꾸고, 줄과 단추를 담은 바닥은 감싼다", async () => {
    await openFrom({ source: "channel", channelId: CH });
    const lead = q("oauth-connect-lead") as HTMLElement;
    expect(lead.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "grow", "break-keep", "break-words"]));
    expect(lead.parentElement?.className.split(" ")).toEqual(expect.arrayContaining(["flex-wrap", "min-w-0"]));
    expect(lead.parentElement?.querySelector('[data-testid="oauth-continue"]')).not.toBeNull();
  });

  it("서버가 주소 연결을 쓸 수 없다고 답하면 창이 서지 않는다(설정 화면과 같은 문턱)", async () => {
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [], oauthAvailable: false });
    mount(createElement(ExternalAgentDoorProvider, null, createElement(Conversation, { entry: openEntry({ source: "dm", channelId: null }) })));
    act(() => fireEvent.click(q("entry") as HTMLElement));
    await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    expect(q("oauth-connect")).toBeNull();
  });

  it("주소 연결 값을 읽을 수 없으면(관리자 목록 403) 창이 서지 않는다", async () => {
    vi.mocked(listHostedConnections).mockRejectedValue(new ApiError(403, "forbidden"));
    mount(createElement(ExternalAgentDoorProvider, null, createElement(Conversation, { entry: openEntry({ source: "dm", channelId: null }) })));
    act(() => fireEvent.click(q("entry") as HTMLElement));
    await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    expect(q("oauth-connect")).toBeNull();
  });

  it("설정 · AI 화면처럼 줄을 건네지 않으면 첫 장의 바닥은 그대로다", async () => {
    mount(createElement(OauthConnectDialog, { open: true, onOpenChange: () => {}, onCredential: () => {} }));
    await waitFor(() => expect(q("oauth-connect")).not.toBeNull());
    expect(q("oauth-connect-lead")).toBeNull();
    expect(q("oauth-continue")).not.toBeNull();
  });
});
