// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { personalExternalRegistrationQueryKey } from "@momo/core/features/hostedAgents/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MemberRegistrationSetting } from "./MemberRegistrationSetting";

// #7109 (ADR-0229 R87): 공간 설정의 「멤버의 개인 바깥 연결 등록」 스위치. 소유자 · 관리자만 보고(가방 403이면 카드 없음),
// 키가 없으면 꺼짐, 서버가 이 스위치를 아는 것이 확인된 뒤에만 선다. 바꾸면 불리언 하나를 PATCH하고 입구의 값을 다시 읽는다.

const request = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  settingsRequest: (...args: unknown[]) => request(...args) as Promise<unknown>,
}));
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

const viewer = vi.hoisted(() => ({ role: "admin" as string | undefined }));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useDirectory: () => ({ directory: {} }),
  memberFor: () => (viewer.role === undefined ? undefined : { role: viewer.role }),
}));

const WS = "00000000-0000-7000-8000-000000000001";
const session = {
  session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS } },
  workspaceId: WS,
} as unknown as SessionContextValue;
const BAG_PATH = `/v1/workspaces/${WS}/settings`;
const ME = "00000000-0000-7000-8000-000000000101";
const KEY = "member_personal_hosted_connections";

let ko: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  request.mockReset();
  reg.mockReset();
  viewer.role = "admin";
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

type Init = { method?: string; body?: string } | undefined;
function serve(o: { bag: unknown; reg: unknown; patch?: (body: Record<string, unknown>) => Promise<unknown> }) {
  request.mockImplementation((path: string, init?: Init) => {
    const answer = (value: unknown) => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
    if (init?.method === "PATCH") return (o.patch ?? (() => Promise.resolve({})))(JSON.parse(init.body ?? "{}"));
    if (path === BAG_PATH) return answer(o.bag);
    return Promise.reject(new Error(`unexpected ${path}`));
  });
  reg.mockImplementation(() => registrationAnswer(o.reg));
}

const calls = (path: string, method?: string) =>
  request.mock.calls.filter((call) => call[0] === path && (call[1] as Init)?.method === method);

async function mount(offline = false, seed?: (client: QueryClient) => void): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, { value: session }, createElement(MemberRegistrationSetting, { workspaceId: WS, offline }))
        ),
      })
    );
  });
  await flush();
  return host;
}

const card = (view: HTMLElement) => view.querySelector('[data-testid="workspace-member-registration-card"]');
const toggle = (view: HTMLElement) =>
  view.querySelector<HTMLButtonElement>('[data-testid="workspace-member-registration"]');
const checked = (view: HTMLElement) => toggle(view)?.getAttribute("aria-checked");

describe("멤버의 개인 바깥 연결 등록 스위치", () => {
  it("키가 없는 가방이면 꺼진 스위치가 서고, 이름은 사전의 문장이에요", async () => {
    serve({ bag: {}, reg: { canRegister: false } });
    const view = await mount();
    expect(card(view)).not.toBeNull();
    expect(checked(view)).toBe("false");
    expect(card(view)?.textContent).toContain("멤버가 개인용 외부 에이전트를 연결하도록 허용");
  });

  it("가방의 값이 참일 때만 켜짐, 불리언이 아닌 값은 꺼짐으로 그려요", async () => {
    serve({ bag: { [KEY]: true }, reg: { canRegister: true } });
    expect(checked(await mount())).toBe("true");
    act(() => root?.unmount());
    root = null;
    serve({ bag: { [KEY]: "true" }, reg: { canRegister: false } });
    expect(checked(await mount())).toBe("false");
  });

  it("가방이 403(멤버 · 게스트)이면 카드도, 멤버 읽기 물음도 없어요(음성 대조)", async () => {
    serve({ bag: new ApiError(403, "forbidden"), reg: { canRegister: false } });
    const view = await mount();
    expect(card(view)).toBeNull();
    expect(reg).not.toHaveBeenCalled();
  });

  it.each(["member", "guest", undefined])("명부의 역할이 %s이면 가방이 열려도(설치 운영자의 읽기 세션) 카드가 없어요(음성 대조)", async (role) => {
    viewer.role = role;
    serve({ bag: {}, reg: { canRegister: false } });
    const view = await mount();
    expect(card(view)).toBeNull();
    expect(reg).not.toHaveBeenCalled();
  });

  it("입구가 이미 캐시에 값을 채운 뒤에도, 역할이 멤버면 가방이 열려도 카드가 없어요", async () => {
    viewer.role = "member";
    serve({ bag: {}, reg: { canRegister: true } });
    const view = await mount(false, (client) =>
      client.setQueryData(personalExternalRegistrationQueryKey(WS, ME), true)
    );
    expect(card(view)).toBeNull();
    expect(reg).not.toHaveBeenCalled();
  });

  it("같은 캐시가 찬 상태의 관리자는 카드를 봐요(양성 대조)", async () => {
    serve({ bag: {}, reg: { canRegister: true } });
    const view = await mount(false, (client) =>
      client.setQueryData(personalExternalRegistrationQueryKey(WS, ME), true)
    );
    expect(card(view)).not.toBeNull();
  });

  it("소유자도 카드를 봐요(양성 대조)", async () => {
    viewer.role = "owner";
    serve({ bag: {}, reg: { canRegister: false } });
    expect(card(await mount())).not.toBeNull();
  });

  it("멤버 읽기 길이 없는 서버(404)에서는 카드를 세우지 않아요", async () => {
    serve({ bag: {}, reg: new ApiError(404, "not found") });
    const view = await mount();
    expect(card(view)).toBeNull();
    expect(reg).toHaveBeenCalledTimes(1);
  });

  it("켜면 불리언 하나만 PATCH하고, 입구가 읽는 값을 다시 읽어요", async () => {
    serve({ bag: {}, reg: { canRegister: false }, patch: (body) => Promise.resolve(body) });
    const view = await mount();
    act(() => fireEvent.click(toggle(view) as HTMLButtonElement));
    await flush();
    const patches = calls(BAG_PATH, "PATCH").map((call) => JSON.parse((call[1] as { body: string }).body));
    expect(patches).toEqual([{ [KEY]: true }]);
    expect(checked(view)).toBe("true");
    expect(reg.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("저장이 거절되면 까닭 한 줄이 서고 스위치는 저장된 값으로 돌아가요", async () => {
    serve({ bag: {}, reg: { canRegister: false }, patch: () => Promise.reject(new ApiError(500, "internal")) });
    const view = await mount();
    act(() => fireEvent.click(toggle(view) as HTMLButtonElement));
    await flush();
    expect(view.querySelector('[data-testid="workspace-member-registration-save-error"]')?.textContent).toBe(
      "설정을 저장하지 못했어요. 연결을 확인하고 다시 시도하세요."
    );
    expect(checked(view)).toBe("false");
  });

  it("오프라인이면 스위치가 잠기고 PATCH를 보내지 않아요", async () => {
    serve({ bag: {}, reg: { canRegister: false } });
    const view = await mount(true);
    expect(toggle(view)?.disabled).toBe(true);
    act(() => fireEvent.click(toggle(view) as HTMLButtonElement));
    await flush();
    expect(calls(BAG_PATH, "PATCH")).toHaveLength(0);
  });
});
