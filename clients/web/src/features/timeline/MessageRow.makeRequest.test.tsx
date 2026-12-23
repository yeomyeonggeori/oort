// @vitest-environment jsdom
// 양식으로 부탁한 이모티콘의 말풍선 (#8136): 사람에게는 한 줄, 보낸 원문은 그대로.
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MessageRow } from "./MessageRow";

const handed = vi.hoisted(() => ({ copied: [] as string[], preview: "" }));
vi.mock("@/design/hooks/useClipboardCopy", async (actual) => ({ ...await actual<object>(), useClipboardCopy: (text: string) => { handed.copied.push(text); return { copied: false, copy: async () => true }; } }));
vi.mock("./MessageActions", async (actual) => ({ ...await actual<object>(), MessageActionSheet: (props: { preview: string }) => { handed.preview = props.preview; return null; } }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001", CH = "00000000-0000-7000-8000-000000000002", ME = "00000000-0000-7000-8000-0000000001ff";
const RAW = "움직이는 팀 이모티콘을 만들어 주세요.\n- 움직임: 통통(bounce)\n- 크기: 240\n- 이름(그대로 써 주세요): 야근\n- 꼬리표(그대로 써 주세요): 야근, 야근해";
let ko: AppLocale;
beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  handed.copied = []; handed.preview = "";
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function draw(over: Partial<Message>) {
  const message = { id: "0199eeee-0000-7000-8000-000000000501", channelId: CH, seq: 7, hlcTs: 7, hlcCount: 0, authorMemberId: ME, type: "text", state: "sent", createdAtMs: 7000, body: RAW, ...over } as Message;
  const session = { session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" } }, workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined } as unknown as SessionContextValue;
  const actions = { myMemberId: ME, chips: [], pinned: false, onToggleReaction: async () => undefined, onTogglePin: async () => undefined, onEditMessage: async () => undefined, onDeleteMessage: async () => undefined };
  return render(<LocaleProvider locale={ko}><MemoryRouter><SessionProvider value={session}><OpenMemberProfileContext.Provider value={() => undefined}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MessageRow message={message} startsGroup directory={makeDirectory([])} actions={actions} /></QueryClientProvider></OpenMemberProfileContext.Provider></SessionProvider></MemoryRouter></LocaleProvider>);
}

it("말풍선 · 복사 · 액션 시트가 모두 한 줄이에요. 움직임 · 크기 · 꼬리표는 보이지 않아요", () => {
  const view = draw({ props: { expressionMake: true } });
  expect(view.container.textContent).toContain("‘야근’ 이모티콘을 만들어 주세요");
  for (const hidden of ["bounce", "240", "그대로 써 주세요"]) expect(view.container.textContent).not.toContain(hidden);
  expect(handed.copied).toContain("‘야근’ 이모티콘을 만들어 주세요");
  expect(handed.copied).not.toContain(RAW);
  expect(handed.preview).toBe("‘야근’ 이모티콘을 만들어 주세요");
});
it("고치기는 보낸 원문을 열어요", async () => {
  const view = draw({ props: { expressionMake: true } });
  const row = view.getByTestId("timeline-message");
  fireEvent.pointerEnter(row); fireEvent.mouseEnter(row);
  const edit = view.queryByTestId("toolbar-edit") ?? view.getByRole("button", { name: /수정|고치기|편집/ });
  await act(async () => { fireEvent.click(edit); });
  expect((view.container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(RAW);
});
it("표시가 없는 같은 글은 사람이 쓴 글이라 그대로 보여요", () => {
  expect(draw({ props: {} }).container.textContent).toContain("bounce");
});
