// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTeamMemoryGrant } from "@momo/core/features/memory/agentGrantsModel";
import type { MemoryNotice, MemorySettings } from "@momo/core/features/memory/model";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { loadMessageCatalog } from "@momo/core/i18n";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ShellNavProvider, type ShellNavValue } from "@/app/shellNav";
import { ConnectionContext } from "@/features/common/connectionContext";
import { viewWithoutRest } from "@momo/core/features/connection/screenState";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { MemorySettingsRoute } from "./MemorySettingsRoute";
import { MemorySettingsSection } from "./MemorySettingsSection";
import {
  ME,
  WS,
  byTestId,
  click,
  flush,
  mount,
  settings,
  unmount,
  waitUntil,
} from "./memoryTestKit";

// =============================================================================
// 팀 기억 허용 관리자 화면 (G1 · G2) 시험 (#7410).
//
// 수용기준 1~7:
//   AC1. 관리자 목록(G1): 이름·개인/팀·주인·실행 자리·모델·부를 수 있는 사람·스위치·안내
//   AC2. 확인 창(G2): 개인(서버 안)·서버 밖·팀 갈래, 확인 없이는 켜지지 않음, 끄기는 한 번에
//   AC3. 운영자 스위치 미활성 한 줄(읽기 전용, 스위치 없음)
//   AC4. 비관리자(멤버·게스트) 목록 입구 없음 + 직접 주소 진입 0건(역할 셋 시험) + 403/404 접기
//   AC5. 켬·끔 뒤 서버 값으로 다시 그림, 실패 시 원래대로 복귀 + 닫힌 까닭
//   AC6. 한 흐름 화면 시험: 허용 목록 → 켜기 → 서버 값 확인 → 회수 → 다시 켜기
//   AC7. 네 상태(불러오는 중·빈·오류·연결 없음), 키보드 초점, 영어 사전(한글 0)
// =============================================================================

const getMemorySettings = vi.hoisted(() => vi.fn());
const getMemoryNotice = vi.hoisted(() => vi.fn());
const listAgentTeamMemoryGrants = vi.hoisted(() => vi.fn());
const grantAgentTeamMemory = vi.hoisted(() => vi.fn());
const revokeAgentTeamMemory = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/memory/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/api")>();
  return {
    ...actual,
    getMemorySettings: (...a: unknown[]) => getMemorySettings(...a) as unknown,
    getMemoryNotice: (...a: unknown[]) => getMemoryNotice(...a) as unknown,
  };
});

vi.mock("@momo/core/features/memory/agentGrantsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/agentGrantsApi")>();
  return {
    ...actual,
    listAgentTeamMemoryGrants: (...a: unknown[]) => listAgentTeamMemoryGrants(...a) as unknown,
    grantAgentTeamMemory: (...a: unknown[]) => grantAgentTeamMemory(...a) as unknown,
    revokeAgentTeamMemory: (...a: unknown[]) => revokeAgentTeamMemory(...a) as unknown,
  };
});

const OWNER_A = "00000000-0000-7000-8000-000000000901";
const OWNER_B = "00000000-0000-7000-8000-000000000902";
const AGENT_TEAM_ID = "00000000-0000-7000-8000-000000000911";
const AGENT_PERSONAL_ID = "00000000-0000-7000-8000-000000000912";
const AGENT_LOCAL_ID = "00000000-0000-7000-8000-000000000913";
const AGENT_EXT_ID = "00000000-0000-7000-8000-000000000914";

function defaultNotice(): MemoryNotice {
  return {
    enabled: true,
    paused: false,
    sending: true,
    resetEpoch: 0,
    summary: {
      configured: true,
      provider: { name: "OpenAI", host: "api.openai.com" },
      modelId: "gpt-5.4-mini",
    },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"],
    neverSends: ["human_direct_messages"],
  };
}

function makeGrant(overrides: Partial<AgentTeamMemoryGrant> = {}): AgentTeamMemoryGrant {
  return {
    agentId: AGENT_TEAM_ID,
    handle: "doc-helper",
    displayName: "문서 정리 도우미",
    status: "active",
    classification: "team",
    classificationStatus: "classified",
    owner: { id: ME, displayName: "한지후" },
    invocationScope: "workspace",
    callableBy: "teammates",
    executionPlace: "same_server",
    authLocation: "server_vault",
    modelLicenseOwner: "team",
    grantState: "not_granted",
    adminGranted: false,
    ownerOptedOut: false,
    canReadTeamMemory: false,
    ...overrides,
  };
}

function sampleAgents(): AgentTeamMemoryGrant[] {
  return [
    makeGrant(),
    makeGrant({
      agentId: AGENT_PERSONAL_ID,
      handle: "personal-note",
      displayName: "개인 요약 봇",
      classification: "personal",
      owner: { id: OWNER_A, displayName: "박서연" },
      invocationScope: "owner_only",
      callableBy: "owner_only",
      executionPlace: "shared_runner",
      authLocation: "server_vault",
      modelLicenseOwner: "owner",
      grantState: "not_granted",
      adminGranted: false,
      canReadTeamMemory: false,
    }),
    makeGrant({
      agentId: AGENT_LOCAL_ID,
      handle: "local-helper",
      displayName: "기기 보조 봇",
      classification: "personal",
      owner: { id: OWNER_B, displayName: "최민재" },
      invocationScope: "owner_only",
      callableBy: "owner_only",
      executionPlace: "local_machine",
      authLocation: "local_device",
      modelLicenseOwner: "owner",
      grantState: "owner_opted_out",
      adminGranted: true,
      grantedByMemberId: ME,
      ownerOptedOut: true,
      canReadTeamMemory: false,
    }),
    makeGrant({
      agentId: AGENT_EXT_ID,
      handle: "ext-analyst",
      displayName: "외부 분석 봇",
      classification: undefined,
      classificationStatus: "pending",
      owner: undefined,
      invocationScope: "workspace",
      callableBy: "teammates",
      executionPlace: "external_connection",
      authLocation: "external_provider",
      modelLicenseOwner: "external_runtime",
      grantState: "revoked",
      adminGranted: false,
      revokedByMemberId: ME,
      canReadTeamMemory: false,
    }),
  ];
}

let ko: AppLocale;
let en: AppLocale;
let routeRoot: Root | null = null;
let routeHost: HTMLElement | null = null;

beforeAll(async () => {
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: loadMessageCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  getMemorySettings.mockReset();
  getMemoryNotice.mockReset();
  listAgentTeamMemoryGrants.mockReset();
  grantAgentTeamMemory.mockReset();
  revokeAgentTeamMemory.mockReset();

  getMemorySettings.mockResolvedValue(
    settings({
      operatorSwitches: { readToolsEnabled: false, offServerDeliveryEnabled: false },
    })
  );
  getMemoryNotice.mockResolvedValue(defaultNotice());
  listAgentTeamMemoryGrants.mockResolvedValue(sampleAgents());
});

function unmountRoute(): void {
  if (routeRoot) act(() => routeRoot?.unmount());
  routeRoot = null;
  routeHost?.remove();
  routeHost = null;
}

afterEach(() => {
  unmount();
  unmountRoute();
  window.location.hash = "";
});

async function renderSection(
  options: {
    role?: RosterMember["role"];
    offline?: boolean;
    locale?: AppLocale;
  } = {}
) {
  const view = mount(
    <LocaleProvider locale={options.locale ?? ko}>
      <MemorySettingsSection workspaceId={WS} offline={options.offline === true} />
    </LocaleProvider>,
    { role: options.role ?? "admin" }
  );
  await waitUntil(() => byTestId(view.host, "memory-page") !== null, "memory-page mounted");
  for (let i = 0; i < 6; i += 1) await flush();
  return view;
}

function mountSettingsRoute(options: {
  role: RosterMember["role"];
  initialHash: string;
  offline?: boolean;
  locale?: AppLocale;
}) {
  window.location.hash = options.initialHash;
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const selfMember: RosterMember = {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role: options.role,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
  client.setQueryData(["roster", WS], [selfMember]);

  const session: SessionContextValue = {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: ME,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: options.offline ? "disconnected" : "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
  const nav: ShellNavValue = {
    isMobile: false,
    drawerOpen: false,
    openDrawer: () => undefined,
    closeDrawer: () => undefined,
  };

  routeHost = document.createElement("div");
  document.body.append(routeHost);
  routeRoot = createRoot(routeHost);
  const tree = (
    <LocaleProvider locale={options.locale ?? ko}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <ConnectionContext.Provider
            value={{
              view: viewWithoutRest("connected", !options.offline, Date.now()),
              recovered: false,
              reconnectNow: () => undefined,
            }}
          >
            <ShellNavProvider value={nav}>
              <HashRouter>
                <Routes>
                  <Route path="/memory/settings" element={<MemorySettingsRoute />} />
                </Routes>
              </HashRouter>
            </ShellNavProvider>
          </ConnectionContext.Provider>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
  act(() => routeRoot?.render(tree));
  return { host: routeHost, client };
}

async function waitForRoute(
  predicate: () => boolean,
  label: string,
  timeoutMs = 4000
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitForRoute timed out: ${label}`);
    if (routeRoot === null) throw new Error(`waitForRoute aborted, unmounted: ${label}`);
    await flush();
  }
}

function getSwitch(scope: ParentNode, handle: string): HTMLButtonElement {
  const el = byTestId<HTMLButtonElement>(scope, `memory-agent-grant-switch-${handle}`);
  if (!el) throw new Error(`missing switch for ${handle}`);
  return el;
}

describe("AC1 · 관리자 목록(G1): 에이전트 정보와 안내 문장", () => {
  it("에이전트마다 이름·개인/팀·주인·실행 자리·모델·부를 수 있는 사람·상태·스위치와 안내 세 줄을 보여 준다", async () => {
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");

    const section = byTestId(host, "memory-agent-grants");
    expect(section).not.toBeNull();
    const facts = byTestId(host, "memory-agent-grants-facts")?.textContent ?? "";
    expect(facts).toContain("끄면 에이전트는 팀 기억을 전혀 받지 않아요.");
    expect(facts).toContain("1:1 대화에서도 부른 사람의 개인 기억을 받지 않아요.");
    expect(facts).toContain("기억 항목과 요약만 읽어요. 근거가 된 메시지 원문은 채널에서 허용한 범위까지만 읽어요.");
    expect(facts).toContain("에이전트 소유자는 자기 에이전트의 팀 기억을 따로 끌 수 있어요.");

    // 팀 에이전트 (서버 안)
    const teamRow = byTestId(host, "memory-agent-grant-row-doc-helper");
    expect(teamRow?.textContent).toContain("문서 정리 도우미");
    expect(teamRow?.textContent).toContain("@doc-helper");
    expect(byTestId(host, "memory-agent-grant-kind-doc-helper")?.textContent).toBe("팀용");
    const teamMeta = byTestId(host, "memory-agent-grant-meta-doc-helper")?.textContent ?? "";
    expect(teamMeta).toContain("관리하는 사람");
    expect(teamMeta).toContain("한지후 님");
    expect(teamMeta).toContain("oort 서버 안");
    expect(teamMeta).toContain("팀");
    expect(teamMeta).toContain("팀원 누구나");
    expect(byTestId(host, "memory-agent-grant-status-doc-helper")?.textContent).toBe(
      "아직 허용하지 않았어요"
    );
    expect(getSwitch(host, "doc-helper").getAttribute("aria-checked")).toBe("false");

    // 개인 에이전트 (공용 서버 → oort 서버 안)
    expect(byTestId(host, "memory-agent-grant-kind-personal-note")?.textContent).toBe("개인용");
    const personalMeta = byTestId(host, "memory-agent-grant-meta-personal-note")?.textContent ?? "";
    expect(personalMeta).toContain("에이전트 소유자");
    expect(personalMeta).toContain("박서연 님");
    expect(personalMeta).toContain("oort 서버 안");
    expect(personalMeta).toContain("누구의 권한으로 AI를 쓰나요?");
    expect(personalMeta).toContain("박서연 님만");

    // 소유자 컴퓨터 + 소유자가 끔 (관리자 스위치는 켜진 상태 유지)
    const localMeta = byTestId(host, "memory-agent-grant-meta-local-helper")?.textContent ?? "";
    expect(localMeta).toContain("에이전트 소유자의 컴퓨터");
    expect(byTestId(host, "memory-agent-grant-opted-out-local-helper")?.textContent).toBe(
      "에이전트 소유자가 끔"
    );
    expect(byTestId(host, "memory-agent-grant-status-local-helper")?.textContent).toContain(
      "에이전트 소유자가 꺼서 지금은 팀 기억을 받지 않아요."
    );
    expect(getSwitch(host, "local-helper").getAttribute("aria-checked")).toBe("true");

    // 외부 서비스 + 분류 미확정(지어내지 않음) + 허용 취소
    expect(byTestId(host, "memory-agent-grant-kind-ext-analyst")?.textContent).toBe(
      "개인용인지 팀용인지 미확인"
    );
    const extMeta = byTestId(host, "memory-agent-grant-meta-ext-analyst")?.textContent ?? "";
    expect(extMeta).toContain("지정 안 됨");
    expect(extMeta).toContain("에이전트를 실행하는 외부 서비스");
    expect(byTestId(host, "memory-agent-grant-status-ext-analyst")?.textContent).toBe(
      "한지후 님이 허용을 취소했어요"
    );
  });
});

describe("AC2 · 확인 창(G2): 개인 · 서버 밖 · 팀 갈래와 확인 없는 차단", () => {
  it("개인 에이전트(서버 안) 켜기는 확인 창에 「팀원도 부를 수 있게 바꾸면」과 주인 미전달 안내를 보이고, 취소 시 API를 부르지 않는다", async () => {
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");

    const sw = getSwitch(host, "personal-note");
    sw.focus();
    click(sw);
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null,
      "confirm dialog open"
    );

    // 확인 전에는 API를 부르지 않는다.
    expect(grantAgentTeamMemory).not.toHaveBeenCalled();

    const dialog = byTestId(document.body, "memory-agent-grant-confirm-dialog")!;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(document.activeElement).toBe(byTestId(dialog, "memory-agent-grant-confirm-cancel"));
    expect(dialog.textContent).toContain("개인 요약 봇에게 팀 기억 읽기를 허용할까요?");
    const personalNotice = byTestId(dialog, "memory-agent-grant-confirm-personal-notice")?.textContent ?? "";
    expect(personalNotice).toContain("팀원도 부를 수 있게 바꾸면");
    expect(personalNotice).not.toContain("팀원 호출");
    expect(personalNotice).toContain("에이전트 소유자가 볼 수 없는 채널의 기억도 답에 쓰일 수 있어요.");
    expect(personalNotice).toContain("그 내용은 소유자에게 전달되지 않아요.");
    expect(byTestId(dialog, "memory-agent-grant-confirm-off-footer")?.textContent).toContain(
      "1:1 대화에서도 부른 사람의 개인 기억을 받지 않아요."
    );

    click(byTestId(dialog, "memory-agent-grant-confirm-cancel"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") === null,
      "dialog closed"
    );
    expect(grantAgentTeamMemory).not.toHaveBeenCalled();
    expect(getSwitch(host, "personal-note").getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(sw);
  });

  it("서버 밖 에이전트 켜기는 팀 기억을 보내는 곳과 AI 권한, 운영자 외부 전송 미활성 안내를 보여 준다", async () => {
    listAgentTeamMemoryGrants.mockResolvedValue([
      makeGrant({
        agentId: AGENT_LOCAL_ID,
        handle: "local-helper",
        displayName: "기기 보조 봇",
        classification: "personal",
        owner: { id: OWNER_B, displayName: "최민재" },
        invocationScope: "owner_only",
        callableBy: "owner_only",
        executionPlace: "local_machine",
        authLocation: "local_device",
        modelLicenseOwner: "owner",
        grantState: "not_granted",
        adminGranted: false,
        ownerOptedOut: false,
      }),
    ]);

    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");

    click(getSwitch(host, "local-helper"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null,
      "outside confirm dialog"
    );

    const dialog = byTestId(document.body, "memory-agent-grant-confirm-dialog")!;
    const details = byTestId(dialog, "memory-agent-grant-confirm-details")?.textContent ?? "";
    expect(details).toContain("팀 기억을 보내는 곳");
    expect(details).toContain("최민재 님의 컴퓨터");
    expect(details).toContain("누구의 권한으로 AI를 쓰나요?");
    expect(details).toContain("에이전트 소유자");
    const dialogText = dialog.textContent ?? "";
    expect(dialogText).toContain(
      "이 에이전트는 최민재 님의 컴퓨터에서 실행돼요. 지금은 허용해도 이 컴퓨터로 팀 기억을 보낼 수 없어요."
    );
    expect(dialogText).not.toContain("아래에 표시된 곳으로");
    expect(dialogText).not.toContain("아래 자리와 모델로");

    const outsideNotice = byTestId(dialog, "memory-agent-grant-confirm-outside-notice")?.textContent ?? "";
    expect(outsideNotice).toContain("나중에 전송이 가능해져도 에이전트 소유자가 직접 부를 때만 보내요.");
    expect(outsideNotice).not.toContain("서버 운영자가 외부 전송을 꺼 둔 상태예요.");
    expect(byTestId(dialog, "memory-agent-grant-confirm-personal-notice")).toBeNull();
  });

  it.each([
    {
      name: "개인 + 외부 연결(개인 확정)",
      overrides: {
        classification: "personal",
        classificationStatus: "classified",
        owner: { id: OWNER_B, displayName: "최민재" },
      } as Partial<AgentTeamMemoryGrant>,
      expected:
        "에이전트 소유자가 직접 부를 때만 팀 기억을 외부로 보내요. 다른 팀원이 부르면 보내지 않아요.",
    },
    {
      name: "팀 + 외부 연결(팀 확정)",
      overrides: {
        classification: "team",
        classificationStatus: "classified",
        owner: undefined,
      } as Partial<AgentTeamMemoryGrant>,
      expected:
        "팀용 에이전트에는 개인 소유자가 없어요. 채널에서 누가 불러도 그 사람이 볼 수 있는 팀 기억만 외부로 보내요.",
    },
    {
      name: "개인용·팀용 미확인 + 외부 연결",
      overrides: {
        classification: undefined,
        classificationStatus: "pending",
        owner: { id: OWNER_B, displayName: "최민재" },
      } as Partial<AgentTeamMemoryGrant>,
      expected:
        "아직 개인용인지 팀용인지 확인되지 않았어요. 확인될 때까지 팀 기억을 외부로 보내지 않아요.",
    },
  ])("외부 연결 켜기 확인 문장: $name", async ({ overrides, expected }) => {
    listAgentTeamMemoryGrants.mockResolvedValue([
      makeGrant({
        agentId: AGENT_EXT_ID,
        handle: "ext-helper",
        displayName: "외부 보조 봇",
        executionPlace: "external_connection",
        authLocation: "external_provider",
        modelLicenseOwner: "external_runtime",
        grantState: "not_granted",
        adminGranted: false,
        ownerOptedOut: false,
        ...overrides,
      }),
    ]);
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");
    click(getSwitch(host, "ext-helper"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null,
      "outside confirm dialog"
    );
    const dialog = byTestId(document.body, "memory-agent-grant-confirm-dialog")!;
    const notice = byTestId(dialog, "memory-agent-grant-confirm-outside-notice")?.textContent ?? "";
    expect(notice).toContain(expected);
    expect(dialog.textContent ?? "").toContain("아래에 표시된 곳으로");
  });

  it("팀 에이전트(서버 안) 켜기는 가운데 개인/외부 안내 상자 없이 상세와 꺼짐 안내만 보여 준다", async () => {
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");

    click(getSwitch(host, "doc-helper"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null,
      "team confirm dialog"
    );
    const dialog = byTestId(document.body, "memory-agent-grant-confirm-dialog")!;
    expect(byTestId(dialog, "memory-agent-grant-confirm-personal-notice")).toBeNull();
    expect(byTestId(dialog, "memory-agent-grant-confirm-outside-notice")).toBeNull();
    expect(byTestId(dialog, "memory-agent-grant-confirm-off-footer")).not.toBeNull();
  });

  it("허용 요청 진행 중에는 확인 단추가 busy 상태로 유지되고 취소 단추는 native disabled 없이 초점을 유지한다", async () => {
    const deferred: {
      resolve?: (v: { grant: AgentTeamMemoryGrant; changed: boolean }) => void;
    } = {};
    grantAgentTeamMemory.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");

    click(getSwitch(host, "doc-helper"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-submit")?.getAttribute("data-armed") === "true",
      "confirm open"
    );

    const submit = byTestId<HTMLButtonElement>(document.body, "memory-agent-grant-confirm-submit")!;
    const cancel = byTestId<HTMLButtonElement>(document.body, "memory-agent-grant-confirm-cancel")!;
    click(submit);
    await waitUntil(() => submit.getAttribute("aria-busy") === "true", "busy set");

    expect(submit.classList.contains("opacity-50")).toBe(false);
    expect(submit.querySelector("svg")).not.toBeNull();
    expect(cancel.disabled).toBe(false);
    expect(cancel.getAttribute("aria-disabled")).toBe("true");

    deferred.resolve?.({
      grant: makeGrant({ grantState: "granted", adminGranted: true, canReadTeamMemory: true }),
      changed: true,
    });
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") === null,
      "dialog closed after resolve"
    );
  });
});

describe("AC3 · 운영자 스위치 안내 한 줄(읽기 전용)", () => {
  it("두 스위치가 모두 꺼졌거나 한쪽만 꺼졌을 때 각각 안내 한 줄이 보이고 바꿀 스위치는 없다", async () => {
    const cases: Array<{
      switches: MemorySettings["operatorSwitches"];
      expectedSubstring: string | null;
    }> = [
      {
        switches: { readToolsEnabled: false, offServerDeliveryEnabled: false },
        expectedSubstring: "서버 운영자가 기억을 따로 읽는 도구와 외부 전송을 꺼 뒀어요.",
      },
      {
        switches: { readToolsEnabled: false, offServerDeliveryEnabled: true },
        expectedSubstring: "서버 운영자가 기억을 따로 읽는 도구를 꺼 뒀어요.",
      },
      {
        switches: { readToolsEnabled: true, offServerDeliveryEnabled: false },
        expectedSubstring: "서버 운영자가 외부 전송을 꺼 뒀어요.",
      },
      {
        switches: { readToolsEnabled: true, offServerDeliveryEnabled: true },
        expectedSubstring: null,
      },
      {
        switches: undefined,
        expectedSubstring: null,
      },
    ];

    for (const c of cases) {
      unmount();
      getMemorySettings.mockResolvedValue(
        settings(c.switches ? { operatorSwitches: c.switches } : {})
      );
      const { host } = await renderSection({ role: "admin" });
      await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");
      const band = byTestId(host, "memory-agent-grants-operator-band");
      if (c.expectedSubstring === null) {
        expect(band).toBeNull();
      } else {
        expect(band?.textContent).toContain(c.expectedSubstring);
        expect(band?.querySelector("button")).toBeNull();
        expect(band?.querySelector('[role="switch"]')).toBeNull();
      }
    }
  });
});

describe("AC4 · 비관리자 숨김 · 직접 주소 진입 0건(역할 셋 시험) · 403/404 접기", () => {
  it("관리자 · 멤버 · 게스트가 직접 주소(#/memory/settings#agent-grants)로 가도 관리자에게만 보이고 비관리자는 내용 0건 · 요청 0회다", async () => {
    // 1. 양성 대조: 관리자
    const adminView = mountSettingsRoute({
      role: "admin",
      initialHash: "#/memory/settings#agent-grants",
    });
    await waitForRoute(
      () => byTestId(adminView.host, "memory-agent-grants-list") !== null,
      "admin sees grant list"
    );
    expect(adminView.host.querySelectorAll('[data-testid^="memory-agent-grant-row-"]').length).toBe(4);
    expect(listAgentTeamMemoryGrants).toHaveBeenCalledTimes(1);

    // 2. 음성 대조: 일반 멤버
    unmountRoute();
    listAgentTeamMemoryGrants.mockClear();

    const memberView = mountSettingsRoute({
      role: "member",
      initialHash: "#/memory/settings#agent-grants",
    });
    await waitForRoute(() => byTestId(memberView.host, "memory-page") !== null, "member settings page");
    for (let i = 0; i < 6; i += 1) await flush();
    expect(byTestId(memberView.host, "memory-agent-grants")).toBeNull();
    expect(memberView.host.querySelectorAll('[data-testid^="memory-agent-grant-row-"]').length).toBe(0);
    expect(listAgentTeamMemoryGrants).not.toHaveBeenCalled();

    // 3. 음성 대조: 게스트
    unmountRoute();
    listAgentTeamMemoryGrants.mockClear();

    const guestView = mountSettingsRoute({
      role: "guest",
      initialHash: "#/memory/settings#agent-grants",
    });
    await waitForRoute(() => byTestId(guestView.host, "memory-page") !== null, "guest settings page");
    for (let i = 0; i < 6; i += 1) await flush();
    expect(byTestId(guestView.host, "memory-agent-grants")).toBeNull();
    expect(guestView.host.querySelectorAll('[data-testid^="memory-agent-grant-row-"]').length).toBe(0);
    expect(listAgentTeamMemoryGrants).not.toHaveBeenCalled();
  });

  it("낡은 관리자 역할로 서버가 403을 주거나 옛 서버가 404를 주면 구획이 조용히 사라진다", async () => {
    for (const status of [403, 404, 405, 501]) {
      unmount();
      listAgentTeamMemoryGrants.mockRejectedValueOnce(new ApiError(status, "nope"));
      const { host } = await renderSection({ role: "admin" });
      await waitUntil(() => byTestId(host, "memory-agent-grants") === null, `hidden on ${status}`);
      expect(byTestId(host, "memory-agent-grants")).toBeNull();
      expect(host.querySelectorAll('[data-testid^="memory-agent-grant-row-"]').length).toBe(0);
    }
  });
});

describe("AC5 · 실패 시 스위치 복귀와 닫힌 까닭", () => {
  it("허용 실패 시 확인 창 안에서 어느 에이전트를 못 했는지와 까닭이 보이고 스위치는 꺼짐을 유지하며, 403과 404는 같은 문장을 쓴다", async () => {
    const messages: string[] = [];
    for (const status of [403, 404]) {
      unmount();
      listAgentTeamMemoryGrants.mockResolvedValue([makeGrant()]);
      grantAgentTeamMemory.mockRejectedValueOnce(new ApiError(status, `raw-${status}`));
      const { host } = await renderSection({ role: "admin" });
      await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "list ready");

      click(getSwitch(host, "doc-helper"));
      await waitUntil(
        () => byTestId(document.body, "memory-agent-grant-confirm-submit")?.getAttribute("data-armed") === "true",
        "confirm button"
      );
      click(byTestId(document.body, "memory-agent-grant-confirm-submit"));
      const dialog = (): ParentNode =>
        byTestId(document.body, "memory-agent-grant-confirm-dialog") ?? document.createElement("div");
      await waitUntil(
        () => byTestId(dialog(), "memory-agent-grants-write-error") !== null,
        "write error shown in the dialog"
      );

      const errText = byTestId(dialog(), "memory-agent-grants-write-error")?.textContent ?? "";
      expect(errText).not.toContain(`raw-${status}`);
      expect(errText).toContain("문서 정리 도우미");
      expect(errText).toContain("허용하지 못했어요.");
      expect(byTestId(host, "memory-agent-grants-write-error")).toBeNull();
      expect(getSwitch(host, "doc-helper").getAttribute("aria-checked")).toBe("false");
      messages.push(errText);
    }
    expect(messages[0]).toBe(messages[1]);
  });

  it("회수 실패 시 마지막 줄에서도 그 줄 곁에 까닭이 보이고(에이전트 이름 포함) 스위치는 켜짐을 유지한다", async () => {
    listAgentTeamMemoryGrants.mockResolvedValue([
      makeGrant({ agentId: AGENT_PERSONAL_ID, handle: "first-row", displayName: "첫 줄 봇" }),
      makeGrant({ agentId: AGENT_LOCAL_ID, handle: "mid-row", displayName: "가운데 봇" }),
      makeGrant({
        grantState: "granted",
        adminGranted: true,
        canReadTeamMemory: true,
      }),
    ]);
    revokeAgentTeamMemory.mockRejectedValueOnce(new ApiError(500, "internal-stack"));

    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "list ready");

    const lastRow = byTestId(host, "memory-agent-grant-row-doc-helper")!;
    click(getSwitch(host, "doc-helper"));
    await waitUntil(
      () => byTestId(lastRow, "memory-agent-grants-write-error") !== null,
      "revoke error shown beside the pressed row"
    );
    const errText = byTestId(lastRow, "memory-agent-grants-write-error")?.textContent ?? "";
    expect(errText).toContain("문서 정리 도우미");
    expect(errText).toContain("취소하지 못했어요.");
    expect(errText).not.toContain("internal-stack");
    expect(byTestId(lastRow, "memory-agent-grants-write-error")?.getAttribute("role")).toBe("alert");
    // 다른 줄에는 같은 문장이 없다: 목록 맨 위 띠 하나에 기대지 않는다.
    expect(host.querySelectorAll('[data-testid="memory-agent-grants-write-error"]').length).toBe(1);
    expect(getSwitch(host, "doc-helper").getAttribute("aria-checked")).toBe("true");
  });
});

describe("AC5b · 켜기 확인 창은 서고 잠시 동안 확정을 받지 않는다(공용 확인 부품 계약)", () => {
  it("선 직후의 확정 누름은 요청 0건이고, 그 뒤의 누름은 1건이다", async () => {
    listAgentTeamMemoryGrants.mockResolvedValue([makeGrant()]);
    grantAgentTeamMemory.mockResolvedValue({
      grant: makeGrant({ grantState: "granted", adminGranted: true, canReadTeamMemory: true }),
      changed: true,
    });
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "list ready");

    click(getSwitch(host, "doc-helper"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-submit") !== null,
      "confirm mounted"
    );
    const submit = byTestId<HTMLButtonElement>(document.body, "memory-agent-grant-confirm-submit")!;
    expect(submit.getAttribute("data-armed")).toBe("false");
    click(submit);
    click(submit);
    expect(grantAgentTeamMemory).not.toHaveBeenCalled();
    expect(submit.getAttribute("aria-busy")).toBeNull();

    await waitUntil(() => submit.getAttribute("data-armed") === "true", "armed after delay");
    click(submit);
    await waitUntil(() => grantAgentTeamMemory.mock.calls.length === 1, "one grant request");
    expect(grantAgentTeamMemory).toHaveBeenCalledTimes(1);
  });
});

describe("AC6 · 한 흐름의 화면 시험: 허용 목록 → 켜기 → 서버 값 확인 → 회수 → 다시 켜기", () => {
  it("전체 흐름에서 매 단계 서버 응답으로 목록이 다시 그려진다", async () => {
    let serverRow = makeGrant({
      agentId: AGENT_PERSONAL_ID,
      handle: "personal-note",
      displayName: "개인 요약 봇",
      classification: "personal",
      owner: { id: OWNER_A, displayName: "박서연" },
      invocationScope: "owner_only",
      callableBy: "owner_only",
      executionPlace: "same_server",
      modelLicenseOwner: "owner",
      grantState: "not_granted",
      adminGranted: false,
      canReadTeamMemory: false,
    });

    listAgentTeamMemoryGrants.mockImplementation(async () => [{ ...serverRow }]);
    grantAgentTeamMemory.mockImplementation(async () => {
      serverRow = {
        ...serverRow,
        grantState: "granted",
        adminGranted: true,
        grantedByMemberId: ME,
        grantedAtMs: 1_800_000_001_000,
        revokedByMemberId: undefined,
        revokedAtMs: undefined,
        canReadTeamMemory: true,
      };
      return { grant: { ...serverRow }, changed: true };
    });
    revokeAgentTeamMemory.mockImplementation(async () => {
      serverRow = {
        ...serverRow,
        grantState: "revoked",
        adminGranted: false,
        revokedByMemberId: ME,
        revokedAtMs: 1_800_000_002_000,
        canReadTeamMemory: false,
      };
      return { grant: { ...serverRow }, changed: true };
    });

    const { host } = mountSettingsRoute({
      role: "admin",
      initialHash: "#/memory/settings",
    });

    // 1. 허용 목록 (초기 꺼짐)
    await waitForRoute(() => byTestId(host, "memory-agent-grants-list") !== null, "step 1 list");
    expect(getSwitch(host, "personal-note").getAttribute("aria-checked")).toBe("false");
    expect(byTestId(host, "memory-agent-grant-status-personal-note")?.textContent).toBe(
      "아직 허용하지 않았어요"
    );

    // 2. 켜기 (확인 창 거침)
    click(getSwitch(host, "personal-note"));
    await waitForRoute(
      () => byTestId(document.body, "memory-agent-grant-confirm-submit")?.getAttribute("data-armed") === "true",
      "step 2 confirm open"
    );
    click(byTestId(document.body, "memory-agent-grant-confirm-submit"));

    // 3. 서버 값 확인 (켜짐 + 목록 재조회)
    await waitForRoute(
      () =>
        byTestId(document.body, "memory-agent-grant-confirm-dialog") === null &&
        getSwitch(host, "personal-note").getAttribute("aria-checked") === "true" &&
        listAgentTeamMemoryGrants.mock.calls.length >= 2,
      "step 3 granted and refetched"
    );
    expect(grantAgentTeamMemory).toHaveBeenCalledTimes(1);
    expect(grantAgentTeamMemory).toHaveBeenCalledWith(WS, AGENT_PERSONAL_ID);
    expect(byTestId(host, "memory-agent-grant-status-personal-note")?.textContent).toBe(
      "한지후 님이 허용했어요"
    );

    // 4. 회수 (확인 창 없이 한 번에)
    const callsBeforeRevoke = listAgentTeamMemoryGrants.mock.calls.length;
    click(getSwitch(host, "personal-note"));
    expect(byTestId(document.body, "memory-agent-grant-confirm-dialog")).toBeNull();
    await waitForRoute(
      () =>
        getSwitch(host, "personal-note").getAttribute("aria-checked") === "false" &&
        listAgentTeamMemoryGrants.mock.calls.length > callsBeforeRevoke,
      "step 4 revoked and refetched"
    );
    expect(revokeAgentTeamMemory).toHaveBeenCalledTimes(1);
    expect(revokeAgentTeamMemory).toHaveBeenCalledWith(WS, AGENT_PERSONAL_ID);
    expect(byTestId(host, "memory-agent-grant-status-personal-note")?.textContent).toBe(
      "한지후 님이 허용을 취소했어요"
    );

    // 5. 다시 켜기 (확인 창 다시 거침)
    const callsBeforeRegrant = listAgentTeamMemoryGrants.mock.calls.length;
    click(getSwitch(host, "personal-note"));
    await waitForRoute(
      () => byTestId(document.body, "memory-agent-grant-confirm-submit")?.getAttribute("data-armed") === "true",
      "step 5 confirm reopen"
    );
    click(byTestId(document.body, "memory-agent-grant-confirm-submit"));
    await waitForRoute(
      () =>
        byTestId(document.body, "memory-agent-grant-confirm-dialog") === null &&
        getSwitch(host, "personal-note").getAttribute("aria-checked") === "true" &&
        listAgentTeamMemoryGrants.mock.calls.length > callsBeforeRegrant,
      "step 5 re-granted and refetched"
    );
    expect(grantAgentTeamMemory).toHaveBeenCalledTimes(2);
    expect(byTestId(host, "memory-agent-grant-status-personal-note")?.textContent).toBe(
      "한지후 님이 허용했어요"
    );
  });
});

describe("AC7 · 네 상태(불러오는 중·빈·오류·연결 없음)와 영어 사전", () => {
  it("불러오는 중에는 스켈레톤을 보여 준다", async () => {
    listAgentTeamMemoryGrants.mockReturnValue(new Promise(() => undefined));
    const { host } = await renderSection({ role: "admin" });
    const section = byTestId(host, "memory-agent-grants");
    expect(section?.querySelector('[data-testid="skeleton"][data-ready="false"]')).not.toBeNull();
    expect(byTestId(host, "memory-agent-grants-list")).toBeNull();
  });

  it("빈 목록에는 빈 상태 안내를 보여 준다", async () => {
    listAgentTeamMemoryGrants.mockResolvedValue([]);
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-empty") !== null, "empty state");
    expect(byTestId(host, "memory-agent-grants-empty")?.textContent).toContain(
      "허용할 에이전트가 아직 없어요."
    );
  });

  it("목록 불러오기 오류에는 다시 시도 단추를 주고 누르면 복구된다", async () => {
    listAgentTeamMemoryGrants
      .mockRejectedValueOnce(new NetworkError("timeout", 5000))
      .mockRejectedValueOnce(new NetworkError("timeout", 5000))
      .mockResolvedValueOnce([makeGrant()]);
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-load-error") !== null, "load error");

    const retryBtn = byTestId(host, "memory-agent-grants-load-error")?.querySelector("button");
    expect(retryBtn).not.toBeNull();
    click(retryBtn ?? null);
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "recovered list");
  });

  it("목록을 못 불러오면 무엇을 못 했는지 말하고 이웃 문장과 같은 꼴로 다시 시도를 권한다", async () => {
    listAgentTeamMemoryGrants.mockRejectedValue(new NetworkError("timeout", 5000));
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-load-error") !== null, "load error");
    const text = byTestId(host, "memory-agent-grants-load-error")?.textContent ?? "";
    expect(text).toContain("팀 기억 허용 목록을 불러오지 못했어요. 연결이 끊겨 있어요.");
    expect(text).not.toContain("처리하지 못했어요");
  });

  it("영어 화면의 목록 불러오기 오류도 목록을 못 불러왔다고 말한다", async () => {
    listAgentTeamMemoryGrants.mockRejectedValue(new NetworkError("timeout", 5000));
    const { host } = await renderSection({ role: "admin", locale: en });
    await waitUntil(() => byTestId(host, "memory-agent-grants-load-error") !== null, "load error");
    expect(byTestId(host, "memory-agent-grants-load-error")?.textContent).toContain(
      "Couldn’t load the team memory access list. You’re offline."
    );
  });

  it("워크스페이스 팀 기억이 꺼져 있으면 이 구획도 이웃 카드와 같은 한 줄을 말한다", async () => {
    getMemorySettings.mockResolvedValue(
      settings({ workspace: { enabled: false, paused: false, resetEpoch: 0 } })
    );
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");
    expect(byTestId(host, "memory-agent-grants-workspace-off")?.textContent).toBe(
      "지금은 팀 설정에서 기억이 꺼져 있어요."
    );
  });

  it("워크스페이스 팀 기억이 켜져 있으면 꺼짐 안내를 세우지 않는다", async () => {
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");
    expect(byTestId(host, "memory-agent-grants-workspace-off")).toBeNull();
  });

  it("연결 없음 상태에서는 캐시된 목록이 유지되되 모든 스위치가 잠기고 이유를 가리킨다", async () => {
    const { host } = await renderSection({ role: "admin", offline: true });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "offline list");

    const sw = getSwitch(host, "doc-helper");
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute("aria-describedby")).toContain("memory-offline-reason");
    click(sw);
    await flush();
    expect(byTestId(document.body, "memory-agent-grant-confirm-dialog")).toBeNull();
    expect(grantAgentTeamMemory).not.toHaveBeenCalled();
  });

  it("영어 화면에서는 목록과 확인 창 모두 한글이 0글자다", async () => {
    listAgentTeamMemoryGrants.mockResolvedValue([
      makeGrant({
        displayName: "Doc Helper",
        owner: { id: ME, displayName: "Jihu" },
      }),
      makeGrant({
        agentId: AGENT_PERSONAL_ID,
        handle: "personal-note",
        displayName: "Personal Note",
        classification: "personal",
        owner: { id: OWNER_A, displayName: "Seoyeon" },
        invocationScope: "owner_only",
        callableBy: "owner_only",
        executionPlace: "same_server",
        modelLicenseOwner: "owner",
      }),
    ]);

    const { host } = await renderSection({ role: "admin", locale: en });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "en list");

    const sectionText = byTestId(host, "memory-agent-grants")?.textContent ?? "";
    expect(sectionText).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
    expect(sectionText).toContain("Team memory by agent");

    click(getSwitch(host, "personal-note"));
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null,
      "en confirm dialog"
    );
    const dialogText = byTestId(document.body, "memory-agent-grant-confirm-dialog")?.textContent ?? "";
    expect(dialogText).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
    expect(dialogText).toContain("Allow Personal Note to read team memory?");
  });
});
