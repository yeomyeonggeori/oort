// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter, Route, Routes, useNavigate } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMessageCatalog } from "@momo/core/i18n";
import type { MemoryNotice, MemorySettings } from "@momo/core/features/memory/model";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import * as surfaces from "@momo/core/features/capabilities/serverSurfaces";
import { viewWithoutRest } from "@momo/core/features/connection/screenState";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider, type ShellNavValue } from "@/app/shellNav";
import { ConnectionContext } from "@/features/common/connectionContext";
import { SettingsRoute } from "@/features/settings/SettingsRoute";
import { isReachableSettingsSection } from "@/features/settings/settingsNav";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MemoryBrowserRoute } from "./MemoryBrowserRoute";
import { MemorySettingsRoute } from "./MemorySettingsRoute";
import { resetMemorySettingsReturnFocusForTest } from "./memorySettingsNavigation";

// =============================================================================
// 기억 화면 ↔ 기억 설정 하위 화면 내비게이션 · 히스토리 · 초점 · 다국어 시험 (#6679).
//
// 실제 `HashRouter`와 실제 `MemoryBrowserRoute` · `MemorySettingsRoute` · `SettingsRoute`로
// QA 시안 12-09 Q6의 Acceptance 5줄을 모두 검증한다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";

const listMemoryItems = vi.hoisted(() => vi.fn());
const getMemorySettings = vi.hoisted(() => vi.fn());
const getMemoryNotice = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/memory/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/api")>();
  return {
    ...actual,
    listMemoryItems: (...a: unknown[]) => listMemoryItems(...a) as unknown,
    getMemorySettings: (...a: unknown[]) => getMemorySettings(...a) as unknown,
    getMemoryNotice: (...a: unknown[]) => getMemoryNotice(...a) as unknown,
  };
});

vi.mock("@momo/core/features/auth/linkedDevices", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/auth/linkedDevices")>();
  return {
    ...actual,
    listLinkedDevices: vi.fn(async () => ({ devices: [] })),
    revokeLinkedDevice: vi.fn(),
  };
});

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let en: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

function defaultSettings(): MemorySettings {
  return {
    workspace: { enabled: true, paused: false, resetEpoch: 0 },
    channels: [],
    me: { paused: false },
  };
}

function defaultNotice(): MemoryNotice {
  return {
    enabled: true,
    paused: false,
    sending: true,
    resetEpoch: 0,
    summary: {
      configured: true,
      provider: { name: "OpenAI", host: "api.openai.com" },
      modelId: "gpt-5.4-mini",
    },
    embeddings: {
      model: "multilingual-e5-small",
      location: "local",
      sentToProvider: false,
    },
    sends: ["channel_message_text", "digest_text"],
    neverSends: ["human_direct_messages", "attachments"],
  };
}

function rosterMember(): RosterMember {
  return {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role: "admin",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function sessionValue(connStatus: "connected" | "connecting" = "connected"): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: ME,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus,
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const SHELL_NAV: ShellNavValue = {
  isMobile: false,
  drawerOpen: false,
  openDrawer: () => undefined,
  closeDrawer: () => undefined,
};

function historyIdx(): number {
  const s: unknown = window.history.state;
  return s !== null && typeof s === "object" && typeof (s as { idx?: unknown }).idx === "number"
    ? (s as { idx: number }).idx
    : -1;
}

function ChatStub() {
  const navigate = useNavigate();
  return createElement(
    "div",
    { "data-testid": "chat-stub" },
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "open-legacy-memory-settings",
        onClick: () => navigate("/settings?section=memory"),
      },
      "옛 기억 설정 열기"
    ),
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "open-untagged-memory-settings",
        onClick: () => navigate("/memory/settings"),
      },
      "표지 없이 기억 설정 열기"
    ),
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "open-memory-from-chat",
        onClick: () => navigate("/memory"),
      },
      "기억 열기"
    )
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitUntil timed out: ${label}`);
    await flush();
  }
}

function mountApp(options: {
  initialHash?: string;
  locale?: AppLocale;
  offline?: boolean;
} = {}): HTMLElement {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  resetMemorySettingsReturnFocusForTest();
  window.history.replaceState({ idx: 0 }, "", `/${options.initialHash ?? "#/memory"}`);

  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  client.setQueryData(["roster", WS], [rosterMember()]);
  client.setQueryData(["channels", WS], []);

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  const tree = (
    <QueryClientProvider client={client}>
      <LocaleProvider locale={options.locale ?? ko}>
        <SessionProvider value={sessionValue()}>
          <ConnectionContext.Provider
            value={{
              view: viewWithoutRest("connected", !options.offline, Date.now()),
              recovered: false,
              reconnectNow: () => undefined,
            }}
          >
            <ShellNavProvider value={SHELL_NAV}>
              <HashRouter useTransitions={false}>
                <Routes>
                  <Route path="/c/:channelId" element={<ChatStub />} />
                  <Route path="/memory" element={<MemoryBrowserRoute />} />
                  <Route path="/memory/settings" element={<MemorySettingsRoute />} />
                  <Route path="/settings" element={<SettingsRoute />} />
                  <Route path="*" element={<ChatStub />} />
                </Routes>
              </HashRouter>
            </ShellNavProvider>
          </ConnectionContext.Provider>
        </SessionProvider>
      </LocaleProvider>
    </QueryClientProvider>
  );
  act(() => root?.render(tree));
  return host;
}

function click(el: Element | null): void {
  if (!(el instanceof HTMLElement)) throw new Error("missing clickable element");
  act(() => {
    el.click();
  });
}

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: loadMessageCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  vi.restoreAllMocks();
  listMemoryItems.mockReset();
  getMemorySettings.mockReset();
  getMemoryNotice.mockReset();
  listMemoryItems.mockResolvedValue({ items: [] });
  getMemorySettings.mockResolvedValue(defaultSettings());
  getMemoryNotice.mockResolvedValue(defaultNotice());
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
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  resetMemorySettingsReturnFocusForTest();
  vi.unstubAllGlobals();
});

describe("QA 시안 12-09 Q6: 기억 화면 ↔ 기억 설정 하위 화면 (#6679)", () => {
  it("AC1·AC2·AC5: 기억 화면 「설정」 → 기억 설정(첫 조절 초점 · 「← 기억」) → 왕복 3회에도 기록 1칸 · 「설정」 단추 복귀", async () => {
    const el = mountApp({ initialHash: "#/memory?kind=decision" });
    await waitUntil(() => el.querySelector('[data-testid="memory-browser"]') !== null, "memory mounted");

    const baseIdx = historyIdx();
    expect(baseIdx).toBe(0);

    for (let round = 0; round < 3; round += 1) {
      // 장면 ①: 기억 화면 머리 오른쪽 「설정」
      const entryBtn = el.querySelector<HTMLElement>('[data-testid="memory-browser-settings"]');
      expect(entryBtn?.textContent).toBe("설정");
      expect(entryBtn?.getAttribute("href")).toBe("#/memory/settings");

      click(entryBtn);
      await waitUntil(
        () =>
          el.querySelector('[data-testid="memory-settings-route"]') !== null &&
          el.querySelector('[data-testid="memory-me-paused"]') !== null,
        `settings mounted round ${round}`
      );

      // 장면 ②: 머리 왼쪽 「← 기억」, 순환 링크 없음
      expect(window.location.hash).toBe("#/memory/settings");
      expect(historyIdx()).toBe(baseIdx + 1);
      const backBtn = el.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
      expect(backBtn?.textContent).toBe("기억");
      expect(backBtn?.getAttribute("aria-label")).toBe("기억으로 돌아가기");
      expect(el.querySelector("h1")?.textContent).toBe("기억 설정");
      expect(el.querySelector('[data-testid="memory-open-browser"]')).toBeNull();

      // AC5 들어가기 초점: 설정의 첫 조절(내 기억 일시정지 스위치)
      const firstControl = el.querySelector<HTMLElement>('[data-testid="memory-me-paused"]');
      await waitUntil(() => document.activeElement === firstControl, `first control focused round ${round}`);
      expect(document.activeElement).toBe(firstControl);

      // 「← 기억」으로 나오기: 뒤로 기록 1칸만 이동 + 쿼리 보존 + 「설정」 단추 초점 복귀
      click(backBtn);
      await waitUntil(
        () => el.querySelector('[data-testid="memory-browser"]') !== null,
        `memory restored round ${round}`
      );
      expect(window.location.hash).toBe("#/memory?kind=decision");
      expect(historyIdx()).toBe(baseIdx);
      expect(document.activeElement).toBe(
        el.querySelector('[data-testid="memory-browser-settings"]')
      );
    }
  });

  it("AC2·AC5: 브라우저 뒤로 가기(popstate)로 나와도 한 칸 뒤로 움직이고 「설정」 단추로 초점이 돌아간다", async () => {
    const el = mountApp({ initialHash: "#/memory" });
    await waitUntil(() => el.querySelector('[data-testid="memory-browser"]') !== null, "memory mounted");
    const baseIdx = historyIdx();

    click(el.querySelector('[data-testid="memory-browser-settings"]'));
    await waitUntil(
      () => el.querySelector('[data-testid="memory-me-paused"]') !== null,
      "settings ready"
    );
    expect(historyIdx()).toBe(baseIdx + 1);

    act(() => {
      window.history.back();
    });
    await waitUntil(
      () => el.querySelector('[data-testid="memory-browser"]') !== null,
      "memory restored via browser back"
    );
    expect(window.location.hash).toBe("#/memory");
    expect(historyIdx()).toBe(baseIdx);
    expect(document.activeElement).toBe(
      el.querySelector('[data-testid="memory-browser-settings"]')
    );
  });

  it("AC3: 설정 화면의 기억 줄은 「기억 열기」 한 줄만 남고, 거기서 들어오면 「← 기억」이 아니라 「← 설정」으로 온 곳에 돌아간다", async () => {
    const el = mountApp({ initialHash: "#/settings" });
    await waitUntil(() => el.querySelector('[data-testid="settings-route"]') !== null, "settings mounted");
    const baseIdx = historyIdx();

    const memoryRow = el.querySelector<HTMLButtonElement>('[data-testid="settings-nav-memory"]');
    expect(memoryRow?.textContent).toBe("기억 열기");
    expect(memoryRow?.getAttribute("data-link")).toBe("memory-settings");

    click(memoryRow);
    await waitUntil(
      () =>
        el.querySelector('[data-testid="memory-settings-route"]') !== null &&
        el.querySelector('[data-testid="memory-me-paused"]') !== null,
      "memory settings from settings nav"
    );

    expect(window.location.hash).toBe("#/memory/settings");
    expect(historyIdx()).toBe(baseIdx + 1);

    const backBtn = el.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    expect(backBtn?.textContent).toBe("설정");
    expect(backBtn?.textContent).not.toBe("기억");
    expect(backBtn?.getAttribute("aria-label")).toBe("설정으로 돌아가기");
    expect(document.activeElement).toBe(el.querySelector('[data-testid="memory-me-paused"]'));

    click(backBtn);
    await waitUntil(
      () => el.querySelector('[data-testid="settings-route"]') !== null,
      "returned to settings route"
    );
    expect(window.location.hash).toBe("#/settings");
    expect(historyIdx()).toBe(baseIdx);
    expect(document.activeElement).toBe(el.querySelector('[data-testid="settings-nav-memory"]'));
  });

  it("AC4: 채팅에서 옛 주소(?section=memory)로 들어오면 기억 설정으로 바꿔 보내고 뒤로는 온 곳(채팅)으로 돌아간다", async () => {
    const el = mountApp({ initialHash: "#/c/general" });
    await waitUntil(() => el.querySelector('[data-testid="chat-stub"]') !== null, "chat mounted");
    const baseIdx = historyIdx();

    click(el.querySelector('[data-testid="open-legacy-memory-settings"]'));
    await waitUntil(
      () =>
        el.querySelector('[data-testid="memory-settings-route"]') !== null &&
        el.querySelector('[data-testid="memory-me-paused"]') !== null,
      "redirected from legacy ?section=memory"
    );

    expect(window.location.hash).toBe("#/memory/settings");
    expect(historyIdx()).toBe(baseIdx + 1);

    const backBtn = el.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    expect(backBtn?.textContent).toBe("돌아가기");

    click(backBtn);
    await waitUntil(() => el.querySelector('[data-testid="chat-stub"]') !== null, "returned to chat");
    expect(window.location.hash).toBe("#/c/general");
    expect(historyIdx()).toBe(baseIdx);
  });

  it("AC4: 첫 항목(idx 0)으로 옛 주소(?section=memory)에 직접 진입해도 기억 설정이 열리고 「← 기억」은 /memory로 안전하게 이동한다", async () => {
    const el = mountApp({ initialHash: "#/settings?section=memory" });
    await waitUntil(
      () =>
        el.querySelector('[data-testid="memory-settings-route"]') !== null &&
        el.querySelector('[data-testid="memory-me-paused"]') !== null,
      "direct legacy entry"
    );

    expect(window.location.hash).toBe("#/memory/settings");
    expect(historyIdx()).toBe(0);
    const backBtn = el.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    expect(backBtn?.textContent).toBe("기억");

    click(backBtn);
    await waitUntil(() => el.querySelector('[data-testid="memory-browser"]') !== null, "fallback to memory");
    expect(window.location.hash).toBe("#/memory");
    expect(historyIdx()).toBe(0);
  });

  it("AC5: 오프라인으로 모든 스위치가 잠겨 있으면 페이지 제목(h1)으로 초점이 폴백해 body로 떨어지지 않는다", async () => {
    const el = mountApp({ initialHash: "#/memory/settings", offline: true });
    await waitUntil(
      () => el.querySelector('[data-testid="memory-me-paused"]') !== null,
      "offline memory settings mounted"
    );
    const firstSwitch = el.querySelector<HTMLButtonElement>('[data-testid="memory-me-paused"]');
    expect(firstSwitch?.disabled).toBe(true);
    const heading = el.querySelector<HTMLHeadingElement>("h1");
    await waitUntil(() => document.activeElement === heading, "fallback focus on h1");
    expect(document.activeElement).toBe(heading);
  });

  it("영어 화면: 새로 추가 · 수정한 모든 진입 · 뒤로 · 제목 · 설정 줄에 한글이 0글자다", async () => {
    const hangul = /[가-힣]/;

    // 1) 기억 화면 머리 오른쪽 「Settings」
    const memoryEl = mountApp({ initialHash: "#/memory", locale: en });
    await waitUntil(() => memoryEl.querySelector('[data-testid="memory-browser"]') !== null, "en memory");
    const entryBtn = memoryEl.querySelector<HTMLElement>('[data-testid="memory-browser-settings"]');
    expect(entryBtn?.textContent).toBe("Settings");
    expect(hangul.test(entryBtn?.textContent ?? "")).toBe(false);

    // 2) 기억 설정 화면(기억에서 진입): 「← Memory」 + 「Memory settings」
    click(entryBtn);
    await waitUntil(
      () => memoryEl.querySelector('[data-testid="memory-settings-route"]') !== null,
      "en memory settings"
    );
    const backFromMemory = memoryEl.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    const heading = memoryEl.querySelector<HTMLElement>("h1");
    expect(backFromMemory?.textContent).toBe("Memory");
    expect(backFromMemory?.getAttribute("aria-label")).toBe("Back to Memory");
    expect(heading?.textContent).toBe("Memory settings");
    expect(hangul.test(backFromMemory?.textContent ?? "")).toBe(false);
    expect(hangul.test(backFromMemory?.getAttribute("aria-label") ?? "")).toBe(false);
    expect(hangul.test(heading?.textContent ?? "")).toBe(false);

    // 3) 설정 화면 목차 「Open Memory」 → 기억 설정 머리 「← Settings」
    const settingsEl = mountApp({ initialHash: "#/settings", locale: en });
    await waitUntil(() => settingsEl.querySelector('[data-testid="settings-route"]') !== null, "en settings");
    const openRow = settingsEl.querySelector<HTMLElement>('[data-testid="settings-nav-memory"]');
    expect(openRow?.textContent).toBe("Open Memory");
    expect(hangul.test(openRow?.textContent ?? "")).toBe(false);

    click(openRow);
    await waitUntil(
      () => settingsEl.querySelector('[data-testid="memory-settings-route"]') !== null,
      "en memory settings from settings"
    );
    const backFromSettings = settingsEl.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    expect(backFromSettings?.textContent).toBe("Settings");
    expect(backFromSettings?.getAttribute("aria-label")).toBe("Back to Settings");
    expect(hangul.test(backFromSettings?.textContent ?? "")).toBe(false);
    expect(hangul.test(backFromSettings?.getAttribute("aria-label") ?? "")).toBe(false);
  });

  it("다국어: 새 사전 키 8개가 7개 언어 카탈로그에 모두 비어 있지 않게 들어 있다", async () => {
    const locales: Array<Parameters<typeof loadMessageCatalog>[0]> = [
      "ko-KR",
      "en-US",
      "ja-JP",
      "zh-Hans",
      "zh-Hant",
      "es-419",
      "fr-FR",
    ];
    const keys = [
      "settings.memory.entryButton",
      "settings.memory.title",
      "settings.memory.openRow",
      "settings.memory.backToMemory",
      "settings.memory.backToMemoryAria",
      "settings.memory.backToSettings",
      "settings.memory.backToSettingsAria",
      "settings.memory.backToPrevious",
    ] as const;

    for (const locale of locales) {
      const catalog = await loadMessageCatalog(locale);
      for (const key of keys) {
        const entry = catalog[key];
        expect(entry, `${locale}:${key}`).toBeDefined();
        expect(entry?.length ?? 0, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("표면 경계(음성/양성 대조): teamMemory 미제공 서버에서는 설정 목차의 기억 줄이 숨고 도달 불가이며, 제공 서버에서는 열린다", async () => {
    const real = surfaces.isSurfaceProvided;
    vi.spyOn(surfaces, "isSurfaceProvided").mockImplementation((id) =>
      id === "teamMemory" ? false : real(id)
    );
    expect(isReachableSettingsSection("memory")).toBe(false);
    const hidden = mountApp({ initialHash: "#/settings" });
    await waitUntil(() => hidden.querySelector('[data-testid="settings-route"]') !== null, "hidden nav");
    expect(hidden.querySelector('[data-testid="settings-nav-memory"]')).toBeNull();

    vi.restoreAllMocks();
    expect(isReachableSettingsSection("memory")).toBe(true);
    const shown = mountApp({ initialHash: "#/settings" });
    await waitUntil(() => shown.querySelector('[data-testid="settings-route"]') !== null, "shown nav");
    expect(shown.querySelector('[data-testid="settings-nav-memory"]')).not.toBeNull();
  });

  it("AC4·엣지: location.state 없이 직접 #/memory/settings(idx 0)에 열면 「← 기억」으로 /memory에 닿고, idx>0(untagged)면 「← 돌아가기」로 이전 화면에 돌아간다", async () => {
    // 1) 직접 북마크 진입 (idx === 0, state 없음)
    const direct = mountApp({ initialHash: "#/memory/settings" });
    await waitUntil(
      () => direct.querySelector('[data-testid="memory-me-paused"]') !== null,
      "direct /memory/settings mounted"
    );
    const directBack = direct.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    expect(directBack?.textContent).toBe("기억");
    click(directBack);
    await waitUntil(
      () => direct.querySelector('[data-testid="memory-browser"]') !== null,
      "direct fallback to /memory"
    );
    expect(window.location.hash).toBe("#/memory");
    expect(historyIdx()).toBe(0);

    // 2) untagged idx > 0 진입 (채팅에서 state 없이 /memory/settings로 이동)
    const fromChat = mountApp({ initialHash: "#/c/general" });
    await waitUntil(() => fromChat.querySelector('[data-testid="chat-stub"]') !== null, "chat ready");
    const baseIdx = historyIdx();
    click(fromChat.querySelector('[data-testid="open-untagged-memory-settings"]'));
    await waitUntil(
      () => fromChat.querySelector('[data-testid="memory-settings-route"]') !== null,
      "untagged /memory/settings mounted"
    );
    const untaggedBack = fromChat.querySelector<HTMLElement>('[data-testid="memory-settings-back"]');
    expect(untaggedBack?.textContent).toBe("돌아가기");
    click(untaggedBack);
    await waitUntil(() => fromChat.querySelector('[data-testid="chat-stub"]') !== null, "returned to chat");
    expect(window.location.hash).toBe("#/c/general");
    expect(historyIdx()).toBe(baseIdx);
  });

  it("AC5·엣지: 비동기 로딩 중 사용자가 「← 기억」으로 초점을 옮기면 뺏지 않고, 셸 바깥에 남은 초점은 첫 조절로 옮긴다", async () => {
    // (a) 로딩 중 사용자가 뒤로 단추로 초점을 옮긴 경우: 데이터 도착 뒤에도 유지
    let resolveFirst!: (value: MemorySettings) => void;
    getMemorySettings.mockReturnValueOnce(
      new Promise<MemorySettings>((resolve) => {
        resolveFirst = resolve;
      })
    );
    const elA = mountApp({ initialHash: "#/memory/settings" });
    await waitUntil(
      () => elA.querySelector('[data-testid="memory-settings-back"]') !== null,
      "settings shell rendered while pending"
    );
    const backBtn = elA.querySelector<HTMLButtonElement>('[data-testid="memory-settings-back"]')!;
    act(() => backBtn.focus());
    expect(document.activeElement).toBe(backBtn);
    await act(async () => {
      resolveFirst(defaultSettings());
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitUntil(
      () => elA.querySelector('[data-testid="memory-me-paused"]') !== null,
      "settings resolved"
    );
    expect(document.activeElement).toBe(backBtn);

    // (b) 셸(라우트 바깥)에 초점이 남아 있는 경우: 데이터 도착 뒤 첫 조절로 이동
    let resolveSecond!: (value: MemorySettings) => void;
    getMemorySettings.mockReturnValueOnce(
      new Promise<MemorySettings>((resolve) => {
        resolveSecond = resolve;
      })
    );
    const externalBtn = document.createElement("button");
    externalBtn.type = "button";
    externalBtn.textContent = "sidebar";
    document.body.append(externalBtn);
    try {
      const elB = mountApp({ initialHash: "#/memory/settings" });
      act(() => externalBtn.focus());
      expect(document.activeElement).toBe(externalBtn);
      await act(async () => {
        resolveSecond(defaultSettings());
        await new Promise((r) => setTimeout(r, 0));
      });
      await waitUntil(
        () => elB.querySelector('[data-testid="memory-me-paused"]') !== null,
        "second settings resolved"
      );
      const firstControl = elB.querySelector<HTMLElement>('[data-testid="memory-me-paused"]');
      await waitUntil(() => document.activeElement === firstControl, "focused first control from outside shell");
      expect(document.activeElement).toBe(firstControl);
    } finally {
      externalBtn.remove();
    }
  });

  it("AC5·엣지: 403 forbidden 오류에서는 페이지 제목(h1)으로 폴백하고, 비기억 라우트로 나간 뒤 잠시 지나면 복귀 초점 표지가 만료된다", async () => {
    getMemorySettings.mockRejectedValue(new ApiError(403, "forbidden"));
    const el = mountApp({ initialHash: "#/c/general" });
    await waitUntil(() => el.querySelector('[data-testid="chat-stub"]') !== null, "chat mounted");
    click(el.querySelector('[data-testid="open-untagged-memory-settings"]'));
    await waitUntil(
      () => el.querySelector('[data-testid="memory-settings-forbidden"]') !== null,
      "forbidden state rendered"
    );
    const heading = el.querySelector<HTMLHeadingElement>("h1");
    await waitUntil(() => document.activeElement === heading, "forbidden fallback on h1");
    expect(document.activeElement).toBe(heading);

    // 채팅으로 돌아간 뒤 만료 시간이 지나면 복귀 초점 표지가 사라져, 나중에 /memory에 들어가도 「설정」 단추로 튀지 않는다.
    getMemorySettings.mockResolvedValue(defaultSettings());
    click(el.querySelector('[data-testid="memory-settings-back"]'));
    await waitUntil(() => el.querySelector('[data-testid="chat-stub"]') !== null, "returned to chat");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    click(el.querySelector('[data-testid="open-memory-from-chat"]'));
    await waitUntil(() => el.querySelector('[data-testid="memory-browser"]') !== null, "opened memory later");
    expect(document.activeElement).not.toBe(
      el.querySelector('[data-testid="memory-browser-settings"]')
    );
  });

  it("표면 바닥 · AppShell 초점 경합 회귀(#6679): 카드 스크롤 면은 카드 화면의 바탕(bg-ground, #8107)이고, AppShell은 /memory/settings 진입 시 restoreSettingsOpener로 초점을 뺏지 않는다", async () => {
    const el = mountApp({ initialHash: "#/memory/settings" });
    await waitUntil(
      () => el.querySelector('[data-testid="memory-settings-body"]') !== null,
      "memory settings body mounted"
    );
    const body = el.querySelector<HTMLElement>('[data-testid="memory-settings-body"]');
    expect(body?.className).toContain("bg-ground");

    const shellSrc = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../app/AppShell.tsx"),
      "utf8"
    );
    expect(shellSrc).toContain("if (routePath === MEMORY_SETTINGS_PATH) return;");
  });
});
