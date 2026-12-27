// @vitest-environment jsdom

import { act, createElement, useRef, useState } from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/i18n/useFormatMessage", async () => {
  const { koreanFormatMessage } = await import("@/testing/koLocale");
  return { useFormatMessage: () => koreanFormatMessage };
});
import { ApiError, type MembershipRole, type RosterMember } from "@momo/core/lib/api";
import { createDeferred } from "@momo/core/testkit";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import koTimeline from "../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/timeline.json";

// =============================================================================
// 채널 멤버 패널의 「채널에서 내보내기」 (#5778) — jsdom 판. 실제 서버·브라우저 왕복은 인계의 e2e 스크립트가 잰다.
//
//   - 줄 끝 ⋯ 은 서버 사다리의 거울에서만 선다: 소유자는 관리자·멤버·게스트, 관리자는 멤버·게스트, 그 밖은 0. 나·에이전트 줄 0
//   - 확인은 패널 **안의** 단계(`ConfirmStage`)이고, 서버가 답하기 전에는 줄이 그대로이며 취소가 잠긴다
//   - 성공하면 그 줄이 사라지고 발치에 한 줄 영수증, 실패하면 단계 안에 사전의 사유 문장
// =============================================================================

const api = vi.hoisted(() => ({
  fetchAllActiveAgentRuns: vi.fn(),
  fetchAgentLiveness: vi.fn(),
  fetchRoster: vi.fn(),
  removeChannelMember: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});

import { ChannelTopicDialog } from "./ChannelContextControls";
import { ChannelMemberPanel } from "./ChannelMemberPanel";
import { ChannelMemberDialog } from "./LazyChannelDialogs";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => ChannelMemberDialog.preload());

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const DOHYEON = "00000000-0000-7000-8000-00000000a001"; // 소유자
const SEOYEON = "00000000-0000-7000-8000-00000000a002"; // 관리자
const HANEUL = "00000000-0000-7000-8000-00000000a003"; // 멤버
const SERIN = "00000000-0000-7000-8000-00000000a005"; // 게스트
const AGENT = "00000000-0000-7000-8000-000000000102";
const KO = koTimeline as Record<string, string>;

function member(id: string, kind: "human" | "agent", name: string, handle: string, role: MembershipRole): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind,
    status: "active",
    displayName: name,
    handle,
    role,
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  } as RosterMember;
}

const MEMBERS: RosterMember[] = [
  member(DOHYEON, "human", "김도현", "dohyeon", "owner"),
  member(SEOYEON, "human", "이서연", "seoyeon", "admin"),
  member(HANEUL, "human", "정하늘", "haneul", "member"),
  member(SERIN, "human", "오세린", "serin", "guest"),
  member(AGENT, "agent", "김인턴", "kim-intern", "member"),
];

let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;
let korean: AppLocale;
/** 가짜 서버의 명부. 내보내기를 받으면 그 사람의 이 채널이 빠진다(다시 읽기가 서버의 지금을 돌려준다). */
let serverRoster: RosterMember[] = MEMBERS;
const serverRemoves = (memberId: string) => {
  serverRoster = serverRoster.map((m) => (m.id === memberId ? { ...m, channelIds: [], channelCount: 0 } : m));
};

function session(viewer: string): SessionContextValue {
  const me = MEMBERS.find((m) => m.id === viewer)!;
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: viewer, workspaceId: WS, kind: "human", displayName: me.displayName, handle: me.handle },
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function tree(viewer: string, members: RosterMember[], offline: boolean) {
  return createElement(
    QueryClientProvider,
    { client },
    createElement(LocaleProvider, {
      locale: korean,
      children: createElement(
        SessionProvider,
        { value: session(viewer) },
        createElement(ChannelMemberPanel, {
          channelId: CH,
          channelName: "release-notes",
          members,
          status: "ready",
          offline,
          onRetry: () => undefined,
          onAddMember: () => undefined,
        })
      ),
    })
  );
}

async function mountOpen(viewer: string, offline = false) {
  client.setQueryData(["roster", WS], MEMBERS);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(tree(viewer, MEMBERS, offline));
  });
  await settle();
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="channel-member-count"]')!.click();
  });
  await settle();
}

/** 명부 캐시가 바뀌면 셸은 채널의 멤버를 다시 세어 넘긴다 — 그 재계산을 흉내 낸다. */
async function rerenderFromRoster(viewer: string) {
  const roster = client.getQueryData<RosterMember[]>(["roster", WS]) ?? [];
  await act(async () => {
    root?.render(tree(viewer, roster.filter((m) => m.channelIds.includes(CH)), false));
  });
  await settle();
}

const rowMenus = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="channel-member-row-menu"]')].map(
    (button) => button.closest<HTMLElement>('[data-testid="channel-member-item"]')!.dataset.memberId
  );
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rowOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="channel-member-item"][data-member-id="${id}"]`);

async function press(target: HTMLElement) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
  });
  await settle();
}

/** 확정은 서고 나서 500ms 동안 눌림을 받지 않는다(공용 확인 몸): 사람이 읽고 누르는 것처럼 그 뒤에 누른다. */
async function pressConfirm() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, CONFIRM_ARM_MS + 40));
  });
  expect(byId("channel-member-remove-stage-confirm")!.getAttribute("data-armed")).toBe("true");
  await press(byId("channel-member-remove-stage-confirm")!);
}

async function openStageFor(id: string) {
  const trigger = rowOf(id)!.querySelector<HTMLElement>('[data-testid="channel-member-row-menu"]')!;
  await press(trigger);
  await press(byId("channel-member-remove")!);
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
  for (const fn of Object.values(api)) fn.mockReset();
  serverRoster = MEMBERS;
  api.fetchRoster.mockImplementation(async () => serverRoster);
  api.fetchAllActiveAgentRuns.mockResolvedValue({ runs: [], truncated: false, pages: 1 });
  api.fetchAgentLiveness.mockRejectedValue(new ApiError(404, "not hosted"));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

describe("줄 끝 ⋯ 은 서버 사다리의 거울에서만 선다 (#5778)", () => {
  it("소유자: 관리자·멤버·게스트 줄에만 — 내 줄·에이전트 줄에는 없다", async () => {
    await mountOpen(DOHYEON);
    expect(rowMenus().sort()).toEqual([SEOYEON, HANEUL, SERIN].sort());
  });

  it("관리자: 멤버·게스트 줄에만 — 소유자·다른 관리자(나)에게는 없다", async () => {
    await mountOpen(SEOYEON);
    expect(rowMenus().sort()).toEqual([HANEUL, SERIN].sort());
  });

  it.each([
    ["멤버", HANEUL],
    ["게스트", SERIN],
  ])("%s: 줄이 아예 없다", async (_name, viewer) => {
    await mountOpen(viewer);
    expect(rowMenus()).toEqual([]);
    expect(byId("channel-member-remove")).toBeNull();
  });
});

describe("확인 단계 → 서버 → 줄과 영수증 (#5778)", () => {
  it("단계는 패널 안에 서고, 답하기 전에는 줄이 그대로이며 취소가 잠긴다. 받으면 줄이 사라지고 발치에 영수증", async () => {
    const pending = createDeferred<unknown>();
    api.removeChannelMember.mockReturnValue(pending.promise);
    await mountOpen(SEOYEON);
    await openStageFor(HANEUL);

    const stage = byId("channel-member-remove-stage")!;
    expect(stage).not.toBeNull();
    // 두 번째 대화상자가 아니라 패널 안의 단계다(§3.4).
    expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(1);
    expect(stage.textContent).toContain(KO["timeline.memberPanel.removeTitle"].replace("{name}", "정하늘"));
    expect(api.removeChannelMember).not.toHaveBeenCalled();

    await pressConfirm();
    expect(api.removeChannelMember).toHaveBeenCalledWith(WS, CH, HANEUL);
    expect(byId("channel-member-remove-stage-confirm")!.getAttribute("aria-busy")).toBe("true");
    expect(byId("channel-member-remove-stage-cancel")!.getAttribute("aria-disabled")).toBe("true");
    await press(byId("channel-member-remove-stage-cancel")!);
    expect(byId("channel-member-remove-stage")).not.toBeNull();
    expect(rowOf(HANEUL)).not.toBeNull();
    // 셸은 명부 캐시로 채널 멤버를 센다: 서버가 답하기 전에는 캐시도 그대로다(낙관 삭제 없음).
    expect(client.getQueryData<RosterMember[]>(["roster", WS])!.find((m) => m.id === HANEUL)!.channelIds).toEqual([CH]);

    await act(async () => {
      serverRemoves(HANEUL);
      pending.resolve({});
      await Promise.resolve();
    });
    await settle();
    await rerenderFromRoster(SEOYEON);

    expect(byId("channel-member-remove-stage")).toBeNull();
    expect(rowOf(HANEUL)).toBeNull();
    // 그 줄은 사라졌으니 초점은 목록 칸으로 간다(몸 밖으로 떨어지지 않는다).
    expect(document.activeElement).toBe(byId("channel-member-list"));
    const receipt = byId("channel-member-removed")!;
    expect(receipt.getAttribute("role")).toBe("status");
    expect(receipt.textContent).toBe(KO["timeline.memberPanel.removed"].replace("{name}", "정하늘"));
    // 명부 캐시에서도 그 사람의 이 채널만 빠졌다.
    const roster = client.getQueryData<RosterMember[]>(["roster", WS])!;
    expect(roster.find((m) => m.id === HANEUL)!.channelIds).toEqual([]);
    expect(roster.find((m) => m.id === SERIN)!.channelIds).toEqual([CH]);
  });

  it("Esc: 단계가 서 있으면 단계만 내리고 패널은 그대로, 요청이 도는 동안은 아무 일도 없다 (#5818 검수 M4)", async () => {
    const pending = createDeferred<unknown>();
    api.removeChannelMember.mockReturnValue(pending.promise);
    await mountOpen(SEOYEON);
    const escape = async () => {
      await act(async () => {
        // 실제 키 입력처럼 초점 요소에서 올라간다(단계가 서면 초점은 취소로 들어가 있다).
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
        );
      });
      await settle();
    };
    // 대조: 요청이 나가기 전의 Esc 는 단계만 내린다(이 시험이 Esc 를 실제로 보낸다는 증거).
    await openStageFor(HANEUL);
    await escape();
    expect(byId("channel-member-remove-stage")).toBeNull();
    expect(byId("channel-member-panel")).not.toBeNull();

    await openStageFor(HANEUL);
    await pressConfirm();
    expect(api.removeChannelMember).toHaveBeenCalledTimes(1);
    expect(byId("channel-member-remove-stage-confirm")!.getAttribute("aria-busy")).toBe("true");
    await escape();
    // 요청이 이미 나갔다: 단계도 패널도 그대로 서서 결과를 기다린다.
    expect(byId("channel-member-remove-stage")).not.toBeNull();
    expect(byId("channel-member-panel")).not.toBeNull();
    await act(async () => {
      pending.resolve({});
      await Promise.resolve();
    });
    await settle();
  });

  it("바깥 누름: 요청이 도는 동안은 패널이 닫히지 않고, 돌지 않을 때는 닫힌다 (#5818 검수 M4)", async () => {
    const pending = createDeferred<unknown>();
    api.removeChannelMember.mockReturnValue(pending.promise);
    const outsidePress = async () => {
      const overlay = document.querySelector<HTMLElement>("[data-overlay-layer], [data-state='open'].fixed.inset-0") ?? document.body;
      await act(async () => {
        overlay.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
        overlay.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
        overlay.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
      });
      await settle();
    };
    await mountOpen(SEOYEON);
    await openStageFor(HANEUL);
    await pressConfirm();
    expect(byId("channel-member-remove-stage-confirm")!.getAttribute("aria-busy")).toBe("true");
    await outsidePress();
    expect(byId("channel-member-panel")).not.toBeNull();
    expect(byId("channel-member-remove-stage")).not.toBeNull();
    await act(async () => {
      pending.resolve({});
      await Promise.resolve();
    });
    await settle();
  });

  it("영수증: 이름만 말줄임이고 앞뒤 낱말은 줄지 않으며, 낭독은 전체 문장이다 (#5818 검수 M5)", async () => {
    api.removeChannelMember.mockResolvedValue({});
    await mountOpen(SEOYEON);
    await openStageFor(HANEUL);
    await pressConfirm();
    await settle();
    const receipt = byId("channel-member-removed")!;
    const name = byId("channel-member-removed-name")!;
    expect(name.textContent).toBe("정하늘");
    expect(name.className).toContain("truncate");
    // 서술어(「 님을 채널에서 내보냈어요.」)는 줄지 않는 조각이다: 이름 칸이 좁아져도 행동이 남는다.
    const after = name.nextElementSibling as HTMLElement;
    expect(after.textContent).toBe(" 님을 채널에서 내보냈어요.");
    expect(after.className).toContain("shrink-0");
    expect(receipt.textContent).toBe(KO["timeline.memberPanel.removed"].replace("{name}", "정하늘"));
  });

  it("거절되면 단계 안에서 사전의 사유 문장을 말하고 줄은 그대로다", async () => {
    api.removeChannelMember.mockRejectedValue(new ApiError(403, "workspace owner or admin role required"));
    await mountOpen(SEOYEON);
    await openStageFor(SERIN);
    await pressConfirm();
    await settle();
    expect(byId("channel-member-remove-stage-error")!.textContent).toBe(KO["timeline.memberPanel.removeErrorForbidden"]);
    expect(byId("channel-member-remove-stage")).not.toBeNull();
    expect(rowOf(SERIN)).not.toBeNull();
  });

  it("오프라인이면 확정이 잠기고 까닭을 가리킨다", async () => {
    await mountOpen(SEOYEON, true);
    await openStageFor(HANEUL);
    const confirm = byId("channel-member-remove-stage-confirm")!;
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(confirm.getAttribute("aria-describedby")).toBeTruthy();
    await press(confirm);
    expect(api.removeChannelMember).not.toHaveBeenCalled();
  });

  it("취소하면 단계가 내려가고 목록이 다시 보이며, 초점은 단계를 연 ⋯ 로 돌아온다", async () => {
    await mountOpen(SEOYEON);
    await openStageFor(HANEUL);
    // 서면 초점이 안전한 쪽(취소)에 있다(§3.4).
    expect(document.activeElement).toBe(byId("channel-member-remove-stage-cancel"));
    // 단계가 서 있는 동안 뒤 목록은 `invisible` 빈 칸 대신 흐리게 남고 `inert`·`aria-hidden` 으로 잠긴다(#5913 M1).
    const frame = byId("channel-member-frame")!;
    const behind = frame.firstElementChild as HTMLElement;
    const stage = byId("channel-member-remove-stage")!;
    expect(behind.hasAttribute("inert")).toBe(true);
    expect(behind.getAttribute("aria-hidden")).toBe("true");
    expect(behind.className).not.toContain("invisible");
    expect(behind.className).toContain("opacity-30");
    expect(behind.className).toContain("pointer-events-none");
    // 단계는 칸 전체를 빈 여백으로 늘이지 않고 내용 높이(`self-start`)로 선다.
    expect(stage.className).toContain("self-start");
    expect(stage.className).toContain("bg-surface-raised");

    await press(byId("channel-member-remove-stage-cancel")!);
    expect(byId("channel-member-remove-stage")).toBeNull();
    expect(behind.hasAttribute("inert")).toBe(false);
    expect(behind.getAttribute("aria-hidden")).toBeNull();
    expect(rowOf(HANEUL)).not.toBeNull();
    expect(document.activeElement).toBe(rowOf(HANEUL)!.querySelector('[data-testid="channel-member-row-menu"]'));
    expect(api.removeChannelMember).not.toHaveBeenCalled();
  });
});

describe("D5 · ChannelContextControls 두 창 · 위험 입구와 확인 단계 · 6파일 정적 가드 (#7490)", () => {
  it("ChannelTopicDialog: 머리 X 1개, 발 닫기 0개, X 첫 초점, 닫으면 opener로 초점 복귀", async () => {
    function TopicHost() {
      const [open, setOpen] = useState(false);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { ref: openerRef, type: "button", "data-testid": "topic-opener", onClick: () => setOpen(true) },
          "열기"
        ),
        createElement(ChannelTopicDialog, {
          topic: "배포 일정과 릴리스 체크리스트를 공유하는 채널이에요.",
          open,
          onOpenChange: setOpen,
          opener: openerRef,
        })
      );
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(LocaleProvider, { locale: korean, children: createElement(TopicHost) }));
    });
    await settle();

    const opener = byId("topic-opener")!;
    opener.focus();
    await act(async () => {
      opener.click();
    });
    await settle();

    const dlg = byId("channel-topic-dialog")!;
    const header = dlg.querySelector<HTMLElement>("[data-dialog-header]")!;
    const body = dlg.querySelector<HTMLElement>("[data-dialog-body]")!;
    const closeX = header.querySelector<HTMLButtonElement>("[data-dialog-close]")!;
    expect(header).not.toBeNull();
    expect(closeX).not.toBeNull();
    expect(dlg.querySelectorAll("[data-dialog-close]")).toHaveLength(1);
    expect(dlg.querySelector("[data-dialog-footer]")).toBeNull();
    expect(byId("channel-topic-close")).toBeNull();
    expect(body.className.split(/\s+/)).toContain("dialog-scroll-edge");
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(byId("channel-topic-full")?.textContent).toBe("배포 일정과 릴리스 체크리스트를 공유하는 채널이에요.");
    expect(document.activeElement).toBe(closeX);

    await act(async () => {
      closeX.click();
    });
    await settle();
    expect(byId("channel-topic-dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("ChannelMemberPanel: 고정 머리·발 선 0곳, 위험 입구는 빨강 글자만, 확인 단계의 위험 확정만 채운다", async () => {
    await mountOpen(SEOYEON);
    const panel = byId("channel-member-panel")!;
    const header = panel.querySelector<HTMLElement>("[data-dialog-header]")!;
    const body = panel.querySelector<HTMLElement>("[data-dialog-body]")!;
    const footer = panel.querySelector<HTMLElement>("[data-dialog-footer]")!;

    expect(header).not.toBeNull();
    expect(header.className.split(/\s+/)).not.toContain("border-b");
    expect(body.className.split(/\s+/)).toContain("dialog-scroll-edge");
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(footer.className.split(/\s+/)).not.toContain("border-t");
    expect(panel.className.split(/\s+/)).toContain("dialog-panel-full");

    // 위험 입구(메뉴 항목): 빨강 글자만(text-danger), 빨강 채움(bg-danger-fill) 없음
    const trigger = rowOf(HANEUL)!.querySelector<HTMLElement>('[data-testid="channel-member-row-menu"]')!;
    await press(trigger);
    const dangerEntry = byId("channel-member-remove")!;
    expect(dangerEntry.className.split(/\s+/)).toContain("text-danger");
    expect(dangerEntry.className.split(/\s+/)).not.toContain("bg-danger-fill");

    // 확인 단계: 고정 border-b 없음, 취소 채움 없음, 위험 확정만 bg-danger-fill
    await press(dangerEntry);
    const stage = byId("channel-member-remove-stage")!;
    const cancel = byId("channel-member-remove-stage-cancel")!;
    const confirm = byId("channel-member-remove-stage-confirm")!;
    expect(stage.className.split(/\s+/)).not.toContain("border-b");
    expect(cancel.className.split(/\s+/)).not.toContain("bg-danger-fill");
    expect(confirm.className.split(/\s+/)).toContain("bg-danger-fill");
    expect(confirm.getAttribute("data-tone")).toBe("destructive");
  });

  it("ChannelMemberPanel: 낮은 창에서 오프라인 띠를 반영하고 확인 단계 겹침은 중복 합산하지 않으며 data-dialog-body-shell과 바깥 스크롤 선이 동작한다 (#7490 r2 M1·M2)", async () => {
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
      await mountOpen(SEOYEON, true);
      const panel = byId("channel-member-panel")!;
      const header = panel.querySelector<HTMLElement>("[data-dialog-header]")!;
      const offlineBanner = byId("channel-member-offline")!;
      const frame = byId("channel-member-frame")!;
      const body = panel.querySelector<HTMLElement>("[data-dialog-body]")!;
      const bodyContent = panel.querySelector<HTMLElement>("[data-dialog-body-content]")!;
      const footer = panel.querySelector<HTMLElement>("[data-dialog-footer]")!;

      expect(frame.hasAttribute("data-dialog-body-shell")).toBe(true);

      let panelHeight = 340;
      const panelScrollHeight = 1040;
      let panelScrollTop = 0;
      Object.defineProperty(panel, "clientHeight", { configurable: true, get: () => panelHeight });
      Object.defineProperty(panel, "scrollHeight", { configurable: true, get: () => panelScrollHeight });
      Object.defineProperty(panel, "scrollTop", {
        configurable: true,
        get: () => panelScrollTop,
        set: (v: number) => {
          panelScrollTop = v;
        },
      });
      vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({ height: 108 }) as DOMRect);
      vi.spyOn(offlineBanner, "getBoundingClientRect").mockImplementation(() => ({ height: 40 }) as DOMRect);
      vi.spyOn(bodyContent, "getBoundingClientRect").mockImplementation(() => ({ height: 800 }) as DOMRect);
      vi.spyOn(footer, "getBoundingClientRect").mockImplementation(() => ({ height: 76 }) as DOMRect);
      vi.spyOn(window, "getComputedStyle").mockImplementation(
        (el) =>
          ({
            display: el === frame ? "grid" : "flex",
            position: "static",
            paddingTop: el === body ? "16px" : "0px",
            marginTop: el === offlineBanner ? "16px" : "0px",
            marginBottom: "0px",
            getPropertyValue: (prop: string) => (prop === "--spacing-dialog-body-min" ? "120px" : ""),
          }) as unknown as CSSStyleDeclaration
      );

      // 340 - 108 - 76 - 16 = 140(>=120)이지만 오프라인 띠(40 + mt 16)를 빼면 84(<120) → 머리 스크롤 전환
      act(() => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      });
      expect(panel.getAttribute("data-dialog-header-scroll")).toBe("true");
      expect(panel.getAttribute("data-scroll-top")).toBe("false");
      expect(panel.getAttribute("data-scroll-bottom")).toBe("true");

      // 스크롤 후 확인 단계를 띄워도 grid 겹침 요소는 extraChromeHeight에 중복 합산되지 않는다.
      panelScrollTop = 240;
      act(() => {
        panel.dispatchEvent(new Event("scroll"));
      });
      expect(panel.getAttribute("data-scroll-top")).toBe("true");
      expect(panel.getAttribute("data-scroll-bottom")).toBe("true");

      // 창이 충분히 커지면(420: 420 - 108 - 56 - 76 - 16 = 164 >= 120) 확인 단계가 서 있어도 일반 모드로 복귀하고 scrollTop이 0으로 초기화된다.
      const trigger = rowOf(HANEUL)!.querySelector<HTMLElement>('[data-testid="channel-member-row-menu"]')!;
      await press(trigger);
      await press(byId("channel-member-remove")!);
      const stage = byId("channel-member-remove-stage")!;
      vi.spyOn(stage, "getBoundingClientRect").mockImplementation(() => ({ height: 220 }) as DOMRect);

      panelHeight = 420;
      act(() => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      });
      expect(panel.getAttribute("data-dialog-header-scroll")).toBeNull();
      expect(panelScrollTop).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("D5 대상 파일 코드에 고정 머리·발 선(border-b/border-t), 회색 안내 상자, 직접 role=alertdialog가 0건이다", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = [
      resolve(here, "AddChannelMemberDialog.tsx"),
      resolve(here, "ChannelBrowseDialog.tsx"),
      resolve(here, "ChannelContextControls.tsx"),
      resolve(here, "ChannelMemberPanel.tsx"),
      resolve(here, "CreateChannelDialog.tsx"),
      resolve(here, "RenameChannelDialog.tsx"),
      resolve(here, "../directory/NewDmDialog.tsx"),
    ];
    for (const file of files) {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(?<!:)\/\/.*$/gm, "");
      expect(code, `${file}: border-b`).not.toMatch(/border-b( |")/);
      expect(code, `${file}: border-t`).not.toMatch(/border-t( |")/);
      expect(code, `${file}: bg-surface-muted`).not.toMatch(/bg-surface-muted/);
      expect(code, `${file}: role=alertdialog`).not.toMatch(/role="alertdialog"/);
    }
  });
});
