// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel, type RosterMember } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import type { BrowseChannel } from "@momo/core/features/channels/browse";
import enChannels from "@momo/core/i18n/catalogs/en-US/channels.json";
import esChannels from "@momo/core/i18n/catalogs/es-419/channels.json";
import frChannels from "@momo/core/i18n/catalogs/fr-FR/channels.json";
import jaChannels from "@momo/core/i18n/catalogs/ja-JP/channels.json";
import koChannels from "@momo/core/i18n/catalogs/ko-KR/channels.json";
import zhHansChannels from "@momo/core/i18n/catalogs/zh-Hans/channels.json";
import zhHantChannels from "@momo/core/i18n/catalogs/zh-Hant/channels.json";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { FOCUS_MODALITY_ATTRIBUTE, applyFocusModality } from "@/design/focusModality";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { ChannelBrowseDialog } from "@/features/channels/LazyChannelDialogs";
import { ChannelBrowseProvider } from "./ChannelBrowseProvider";
import { useOpenChannelBrowse } from "./useChannelBrowse";

// 채널 둘러보기 창 (ADR-0224 화면 · D3 · D4, #5842). 서버 계약(E2 #5838 인계 0절)은 코어 `browse.test.ts` 가 잰다. 여기서는 그
// 두 함수의 답을 흉내 내고 화면이 그 답으로 무엇을 하는지만 본다.
//   1. 줄은 서버 목록 그대로다 — 화면이 내 채널 캐시(꺼진 공개 · 비공개 포함)를 섞지 않는다. 참여하지 않은 줄이 위.
//   2. 참여 → 응답의 채널이 사이드바 캐시에 서고, 명부에 내가 들고, 그 채널로 가며 창이 닫힌다. 두 번 눌러도 요청은 하나.
//   3. 실패: 404 는 줄을 걷고 그 자리에 문장, 429 · 망은 줄에 문장과 다시 시도.
//   4. 조합 중인 글자는 서버에 보내지 않고(확정된 글자만), 받은 줄을 화면에서 좁힌다.

const EN = enChannels as Record<string, string>;
const EN_HIDDEN_HEADING = EN["channels.browse.hiddenGroup"];
const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const id = (n: number) => `00000000-0000-7000-8000-0000000002${String(n).padStart(2, "0")}`;

const core = vi.hoisted(() => ({
  browseChannels: vi.fn(),
  joinChannel: vi.fn(),
  setChannelBrowseListed: vi.fn(),
  fetchRoster: vi.fn(),
  offline: false,
}));
vi.mock("@momo/core/features/channels/browse", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/channels/browse")>()),
  browseChannels: (...args: unknown[]) => core.browseChannels(...args),
  joinChannel: (...args: unknown[]) => core.joinChannel(...args),
  setChannelBrowseListed: (...args: unknown[]) => core.setChannelBrowseListed(...args),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchRoster: (...args: unknown[]) => core.fetchRoster(...args),
}));
vi.mock("@/features/common/useOffline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/common/useOffline")>()),
  useOffline: () => core.offline,
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;

const session: SessionContextValue = {
  session: {
    accessToken: "a",
    refreshToken: "r",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

const SELF: RosterMember = {
  id: ME,
  workspaceId: WS,
  kind: "human",
  status: "active",
  role: "member",
  displayName: "김도현",
  handle: "dohyeon",
  channelCount: 1,
  channelIds: [id(1)],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
};

const row = (n: number, name: string, isMember = false, extra: Partial<BrowseChannel> = {}): BrowseChannel => ({
  id: id(n),
  name,
  memberCount: 3,
  isMember,
  isDefault: false,
  ...extra,
});
const channelOf = (r: BrowseChannel): Channel => ({
  id: r.id,
  workspaceId: WS,
  kind: "public",
  name: r.name,
  muted: false,
  browseListed: true,
  isDefault: r.isDefault,
});

function Opener() {
  const open = useOpenChannelBrowse();
  return createElement(
    "button",
    {
      "data-testid": "opener",
      onClick: (event: React.MouseEvent<HTMLElement>) => open?.({ opener: event.currentTarget }),
    },
    "open"
  );
}
function Where() {
  return createElement("span", { "data-testid": "where" }, useLocation().pathname);
}

async function flush(ms = 0) {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
}

async function mountAndOpen(options: { locale?: AppLocale; withComposer?: boolean } = {}): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const inner: ReactElement = createElement(
    MemoryRouter,
    { initialEntries: ["/"] },
    createElement(
      ChannelBrowseProvider,
      null,
      createElement(Opener),
      createElement(Where),
      options.withComposer ? createElement("textarea", { id: "composer-input", "data-testid": "composer-input" }) : null
    )
  );
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: session },
      options.locale ? createElement(LocaleProvider, { locale: options.locale, children: inner }) : inner
    )
  );
  await act(async () => {
    root?.render(tree);
    await Promise.resolve();
  });
  await act(async () => {
    document.querySelector<HTMLElement>('[data-testid="opener"]')?.click();
    await Promise.resolve();
  });
  await flush();
}

const rowIds = () =>
  Array.from(document.querySelectorAll('[data-testid="channel-browse-row"]')).map((node) => node.getAttribute("data-channel-id"));
const rowOf = (n: number) => document.querySelector<HTMLElement>(`[data-testid="channel-browse-row"][data-channel-id="${id(n)}"]`);

function setInput(value: string, composing: boolean) {
  const input = document.querySelector<HTMLInputElement>('[data-testid="channel-browse-search"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: composing, data: value.slice(-1) }));
}

beforeAll(() => ChannelBrowseDialog.preload());
beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  core.browseChannels.mockReset();
  core.joinChannel.mockReset();
  core.setChannelBrowseListed.mockReset();
  core.fetchRoster.mockReset();
  core.fetchRoster.mockResolvedValue([SELF]);
  core.offline = false;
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
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("채널 둘러보기 창", () => {
  it("줄은 서버 목록 그대로이고(내 채널 캐시를 섞지 않는다) 참여하지 않은 채널이 위에 선다", async () => {
    // 내 채널 캐시: 서버 목록에 없는 꺼진 공개 채널과 비공개 채널이 있다. 둘러보기에 나오면 안 된다.
    client.setQueryData<Channel[]>(["channels", WS], [
      { id: id(1), workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true, isDefault: true },
      { id: id(5), workspaceId: WS, kind: "public", name: "숨은-공개", muted: false, browseListed: false },
      { id: id(6), workspaceId: WS, kind: "private", name: "리더-회의", muted: false },
    ]);
    core.browseChannels.mockResolvedValue({
      channels: [row(1, "general", true, { isDefault: true }), row(11, "출시-준비"), row(12, "고객-지원", false, { topic: "문의 정리" })],
    });
    await mountAndOpen();
    expect(rowIds()).toEqual([id(11), id(12), id(1)]);
    expect(document.querySelector('[data-testid="channel-browse-not-joined"]')?.textContent).toContain("출시-준비");
    expect(rowOf(1)?.querySelector('[data-testid="channel-browse-joined"]')).not.toBeNull();
    expect(rowOf(1)?.querySelector('[data-testid="channel-browse-default"]')).not.toBeNull();
    expect(rowOf(12)?.textContent).toContain("문의 정리");
  });

  it("참여하지 않은 줄의 글자 칸을 누르면 창이 닫히고 /c/{id} 로 간다(참여 요청 0) — 든 줄에는 그 칸이 없다", async () => {
    core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true), row(11, "출시-준비")] });
    await mountAndOpen();
    expect(rowOf(1)?.querySelector('[data-testid="channel-browse-preview"]')).toBeNull();
    await act(async () => {
      rowOf(11)?.querySelector<HTMLButtonElement>('[data-testid="channel-browse-preview"]')?.click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="where"]')?.textContent).toBe(`/c/${id(11)}`);
    expect(document.querySelector('[data-testid="channel-browse-dialog"]')).toBeNull();
    expect(core.joinChannel).not.toHaveBeenCalled();
  });

  it("참여하면 응답의 채널이 사이드바 캐시와 명부에 서고 그 채널로 간다 — 두 번 눌러도 요청은 하나", async () => {
    client.setQueryData<Channel[]>(["channels", WS], [{ id: id(1), workspaceId: WS, kind: "public", name: "general", muted: false }]);
    const target = row(11, "출시-준비");
    core.browseChannels.mockResolvedValue({ channels: [target] });
    // 명부 다시 읽기는 붙잡아 둔다: 다시 읽기 덕이 아니라 참여한 순간 명부에 내가 들어야 한다(머리의 멤버 수, #5784 와 같은 까닭).
    core.fetchRoster.mockReset();
    core.fetchRoster.mockResolvedValueOnce([SELF]).mockReturnValue(new Promise(() => undefined));
    let answer!: (value: unknown) => void;
    core.joinChannel.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mountAndOpen();
    await flush();
    const join = rowOf(11)?.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]');
    act(() => {
      join?.click();
      join?.click();
    });
    expect(core.joinChannel).toHaveBeenCalledTimes(1);
    expect(core.joinChannel).toHaveBeenCalledWith(WS, id(11));
    expect(join?.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      answer({ channel: channelOf(target), newlyJoined: true });
      await Promise.resolve();
    });
    await flush();
    expect(client.getQueryData<Channel[]>(["channels", WS])?.map((c) => c.id)).toContain(id(11));
    expect(client.getQueryData<RosterMember[]>(rosterQueryKey(WS))?.find((m) => m.id === ME)?.channelIds).toContain(id(11));
    expect(document.querySelector('[data-testid="where"]')?.textContent).toBe(`/c/${id(11)}`);
    expect(document.querySelector('[data-testid="channel-browse-dialog"]')).toBeNull();
  });

  it("404 는 그 줄을 걷고 그 자리에 문장이 서며, 429 · 망 오류는 줄에 문장과 다시 시도가 선다", async () => {
    core.browseChannels.mockResolvedValue({ channels: [row(11, "꺼진-채널"), row(12, "바쁜-채널"), row(13, "끊긴-채널")] });
    core.joinChannel.mockImplementation(async (_ws: string, channelId: string) => {
      if (channelId === id(11)) throw new ApiError(404, "channel not found");
      if (channelId === id(12)) throw new ApiError(429, "rate limited", undefined, 30);
      throw new NetworkError("unreachable", 15_000);
    });
    await mountAndOpen();
    for (const n of [11, 12, 13]) {
      await act(async () => {
        rowOf(n)?.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')?.click();
        await Promise.resolve();
      });
      await flush();
    }
    // 404: 줄의 단추가 걷히고 같은 자리에 문장.
    expect(rowOf(11)?.hasAttribute("data-gone")).toBe(true);
    expect(rowOf(11)?.querySelector('[data-testid="channel-browse-join"]')).toBeNull();
    expect(rowOf(11)?.textContent).toContain(EN["channels.browse.joinNotFound"]);
    // 429: 그 줄에 문장, 단추는 다시 시도.
    expect(rowOf(12)?.querySelector('[data-testid="channel-browse-row-error"]')?.textContent).toBe(EN["channels.browse.rateLimited"]);
    expect(rowOf(12)?.querySelector('[data-testid="channel-browse-join"]')?.textContent).toBe(EN["channels.browse.retry"]);
    // 망: 선택한 화면 언어의 완성 문장만 싣는다(전송층 한국어를 끼우지 않는다).
    expect(rowOf(13)?.querySelector('[data-testid="channel-browse-row-error"]')?.textContent).toBe(
      EN["channels.browse.joinNetworkFixed"]
    );
    expect(rowOf(13)?.querySelector('[data-testid="channel-browse-row-error"]')?.textContent ?? "").not.toMatch(/[가-힣]/u);
    // 다시 시도는 다시 보낸다.
    core.joinChannel.mockClear();
    await act(async () => {
      rowOf(12)?.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')?.click();
      await Promise.resolve();
    });
    expect(core.joinChannel).toHaveBeenCalledWith(WS, id(12));
  });

  it("영어 화면에서 목록 읽기 실패 문장에 한글이 없다", async () => {
    core.browseChannels.mockRejectedValue(new NetworkError("unreachable", 15_000));
    await mountAndOpen();
    const message = document.querySelector('[data-testid="channel-browse-error"]')?.textContent ?? "";
    expect(message).toContain(EN["channels.browse.loadNetworkFixed"]);
    expect(message).not.toMatch(/[가-힣]/u);
  });

  // #5958 (5842-H1): 입력 방식 스탬프는 글 입력 칸 안의 화살표를 키보드 이동으로 치지 않는다(focusModality.ts). 이 창이 ↑↓ 로 초점을
  // 줄 단추에 옮기는 자리에서 스탬프를 올리지 않으면, 마우스로 연 뒤 첫 ↓ 의 단추에는 고리가 서지 않는다(`outline-style: none`).
  it("마우스로 연 창에서 찾기 칸의 ↓ 가 초점을 줄 단추로 옮기면 입력 방식이 keyboard 로 올라간다", async () => {
    core.browseChannels.mockResolvedValue({ channels: [row(11, "출시-준비")] });
    await mountAndOpen();
    applyFocusModality(document, "pointer");
    const input = document.querySelector<HTMLInputElement>('[data-testid="channel-browse-search"]')!;
    input.focus();
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement?.getAttribute("data-testid")).toBe("channel-browse-join");
    expect(document.documentElement.getAttribute(FOCUS_MODALITY_ATTRIBUTE)).toBe("keyboard");
  });

  it("조합 중인 글자는 서버에 보내지 않고, 받은 줄을 마지막 글자까지 느슨하게 좁힌다", async () => {
    core.browseChannels.mockResolvedValue({ channels: [row(11, "디자인-리뷰"), row(12, "디저트-모임"), row(13, "백엔드")] });
    await mountAndOpen();
    expect(core.browseChannels).toHaveBeenCalledTimes(1);
    expect(core.browseChannels.mock.calls[0][1]).toMatchObject({ q: "" });
    const input = document.querySelector<HTMLInputElement>('[data-testid="channel-browse-search"]')!;
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    });
    // 「디자인」을 치는 입력기의 중간 단계: 디 → 디ㅈ → 디자 → 디장.
    for (const step of ["디", "디ㅈ", "디자", "디장"]) {
      act(() => setInput(step, true));
    }
    expect(rowIds()).toEqual([id(11)]);
    await flush(400);
    expect(core.browseChannels).toHaveBeenCalledTimes(1);
    // 조합이 끝나면 그 값이 서버로 간다(쉬는 시간 뒤 한 번).
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "장" }));
    });
    await flush(400);
    expect(core.browseChannels).toHaveBeenCalledTimes(2);
    expect(core.browseChannels.mock.calls[1][1]).toMatchObject({ q: "디장" });
  });

  // #5843 — 소유자 · 관리자 묶음 「둘러보기에 안 보이는 공개 채널」.
  describe("관리자 묶음", () => {
    const asAdmin = () => core.fetchRoster.mockResolvedValue([{ ...SELF, role: "admin" }]);
    const mine = (): Channel[] => [
      { id: id(1), workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
      { id: id(21), workspaceId: WS, kind: "public", name: "숨은-공개", muted: false, browseListed: false },
      { id: id(22), workspaceId: WS, kind: "public", name: "숨은-둘", muted: false, browseListed: false },
      { id: id(23), workspaceId: WS, kind: "private", name: "리더-회의", muted: false, browseListed: false },
      // 값을 싣지 않는 옛 서버의 줄은 꺼진 것으로 읽지 않는다.
      { id: id(24), workspaceId: WS, kind: "public", name: "옛-서버-줄", muted: false },
    ];
    const hiddenIds = () =>
      Array.from(document.querySelectorAll('[data-testid="channel-browse-hidden-row"]')).map((node) => node.getAttribute("data-channel-id"));
    const showButton = (n: number) =>
      document.querySelector<HTMLButtonElement>(`[data-testid="channel-browse-hidden-row"][data-channel-id="${id(n)}"] [data-testid="channel-browse-hidden-show"]`);

    it("관리자에게만 서고, 내가 든 꺼진 공개 채널만 담는다(비공개 · 값 없는 줄 · 서버 목록은 아니다)", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      await mountAndOpen();
      expect(hiddenIds()).toEqual([id(21), id(22)]);
      const hiddenGroup = document.querySelector('[data-testid="channel-browse-hidden-group"]');
      expect(hiddenGroup?.querySelector("h2 span")?.textContent).toBe(EN_HIDDEN_HEADING);
      expect(hiddenGroup?.querySelector('[data-list-surface="sheet"]')).not.toBeNull();
    });

    it("일반 멤버에게는 묶음이 서지 않는다", async () => {
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      await mountAndOpen();
      expect(document.querySelector('[data-testid="channel-browse-hidden-group"]')).toBeNull();
    });

    it("켜면 요청이 나가고 그 줄이 빠지며 위 서버 목록을 다시 읽는다 — 다 켜면 묶음이 사라진다", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      core.setChannelBrowseListed.mockImplementation(async (_ws: string, channelId: string) => ({
        ...mine().find((c) => c.id === channelId)!,
        browseListed: true,
      }));
      await mountAndOpen();
      const reads = core.browseChannels.mock.calls.length;
      await act(async () => {
        showButton(21)?.click();
        await Promise.resolve();
      });
      await flush();
      expect(core.setChannelBrowseListed).toHaveBeenCalledWith(WS, id(21), true);
      expect(hiddenIds()).toEqual([id(22)]);
      expect(core.browseChannels.mock.calls.length).toBeGreaterThan(reads);
      await act(async () => {
        showButton(22)?.click();
        await Promise.resolve();
      });
      await flush();
      expect(document.querySelector('[data-testid="channel-browse-hidden-group"]')).toBeNull();
    });

    it("실패는 그 줄이 문장으로 말하고 줄은 남아 다시 시도를 받는다", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      core.setChannelBrowseListed.mockRejectedValue(new ApiError(404, "channel not found"));
      await mountAndOpen();
      await act(async () => {
        showButton(21)?.click();
        await Promise.resolve();
      });
      await flush();
      const failedRow = document.querySelector(`[data-testid="channel-browse-hidden-row"][data-channel-id="${id(21)}"]`);
      expect(failedRow?.querySelector('[data-testid="channel-browse-hidden-error"]')?.textContent).toBe(EN["channels.browse.switchNotFound"]);
      expect(failedRow?.querySelector('[data-testid="channel-browse-hidden-error"]')?.textContent ?? "").not.toMatch(/[가-힣]/u);
      expect(failedRow?.querySelector('[data-testid="channel-browse-hidden-show"]')?.textContent).toBe(EN["channels.browse.retry"]);
      expect(hiddenIds()).toEqual([id(21), id(22)]);
    });

    it("영어 화면의 표시 스위치 망 실패 문장에 한글이 없다", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      core.setChannelBrowseListed.mockRejectedValue(new NetworkError("unreachable", 15_000));
      await mountAndOpen();
      await act(async () => {
        showButton(21)?.click();
        await Promise.resolve();
      });
      await flush();
      const message = document.querySelector('[data-testid="channel-browse-hidden-error"]')?.textContent ?? "";
      expect(message).toBe(EN["channels.browse.switchNetworkFixed"]);
      expect(message).not.toMatch(/[가-힣]/u);
    });

    it("꺼진 채널 이름을 찾으면 「맞는 공개 채널이 없어요」 대신 좁혀진 관리자 묶음이 보인다 (#5959)", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [] });
      await mountAndOpen();
      act(() => setInput("숨은-둘", false));
      expect(document.querySelector('[data-testid="channel-browse-no-match"]')).toBeNull();
      expect(hiddenIds()).toEqual([id(22)]);

      // 관리자 묶음에도 맞는 채널이 없으면 그때 빈 상태가 나온다.
      act(() => setInput("없는이름", false));
      expect(document.querySelector('[data-testid="channel-browse-no-match"]')).not.toBeNull();
    });

    it("「둘러보기에 보이기」로 줄이 사라져도 초점이 이웃 줄 · 찾기 칸으로 옮겨져 ↑↓ 가 계속 든다 (#5959)", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      core.setChannelBrowseListed.mockImplementation(async (_ws: string, channelId: string) => ({
        ...mine().find((c) => c.id === channelId)!,
        browseListed: true,
      }));
      await mountAndOpen();
      const firstShow = showButton(21)!;
      firstShow.focus();
      expect(document.activeElement).toBe(firstShow);

      await act(async () => {
        firstShow.click();
        await Promise.resolve();
      });
      await flush();
      // 21번 줄이 사라지면 이웃(22번) 보이기 단추로 초점이 간다.
      expect(document.activeElement).toBe(showButton(22));
      // ↑ 가 그대로 들어 위(general 열기)로 이동한다.
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement?.getAttribute("data-testid")).toBe("channel-browse-open");

      // 마지막 숨은 줄(22번)을 켜면 위 살아있는 action(general 열기)으로 초점이 돌아온다.
      showButton(22)!.focus();
      await act(async () => {
        showButton(22)!.click();
        await Promise.resolve();
      });
      await flush();
      expect(document.activeElement?.getAttribute("data-testid")).toBe("channel-browse-open");
    });

    it("스위치 진행 중에는 진행 낱말 · 접근 이름이 서고 닫기가 잠기며, 실패 뒤 다시 시도는 접근 이름이 보이는 글자를 포함한다 (#5959)", async () => {
      asAdmin();
      client.setQueryData<Channel[]>(["channels", WS], mine());
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true)] });
      let rejectSwitch!: (error: unknown) => void;
      core.setChannelBrowseListed.mockReturnValue(new Promise((_res, rej) => (rejectSwitch = rej)));
      await mountAndOpen();
      const btn = showButton(21)!;
      act(() => btn.click());
      // 공용 Button busy 상태: 흐려지지 않고(disabled=false) 돌림 표시와 겹친 누름 방지가 선다.
      expect(btn.hasAttribute("data-busy")).toBe(true);
      expect(btn.querySelector("[data-button-busy-spinner]")).not.toBeNull();
      expect(btn.getAttribute("aria-busy")).toBe("true");
      expect(btn.getAttribute("aria-disabled")).toBe("true");
      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toBe(EN["channels.browse.switchBusy"]);
      expect(btn.getAttribute("aria-label")).toBe(EN["channels.browse.switchBusyAria"].replace("{name}", "숨은-공개"));
      expect(btn.getAttribute("aria-label")).toContain(btn.textContent!);
      // 진행 중 다시 눌러도 요청이 겹쳐 나가지 않는다.
      act(() => btn.click());
      expect(core.setChannelBrowseListed).toHaveBeenCalledTimes(1);
      expect((document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-close"]'))?.disabled).toBe(true);

      await act(async () => {
        rejectSwitch(new ApiError(500, "boom"));
        await Promise.resolve();
      });
      await flush();
      expect(btn.textContent).toBe(EN["channels.browse.retry"]);
      expect(btn.getAttribute("aria-label")).toBe(EN["channels.browse.switchRetryAria"].replace("{name}", "숨은-공개"));
      expect((document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-close"]'))?.disabled).toBe(false);
    });
  });

  describe("#5959 후속 — 초점 · 오프라인 띠 · 낭독 · 묶음 · 조사", () => {
    it("참여 404 로 줄 단추가 사라져도 초점이 이웃 줄 → 찾기 칸으로 옮겨져 ↑↓ 가 계속 든다", async () => {
      core.browseChannels.mockResolvedValue({
        channels: [row(11, "첫째-채널"), row(12, "둘째-채널"), row(13, "셋째-채널")],
      });
      core.joinChannel.mockRejectedValue(new ApiError(404, "channel not found"));
      await mountAndOpen();

      // 첫째 줄 단추에 초점을 둔 채 404 → 둘째 줄 단추로 초점이 옮겨지고 ↓ 가 셋째 줄로 간다.
      const firstJoin = rowOf(11)!.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')!;
      firstJoin.focus();
      await act(async () => {
        firstJoin.click();
        await Promise.resolve();
      });
      await flush();
      expect(document.activeElement).toBe(rowOf(12)!.querySelector('[data-testid="channel-browse-join"]'));
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement).toBe(rowOf(13)!.querySelector('[data-testid="channel-browse-join"]'));

      // 셋째(마지막) 줄 404 → 앞의 둘째 줄로 초점이 옮겨진다.
      await act(async () => {
        (document.activeElement as HTMLButtonElement).click();
        await Promise.resolve();
      });
      await flush();
      expect(document.activeElement).toBe(rowOf(12)!.querySelector('[data-testid="channel-browse-join"]'));

      // 남은 유일한 줄(둘째)도 404 → 찾기 칸으로 초점이 돌아온다.
      await act(async () => {
        (document.activeElement as HTMLButtonElement).click();
        await Promise.resolve();
      });
      await flush();
      expect(document.activeElement).toBe(document.querySelector('[data-testid="channel-browse-search"]'));
    });

    it("참여에 성공하면 창이 닫히고 새 채널의 입력창(#composer-input)으로 초점이 옮겨진다", async () => {
      const target = row(11, "출시-준비");
      core.browseChannels.mockResolvedValue({ channels: [target] });
      core.joinChannel.mockResolvedValue({ channel: channelOf(target), newlyJoined: true });
      await mountAndOpen({ withComposer: true });
      await act(async () => {
        rowOf(11)?.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')?.click();
        await Promise.resolve();
      });
      await flush(30);
      expect(document.activeElement?.id).toBe("composer-input");
    });

    it("오프라인 띠는 고정 높이 목록 칸(channel-browse-list) 안 맨 위에 붙고 스크롤 칸과 분리돼 아래 줄을 가리지 않는다 (#5959 M1)", async () => {
      core.offline = true;
      core.browseChannels.mockResolvedValue({ channels: [row(11, "출시-준비")] });
      await mountAndOpen();
      const list = document.querySelector<HTMLElement>('[data-testid="channel-browse-list"]')!;
      const banner = list.querySelector<HTMLElement>('[data-testid="channel-browse-offline"]')!;
      const scroll = list.querySelector<HTMLElement>('[data-testid="channel-browse-scroll"]')!;
      expect(banner).not.toBeNull();
      expect(scroll).not.toBeNull();
      // 고정 높이 목록 칸 안에서 띠는 맨 위 `shrink-0` 형제, 목록은 아래 `flex-1 overflow-y-auto` 칸에서 구른다.
      const listClasses = list.className.split(/\s+/);
      expect(listClasses).toEqual(expect.arrayContaining(["h-pane", "flex", "flex-col"]));
      const bannerClasses = banner.className.split(/\s+/);
      expect(bannerClasses).toContain("shrink-0");
      expect(bannerClasses).not.toContain("absolute");
      expect(bannerClasses).not.toContain("fixed");
      const scrollClasses = scroll.className.split(/\s+/);
      expect(scrollClasses).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]));
      // 띠는 스크롤 칸 밖에 있어 스크롤해도 위로 사라지지 않고, 줄은 스크롤 칸 안에 있어 띠가 아래 줄을 덮지 못한다.
      expect(scroll.contains(banner)).toBe(false);
      expect(scroll.contains(rowOf(11))).toBe(true);
      expect(banner.compareDocumentPosition(scroll) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

      const joinBtn = rowOf(11)!.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')!;
      expect(joinBtn.disabled).toBe(true);
      // 오프라인 잠김 상태에서도 시트 위 단추 문법을 유지한다.
      expect(joinBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-control", "control-edge"]));
      const describedBy = joinBtn.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)?.textContent).toBe(EN["channels.browse.offline"]);
    });

    it("불러오는 중 낭독 · 진행 중인 참여 낱말 · 다시 시도 접근 이름 · 떠 있는 묶음 문법을 지킨다", async () => {
      let resolveList!: (value: unknown) => void;
      core.browseChannels.mockReturnValue(new Promise((resolve) => (resolveList = resolve)));
      await mountAndOpen();
      const loading = document.querySelector('[data-testid="channel-browse-loading"]');
      expect(loading?.getAttribute("role")).toBe("status");
      expect(loading?.textContent).toContain(EN["channels.browse.loading"]);

      let rejectJoin!: (error: unknown) => void;
      core.joinChannel.mockReturnValue(new Promise((_res, rej) => (rejectJoin = rej)));
      await act(async () => {
        resolveList({ channels: [row(11, "출시-준비")] });
        await Promise.resolve();
      });
      await flush();

      // 떠 있는 표면 묶음 문법(ListGroup surface="sheet")
      const groupEl = document.querySelector('[data-testid="channel-browse-not-joined"]');
      expect(groupEl?.querySelector('[data-list-surface="sheet"]')).not.toBeNull();
      expect(groupEl?.querySelector("h2")?.textContent).toContain(EN["channels.browse.groupNotJoined"]);

      // 진행 중인 참여 낱말과 접근 이름(공용 Button busy 상태)
      const joinBtn = rowOf(11)!.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')!;
      act(() => joinBtn.click());
      expect(joinBtn.hasAttribute("data-busy")).toBe(true);
      expect(joinBtn.querySelector("[data-button-busy-spinner]")).not.toBeNull();
      expect(joinBtn.getAttribute("aria-disabled")).toBe("true");
      expect(joinBtn.disabled).toBe(false);
      expect(joinBtn.textContent).toBe(EN["channels.browse.joining"]);
      expect(joinBtn.getAttribute("aria-label")).toBe(EN["channels.browse.joiningAria"].replace("{name}", "출시-준비"));

      // 실패 뒤 다시 시도 접근 이름(보이는 글자 포함)
      await act(async () => {
        rejectJoin(new ApiError(500, "boom"));
        await Promise.resolve();
      });
      await flush();
      expect(joinBtn.textContent).toBe(EN["channels.browse.retry"]);
      expect(joinBtn.getAttribute("aria-label")).toBe(EN["channels.browse.joinRetryAria"].replace("{name}", "출시-준비"));
    });

    it("목록 읽기 실패의 다시 시도 단추에 문맥 있는 접근 이름이 붙는다", async () => {
      core.browseChannels.mockRejectedValue(new ApiError(500, "boom"));
      await mountAndOpen();
      const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-error"] button');
      expect(retryBtn?.getAttribute("aria-label")).toBe(EN["channels.browse.loadRetryAria"]);
    });

    it("한국어 찾기 없음 문장에 받침을 타는 조사(「와/과」)가 없다", async () => {
      const ko = await koreanLocaleForTest();
      core.browseChannels.mockResolvedValue({ channels: [] });
      await mountAndOpen({ locale: ko });
      act(() => setInput("디자인", false));
      const headline = document.querySelector('[data-testid="channel-browse-no-match"]')?.textContent ?? "";
      expect(headline).toContain("「디자인」에 맞는 공개 채널이 없어요");
      expect(headline).not.toContain("」와 ");
    });

    it("시트 묶음 안 줄 끝 단추(참여 · 둘러보기에 보이기)는 보조 단추(면 + 테두리)이고, 조용한 열기 · 창 발치 닫기는 그대로다 (#5959 H1)", async () => {
      core.fetchRoster.mockResolvedValue([{ ...SELF, role: "admin" }]);
      client.setQueryData<Channel[]>(["channels", WS], [
        { id: id(1), workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true },
        { id: id(21), workspaceId: WS, kind: "public", name: "숨은-공개", muted: false, browseListed: false },
      ]);
      core.browseChannels.mockResolvedValue({ channels: [row(1, "general", true), row(11, "출시-준비")] });
      await mountAndOpen();

      const joinBtn = rowOf(11)!.querySelector<HTMLButtonElement>('[data-testid="channel-browse-join"]')!;
      const showBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-hidden-show"]')!;
      const openBtn = rowOf(1)!.querySelector<HTMLButtonElement>('[data-testid="channel-browse-open"]')!;
      const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-close"]')!;

      for (const sheetBtn of [joinBtn, showBtn]) {
        const classes = sheetBtn.className.split(/\s+/);
        expect(classes).toEqual(expect.arrayContaining(["bg-control", "control-edge"]));
        expect(classes).not.toContain("bg-surface-muted");
      }
      // 조용한 「열기」는 ghost 그대로(채움·그림자 없음).
      const openClasses = openBtn.className.split(/\s+/);
      expect(openClasses).not.toContain("bg-surface");
      expect(openClasses).not.toContain("bg-surface-muted");
      expect(openClasses).not.toContain("shadow-sm");
      // 창 발치 「닫기」는 시트 위가 아니므로 건드리지 않는다.
      expect(closeBtn.className.split(/\s+/)).not.toContain("bg-surface");
    });

    it("찾기로 관리자 묶음만 남으면 그 묶음 아래 안내 한 줄이 서고(한국어 조사 · 영어 한글 0), 그 밖에는 서지 않는다 (#5959 M2)", async () => {
      core.fetchRoster.mockResolvedValue([{ ...SELF, role: "admin" }]);
      client.setQueryData<Channel[]>(["channels", WS], [
        { id: id(21), workspaceId: WS, kind: "public", name: "숨은-둘", muted: false, browseListed: false },
        { id: id(22), workspaceId: WS, kind: "public", name: "숨은-하나", muted: false, browseListed: false },
        { id: id(23), workspaceId: WS, kind: "public", name: "hidden-only", muted: false, browseListed: false },
      ]);
      core.browseChannels.mockResolvedValue({ channels: [row(11, "공개-채널")] });

      // 한국어: 검색 전에는 안 서고, 공개 채널이 함께 맞아도 안 서며, 관리자 묶음만 남을 때 묶음 아래에 선다.
      const ko = await koreanLocaleForTest();
      await mountAndOpen({ locale: ko });
      expect(document.querySelector('[data-testid="channel-browse-hidden-only-note"]')).toBeNull();

      act(() => setInput("공개", false));
      expect(document.querySelector('[data-testid="channel-browse-hidden-only-note"]')).toBeNull();

      act(() => setInput("숨은-둘", false));
      const hiddenGroup = document.querySelector<HTMLElement>('[data-testid="channel-browse-hidden-group"]')!;
      const note = document.querySelector<HTMLElement>('[data-testid="channel-browse-hidden-only-note"]')!;
      expect(note).not.toBeNull();
      expect(hiddenGroup.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(note.textContent).toBe("참여할 수 있는 공개 채널 가운데 「숨은-둘」과 맞는 것은 없어요.");

      // 받침 없는 찾는 말은 「와」 조사로 맞춘다.
      act(() => setInput("숨은-하나", false));
      expect(document.querySelector('[data-testid="channel-browse-hidden-only-note"]')?.textContent).toBe(
        "참여할 수 있는 공개 채널 가운데 「숨은-하나」와 맞는 것은 없어요."
      );

      // 영어 화면: 한글 0.
      if (root) act(() => root?.unmount());
      root = null;
      host?.remove();
      host = null;
      document.body.innerHTML = "";
      await mountAndOpen();
      act(() => setInput("hidden-only", false));
      const enNote = document.querySelector('[data-testid="channel-browse-hidden-only-note"]')?.textContent ?? "";
      expect(enNote).toBe("No joinable public channel matches “hidden-only”.");
      expect(enNote).not.toMatch(/[가-힣]/u);
    });

    it("일곱 언어 모두 진행 낱말의 말줄임표가 통일돼 있고 스위치 진행 중 접근 이름이 보이는 글자를 포함한다 (#5959 M4 · 코드 M3)", () => {
      const catalogs: ReadonlyArray<readonly [string, Record<string, string>]> = [
        ["en-US", enChannels],
        ["ko-KR", koChannels],
        ["ja-JP", jaChannels],
        ["es-419", esChannels],
        ["fr-FR", frChannels],
        ["zh-Hans", zhHansChannels],
        ["zh-Hant", zhHantChannels],
      ];
      for (const [_locale, catalog] of catalogs) {
        const joining = catalog["channels.browse.joining"];
        const switchBusy = catalog["channels.browse.switchBusy"];
        const switchBusyAria = catalog["channels.browse.switchBusyAria"].replace("{name}", "alpha");
        expect(joining).not.toMatch(/…|\.\.\.$/);
        expect(switchBusy).not.toMatch(/…|\.\.\.$/);
        expect(switchBusyAria).toContain(switchBusy);
      }
    });
  });

  describe("D5 · 창 부품 이관 · 긴 목록 키보드 선택 · 닫기 뒤 초점 복귀 (#7490)", () => {
    it("공용 머리·몸(감지점 2개)·발을 쓰고 고정 선 0곳, 긴 목록 방향키 탐색과 닫기 뒤 opener 초점 복귀를 지킨다", async () => {
      const many = Array.from({ length: 24 }, (_, i) => row(10 + i, `channel-${i + 1}`));
      core.browseChannels.mockResolvedValue({ channels: many, nextCursor: "page-2" });
      await mountAndOpen();

      const dlg = document.querySelector<HTMLElement>('[data-testid="channel-browse-dialog"]')!;
      const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
      const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;
      const footer = dlg.querySelector<HTMLElement>("[data-dialog-footer]")!;

      expect(header).not.toBeNull();
      expect(dlg.querySelectorAll("[data-dialog-close]")).toHaveLength(0);
      expect(body.className.split(/\s+/)).toContain("dialog-scroll-edge");
      expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
      expect(footer).not.toBeNull();
      expect(header.className.split(/\s+/)).not.toContain("border-b");
      expect(footer.className.split(/\s+/)).not.toContain("border-t");

      // 긴 목록 방향키 이동(검색 칸 → 첫 줄 → 둘째 줄 → 첫 줄)
      const search = document.querySelector<HTMLInputElement>('[data-testid="channel-browse-search"]')!;
      expect(document.activeElement).toBe(search);
      const joinBtns = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="channel-browse-join"]')];
      expect(joinBtns).toHaveLength(24);
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement).toBe(joinBtns[0]);
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement).toBe(joinBtns[1]);
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement).toBe(joinBtns[0]);
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement).toBe(search);

      // 빈 결과 → 방향키로 검색 지우기 이동 → 실행 → 수동 focus() 없이 찾기 칸 초점 복귀
      act(() => setInput("no-such-channel", false));
      expect(document.querySelector('[data-testid="channel-browse-no-match"]')).not.toBeNull();
      const clearBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-clear"]')!;
      act(() => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
        );
      });
      expect(document.activeElement).toBe(clearBtn);
      await act(async () => {
        (document.activeElement as HTMLButtonElement).click();
        await Promise.resolve();
      });
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);

      // 닫기 단추로 닫으면 opener로 초점 복귀
      const opener = document.querySelector<HTMLButtonElement>('[data-testid="opener"]')!;
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-close"]')!.click();
        await Promise.resolve();
      });
      await flush();
      expect(document.querySelector('[data-testid="channel-browse-dialog"]')).toBeNull();
      expect(document.activeElement).toBe(opener);
    });

    it("낮은 창·큰 글자에서는 검색 줄 높이를 반영해 머리 스크롤로 전환되고 중간 목록 상자 잘림이 풀려 마지막 줄과 더 보기까지 키보드로 닿아 선택할 수 있다 (#7490 H1)", async () => {
      const resizeCallbacks: ResizeObserverCallback[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(cb: ResizeObserverCallback) {
            resizeCallbacks.push(cb);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );

      try {
        const many = Array.from({ length: 24 }, (_, i) => row(10 + i, `channel-${i + 1}`));
        const lastRow = many[many.length - 1]!;
        core.browseChannels.mockResolvedValue({ channels: many, nextCursor: "page-2" });
        core.joinChannel.mockResolvedValue({ channel: channelOf(lastRow), newlyJoined: true });

        await mountAndOpen({ withComposer: true });

        const dlg = document.querySelector<HTMLElement>('[data-testid="channel-browse-dialog"]')!;
        const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
        const search = document.querySelector<HTMLInputElement>('[data-testid="channel-browse-search"]')!;
        const searchChrome = search.closest("div.shrink-0") as HTMLElement;
        const list = dlg.querySelector<HTMLElement>('[data-testid="channel-browse-list"]')!;
        const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;
        const bodyContent = dlg.querySelector<HTMLElement>("[data-dialog-body-content]")!;
        const footer = dlg.querySelector<HTMLElement>("[data-dialog-footer]")!;

        // 평소 높이(h-pane)는 유지하면서 머리 스크롤 시 중간 상자 잘림을 풀 마커를 단다.
        expect(list.className.split(/\s+/)).toEqual(expect.arrayContaining(["h-pane", "min-h-0", "overflow-hidden"]));
        expect(list.hasAttribute("data-dialog-body-shell")).toBe(true);

        // 낮은 창(340px) · 큰 글자: 머리(108) + 발(76) + pt(16)만 빼면 140px(>=120)이지만,
        // 검색 줄(56px)을 함께 빼면 84px(<120px)이라 머리 스크롤로 전환돼야 한다.
        let panelHeight = 340;
        Object.defineProperty(dlg, "clientHeight", { configurable: true, get: () => panelHeight });
        vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: 108 }) as DOMRect);
        vi.spyOn(searchChrome, "getBoundingClientRect").mockImplementation(() => ({ height: 56 }) as DOMRect);
        vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: 1200 }) as DOMRect);
        vi.spyOn(footer, "getBoundingClientRect").mockImplementation(() => ({ height: 76 }) as DOMRect);
        vi.spyOn(window, "getComputedStyle").mockImplementation(
          (el) =>
            ({
              display: "flex",
              position: "static",
              paddingTop: el === body ? "16px" : "0px",
              marginTop: "0px",
              marginBottom: "0px",
              getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
            }) as unknown as CSSStyleDeclaration
        );

        act(() => {
          for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
        });
        expect(dlg.getAttribute("data-dialog-header-scroll")).toBe("true");

        // 컴파일된 CSS에서 header-scroll 상태의 [data-dialog-body-shell]이 고정 높이와 overflow-hidden을 푼다.
        const compiled = await compileTokensCss(["dialog-panel-header-scroll", ...list.className.split(/\s+/).filter(Boolean)]);
        expect(compiled).toContain('[data-dialog-header-scroll="true"]');
        expect(compiled).toContain("[data-dialog-body-shell]");
        expect(compiled).toContain("block-size: auto");
        expect(compiled).toContain("overflow: visible");

        // 창이 충분히 커지면 평소 고정 높이 목록(headerScroll 해제)으로 돌아온다.
        panelHeight = 720;
        act(() => {
          for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
        });
        expect(dlg.getAttribute("data-dialog-header-scroll")).toBeNull();

        // 다시 낮은 창으로 전환한 상태에서 실제 키보드 방향키만으로 마지막 줄과 더 보기까지 이동해 마지막 줄을 선택한다.
        panelHeight = 340;
        act(() => {
          for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
        });
        expect(dlg.getAttribute("data-dialog-header-scroll")).toBe("true");

        expect(document.activeElement).toBe(search);
        const joinBtns = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="channel-browse-join"]')];
        const moreBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-more"]')!;
        expect(joinBtns).toHaveLength(24);
        expect(moreBtn).not.toBeNull();

        // 검색 칸에서 ↓ 25번 → 24개 채널 줄을 지나 「더 보기」까지 닿는다.
        for (let step = 0; step < 25; step += 1) {
          act(() => {
            (document.activeElement as HTMLElement).dispatchEvent(
              new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
            );
          });
        }
        expect(document.activeElement).toBe(moreBtn);

        // ↑ 한 번 → 마지막(24번째) 채널 줄로 돌아와 실제 선택(참여)한다.
        act(() => {
          (document.activeElement as HTMLElement).dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })
          );
        });
        expect(document.activeElement).toBe(joinBtns[23]);

        await act(async () => {
          (document.activeElement as HTMLButtonElement).click();
          await Promise.resolve();
        });
        await flush(30);
        expect(core.joinChannel).toHaveBeenCalledTimes(1);
        expect(core.joinChannel).toHaveBeenCalledWith(WS, lastRow.id);
        expect(document.querySelector('[data-testid="channel-browse-dialog"]')).toBeNull();
        expect(document.activeElement?.id).toBe("composer-input");
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    });

    it("낮은 창에서 바깥 스크롤 선이 가려진 쪽을 표시하고 고정 발에 가린 행 초점이 발 위로 드러나며 끝까지 닿는다 (#7490 r2 M1)", async () => {
      const resizeCallbacks: ResizeObserverCallback[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(cb: ResizeObserverCallback) {
            resizeCallbacks.push(cb);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );

      try {
        const many = Array.from({ length: 24 }, (_, i) => row(100 + i, `small-view-${i + 1}`));
        core.browseChannels.mockResolvedValue({ channels: many, nextCursor: "page-2" });

        await mountAndOpen({ withComposer: true });

        const dlg = document.querySelector<HTMLElement>('[data-testid="channel-browse-dialog"]')!;
        const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
        const search = document.querySelector<HTMLInputElement>('[data-testid="channel-browse-search"]')!;
        const searchChrome = search.closest("div.shrink-0") as HTMLElement;
        const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;
        const bodyContent = dlg.querySelector<HTMLElement>("[data-dialog-body-content]")!;
        const scrollport = dlg.querySelector<HTMLElement>("[data-dialog-scrollport]")!;
        const footer = dlg.querySelector<HTMLElement>("[data-dialog-footer]")!;

        const panelHeight = 340;
        const panelScrollHeight = 1480;
        let panelScrollTop = 0;
        Object.defineProperty(dlg, "clientHeight", { configurable: true, get: () => panelHeight });
        Object.defineProperty(dlg, "scrollHeight", { configurable: true, get: () => panelScrollHeight });
        Object.defineProperty(dlg, "scrollTop", {
          configurable: true,
          get: () => panelScrollTop,
          set: (v: number) => {
            panelScrollTop = v;
          },
        });
        // 안쪽 scrollport는 완전히 펼쳐져 내부 넘침이 0이다.
        Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 1200 });
        Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => 1200 });

        vi.spyOn(dlg, "getBoundingClientRect").mockImplementation(
          () => ({ top: 32, bottom: 32 + panelHeight, height: panelHeight, width: 358 }) as DOMRect
        );
        vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: 108 }) as DOMRect);
        vi.spyOn(searchChrome, "getBoundingClientRect").mockImplementation(() => ({ height: 56 }) as DOMRect);
        vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: 1200 }) as DOMRect);
        vi.spyOn(footer, "getBoundingClientRect").mockImplementation(
          () => ({ top: 32 + panelHeight - 76, bottom: 32 + panelHeight, height: 76, width: 358 }) as DOMRect
        );

        const joinBtns = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="channel-browse-join"]')];
        const moreBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-browse-more"]')!;
        joinBtns.forEach((btn, idx) => {
          const baseTop = 212 + idx * 48;
          vi.spyOn(btn, "getBoundingClientRect").mockImplementation(
            () => ({ top: baseTop - panelScrollTop, bottom: baseTop + 34 - panelScrollTop, height: 34, width: 80 }) as DOMRect
          );
        });
        const moreBaseTop = 212 + joinBtns.length * 48;
        vi.spyOn(moreBtn, "getBoundingClientRect").mockImplementation(
          () => ({ top: moreBaseTop - panelScrollTop, bottom: moreBaseTop + 34 - panelScrollTop, height: 34, width: 120 }) as DOMRect
        );
        vi.spyOn(window, "getComputedStyle").mockImplementation(
          (el) =>
            ({
              display: "flex",
              position: "static",
              paddingTop: el === body ? "16px" : "0px",
              marginTop: "0px",
              marginBottom: "0px",
              getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
            }) as unknown as CSSStyleDeclaration
        );

        act(() => {
          for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
        });
        expect(dlg.getAttribute("data-dialog-header-scroll")).toBe("true");
        // 안쪽 scrollport가 다 펼쳐졌어도 바깥 판이 아래 가림을 감지한다(0/1).
        expect(dlg.getAttribute("data-scroll-top")).toBe("false");
        expect(dlg.getAttribute("data-scroll-bottom")).toBe("true");
        expect(body.getAttribute("data-scroll-top")).toBe("false");
        expect(body.getAttribute("data-scroll-bottom")).toBe("true");

        // ↓로 24개 줄과 「더 보기」까지 이동하는 매 단계마다 초점 단추가 고정 발(top=296)에 가려지지 않는다.
        const footerTop = footer.getBoundingClientRect().top;
        for (let step = 0; step < 25; step += 1) {
          act(() => {
            (document.activeElement as HTMLElement).dispatchEvent(
              new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
            );
          });
          const focused = document.activeElement as HTMLElement;
          expect(focused.getBoundingClientRect().bottom).toBeLessThanOrEqual(footerTop - 8);
        }
        expect(document.activeElement).toBe(moreBtn);
        expect(panelScrollTop).toBeGreaterThan(0);
        expect(dlg.getAttribute("data-scroll-top")).toBe("true");

        // 휠·터치로 맨 끝까지 굴리면 아래 선이 꺼지고 위 선만 남는다(1/0).
        panelScrollTop = panelScrollHeight - panelHeight;
        act(() => {
          dlg.dispatchEvent(new Event("scroll"));
        });
        expect(dlg.getAttribute("data-scroll-top")).toBe("true");
        expect(dlg.getAttribute("data-scroll-bottom")).toBe("false");
        expect(body.getAttribute("data-scroll-top")).toBe("true");
        expect(body.getAttribute("data-scroll-bottom")).toBe("false");
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    });
  });
});
