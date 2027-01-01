// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import * as api from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { AgentIdentityCard } from "./AgentIdentityCard";
import { canEditAgentIdentity } from "@momo/core/features/agents/hubModel";
import { renameErrorCopy } from "./identityCardModel";

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, renameAgent: vi.fn() };
});

const ko = await koreanLocale();

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000301";

function agent(extra: Partial<RosterMember> = {}): RosterMember {
  return {
    id: AGENT, workspaceId: WS, kind: "agent", status: "active", displayName: "그록", handle: "grok",
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  };
}

const session: SessionContextValue = {
  session: {
    accessToken: "a", refreshToken: "r",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
beforeAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.mocked(api.renameAgent).mockReset();
});

function mount(member: RosterMember, canEdit: boolean, offline = false): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(rosterQueryKey(WS), [member]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            SessionProvider,
            { value: session },
            createElement(AgentIdentityCard, { agent: member, canEdit, offline, ownerName: "한지후" })
          ),
        })
      )
    );
  });
  return client;
}
const q = (id: string) => document.querySelector(`[data-testid='${id}']`) as HTMLElement | null;

describe("canEditAgentIdentity", () => {
  it("owner/admin 또는 그 에이전트의 소유자만, 사람만", () => {
    const a = { ownerHumanId: ME.toUpperCase() };
    expect(canEditAgentIdentity({ id: ME, kind: "human", role: "member" }, a)).toBe(true);
    expect(canEditAgentIdentity({ id: "x", kind: "human", role: "admin" }, a)).toBe(true);
    expect(canEditAgentIdentity({ id: "x", kind: "human", role: "owner" }, {})).toBe(true);
    expect(canEditAgentIdentity({ id: "x", kind: "human", role: "member" }, a)).toBe(false);
    expect(canEditAgentIdentity({ id: "x", kind: "human", role: "guest" }, {})).toBe(false);
    expect(canEditAgentIdentity({ id: ME, kind: "agent", role: "owner" }, a)).toBe(false);
  });

  it("개인 에이전트는 활성 비게스트 주인만 편집하고 비주인 관리자·팀원은 막는다 (#7815)", () => {
    const personal = { ownerHumanId: ME, classification: "personal" as const, classificationStatus: "classified" as const };
    expect(canEditAgentIdentity({ id: ME, kind: "human", role: "member" }, personal)).toBe(true);
    expect(canEditAgentIdentity({ id: "admin", kind: "human", role: "owner" }, personal)).toBe(false);
    expect(canEditAgentIdentity({ id: "admin", kind: "human", role: "admin" }, personal)).toBe(false);
    expect(canEditAgentIdentity({ id: "mate", kind: "human", role: "member" }, personal)).toBe(false);
    expect(canEditAgentIdentity({ id: ME, kind: "human", role: "guest" }, personal)).toBe(false);
    expect(canEditAgentIdentity({ id: ME, kind: "human", role: undefined }, personal)).toBe(false);
  });
});

describe("renameErrorCopy", () => {
  it("서버 상태를 해요체 한 문장으로 바꾼다", () => {
    expect(renameErrorCopy(new ApiError(409, "display name is already in use"))).toMatch(/다른 이름으로 적어 주세요\.$/);
    expect(renameErrorCopy(new ApiError(403, "forbidden"))).toMatch(/소유자나 관리자만/);
    expect(renameErrorCopy(new ApiError(400, "displayName is required"))).toMatch(/100자/);
    // 까닭을 모르는 실패는 화면이 「저장하지 못했어요 · 다시」로 말한다.
    expect(renameErrorCopy(new Error("boom"))).toBeNull();
    expect(renameErrorCopy(new ApiError(500, "boom"))).toBeNull();
  });
});

describe("AgentIdentityCard", () => {
  it("소유자·admin이 아니면 읽기 전용이다: 칸도 저장도 없다", () => {
    mount(agent({ tagline: "리뷰를 도와요" }), false);
    expect(q("agent-identity-name")?.textContent).toBe("그록");
    expect(q("agent-identity-tagline")?.textContent).toBe("리뷰를 도와요");
    expect(q("agent-identity-name-input")).toBeNull();
    expect(q("agent-identity-save")).toBeNull();
    expect(q("member-avatar")?.getAttribute("data-avatar-kind")).toBe("agent");
    expect(q("member-avatar")?.getAttribute("data-avatar-size")).toBe("lg");
  });

  it("비어 있는 소개·상태는 이유를 말하고, 만료된 상태 문구는 숨긴다", () => {
    mount(agent({ statusText: "휴가 중", statusExpiresAtMs: 1 }), false);
    expect(q("agent-identity-tagline")?.textContent).toBe("아직 소개가 없어요.");
    expect(q("agent-identity-status")?.textContent).toBe("설정된 상태 문구가 없어요.");
  });

  it("살아 있는 상태 문구는 만료 시각과 함께 보인다", () => {
    mount(agent({ statusText: "배포 중", statusExpiresAtMs: Date.now() + 3_600_000 }), false);
    expect(q("agent-identity-status")?.textContent).toContain("배포 중");
    expect(q("agent-identity-status")?.textContent).toContain("까지");
  });

  const lockedSave = () => q("agent-identity-save")?.getAttribute("aria-disabled") === "true";
  const type = (value: string) => act(() => void fireEvent.change(q("agent-identity-name-input") as HTMLElement, { target: { value } }));
  const press = (id: string) => act(() => void fireEvent.click(q(id) as HTMLElement));

  it("고칠 수 있는 사람에게는 칸이 열려 있고, 사진과 한 줄 소개는 보이기만 한다", () => {
    mount(agent({ tagline: "송장과 재고를 맞춰 봐요" }), true);
    expect((q("agent-identity-name-input") as HTMLInputElement).value).toBe("그록");
    expect(q("agent-identity-owner")?.textContent).toBe("한지후 님이 관리");
    expect(q("agent-identity-tagline")?.textContent).toBe("송장과 재고를 맞춰 봐요");
    expect(q("agent-identity-card")?.querySelectorAll("input, textarea")).toHaveLength(1);
    expect(q("agent-identity-card")?.querySelectorAll("button")).toHaveLength(1);
    expect(q("agent-identity-card")?.textContent).not.toContain("준비 중");
  });

  it("앞뒤 공백을 걷은 이름으로 한 번 저장하고, 명부가 바뀌고, 저장했다고 말한다", async () => {
    vi.mocked(api.renameAgent).mockResolvedValue({
      id: AGENT, workspaceId: WS, kind: "agent", displayName: "그록 봇", handle: "grok",
    });
    const client = mount(agent(), true);
    expect(lockedSave()).toBe(true);
    press("agent-identity-save");
    type("  그록 봇  ");
    expect(lockedSave()).toBe(false);
    press("agent-identity-save");
    await waitFor(() => expect(api.renameAgent).toHaveBeenCalledWith(WS, AGENT, "그록 봇"));
    await waitFor(() =>
      expect(client.getQueryData<RosterMember[]>(rosterQueryKey(WS))?.[0]?.displayName).toBe("그록 봇")
    );
    expect(api.renameAgent).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(q("agent-identity-saved")?.textContent).toBe("저장했어요"));
  });

  it("저장하지 못하면 쓰던 이름이 남고 「다시」가 같은 것을 보낸다", async () => {
    vi.mocked(api.renameAgent).mockRejectedValue(new ApiError(500, "boom"));
    mount(agent(), true);
    type("그록 봇");
    press("agent-identity-save");
    await waitFor(() => expect(q("agent-identity-error")?.textContent).toBe("저장하지 못했어요"));
    expect((q("agent-identity-name-input") as HTMLInputElement).value).toBe("그록 봇");
    press("agent-identity-error-retry");
    expect(document.activeElement).toBe(q("agent-identity-name-input"));
    await waitFor(() => expect(api.renameAgent).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.renameAgent).mock.calls[1]?.[2]).toBe("그록 봇");
  });

  it("저장하는 사이 칸이 바뀌어도 다음 저장이 막히지 않는다", async () => {
    let refuse: (error: unknown) => void = () => undefined;
    vi.mocked(api.renameAgent).mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
    mount(agent(), true);
    type("그록 봇");
    press("agent-identity-save");
    await waitFor(() => expect(api.renameAgent).toHaveBeenCalledTimes(1));
    expect((q("agent-identity-name-input") as HTMLInputElement).readOnly).toBe(true);
    type("그록 봇 둘");
    await act(async () => refuse(new ApiError(500, "boom")));
    vi.mocked(api.renameAgent).mockRejectedValue(new ApiError(500, "boom"));
    press("agent-identity-save");
    await waitFor(() => expect(api.renameAgent).toHaveBeenCalledTimes(2));
  });

  it("이름이 겹치면(409) 까닭을 말하고 「다시」를 내밀지 않는다", async () => {
    vi.mocked(api.renameAgent).mockRejectedValue(new ApiError(409, "display name is already in use"));
    mount(agent(), true);
    type("김인턴");
    press("agent-identity-save");
    await waitFor(() => expect(q("agent-identity-error")?.textContent).toMatch(/다른 이름으로 적어 주세요\./));
    expect(q("agent-identity-error-retry")).toBeNull();
    expect(q("agent-identity-name-input")?.getAttribute("aria-invalid")).toBe("true");
  });

  it("오프라인이면 칸과 저장이 쉰다", () => {
    mount(agent(), true, true);
    expect((q("agent-identity-name-input") as HTMLInputElement).disabled).toBe(true);
    expect(lockedSave()).toBe(true);
  });
});
