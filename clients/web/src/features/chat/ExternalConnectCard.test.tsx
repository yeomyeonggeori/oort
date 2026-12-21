// @vitest-environment jsdom
// #7240: 코메토 카드 「바깥 에이전트 연결」 (입구 덧장 E-4a · E-4a2 · E-4a3 · E-4b · E-4d · E-7a5). 문은 진짜 문
// (`ExternalAgentDoorProvider`)이고, 서버 값(주소 연결 됨 · 내 등록 값)만 모의한다.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { getMyPersonalExternalRegistration, listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { COMMAND_SUGGEST_PROP_KEY, externalConnectSuggestion } from "@momo/core/features/timeline/commandSuggest";
import { ExternalAgentDoorProvider } from "@/features/hostedAgents/ExternalAgentDoor";
import { ExternalConnectSuggestion } from "./ExternalConnectCard";

const surface = vi.hoisted(() => ({ on: true, offline: false }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: () => surface.on,
}));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: vi.fn(),
  getMyPersonalExternalRegistration: vi.fn(),
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => surface.offline }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-0000000000c1";
const DM = "00000000-0000-7000-8000-0000000000d1";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";
const AGENT = "00000000-0000-7000-8000-000000000401";

function person(id: string, kind: "human" | "agent", displayName: string, handle: string): RosterMember {
  return { id, workspaceId: WS, kind, status: "active", displayName, handle, role: "member", channelCount: 1,
    channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0 } as RosterMember;
}
const directory = makeDirectory([
  person(ME, "human", "한지후", "jihu"),
  person(OTHER, "human", "김하늘", "sky"),
  person(AGENT, "agent", "코메토", "cometto"),
]);

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useDirectory: () => ({ directory }),
  useChannels: () => ({
    groups: {
      channels: [{ id: CH.toUpperCase(), workspaceId: WS, kind: "public", name: "dev", muted: false }],
      dms: [{ id: DM, workspaceId: WS, kind: "dm", name: "", muted: false }],
    },
  }),
}));

const message = (channelId: string) => ({
  id: "m1", channelId, seq: 1, hlcTs: 0, hlcCount: 0, authorMemberId: AGENT, type: "text",
  body: "연결은 제가 대신 할 수 없어요.", state: "sent", createdAtMs: 0,
  props: { [COMMAND_SUGGEST_PROP_KEY]: { v: 1, command_id: "agent.external.connect", args: {}, for_member_id: ME } },
}) as unknown as Message;

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});
beforeEach(() => {
  surface.on = true;
  surface.offline = false;
  vi.mocked(listHostedConnections).mockReset().mockResolvedValue({ connections: [], oauthAvailable: true });
  vi.mocked(getMyPersonalExternalRegistration).mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

function show(viewer: string | undefined, channelId = CH) {
  const suggestion = externalConnectSuggestion(message(channelId), directory);
  if (suggestion === null) throw new Error("no suggestion");
  const session = { session: { member: { id: viewer ?? OTHER, workspaceId: WS } }, workspaceId: WS } as SessionContextValue;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = ({ children }: { children: ReactNode }) => (
    <LocaleProvider locale={ko}>
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <SessionProvider value={session}>
            <ExternalAgentDoorProvider>{children}</ExternalAgentDoorProvider>
          </SessionProvider>
        </QueryClientProvider>
      </MemoryRouter>
    </LocaleProvider>
  );
  return render(
    <ExternalConnectSuggestion suggestion={suggestion} viewerMemberId={viewer} directory={directory}
      channelId={channelId} authorMemberId={AGENT} />,
    { wrapper: wrap }
  );
}

const settle = () => new Promise((done) => setTimeout(done, 20));

describe("코메토 카드 「바깥 에이전트 연결」 (#7240)", () => {
  it("E-4a 부탁한 사람: 머리 · 이름 · 설명 · 「열기」 하나", async () => {
    show(ME);
    const card = await screen.findByTestId("external-connect-suggest");
    expect(card.dataset.viewer).toBe("target");
    expect(card.querySelector("h3")?.textContent).toBe("코메토가 제안했어요");
    expect(screen.getByTestId("external-connect-suggest-text").textContent).toBe(
      "바깥 에이전트 연결다른 곳에서 쓰고 있는 내 에이전트를 데려와요."
    );
    expect(card.querySelectorAll("button")).toHaveLength(1);
    expect(screen.getByTestId("external-connect-suggest-open").textContent).toBe("열기");
  });

  it.each([
    ["채널", CH, "끝나면 #dev에 추가 요청으로 이어져요."],
    ["코메토와의 1:1", DM, "끝나면 1:1 열기로 이어져요."],
  ])("E-4a3 %s에서 「열기」: 걸음 창이 대화 위에 서고, 닫으면 「열기」로 돌아온다", async (_name, channelId, lead) => {
    show(ME, channelId);
    const open = await screen.findByTestId("external-connect-suggest-open");
    fireEvent.click(open);
    const dialog = await screen.findByTestId("oauth-connect");
    expect(dialog.getAttribute("data-step")).toBe("method");
    expect(screen.getByTestId("oauth-connect-lead").textContent?.trim()).toBe(lead);
    fireEvent.click(dialog.querySelector('button[aria-label="닫기"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.queryByTestId("oauth-connect")).toBeNull());
    expect(document.activeElement).toBe(open);
  });

  it.each([["다른 멤버", OTHER], ["읽기 전용 표면", undefined]])(
    "E-4a2 %s: 안내 한 줄만, 조작 0",
    async (_name, viewer) => {
      show(viewer);
      const line = await screen.findByTestId("external-connect-suggest-line");
      expect(line.textContent).toBe("한지후에게 「바깥 에이전트 연결」 카드를 제안했어요");
      expect(screen.getByTestId("external-connect-suggest").querySelectorAll("button, a[href], input")).toHaveLength(0);
    }
  );

  it("E-4b 내 등록 값을 읽는 동안에는 카드가 서지 않는다(떴다 잠기지 않게)", async () => {
    vi.mocked(getMyPersonalExternalRegistration).mockReturnValue(new Promise(() => undefined));
    show(ME);
    await settle();
    expect(screen.queryByTestId("external-connect-suggest")).toBeNull();
  });

  it.each([ME, OTHER])("E-4d 이 빌드 · 서버가 바깥 연결을 싣지 않으면 카드도 한 줄도 없다(%s)", async (viewer) => {
    surface.on = false;
    show(viewer);
    await settle();
    expect(screen.queryByTestId("external-connect-suggest")).toBeNull();
  });

  it.each([
    ["등록이 꺼진 공간", false, "소유자·관리자가 켜면 여기서 시작할 수 있어요."],
    ["오프라인", true, "오프라인이라 지금은 연결을 시작할 수 없어요."],
  ])("E-6e %s: 카드는 서되 「열기」 없이 자물쇠 · 까닭 한 줄", async (_name, offline, reason) => {
    surface.offline = offline;
    vi.mocked(getMyPersonalExternalRegistration).mockResolvedValue(offline);
    show(ME);
    expect((await screen.findByTestId("external-connect-suggest-reason")).textContent).toBe(reason);
    const card = screen.getByTestId("external-connect-suggest");
    expect(card.dataset.locked).toBe("true");
    expect(card.querySelectorAll("button, a[href], input")).toHaveLength(0);
    expect(card.querySelector("svg.lucide-lock")).not.toBeNull();
  });

  it("E-7a5 좁은 자리: 줄은 감싸고, 글 칸의 바닥(pane-sm 192)이 「열기」를 설명 아래로 내린다", async () => {
    show(ME);
    const row = await screen.findByTestId("external-connect-suggest-row");
    expect(row.className.split(" ")).toEqual(expect.arrayContaining(["flex-wrap", "min-w-0"]));
    expect(screen.getByTestId("external-connect-suggest-text").className.split(" ")).toEqual(
      expect.arrayContaining(["min-w-0", "flex-1", "basis-pane-sm"])
    );
  });
});
