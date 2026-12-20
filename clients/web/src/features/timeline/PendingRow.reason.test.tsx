// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import type { SendFailureKind } from "@momo/core/features/connection/sendFailure";
import type { SendEntry, SendStage } from "@momo/core/features/connection/sendQueue";
import type { SendFailReason } from "@momo/core/features/connection/sendVerdict";
import type { RosterMember } from "@momo/core/lib/api";
import { PendingRow } from "./PendingRow";
import { TimelineLiveContext } from "./timelineLiveContext";

// =============================================================================
// #5221 → #6852: 보내지 못한 글의 이유와 여러 글의 알약.
//
// #6852(보내기 시안 3판): 줄에는 이유 글이 없다. 이유는 아이콘에 올리거나 초점이 가면 풍선에 「이유 한 문장 · 아이콘의 이름」으로 서고, 낭독은
// 아이콘의 설명으로 읽는다. 갈래는 코어 줄의 이유 여덟(`SendFailReason`)이고 상태 코드 · 서버 원문은 어디에도 없다. 연필(입력창으로)은
// 코어의 거절 판정(`stage === "rejected"`)에만 선다 — 이유 문구의 갈래로 가르면 5xx 세 번의 실패에도 연필이 선다.
// 알약은 실패한 줄이 둘 이상일 때 마지막 실패 줄에만 서고 N(실패한 줄 모두) · M(거절이 아닌 줄)을 말한다. 「모두 지우기」는 확인을 한 번 받는다.
// =============================================================================

const WORKSPACE = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-0000000001ff";
const CHANNEL = "00000000-0000-7000-8000-000000000201";

const directory = makeDirectory([
  {
    id: ME,
    workspaceId: WORKSPACE,
    kind: "human",
    status: "active",
    displayName: "박서연",
    handle: "seoyeon",
    channelCount: 1,
    channelIds: [CHANNEL],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember,
]);

function row(over: Partial<PendingMessage> = {}): PendingMessage {
  return {
    clientMsgId: "k1",
    channelId: CHANNEL,
    authorMemberId: ME,
    body: "금요일 배포 공지 초안이에요",
    createdAtMs: Date.UTC(2026, 10, 3, 5, 0, 0),
    sinceSeq: 10,
    status: "failed",
    ...over,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WORKSPACE, kind: "human", displayName: "박서연", handle: "seoyeon" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WORKSPACE,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

let korean: AppLocale;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
});
afterEach(() => cleanup());

function entry(stage: SendStage, reason: SendFailReason | null): SendEntry {
  return {
    clientMsgId: "k1",
    channelId: CHANNEL,
    stage,
    firstSentAt: Date.UTC(2026, 10, 3, 5, 0, 0),
    attempts: 3,
    serverErrors: 0,
    lastAttemptAt: null,
    lastPullAt: null,
    pulls: 0,
    nextAt: null,
    serverWait: false,
    reason,
  } as SendEntry;
}

function mount(props: {
  pending?: PendingMessage;
  failureKind?: SendFailureKind | null;
  sendEntry?: SendEntry;
  onPencil?: (id: string) => void;
  pencilBlocked?: boolean;
  failedCount?: number;
  resendableCount?: number;
  onResendAll?: () => Promise<void> | void;
  onDiscardAll?: () => void;
  onDiscard?: (id: string) => void;
  discardableCount?: number;
}) {
  return render(rowElement(props));
}

function rowElement(props: Parameters<typeof mount>[0]) {
  return (
    <LocaleProvider locale={korean}>
      <SessionProvider value={sessionValue()}>
        <PendingRow
          pending={props.pending ?? row()}
          startsGroup
          directory={directory}
          onResend={vi.fn()}
          onDiscard={props.onDiscard ?? vi.fn()}
          failureKind={props.failureKind}
          sendEntry={props.sendEntry}
          onPencil={props.onPencil}
          pencilBlocked={props.pencilBlocked}
          failedCount={props.failedCount}
          resendableCount={props.resendableCount}
          onResendAll={props.onResendAll}
          onDiscardAll={props.onDiscardAll}
          discardableCount={props.discardableCount}
        />
      </SessionProvider>
    </LocaleProvider>
  );
}

/** 눈에 보이는 글자: 숨긴 노드(`hidden` — 낭독 설명의 원문)와 풍선은 뺀다. */
function visibleText(element: HTMLElement): string {
  const copy = element.cloneNode(true) as HTMLElement;
  for (const node of Array.from(copy.querySelectorAll('[hidden], [data-testid="tooltip"]'))) node.remove();
  return copy.textContent ?? "";
}

/** 이 단추의 접근 설명 모두(`aria-describedby`의 id 여럿, #6920). */
function describedText(button: HTMLElement): string {
  return (button.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
}

/** 이 단추의 접근 설명(`aria-describedby`가 가리키는 글). */
function description(button: HTMLElement): string {
  const id = button.getAttribute("aria-describedby") ?? "";
  return document.getElementById(id)?.textContent ?? "";
}

const SENTENCES: Record<SendFailReason, string> = {
  offline: "오프라인이라 보내지 못했어요",
  server: "서버에 닿지 못해 보내지 못했어요",
  busy: "서버가 바빠 보내지 못했어요. 잠시 뒤에 다시 보내 주세요",
  serverError: "서버에 문제가 있어 보내지 못했어요",
  forbidden: "이 대화에는 보낼 수 없어요",
  notFound: "답하려던 글을 찾을 수 없어 보내지 못했어요",
  rejected: "서버가 이 글을 받지 않았어요",
  unknown: "알 수 없는 문제로 보내지 못했어요",
};

const REJECTED_REASONS: readonly SendFailReason[] = ["forbidden", "notFound", "rejected"];

describe("PendingRow: 이유는 풍선 · 낭독으로만 (#6852)", () => {
  // 지키는 것: 갈래 여덟이 서로 다른 완결된 문장이고, 줄에는 이유 글이 없으며, 풍선은 「이유 · 이름」이다. 코드 · 원문 0.
  it("이유 여덟마다 다른 문장이 풍선과 낭독 설명에 서고, 줄의 글자에는 없다", () => {
    const seen = new Set<string>();
    for (const reason of Object.keys(SENTENCES) as SendFailReason[]) {
      const stage: SendStage = REJECTED_REASONS.includes(reason) ? "rejected" : "failed";
      const { unmount } = mount({ sendEntry: entry(stage, reason), onPencil: vi.fn() });
      const first = screen.getByTestId(stage === "rejected" ? "pending-pencil" : "pending-resend");
      const name = stage === "rejected" ? "입력창으로" : "다시 보내기";
      expect(first.getAttribute("aria-label")).toBe(name);
      expect(description(first)).toBe(SENTENCES[reason]);
      expect(description(screen.getByTestId("pending-discard"))).toBe(SENTENCES[reason]);
      act(() => first.focus());
      const tip = screen.getByTestId("tooltip").textContent ?? "";
      expect(tip).toBe(`${SENTENCES[reason]} · ${name}`);
      expect(tip).not.toMatch(/\d{3}/);
      const text = visibleText(screen.getByTestId("timeline-pending"));
      expect(text).not.toContain(SENTENCES[reason]);
      expect(text).not.toMatch(/\d{3}/);
      seen.add(SENTENCES[reason]);
      unmount();
    }
    expect(seen.size).toBe(8);
  });

  it("줄이 모르는 실패 행은 남겨 둔 원인 한 줄(셋)로, 그것도 없으면 「알 수 없음」으로 말한다", () => {
    const expected: Record<SendFailureKind, string> = {
      offline: SENTENCES.offline,
      server: SENTENCES.server,
      rejected: SENTENCES.rejected,
    };
    for (const kind of ["offline", "server", "rejected"] as const) {
      const { unmount } = mount({ failureKind: kind });
      expect(description(screen.getByTestId("pending-resend"))).toBe(expected[kind]);
      unmount();
    }
    mount({ failureKind: null });
    expect(description(screen.getByTestId("pending-resend"))).toBe(SENTENCES.unknown);
  });

  // 지키는 것: 연필은 코어의 거절 판정에만. 5xx 세 번(이유 serverError, 단계 failed)은 서버에 들어갔을 수 있어 같은 열쇠의 다시 보내기다.
  it("연필은 거절된 글에만 서고, 서버 5xx 세 번 · 답이 없던 글은 다시 보내기다", () => {
    for (const reason of ["serverError", "server", "busy", "offline", "unknown"] as const) {
      const { unmount } = mount({ sendEntry: entry("failed", reason), onPencil: vi.fn() });
      expect(screen.getByTestId("pending-resend")).toBeTruthy();
      expect(screen.queryByTestId("pending-pencil")).toBeNull();
      unmount();
    }
    for (const reason of REJECTED_REASONS) {
      const { unmount } = mount({ sendEntry: entry("rejected", reason), onPencil: vi.fn() });
      expect(screen.getByTestId("pending-pencil")).toBeTruthy();
      expect(screen.queryByTestId("pending-resend")).toBeNull();
      unmount();
    }
  });

  it("연필을 누르면 그 글의 열쇠로 부르고, 입력창에 쓰던 글이 있으면 흐리게 막혀 부르지 않으며 풍선이 까닭을 말한다. 지우기는 그대로 눌린다", () => {
    const onPencil = vi.fn();
    const { unmount } = mount({ sendEntry: entry("rejected", "forbidden"), onPencil });
    fireEvent.click(screen.getByTestId("pending-pencil"));
    expect(onPencil).toHaveBeenCalledWith("k1");
    unmount();
    const blocked = vi.fn();
    mount({ sendEntry: entry("rejected", "forbidden"), onPencil: blocked, pencilBlocked: true });
    const pencil = screen.getByTestId("pending-pencil");
    expect(pencil.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(pencil);
    expect(blocked).not.toHaveBeenCalled();
    act(() => pencil.focus());
    expect(screen.getByTestId("tooltip").textContent).toBe("입력창에 쓰던 글이 있어요");
    expect((screen.getByTestId("pending-discard") as HTMLButtonElement).disabled).toBe(false);
  });

  // 지키는 것: 보내는 중인 행에는 실패 아이콘 · 알약이 없다.
  it("보내는 중인 행에는 이유도 아이콘도 알약도 없다", () => {
    mount({ pending: row({ status: "sending" }), failureKind: "server", failedCount: 3, resendableCount: 3, onResendAll: vi.fn() });
    expect(screen.queryByTestId("pending-actions")).toBeNull();
    expect(screen.queryByTestId("pending-resend-all-bar")).toBeNull();
    expect(screen.getByTestId("timeline-pending").textContent).not.toContain("전송 중");
  });
});

describe("PendingRow: 기다리는 글의 지우기 (#6852 W-3 ②)", () => {
  const waitingRow = (agoMs: number) => row({ status: "sending", createdAtMs: Date.now() - agoMs });
  const waitingEntry = (stage: SendStage, agoMs: number) => ({ ...entry(stage, null), firstSentAt: Date.now() - agoMs, attempts: 3 });

  it("10초 뒤부터 줄의 도구에 지우기가 서고, 누르면 그 글의 열쇠로 지운다", () => {
    const onDiscard = vi.fn();
    render(
      <LocaleProvider locale={korean}>
        <SessionProvider value={sessionValue()}>
          <PendingRow pending={waitingRow(20_000)} sendEntry={waitingEntry("waiting", 20_000)} startsGroup directory={directory} onDiscard={onDiscard} />
        </SessionProvider>
      </LocaleProvider>
    );
    const button = screen.getByTestId("pending-waiting-discard") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("지우기");
    fireEvent.click(button);
    expect(onDiscard).toHaveBeenCalledWith("k1");
  });

  it("10초 전에는 없고, 요청이 날아가 있는 동안은 눌리지 않는다", () => {
    const early = render(
      <LocaleProvider locale={korean}>
        <SessionProvider value={sessionValue()}>
          <PendingRow pending={waitingRow(5_000)} sendEntry={waitingEntry("waiting", 5_000)} startsGroup directory={directory} onDiscard={vi.fn()} />
        </SessionProvider>
      </LocaleProvider>
    );
    expect(screen.queryByTestId("pending-waiting-discard")).toBeNull();
    early.unmount();
    render(
      <LocaleProvider locale={korean}>
        <SessionProvider value={sessionValue()}>
          <PendingRow pending={waitingRow(20_000)} sendEntry={waitingEntry("sending", 20_000)} startsGroup directory={directory} onDiscard={vi.fn()} />
        </SessionProvider>
      </LocaleProvider>
    );
    expect((screen.getByTestId("pending-waiting-discard") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("PendingRow: 시계의 이름 (#6852 W-2 ~ W-4)", () => {
  it("시계는 「전송 중」, 점이 서면 「다시 보내는 중」, 오프라인이면 「연결되면 보낼게요」 — 풍선도 같은 말이다", () => {
    const at = Date.now();
    const cases: [SendEntry, boolean, string][] = [
      [{ ...entry("sending", null), firstSentAt: at - 5_000, attempts: 1 }, true, "전송 중"],
      [{ ...entry("waiting", "server"), firstSentAt: at - 20_000, attempts: 3 }, true, "다시 보내는 중"],
      [{ ...entry("waiting", "offline"), firstSentAt: at - 20_000, attempts: 3 }, false, "연결되면 보낼게요"],
    ];
    const online = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
    try {
      for (const [sendEntry, isOnline, name] of cases) {
        Object.defineProperty(Navigator.prototype, "onLine", { configurable: true, get: () => isOnline });
        const { unmount } = mount({ pending: row({ status: "sending", createdAtMs: sendEntry.firstSentAt }), sendEntry });
        const clock = screen.getByRole("img", { name });
        expect(clock.getAttribute("data-testid")).toBe("pending-slow");
        act(() => clock.focus());
        expect(screen.getByTestId("tooltip").textContent).toBe(name);
        expect(screen.queryByTestId("pending-dots") !== null).toBe(name === "다시 보내는 중");
        unmount();
      }
    } finally {
      if (online) Object.defineProperty(Navigator.prototype, "onLine", online);
    }
  });
});

describe("PendingRow: 낭독은 바뀔 때 한 번씩 (#6852)", () => {
  it("점이 서면 한 번 「다시 보내는 중」, 시도가 이어져도 되풀이 0, 실패로 바뀌면 이유 한 줄을 한 번", () => {
    const announce = vi.fn();
    const at = Date.now();
    const tree = (pending: PendingMessage, sendEntry: SendEntry) => (
      <LocaleProvider locale={korean}>
        <SessionProvider value={sessionValue()}>
          <TimelineLiveContext.Provider value={{ announce, hasRegion: true }}>
            <PendingRow pending={pending} sendEntry={sendEntry} startsGroup directory={directory} onResend={vi.fn()} onDiscard={vi.fn()} />
          </TimelineLiveContext.Provider>
        </SessionProvider>
      </LocaleProvider>
    );
    const sendingRow = row({ status: "sending", createdAtMs: at - 20_000 });
    const firstTry = { ...entry("sending", null), firstSentAt: at - 5_000, attempts: 1 };
    const view = render(tree({ ...sendingRow, createdAtMs: at - 5_000 }, firstTry));
    expect(announce).not.toHaveBeenCalled();
    const retry = (attempts: number) => ({ ...entry("waiting", "server"), firstSentAt: at - 20_000, attempts });
    view.rerender(tree(sendingRow, retry(3)));
    expect(announce.mock.calls).toEqual([["다시 보내는 중"]]);
    view.rerender(tree(sendingRow, retry(4)));
    view.rerender(tree(sendingRow, { ...retry(5), stage: "sending" }));
    view.rerender(tree(sendingRow, retry(6)));
    expect(announce).toHaveBeenCalledTimes(1);
    view.rerender(tree({ ...sendingRow, status: "failed" }, { ...entry("failed", "server"), firstSentAt: at - 20_000, attempts: 7 }));
    expect(announce.mock.calls).toEqual([["다시 보내는 중"], ["서버에 닿지 못해 보내지 못했어요"]]);
  });

  it("되살린 실패 행(처음부터 실패 모양)은 마운트할 때 읽지 않는다", () => {
    const announce = vi.fn();
    render(
      <LocaleProvider locale={korean}>
        <SessionProvider value={sessionValue()}>
          <TimelineLiveContext.Provider value={{ announce, hasRegion: true }}>
            <PendingRow pending={row()} sendEntry={entry("failed", "server")} startsGroup directory={directory} onResend={vi.fn()} />
          </TimelineLiveContext.Provider>
        </SessionProvider>
      </LocaleProvider>
    );
    expect(announce).not.toHaveBeenCalled();
  });
});

describe("PendingRow: 여러 글의 알약 (#6852 W-9)", () => {
  it("N개를 보내지 못했어요 · M개 모두 다시 보내기 · 모두 지우기. 누르면 한 번 불리고 도는 동안 두 번 눌러도 한 번이다", async () => {
    let finish: () => void = () => undefined;
    const onResendAll = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    mount({ failedCount: 3, resendableCount: 2, onResendAll, onDiscardAll: vi.fn() });
    expect(screen.getByTestId("pending-failed-count").textContent).toBe("3개를 보내지 못했어요");
    const button = screen.getByTestId("pending-resend-all");
    // 거절된 글은 「모두 다시 보내기」에 세지 않는다(W-9 ③ — 문장은 3개, 알약은 2개).
    expect(button.textContent).toBe("2개 모두 다시 보내기");
    expect(screen.getByTestId("pending-discard-all").textContent).toBe("모두 지우기");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onResendAll).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-busy")).toBe("true");
    await act(async () => finish());
    expect(button.getAttribute("aria-busy")).toBeNull();
  });

  it("다시 보낼 글이 없으면(모두 거절) 「모두 다시 보내기」가 없다", () => {
    mount({ failedCount: 2, resendableCount: 0, onResendAll: vi.fn(), onDiscardAll: vi.fn() });
    expect(screen.queryByTestId("pending-resend-all")).toBeNull();
    expect(screen.getByTestId("pending-discard-all")).toBeTruthy();
  });

  it("「모두 지우기」는 확인을 한 번 받는다: 누르기만으로는 지우지 않고, 확인을 누르면 한 번 부른다", async () => {
    vi.useFakeTimers();
    try {
      const onDiscardAll = vi.fn();
      mount({ failedCount: 3, resendableCount: 3, onResendAll: vi.fn(), onDiscardAll });
      fireEvent.click(screen.getByTestId("pending-discard-all"));
      expect(onDiscardAll).not.toHaveBeenCalled();
      expect(screen.getByTestId("pending-discard-all-confirm")).toBeTruthy();
      expect(screen.getByText("보내지 못한 글 3개를 지울까요?")).toBeTruthy();
      // 확정은 선 뒤 잠깐(CONFIRM_ARM_MS) 눌림을 받지 않는다.
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      fireEvent.click(screen.getByTestId("pending-discard-all-confirm-confirm"));
      expect(onDiscardAll).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("「모두 지우기」 확인 창에서 취소하면 창이 닫히고 지우지 않는다 (#7487)", () => {
    const onDiscardAll = vi.fn();
    mount({ failedCount: 3, resendableCount: 3, onResendAll: vi.fn(), onDiscardAll });
    fireEvent.click(screen.getByTestId("pending-discard-all"));
    expect(screen.getByTestId("pending-discard-all-confirm")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pending-discard-all-confirm-cancel"));
    expect(screen.queryByTestId("pending-discard-all-confirm")).toBeNull();
    expect(onDiscardAll).not.toHaveBeenCalled();
  });

  it("하나뿐이거나 개수가 없거나 핸들러가 없으면 그리지 않는다", () => {
    for (const props of [
      { failedCount: 1, resendableCount: 1, onResendAll: vi.fn() },
      { failedCount: undefined, resendableCount: 2, onResendAll: vi.fn() },
      { failedCount: 2, resendableCount: 2, onResendAll: undefined },
    ]) {
      const { unmount } = mount(props);
      expect(screen.queryByTestId("pending-resend-all")).toBeNull();
      unmount();
    }
  });
});

describe("PendingRow: 다른 창이 보내는 중인 글 (#6920)", () => {
  it("지우기 X 는 꺼진 모양이고 눌러도 부르지 않으며 까닭을 읽는다 - 코어 값이 꺼지면 다시 켜진다", () => {
    let away = true;
    // 코어 실행기의 기록처럼 읽을 때마다 값을 본다(같은 객체).
    const live = { ...entry("failed", "server"), get inFlightElsewhere() { return away; } } as SendEntry;
    const onDiscard = vi.fn();
    const view = mount({ sendEntry: live, onDiscard });
    const x = screen.getByTestId("pending-discard");
    expect(x.getAttribute("aria-disabled")).toBe("true");
    // #6930: 까닭은 임시 낱말(「전송 중」)이 아니라 제 문장이다 - 낭독 설명과 풍선이 같은 문장을 읽는다.
    expect(describedText(x)).toContain("다른 창에서 보내는 중이라 지금은 지울 수 없어요");
    expect(describedText(x)).not.toContain("전송 중");
    act(() => x.focus());
    expect(screen.getByTestId("tooltip").textContent).toBe("다른 창에서 보내는 중이라 지금은 지울 수 없어요");
    fireEvent.click(x);
    expect(onDiscard).not.toHaveBeenCalled();
    away = false;
    view.rerender(rowElement({ sendEntry: live, onDiscard }));
    const again = screen.getByTestId("pending-discard");
    expect(again.getAttribute("aria-disabled")).toBeNull();
    expect(describedText(again)).not.toContain("전송 중");
    expect(describedText(again)).not.toContain("다른 창에서 보내는 중이라 지금은 지울 수 없어요");
    fireEvent.click(again);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("「모두 지우기」의 확인 창은 지울 수(다른 창이 보내는 중인 글을 뺀 수)를 말하고, 알약 문장은 실패한 수 그대로다", () => {
    mount({ failedCount: 3, resendableCount: 3, discardableCount: 2, onResendAll: vi.fn(), onDiscardAll: vi.fn() });
    expect(screen.getByTestId("pending-failed-count").textContent).toBe("3개를 보내지 못했어요");
    fireEvent.click(screen.getByTestId("pending-discard-all"));
    expect(screen.getByText("보내지 못한 글 2개를 지울까요?")).toBeTruthy();
    expect(screen.getByTestId("pending-discard-all-confirm-confirm").textContent).toContain("2개 지우기");
    // #6930: 빠진 글(3 - 2 = 1)을 본문 끝에 띄어 쓰기 하나로 잇는다.
    const dialog = screen.getByRole("alertdialog");
    const body = document.getElementById(dialog.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
    expect(body).toBe("이 기기에서만 지워요. 지운 글은 되돌릴 수 없어요. 다른 창에서 보내는 중인 글 1개는 빼고 지워요");
  });

  it("빠진 글이 없으면(지울 수 = 실패한 수) 확인 창 본문에 빠진 글 문장이 없다", () => {
    mount({ failedCount: 3, resendableCount: 3, discardableCount: 3, onResendAll: vi.fn(), onDiscardAll: vi.fn() });
    fireEvent.click(screen.getByTestId("pending-discard-all"));
    const dialog = screen.getByRole("alertdialog");
    const body = document.getElementById(dialog.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
    expect(body).toBe("이 기기에서만 지워요. 지운 글은 되돌릴 수 없어요.");
    expect(body).not.toContain("빼고 지워요");
  });

  it("줄 메뉴의 「지우기」도 꺼지고 X 와 같은 까닭을 읽는다 - 코어 값이 꺼지면 까닭도 없다", () => {
    let away = true;
    const live = { ...entry("failed", "server"), get inFlightElsewhere() { return away; } } as SendEntry;
    const view = mount({ sendEntry: live });
    fireEvent.contextMenu(screen.getByTestId("timeline-pending"));
    const item = screen.getByTestId("pending-menu-discard");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(describedText(item)).toBe("다른 창에서 보내는 중이라 지금은 지울 수 없어요");
    act(() => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    away = false;
    view.rerender(rowElement({ sendEntry: live }));
    fireEvent.contextMenu(screen.getByTestId("timeline-pending"));
    const again = screen.getByTestId("pending-menu-discard");
    expect(again.getAttribute("aria-disabled")).toBeNull();
    expect(again.getAttribute("aria-describedby")).toBeNull();
  });

  it("지울 글이 하나도 없으면 「모두 지우기」가 꺼진다", () => {
    mount({ failedCount: 2, resendableCount: 2, discardableCount: 0, onResendAll: vi.fn(), onDiscardAll: vi.fn() });
    expect((screen.getByTestId("pending-discard-all") as HTMLButtonElement).disabled).toBe(true);
  });
});
