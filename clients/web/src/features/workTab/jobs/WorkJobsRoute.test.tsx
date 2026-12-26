// @vitest-environment jsdom

import { type ReactNode } from "react";
import { cleanup, fireEvent, getSuggestedQuery, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type SharedWorkSession } from "@momo/core/lib/api";
import { WORK_FILTER_STORAGE_KEY } from "@momo/core/features/workbench/workJobs";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { resetEscapeLayers } from "@/design/ui/escapeLayer";
import type { RealtimeHandle } from "@/lib/realtime";
import { CH_AGENT_LAB, ME, WS, runRow, sharedRow } from "../teamBoard/teamBoardFixtures";

// 「작업」 한 화면(ADR-0202 D1·D2, U1 #3842)을 실제 컴포넌트·훅으로 잰다. 네트워크 경계(코어
// `fetchWorkJobs`, 단건 `fetchSharedWorkSession`)만 바꾼다. 작업 원장 읽기(`fetchWorkSessions`)를
// 따로 세워 두는 이유는 팀 보드와 같다: 이 화면이 원장에서 줄을 가져오는 순간 붉어져야 한다.

const api = vi.hoisted(() => ({
  fetchWorkJobs: vi.fn(),
  fetchSharedWorkSession: vi.fn(),
  fetchWorkSessions: vi.fn(),
  // 「응답 필요」의 run 줄 재료(#5640): 인박스 배지와 같은 승인 원장. 여기서는 비어 있다.
  fetchApprovals: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  ...api,
}));
// 업무 원장 표시(#7292 M-3): 서랍을 닫을 때 주소 모양이 갈린다. 상수라 읽는 쪽에서 켜고 끈다.
const ledger = vi.hoisted(() => ({ on: false }));
vi.mock("@momo/core/features/workItems/model", async (importOriginal) => {
  const real = await importOriginal<typeof import("@momo/core/features/workItems/model")>();
  return Object.defineProperty({ ...real }, "WORK_ITEMS_LEDGER_ENABLED", { get: () => ledger.on, enumerable: true });
});
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
const shell = vi.hoisted(() => ({ desktop: false }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isDesktop: () => shell.desktop,
}));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useChannels: () => ({ groups: { channels: [{ id: CH_AGENT_LAB, kind: "public", name: "agent-lab" }], dms: [] } }),
  useDirectory: () => ({ directory: makeDirectory([]), isLoading: false }),
}));

const { WorkJobsRoute } = await import("./WorkJobsRoute");

const OTHER = "00000000-0000-7000-8000-000000000102";
const realtime = {
  subscribeWorkSession: vi.fn(() => () => undefined),
} as unknown as RealtimeHandle;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const seen = { search: "" };
function Probe() {
  seen.search = useLocation().search;
  return null;
}

let koLocale: AppLocale;
beforeAll(async () => {
  koLocale = await koreanLocale();
});

function mount(entry = "/work", besideProjects = false): ReactNode {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <LocaleProvider locale={koLocale}>
      <QueryClientProvider client={client}>
        <SessionProvider value={sessionValue()}>
          <MemoryRouter initialEntries={[entry]}>
            <Probe />
            <Routes>
              <Route path="/work" element={<WorkJobsRoute besideProjects={besideProjects} />} />
              <Route path="/c/:id" element={<div data-testid="channel-page" />} />
              <Route path="/" element={<div data-testid="home" />} />
            </Routes>
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}

/** 서버 흉내: `who`대로 이미 고른 줄을 준다. */
function serve(byWho: { mine: SharedWorkSession[]; team: SharedWorkSession[] }) {
  api.fetchWorkJobs.mockImplementation(async (_ws: string, opts: { who: "mine" | "team" }) => ({
    sessions: byWho[opts.who],
    nextCursor: null,
  }));
}

const mineRun = runRow({
  agentReported: {
    resultKind: "pr_opened",
    tests: { passed: 12, failed: 0, notRun: 2 },
    nextAction: "merge_ok",
    commitSha: "abcdef1234567",
    toolCounts: { run: 12, edit: 4, read: 30 },
  },
  prUrl: "https://github.com/yeomyeonggeori/oort/pull/3842",
  state: "done",
  endedAtMs: Date.now() - 60_000,
  startedAtMs: Date.now() - 25 * 60_000,
  trigger: "work",
  phase: "succeeded",
});
const otherSession = sharedRow({
  sessionId: "00000000-0000-7000-8000-0000000000a9",
  owner: { memberId: OTHER, displayName: "김민지" },
  label: "결제 웹훅 재시도 고치기",
  state: "running",
});
const approvalRun = runRow({
  sessionId: "00000000-0000-7000-8000-0000000000c7",
  runId: "00000000-0000-7000-8000-0000000000c7",
  label: "#launch 채널에 공지 올리기",
  phase: "awaiting_approval",
  trigger: "mention",
});

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchSharedWorkSession.mockRejectedValue(new ApiError(404, "shared work session not found"));
  api.fetchWorkSessions.mockResolvedValue([]);
  api.fetchApprovals.mockResolvedValue([]);
  shell.desktop = false;
  try {
    window.localStorage.removeItem(WORK_FILTER_STORAGE_KEY);
    window.localStorage.removeItem("oort.work.view");
  } catch {
    // 저장소가 없으면 기억도 없다.
  }
});

afterEach(() => {
  ledger.on = false;
  vi.restoreAllMocks();
  cleanup();
  resetEscapeLayers();
});

describe("제목과 돌아가는 길 (#8202)", () => {
  const title = () => screen.getByRole("heading", { level: 1 }).textContent;
  const back = () => screen.queryByRole("button", { name: "업무로 돌아가기" });

  it("「업무」가 프로젝트 화면인 공간에서는 「채널 업무」이고, 돌아가는 단추가 「업무」로 데려간다", async () => {
    serve({ mine: [], team: [] });
    render(mount("/work?who=mine", true));
    expect(title()).toBe("채널 업무");
    fireEvent.click(back()!);
    await waitFor(() => expect(seen.search).toBe(""));
  });

  it("이 화면이 그 사람의 「업무」면(기능이 꺼진 서버 · 게스트) 제목도 「업무」이고 돌아갈 곳이 없다", () => {
    serve({ mine: [], team: [] });
    render(mount("/work?who=mine"));
    expect([title(), back()]).toEqual(["업무", null]);
  });
});

describe("「작업」 한 화면: 필터 (ADR-0202 D2)", () => {
  it("기본은 「내 것」이고 서버에 who=mine으로 묻는다. 작업 원장은 읽지 않는다", async () => {
    serve({ mine: [mineRun], team: [mineRun, otherSession] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect(screen.getByTestId("work-jobs-route").dataset.filter).toBe("mine");
    expect(screen.getByTestId("work-jobs-filter-mine").getAttribute("aria-pressed")).toBe("true");
    expect(api.fetchWorkJobs).toHaveBeenCalledWith(WS, expect.objectContaining({ who: "mine" }));
    expect(api.fetchWorkJobs).not.toHaveBeenCalledWith(WS, expect.objectContaining({ who: "team" }));
    expect(api.fetchWorkJobs.mock.calls.every((call) => call[1].who === "mine")).toBe(true);
    expect(screen.getAllByTestId("work-job-row")).toHaveLength(1);
    expect(api.fetchWorkSessions).not.toHaveBeenCalled();
  });

  it("「팀 전체」를 누르면 who=team으로 읽고, 주소에 who=team이 서고, 기기에 기억한다", async () => {
    serve({ mine: [mineRun], team: [mineRun, otherSession] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    fireEvent.click(screen.getByTestId("work-jobs-filter-team"));
    await waitFor(() => expect(screen.getAllByTestId("work-job-row")).toHaveLength(2));
    expect(new URLSearchParams(seen.search).get("who")).toBe("team");
    expect(window.localStorage.getItem(WORK_FILTER_STORAGE_KEY)).toBe("team");
    expect(api.fetchWorkJobs).toHaveBeenCalledWith(WS, expect.objectContaining({ who: "team" }));
  });

  it("표와 카드의 구간·작업·낭독 이름이 같고 두 범위와 다음 방문에서도 선택을 기억한다", async () => {
    const permission = sharedRow({ origin: "host", state: "waiting" });
    const mine = [permission, approvalRun, mineRun];
    serve({ mine, team: [...mine, otherSession] });
    const first = render(mount());
    await screen.findAllByTestId("work-job-row");
    const groups = () => screen.getAllByTestId("work-jobs-section").map((section) => ({
      section: section.dataset.section,
      jobs: within(section).getAllByTestId("work-job-row").map((row) => row.dataset.jobId),
    }));
    const expected = [
      { section: "needsMe", jobs: [permission.sessionId] },
      { section: "now", jobs: [approvalRun.sessionId] },
      { section: "done", jobs: [mineRun.sessionId] },
    ];
    expect(groups()).toEqual(expected);
    const rowQueries = () => screen.getAllByTestId("work-job-row").map((row) => {
      const query = getSuggestedQuery(row, "get", "Role");
      expect(query?.queryArgs[1]).toHaveProperty("name");
      return query!.queryArgs;
    });
    const names = rowQueries();
    fireEvent.click(screen.getByRole("radio", { name: "그리드" }));
    expect(screen.queryByTestId("work-jobs-head")).toBeNull();
    expect(groups()).toEqual(expected);
    const cards = screen.getAllByTestId("work-job-row");
    expect(rowQueries()).toEqual(names);
    fireEvent.keyDown(cards[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(cards[1]);
    fireEvent.keyDown(cards[1]!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(cards[0]);

    fireEvent.click(screen.getByTestId("work-jobs-filter-team"));
    await waitFor(() => expect(screen.getAllByTestId("work-job-row")).toHaveLength(4));
    const team = groups();
    expect(screen.queryByTestId("work-jobs-head")).toBeNull();
    first.unmount();
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect((screen.getByRole("radio", { name: "그리드" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "표" }));
    expect(screen.getByTestId("work-jobs-head")).toBeTruthy();
    expect(groups()).toEqual(team);
  });

  it("옛 팀 링크 ?view=team은 「팀 전체」로 연다", async () => {
    serve({ mine: [mineRun], team: [mineRun, otherSession] });
    render(mount("/work?view=team"));
    await waitFor(() => expect(screen.getAllByTestId("work-job-row")).toHaveLength(2));
    expect(screen.getByTestId("work-jobs-route").dataset.filter).toBe("team");
  });

  it("기기에 「팀 전체」를 기억했으면 주소가 말하지 않을 때 그것으로 연다", async () => {
    window.localStorage.setItem(WORK_FILTER_STORAGE_KEY, "team");
    serve({ mine: [mineRun], team: [mineRun, otherSession] });
    render(mount());
    await waitFor(() => expect(screen.getAllByTestId("work-job-row")).toHaveLength(2));
  });

  it("저장소가 막혀도(읽기·쓰기 모두 던짐) 화면은 「내 것」으로 서고 필터도 바뀐다", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    serve({ mine: [mineRun], team: [mineRun, otherSession] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect(screen.getByTestId("work-jobs-route").dataset.filter).toBe("mine");
    fireEvent.click(screen.getByTestId("work-jobs-filter-team"));
    await waitFor(() => expect(screen.getAllByTestId("work-job-row")).toHaveLength(2));
  });
});

describe("「작업」 한 화면: 결과 중심 줄 (ADR-0202 D1)", () => {
  it("줄은 맡긴 사람 → 에이전트, 상태, 결과(에이전트 보고 꼬리표), 걸린 시간, 채널을 말하고 PR 링크가 형제로 선다", async () => {
    serve({ mine: [mineRun], team: [] });
    render(mount());
    const row = await screen.findByTestId("work-job-row");
    const text = row.textContent ?? "";
    for (const part of ["온보딩 문구 다듬기", "한지후 → 그록봇", "끝남 · PR", "24분 동안 작업", "#agent-lab"]) {
      expect(text).toContain(part);
    }
    const result = within(row).getAllByTestId("work-job-result")[0]!;
    expect(result.textContent).toContain("에이전트 보고");
    expect(result.textContent).toContain("PR을 열었어요 · 테스트 통과 12 · 안 돌림 2 · 머지해도 된대요");
    const pr = screen.getByTestId("work-job-pr");
    expect(pr.getAttribute("href")).toBe("https://github.com/yeomyeonggeori/oort/pull/3842");
    expect(row.contains(pr)).toBe(false);
  });

  it("대화에 글로 답한 일은 「채널에 답했어요」이고, 줄 단추 밖의 「답 보기」가 바로 그 글로 간다 (#8126)", async () => {
    const answered = { ...mineRun, agentReported: null, prUrl: null, resultMessageId: "00000000-0000-7000-8000-0000000000E1" };
    serve({ mine: [answered], team: [] });
    render(mount());
    const row = await screen.findByTestId("work-job-row");
    expect(within(row).getAllByTestId("work-job-result")[0]!.textContent).toBe("채널에 답했어요");
    const answer = screen.getByTestId("work-job-answer");
    expect(answer.textContent).toBe("답 보기 · #agent-lab");
    expect(answer.getAttribute("href")).toBe(`/c/${answered.homeChannel.id}?msg=00000000-0000-7000-8000-0000000000e1&thread=find`);
    expect(row.contains(answer)).toBe(false);
  });

  it("「지금 진행 n」은 보이는 줄 가운데 끝나지 않은 것만 센다", async () => {
    serve({ mine: [mineRun, approvalRun], team: [] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect(screen.getByTestId("work-jobs-running").textContent).toBe("지금 진행 1");
  });

  it("승인 대기 줄은 맨 위에 서고, 승인 단추 없이 카드가 있는 채널로 간다(대신 승인 없음, D5)", async () => {
    serve({ mine: [mineRun, approvalRun], team: [] });
    render(mount());
    const rows = await screen.findAllByTestId("work-job-row");
    expect(rows[0]!.dataset.jobId).toBe(approvalRun.sessionId);
    // 원장에 내 결정이 없는 승인 대기 줄은 「응답 필요」 구간 밖이다: 칩은 「응답 필요」가 아니라 「승인 대기」(수리 3회차, 한국어 낱말은
    // `WorkJobsRoute.needsMe.test.tsx`가 잠근다 — 이 파일은 로케일 없이 그려 영어 사전을 읽는다). 무엇을 기다리는지는 꼬리표가 말한다.
    expect(screen.queryAllByTestId("work-jobs-section").map((s) => s.dataset.section)).not.toContain("needsMe");
    expect(within(rows[0]!).getByTestId("team-board-state").textContent).not.toBe("응답 필요");
    expect(within(rows[0]!).getAllByTestId("work-job-approval-tag").length).toBeGreaterThan(0);
    expect(rows[0]!.textContent).not.toContain("승인 필요");
    const link = screen.getByTestId("work-job-approval-link");
    expect(link.getAttribute("href")).toBe(`/c/${CH_AGENT_LAB}`);
    // 「작업」 화면에는 결정 단추가 없다.
    const decisions = screen
      .queryAllByRole("button")
      .filter((b) => /^(승인|거부|허락)(하기)?$/.test((b.textContent ?? "").trim()));
    expect(decisions).toEqual([]);
    expect(document.querySelector('[data-testid^="approval-decision"]')).toBeNull();
    fireEvent.click(link);
    await screen.findByTestId("channel-page");
  });

  it("줄의 띠는 `li`가 그린다: 각진 채움·눌림·초점 링이 직계 줄 단추에서만 켜지고 컨트롤 층까지 덮는다(수리 2회차)", async () => {
    // 픽셀(네 모서리·컨트롤 층의 채움, 거부 알약 위에서 꺼짐)은 `scripts/capture-5640.mjs`가 진짜 브라우저로 잰다. 여기서는 그 띠가
    // 어디에 걸려 있는지를 잠근다: 둥근 채움을 줄 단추에 되돌리면(옛 판) 컨트롤 층이 띠 밖에 남는다.
    serve({ mine: [mineRun, approvalRun], team: [] });
    render(mount());
    const rows = await screen.findAllByTestId("work-job-row");
    const classes = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    for (const row of rows) {
      const li = row.closest('[data-testid="work-job"]')!;
      expect(row.parentElement, "줄 단추는 띠(li)의 직계 자식이다 — 띠의 `> button` 상태 셀렉터가 그것을 읽는다").toBe(li);
      expect(classes(li)).toEqual(
        expect.arrayContaining([
          "pointer-hover:has-[>button:hover:not(:active)]:bg-surface-hover",
          "has-[>button:active]:bg-surface-pressed",
          "has-[>button:focus-visible]:focus-ring",
        ])
      );
      // 각진 띠: 띠와 줄 단추 어디에도 반경이 없고, 줄 단추는 자기 링을 그리지 않는다(두 겹 없음).
      for (const el of [li, row]) expect(classes(el).filter((c) => /(^|:)rounded/.test(c))).toEqual([]);
      expect(classes(row)).not.toContain("focus-visible:focus-ring");
      expect(classes(row)).toContain("focus-visible:outline-none");
      // 줄 단추가 제 자리를 칠하는 채움은 띠와 같은 토큰뿐이다(다른 색이면 띠 안에 상자가 선다).
      const fills = classes(row).filter((c) => /(^|:)bg-/.test(c));
      expect(fills.every((c) => /bg-surface-(hover|pressed)$/.test(c)), fills.join(" ")).toBe(true);
    }
    // 컨트롤 층(PR 링크·카드 링크)은 같은 띠 안, 줄 단추 밖이다.
    const extras = screen.getAllByTestId("work-job-extras");
    expect(extras.length).toBe(2);
    for (const layer of extras) {
      const band = layer.closest('[data-testid="work-job"]')!;
      expect(layer.parentElement).toBe(band);
      expect(band.querySelector(':scope > [data-testid="work-job-row"]')!.contains(layer)).toBe(false);
    }
    // 펼친 줄: 펼침 채움도 띠(li)가 칠한다.
    const mine = rows.find((r) => r.dataset.jobId === mineRun.sessionId)!;
    const prLi = mine.closest('[data-testid="work-job"]')!;
    fireEvent.click(mine);
    await screen.findByTestId("team-board-drawer");
    expect(classes(prLi)).toContain("bg-surface-hover");
    expect(prLi.hasAttribute("data-selected")).toBe(true);
  });

  it("줄을 누르면 서랍이 열리고 「에이전트 보고」 절이 닫힌 칸만 키-값으로 말한다. Esc가 닫는다", async () => {
    serve({ mine: [mineRun], team: [] });
    render(mount());
    fireEvent.click(await screen.findByTestId("work-job-row"));
    const drawer = await screen.findByTestId("team-board-drawer");
    const reported = within(drawer).getByTestId("work-job-reported");
    for (const part of ["에이전트 보고", "PR을 열었어요", "테스트 통과 12", "머지해도 된대요", "abcdef123456", "명령 12 · 수정 4 · 읽기 30"]) {
      expect(reported.textContent).toContain(part);
    }
    expect(new URLSearchParams(seen.search).get("card")).toBe(mineRun.sessionId);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("team-board-drawer")).toBeNull());
  });

  it("원장 표시가 켜져 있으면 서랍을 닫을 때 ?view=team이 업무 목록 탭(?tab=team)으로 옮겨져 남지 않는다", async () => {
    ledger.on = true;
    serve({ mine: [], team: [mineRun] });
    render(mount(`/work?view=team&card=${mineRun.sessionId}`));
    await screen.findByTestId("team-board-drawer");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("team-board-drawer")).toBeNull());
    expect(new URLSearchParams(seen.search).has("view")).toBe(false);
    expect(new URLSearchParams(seen.search).get("tab")).toBe("team");
    expect(new URLSearchParams(seen.search).has("card")).toBe(false);
  });

  it("옛 서버 줄(에이전트 보고 없음)은 꼬리표 없이 PR 번호만, 끝나지 않았으면 「아직 결과 없음」", async () => {
    serve({ mine: [runRow({ prUrl: "https://github.com/acme/oort/pull/12" }), otherSession], team: [] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect(screen.queryByTestId("work-job-reported-tag")).toBeNull();
    const [first, second] = screen.getAllByTestId("work-job-row");
    expect(within(first!).getAllByTestId("work-job-result")[0]!.textContent).toBe("PR #12");
    expect(within(second!).getAllByTestId("work-job-result")[0]!.textContent).toBe("아직 결과 없음");
    expect(second!.textContent).toContain("김민지 → claude");
  });

  it("j/k로 줄을 옮긴다(로빙 탭 정지 한 곳)", async () => {
    serve({ mine: [mineRun, otherSession], team: [] });
    render(mount());
    const rows = await screen.findAllByTestId("work-job-row");
    expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);
    rows[0]!.focus();
    fireEvent.keyDown(rows[0]!, { key: "j" });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(rows[1]!, { key: "k" });
    expect(document.activeElement).toBe(rows[0]);
  });
});

describe("「작업」 한 화면: 네 상태", () => {
  it("비면 필터에 맞는 한 줄 + 채널로 가는 행동", async () => {
    serve({ mine: [], team: [] });
    render(mount());
    const empty = await screen.findByTestId("work-jobs-empty");
    expect(empty.textContent).toContain("내가 맡긴 작업이 아직 없어요");
  });

  it("처음 읽기가 실패하면 무슨 일인지와 다시 불러오기", async () => {
    api.fetchWorkJobs.mockRejectedValue(new ApiError(500, "boom"));
    render(mount());
    const error = await screen.findByTestId("work-jobs-error");
    expect(error.textContent).toContain("작업을 불러오지 못했어요");
    serve({ mine: [mineRun], team: [] });
    fireEvent.click(screen.getByTestId("work-jobs-retry"));
    await screen.findByTestId("work-job-row");
  });
});

describe("데스크탑 「내 것」의 「이 기기」 줄 (ADR-0202 D6)", () => {
  it("데스크탑 「내 것」에서만 서고 터미널 격자 주소로 간다", async () => {
    shell.desktop = true;
    serve({ mine: [mineRun], team: [mineRun] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect(screen.getByTestId("work-jobs-open-terminals").getAttribute("href")).toBe("/work?view=terminals");
    fireEvent.click(screen.getByTestId("work-jobs-filter-team"));
    await waitFor(() => expect(screen.queryByTestId("work-jobs-this-device")).toBeNull());
  });

  it("웹에는 이 기기 터미널이 없어 줄이 없다", async () => {
    serve({ mine: [mineRun], team: [] });
    render(mount());
    await screen.findAllByTestId("work-job-row");
    expect(screen.queryByTestId("work-jobs-this-device")).toBeNull();
  });
});
