// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import { activityRail } from "@momo/core/features/agents/activityRail";
import { COMETTO_COLUMNS, COMETTO_SHEET } from "@momo/core/features/cometto/motion";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { AgentRunProgress, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { COMETTO_WORK_ART } from "@/design/brand/comettoMotionArt";
import { DmRowFace } from "@/features/sidebar/DmAvatar";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage } from "@/testing/koLocale";
import { ActivityRailView } from "./ActivityRail";
import { ComettoSpot, wearsCometto, type ComettoTurn } from "./ComettoSpot";
import { RequestThoughtLine } from "./RequestThoughtLine";

/**
 * 일하는 코메토가 서는 자리 (#8097). 코메토가 아닌 에이전트에게는 하나도 서지 않는가, 화면 읽기에 하는 일을 한 번만 말하는가, 그림이 자리의
 * 두 배인가를 잰다. 실제로 도는지는 `ComettoAtWork.browser.test.ts` 가 브라우저에서 잰다.
 */

vi.mock("@/features/sidebar/useDmStatusDot", () => ({ useDmStatusDot: () => null }));
vi.mock("./useRunLedger", () => ({ useRunLedger: () => ({ rows: [], report: null, isLoading: false, isError: false }) }));

const agent = (id: string, more: object = {}) =>
  ({ id, workspaceId: "ws", kind: "agent", status: "active", displayName: "달무리봇", handle: id, channelIds: ["dm"], capabilities: [], ...more }) as unknown as RosterMember;
const cometto = agent("cometto", { displayName: "코메토", defaultIdentity: true });
const other = agent("other");
const withPhoto = agent("photo", { displayName: "코메토", defaultIdentity: true, avatarUrl: `${location.origin}/a.png` });
const directory = makeDirectory([cometto, other, withPhoto]);
const signal = (memberId: string, headline = "사진 고르는 중"): AgentWorkingSignal =>
  ({ memberId, channelId: "dm", state: "working", runId: `run-${memberId}`, startedAtMs: 1_000, lastFrameAtMs: 1_000, headlines: [headline] }) as unknown as AgentWorkingSignal;

let korean: AppLocale;
beforeAll(async () => void (korean = await koreanLocaleForTest()));
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const value = { workspaceId: "ws", session: { member: { id: "me", kind: "human" } }, realtime: null, connStatus: "connected" } as unknown as SessionContextValue;
const show = (node: React.ReactNode) => render(<LocaleProvider locale={korean}><SessionProvider value={value}>{node}</SessionProvider></LocaleProvider>);
const spots = () => document.querySelectorAll("[data-cometto-spot]").length;

const rail = (memberId: string, turn: ComettoTurn | null) => {
  const model = activityRail([signal(memberId)], () => ({ name: memberId === "cometto" ? "코메토" : "달무리봇" }), 2_000, { formatMessage: koreanFormatMessage } as never);
  return (
    <ActivityRailView rail={model} live directory={directory} channelId="dm" cometto={wearsCometto(directory.members.find(({ id }) => id === memberId)) ? { memberId, turn } : null} />
  );
};
const progress = (agentMemberId: string, latestStage: string | undefined, phase: AgentRunProgress["phase"] = "running"): AgentRunProgress =>
  ({ id: "run", channelId: "dm", agentMemberId, triggerMessageId: "m", phase, status: phase, leaseState: "live", ahead: [], stepCount: 1, latestStage, createdAtMs: 1, startedAtMs: 1, updatedAtMs: Date.now(), lastEventAtMs: Date.now() }) as unknown as AgentRunProgress;

describe("코메토의 자리", () => {
  it("기본 신원의 얼굴로 서는 에이전트만이다. 사진을 올렸으면 그 사진이 선다", () => {
    expect([cometto, other, withPhoto, null].map(wearsCometto)).toEqual([true, false, false, false]);
  });

  it("코메토가 아닌 에이전트에게는 어느 자리에도 서지 않는다", () => {
    show(
      <>
        {rail("other", signal("other"))}
        <DmRowFace member={other} nowMs={2_000} viewerMayAct={false} turns={[signal("other")]} />
        <DmRowFace member={withPhoto} nowMs={2_000} viewerMayAct={false} turns={[signal("photo")]} />
        <RequestThoughtLine run={progress("other", "사진 고르는 중")} directory={directory} />
      </>
    );
    expect(spots()).toBe(0);
  });

  it("코메토가 일하면 입력창 위와 목록에 선다. 부른 글 아래의 줄에는 작은 얼굴뿐이다 (#8126)", () => {
    show(
      <>
        {rail("cometto", signal("cometto"))}
        <DmRowFace member={cometto} nowMs={2_000} viewerMayAct={false} turns={[signal("cometto")]} />
        <RequestThoughtLine run={progress("cometto", "사진 고르는 중")} directory={directory} />
      </>
    );
    expect([...document.querySelectorAll<HTMLElement>("[data-cometto-spot][data-on]")].map((each) => each.dataset.comettoSpot)).toEqual(["talk", "list"]);
    expect(screen.getByTestId("request-thought-line").querySelector("[data-testid=responding-avatar]")).toBeTruthy();
    expect(screen.getByTestId("composer-working-open").getAttribute("aria-label")).toBe("코메토가 하고 있어요: 사진 고르는 중 일하는 에이전트 보기");
    // 줄 안의 16px 얼굴은 비킨다: 같은 얼굴이 둘 서지 않는다.
    expect(screen.getByTestId("composer-working-open").querySelector("[data-testid=responding-avatar]")).toBeNull();
  });

  it("다른 사람의 턴이면 목록의 코메토는 원래 얼굴이다", () => {
    show(<DmRowFace member={cometto} nowMs={2_000} viewerMayAct={false} turns={[signal("other")]} />);
    expect(document.querySelector("[data-cometto-spot][data-on]")).toBeNull();
    expect(screen.getByTestId("dm-avatar")).toBeTruthy();
  });

  it("결과를 모르고 끝난 턴은 곧바로 원래 얼굴이다", () => {
    const spot = (turn: ComettoTurn | null) => <ComettoSpot place="list" turn={turn} face={<i data-testid="face" />} />;
    const view = render(spot({ state: "working", runId: "gone" }));
    expect(document.querySelector("[data-cometto-spot]")!.hasAttribute("data-on")).toBe(true);
    view.rerender(spot(null));
    expect(document.querySelector("[data-cometto-spot]")!.hasAttribute("data-on")).toBe(false);
    expect(screen.getByTestId("face").parentElement!.hasAttribute("data-away")).toBe(false);
  });
});

describe("화면 읽기", () => {
  it("하는 일을 한 번만 말한다: 단계가 바뀌어도 끼어들지 않고, 그림은 읽지 않는다", () => {
    const line = (stage: string) => (
      <LocaleProvider locale={korean}><SessionProvider value={value}><RequestThoughtLine run={progress("cometto", stage)} directory={directory} /></SessionProvider></LocaleProvider>
    );
    const view = render(line("사진 고르는 중"));
    expect(screen.getAllByRole("status").map((each) => each.textContent)).toEqual(["코메토가 하고 있어요: 사진 고르는 중"]);
    view.rerender(line("날짜 맞추는 중"));
    expect(screen.getByRole("status").textContent).toBe("코메토가 하고 있어요: 사진 고르는 중");
  });

  it("다른 에이전트의 말은 그대로다", () => {
    show(<RequestThoughtLine run={progress("other", "사진 고르는 중")} directory={directory} />);
    expect(screen.getByRole("status").textContent).toBe("달무리봇 생각 중");
  });
});

describe("그림", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "../..");
  it("48과 96 자리의 두 배이고, 규칙이 부르는 움직임이 모두 있다", () => {
    for (const cell of [96, 192]) {
      for (const move of ["tap", "roll", "idle", "curious", "excited", "surprised"] as const) {
        const bytes = readFileSync(join(src, `assets/brand/cometto/motion/work/${move}-${cell}.webp`));
        const read = (at: number) => bytes[at]! + bytes[at + 1]! * 256 + bytes[at + 2]! * 65_536 + 1;
        expect([read(24), read(27)], `${move} ${cell}`).toEqual([cell * COMETTO_COLUMNS, cell * Math.ceil(COMETTO_SHEET[move].ms.length / COMETTO_COLUMNS)]);
      }
    }
    expect(Object.keys(COMETTO_WORK_ART.line).sort()).toEqual(Object.keys(COMETTO_WORK_ART.card).sort());
    const tokens = readFileSync(join(src, "design/tokens.css"), "utf8");
    expect(tokens).toContain("--spacing-cometto-line: 48px;");
    expect(tokens).toContain("--spacing-cometto-card: 96px;");
  });

  it("서는 자리는 닫힌 목록이다 (ADR-0179 증보 §1 표 D)", () => {
    const users = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((path) => /\.tsx$/.test(path) && !/\.test\.tsx$/.test(path) && /<ComettoSpot\b/.test(readFileSync(join(src, path), "utf8")))
      .sort();
    expect(users).toEqual([
      "features/agents/ActivityRail.tsx",
      "features/projects/WorkDetail.tsx",
      "features/quickAsk/QuickAskConversation.tsx",
      "features/sidebar/DmAvatar.tsx",
    ]);
  });
});
