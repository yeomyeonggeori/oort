// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenLink } from "@momo/core/features/auth/deepLink";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { OpenLinkHost } from "./OpenLinkHost";

const WS = "00000000-0000-7000-8000-000000000001";
const THERE = "00000000-0000-7000-8000-000000000002";
const NOWHERE = "00000000-0000-7000-8000-000000000003";
const CHANNEL = "00000000-0000-7000-8000-000000000201";
const session = { member: { id: "me" } };

const shell = vi.hoisted(() => ({
  waiting: null as OpenLink | null,
  ring: null as (() => void) | null,
  held: false,
  state: "ok",
  requestWorkspaceSwitch: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({
  onOpenLink: async (handler: () => void) => {
    shell.ring = handler;
    return () => {
      shell.ring = null;
    };
  },
  takeOpenLink: async () => {
    const link = shell.waiting;
    shell.waiting = null;
    return link;
  },
}));
vi.mock("@/app/session", () => ({ useSession: () => ({ session, workspaceId: WS }) }));
vi.mock("@/app/workspaceSwitch", () => ({ requestWorkspaceSwitch: shell.requestWorkspaceSwitch }));
vi.mock("@/app/globalShortcutHold", () => ({ globalShortcutsHeld: () => shell.held }));
vi.mock("@/lib/session", () => ({
  getRailAccountsSnapshot: () => ({
    currentSlot: 1,
    accounts: [
      { slot: 1, workspaceId: WS, memberId: "me", state: "ok", current: true },
      { slot: 4, workspaceId: THERE, memberId: "me", workspaceName: "종이배 스튜디오", state: shell.state, current: false },
    ],
  }),
}));

let korean: AppLocale;
let root: Root | null = null;
let at = "";
function Where() {
  at = useLocation().pathname;
  return null;
}
const notice = () => document.querySelector('[data-testid="open-link-elsewhere"]');

beforeAll(async () => {
  korean = await koreanLocaleForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  Object.assign(shell, { waiting: null, ring: null, held: false, state: "ok" });
  shell.requestWorkspaceSwitch.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

async function mount(quiet = false) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <LocaleContext.Provider value={korean}>
        <MemoryRouter initialEntries={["/inbox"]}>
          <OpenLinkHost quiet={quiet} />
          <Where />
        </MemoryRouter>
      </LocaleContext.Provider>
    )
  );
}
const arrive = (workspaceId: string, channelId: string | null = CHANNEL) =>
  act(async () => {
    shell.waiting = { workspaceId, channelId };
    shell.ring!();
  });

describe("맥 앱이 받는 「앱에서 열기」 (#8092)", () => {
  it("화면이 서기 전에 온 링크도, 떠 있는 동안 온 링크도 그 대화를 연다", async () => {
    shell.waiting = { workspaceId: WS, channelId: CHANNEL };
    await mount();
    expect(at).toBe(`/c/${CHANNEL}`);
    const other = CHANNEL.replace(/1$/, "2");
    await arrive(WS.toUpperCase(), other);
    expect(at).toBe(`/c/${other}`);
  });

  it("이 맥에 든 다른 워크스페이스면 그리로 옮겨서 연다", async () => {
    await mount();
    await arrive(THERE);
    expect(shell.requestWorkspaceSwitch.mock.calls).toEqual([
      [{ targetSlot: 4, targetLabel: "종이배 스튜디오", fromSlot: 1, fromSession: session, thenRoute: `/c/${CHANNEL}` }],
    ]);
    expect(at).toBe("/inbox");
    expect(notice()).toBeNull();
  });

  it("들어 있지 않거나 로그인이 끝난 워크스페이스는 말만 하고 아무 데도 가지 않는다", async () => {
    await mount();
    await arrive(NOWHERE);
    expect(notice()!.textContent).toContain("이 대화가 있는 워크스페이스에 아직 로그인하지 않았어요.");
    await act(async () => notice()!.querySelector("button")!.click());
    expect(notice()).toBeNull();
    shell.state = "reauth";
    await arrive(THERE);
    expect(notice()).not.toBeNull();
    expect([at, shell.requestWorkspaceSwitch.mock.calls.length]).toEqual(["/inbox", 0]);
  });

  it("설정에서는 말하는 띠가 서지 않는다", async () => {
    await mount(true);
    await arrive(NOWHERE);
    expect(notice()).toBeNull();
  });

  it("대화가 없는 링크는 앱만 앞으로 온다", async () => {
    await mount();
    await arrive(WS, null);
    expect(at).toBe("/inbox");
  });

  it("한 번만 보이는 값을 쥔 화면에서는 물러서고, 그 링크로 나중에 옮기지 않는다", async () => {
    await mount();
    shell.held = true;
    await arrive(WS);
    shell.held = false;
    await act(async () => shell.ring!());
    expect(at).toBe("/inbox");
    expect(shell.waiting).toBeNull();
  });
});
