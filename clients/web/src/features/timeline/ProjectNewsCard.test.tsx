// @vitest-environment jsdom
import { koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { QueryClient, QueryClientProvider, dehydrate } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectNews } from "@momo/core/features/projects/news";
import { ProjectNewsCard } from "./ProjectNewsCard";

const message = { id: "0190aaaa-0000-7000-8000-000000000001", seq: 1 };
const row = { messageId: message.id, title: "<b>@봄</b>", result: "https://example.test/봄", done: true };
const member = { projectId: "0190aaaa-0000-7000-8000-000000000002", number: 17 };

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const locale = await koreanLocale();
function open(cards: unknown[]) {
  const news = new ProjectNews(async () => ({ cards }));
  const client = new QueryClient();
  news.connect();
  render(
    <LocaleProvider locale={locale}>
    <QueryClientProvider client={client}>
      <MemoryRouter><ProjectNewsCard news={news} message={message} /></MemoryRouter>
    </QueryClientProvider>
    </LocaleProvider>
  );
  return { news, client };
}

it("완료 표시와 결과 한 줄을 글자로만 보이고 업무 하나만 연다", async () => {
  const { news } = open([{ ...row, ...member }]);
  const link = await screen.findByRole("link");
  expect(link.getAttribute("href")).toBe(`/work?project=${member.projectId}&item=17`);
  expect(screen.getByRole("img", { name: "완료" })).toBeTruthy();
  expect(screen.getByText(row.title).classList.contains("truncate")).toBe(true);
  expect(screen.getByText(row.result).classList.contains("truncate")).toBe(true);
  expect(screen.getAllByRole("link")).toHaveLength(1);
  act(() => news.disconnect());
  expect(screen.queryByText(row.title)).toBeNull();
  expect(screen.getByText("업무 소식이 있어요")).toBeTruthy();
});

it("비멤버의 다음 단계, 결과가 없으면 빈 줄도 링크도 없다", async () => {
  open([{ ...row, done: false, stageName: "시안 확인", result: undefined }]);
  expect(await screen.findByText("시안 확인")).toBeTruthy();
  expect(screen.queryByText(row.result)).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

it("빠진 글에는 고정 문장만 남는다", async () => {
  await act(async () => { open([]); });
  expect(screen.getByTestId("system-line").textContent).toBe("업무 소식이 있어요");
});

it("화면에 뜬 제목과 결과가 저장소 쓰기와 직렬화한 쿼리 캐시에 0번이다", async () => {
  const writes = vi.spyOn(Storage.prototype, "setItem");
  const { client } = open([row]);
  await screen.findByText(row.result);
  const serialized = JSON.stringify([writes.mock.calls, dehydrate(client)]);
  expect(serialized).not.toContain(row.title);
  expect(serialized).not.toContain(row.result);
});
