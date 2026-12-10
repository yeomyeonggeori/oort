// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember, WorkHost } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";

const api = vi.hoisted(() => ({ fetchWorkHosts: vi.fn() }));
// 이 맥의 두 상태(맥 앱 셸)와 서버의 기기 키 목록을 센다(#6739: 판정 때문에 새로 나가는 요청이 없다).
const reads = vi.hoisted(() => ({
  workHostStatus: vi.fn(),
  deviceKeyStatus: vi.fn(),
  listDeviceKeys: vi.fn(),
}));
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, ...api };
});
const shell = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    isDesktop: () => shell.desktop,
    desktopWorkHost: { ...actual.desktopWorkHost, status: () => reads.workHostStatus() },
    desktopDeviceKey: { ...actual.desktopDeviceKey, status: (...a: unknown[]) => reads.deviceKeyStatus(...a) },
  };
});
const signing = vi.hoisted(() => ({ required: null as boolean | null, calls: 0 }));
vi.mock("@momo/core/features/auth/deviceKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/auth/deviceKeys")>();
  return {
    ...actual,
    fetchHumanControlSignatureRequired: async () => {
      signing.calls += 1;
      return signing.required;
    },
    listDeviceKeys: (...a: unknown[]) => reads.listDeviceKeys(...a),
  };
});

import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { Composer } from "./Composer";
import { usePersonalCall } from "./usePersonalCall";
import { CALL_NEEDS_APP_KEY } from "@momo/core/features/auth/personalAgentCall";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// 줄의 문장은 사전에 있다(#6739). 한국어 언어 객체 아래에서 예전 한국어를 그대로 단정한다.
const koLocale = await koreanLocale();

// 웹의 막힘 문장에 그대로 들어 있는 한 줄(사전의 `CALL_NEEDS_APP_KEY`와 같은 글).
const CALL_NEEDS_APP_LINE = "데스크탑·폰에서 불러 주세요";

const ME = "00000000-0000-7000-8000-00000000000a";
const OTHER = "00000000-0000-7000-8000-00000000000b";
const FOLDER = "fld_0123456789abcdef0123";

function agent(handle: string, ownerId: string): RosterMember {
  return {
    id: `agent-${handle}`,
    workspaceId: "w",
    kind: "agent",
    status: "active",
    displayName: handle,
    handle,
    channelCount: 1,
    channelIds: ["c"],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    personalAgent: { label: handle, ownerId, ownerDisplayName: "x", harness: "claude", enabled: true, mentionable: true },
  } as unknown as RosterMember;
}

const MEMBERS = [agent("my-claude", ME), agent("their-claude", OTHER)];
let roster: RosterMember[] = MEMBERS;
const HOSTS: WorkHost[] = [
  {
    id: "h1",
    workspaceId: "w",
    scope: "member",
    ownerMemberId: ME,
    type: "app",
    displayName: "지후의 MacBook",
    capabilities: {},
    createdAtMs: 0,
    online: true,
    defaultFolderId: FOLDER,
  },
];

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;
beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  shell.desktop = true;
  signing.required = null;
  signing.calls = 0;
  roster = MEMBERS;
  api.fetchWorkHosts.mockReset().mockResolvedValue(HOSTS);
  reads.workHostStatus.mockReset().mockResolvedValue(null);
  reads.deviceKeyStatus.mockReset().mockResolvedValue(null);
  reads.listDeviceKeys.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
});

function session(): SessionContextValue {
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: ME, workspaceId: "w", kind: "human", displayName: "한지후", handle: "han" },
    },
    workspaceId: "w",
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
}

let controller: ReturnType<typeof usePersonalCall> | null = null;
const sends: Array<{ body: string; personalCall: unknown }> = [];

function Harness() {
  const directory = makeDirectory(roster);
  const personalCall = usePersonalCall({
    workspaceId: "w",
    channelId: "c",
    channelKind: "public",
    members: directory.members,
    selfId: ME,
    dmAgent: null,
  });
  controller = personalCall;
  return createElement(Composer, {
    workspaceId: "w",
    channelId: "c",
    directory,
    channels: [],
    channelLabel: "일반",
    recipient: "place",
    dmAgent: null,
    quote: null,
    onCancelQuote: () => undefined,
    onSend: (body, options) => {
      sends.push({ body, personalCall: options?.personalCall });
    },
    personalCall,
  });
}

async function mount(node: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    mountedRoot?.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(MemoryRouter, null, createElement(
          OpenAgentProfileContext.Provider,
          { value: () => undefined },
          createElement(SessionProvider, { value: session() }, createElement(LocaleProvider, { locale: koLocale, children: node }))
        ))
      )
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

async function type(root: HTMLElement, value: string) {
  const area = root.querySelector("textarea") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 읽기(셸 · 서버 값)가 끝나 줄이 다시 그려질 때까지. */
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function submit(root: HTMLElement) {
  const form = root.querySelector("form") as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  sends.length = 0;
});

describe("composer: calling my personal agent (#3653)", () => {
  it("my @mention shows 「내 맥 · <기기> · Claude Code」 above the input and carries the call on send", async () => {
    const root = await mount(createElement(Harness));
    expect(root.querySelector("[data-testid='composer-call-preview']")).toBeNull();
    await type(root, "@my-claude 빌드를 봐 줘");
    expect(root.querySelector("[data-testid='composer-call-destination']")?.textContent).toBe(
      "내 맥 · 지후의 MacBook · Claude Code"
    );
    await submit(root);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body).toBe("@my-claude 빌드를 봐 줘");
    expect(sends[0]!.personalCall).toMatchObject({ agent: { handle: "my-claude", harness: "claude" } });
  });

  it("my personal agent gets no 「이번만 바꾸기」 routing row: those values would not apply to a Mac harness", async () => {
    const root = await mount(createElement(Harness));
    await type(root, "@my-claude 빌드를 봐 줘");
    expect(root.querySelector("[data-testid='composer-routing']")).toBeNull();
    expect(root.querySelector("[data-testid='composer-routing-reserved']")).toBeNull();
  });

  it("a teammate's personal agent is just a message: no line, no call on send", async () => {
    const root = await mount(createElement(Harness));
    await type(root, "@their-claude 빌드를 봐 줘");
    expect(root.querySelector("[data-testid='composer-call-preview']")).toBeNull();
    await submit(root);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.personalCall).toBeUndefined();
  });

  it("a result that lands after the person changed rooms is not shown in the new room", async () => {
    const root = await mount(createElement(Harness));
    const call = { state: "message_only", reason: "no_signer", message: { key: CALL_NEEDS_APP_KEY } } as const;
    const spec = controller!.planFor("@my-claude 빌드")!;
    await act(async () => {
      spec.onResult({ message: { channelId: "other-room" } as never, call });
    });
    expect(root.querySelector("[data-testid='composer-call-notice']")).toBeNull();
    await act(async () => {
      spec.onResult({ message: { channelId: "c" } as never, call });
    });
    expect(root.querySelector("[data-testid='composer-call-notice']")).not.toBeNull();
  });

  it("a plain message calls nothing", async () => {
    const root = await mount(createElement(Harness));
    await type(root, "안녕하세요");
    await submit(root);
    expect(sends[0]!.personalCall).toBeUndefined();
  });

  it("in a browser the line is honest before sending: message only, call from the app", async () => {
    shell.desktop = false;
    const root = await mount(createElement(Harness));
    await type(root, "@my-claude 빌드를 봐 줘");
    expect(root.querySelector("[data-testid='composer-call-destination']")).toBeNull();
    expect(root.querySelector("[data-testid='composer-call-blocked']")?.textContent).toContain(CALL_NEEDS_APP_LINE);
    await submit(root);
    expect(sends[0]!.personalCall).toMatchObject({ signer: null });
  });
});

describe("composer: the line says the first step left (#6739)", () => {
  const NOT_REGISTERED = {
    sidecar: true,
    registered: null,
    running: false,
    heartbeat: null,
    adapters: [{ key: "claude", executable: "claude-agent-acp", found: true }],
    workFolder: "/tmp/w",
    displayNameSuggestion: "Mac",
  };
  const UNBOUND_KEY = { support: "ready", detail: null, publicKey: "PK", fingerprint: null, root: null, reuseWindowSeconds: 0, host: null };

  it("nobody with a personal agent: nothing is read — no host list, no shell, no key list, no flag", async () => {
    // 남의 에이전트를 부르는 글은 응답 라우팅 줄이 내 맥 목록을 읽는다(이 칸 밖의 일). 그래서 보통 글로 잰다.
    roster = [agent("their-claude", OTHER)];
    const root = await mount(createElement(Harness));
    await type(root, "안녕하세요");
    await settle();
    expect(api.fetchWorkHosts).not.toHaveBeenCalled();
    expect(reads.workHostStatus).not.toHaveBeenCalled();
    expect(reads.deviceKeyStatus).not.toHaveBeenCalled();
    expect(reads.listDeviceKeys).not.toHaveBeenCalled();
    expect(signing.calls).toBe(0);
  });

  it("with my personal agent on the Mac app: the shell is asked, the server's key list never is", async () => {
    const root = await mount(createElement(Harness));
    await type(root, "@my-claude 빌드를 봐 줘");
    await settle();
    // 양성 대조: 같은 세기가 이쪽에서는 센다.
    expect(api.fetchWorkHosts).toHaveBeenCalledTimes(1);
    expect(reads.workHostStatus).toHaveBeenCalled();
    expect(reads.deviceKeyStatus).toHaveBeenCalled();
    expect(signing.calls).toBe(1);
    expect(reads.listDeviceKeys).not.toHaveBeenCalled();
  });

  it("this Mac is not the signing device: that step, with the way to 설정 › 기기", async () => {
    signing.required = true;
    reads.deviceKeyStatus.mockResolvedValue(UNBOUND_KEY);
    const root = await mount(createElement(Harness));
    await type(root, "@my-claude 빌드를 봐 줘");
    await settle();
    const blocked = root.querySelector("[data-testid='composer-call-blocked']");
    expect(blocked?.getAttribute("data-call-step")).toBe("not_signing_device");
    expect(blocked?.textContent).toBe("이 맥이 이 워크스페이스의 지시 서명 기기로 등록돼 있지 않아요.");
    const link = root.querySelector<HTMLAnchorElement>("[data-testid='composer-call-settings']");
    expect(link?.getAttribute("href")).toBe("/settings?section=devices");
    expect(root.querySelector("[data-testid='composer-call-destination']")).toBeNull();
  });

  it("no Mac of mine is a host and this one is not registered: today's sentence, with the way to 설정 › 기기", async () => {
    api.fetchWorkHosts.mockResolvedValue([]);
    reads.workHostStatus.mockResolvedValue(NOT_REGISTERED);
    const root = await mount(createElement(Harness));
    await type(root, "@my-claude 빌드를 봐 줘");
    await settle();
    const blocked = root.querySelector("[data-testid='composer-call-blocked']");
    expect(blocked?.getAttribute("data-call-step")).toBe("host_not_registered");
    expect(blocked?.textContent).toContain("연결된 내 맥을 찾지 못했어요");
    expect(root.querySelector("[data-testid='composer-call-settings']")).not.toBeNull();
  });

  it("the server takes no signed calls: that step first, and no settings link (only an operator can change it)", async () => {
    signing.required = false;
    reads.deviceKeyStatus.mockResolvedValue(UNBOUND_KEY);
    const root = await mount(createElement(Harness));
    await type(root, "@my-claude 빌드를 봐 줘");
    await settle();
    const blocked = root.querySelector("[data-testid='composer-call-blocked']");
    expect(blocked?.getAttribute("data-call-step")).toBe("server_not_accepting");
    expect(blocked?.textContent).toBe("이 서버는 아직 내 맥으로 보내는 호출을 받지 않아요.");
    expect(root.querySelector("[data-testid='composer-call-settings']")).toBeNull();
  });
});
