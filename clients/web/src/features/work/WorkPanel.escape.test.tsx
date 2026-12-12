// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { getByRole, queryByRole } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkSession } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// =============================================================================
// #6526: 작업 판(`WorkPanel`)이 「이미 처리된 Esc(`defaultPrevented`)」와 조합 중 Esc에서
// 물러나지 않음(상세·엿보기 해제 또는 판 닫기를 하지 않음)을 잠근다.
// =============================================================================

type QueryState = {
  data: unknown;
  error: unknown;
  isPending: boolean;
  dataUpdatedAt: number;
  refetch: () => unknown;
};

const q = vi.hoisted(() => ({
  sessions: {} as QueryState,
  hosts: {} as QueryState,
}));

vi.mock("./useWorkSessions", () => ({
  useWorkSessions: () => q.sessions,
  useWorkHosts: () => q.hosts,
  useWorkSessionRail: () => ({ uncovered: [], liveEvents: [], controlFrames: [] }),
  useSessionEvents: () => ({
    events: [],
    truncated: false,
    isPending: false,
    error: null,
    data: undefined,
  }),
  useSessionVerification: () => null,
}));
vi.mock("./signedWork", () => ({
  useHumanControlSigning: () => ({
    signatureRequired: false,
    signed: false,
    recheck: () => undefined,
  }),
  useResumeWorkSession: () => async () => {
    throw new Error("unused");
  },
}));
vi.mock("./WorkSessionDetail", () => ({
  WorkSessionDetail: () =>
    createElement("div", { "data-testid": "work-detail-stub" }, createElement("button", { type: "button", "data-testid": "work-detail-child" }, "안쪽")),
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({ groups: { channels: [], dms: [] }, data: [], error: null }),
    useDirectory: () => ({ directory: makeDirectory([]), data: [], error: null }),
  };
});

import { WorkPanel } from "./WorkPanel";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const running = {
  id: "00000000-0000-7000-8000-0000000000a1",
  workspaceId: WS,
  channelId: "00000000-0000-7000-8000-000000000201",
  memberId: ME,
  hostId: "00000000-0000-7000-8000-000000000302",
  rootMessageId: "00000000-0000-7000-8000-0000000000b1",
  tool: "codex",
  label: "UI 검수",
  status: "running",
  observation: "open",
  observerGrantCount: 0,
  remoteAttachAvailable: false,
  remoteDisplayAvailable: false,
  createdAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_000_000,
} as unknown as WorkSession;

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

beforeEach(() => {
  q.sessions = {
    data: [running],
    error: null,
    isPending: false,
    dataUpdatedAt: 1_800_000_000_000,
    refetch: vi.fn(),
  };
  q.hosts = {
    data: [],
    error: null,
    isPending: false,
    dataUpdatedAt: 1_800_000_000_000,
    refetch: vi.fn(),
  };
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

function mountPanel(options: {
  selectedId?: string | null;
  onSelectedIdChange?: (id: string | null) => void;
  onClose?: () => void;
} = {}) {
  const onClose = options.onClose ?? vi.fn();
  const onSelectedIdChange = options.onSelectedIdChange ?? vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const session = {
    workspaceId: WS,
    connStatus: "connected",
    session: { member: { id: ME } },
  } as unknown as SessionContextValue;
  act(() => {
    root?.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          SessionProvider,
          { value: session },
          createElement(LocaleProvider, {
            locale: ko,
            children: createElement(WorkPanel, {
              channelId: null,
              scope: "all",
              onScopeChange: () => undefined,
              selectedId: options.selectedId ?? null,
              onSelectedIdChange,
              openingThreadId: null,
              threadOpenError: null,
              onOpenThread: () => undefined,
              onClose,
            }),
          })
        )
      )
    );
  });
  const panel = host.querySelector<HTMLElement>('[data-testid="work-panel"]')!;
  return { host, panel, onClose, onSelectedIdChange };
}

function fireEsc(
  target: HTMLElement,
  init: KeyboardEventInit & { keyCode?: number; alreadyPrevented?: boolean } = {}
) {
  const { alreadyPrevented = false, keyCode, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: keyCode });
  }
  const prevent = (e: Event) => e.preventDefault();
  if (alreadyPrevented) {
    // 안쪽 자식이 Esc를 이미 처리(preventDefault)하고 이벤트가 aside로 올라오는 경로를 그대로 재현한다.
    target.addEventListener("keydown", prevent);
  }
  try {
    act(() => {
      target.dispatchEvent(event);
    });
  } finally {
    if (alreadyPrevented) {
      target.removeEventListener("keydown", prevent);
    }
  }
  return event;
}

describe("작업 판(WorkPanel) Esc 가드 (#6526)", () => {
  it("안쪽 자식이 이미 처리한 Esc(defaultPrevented)에서는 판을 닫지 않고, 처리되지 않은 Esc가 닫는다", () => {
    const { host: el, onClose } = mountPanel();
    const row = el.querySelector<HTMLElement>('[data-testid="work-session-row"]')!;

    fireEsc(row, { alreadyPrevented: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEsc(row);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("상세 화면에서도 이미 처리된 Esc는 상세에서 물러나지 않고, 일반 Esc만 목록으로 물러난다", () => {
    const { host: el, onSelectedIdChange, onClose } = mountPanel({ selectedId: running.id });
    const child = el.querySelector<HTMLElement>('[data-testid="work-detail-child"]')!;

    fireEsc(child, { alreadyPrevented: true });
    expect(onSelectedIdChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEsc(child);
    expect(onSelectedIdChange).toHaveBeenCalledWith(null);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("엿보기(peek)에서도 이미 처리된 Esc는 엿보기를 닫지 않고, 일반 Esc만 한 단계 물러난다", () => {
    const { host: el, onClose } = mountPanel();
    const row = el.querySelector<HTMLElement>('[data-testid="work-session-row"]')!;
    act(() => row.click());
    const peek = el.querySelector<HTMLElement>('[data-testid="work-session-peek"]')!;
    expect(peek).not.toBeNull();

    fireEsc(peek, { alreadyPrevented: true });
    expect(el.querySelector('[data-testid="work-session-peek"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEsc(peek);
    expect(el.querySelector('[data-testid="work-session-peek"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("조합 중 Esc(isComposing · keyCode 229)에서는 작업 판이 물러나지 않는다", () => {
    const { host: el, onClose } = mountPanel();
    const row = el.querySelector<HTMLElement>('[data-testid="work-session-row"]')!;

    fireEsc(row, { isComposing: true });
    fireEsc(row, { isComposing: false, keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    fireEsc(row, { isComposing: false });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("작업 판(WorkPanel) 넓게 보기 단추의 낭독 (#6871)", () => {
  it("낭독 이름은 누르기 전후 하나로 같고, 눌림은 aria-pressed만 바뀐다", () => {
    const { host: el } = mountPanel();
    const before = getByRole(el, "button", { name: "패널 넓게 보기", pressed: false });
    expect(before.getAttribute("data-testid")).toBe("work-panel-wide");

    act(() => before.click());
    // 이름이 눌림에 따라 「좁게 보기」로 바뀌면 이 질의가 빈다: 같은 이름 · 눌림 참인 단추가 같은 노드여야 한다.
    const after = getByRole(el, "button", { name: "패널 넓게 보기", pressed: true });
    expect(after).toBe(before);
    expect(queryByRole(el, "button", { name: "패널 좁게 보기" })).toBeNull();

    act(() => after.click());
    expect(getByRole(el, "button", { name: "패널 넓게 보기", pressed: false })).toBe(before);
  });
});
