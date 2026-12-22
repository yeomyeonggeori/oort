import { describe, expect, it } from "vitest";
import {
  LOCAL_WORK_CLEAR,
  localWorkVerdict,
  type LocalWorkFacts,
} from "./localWork";
import type { PaneSignal, PaneStatusInput } from "./paneStatus";

// 업데이트 뒤 다시 시작할지 물을 때 무엇이 끊기는지(#5661, #8115).

const pane = (signal: PaneSignal | null, phase: PaneStatusInput["phase"] = "running"): PaneStatusInput => ({
  phase,
  exitCode: phase === "exited" ? 0 : null,
  exitSignal: null,
  signal,
});

const facts = (over: Partial<LocalWorkFacts> = {}): LocalWorkFacts => ({
  panes: [],
  workHost: { running: false },
  hostSessions: null,
  ...over,
});

describe("지금 다시 시작하면 끊기는 것", () => {
  it("쉬는 하네스 칸·끝난 칸뿐이면 끊길 것이 없다", () => {
    const idleHarness = facts({ panes: [pane("ready"), pane("turn-done"), pane(null, "exited")] });
    expect(localWorkVerdict(idleHarness)).toEqual(LOCAL_WORK_CLEAR);
    // 데몬이 돌아도 이 맥 세션이 일시 중지(주차)·끝남뿐이면 끊길 것이 없다.
    const parked = facts({ workHost: { running: true }, hostSessions: [{ status: "idle" }, { status: "ended" }] });
    expect(localWorkVerdict(parked)).toEqual(LOCAL_WORK_CLEAR);
  });

  it("실행 중이면 센다: 일하는 하네스 칸, 살아 있는 셸 칸(모름), 뜨는 중인 칸, 도는 작업 세션", () => {
    expect(localWorkVerdict(facts({ panes: [pane("working")] }))).toEqual({ kind: "busy", panes: 1, sessions: 0, unknown: false });
    // 셸 칸은 쉬는지 명령을 돌리는지 알려 주는 신호가 없다: 늘 「실행 중」으로 센다.
    expect(localWorkVerdict(facts({ panes: [pane(null)] }))).toEqual({ kind: "busy", panes: 1, sessions: 0, unknown: false });
    expect(localWorkVerdict(facts({ panes: [pane(null, "starting")] }))).toEqual({ kind: "busy", panes: 1, sessions: 0, unknown: false });
    const session = facts({ workHost: { running: true }, hostSessions: [{ status: "running" }, { status: "idle" }] });
    expect(localWorkVerdict(session)).toEqual({ kind: "busy", panes: 0, sessions: 1, unknown: false });
  });

  it("응답을 기다리는 칸(허락·답)도 센다", () => {
    const waiting = facts({ panes: [pane("waiting-permission"), pane("waiting-input"), pane("ready")] });
    expect(localWorkVerdict(waiting)).toEqual({ kind: "busy", panes: 2, sessions: 0, unknown: false });
  });

  it("모르면 모른다고 한다: 데몬 상태를 못 읽음, 데몬은 도는데 세션 목록을 못 읽음", () => {
    expect(localWorkVerdict(facts({ workHost: null }))).toEqual({ kind: "busy", panes: 0, sessions: 0, unknown: true });
    expect(localWorkVerdict(facts({ workHost: { running: true }, hostSessions: null }))).toEqual({
      kind: "busy",
      panes: 0,
      sessions: 0,
      unknown: true,
    });
  });
});
