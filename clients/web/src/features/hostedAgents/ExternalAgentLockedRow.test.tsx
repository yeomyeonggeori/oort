// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import type { MembershipRole } from "@momo/core/lib/api";
import type { ExternalAgentStart } from "@momo/core/features/hostedAgents/entry";
import { ExternalAgentLockedRow, type LockedRowPlace } from "./ExternalAgentLockedRow";
import { useExternalAgentEntry, webExternalAgentEntry } from "./personalRegistration";

// #7109 (시안 E-6a · E-6a2 · E-6c · E-6f): 등록이 꺼진 공간의 입구. 멤버는 까닭만, 소유자 · 관리자는 같은 줄에
// 「켜는 자리로 가기」, 게스트에게는 줄이 서지 않는다. 그 밖에 꺼지는 때(빌드 · 오프라인)는 열린 입구 위에만 덮는다.

// 경계는 코어의 읽기 함수 하나다(폰과 같은 코어 함수 · 캐시 키, #7110). 답의 꼴 검사는 코어 몫이라, 여기서는 그 약속
// (참 · 거짓이면 그 값, 아니면 던짐)대로 흉내 낸다.
const reg = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  getMyPersonalExternalRegistration: (...args: unknown[]) => reg(...args) as Promise<boolean>,
}));
function registrationAnswer(answer: unknown): Promise<boolean> {
  if (answer instanceof Error) return Promise.reject(answer);
  const value = (answer as { canRegister?: unknown } | null)?.canRegister;
  return typeof value === "boolean" ? Promise.resolve(value) : Promise.reject(new Error("canRegister is not a boolean"));
}
const surface = vi.hoisted(() => ({ provided: true }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: () => surface.provided,
}));
const net = vi.hoisted(() => ({ offline: false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => net.offline }));
const viewer = vi.hoisted(() => ({ role: "member" as string | undefined }));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useDirectory: () => ({ directory: {} }),
  memberFor: () => (viewer.role === undefined ? undefined : { role: viewer.role }),
}));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-0000000000c1";
const session = {
  session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS } },
  workspaceId: WS,
} as unknown as SessionContextValue;

// 시안 E-6a · E-6a2 · E-6f의 문장(사전 ko-KR과 글자 그대로).
const R_OFF_M = "지금은 멤버가 개인용 외부 에이전트를 연결할 수 없어요. 워크스페이스 소유자나 관리자가 허용하면 연결할 수 있어요.";
const R_OFF_A = "멤버의 개인용 외부 에이전트 연결이 꺼져 있어요. 켜면 나와 다른 멤버가 각자 에이전트를 연결할 수 있어요.";
const GO = "연결 설정 열기";
const TEAM_HINT = "팀 모두가 부르는 연결은 지금처럼 AI 화면의 「외부 연결」에서 만들어요.";
const R_BUILD = "이 앱에서는 외부 에이전트를 초대할 수 없어요.";
const R_OFFLINE = "오프라인이라 지금은 연결을 시작할 수 없어요.";

let ko: AppLocale;
let host: HTMLElement | null = null;
let root: Root | null = null;

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  reg.mockReset();
  surface.provided = true;
  net.offline = false;
  viewer.role = "member";
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = root = null;
  document.body.innerHTML = "";
});

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function Where() {
  const location = useLocation();
  return createElement("output", { "data-testid": "where" }, location.pathname + location.search);
}

/** 입구 조각 대역: 훅이 「잠김」이면 줄을, 「열림」이면 표지를 세운다. */
function Entry({ start, place }: { start: ExternalAgentStart; place: LockedRowPlace }) {
  const entry = useExternalAgentEntry(start);
  if (entry.kind === "locked") return createElement(ExternalAgentLockedRow, { entry, place });
  if (entry.kind === "open") return createElement("span", { "data-testid": "entry-open" });
  return null;
}

function mount(start: ExternalAgentStart, place: LockedRowPlace = "me") {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          MemoryRouter,
          null,
          createElement(
            QueryClientProvider,
            { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
            createElement(SessionProvider, { value: session }, createElement(Entry, { start, place }), createElement(Where))
          )
        ),
      })
    )
  );
}

function serve(answer: unknown) {
  reg.mockImplementation(() => registrationAnswer(answer));
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const mention: ExternalAgentStart = { source: "mention", channelId: CH };
const channel: ExternalAgentStart = { source: "channel", channelId: CH };

describe("잠긴 입구 (E-6a · E-6a2)", () => {
  it("멤버: 까닭 문장만 서고 켜는 자리 단추 · 팀 안내는 없어요", async () => {
    serve({ canRegister: false });
    mount(mention);
    await waitFor(() => expect(q("external-agent-entry-locked")).not.toBeNull());
    expect(q("external-agent-entry-locked-reason")?.textContent).toBe(R_OFF_M);
    expect(q("external-agent-entry-settings")).toBeNull();
    expect(q("external-agent-entry-team-hint")).toBeNull();
    expect(q("external-agent-entry-locked")?.textContent).toContain("내 에이전트 연결");
  });

  it.each(["owner", "admin"] as const)("%s: 같은 줄에 「켜는 자리로 가기」, 누르면 공간 설정으로 가요", async (role) => {
    viewer.role = role;
    serve({ canRegister: false });
    mount(channel, "channel");
    await waitFor(() => expect(q("external-agent-entry-settings")).not.toBeNull());
    expect(q("external-agent-entry-locked-reason")?.textContent).toBe(R_OFF_A);
    expect(q("external-agent-entry-settings")?.textContent).toBe(GO);
    expect(q("external-agent-entry-team-hint")?.textContent).toBe(TEAM_HINT);
    expect(q("external-agent-entry-locked")?.textContent).toContain("바깥 에이전트 연결");
    // 켤 수 있는 사람에게 「소유자·관리자만 바꿔요」라고 하지 않는다(#8092).
    expect(document.querySelector("[data-permission-indicator]")).toBeNull();
    act(() => fireEvent.click(q("external-agent-entry-settings") as HTMLElement));
    expect(q("where")?.textContent).toBe("/settings?section=workspace");
  });

  it("등록이 켜져 있으면 잠기지 않고 열려요(양성 대조)", async () => {
    serve({ canRegister: true });
    mount(mention);
    await waitFor(() => expect(q("entry-open")).not.toBeNull());
    expect(q("external-agent-entry-locked")).toBeNull();
  });
});

describe("게스트 · 미정 (E-6c 「세우지 않음」)", () => {
  it("게스트에게는 줄이 서지 않고, 등록 값도 묻지 않아요", async () => {
    viewer.role = "guest";
    serve({ canRegister: true });
    mount(mention);
    await settle();
    expect(q("external-agent-entry-locked")).toBeNull();
    expect(q("entry-open")).toBeNull();
    expect(reg).not.toHaveBeenCalled();
  });

  it.each([
    ["403", Object.assign(new Error("forbidden"), { status: 403 })],
    ["꼴이 틀려 던진 답", { canRegister: "yes" }],
  ])("등록 값이 %s이면 떴다가 잠기는 줄 없이 아무것도 서지 않아요", async (_name, answer) => {
    serve(answer);
    mount(mention);
    await settle();
    expect(reg).toHaveBeenCalledWith(WS);
    expect(q("external-agent-entry-locked")).toBeNull();
    expect(q("entry-open")).toBeNull();
  });
});

describe("그 밖에 꺼지는 때 (E-6f)", () => {
  it("오프라인이면 열린 입구가 오프라인 까닭으로 잠겨요", async () => {
    net.offline = true;
    serve({ canRegister: true });
    mount(mention);
    await waitFor(() => expect(q("external-agent-entry-locked")).not.toBeNull());
    expect(q("external-agent-entry-locked-reason")?.textContent).toBe(R_OFFLINE);
    expect(q("external-agent-entry-settings")).toBeNull();
  });

  it("이 빌드 · 서버가 바깥 연결을 싣지 않으면 빌드 까닭으로 잠기고, 등록 값은 묻지 않아요", async () => {
    surface.provided = false;
    serve({ canRegister: true });
    mount(mention);
    await waitFor(() => expect(q("external-agent-entry-locked")).not.toBeNull());
    expect(q("external-agent-entry-locked-reason")?.textContent).toBe(R_BUILD);
    expect(reg).not.toHaveBeenCalled();
  });

  it("판정표: 게스트 · 역할 모름은 늘 입구 없음, 등록 꺼짐은 오프라인이어도 등록 까닭", () => {
    const base = { start: mention, provided: true, offline: false, registrationEnabled: true };
    for (const role of ["guest", undefined] as Array<MembershipRole | undefined>) {
      expect(webExternalAgentEntry({ ...base, role })).toEqual({ kind: "hidden" });
      expect(webExternalAgentEntry({ ...base, role, provided: false })).toEqual({ kind: "hidden" });
      expect(webExternalAgentEntry({ ...base, role, offline: true })).toEqual({ kind: "hidden" });
    }
    expect(webExternalAgentEntry({ ...base, role: "member", registrationEnabled: false, offline: true })).toEqual({
      kind: "locked",
      reasonKey: "hostedAgents.entry.disabledMember",
      actionKey: null,
    });
    expect(webExternalAgentEntry({ ...base, role: "admin", registrationEnabled: undefined })).toEqual({ kind: "hidden" });
  });
});
