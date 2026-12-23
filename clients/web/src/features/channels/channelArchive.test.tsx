// @vitest-environment jsdom

import { createElement, useState } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, type Channel, type MembershipRole } from "@momo/core/lib/api";

const core = vi.hoisted(() => ({ archive: vi.fn(), unarchive: vi.fn(), list: vi.fn(), ask: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  archiveChannel: (...args: unknown[]) => core.archive(...args),
  unarchiveChannel: (...args: unknown[]) => core.unarchive(...args),
  listArchivedChannels: (...args: unknown[]) => core.list(...args),
}));
vi.mock("@momo/core/features/channels/archive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/channels/archive")>()),
  readChannelArchiveSwitch: (...args: unknown[]) => core.ask(...args),
}));

vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { NetworkError } from "@momo/core/lib/http";
import { MemoryRouter } from "react-router-dom";
import { ChannelHeaderMenu } from "@/features/chat/ChannelHeaderMenu";
import { ArchivedChannelFoot } from "./ArchivedChannel";
import { useArchivedChannels, useChannelArchive } from "./useChannelArchive";

// 채널 보관과 되살리기 (ADR-0229 R19 · R22, #8100).
const WS = "00000000-0000-7000-8000-000000000001";
const channel = (extra: Partial<Channel> = {}): Channel => ({ id: "00000000-0000-7000-8000-000000000201", workspaceId: WS, kind: "public", name: "출시-준비", muted: false, ...extra });
const OLD = channel({ archivedAtMs: 1_790_000_000_000 });
let client: QueryClient;
const live = () => client.getQueryData<Channel[]>(["channels", WS]);

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  client.setQueryData(["channels", WS], [channel()]);
  for (const mock of Object.values(core)) mock.mockReset();
  core.list.mockResolvedValue([]);
  core.ask.mockResolvedValue("on");
});
afterEach(cleanup);

const seen: string[] = [];
function Archiver() {
  const { archive, failure } = useChannelArchive(WS);
  const archived = useArchivedChannels(WS).channels;
  const { data } = useQuery<Channel[]>({ queryKey: ["channels", WS], queryFn: async () => [] });
  seen.push(`${data?.length ?? 0}/${archived.length}`);
  const [done, setDone] = useState<boolean | null>(null);
  return createElement("button", { onClick: () => void archive(OLD.id).then(setDone) }, `${done} ${failure?.kind ?? ""}`);
}

it("보관하면 보관 목록에 먼저 선 뒤에 채널 목록에서 빠진다: 어느 순간에도 두 목록에서 다 사라지지 않는다", async () => {
  seen.length = 0;
  render(createElement(QueryClientProvider, { client }, createElement(Archiver)));
  await waitFor(() => expect(core.list).toHaveBeenCalledTimes(1));
  core.archive.mockResolvedValue(OLD);
  core.list.mockResolvedValue([OLD]);
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(seen[seen.length - 1]).toBe("0/1"));
  expect(seen).not.toContain("0/0");
});

it("거절되면 목록은 그대로이고 까닭이 남는다", async () => {
  render(createElement(QueryClientProvider, { client }, createElement(Archiver)));
  core.archive.mockRejectedValue(new ApiError(409, "no", "default_channel_not_archivable"));
  fireEvent.click(screen.getByRole("button"));
  await screen.findByText("false defaultLocked");
  expect(live()).toHaveLength(1);
});

const locale = await koreanLocaleForTest();
const openMenu = (role: MembershipRole) => {
  render(createElement(MemoryRouter, null, createElement(LocaleProvider, { locale, children: createElement(QueryClientProvider, { client },
    createElement(ChannelHeaderMenu, { workspaceId: WS, channel: channel(), title: "출시-준비", selfMemberId: "00000000-0000-7000-8000-000000000101", selfRole: role })) })));
  fireEvent.keyDown(screen.getByTestId("channel-title-menu"), { key: "Enter" });
};

it("보관을 켠 서버의 관리자에게만 메뉴에 「채널 보관」이 선다", async () => {
  openMenu("admin");
  expect(await screen.findByText("채널 보관")).toBeTruthy();
});

it.each([
  ["꺼진 서버", () => core.ask.mockResolvedValue("off")],
  ["답을 못 받은 때", () => core.ask.mockRejectedValue(new NetworkError("unreachable", 0))],
])("%s: 「채널 보관」도 「되살리기」도 서지 않는다", async (_name, arrange) => {
  arrange();
  openMenu("owner");
  foot("owner");
  await waitFor(() => expect(client.getQueryState(["channel-archive-switch", WS])?.fetchStatus).toBe("idle"));
  expect(screen.getByText("채널 나가기")).toBeTruthy();
  expect(screen.queryByText("채널 보관")).toBeNull();
  expect(screen.getByText("보관된 채널이에요")).toBeTruthy();
  expect(screen.queryByTestId("channel-restore")).toBeNull();
  // 관리자가 아니면 묻지도 않는다.
  cleanup();
  core.ask.mockClear();
  openMenu("member");
  expect(core.ask).not.toHaveBeenCalled();
});

it("눌렀더니 404면 스위치를 다시 묻는다", async () => {
  client.setQueryData(["channel-archive-switch", WS], "on");
  core.ask.mockResolvedValue("off");
  core.unarchive.mockRejectedValue(new ApiError(404, "not found"));
  foot("owner");
  fireEvent.click(await screen.findByTestId("channel-restore"));
  await waitFor(() => expect(screen.queryByTestId("channel-restore")).toBeNull());
});

const foot = (role: MembershipRole) =>
  render(createElement(LocaleProvider, { locale, children: createElement(QueryClientProvider, { client }, createElement(ArchivedChannelFoot, { workspaceId: WS, channel: OLD, selfRole: role })) }));

it("되살리기는 관리자에게만 선다", async () => {
  foot("member");
  await Promise.resolve();
  expect(core.ask).not.toHaveBeenCalled();
  expect(screen.getByText("보관된 채널이에요")).toBeTruthy();
  expect(screen.queryByTestId("channel-restore")).toBeNull();
});

it("같은 이름이 쓰이고 있으면 새 이름을 받아 되살린다", async () => {
  client.setQueryData(["channels", WS], []);
  core.unarchive.mockRejectedValueOnce(new ApiError(409, "taken", "channel_name_conflict")).mockResolvedValueOnce(channel({ name: "출시-준비-2" }));
  foot("owner");
  fireEvent.click(await screen.findByTestId("channel-restore"));
  const field = await screen.findByTestId<HTMLInputElement>("restore-channel-name");
  // 이름을 바꾸기 전에는 보낼 것이 없다.
  expect(screen.getByTestId<HTMLButtonElement>("restore-channel-submit").disabled).toBe(true);
  fireEvent.change(field, { target: { value: "출시-준비-2" } });
  fireEvent.click(screen.getByTestId("restore-channel-submit"));
  await waitFor(() => expect(live()?.map((c) => c.name)).toEqual(["출시-준비-2"]));
  expect(core.unarchive.mock.calls.map((call) => call[2])).toEqual([{}, { name: "출시-준비-2" }]);
  await waitFor(() => expect(screen.queryByTestId("restore-channel-dialog")).toBeNull());
});

it("그 사이 남이 되살렸으면 실패라고 하지 않는다", async () => {
  core.unarchive.mockRejectedValue(new ApiError(409, "live", "channel_not_archived"));
  foot("admin");
  fireEvent.click(await screen.findByTestId("channel-restore"));
  await waitFor(() => expect(core.unarchive).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByTestId("channel-restore").getAttribute("aria-busy")).not.toBe("true"));
  expect(screen.queryByRole("alert")).toBeNull();
});
