// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { paneAttention, type PaneObservation } from "./paneAttention";
import { useLocalPaneAttention } from "./paneAttentionFeed";

afterEach(cleanup);

function Count() {
  return <output data-testid="count">{useLocalPaneAttention().length}</output>;
}

const pane = (status: PaneObservation["status"]): PaneObservation => ({ paneId: "p1", index: 1, name: "claude", status, signal: null });

it("칸 관리자가 생기기 전에 선 화면도, 뒤에 생긴 칸의 알림을 읽는다", () => {
  render(<Count />);
  expect(screen.getByTestId("count").textContent).toBe("0");
  act(() => {
    paneAttention().observe([pane("running")], null);
    paneAttention().observe([pane("waiting")], null);
  });
  expect(screen.getByTestId("count").textContent).toBe("1");
  act(() => paneAttention().observe([], null));
  expect(screen.getByTestId("count").textContent).toBe("0");
});
