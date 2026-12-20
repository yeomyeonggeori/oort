// @vitest-environment jsdom

import { fireEvent } from "@testing-library/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { readThemeFile } from "@momo/core/design/themeFile";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import { reloadAppearanceForTest } from "@/design/theme";
import { reloadUserThemesForTest } from "@/design/userThemes";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import type { Channel } from "@momo/core/lib/api";
import { THIS_SETTING_TEST_ID } from "./thisSettingIds";

// 「이 세팅 공유하기」(#6244, ADR-0186 C10-22 1 · C10-24 · C10-26): 창을 열고 · 받는 곳을 고르고 · 한마디를 적는 동안 서버 요청은 0건이다.
// 사람이 「보내기」를 눌러야 기존 길(첨부 올리기 → 완료 → REST send) 한 번으로 메시지 한 건이 간다. 취소하면 0건이다. 실패 뒤 다시
// 누르면 같은 메시지 id · 이미 올린 첨부를 다시 쓴다.

const calls: string[] = [];
const sent: { channelId: string; clientMsgId: string; body: string; attachmentIds?: string[] }[] = [];
const uploaded: string[] = [];
const sendIds: string[] = [];
let failSend = 0;
/** 완료 응답이 돌아오기 직전에 부르는 것(세션을 바꾸는 장면). */
let beforeCompleteAnswer: (() => void) | null = null;

const DEFAULT_CHANNELS: Channel[] = [
  { id: "ch-design", workspaceId: "ws", kind: "public", name: "디자인", muted: false, memberIds: ["me", "a", "b"] } as Channel,
];
let mockGroups: { channels: Channel[]; dms: Channel[] } = { channels: DEFAULT_CHANNELS, dms: [] };
let mockDirectory = makeDirectory([]);

vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: "me" } }, connStatus: "connected" }) }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useChannels: () => ({
    isPending: false,
    groups: mockGroups,
  }),
  useDirectory: () => ({ directory: mockDirectory }),
}));
vi.mock("@/features/attachments/uploadTransport", () => ({
  putAttachmentBytes: (_url: string, blob: Blob) => {
    calls.push("put");
    // jsdom의 Blob에는 `text()`가 없어 FileReader로 읽는다.
    const reader = new FileReader();
    reader.onload = () => uploaded.push(String(reader.result));
    reader.readAsText(blob);
    return { done: Promise.resolve({ ok: true }), abort: () => {} };
  },
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  createAttachmentUpload: async (_ws: string, _ch: string, file: { name: string; mime: string }) => {
    calls.push(`create:${file.name}:${file.mime}`);
    return { id: "att-1", status: "pending", uploadUrl: "https://upload.invalid/x" };
  },
  completeAttachmentUpload: async () => {
    calls.push("complete");
    beforeCompleteAnswer?.();
    return { id: "att-1", channelId: "ch-design", uploaderMemberId: "me", name: "x", mime: "application/json", size: 1, status: "complete", createdAtMs: 0 };
  },
  sendMessage: async (_ws: string, channelId: string, clientMsgId: string, body: string, options?: { attachmentIds?: string[] }) => {
    calls.push("send");
    sendIds.push(clientMsgId);
    if (failSend > 0) {
      failSend -= 1;
      throw new Error("offline");
    }
    sent.push({ channelId, clientMsgId, body, attachmentIds: options?.attachmentIds });
    return {};
  },
}));

const { ThisSettingCard } = await import("./ThisSettingCard");
const { ShareThisSettingDialog } = await import("./ShareThisSettingDialog");

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let korean: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  await import("./ThisSettingBody");
}, 60_000);
beforeEach(() => {
  localStorage.clear();
  reloadAppearanceForTest();
  reloadUserThemesForTest();
  calls.length = 0;
  sent.length = 0;
  uploaded.length = 0;
  sendIds.length = 0;
  failSend = 0;
  beforeCompleteAnswer = null;
  mockGroups = { channels: DEFAULT_CHANNELS, dms: [] };
  mockDirectory = makeDirectory([]);
});
afterEach(() => {
  resetCoreHost();
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function waitFor<T>(fn: () => T): Promise<T> {
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return await vi.waitFor(fn, { timeout: 15_000, interval: 10 });
  } finally {
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  }
}

const settleShare = () => act(async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
});
const q = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);

async function openShare() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(<LocaleProvider locale={korean}><ThisSettingCard /></LocaleProvider>));
  const share = await waitFor(() => {
    const found = q<HTMLButtonElement>(THIS_SETTING_TEST_ID.share);
    if (!found) throw new Error("no share");
    return found;
  });
  act(() => share.click());
  await waitFor(() => expect(q(THIS_SETTING_TEST_ID.shareDialog)).not.toBeNull());
}

describe("이 세팅 공유하기", { timeout: 60_000 }, () => {
  it("고르고 적는 동안 요청 0, 「보내기」에서만 첨부 하나 + 사람 메시지 하나", async () => {
    await openShare();
    expect(q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.disabled).toBe(true);
    act(() => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareTarget)?.click());
    fireEvent.change(q(THIS_SETTING_TEST_ID.shareWords)!, { target: { value: "요즘 쓰는 꾸미기예요." } });
    expect(calls).toEqual([]);

    await act(async () => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.click());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(calls).toEqual(["create:새벽하늘.oort-theme.json:application/json", "put", "complete", "send"]);
    expect(sent[0]).toMatchObject({ channelId: "ch-design", body: "요즘 쓰는 꾸미기예요.", attachmentIds: ["att-1"] });
    // 올린 것은 지금 모양을 내보낸 세팅 파일 한 장이다(받는 쪽이 같은 판정으로 읽는다).
    await waitFor(() => expect(uploaded).toHaveLength(1));
    expect(readThemeFile(uploaded[0]!).ok).toBe(true);
    await waitFor(() => expect(q(THIS_SETTING_TEST_ID.shareDialog)).toBeNull());
  });

  it("취소하면 요청 0, 보내기에 실패한 뒤 다시 누르면 같은 메시지 id로 한 번만 간다", async () => {
    await openShare();
    act(() => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareTarget)?.click());
    fireEvent.keyDown(q(THIS_SETTING_TEST_ID.shareDialog)!, { key: "Escape" });
    await waitFor(() => expect(q(THIS_SETTING_TEST_ID.shareDialog)).toBeNull());
    expect(calls).toEqual([]);

    await openShare();
    act(() => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareTarget)?.click());
    failSend = 1;
    await act(async () => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.click());
    await waitFor(() => expect(q(THIS_SETTING_TEST_ID.shareError)).not.toBeNull());
    await act(async () => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.click());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(calls.filter((call) => call.startsWith("create"))).toHaveLength(1);
    expect(calls.filter((call) => call === "send")).toHaveLength(2);
    expect(new Set(sendIds).size).toBe(1);
  });

  it("전송은 「보내기」 단추로만 가고, 검색으로 가려진 곳은 고른 채로 남지 않는다", async () => {
    await openShare();
    act(() => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareTarget)?.click());
    expect(q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.disabled).toBe(false);
    // 검색 칸 · 한마디 칸에서 폼을 제출해도(Enter) 요청 0이다.
    const form = q(THIS_SETTING_TEST_ID.shareSearch)!.closest("form");
    expect(form).not.toBeNull();
    await act(async () => fireEvent.submit(form!));
    await settleShare();
    expect(calls).toEqual([]);
    await act(async () => fireEvent.keyDown(q(THIS_SETTING_TEST_ID.shareWords)!, { key: "Enter" }));
    expect(calls).toEqual([]);
    // 고른 곳이 검색에 걸러지면 선택이 풀리고 보내기가 꺼진다(검색을 지워도 다시 고르기 전까지 꺼져 있다).
    fireEvent.change(q(THIS_SETTING_TEST_ID.shareSearch)!, { target: { value: "마케팅" } });
    expect(q(THIS_SETTING_TEST_ID.shareTarget)).toBeNull();
    expect(q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.disabled).toBe(true);
    await act(async () => fireEvent.submit(form!));
    fireEvent.change(q(THIS_SETTING_TEST_ID.shareSearch)!, { target: { value: "" } });
    expect(q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.disabled).toBe(true);
    expect(calls).toEqual([]);
  });

  it("시작한 세션이 끝났으면 다음 요청을 보내지 않고, 다시 보내면 새 세션에서 처음부터 간다", async () => {
    let member: { id: string; workspaceId: string } | null = { id: "me", workspaceId: "ws" };
    const port: SessionPort = {
      getAccessToken: () => (member ? "at" : null),
      getRefreshToken: () => (member ? "rt" : null),
      getPersistedSession: () => (member ? ({ refreshToken: "rt", realtimeWebSocketUrl: "", member } as never) : null),
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "http://oort.test", absoluteApiBase: () => "http://oort.test", buildMode: () => "test", session: port });
    await openShare();
    act(() => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareTarget)?.click());
    beforeCompleteAnswer = () => {
      member = { id: "other", workspaceId: "ws" };
    };
    await act(async () => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.click());
    await waitFor(() => expect(q(THIS_SETTING_TEST_ID.shareError)).not.toBeNull());
    expect(calls.filter((call) => call === "send")).toHaveLength(0);
    beforeCompleteAnswer = null;
    await act(async () => q<HTMLButtonElement>(THIS_SETTING_TEST_ID.shareSend)?.click());
    await waitFor(() => expect(sent).toHaveLength(1));
    // 앞 세션에서 올린 첨부를 쓰지 않고 새로 올린다.
    expect(calls.filter((call) => call.startsWith("create"))).toHaveLength(2);
  });

  it("언어를 바꾸면 메모이제이션된 채널 · DM 이름표와 검색 걸러내기가 새 언어로 즉시 다시 그려진다", async () => {
    mockGroups = {
      channels: [{ id: "ch-unnamed", workspaceId: "ws", kind: "public", muted: false, memberIds: ["me"] } as Channel],
      dms: [{ id: "dm-gone", workspaceId: "ws", kind: "dm", muted: false, memberIds: ["me", "gone-id"] } as Channel],
    };
    mockDirectory = makeDirectory([
      {
        id: "me",
        workspaceId: "ws",
        kind: "human",
        status: "active",
        displayName: "구민수",
        handle: "gu",
        channelCount: 2,
        channelIds: ["ch-unnamed", "dm-gone"],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
      },
    ]);
    let pref: "ko-KR" | "en-US" = "ko-KR";
    const switchable = await createAppLocale(
      {
        readPreference: () => pref,
        writePreference: (next) => {
          pref = next === "en-US" ? "en-US" : "ko-KR";
        },
        readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
      },
      { applyLang: () => {} }
    );
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() =>
      root?.render(
        <LocaleProvider locale={switchable}>
          <ShareThisSettingDialog open opener={null} name="새벽하늘" onClose={() => {}} onSent={() => {}} />
        </LocaleProvider>
      )
    );
    await waitFor(() => expect(q(THIS_SETTING_TEST_ID.shareDialog)).not.toBeNull());

    const targets = () => Array.from(document.querySelectorAll(`[data-testid="${THIS_SETTING_TEST_ID.shareTarget}"]`)).map((el) => el.textContent ?? "");
    expect(targets().some((text) => text.includes("#이름 없는 채널"))).toBe(true);
    expect(targets().some((text) => text.includes("나간 멤버"))).toBe(true);

    // 한국어 상태에서 영어 이름표로 검색하면 걸리지 않는다.
    fireEvent.change(q(THIS_SETTING_TEST_ID.shareSearch)!, { target: { value: "Former" } });
    expect(targets()).toEqual([]);

    // 언어를 영어로 바꾸면 같은 검색어로 메모이제이션된 목록이 즉시 갱신되어 「Former member」가 잡힌다.
    await act(async () => {
      await switchable.setPreference("en-US");
    });
    expect(targets().some((text) => text.includes("Former member"))).toBe(true);

    // 검색어를 비우면 두 이름표 모두 영어로 보이고 한국어가 남지 않는다.
    fireEvent.change(q(THIS_SETTING_TEST_ID.shareSearch)!, { target: { value: "" } });
    expect(targets().some((text) => text.includes("#Unnamed channel"))).toBe(true);
    expect(targets().some((text) => text.includes("Former member"))).toBe(true);
    expect(targets().join(" ")).not.toMatch(/[가-힣]/);
  });
});
