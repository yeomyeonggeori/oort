// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RestoringScreen } from "./RestoringScreen";
import { SHOW_MS, WaitLayer } from "./WaitLayer";

// 장면(재생기와 그림)을 받지 못한 망: 묶음에 들어 있는 한 색 얼굴이 대신 선다 (#8097).
vi.mock("./WaitScene", () => {
  throw new Error("받지 못했다");
});

afterEach(() => vi.unstubAllGlobals());

it("장면을 받지 못하면 한 색 얼굴이 대신 서고, 앱이 서면 함께 사라진다", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const show = (waiting: boolean) =>
    act(async () =>
      root.render(
        <>
          {waiting && <RestoringScreen />}
          <WaitLayer />
        </>
      )
    );
  const face = () => host.querySelector<HTMLElement>("[data-cometto-mini]");
  await show(true);
  expect(face()).toBeNull();
  for (let turn = 0; !face() && turn < 80; turn += 1) await act(async () => void (await new Promise((done) => setTimeout(done, SHOW_MS / 6))));
  expect(face()!.dataset.motion).toBe("full");
  expect(host.querySelector("[data-testid=boot-wait]")).toBeNull();
  await show(false);
  expect(face()).toBeNull();
  await act(async () => root.unmount());
  host.remove();
});
