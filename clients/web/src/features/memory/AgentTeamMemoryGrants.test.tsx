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
import { AgentTeamMemoryGrantDialog } from "./AgentTeamMemoryGrantDialog";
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

describe("모델 이름 (#8102): 서버가 아는 이름만 목록과 확인 창에 보인다", () => {
  it("이름이 있으면 「누구의 권한으로 AI를 쓰나요?」 바로 앞에 보이고, 없으면 그 칸이 없다", async () => {
    const [team, personal, ...rest] = sampleAgents();
    listAgentTeamMemoryGrants.mockResolvedValue([
      team,
      { ...personal!, modelName: "claude-sonnet-4-6" },
      ...rest,
    ]);
    const { host } = await renderSection({ role: "admin" });
    await waitUntil(() => byTestId(host, "memory-agent-grants-list") !== null, "grants list");

    const labels = (el: Element | null) => [...(el?.querySelectorAll("dt") ?? [])].map((dt) => dt.textContent);
    expect(byTestId(host, "memory-agent-grant-model-personal-note")?.textContent).toBe("claude-sonnet-4-6");
    const known = labels(byTestId(host, "memory-agent-grant-meta-personal-note"));
    expect(known.indexOf("모델")).toBe(known.indexOf("누구의 권한으로 AI를 쓰나요?") - 1);
    expect(labels(byTestId(host, "memory-agent-grant-meta-doc-helper"))).not.toContain("모델");

    click(getSwitch(host, "personal-note"));
    await waitUntil(() => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null, "dialog open");
    const facts = byTestId(document.body, "memory-agent-grant-confirm-details");
    expect(facts?.textContent).toContain("모델claude-sonnet-4-6");
    click(byTestId(document.body, "memory-agent-grant-confirm-cancel"));
    await waitUntil(() => byTestId(document.body, "memory-agent-grant-confirm-dialog") === null, "dialog closed");

    click(getSwitch(host, "doc-helper"));
    await waitUntil(() => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null, "dialog open");
    const unknown = byTestId(document.body, "memory-agent-grant-confirm-details")?.textContent ?? "";
    expect(unknown).toContain("누구의 권한으로 AI를 쓰나요?");
    expect(unknown).not.toContain("모델");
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

describe("D3 · 팀 기억 허용 창 재디자인(#7488): 대상·보내는 범위·뜻 아이콘·선 0곳", () => {
  const OUTSIDE_SENTENCES = {
    personal_external:
      "에이전트 소유자가 직접 부를 때만 팀 기억을 외부로 보내요. 다른 팀원이 부르면 보내지 않아요.",
    personal_local:
      "나중에 전송이 가능해져도 에이전트 소유자가 직접 부를 때만 보내요.",
    team_external:
      "팀용 에이전트에는 개인 소유자가 없어요. 채널에서 누가 불러도 그 사람이 볼 수 있는 팀 기억만 외부로 보내요.",
    unconfirmed_external:
      "아직 개인용인지 팀용인지 확인되지 않았어요. 확인될 때까지 팀 기억을 외부로 보내지 않아요.",
  } as const;

  const OPERATOR_OFF_SENTENCE =
    "서버 운영자가 외부 전송을 꺼 둔 상태예요. 지금 허용해도 운영자가 켜고 다른 조건도 맞아야 팀 기억을 보내요.";

  function countOccurrences(haystack: string, needle: string): number {
    if (needle.length === 0) return 0;
    return haystack.split(needle).length - 1;
  }

  async function openGrantDialogFor(
    grant: AgentTeamMemoryGrant,
    options: {
      operatorSwitches?: MemorySettings["operatorSwitches"];
      locale?: AppLocale;
    } = {}
  ) {
    getMemorySettings.mockResolvedValue(
      settings(
        "operatorSwitches" in options
          ? options.operatorSwitches !== undefined
            ? { operatorSwitches: options.operatorSwitches }
            : {}
          : { operatorSwitches: { readToolsEnabled: false, offServerDeliveryEnabled: false } }
      )
    );
    listAgentTeamMemoryGrants.mockResolvedValue([grant]);
    const view = await renderSection({ role: "admin", locale: options.locale });
    await waitUntil(() => byTestId(view.host, "memory-agent-grants-list") !== null, "grants list");
    const sw = getSwitch(view.host, grant.handle);
    sw.focus();
    click(sw);
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-dialog") !== null,
      "confirm dialog open"
    );
    const dialog = byTestId(document.body, "memory-agent-grant-confirm-dialog")!;
    return { ...view, dialog, opener: sw };
  }

  it("머리 정체 타일·기존 부제·닫기 X 0개, 「켜면」 묶음 4개 사실 타일, 발 첫 줄 offFooter 1번, 고정 선·회색 안내 상자 0곳을 지킨다", async () => {
    const { dialog } = await openGrantDialogFor(
      makeGrant({
        agentId: AGENT_EXT_ID,
        handle: "ext-unconfirmed",
        displayName: "외부 분석 봇",
        classification: undefined,
        classificationStatus: "pending",
        owner: undefined,
        callableBy: "teammates",
        executionPlace: "external_connection",
        authLocation: "external_provider",
        modelLicenseOwner: "external_runtime",
      })
    );

    // 머리: 에이전트 정체 타일 1개, 닫기 X 0개, 기존 부제 유지(시안 짧은 예문 0건), 고정 선·회색 머리띠 0곳
    const header = dialog.querySelector("[data-dialog-header]") as HTMLElement;
    expect(header).not.toBeNull();
    expect(header.querySelector('[data-dialog-header-tile="agent"]')).not.toBeNull();
    expect(header.querySelector("[data-dialog-close]")).toBeNull();
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(header.className).not.toContain("bg-surface-muted");
    const descText = byTestId(dialog, "memory-agent-grant-confirm-desc")?.textContent ?? "";
    expect(descText).toBe(
      "이 에이전트는 oort 서버 밖에서 실행돼요. 허용 후 전송 조건이 맞으면 아래에 표시된 곳으로 기억 항목과 요약, 근거가 된 메시지를 보내요."
    );
    expect(descText).not.toContain("서버 밖에서 돌아요");

    // 몸: 동적 스크롤 가장자리 선 + 위아래 감지점 2개
    const body = dialog.querySelector("[data-dialog-body]") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.className).toContain("dialog-scroll-edge");
    expect(body.querySelectorAll("[data-dialog-sentinel]").length).toBe(2);

    // 「켜면」 묶음: bg-sheet + rounded-lg + divide-y, 그 안 4개 사실 타일(<dl>)
    const group = byTestId(dialog, "memory-agent-grant-confirm-group") as HTMLElement;
    expect(group).not.toBeNull();
    expect(group.querySelector("h3")?.textContent).toBe("켜면");
    const well = group.querySelector("[data-dialog-well]") as HTMLElement;
    expect(well.className).toContain("bg-sheet");
    expect(well.className).toContain("rounded-lg");
    expect(well.className).toContain("divide-y");

    const facts = byTestId(group, "memory-agent-grant-confirm-details") as HTMLElement;
    expect(facts.tagName).toBe("DL");
    const factItems = [...facts.querySelectorAll("[data-dialog-fact]")];
    expect(factItems.length).toBe(4);
    expect(factItems[0].textContent).toContain("에이전트 소유자");
    expect(factItems[0].textContent).toContain("지정 안 됨");
    expect(factItems[1].textContent).toContain("팀 기억을 보내는 곳");
    expect(factItems[1].textContent).toContain("에이전트를 실행하는 외부 서비스");
    expect(factItems[2].textContent).toContain("누구의 권한으로 AI를 쓰나요?");
    expect(factItems[2].textContent).toContain("에이전트를 실행하는 외부 서비스");
    expect(factItems[3].textContent).toContain("부를 수 있는 사람");
    expect(factItems[3].textContent).toContain("팀원 누구나");

    // 분류 확인 전 칩: 미확인일 때만 1개
    const pendingChip = byTestId(facts, "memory-agent-grant-confirm-classification-pending");
    expect(pendingChip).not.toBeNull();
    expect(pendingChip?.textContent).toBe("개인용인지 팀용인지 미확인");
    expect(pendingChip?.getAttribute("data-status-chip")).toBe("warn");

    // 회색 안내 상자 0곳: 모든 DialogNote에 bg-surface-muted 없음
    const notes = [...dialog.querySelectorAll("[data-dialog-note]")] as HTMLElement[];
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) {
      expect(note.className).not.toContain("bg-surface-muted");
    }

    // 발: 위 고정 선 0곳, 첫 줄 offFooter 정확히 1번, 취소 보조 채움 단추
    const footer = dialog.querySelector("[data-dialog-footer]") as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.className).not.toMatch(/\bborder-t\b/);
    const footnote = footer.querySelector("[data-dialog-footnote]") as HTMLElement;
    expect(footnote).not.toBeNull();
    expect(footer.firstElementChild).toBe(footnote);
    expect(footnote.querySelector("svg")).not.toBeNull();
    expect(
      countOccurrences(
        dialog.textContent ?? "",
        "끄면 팀 기억을 전혀 받지 않아요. 1:1 대화에서도 부른 사람의 개인 기억을 받지 않아요."
      )
    ).toBe(1);
    expect(byTestId(footnote, "memory-agent-grant-confirm-off-footer")).not.toBeNull();
  });

  it.each([
    {
      kind: "personal_external" as const,
      expectedNoteKind: "scope",
      expectedTone: "default",
      expectSendChips: true,
      expectPendingChip: false,
      expectOperatorOffWhenDisabled: true,
      overrides: {
        executionPlace: "external_connection" as const,
        classification: "personal" as const,
        classificationStatus: "classified" as const,
        owner: { id: OWNER_B, displayName: "최민재" },
        callableBy: "owner_only" as const,
      },
    },
    {
      kind: "personal_local" as const,
      expectedNoteKind: "wait",
      expectedTone: "warn",
      expectSendChips: false,
      expectPendingChip: false,
      expectOperatorOffWhenDisabled: false,
      overrides: {
        executionPlace: "local_machine" as const,
        classification: "personal" as const,
        classificationStatus: "classified" as const,
        owner: { id: OWNER_B, displayName: "최민재" },
        callableBy: "owner_only" as const,
      },
    },
    {
      kind: "team_external" as const,
      expectedNoteKind: "scope",
      expectedTone: "default",
      expectSendChips: true,
      expectPendingChip: false,
      expectOperatorOffWhenDisabled: true,
      overrides: {
        executionPlace: "external_connection" as const,
        classification: "team" as const,
        classificationStatus: "classified" as const,
        owner: undefined,
        callableBy: "teammates" as const,
      },
    },
    {
      kind: "unconfirmed_external" as const,
      expectedNoteKind: "unknown",
      expectedTone: "warn",
      expectSendChips: true,
      expectPendingChip: true,
      expectOperatorOffWhenDisabled: true,
      overrides: {
        executionPlace: "external_connection" as const,
        classification: undefined,
        classificationStatus: "pending" as const,
        owner: undefined,
        callableBy: "teammates" as const,
      },
    },
  ])(
    "서버 밖 네 갈래($kind): 기존 문장 1개 · 다른 세 문장 0개 · 전송 칩·분류 칩·운영자 대기·뜻 아이콘이 정확하다",
    async ({
      kind,
      expectedNoteKind,
      expectedTone,
      expectSendChips,
      expectPendingChip,
      expectOperatorOffWhenDisabled,
      overrides,
    }) => {
      const { dialog } = await openGrantDialogFor(
        makeGrant({
          agentId: AGENT_EXT_ID,
          handle: `outside-${kind}`,
          displayName: "외부 테스트 봇",
          authLocation: "external_provider",
          modelLicenseOwner: "external_runtime",
          ...overrides,
        }),
        { operatorSwitches: { readToolsEnabled: true, offServerDeliveryEnabled: false } }
      );

      const fullText = dialog.textContent ?? "";
      for (const [candidateKind, sentence] of Object.entries(OUTSIDE_SENTENCES)) {
        const expectedCount = candidateKind === kind ? 1 : 0;
        expect(countOccurrences(fullText, sentence)).toBe(expectedCount);
      }

      const kindNote = byTestId(dialog, "memory-agent-grant-confirm-outside-kind-note")!;
      expect(kindNote).not.toBeNull();
      expect(kindNote.getAttribute("data-note-kind")).toBe(expectedNoteKind);
      expect(kindNote.getAttribute("data-dialog-note-tone")).toBe(expectedTone);
      expect(kindNote.querySelector("[data-dialog-note-icon] svg")).not.toBeNull();

      // 전송 칩 표시 여부
      const sendsNote = byTestId(dialog, "memory-agent-grant-confirm-sends");
      if (expectSendChips) {
        expect(sendsNote).not.toBeNull();
        expect(sendsNote?.getAttribute("data-note-kind")).toBe("send");
        expect(sendsNote?.getAttribute("data-dialog-note-tone")).toBe("default");
        expect(sendsNote?.textContent).toContain("이것을 보내요");
        expect(byTestId(dialog, "memory-agent-grant-send-chip-items")?.textContent).toBe("기억 항목");
        expect(byTestId(dialog, "memory-agent-grant-send-chip-summary")?.textContent).toBe("요약");
        expect(byTestId(dialog, "memory-agent-grant-send-chip-evidence")?.textContent).toBe("근거 메시지");
      } else {
        expect(sendsNote).toBeNull();
        expect(fullText).not.toContain("이것을 보내요");
      }

      // 분류 확인 전 칩 표시 여부
      const pendingChip = byTestId(dialog, "memory-agent-grant-confirm-classification-pending");
      if (expectPendingChip) {
        expect(pendingChip).not.toBeNull();
      } else {
        expect(pendingChip).toBeNull();
      }

      // 운영자 외부 전송 꺼짐(offServerDeliveryEnabled === false) 안내: 개인 로컬 제외 1번
      const opOffNote = byTestId(dialog, "memory-agent-grant-confirm-outside-operator-off");
      if (expectOperatorOffWhenDisabled) {
        expect(opOffNote).not.toBeNull();
        expect(opOffNote?.getAttribute("data-note-kind")).toBe("wait");
        expect(opOffNote?.getAttribute("data-dialog-note-tone")).toBe("warn");
        expect(countOccurrences(fullText, OPERATOR_OFF_SENTENCE)).toBe(1);
      } else {
        expect(opOffNote).toBeNull();
        expect(countOccurrences(fullText, OPERATOR_OFF_SENTENCE)).toBe(0);
      }
    }
  );

  it("서버 밖 외부 연결이라도 운영자 외부 전송 스위치가 켜져 있거나 값이 없으면 outsideOperatorOff가 0번 보인다", async () => {
    for (const switches of [
      { readToolsEnabled: true, offServerDeliveryEnabled: true },
      undefined,
    ]) {
      unmount();
      const { dialog } = await openGrantDialogFor(
        makeGrant({
          agentId: AGENT_EXT_ID,
          handle: "ext-op-on",
          displayName: "외부 분석 봇",
          classification: "personal",
          classificationStatus: "classified",
          owner: { id: OWNER_B, displayName: "최민재" },
          callableBy: "owner_only",
          executionPlace: "external_connection",
          authLocation: "external_provider",
          modelLicenseOwner: "external_runtime",
        }),
        { operatorSwitches: switches }
      );
      expect(byTestId(dialog, "memory-agent-grant-confirm-outside-operator-off")).toBeNull();
      expect(countOccurrences(dialog.textContent ?? "", OPERATOR_OFF_SENTENCE)).toBe(0);
    }
  });

  it("서버 안 개인 에이전트는 전송 칩과 외부 안내가 0개이고, 호출 범위에 따라 기존 개인 안내 문장과 알림 조건을 유지한다", async () => {
    // 1. owner_only + owner 있음 -> personalOwnerOnlyBy + personalHiddenChannel + personalAdminAlert
    const viewOwner = await openGrantDialogFor(
      makeGrant({
        agentId: AGENT_PERSONAL_ID,
        handle: "personal-owner",
        displayName: "개인 요약 봇",
        classification: "personal",
        classificationStatus: "classified",
        owner: { id: OWNER_A, displayName: "박서연" },
        callableBy: "owner_only",
        executionPlace: "same_server",
        modelLicenseOwner: "owner",
      })
    );
    expect(byTestId(viewOwner.dialog, "memory-agent-grant-confirm-sends")).toBeNull();
    expect(byTestId(viewOwner.dialog, "memory-agent-grant-confirm-outside-notice")).toBeNull();
    expect(byTestId(viewOwner.dialog, "memory-agent-grant-confirm-classification-pending")).toBeNull();
    const ownerNotice = byTestId(viewOwner.dialog, "memory-agent-grant-confirm-personal-notice")!;
    expect(ownerNotice.getAttribute("data-note-kind")).toBe("scope");
    expect(ownerNotice.getAttribute("data-dialog-note-tone")).toBe("default");
    expect(ownerNotice.textContent).toContain("지금은 박서연 님만 부를 수 있어요.");
    expect(ownerNotice.textContent).toContain("에이전트 소유자가 볼 수 없는 채널의 기억도 답에 쓰일 수 있어요.");
    expect(ownerNotice.textContent).toContain("허용한 관리자에게 알려요.");

    // 2. owner_only + owner 없음 -> personalOwnerOnly + personalHiddenChannel + personalAdminAlert
    unmount();
    const viewNoOwner = await openGrantDialogFor(
      makeGrant({
        agentId: AGENT_PERSONAL_ID,
        handle: "personal-no-owner",
        displayName: "개인 요약 봇",
        classification: "personal",
        classificationStatus: "classified",
        owner: undefined,
        callableBy: "owner_only",
        executionPlace: "shared_runner",
        modelLicenseOwner: "owner",
      })
    );
    const noOwnerNotice = byTestId(viewNoOwner.dialog, "memory-agent-grant-confirm-personal-notice")!;
    expect(noOwnerNotice.textContent).toContain("지금은 에이전트 소유자만 부를 수 있어요.");
    expect(noOwnerNotice.textContent).toContain("허용한 관리자에게 알려요.");

    // 3. teammates -> personalTeammates + personalHiddenChannel (personalAdminAlert 0번)
    unmount();
    const viewTeammates = await openGrantDialogFor(
      makeGrant({
        agentId: AGENT_PERSONAL_ID,
        handle: "personal-team-call",
        displayName: "개인 요약 봇",
        classification: "personal",
        classificationStatus: "classified",
        owner: { id: OWNER_A, displayName: "박서연" },
        callableBy: "teammates",
        executionPlace: "dedicated_runner",
        modelLicenseOwner: "owner",
      })
    );
    const teammatesNotice = byTestId(
      viewTeammates.dialog,
      "memory-agent-grant-confirm-personal-notice"
    )!;
    expect(teammatesNotice.textContent).toContain("지금은 팀원도 부를 수 있어요.");
    expect(teammatesNotice.textContent).toContain("에이전트 소유자가 볼 수 없는 채널의 기억도 답에 쓰일 수 있어요.");
    expect(teammatesNotice.textContent).not.toContain("허용한 관리자에게 알려요.");
  });

  it("서버 안 팀 에이전트는 「켜면」 묶음의 사실 타일 4개만 보이고 전송 칩·개인 안내·외부 안내·운영자 대기가 모두 0개다", async () => {
    const { dialog } = await openGrantDialogFor(makeGrant());
    expect(byTestId(dialog, "memory-agent-grant-confirm-group")?.querySelector("h3")?.textContent).toBe("켜면");
    expect(byTestId(dialog, "memory-agent-grant-confirm-details")?.querySelectorAll("[data-dialog-fact]").length).toBe(4);
    expect(byTestId(dialog, "memory-agent-grant-confirm-sends")).toBeNull();
    expect(byTestId(dialog, "memory-agent-grant-confirm-personal-notice")).toBeNull();
    expect(byTestId(dialog, "memory-agent-grant-confirm-outside-notice")).toBeNull();
    expect(byTestId(dialog, "memory-agent-grant-confirm-classification-pending")).toBeNull();
    expect(countOccurrences(dialog.textContent ?? "", OPERATOR_OFF_SENTENCE)).toBe(0);
  });

  it("쓰기 실패 때 창은 열린 채 창 안 role=alert 1번·바깥 0건이고, 오프라인·진행 중 중복 방지·초점 복귀를 유지한다", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();

    const grant = makeGrant({
      executionPlace: "external_connection",
      classification: "team",
      classificationStatus: "classified",
    });

    // 1. 오프라인 상태 + 쓰기 오류 동시 확인
    const view = mount(
      <LocaleProvider locale={ko}>
        <AgentTeamMemoryGrantDialog
          grant={grant}
          open
          busy={false}
          offline
          operatorSwitches={{ readToolsEnabled: true, offServerDeliveryEnabled: false }}
          opener={opener}
          error="문서 정리 도우미의 팀 기억을 허용하지 못했어요. 권한이 없거나 대상을 찾을 수 없어요."
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </LocaleProvider>
    );
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-submit")?.getAttribute("data-armed") === "true",
      "armed in offline state"
    );

    const dialog = byTestId(document.body, "memory-agent-grant-confirm-dialog")!;
    const alerts = dialog.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBe(1);
    expect(alerts[0].textContent).toContain("문서 정리 도우미의 팀 기억을 허용하지 못했어요.");
    expect(view.host.querySelectorAll('[role="alert"]').length).toBe(0);

    const offlineReason = byTestId(dialog, "memory-agent-grant-confirm-offline-reason");
    expect(offlineReason).not.toBeNull();
    expect(offlineReason?.getAttribute("role")).toBe("status");
    const submit = byTestId<HTMLButtonElement>(dialog, "memory-agent-grant-confirm-submit")!;
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(submit.getAttribute("aria-describedby")).toBe("memory-agent-grant-confirm-offline-reason");
    click(submit);
    expect(onConfirm).not.toHaveBeenCalled();

    // 2. 진행 중(busy) 중복 방지: 확정·취소 모두 무시
    unmount();
    mount(
      <LocaleProvider locale={ko}>
        <AgentTeamMemoryGrantDialog
          grant={grant}
          open
          busy
          offline={false}
          opener={opener}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </LocaleProvider>
    );
    await waitUntil(
      () => byTestId(document.body, "memory-agent-grant-confirm-submit")?.getAttribute("data-armed") === "true",
      "armed while busy"
    );
    click(byTestId(document.body, "memory-agent-grant-confirm-submit"));
    click(byTestId(document.body, "memory-agent-grant-confirm-cancel"));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    opener.remove();
  });

  it("영어 화면에서 서버 밖 미확인 + 운영자 중지 창에도 한글이 0글자이고 공용 영어 키가 보인다", async () => {
    const { dialog } = await openGrantDialogFor(
      makeGrant({
        agentId: AGENT_EXT_ID,
        handle: "ext-en",
        displayName: "External Analyst",
        classification: undefined,
        classificationStatus: "pending",
        owner: undefined,
        callableBy: "teammates",
        executionPlace: "external_connection",
        authLocation: "external_provider",
        modelLicenseOwner: "external_runtime",
      }),
      {
        operatorSwitches: { readToolsEnabled: false, offServerDeliveryEnabled: false },
        locale: en,
      }
    );

    const text = dialog.textContent ?? "";
    expect(text).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
    expect(text).toContain("When enabled");
    expect(text).toContain("Sends these");
    expect(text).toContain("Memory items");
    expect(text).toContain("Summary");
    expect(text).toContain("Evidence messages");
  });
});
