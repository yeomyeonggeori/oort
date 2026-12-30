// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { AgentWorkPanel } from "./LazyAgentWorkPanel";
import { openWorkPanel, recordAgentProgress, resetWorkLogs, useWorkLog, useWorkPanelTarget, type WorkPanelTarget } from "./workLogStore";

const received = vi.hoisted(() => ({ asked: 0, finish: () => {} }));
vi.mock("./AgentWorkPanel", () => {
  received.asked += 1;
  return new Promise((resolve) => {
    received.finish = () => resolve({ AgentWorkPanel: () => <p data-testid="panel">{useWorkLog(useWorkPanelTarget())?.entries.length ?? "없음"}</p> });
  });
});

const ko = await koreanLocale();
const TARGET = { runId: "11111111-0000-7000-8000-000000000001", memberId: "m", channelId: "c", origin: "row" } as unknown as WorkPanelTarget;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

afterEach(() => {
  cleanup();
  act(() => resetWorkLogs());
});

it("열기 전에는 받지 않고, 받는 동안 닫으면 연 자리로 돌아간다. 받는 동안 온 기록은 판이 이어받는다", async () => {
  render(
    <LocaleProvider locale={ko}>
      <button type="button" data-testid="opener">열기</button>
      <AgentWorkPanel />
    </LocaleProvider>
  );
  await settle();
  expect(received.asked).toBe(0);
  const opener = screen.getByTestId("opener");
  act(() => openWorkPanel(TARGET, opener));
  expect(screen.getByTestId("agent-work-panel-loading")).not.toBeNull();
  await settle();
  expect(received.asked).toBe(1);
  fireEvent.keyDown(window, { key: "Escape" });
  await settle();
  expect(screen.queryByTestId("agent-work-panel-loading")).toBeNull();
  expect(document.activeElement).toBe(opener);
  act(() => openWorkPanel(TARGET, opener));
  act(() => recordAgentProgress({ type: "agent.partial", v: 1, ts: Date.now(), payload: { run_id: TARGET.runId, channel_id: "c", text_delta: "판보다 먼저 온 글" } }));
  received.finish();
  await settle();
  expect(screen.getByTestId("panel").textContent).toBe("1");
});
