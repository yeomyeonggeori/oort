// @vitest-environment jsdom
import { koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectDetail } from "@momo/core/features/projects/model";
import type { NewsChannel } from "@momo/core/features/projects/news";
import { ProjectSettings } from "./ProjectSettings";

const rooms = [
  { id: "0190aaaa-0000-7000-8000-000000000001", name: "배송", kind: "public" },
  { id: "0190aaaa-0000-7000-8000-000000000002", name: "인쇄", kind: "private" },
] as const;
const put = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/projects/newsApi", () => ({ setNewsChannel: put }));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws" }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/workspace/useWorkspace", () => ({ useChannels: () => ({ groups: { channels: rooms } }) }));

const current: NewsChannel = { linked: true, stopped: false, channel: { channelId: rooms[0].id, name: "배송", kind: "public" } };
const locale = await koreanLocale();
function open(newsChannel: NewsChannel, myRole: "lead" | "member" = "lead", archived = false) {
  const detail: ProjectDetail = {
    project: { id: "p", myRole, name: "상자", goal: null, paused: false, archived, maxActive: 3 },
    milestones: [], members: [], stages: [], newsChannel,
  };
  put.mockResolvedValue(current);
  render(
    <LocaleProvider locale={locale}>
    <QueryClientProvider client={new QueryClient()}>
      <ProjectSettings detail={detail} opener={null} open onOpenChange={vi.fn()} />
    </QueryClientProvider>
    </LocaleProvider>
  );
}
afterEach(() => { cleanup(); put.mockReset(); });

it.each([0, 1])("채널 고르기와 바꾸기, 공개 채널일 때만 한 줄 더 (%i)", async (index) => {
  open(index ? current : { linked: false, stopped: false });
  fireEvent.click(await screen.findByTestId("news-channel"));
  fireEvent.click((await screen.findAllByRole("option"))[index]!);
  expect(screen.getByText("이 채널 사람들이 업무 제목과 결과를 봐요")).toBeTruthy();
  expect(Boolean(screen.queryByText("공간의 누구나 들어와 볼 수 있어요"))).toBe(index === 0);
  expect(put).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("project-settings-save"));
  await waitFor(() => expect(put).toHaveBeenCalledWith("ws", "p", rooms[index]!.id));
});

it("멈춘 채널에 다시 잇는다", async () => {
  open({ ...current, stopped: true });
  expect(await screen.findByText(/소식이 멈췄어요/)).toBeTruthy();
  fireEvent.click(screen.getByText("다시 잇기"));
  await waitFor(() => expect(put).toHaveBeenCalledWith("ws", "p", rooms[0].id));
});

it("이름 없는 연결은 추측하지 않고 끊기와 취소만 묻는다", async () => {
  open({ linked: true, stopped: true });
  expect(screen.queryByText("다시 잇기")).toBeNull();
  fireEvent.click(await screen.findByText("끊기"));
  expect(screen.queryByTestId("project-settings-save")).toBeNull();
  fireEvent.click(screen.getByText("취소"));
  expect(put).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("끊기"));
  fireEvent.click(screen.getByText("끊기"));
  await waitFor(() => expect(put).toHaveBeenCalledWith("ws", "p", null));
});

it("일반 멤버에게는 설정이 없다", () => {
  open(current, "member");
  expect(screen.queryByText("소식 채널")).toBeNull();
});

it("보관했다면 채널 이름만 읽는다", async () => {
  open({ ...current, stopped: true }, "lead", true);
  expect(await screen.findByText("#배송 · 공개")).toBeTruthy();
  expect(screen.queryByText("끊기")).toBeNull();
  expect(screen.queryByTestId("news-channel")).toBeNull();
});
