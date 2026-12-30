// @vitest-environment jsdom
// 왼쪽 목록에서 에이전트 대표 얼굴과 수를 걷고, 같은 사람과의 대화가 둘일 때만 에이전트 이름을 옅은 글로 붙인다(#8126, ADR-0217 증보 5).

import { readFileSync } from "node:fs";
import { cleanup, render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { SidebarRow } from "./SidebarRow";
import { sidebarRowLabel } from "./sidebarRowLabel";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const YUN = "00000000-0000-7000-8000-000000000102";
const COM = "00000000-0000-7000-8000-000000000301";
const DOT = "00000000-0000-7000-8000-000000000302";
const CH = "00000000-0000-7000-8000-000000000201";

const member = (id: string, displayName: string, over: Partial<RosterMember> = {}): RosterMember =>
  ({
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName,
    handle: id.slice(-3),
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  }) as RosterMember;

const directory = makeDirectory([
  member(ME, "정하윤"),
  member(YUN, "윤서"),
  member(COM, "코메토", { kind: "agent" }),
  member(DOT, "닷츠", { kind: "agent" }),
]);

const dm = (id: string, memberIds: string[]): Channel =>
  ({ id, workspaceId: WS, kind: "dm", muted: false, memberIds }) as Channel;
const room: Channel = { id: CH, workspaceId: WS, kind: "public", name: "배송", muted: false };

let ko: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
});

afterEach(() => {
  cleanup();
});

function renderRows(channels: Channel[], shownDms: Channel[]) {
  return render(
    <LocaleProvider locale={ko}>
      <MemoryRouter>
        <ul>
          {channels.map((channel) => {
            const label = sidebarRowLabel({
              formatMessage: koreanFormatMessage,
              channel,
              shownDms,
              directory,
              selfMemberId: ME,
              rosterReady: true,
              selfName: "정하윤",
            });
            return (
              <SidebarRow
                key={channel.id}
                to={`/c/${channel.id}`}
                icon={<span />}
                label={label.text}
                handle={label.handle}
                spoken={label.spoken}
                agent={label.isAgent}
                testId={`row-${channel.id}`}
              />
            );
          })}
        </ul>
      </MemoryRouter>
    </LocaleProvider>
  );
}

describe("왼쪽 목록 에이전트 표시 (#8126 증보 5)", () => {
  it("같은 사람과의 대화가 둘일 때만 에이전트 이름이 옅은 글로 서고, 얼굴과 수는 서지 않는다", () => {
    const solo = dm("dm-yun", [ME, YUN]);
    const withOne = dm("dm-yun-com", [ME, YUN, COM]);
    const withTwo = dm("dm-yun-two", [ME, YUN, COM, DOT]);
    const shownDms = [solo, withOne, withTwo];
    const view = renderRows([room, ...shownDms], shownDms);

    // 어느 목록 줄에도 대표 얼굴과 수는 서지 않는다.
    expect(view.queryByTestId("dm-agent-tag")).toBeNull();

    // 1:1 윤서 줄에는 옅은 글이 없고, 에이전트가 든 윤서 줄에만 옅은 글이 선다.
    const soloRow = within(view.getByTestId("row-dm-yun"));
    expect(soloRow.queryByTestId("row-handle")).toBeNull();

    const oneRow = within(view.getByTestId("row-dm-yun-com"));
    expect(oneRow.getByTestId("row-handle").textContent).toBe("코메토");
    expect(oneRow.getByText("윤서, 코메토 함께")).toBeTruthy();

    const twoRow = within(view.getByTestId("row-dm-yun-two"));
    expect(twoRow.getByTestId("row-handle").textContent).toBe("코메토 외 1");
    expect(twoRow.getByText("윤서, 코메토, 닷츠 함께")).toBeTruthy();

    // 에이전트가 든 채널 줄에도 얼굴과 수 · 옅은 글은 서지 않는다.
    const roomRow = within(view.getByTestId(`row-${CH}`));
    expect(roomRow.queryByTestId("row-handle")).toBeNull();
  });

  it("같은 사람과의 대화가 하나뿐이면 옅은 글도 서지 않고 낭독 이름만 유지한다", () => {
    const only = dm("dm-yun-com", [ME, YUN, COM]);
    const view = renderRows([only], [only]);
    const row = within(view.getByTestId("row-dm-yun-com"));

    expect(row.queryByTestId("dm-agent-tag")).toBeNull();
    expect(row.queryByTestId("row-handle")).toBeNull();
    expect(row.getByText("윤서, 코메토 함께")).toBeTruthy();
  });

  it("웹 목록 표면 다섯 곳은 DmAgentTag · DmNameWithAgents를 그리지 않는다", () => {
    const listFiles = [
      "./Sidebar.tsx",
      "../../app/QuickSwitcherPalette.tsx",
      "../inbox/MailboxList.tsx",
      "../drafts/DraftsRoute.tsx",
      "../timeline/SentPlacesCards.tsx",
    ];
    for (const rel of listFiles) {
      const source = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(source, rel).not.toContain("DmAgentTag");
      expect(source, rel).not.toContain("DmNameWithAgents");
    }
  });
});
