// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunProgress, Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MessageRow } from "./MessageRow";

vi.mock("@/features/directory/memberProfileContext", () => ({
  useOpenMemberProfile: () => () => undefined,
}));

vi.mock("@/features/agents/useRunLedger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/agents/useRunLedger")>()),
  useRunLedger: () => ({
    rows: [],
    report: { stages: 1, kinds: [{ toolKind: "search", count: 2 }] },
    isLoading: false,
    isError: false,
  }),
}));

vi.mock("@/features/agents/useRunException", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/agents/useRunException")>();
  return {
    ...actual,
    useNudgeFreshSend: () => undefined,
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const EXTERNAL = "00000000-0000-7000-8000-000000000301";
const CALL_ID = "0199aa11-0000-7000-8000-000000000001";

const member = (id: string, kind: "human" | "agent", displayName: string): RosterMember =>
  ({
    id,
    workspaceId: WS,
    kind,
    status: "active",
    role: "member",
    displayName,
    handle: displayName,
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  }) as unknown as RosterMember;

const directory = makeDirectory([
  member(ME, "human", "사용자A"),
  member(EXTERNAL, "agent", "외부비서"),
]);

const callMessage: Message = {
  id: CALL_ID,
  channelId: CH,
  seq: 1,
  hlcTs: 1_000,
  hlcCount: 0,
  authorMemberId: ME,
  type: "text",
  body: "@외부비서 정리해 줘요",
  state: "sent",
  createdAtMs: 1_000,
};

function makeRun(phase: "succeeded" | "failed" | "cancelled"): AgentRunProgress {
  return {
    id: `0199bb11-0000-7000-8000-0000000000${String(phase.length).padStart(2, "0")}`,
    channelId: CH,
    agentMemberId: EXTERNAL,
    triggerMessageId: CALL_ID,
    status: phase,
    phase,
    leaseState: "none",
    stepCount: 1,
    ahead: [],
    createdAtMs: 1_000,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
    finishedAtMs: 2_000,
    ...(phase === "failed" ? { endReason: "agent_error" } : {}),
  };
}

let ko!: AppLocale;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function mountRow(run: AgentRunProgress, options: { railSpeaks: boolean; answered?: boolean; saidHere?: boolean }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = {
    workspaceId: WS,
    connStatus: "connected",
    realtime: null,
    session: { member: { id: ME, workspaceId: WS, kind: "human", displayName: "사용자A", handle: "user-a" } },
  } as unknown as SessionContextValue;
  return render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <MessageRow
            message={callMessage}
            startsGroup
            directory={directory}
            runStatus={[run]}
            showThought
            railSpeaks={options.railSpeaks}
            answered={options.answered}
            saidHere={options.saidHere ? run.id : undefined}
          />
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}

describe("답이 대화에 바로 서는 곳의 바깥 에이전트 완료 줄", () => {
  it("사람들의 대화에서 완료된 바깥 에이전트 실행은 부른 글 아래 보고 줄과 예약 자리를 세우지 않고, 실패·취소와 스레드 판은 남긴다", async () => {
    const view = mountRow(makeRun("succeeded"), { railSpeaks: true, answered: true, saidHere: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(screen.queryByTestId("request-thought-line")).toBeNull();
    expect(screen.queryByTestId("request-thought-reserved")).toBeNull();
    view.unmount();

    // 실패는 예외 줄로 남는다.
    const failed = mountRow(makeRun("failed"), { railSpeaks: true, saidHere: true });
    expect(screen.getByTestId("run-exception")).toBeTruthy();
    failed.unmount();

    // 취소(멈춤)처럼 따로 알릴 완료 밖 상태는 남는다.
    const cancelled = mountRow(makeRun("cancelled"), { railSpeaks: true, saidHere: true });
    expect(screen.getByTestId("request-thought-line")).toBeTruthy();
    cancelled.unmount();

    // 답이 아직 대화에 서지 않았으면 끝난 한 줄이 그 일을 말한다.
    const waiting = mountRow(makeRun("succeeded"), { railSpeaks: true });
    expect(screen.getByTestId("request-thought-line")).toBeTruthy();
    waiting.unmount();

    // 에이전트와의 1:1에서는 끝난 한 줄이 그대로 남는다: 그 일의 기록을 여는 문이다.
    const oneToOne = mountRow(makeRun("succeeded"), { railSpeaks: true, answered: true });
    expect(screen.getByTestId("request-thought-line")).toBeTruthy();
    oneToOne.unmount();

    // 스레드 판(railSpeaks=false)에서는 완료 줄이 그대로 남는다.
    mountRow(makeRun("succeeded"), { railSpeaks: false });
    expect(screen.getByTestId("request-thought-line")).toBeTruthy();
  });
});
