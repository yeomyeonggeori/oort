// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEV_READ_SCOPES,
  DEV_READ_WRITE_SCOPES,
  parseDevCredential,
} from "@momo/core/features/auth/devAccess";
import {
  DEV_NOTICES as DEV_NOTICE_MESSAGES,
  DEV_ONE_TIME_COPY,
  devAccessErrorMessage,
  devAccessGate as devAccessGateModel,
  devCredentialRow,
  devScopeLabelKey,
  devToolLabelKey,
  type DevMessage,
} from "@momo/core/features/auth/devAccessModel";
import type { DevAccessFailure, DevAccessPolicy, DevTool } from "@momo/core/features/auth/devAccess";
import type { DevAccessAction } from "@momo/core/features/auth/devAccessModel";
import { GONE_MEMBER_LABEL_KEY } from "@momo/core/features/workspace/directory";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";
import { resetEscapeLayers } from "@/design/ui/escapeLayer";
import { chooseListbox } from "@/design/ui/listboxTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { setServerBase } from "@/lib/serverBase";
import { koreanLocale } from "@/testing/koLocale";
const attached = vi.hoisted(() => ({ rows: null as { connectionId: string }[] | null }));
vi.mock("@/features/projects/repoAttach/attachedList", async (orig) => ({
  ...(await orig<object>()),
  // 셸의 목록. 맥 앱이 아니면 늘 비어 있다(`repoAttach.test.tsx`).
  useAttachedList: () => (attached.rows === null ? undefined : { rows: attached.rows }),
}));
import { DevAccessSection } from "./DevAccessSection";
import { devAccessPolicyQueryKey } from "./devAccessQuery";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import {
  claudeEnvAddCommand,
  codexEnvAddCommand,
  CONFIRMED_CLI_ADD_COMMANDS,
  CONFIRMED_ENV_EXPORT_COMMAND,
  formatDevGuidePrompt,
} from "@momo/core/features/auth/devAccessGuide";
import { createMessageCopy } from "@momo/core/testkit";

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 예전과 같은 문장을 그대로 단정한다.
const koCopy = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });


// 설정 › 명령줄·AI 도구 (#4663, ADR-0216). 화면과 코어와 훅은 진짜로 돌리고 **서버 쪽(HTTP `fetch`)만**
// 가짜로 둔다. 가짜의 답은 서버 문서(OpenAPI `DevAccessPolicyResponse` 등)의 실제 JSON 모양이고,
// 서버 동작을 흉내 내지 않는다(어떤 요청에 어떤 답을 줄지는 각 시험이 적는다).
// 실서버 확인은 서버(#4660)가 승격된 뒤다(runtime-unverified).

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";
const GONE = "00000000-0000-7000-8000-000000000199";
const CH_GENERAL = "00000000-0000-7000-8000-000000000201";
const CH_PRODUCT = "00000000-0000-7000-8000-000000000202";
const CH_NOTICE = "00000000-0000-7000-8000-000000000203";

const NOW = Date.now();
const DAY = 86_400_000;

/** 값 모양만 맞춘 가짜다. 진짜 토큰이 아니다. */
const SECRET_TAIL = "EXAMPLEnotARealSecret0123456789abcdefg";
const TOKEN = `momo_dev_v1.${WS}.${SECRET_TAIL}`;
const PASSWORD = "초록-고래-테스트용-비밀번호-7Q";

const ROOT = `/v1/workspaces/${WS}/dev-access`;
const CREDENTIALS = `${ROOT}/credentials`;

// ---- 서버가 주는 JSON (OpenAPI 표본) ---------------------------------------------------

function policy(overrides: Record<string, unknown> = {}) {
  return { policy: "admins", canCreate: true, canManageAll: false, ...overrides };
}

function wireCredential(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "019f9b10-0000-7000-8000-0000000000b1",
    memberId: ME,
    kind: "card",
    name: "Claude Code",
    tool: "claude_code",
    scopes: [...DEV_READ_SCOPES],
    channelRestricted: false,
    createdAtMs: NOW - 3 * DAY,
    expiresAtMs: NOW + 27 * DAY,
    ...overrides,
  };
}

function created(overrides: Record<string, unknown> = {}) {
  return {
    id: "019f9b10-0000-7000-8000-0000000000a1",
    kind: "card",
    name: "Claude Code",
    tool: "claude_code",
    scopes: [...DEV_READ_SCOPES],
    createdAtMs: NOW,
    expiresAtMs: NOW + 30 * DAY,
    token: TOKEN,
    ...overrides,
  };
}

const OTHER_NAME = "박서연";
const ROSTER = [
  member(ME, "이도현", "dohyun", "owner"),
  member(OTHER, OTHER_NAME, "seoyeon", "member"),
];

function member(id: string, displayName: string, handle: string, role: string) {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName,
    handle,
    role,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

const CHANNELS = [
  { id: CH_GENERAL, workspaceId: WS, kind: "public", name: "일반", muted: false },
  { id: CH_PRODUCT, workspaceId: WS, kind: "private", name: "제품-회의", muted: false },
  { id: CH_NOTICE, workspaceId: WS, kind: "public", name: "달무리-공지", muted: false },
];

// ---- 가짜 서버 문 ------------------------------------------------------------------------

interface Call {
  method: string;
  path: string;
  search: string;
  body: Record<string, unknown> | undefined;
}

type Handler = (call: Call) => Response | Promise<Response>;

let calls: Call[] = [];
let routes: Record<string, Handler> = {};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function errorBody(code: string | null, status: number, headers: Record<string, string> = {}) {
  return json({ error: { ...(code === null ? {} : { code }), message: "server message" } }, status, headers);
}

/** 기본 길: 만들 수 있는 관리자, 연결 없음, 명부와 채널. 시험이 필요한 문만 덮어쓴다. */
function defaultRoutes(): Record<string, Handler> {
  return {
    [`GET ${ROOT}`]: () => json(policy()),
    [`GET ${CREDENTIALS}`]: () => json({ credentials: [] }),
    [`GET /v1/workspaces/${WS}/roster`]: () => json({ members: ROSTER }),
    [`GET /v1/workspaces/${WS}/channels`]: () => json({ channels: CHANNELS }),
  };
}

function installFetch(): void {
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost:3000");
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const call: Call = { method, path: url.pathname, search: url.search, body };
    calls.push(call);
    const handler = routes[`${method} ${url.pathname}`];
    if (handler === undefined) return errorBody(null, 404);
    return handler(call);
  });
}

function createCalls(): Call[] {
  return calls.filter((call) => call.method === "POST" && call.path === CREDENTIALS);
}

function revokeCalls(): Call[] {
  return calls.filter((call) => call.method === "DELETE");
}

// ---- 화면 다루기 -----------------------------------------------------------------------------

let client: QueryClient;

let ko: AppLocale;

// 문장은 사전(`auth.json`)에 있다(#6064). 기대값은 제품과 같은 한국어 생성물로 풀어 예전 한국어를 그대로 단정한다.
const t = (message: DevMessage): string =>
  ko.service.formatMessage(message.key, message.values as never);
const devToolLabel = (tool: DevTool): string => ko.service.formatMessage(devToolLabelKey(tool));
const devScopeLabel = (scopes: readonly string[], restricted: boolean): string =>
  ko.service.formatMessage(devScopeLabelKey(scopes, restricted));
const devAccessErrorText = (failure: DevAccessFailure, action: DevAccessAction): string =>
  t(devAccessErrorMessage(failure, action));
const devAccessGate = (policy: DevAccessPolicy) => {
  const gate = devAccessGateModel(policy);
  return { state: gate.state, text: t(gate.message) };
};
const notice = (name: keyof typeof DEV_NOTICE_MESSAGES): string => t(DEV_NOTICE_MESSAGES[name]);

/** 이 파일의 시험은 한국어 문장을 단정하므로 기본이 한국어다(공급자가 없으면 번들된 영어로 물러난다). */
function mount(options: { offline?: boolean; korean?: boolean; cliVerified?: boolean; fromProject?: string } = {}) {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const page = (
    <QueryClientProvider client={client}>
      <DevAccessSection
        workspaceId={WS}
        memberId={ME}
        offline={options.offline ?? false}
        cliVerified={options.cliVerified}
        fromProject={options.fromProject}
      />
    </QueryClientProvider>
  );
  return render(
    options.korean === false ? page : <LocaleProvider locale={ko}>{page}</LocaleProvider>
  );
}

const byId = (id: string) => screen.getByTestId(id);
const maybe = (id: string) => screen.queryByTestId(id);
const input = (id: string) => byId(id) as HTMLInputElement;

async function mountReady(options: { offline?: boolean; korean?: boolean; cliVerified?: boolean; fromProject?: string } = {}) {
  const view = mount(options);
  await screen.findByTestId("dev-access-create-form");
  return view;
}

function type(id: string, value: string) {
  fireEvent.change(input(id), { target: { value } });
}

/** `id`로 찾는 입력(라디오·체크 목록)을 누른다. */
function pick(id: string) {
  fireEvent.click(document.getElementById(id) as HTMLElement);
}

/** `data-testid`로 찾는 입력(세그먼트 컨트롤의 칸)을 누른다. */
function choose(testId: string) {
  fireEvent.click(byId(testId));
}

/** Radix가 바깥 클릭 귀를 다음 틱에 단다. 그 틱을 넘긴 뒤에야 바깥 클릭 시험이 의미가 있다. */
async function flushMacrotask() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function submitWith(password = PASSWORD) {
  type("dev-access-password", password);
  fireEvent.click(byId("dev-access-create"));
}

async function createAndReveal(options: { offline?: boolean; korean?: boolean; cliVerified?: boolean } = {}) {
  routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
  await mountReady(options);
  await submitWith();
  await screen.findByTestId("dev-access-reveal");
}

function secretsOnScreen(): string {
  return document.body.textContent ?? "";
}

function cacheDump(): string {
  const queries = client.getQueryCache().getAll().map((query) => query.state.data);
  const mutations = client.getMutationCache().getAll().map((mutation) => mutation.state.data);
  return JSON.stringify([queries, mutations]);
}

beforeAll(async () => {
  ko = await koreanLocale();
  // 이 클라이언트의 시험은 vitest 전역(`beforeAll`)을 쓰지 않아 RTL이 act 환경을 켜 주지 않는다.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
  );
});

beforeEach(() => {
  routes = defaultRoutes();
  installFetch();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  cleanup();
  resetEscapeLayers();
  setServerBase(null);
  vi.unstubAllGlobals();
});

// ===========================================================================================

describe("명령줄·AI 도구: 만들기 요청의 본문", () => {
  it("기본 선택은 「읽기만」이고, 기본값은 본문에서 키가 빠진다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
    await mountReady();

    expect((document.getElementById("dev-access-preset-read") as HTMLInputElement).checked).toBe(true);
    expect((document.getElementById("dev-access-preset-read_write") as HTMLInputElement).checked).toBe(false);

    await submitWith();
    await screen.findByTestId("dev-access-reveal");

    const [call] = createCalls();
    // 읽기만 + 모든 채널 + 30일은 `scopes`·`channelIds`·`expiresInDays` 키 자체가 없다(null·[]·0은 400이다).
    expect(call.body).toEqual({
      name: devToolLabel("claude_code"),
      tool: "claude_code",
      currentPassword: PASSWORD,
    });
    for (const key of ["scopes", "channelIds", "expiresInDays"]) {
      expect(call.body && key in call.body, key).toBe(false);
    }
  });

  it("읽기 + 보내기, 채널 둘, 60일을 고르면 다섯 범위와 채널 id와 60이 실린다", async () => {
    routes[`POST ${CREDENTIALS}`] = () =>
      json(
        created({
          scopes: [...DEV_READ_WRITE_SCOPES],
          channelIds: [CH_GENERAL, CH_NOTICE],
          expiresAtMs: NOW + 60 * DAY,
        }),
        201
      );
    await mountReady();

    pick("dev-access-preset-read_write");
    fireEvent.click(byId("dev-access-restrict"));
    await screen.findByTestId("dev-access-channels");
    pick(`dev-access-channels-${CH_GENERAL}`);
    pick(`dev-access-channels-${CH_NOTICE}`);
    chooseListbox(byId("dev-access-expiry"), "60");
    await submitWith();
    await screen.findByTestId("dev-access-reveal");

    const [call] = createCalls();
    expect(call.body).toEqual({
      name: devToolLabel("claude_code"),
      tool: "claude_code",
      scopes: [...DEV_READ_WRITE_SCOPES],
      channelIds: [CH_GENERAL, CH_NOTICE],
      expiresInDays: 60,
      currentPassword: PASSWORD,
    });
  });

  it("직접 정한 만료 일수가 실리고, 30일은 직접 쳐도 키가 빠진다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
    await mountReady();

    chooseListbox(byId("dev-access-expiry"), "custom");
    type("dev-access-days", "45");
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(createCalls()[0].body?.expiresInDays).toBe(45);
  });

  it("쓰는 도구를 바꾸면 이름 칸의 시작값이 따라가고, 사람이 고친 이름은 지키며, 보낸 도구가 실린다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => json(created({ tool: "codex", name: "Codex" }), 201);
    await mountReady();

    choose("dev-access-tool-codex");
    expect(input("dev-access-name").value).toBe(devToolLabel("codex"));
    type("dev-access-name", "달무리 노트북");
    choose("dev-access-tool-cli");
    expect(input("dev-access-name").value).toBe("달무리 노트북");

    choose("dev-access-tool-codex");
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(createCalls()[0].body).toMatchObject({ name: "달무리 노트북", tool: "codex" });
  });
});

describe("명령줄·AI 도구: 입력 검증과 오류", () => {
  it("틀린 입력은 요청을 보내지 않고 그 칸에 말하며 초점을 그리로 옮긴다", async () => {
    await mountReady();

    type("dev-access-name", "   ");
    fireEvent.click(byId("dev-access-create"));
    expect(createCalls()).toHaveLength(0);
    const name = input("dev-access-name");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toContain("dev-access-name-error");
    expect(document.activeElement).toBe(name);

    // 이름을 고치면 이름의 오류만 사라지고, 비밀번호가 비어 있다는 말은 남는다.
    type("dev-access-name", "달무리 서버 점검");
    expect(name.getAttribute("aria-invalid")).not.toBe("true");
    fireEvent.click(byId("dev-access-create"));
    expect(createCalls()).toHaveLength(0);
    expect(input("dev-access-password").getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(input("dev-access-password"));
  });

  it("직접 정한 만료가 범위 밖이면 보내지 않는다", async () => {
    await mountReady();
    chooseListbox(byId("dev-access-expiry"), "custom");
    type("dev-access-days", "91");
    type("dev-access-password", PASSWORD);
    fireEvent.click(byId("dev-access-create"));
    expect(createCalls()).toHaveLength(0);
    expect(input("dev-access-days").getAttribute("aria-invalid")).toBe("true");
  });

  it("「고른 채널만」을 켜고 채널을 안 고르면 보내지 않는다", async () => {
    await mountReady();
    fireEvent.click(byId("dev-access-restrict"));
    await screen.findByTestId("dev-access-channels");
    type("dev-access-password", PASSWORD);
    fireEvent.click(byId("dev-access-create"));
    expect(createCalls()).toHaveLength(0);
    expect(maybe("dev-access-channels-validation")).not.toBeNull();
  });

  it("틀린 비밀번호는 비밀번호 칸에 묶이고, 칸은 비워지며, 토큰 화면은 없다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => errorBody("current_password_incorrect", 403);
    await mountReady();
    await submitWith();

    const password = input("dev-access-password");
    await waitFor(() => expect(password.getAttribute("aria-invalid")).toBe("true"));
    expect(password.getAttribute("aria-describedby")).toContain("dev-access-password-error");
    expect(
      document.getElementById("dev-access-password-error")?.textContent
    ).toBe(devAccessErrorText({ kind: "password_incorrect" }, "create"));
    expect(password.value).toBe("");
    expect(maybe("dev-access-reveal")).toBeNull();
    expect(maybe("dev-access-create-error")).toBeNull();
    expect(document.activeElement).toBe(password);

    // 다시 치기 시작하면 그 오류는 걷힌다.
    type("dev-access-password", "다시");
    expect(password.getAttribute("aria-invalid")).not.toBe("true");
  });

  it.each([
    ["current_password_unavailable", 403, { kind: "password_unavailable" }],
    ["dev_access_denied", 403, { kind: "access_denied" }],
    ["dev_credential_limit", 409, { kind: "limit" }],
  ] as const)("%s 는 비밀번호 칸이 아니라 따로 선 문장으로 말한다", async (code, status, failure) => {
    routes[`POST ${CREDENTIALS}`] = () => errorBody(code, status);
    await mountReady();
    await submitWith();

    const banner = await screen.findByTestId("dev-access-create-error");
    expect(banner.textContent).toContain(devAccessErrorText(failure, "create"));
    expect(input("dev-access-password").getAttribute("aria-invalid")).not.toBe("true");
    expect(maybe("dev-access-reveal")).toBeNull();
  });

  it("429는 서버가 알려 준 초를 문장에 쓴다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => errorBody(null, 429, { "Retry-After": "42" });
    await mountReady();
    await submitWith();

    const banner = await screen.findByTestId("dev-access-create-error");
    expect(banner.textContent).toContain("42초 뒤");
    expect(banner.textContent).toBe(
      devAccessErrorText({ kind: "rate_limited", retryAfterSeconds: 42 }, "create")
    );
  });

  it("초를 말하지 않은 429와 503은 잠시 뒤에 다시라고 말한다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => errorBody(null, 429);
    await mountReady();
    await submitWith();
    expect((await screen.findByTestId("dev-access-create-error")).textContent).toBe(
      devAccessErrorText({ kind: "rate_limited" }, "create")
    );

    routes[`POST ${CREDENTIALS}`] = () => errorBody(null, 503, { "Retry-After": "7" });
    await submitWith();
    await waitFor(() =>
      expect(byId("dev-access-create-error").textContent).toBe(
        devAccessErrorText({ kind: "busy", retryAfterSeconds: 7 }, "create")
      )
    );
  });

  it("응답을 받지 못하면 만들어졌는지 알 수 없다고 말하고 목록을 확인하라고 한다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => {
      throw new TypeError("network down");
    };
    await mountReady();
    await submitWith();
    const banner = await screen.findByTestId("dev-access-create-error");
    expect(banner.textContent).toBe(devAccessErrorText({ kind: "network" }, "create"));
  });

  it("보내는 동안 칸은 비어 있고, 같은 요청이 두 번 나가지 않는다", async () => {
    let release: () => void = () => undefined;
    routes[`POST ${CREDENTIALS}`] = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json(created(), 201));
      });
    await mountReady();
    await submitWith();

    const button = byId("dev-access-create");
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBe("true"));
    // 비밀번호는 보내는 순간 칸에서 사라진다.
    expect(input("dev-access-password").value).toBe("");
    // 날고 있는 동안 두 번째 누름은 삼켜진다(비밀번호를 다시 쳐도 같다). 진행은 잠금이 아니다.
    type("dev-access-password", PASSWORD);
    fireEvent.click(button);
    expect(createCalls()).toHaveLength(1);
    expect(button.getAttribute("aria-disabled")).toBeNull();

    release();
    await screen.findByTestId("dev-access-reveal");
  });

  it("비밀번호는 요청이 날아간 뒤 캐시의 어떤 변수에도 남지 않는다", async () => {
    let release: () => void = () => undefined;
    routes[`POST ${CREDENTIALS}`] = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json(created(), 201));
      });
    await mountReady();
    await submitWith();
    await waitFor(() => expect(byId("dev-access-create").getAttribute("aria-busy")).toBe("true"));

    const held = () =>
      JSON.stringify(client.getMutationCache().getAll().map((mutation) => mutation.state.variables));
    expect(held()).not.toContain(PASSWORD);
    // 그래도 서버는 그 비밀번호를 받았다(본문에 실렸다).
    expect(createCalls()[0].body?.currentPassword).toBe(PASSWORD);

    release();
    await screen.findByTestId("dev-access-reveal");
    expect(held()).not.toContain(PASSWORD);
  });
});

describe("명령줄·AI 도구: 한 번만 보이는 화면", () => {
  it("만들면 값이 서고 초점이 그 카드로 간다", async () => {
    await createAndReveal();
    expect(secretsOnScreen()).toContain(TOKEN);
    expect(document.activeElement).toBe(byId("dev-access-secret"));
  });

  it("Esc로는 닫히지 않는다", async () => {
    await createAndReveal();
    await flushMacrotask();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });
    await flushMacrotask();

    expect(maybe("dev-access-reveal")).not.toBeNull();
    expect(secretsOnScreen()).toContain(TOKEN);
  });

  it("바깥 클릭으로는 닫히지 않는다", async () => {
    await createAndReveal();
    // Radix가 바깥 클릭 귀를 다음 틱에 단다. 그 뒤에 눌러야 이 시험이 막지 못하는 코드를 잡는다.
    await flushMacrotask();
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    await flushMacrotask();

    expect(maybe("dev-access-reveal")).not.toBeNull();
    expect(secretsOnScreen()).toContain(TOKEN);
  });

  it("초점이 다이얼로그 밖(설정 목차 쪽)으로 새면 값 카드로 되돌린다", async () => {
    await createAndReveal();
    // 바깥을 눌러 초점이 body로 떨어진 뒤 Tab이 뒤의 페이지로 가는 길이다(실브라우저에서 샜다).
    // 뒤 페이지의 입력 칸으로 초점을 보내 본다.
    act(() => {
      input("dev-access-name").focus();
    });
    expect(document.activeElement).toBe(byId("dev-access-secret"));
    act(() => {
      input("dev-access-password").focus();
    });
    expect(document.activeElement).toBe(byId("dev-access-secret"));
    // 안에서의 초점 이동은 막지 않는다.
    act(() => {
      byId("dev-command-tab-claude_code").focus();
    });
    expect(document.activeElement).toBe(byId("dev-command-tab-claude_code"));
  });

  it("값은 쿼리 캐시에 들어가지 않는다. 뮤테이션 결과 한 곳에만 있다", async () => {
    await createAndReveal();

    const queries = JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data));
    expect(queries).not.toContain(SECRET_TAIL);
    const mutations = JSON.stringify(
      client.getMutationCache().getAll().map((mutation) => mutation.state.data)
    );
    expect(mutations).toContain(SECRET_TAIL);
  });

  it("값을 보여 줄 때 붙는 이름은 값이 아니다(낭독에 값이 실리지 않는다)", async () => {
    await createAndReveal();
    const card = byId("dev-access-secret");
    expect(card.getAttribute("role")).toBe("group");
    expect(card.getAttribute("aria-label")).not.toContain(SECRET_TAIL);
    expect(card.querySelector('[role="status"], [aria-live]')).toBeNull();
  });

  it("「저장했어요」가 유일한 출구이고, 누르면 화면 어디에도 값이 없고 목록이 새로 읽힌다", async () => {
    const row = wireCredential({ id: created().id, name: "Claude Code" });
    await createAndReveal();
    // 만든 연결은 이 목록 읽기부터 보인다.
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [row] });

    expect(screen.getAllByRole("button", { name: ko.service.formatMessage(DEV_ONE_TIME_COPY.confirmKey) })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: ko.service.formatMessage(DEV_ONE_TIME_COPY.confirmKey) }));

    await waitFor(() => expect(maybe("dev-access-reveal")).toBeNull());
    expect(secretsOnScreen()).not.toContain(SECRET_TAIL);
    expect(secretsOnScreen()).not.toContain("momo_dev_v1");
    // 캐시에도 없다: 뮤테이션 결과를 놓았고 사본까지 비웠다.
    expect(cacheDump()).not.toContain(SECRET_TAIL);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    // 새로 읽은 목록에 방금 만든 연결이 보인다.
    await screen.findByTestId(`dev-credential-row-${created().id}`);
    // 초점은 「연결 만들기」로 돌아온다. 폼은 처음 상태다.
    await waitFor(() => expect(document.activeElement).toBe(byId("dev-access-create")));
    expect(maybe("dev-access-announce")?.textContent).toContain("Claude Code");
    expect(maybe("dev-access-announce")?.textContent).not.toContain(SECRET_TAIL);
  });

  it("값이 떠 있는 채로 화면이 사라지면 캐시에도 값이 남지 않는다", async () => {
    await createAndReveal();
    expect(cacheDump()).toContain(SECRET_TAIL);

    cleanup();

    expect(cacheDump()).not.toContain(SECRET_TAIL);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(secretsOnScreen()).not.toContain(SECRET_TAIL);
  });

  // 값은 폼 안의 뮤테이션 결과에만 있고 다시 만들 수 없다. 문(정책)이 다시 읽혀 어떻게 바뀌어도(절전 복귀·
  // Wi-Fi 재연결이 부르는 재조회가 실패하거나 스위치가 닫혔다고 답하거나) 값 화면은 「저장했어요」 전에 사라지지 않는다.
  // 모달은 창의 keydown 을 막지 않는다. ⌘⇧A·⌘K·⌘⇧K·⌥↑↓가 값을 쥔 설정 화면을 말없이 떠나게 하지 않도록, 값이 떠 있는
  // 동안 창의 이동 단축키는 멈춘다(걸이는 `@/app/globalShortcutHold`, 읽는 핸들러들의 시험은 각자의 파일).
  it("값이 떠 있는 동안 창의 이동 단축키가 멈추고, 「저장했어요」를 누르면 다시 선다", async () => {
    await mountReady();
    expect(globalShortcutsHeld()).toBe(false);
    routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(globalShortcutsHeld()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: ko.service.formatMessage(DEV_ONE_TIME_COPY.confirmKey) }));
    await waitFor(() => expect(maybe("dev-access-reveal")).toBeNull());
    expect(globalShortcutsHeld()).toBe(false);
  });

  it("값이 떠 있는 채로 화면이 사라져도 멈춤이 남지 않는다", async () => {
    await createAndReveal();
    expect(globalShortcutsHeld()).toBe(true);
    cleanup();
    expect(globalShortcutsHeld()).toBe(false);
  });

  it("값이 떠 있는 동안 정책을 다시 읽다 실패해도 값 화면은 그대로이고 「저장했어요」가 출구다", async () => {
    await createAndReveal();
    routes[`GET ${ROOT}`] = () => errorBody(null, 500);
    await act(async () => {
      await client.refetchQueries({ queryKey: devAccessPolicyQueryKey(WS) });
    });
    // 질의 라이브러리는 관찰자에게 다음 틱에 알린다. 그 틱을 넘긴 뒤의 화면을 본다(아니면 단정이 헛돈다).
    await flushMacrotask();
    // 장면이 실제로 섰는가: 쿼리는 지난 답을 쥔 채 오류 상태다.
    expect(client.getQueryState(devAccessPolicyQueryKey(WS))?.status).toBe("error");
    expect(client.getQueryData(devAccessPolicyQueryKey(WS))).toBeDefined();

    expect(maybe("dev-access-reveal")).not.toBeNull();
    expect(secretsOnScreen()).toContain(TOKEN);

    fireEvent.click(screen.getByRole("button", { name: ko.service.formatMessage(DEV_ONE_TIME_COPY.confirmKey) }));
    await waitFor(() => expect(maybe("dev-access-reveal")).toBeNull());
    expect(secretsOnScreen()).not.toContain(SECRET_TAIL);
    // 폼은 지난 답대로 그대로 서 있다(오류 배너로 갈아 끼우지 않는다).
    expect(maybe("dev-access-create-form")).not.toBeNull();
    expect(maybe("dev-access-policy-error")).toBeNull();
  });

  it("값이 떠 있는 동안 스위치가 닫혔다고 읽혀도 값 화면은 그대로이고, 닫은 뒤에야 닫힌 문이 선다", async () => {
    await createAndReveal();
    const closed = { policy: "off", canCreate: false, canManageAll: false } as const;
    routes[`GET ${ROOT}`] = () => json(closed);
    await act(async () => {
      await client.refetchQueries({ queryKey: devAccessPolicyQueryKey(WS) });
    });
    await flushMacrotask();
    // 장면이 실제로 섰는가: 캐시의 정책이 「만들 수 없음」으로 바뀌었다.
    expect(client.getQueryData(devAccessPolicyQueryKey(WS))).toMatchObject({ canCreate: false });

    expect(maybe("dev-access-reveal")).not.toBeNull();
    expect(secretsOnScreen()).toContain(TOKEN);

    fireEvent.click(screen.getByRole("button", { name: ko.service.formatMessage(DEV_ONE_TIME_COPY.confirmKey) }));
    await waitFor(() => expect(maybe("dev-access-reveal")).toBeNull());
    expect(secretsOnScreen()).not.toContain(SECRET_TAIL);
    const gate = await screen.findByTestId("dev-access-gate");
    expect(gate.getAttribute("data-gate-state")).toBe(devAccessGate(closed).state);
    expect(maybe("dev-access-create-form")).toBeNull();
  });

  it("「저장했어요」 뒤 폼은 처음 상태(읽기만, 기본 이름, 30일)로 돌아온다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => json(created({ name: "달무리 노트북" }), 201);
    await mountReady();
    pick("dev-access-preset-read_write");
    type("dev-access-name", "달무리 노트북");
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    fireEvent.click(screen.getByRole("button", { name: ko.service.formatMessage(DEV_ONE_TIME_COPY.confirmKey) }));
    await waitFor(() => expect(maybe("dev-access-reveal")).toBeNull());

    expect((document.getElementById("dev-access-preset-read") as HTMLInputElement).checked).toBe(true);
    expect(input("dev-access-name").value).toBe(devToolLabel("claude_code"));
    expect(input("dev-access-password").value).toBe("");
    expect(byId("dev-access-expiry").dataset.value).toBe("30");
  });

  it("값 옆에서 복사 단추는 이름에 값이 실리지 않고, 도구에 넣는 방법에는 값이 없다", async () => {
    await createAndReveal();
    for (const button of within(byId("dev-access-secret")).getAllByRole("button")) {
      expect(button.getAttribute("aria-label") ?? button.textContent).not.toContain(SECRET_TAIL);
    }
    const panel = byId("dev-command-panel");
    expect(panel.textContent).not.toContain(SECRET_TAIL);
  });
});

describe("명령줄·AI 도구: 도구별 명령 탭", () => {
  const SECRET_SHAPES = [/momo_dev_v1\./, /momo_devr_v1\./, /--header/, /(^|\s)-H\s/];

  function codeBlocks(): string[] {
    return [...byId("dev-command-panel").querySelectorAll("pre")].map((pre) => pre.textContent ?? "");
  }

  it("만든 사람이 고른 도구의 탭에서 시작하고, 탭을 바꾸면 그 도구의 조각이 선다", async () => {
    await createAndReveal();

    expect(byId("dev-command-panel").getAttribute("data-tool")).toBe("claude_code");
    expect(byId("dev-command-tab-claude_code").getAttribute("aria-selected")).toBe("true");
    expect(codeBlocks().join("\n")).toContain("mcpServers");

    fireEvent.click(byId("dev-command-tab-codex"));
    expect(byId("dev-command-panel").getAttribute("data-tool")).toBe("codex");
    expect(codeBlocks().join("\n")).toContain("bearer_token_env_var");

    fireEvent.click(byId("dev-command-tab-cli"));
    expect(byId("dev-command-panel").getAttribute("data-tool")).toBe("cli");
    expect(codeBlocks().join("\n")).toContain("curl");
    expect(codeBlocks().join("\n")).toContain(`/v1/workspaces/${WS}/dev-access/self`);
  });

  it("화살표 키가 탭을 옮긴다", async () => {
    await createAndReveal();
    const tab = byId("dev-command-tab-claude_code");
    tab.focus();
    fireEvent.keyDown(tab, { key: "ArrowRight" });
    expect(byId("dev-command-panel").getAttribute("data-tool")).toBe("codex");
    expect(document.activeElement).toBe(byId("dev-command-tab-codex"));
  });

  it("지금은 환경 변수 참조 하나만 보이고, 값이 든 명령줄은 어느 탭에도 없다", async () => {
    await createAndReveal();
    for (const tool of ["claude_code", "codex", "cli"]) {
      fireEvent.click(byId(`dev-command-tab-${tool}`));
      const panel = byId("dev-command-panel");
      expect(panel.querySelectorAll('[data-testid^="dev-command-option-"]'), tool).toHaveLength(1);
      expect(maybe("dev-command-option-env"), tool).not.toBeNull();
      const text = codeBlocks().join("\n");
      for (const shape of SECRET_SHAPES) expect(text, `${tool} ${shape}`).not.toMatch(shape);
      for (const line of text.split("\n")) {
        const at = line.indexOf("Bearer ");
        if (at < 0) continue;
        // `Bearer` 뒤는 환경 변수 참조이거나, 같은 줄이 환경 변수를 인자로 넘기는 서식 자리표시자다.
        const rest = line.slice(at + "Bearer ".length);
        expect(rest.startsWith("${OORT_TOKEN}") || rest.startsWith("$OORT_TOKEN") || rest.startsWith("%s"), line).toBe(true);
        if (rest.startsWith("%s")) expect(line).toContain('"$OORT_TOKEN"');
      }
    }
  });

  it("각 코드 조각에 복사 단추가 있고 이름이 겹치지 않는다", async () => {
    await createAndReveal();
    const names = within(byId("dev-command-panel"))
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    expect(names.length).toBe(codeBlocks().length);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("명령줄·AI 도구: 만들 수 있는가", () => {
  it.each([
    ["관리자만 켜진 스위치 앞의 멤버", { policy: "admins", canCreate: false }],
    ["꺼진 스위치", { policy: "off", canCreate: false }],
    ["멤버에게 열렸지만 이 계정은 만들 수 없는 경우(게스트)", { policy: "members", canCreate: false }],
  ] as const)("%s: 폼 없이 이유 한 문장이 선다", async (_label, overrides) => {
    routes[`GET ${ROOT}`] = () => json(policy(overrides));
    mount();

    const gate = await screen.findByTestId("dev-access-gate");
    const expected = devAccessGate({
      policy: overrides.policy,
      canCreate: overrides.canCreate,
      canManageAll: false,
    });
    expect(gate.textContent).toBe(expected.text);
    expect(gate.getAttribute("data-gate-state")).toBe(expected.state);
    expect(maybe("dev-access-create-form")).toBeNull();
    expect(maybe("dev-access-create")).toBeNull();
  });

  it("열려 있으면 폼이 서고, 누가 만들 수 있는지 한 문장이 카드 설명이다", async () => {
    routes[`GET ${ROOT}`] = () => json(policy({ policy: "members" }));
    await mountReady();
    expect(maybe("dev-access-gate")).toBeNull();
    expect(byId("dev-access-create-card").textContent).toContain(
      devAccessGate({ policy: "members", canCreate: true, canManageAll: false }).text
    );
  });

  it("권한 조회가 실패하면 만들기를 막고 다시 시도로 이어진다", async () => {
    routes[`GET ${ROOT}`] = () => errorBody(null, 503);
    mount();
    const banner = await screen.findByTestId("dev-access-policy-error");
    expect(banner.textContent).toContain(devAccessErrorText({ kind: "busy" }, "policy"));
    expect(maybe("dev-access-create-form")).toBeNull();

    routes[`GET ${ROOT}`] = () => json(policy());
    fireEvent.click(within(banner).getByRole("button"));
    await screen.findByTestId("dev-access-create-form");
    expect(maybe("dev-access-policy-error")).toBeNull();
  });

  it("권한을 받는 동안에는 폼도 이유도 없고 자리만 있다", async () => {
    routes[`GET ${ROOT}`] = () => new Promise<Response>(() => undefined);
    mount();
    expect(byId("dev-access-policy-loading")).not.toBeNull();
    expect(maybe("dev-access-create-form")).toBeNull();
    expect(maybe("dev-access-gate")).toBeNull();
  });

  it("스위치가 닫혀 있어도 이미 있는 내 연결은 목록에 서서 지울 수 있다", async () => {
    const row = wireCredential();
    routes[`GET ${ROOT}`] = () => json(policy({ policy: "off", canCreate: false }));
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [row] });
    mount();
    await screen.findByTestId(`dev-credential-row-${row.id}`);
    expect(maybe("dev-access-create-form")).toBeNull();
    expect(maybe("dev-credential-revoke")).not.toBeNull();
  });

  it("안내 카드는 코어가 말하는 사실 다섯을 그대로 보인다", async () => {
    mount();
    const notes = byId("dev-access-notes").textContent ?? "";
    for (const line of [
      notice("passwordChangeEndsAll"),
      notice("logoutKeepsConnections"),
      notice("toolIsOnlyALabel"),
      notice("fixedAfterIssue"),
      notice("cardLimit"),
    ]) {
      expect(notes).toContain(line);
    }
  });
});

describe("명령줄·AI 도구: 연결 목록", () => {
  const never = wireCredential({ id: "019f9b10-0000-7000-8000-0000000000c1", name: "달무리 노트북" });
  const used = wireCredential({
    id: "019f9b10-0000-7000-8000-0000000000c2",
    name: "Codex",
    tool: "codex",
    scopes: [...DEV_READ_WRITE_SCOPES],
    channelRestricted: true,
    lastUsedAtMs: NOW - 2 * 3_600_000,
  });
  const session = wireCredential({
    id: "019f9b10-0000-7000-8000-0000000000c3",
    name: "로그인 세션",
    kind: "session",
    tool: undefined,
    deviceName: "정하윤의 노트북",
    lastUsedAtMs: NOW - 60_000,
  });

  function rowOf(wire: Record<string, unknown>): HTMLElement {
    return byId(`dev-credential-row-${wire.id as string}`);
  }

  it("한 줄에 이름·도구·범위·마지막 사용·만료가 선다. 카드 줄에는 기기 칸이 없다", async () => {
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [never, used, session] });
    mount();
    await screen.findByTestId("dev-credentials-list");

    const model = (wire: Record<string, unknown>) =>
      devCredentialRow(parseDevCredential(wire), { now: Date.now(), formatMessage: koCopy });

    // 카드 줄: 값을 지어내 채우지 않고 칸 자체가 없다. 종류도 보통(카드)이라 되풀이하지 않는다.
    for (const wire of [never, used]) {
      expect(within(rowOf(wire)).queryByTestId("dev-credential-device"), wire.name as string).toBeNull();
      expect(within(rowOf(wire)).queryByTestId("dev-credential-kind"), wire.name as string).toBeNull();
    }
    expect(within(rowOf(never)).getByTestId("dev-credential-name").textContent).toBe("달무리 노트북");
    expect(within(rowOf(never)).getByTestId("dev-credential-tool").textContent).toBe(devToolLabel("claude_code"));
    // 아직 안 쓴 줄은 그렇게 말한다.
    expect(within(rowOf(never)).getByTestId("dev-credential-last-used").textContent).toBe(
      model(never).lastUsedLabel
    );
    expect(model(never).neverUsed).toBe(true);
    expect(within(rowOf(used)).getByTestId("dev-credential-last-used").textContent).not.toBe(
      model(never).lastUsedLabel
    );
    // 범위 문장: 읽기 + 보내기에 고른 채널만.
    expect(within(rowOf(used)).getByTestId("dev-credential-scope").textContent).toBe(
      devScopeLabel(used.scopes as string[], true)
    );
    expect(within(rowOf(never)).getByTestId("dev-credential-scope").textContent).toBe(
      devScopeLabel(never.scopes as string[], false)
    );
    expect(within(rowOf(never)).getByTestId("dev-credential-expiry").textContent).toBe(
      model(never).expiryLabel
    );
  });

  it("로그인 세션 줄은 기기 이름을 보이고, 고른 도구가 없으니 도구 칸이 없다", async () => {
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [session] });
    mount();
    const row = await screen.findByTestId(`dev-credential-row-${session.id as string}`);
    expect(row.getAttribute("data-kind")).toBe("session");
    expect(within(row).getByTestId("dev-credential-device").textContent).toBe("정하윤의 노트북");
    expect(within(row).queryByTestId("dev-credential-tool")).toBeNull();
    expect(within(row).getByTestId("dev-credential-kind").textContent).toBe(
      devCredentialRow(parseDevCredential(session), { now: NOW, formatMessage: koCopy }).kindLabel
    );
  });

  it("목록 상태: 받는 중, 오류와 다시 시도, 비었음", async () => {
    // 받는 중
    routes[`GET ${CREDENTIALS}`] = () => new Promise<Response>(() => undefined);
    const first = mount();
    expect(byId("dev-credentials-loading")).not.toBeNull();
    first.unmount();

    // 오류 → 다시 시도
    routes[`GET ${CREDENTIALS}`] = () => errorBody(null, 500);
    mount();
    const banner = await screen.findByTestId("dev-credentials-error");
    expect(banner.textContent).toContain(devAccessErrorText({ kind: "unknown" }, "list"));
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [] });
    fireEvent.click(within(banner).getByRole("button"));

    // 비었음: 한 줄과 행동 하나
    const empty = await screen.findByTestId("dev-credentials-empty");
    expect(empty).not.toBeNull();
    expect(maybe("dev-credentials-error")).toBeNull();
    fireEvent.click(byId("dev-credentials-start"));
    await waitFor(() => expect(document.activeElement).toBe(byId("dev-access-name")));
  });

  it("만들 수 없는 계정의 빈 목록에는 행동이 없다", async () => {
    routes[`GET ${ROOT}`] = () => json(policy({ policy: "off", canCreate: false }));
    mount();
    await screen.findByTestId("dev-credentials-empty");
    await screen.findByTestId("dev-access-gate");
    expect(maybe("dev-credentials-start")).toBeNull();
  });
});

describe("명령줄·AI 도구: 지우기", () => {
  const first = wireCredential({ id: "019f9b10-0000-7000-8000-0000000000d1", name: "달무리 노트북" });
  const second = wireCredential({
    id: "019f9b10-0000-7000-8000-0000000000d2",
    name: "Codex",
    tool: "codex",
  });

  const rowTestId = (wire: Record<string, unknown>) => `dev-credential-row-${wire.id as string}`;
  const trigger = (wire: Record<string, unknown>) =>
    within(byId(rowTestId(wire))).getByTestId("dev-credential-revoke");

  it("확인하기 전에는 서버에 아무것도 보내지 않고, 확인하면 그 연결만 지워진다", async () => {
    let remaining = [first, second];
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: remaining });
    routes[`DELETE ${CREDENTIALS}/${first.id as string}`] = () => {
      remaining = [second];
      return json({ id: first.id, kind: "card", revokedNow: true });
    };
    mount();
    await screen.findByTestId(rowTestId(first));

    fireEvent.click(trigger(first));
    // 묻는 중: 되돌릴 수 없고 그 도구가 바로 끊긴다고 말한다.
    const question = within(byId(rowTestId(first))).getByTestId("dev-credential-revoke-question");
    expect(question.textContent).toContain(notice("revokeWarning"));
    expect(revokeCalls()).toHaveLength(0);

    fireEvent.click(within(question).getByTestId("dev-credential-revoke-confirm"));
    await waitFor(() => expect(maybe(rowTestId(first))).toBeNull());
    expect(revokeCalls()).toHaveLength(1);
    expect(revokeCalls()[0].path).toBe(`${CREDENTIALS}/${first.id as string}`);
    // 남은 줄은 그대로다. 초점은 이웃 줄의 지우기로 간다.
    expect(maybe(rowTestId(second))).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger(second)));
    expect(byId("dev-credentials-removed").textContent).toContain("달무리 노트북");
    expect(byId("dev-credentials-removed").getAttribute("data-revoked-now")).toBe("true");
  });

  it("묻는 중 취소하면 아무것도 지워지지 않는다", async () => {
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [first] });
    mount();
    await screen.findByTestId(rowTestId(first));
    fireEvent.click(trigger(first));
    const buttons = within(
      within(byId(rowTestId(first))).getByTestId("dev-credential-revoke-question")
    ).getAllByRole("button");
    const cancel = buttons.find(
      (button) => button.getAttribute("data-testid") !== "dev-credential-revoke-confirm"
    );
    fireEvent.click(cancel as HTMLElement);
    expect(revokeCalls()).toHaveLength(0);
    expect(maybe(rowTestId(first))).not.toBeNull();
  });

  it("이미 없는 연결(404)은 그렇게 안내하고, 목록을 새로 읽어 줄을 치운다", async () => {
    let remaining = [first];
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: remaining });
    routes[`DELETE ${CREDENTIALS}/${first.id as string}`] = () => {
      remaining = [];
      return errorBody(null, 404);
    };
    mount();
    await screen.findByTestId(rowTestId(first));
    fireEvent.click(trigger(first));
    fireEvent.click(within(byId(rowTestId(first))).getByTestId("dev-credential-revoke-confirm"));

    const note = await screen.findByTestId("dev-credentials-gone");
    expect(note.textContent).toBe(devAccessErrorText({ kind: "not_found" }, "revoke"));
    await waitFor(() => expect(maybe(rowTestId(first))).toBeNull());
    expect(maybe("dev-credentials-revoke-error")).toBeNull();
  });

  it("그 밖의 실패는 줄을 지우지 않고 종류별 문장으로 말한다", async () => {
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [first] });
    routes[`DELETE ${CREDENTIALS}/${first.id as string}`] = () => errorBody(null, 429, { "Retry-After": "9" });
    mount();
    await screen.findByTestId(rowTestId(first));
    fireEvent.click(trigger(first));
    fireEvent.click(within(byId(rowTestId(first))).getByTestId("dev-credential-revoke-confirm"));

    const alert = await screen.findByTestId("dev-credentials-revoke-error");
    expect(alert.textContent).toBe(
      devAccessErrorText({ kind: "rate_limited", retryAfterSeconds: 9 }, "revoke")
    );
    expect(maybe(rowTestId(first))).not.toBeNull();
  });

  it("마지막 연결을 지우면 빈 문장으로 초점이 가고 빈 목록이 선다", async () => {
    let remaining = [first];
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: remaining });
    routes[`DELETE ${CREDENTIALS}/${first.id as string}`] = () => {
      remaining = [];
      return json({ id: first.id, kind: "card", revokedNow: false });
    };
    await mountReady();
    await screen.findByTestId(rowTestId(first));
    fireEvent.click(trigger(first));
    fireEvent.click(within(byId(rowTestId(first))).getByTestId("dev-credential-revoke-confirm"));
    await screen.findByTestId("dev-credentials-empty");
    // 이미 끝나 있던 연결이라는 사실도 그대로 말한다(`revokedNow:false`).
    expect(byId("dev-credentials-removed").getAttribute("data-revoked-now")).toBe("false");
  });
});

describe("명령줄·AI 도구: 관리자의 전체 보기", () => {
  const mine = wireCredential({ id: "019f9b10-0000-7000-8000-0000000000e1", name: "내 노트북" });
  const theirs = wireCredential({
    id: "019f9b10-0000-7000-8000-0000000000e2",
    name: "서연의 Codex",
    memberId: OTHER,
    tool: "codex",
  });
  const gone = wireCredential({
    id: "019f9b10-0000-7000-8000-0000000000e3",
    name: "나간 사람의 연결",
    memberId: GONE,
  });

  const listBy = (search: string) => (search.includes("scope=all") ? [mine, theirs, gone] : [mine]);

  beforeEach(() => {
    routes[`GET ${ROOT}`] = () => json(policy({ canManageAll: true }));
    routes[`GET ${CREDENTIALS}`] = (call) => json({ credentials: listBy(call.search) });
  });

  it("전환하면 전체를 읽고, 만든 사람 이름이 서고, 남의 줄에는 지우기가 없다", async () => {
    mount();
    await screen.findByTestId(`dev-credential-row-${mine.id as string}`);
    // 처음은 내 연결이다: 요청에 `scope=all`이 없고 남의 줄이 없다.
    expect(calls.some((call) => call.path === CREDENTIALS && call.search.includes("scope=all"))).toBe(false);
    expect(maybe(`dev-credential-row-${theirs.id as string}`)).toBeNull();

    choose("dev-credentials-scope-all");
    const other = await screen.findByTestId(`dev-credential-row-${theirs.id as string}`);
    expect(calls.some((call) => call.path === CREDENTIALS && call.search.includes("scope=all"))).toBe(true);

    expect(within(other).getByTestId("dev-credential-member").textContent).toBe(OTHER_NAME);
    expect(within(other).queryByTestId("dev-credential-revoke")).toBeNull();
    // 명부에 없는 사람은 지어낸 이름이 아니라 나간 멤버다.
    const left = byId(`dev-credential-row-${gone.id as string}`);
    expect(within(left).getByTestId("dev-credential-member").textContent).toBe(
      ko.service.formatMessage(GONE_MEMBER_LABEL_KEY)
    );
    expect(within(left).queryByTestId("dev-credential-revoke")).toBeNull();
    // 내 줄은 전체 보기에서도 지울 수 있다.
    const own = byId(`dev-credential-row-${mine.id as string}`);
    expect(within(own).getByTestId("dev-credential-member").textContent).toBe("나");
    expect(within(own).getByTestId("dev-credential-revoke")).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="dev-credential-revoke"]')).toHaveLength(1);

    // 다시 내 연결로 돌아오면 남의 줄이 사라진다.
    choose("dev-credentials-scope-mine");
    await waitFor(() => expect(maybe(`dev-credential-row-${theirs.id as string}`)).toBeNull());
  });

  it("관리자가 아니면 전환 자체가 없다", async () => {
    routes[`GET ${ROOT}`] = () => json(policy({ canManageAll: false }));
    mount();
    await screen.findByTestId(`dev-credential-row-${mine.id as string}`);
    expect(maybe("dev-credentials-scope")).toBeNull();
  });
});

describe("명령줄·AI 도구: 연결이 끊겼을 때", () => {
  it("만들기는 잠기고 사유가 연결되며, 눌러도 아무것도 보내지 않는다", async () => {
    await mountReady({ offline: true });
    const button = byId("dev-access-create");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const reasonId = button.getAttribute("aria-describedby");
    expect(reasonId).not.toBeNull();
    expect(document.getElementById(reasonId as string)).not.toBeNull();

    await submitWith();
    expect(createCalls()).toHaveLength(0);
    expect(maybe("dev-access-reveal")).toBeNull();
    // 칸은 비워지지 않는다(보내지 않았으니 지울 이유가 없다).
    expect(input("dev-access-password").value).toBe(PASSWORD);
  });

  it("지우기는 잠기고 사유가 연결되며, 눌러도 묻지 않는다", async () => {
    const row = wireCredential({ id: "019f9b10-0000-7000-8000-0000000000f1" });
    routes[`GET ${CREDENTIALS}`] = () => json({ credentials: [row] });
    mount({ offline: true });
    await screen.findByTestId(`dev-credential-row-${row.id as string}`);
    const revoke = byId("dev-credential-revoke");
    expect(revoke.getAttribute("aria-disabled")).toBe("true");
    const reasonId = revoke.getAttribute("aria-describedby");
    expect(document.getElementById(reasonId as string)).not.toBeNull();
    fireEvent.click(revoke);
    expect(maybe("dev-credential-revoke-question")).toBeNull();
    expect(revokeCalls()).toHaveLength(0);
  });
});

describe("명령줄·AI 도구: 고른 채널", () => {
  it("내가 들어간 채널이 목록으로 서고, 고른 개수를 말한다", async () => {
    await mountReady();
    expect(maybe("dev-access-channels")).toBeNull();
    fireEvent.click(byId("dev-access-restrict"));
    await screen.findByTestId("dev-access-channels");
    expect(document.querySelectorAll('[data-testid="dev-access-channels-row"]')).toHaveLength(CHANNELS.length);
    const countBefore = byId("dev-access-channels-count").textContent;
    pick(`dev-access-channels-${CH_PRODUCT}`);
    expect(byId("dev-access-channels-count").textContent).not.toBe(countBefore);
  });

  it("들어간 채널이 없으면 고를 것이 없다고 말한다", async () => {
    routes[`GET /v1/workspaces/${WS}/channels`] = () => json({ channels: [] });
    await mountReady();
    fireEvent.click(byId("dev-access-restrict"));
    await screen.findByTestId("dev-access-channels-empty");
  });

  // #5242: 옛 「채널 목록을 불러오지 못했어요. 다시 시도해 주세요.」는 원인을 말하는 한 줄이다(서버에 닿지 못함 / 그 밖).
  it("채널 목록을 못 받으면 제목 뒤에 원인이 붙은 한 줄이 선다", async () => {
    const cases: [number, string][] = [
      [502, "채널 목록을 불러오지 못했어요. 서버에 닿지 못했어요."],
      [500, "채널 목록을 불러오지 못했어요. 문제가 생겼어요."],
    ];
    for (const [status, sentence] of cases) {
      routes[`GET /v1/workspaces/${WS}/channels`] = () => errorBody(null, status);
      const view = await mountReady({ korean: true });
      fireEvent.click(byId("dev-access-restrict"));
      const banner = await screen.findByTestId("dev-access-channels-error");
      expect(banner.getAttribute("role")).toBe("alert");
      expect(banner.textContent).toContain(sentence);
      expect(banner.textContent).not.toMatch(/\d{3}/);
      view.unmount();
    }
  });

  it("채널 목록을 못 받으면 다시 시도로 이어진다", async () => {
    routes[`GET /v1/workspaces/${WS}/channels`] = () => errorBody(null, 500);
    await mountReady();
    fireEvent.click(byId("dev-access-restrict"));
    const banner = await screen.findByTestId("dev-access-channels-error");
    routes[`GET /v1/workspaces/${WS}/channels`] = () => json({ channels: CHANNELS });
    fireEvent.click(within(banner).getByRole("button"));
    await screen.findByTestId("dev-access-channels");
  });
});

describe("#7492 연결 결과 창(D7)", () => {
  it("이름·도구·범위·만료 4개 사실 타일과 값·복사·저장 확인을 구분하고, 복사 1회에 기존 값 1개가 복사되며 우회 닫기가 0건이다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    await createAndReveal();
    const dialog = byId("dev-access-reveal");
    const header = dialog.querySelector("[data-dialog-header]");
    const body = dialog.querySelector("[data-dialog-body]");
    const footer = dialog.querySelector("[data-dialog-footer]");
    expect(header).not.toBeNull();
    expect(body).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(header?.querySelector("[data-dialog-close]")).toBeNull();
    expect(header?.className).not.toContain("border-b");
    expect(footer?.className).not.toContain("border-t");
    expect(body?.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);

    // 이름 · 도구 · 범위 · 만료 4개 사실 타일(<dl>).
    const facts = byId("dev-access-reveal-facts");
    expect(facts.tagName).toBe("DL");
    const items = facts.querySelectorAll("[data-dialog-fact]");
    expect(items).toHaveLength(4);
    expect(facts.textContent).toContain("Claude Code");

    // 값·복사 구역과 저장 확인(DialogFooter)이 구분된다.
    const secretBlock = byId("dev-access-secret");
    const copyButton = byId("hosted-secret-copy");
    const doneButton = byId("hosted-secret-done");
    expect(secretBlock.contains(copyButton)).toBe(true);
    expect(secretBlock.contains(doneButton)).toBe(false);
    expect(footer?.contains(doneButton)).toBe(true);

    // 복사 1회에 기존 값 1개가 복사된다.
    fireEvent.click(copyButton);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(TOKEN);
  });
});

describe("#7457 연결 안내에서 코딩 도구별 명령과 프롬프트 복사하기", () => {
  it("정책이 꺼져 있어도 항상 보이는 카드에 4개 탭이 서고, 직접 명령은 만든 직후 창에만 1개다", async () => {
    routes[`GET ${ROOT}`] = () => json(policy({ policy: "off", canCreate: false }));
    mount();
    await screen.findByTestId("dev-access-gate");

    const guide = byId("dev-access-guide");
    const tabs = within(guide).getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("data-testid"))).toEqual([
      "dev-guide-tab-claude_code",
      "dev-guide-tab-codex",
      "dev-guide-tab-grok_build",
      "dev-guide-tab-antigravity",
    ]);
    expect(maybe("dev-guide-tab-cli")).toBeNull();
    expect(guide.textContent).not.toContain("직접 명령");
    cleanup();

    routes[`GET ${ROOT}`] = () => json(policy());
    await createAndReveal();
    const reveal = byId("dev-access-reveal");
    expect(within(reveal).getAllByTestId("dev-command-tab-cli")).toHaveLength(1);
    expect(within(byId("dev-access-guide")).queryByTestId("dev-guide-tab-cli")).toBeNull();
  });

  it("배포 전에는 oort mcp 안내가 0개이고, 환경 변수 방식은 접혀 있으며 백업 주의를 보이고 복사 글에 비밀이 0건이다", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(async (text: string) => {
          copied.push(text);
        }),
      },
      configurable: true,
    });

    await mountReady();
    const guide = byId("dev-access-guide");

    for (const tool of ["claude_code", "codex", "grok_build", "antigravity"] as const) {
      fireEvent.click(byId(`dev-guide-tab-${tool}`));
      expect(within(guide).queryByTestId("dev-guide-cli-method"), tool).toBeNull();
      expect(guide.textContent, tool).not.toContain("oort mcp");
    }

    // Claude Code: 환경 변수 방식 기본 접힘 + 주의 표시 + 펼치면 명령·설정·프롬프트 복사 가능
    fireEvent.click(byId("dev-guide-tab-claude_code"));
    const claudeDetails = byId("dev-guide-env-details") as HTMLDetailsElement;
    expect(claudeDetails.open).toBe(false);
    expect(byId("dev-guide-backup-warning").textContent).toContain(".mcp.json");
    expect(byId("dev-guide-backup-warning").textContent).toContain("환경 변수");
    expect(byId("dev-guide-backup-warning").textContent).toContain("다른 프로그램");
    fireEvent.click(byId("dev-guide-env-summary"));
    for (const btn of within(byId("dev-guide-env-body")).getAllByRole("button")) {
      fireEvent.click(btn);
    }

    // Codex CLI: 환경 변수 방식 기본 접힘 + ~/.codex/config.toml 백업 주의 + 환경 변수 상속 주의
    fireEvent.click(byId("dev-guide-tab-codex"));
    const codexDetails = byId("dev-guide-env-details") as HTMLDetailsElement;
    expect(codexDetails.open).toBe(false);
    expect(byId("dev-guide-backup-warning").textContent).toContain("~/.codex/config.toml");
    expect(byId("dev-guide-backup-warning").textContent).toContain("백업");
    expect(byId("dev-guide-backup-warning").textContent).toContain("환경 변수");
    expect(byId("dev-guide-backup-warning").textContent).toContain("다른 프로그램");
    fireEvent.click(byId("dev-guide-env-summary"));
    for (const btn of within(byId("dev-guide-env-body")).getAllByRole("button")) {
      fireEvent.click(btn);
    }

    await waitFor(() => expect(copied.length).toBeGreaterThanOrEqual(8));
    for (const text of copied) {
      expect(text).not.toContain(SECRET_TAIL);
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toMatch(/momo_dev_v1\.|momo_devr_v1\.|--header|(^|\s)-H\s/);
    }

    // 만든 직후 창에서도 Claude Code와 Codex 모두 환경 변수 상속 주의를 공통으로 보인다.
    cleanup();
    await createAndReveal();
    fireEvent.click(byId("dev-command-tab-claude_code"));
    expect(byId("dev-command-env-warning").textContent).toContain("환경 변수");
    expect(byId("dev-command-env-warning").textContent).toContain("다른 프로그램");
    fireEvent.click(byId("dev-command-tab-codex"));
    expect(byId("dev-command-env-warning").textContent).toContain("~/.codex/config.toml");
    expect(byId("dev-command-env-warning").textContent).toContain("백업");
    expect(byId("dev-command-env-warning").textContent).toContain("환경 변수");
    expect(byId("dev-command-env-warning").textContent).toContain("다른 프로그램");
  });

  it("확인 안 된 방식은 탭을 남기고 「아직 확인하지 못했어요」와 문서로 안내하며 추정 명령과 플러그인 설치 단추가 0개다", async () => {
    await mountReady();
    const guide = byId("dev-access-guide");

    for (const tool of ["grok_build", "antigravity"] as const) {
      fireEvent.click(byId(`dev-guide-tab-${tool}`));
      const box = byId("dev-guide-unverified");
      expect(box.textContent, tool).toContain("아직 확인하지 못했어요");
      const link = within(box).getByTestId("dev-guide-docs-link") as HTMLAnchorElement;
      expect(link.getAttribute("href"), tool).toBe("https://app.oor7.com/docs/ko/coding-tools/");
      expect(within(byId("dev-guide-panel")).queryAllByRole("button"), tool).toHaveLength(0);
      expect(byId("dev-guide-panel").querySelectorAll("pre"), tool).toHaveLength(0);
    }

    // 플러그인 설치 단추는 전체 카드 어디에도 0개
    expect(guide.textContent).not.toContain("플러그인 설치");

    // 만든 직후 창에서도 확인 안 된 탭은 추정 명령 0개
    await createAndReveal();
    for (const tool of ["grok_build", "antigravity"] as const) {
      fireEvent.click(byId(`dev-command-tab-${tool}`));
      expect(byId("dev-command-unverified").textContent, tool).toContain("아직 확인하지 못했어요");
      expect(byId("dev-command-panel").querySelectorAll("pre"), tool).toHaveLength(0);
    }
  });

  it("배포 후(cliVerified) 두 화면이 공용 표를 따르고 Antigravity는 전용 명령만, 직접 명령 curl은 전용 탭에만 있다", async () => {
    routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
    await mountReady({ cliVerified: true });

    // (1) 상시 안내 카드
    fireEvent.click(byId("dev-guide-tab-claude_code"));
    const cliBlock = byId("dev-guide-cli-method");
    const envSection = byId("dev-guide-env-section");
    expect(cliBlock.compareDocumentPosition(envSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(byId("dev-guide-cli-add").textContent).toContain("claude mcp add --scope user oort -- oort mcp");
    expect((byId("dev-guide-env-details") as HTMLDetailsElement).open).toBe(false);
    expect(byId("dev-guide-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-guide-tab-codex"));
    expect(byId("dev-guide-cli-add").textContent).toContain("codex mcp add oort -- oort mcp");
    expect(byId("dev-guide-cli-warning").textContent).toContain("~/.codex/config.toml");
    expect(byId("dev-guide-backup-warning").textContent).toContain("환경 변수");
    expect(byId("dev-guide-backup-warning").textContent).toContain("다른 프로그램");
    expect((byId("dev-guide-env-details") as HTMLDetailsElement).open).toBe(false);
    expect(byId("dev-guide-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-guide-tab-antigravity"));
    expect(byId("dev-guide-cli-add").textContent).toContain("agy mcp add oort oort mcp");
    expect(maybe("dev-guide-env-section")).toBeNull();
    expect(byId("dev-guide-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-guide-tab-grok_build"));
    expect(byId("dev-guide-unverified").textContent).toContain("아직 확인하지 못했어요");
    expect(byId("dev-guide-panel").querySelectorAll("pre")).toHaveLength(0);
    expect(byId("dev-guide-panel").textContent).not.toContain("curl");

    // (2) 만든 직후 창도 공용 표를 따르고, 직접 명령(curl)은 전용 cli 탭에만 있다.
    await submitWith();
    await screen.findByTestId("dev-access-reveal");

    fireEvent.click(byId("dev-command-tab-claude_code"));
    const revealCliBlock = byId("dev-command-option-stdio");
    const revealEnvBlock = byId("dev-command-option-env");
    expect(
      revealCliBlock.compareDocumentPosition(revealEnvBlock) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(revealCliBlock.textContent).toContain("claude mcp add --scope user oort -- oort mcp");
    expect((byId("dev-command-env-details") as HTMLDetailsElement).open).toBe(false);
    expect(byId("dev-command-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-command-tab-codex"));
    expect(byId("dev-command-option-stdio").textContent).toContain("codex mcp add oort -- oort mcp");
    expect(byId("dev-command-cli-warning").textContent).toContain("~/.codex/config.toml");
    expect(byId("dev-command-env-warning").textContent).toContain("환경 변수");
    expect(byId("dev-command-env-warning").textContent).toContain("다른 프로그램");
    expect((byId("dev-command-env-details") as HTMLDetailsElement).open).toBe(false);
    expect(byId("dev-command-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-command-tab-antigravity"));
    expect(byId("dev-command-option-stdio").textContent).toContain("agy mcp add oort oort mcp");
    expect(byId("dev-command-cli-warning").textContent).toContain("agy mcp list");
    expect(maybe("dev-command-option-env")).toBeNull();
    expect(maybe("dev-command-option-helper")).toBeNull();
    expect(byId("dev-command-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-command-tab-grok_build"));
    expect(byId("dev-command-unverified").textContent).toContain("아직 확인하지 못했어요");
    expect(byId("dev-command-panel").querySelectorAll("pre")).toHaveLength(0);
    expect(byId("dev-command-panel").textContent).not.toContain("curl");

    fireEvent.click(byId("dev-command-tab-cli"));
    expect(byId("dev-command-panel").textContent).toContain("curl");
    expect(byId("dev-command-panel").textContent).toContain(`/v1/workspaces/${WS}/dev-access/self`);
  });

  it("외부 HTTP 주소에서는 두 화면 모두 명령·설정·프롬프트 복사가 사라지고 HTTPS와 로컬 루프백에서는 남는다", async () => {
    // (1) 외부 HTTP 주소 (LAN IP, 원격 도메인): 배포 전·후 모두 두 화면 전 탭에서 차단
    for (const insecureOrigin of ["http://192.168.1.25:28000", "http://oort.example.com"]) {
      for (const cliVerified of [false, true]) {
        setServerBase(insecureOrigin);
        routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
        await mountReady({ cliVerified });

        for (const tool of ["claude_code", "codex", "grok_build", "antigravity"] as const) {
          fireEvent.click(byId(`dev-guide-tab-${tool}`));
          const guidePanel = byId("dev-guide-panel");
          expect(within(guidePanel).getByTestId("dev-guide-unavailable"), `${insecureOrigin} guide ${tool}`).not.toBeNull();
          expect(guidePanel.querySelectorAll("pre"), `${insecureOrigin} guide pre ${tool}`).toHaveLength(0);
          expect(within(guidePanel).queryAllByRole("button"), `${insecureOrigin} guide btn ${tool}`).toHaveLength(0);
          expect(guidePanel.textContent, `${insecureOrigin} guide url ${tool}`).not.toContain(insecureOrigin);
        }

        await submitWith();
        await screen.findByTestId("dev-access-reveal");

        for (const tool of ["claude_code", "codex", "grok_build", "antigravity", "cli"] as const) {
          fireEvent.click(byId(`dev-command-tab-${tool}`));
          const commandPanel = byId("dev-command-panel");
          expect(within(commandPanel).getByTestId("dev-command-unavailable"), `${insecureOrigin} reveal ${tool}`).not.toBeNull();
          expect(commandPanel.querySelectorAll("pre"), `${insecureOrigin} reveal pre ${tool}`).toHaveLength(0);
          expect(within(commandPanel).queryAllByRole("button"), `${insecureOrigin} reveal btn ${tool}`).toHaveLength(0);
          expect(commandPanel.textContent, `${insecureOrigin} reveal url ${tool}`).not.toContain(insecureOrigin);
        }

        cleanup();
      }
    }

    // (2) HTTPS와 로컬 루프백 HTTP에서는 두 화면 모두 명령·설정·프롬프트 복사가 남는다.
    for (const safeOrigin of [
      "https://oort.example.com",
      "http://127.0.0.1:18000",
      "http://[::1]:3000",
      "http://localhost:3000",
    ]) {
      setServerBase(safeOrigin);
      routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
      await mountReady();

      for (const tool of ["claude_code", "codex"] as const) {
        fireEvent.click(byId(`dev-guide-tab-${tool}`));
        expect(maybe("dev-guide-unavailable"), `${safeOrigin} guide ${tool}`).toBeNull();
        fireEvent.click(byId("dev-guide-env-summary"));
        const guideBody = byId("dev-guide-env-body");
        expect(guideBody.querySelectorAll("pre").length, `${safeOrigin} guide pre ${tool}`).toBe(4);
        expect(within(guideBody).getAllByRole("button").length, `${safeOrigin} guide btn ${tool}`).toBe(4);
        expect(guideBody.textContent, `${safeOrigin} guide origin ${tool}`).toContain(`${safeOrigin}/v1/mcp/me`);
      }

      await submitWith();
      await screen.findByTestId("dev-access-reveal");

      for (const tool of ["claude_code", "codex"] as const) {
        fireEvent.click(byId(`dev-command-tab-${tool}`));
        const commandPanel = byId("dev-command-panel");
        expect(within(commandPanel).queryByTestId("dev-command-unavailable"), `${safeOrigin} reveal ${tool}`).toBeNull();
        expect(commandPanel.querySelectorAll("pre").length, `${safeOrigin} reveal pre ${tool}`).toBe(4);
        expect(within(commandPanel).getAllByRole("button").length, `${safeOrigin} reveal btn ${tool}`).toBe(4);
        expect(commandPanel.textContent, `${safeOrigin} reveal origin ${tool}`).toContain(`${safeOrigin}/v1/mcp/me`);
      }

      fireEvent.click(byId("dev-command-tab-cli"));
      const cliPanel = byId("dev-command-panel");
      expect(within(cliPanel).queryByTestId("dev-command-unavailable"), `${safeOrigin} reveal cli`).toBeNull();
      expect(cliPanel.querySelectorAll("pre").length, `${safeOrigin} reveal cli pre`).toBeGreaterThanOrEqual(2);
      expect(within(cliPanel).getAllByRole("button").length, `${safeOrigin} reveal cli btn`).toBeGreaterThanOrEqual(2);
      expect(cliPanel.textContent, `${safeOrigin} reveal cli origin`).toContain(
        `${safeOrigin}/v1/workspaces/${WS}/dev-access/self`
      );

      cleanup();
    }
  });

  it("키보드 화살표로 4개 탭을 이동하고, 영어 화면(en-US)에 새 한글 문구는 0개다", async () => {
    await mountReady({ korean: false });
    const guide = byId("dev-access-guide");
    const hangul = /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/;

    // 화살표 키 순환 이동
    const firstTab = byId("dev-guide-tab-claude_code");
    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: "ArrowRight" });
    expect(document.activeElement).toBe(byId("dev-guide-tab-codex"));
    fireEvent.keyDown(byId("dev-guide-tab-codex"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(byId("dev-guide-tab-grok_build"));
    fireEvent.keyDown(byId("dev-guide-tab-grok_build"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(byId("dev-guide-tab-antigravity"));

    // 영어 화면 4개 탭 전수 한글 0자 + 영어 문서 링크
    for (const tool of ["claude_code", "codex", "grok_build", "antigravity"] as const) {
      fireEvent.click(byId(`dev-guide-tab-${tool}`));
      const summary = within(guide).queryByTestId("dev-guide-env-summary");
      if (summary) fireEvent.click(summary);
      expect(guide.textContent, tool).not.toMatch(hangul);
      const link = within(guide).getByTestId("dev-guide-docs-link") as HTMLAnchorElement;
      expect(link.getAttribute("href"), tool).toBe("https://app.oor7.com/docs/en/coding-tools/");
    }
  });

  it("확인된 명령과 프롬프트는 공용 표와 안내 문서(ko/en coding-tools.md)의 글자가 같다", () => {
    const koDocPath = resolve(process.cwd(), "../site/docs/ko/coding-tools.md");
    const enDocPath = resolve(process.cwd(), "../site/docs/en/coding-tools.md");
    const extractBlocks = (md: string) => {
      const blocks: string[] = [];
      const re = /```[a-z]*\n([\s\S]*?)```/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(md)) !== null) {
        blocks.push(match[1].replace(/\n$/, ""));
      }
      return blocks;
    };
    const koBlocks = extractBlocks(readFileSync(koDocPath, "utf8"));
    const enBlocks = extractBlocks(readFileSync(enDocPath, "utf8"));

    const koSvc = createLocaleService({
      ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
      catalog: koCatalog,
    });
    const enSvc = createLocaleService({
      ...resolveLocaleContext("en-US", { languages: ["en-US"] }),
      catalog: enCatalog,
    });

    expect(koBlocks).toContain(CONFIRMED_ENV_EXPORT_COMMAND);
    expect(enBlocks).toContain(CONFIRMED_ENV_EXPORT_COMMAND);
    expect(koBlocks).toContain(claudeEnvAddCommand("<서버 주소>"));
    expect(enBlocks).toContain(claudeEnvAddCommand("<server-url>"));
    expect(koBlocks).toContain(codexEnvAddCommand("<서버 주소>"));
    expect(enBlocks).toContain(codexEnvAddCommand("<server-url>"));
    for (const cmd of Object.values(CONFIRMED_CLI_ADD_COMMANDS)) {
      expect(koBlocks).toContain(cmd);
      expect(enBlocks).toContain(cmd);
    }
    expect(koBlocks).toContain(formatDevGuidePrompt(koSvc.formatMessage, "with_cli", "<서버 주소>"));
    expect(koBlocks).toContain(formatDevGuidePrompt(koSvc.formatMessage, "without_cli", "<서버 주소>"));
    expect(enBlocks).toContain(formatDevGuidePrompt(enSvc.formatMessage, "with_cli", "<server-url>"));
    expect(enBlocks).toContain(formatDevGuidePrompt(enSvc.formatMessage, "without_cli", "<server-url>"));
  });
});

// ===========================================================================================

describe("명령줄·AI 도구: 프로젝트 하나로 좁히기 (ADR-0236 D9)", () => {
  // 모양은 서버의 시험(`project_connection_pg.rs`)과 DTO에서 옮겼다.
  const PAY = "00000000-0000-7000-8000-000000000301";
  const WORK = ["dev:identity", "dev:work:read", "dev:work:write"];
  const project = (id: string, name: string) => ({
    id, name, goal: null, state: "active", maxActiveSteps: 3, paused: false, myRole: "member", createdByMemberId: ME, createdAtMs: 1, archivedAtMs: null,
  });
  function withProjects(allowedScopes: string[] = [...DEV_READ_WRITE_SCOPES, "dev:work:read", "dev:work:write"]) {
    routes[`GET ${ROOT}`] = () => json(policy({ canManageAll: true, allowedScopes, guestsAllowed: true }));
    routes[`GET /v1/workspaces/${WS}/projects`] = ({ search }) => json({ projects: search.includes("archived") ? [] : [project(PAY, "결제 새로 짓기")], nextCursor: null });
  }

  it("프로젝트를 고르면 앞서 고른 보내기와 채널은 실리지 않고 업무 범위만 간다", async () => {
    withProjects();
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: WORK, projectId: PAY }), 201);
    await mountReady();
    pick("dev-access-preset-read_write");
    fireEvent.click(byId("dev-access-restrict"));
    await screen.findByTestId("dev-access-channels");
    pick(`dev-access-channels-${CH_GENERAL}`);
    chooseListbox(await screen.findByTestId("dev-access-project"), PAY);
    expect(maybe("dev-access-preset")).toBeNull();
    await submitWith();
    const reveal = await screen.findByTestId("dev-access-reveal");
    expect(createCalls()[0].body).toEqual({ name: devToolLabel("claude_code"), tool: "claude_code", projectId: PAY, scopes: WORK, currentPassword: PASSWORD });
    expect(within(reveal).getByTestId("dev-access-reveal-facts").textContent).toContain("결제 새로 짓기");
  });

  it("진행하고 넘기는 범위를 아는 서버에는 그 범위까지 싣고, 이름도 그렇게 선다", async () => {
    const all = [...WORK, "dev:work:report"];
    withProjects([...DEV_READ_WRITE_SCOPES, ...all.slice(1)]);
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: all, projectId: PAY }), 201);
    await mountReady();
    chooseListbox(await screen.findByTestId("dev-access-project"), PAY);
    await submitWith();
    expect((await screen.findByTestId("dev-access-reveal-facts")).textContent).toContain("업무 진행하고 넘기기");
    expect(createCalls()[0].body?.scopes).toEqual(all);
  });

  it("고른 프로젝트를 잃으면 다시 고를 때까지 아무것도 보내지 않는다", async () => {
    withProjects();
    routes[`POST ${CREDENTIALS}`] = () => errorBody(null, 404);
    await mountReady();
    chooseListbox(await screen.findByTestId("dev-access-project"), PAY);
    await submitWith();
    await screen.findByRole("alert");
    expect(maybe("dev-access-create-error")).toBeNull();
    expect(maybe("dev-access-preset")).toBeNull();
    await submitWith();
    await flushMacrotask();
    expect(createCalls()).toHaveLength(1);
    // 고르지 않기로 스스로 정하면 지금까지의 연결이다.
    routes[`POST ${CREDENTIALS}`] = () => json(created(), 201);
    chooseListbox(byId("dev-access-project"), "none");
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(createCalls()[1].body).toEqual({ name: devToolLabel("claude_code"), tool: "claude_code", currentPassword: PASSWORD });
  });

  it("프로젝트 화면에서 오면 그 프로젝트가 골라져 있고, 초점이 그 칸에서 시작한다. 고르지 않고 보내도 그 프로젝트로 좁혀진다", async () => {
    withProjects();
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: WORK, projectId: PAY }), 201);
    await mountReady({ fromProject: PAY.toUpperCase() });
    const field = byId("dev-access-project");
    expect(document.activeElement).toBe(field);
    await waitFor(() => expect(field.textContent).toContain("결제 새로 짓기"));
    // 메시지의 범위와 채널은 함께 고를 수 없다.
    expect([maybe("dev-access-preset"), maybe("dev-access-restrict")]).toEqual([null, null]);
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(createCalls()[0].body).toMatchObject({ scopes: WORK });
    expect(String(createCalls()[0].body?.projectId).toLowerCase()).toBe(PAY);
  });

  it("건네받은 프로젝트를 쓸 수 없거나 아직 읽지 못했으면, 고르지 않은 것으로 바꿔 보내지 않는다", async () => {
    withProjects();
    await mountReady({ fromProject: "00000000-0000-7000-8000-000000000399" });
    expect((await screen.findByRole("alert")).textContent).toBe("이 프로젝트를 이제 쓸 수 없어요. 다시 골라 주세요.");
    await submitWith();
    await flushMacrotask();
    expect(createCalls()).toHaveLength(0);
    cleanup();
    routes[`GET /v1/workspaces/${WS}/projects`] = () => new Promise<Response>(() => {}) as never;
    await mountReady({ fromProject: PAY });
    // 이름을 모르는 것을 「고르지 않음」으로 그리지 않는다.
    expect(byId("dev-access-project").textContent).not.toContain("고르지 않음");
    await submitWith();
    await flushMacrotask();
    expect(createCalls()).toHaveLength(0);
  });

  it("이은 뒤에 시킬 말은 업무를 진행할 수 있는 프로젝트 연결에만 서고, 명령을 직접 치는 탭에는 없다", async () => {
    const all = [...WORK, "dev:work:report"];
    withProjects([...DEV_READ_WRITE_SCOPES, ...all.slice(1)]);
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: all, projectId: PAY }), 201);
    await mountReady({ fromProject: PAY });
    await waitFor(() => expect(byId("dev-access-project").textContent).toContain("결제 새로 짓기"));
    await submitWith();
    expect((await screen.findByTestId("dev-access-next")).textContent).toBe("도구에게 「다음 업무 해 줘」라고 말해 보세요.");
    fireEvent.click(byId("dev-command-tab-cli"));
    expect(maybe("dev-access-next")).toBeNull();
    cleanup();
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: WORK, projectId: PAY }), 201);
    await mountReady({ fromProject: PAY });
    await waitFor(() => expect(byId("dev-access-project").textContent).toContain("결제 새로 짓기"));
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(maybe("dev-access-next")).toBeNull();
  });

  it("업무 범위가 막혀 있으면 묻지 않고, 만들기만 막혔으면 보기만 싣는다", async () => {
    withProjects([...DEV_READ_WRITE_SCOPES]);
    await mountReady();
    await flushMacrotask();
    expect(maybe("dev-access-project")).toBeNull();
    cleanup();
    withProjects([...DEV_READ_SCOPES, "dev:work:read"]);
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: WORK.slice(0, 2), projectId: PAY }), 201);
    await mountReady();
    chooseListbox(await screen.findByTestId("dev-access-project"), PAY);
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    expect(createCalls()[0].body?.scopes).toEqual(["dev:identity", "dev:work:read"]);
  });

  it("내 줄에는 프로젝트 이름이, 남의 줄에는 한정이 있다는 것까지만 선다", async () => {
    withProjects();
    const mine = wireCredential({ id: "c1", scopes: WORK, projectRestricted: true, projectId: PAY });
    const theirs = wireCredential({ id: "c2", memberId: OTHER, scopes: WORK, projectRestricted: true });
    routes[`GET ${CREDENTIALS}`] = ({ search }) => json({ credentials: search.includes("all") ? [mine, theirs] : [mine] });
    await mountReady();
    fireEvent.click(await screen.findByTestId("dev-credentials-scope-all"));
    const row = await screen.findByTestId("dev-credential-row-c2");
    await waitFor(() => expect(byId("dev-credential-row-c1").textContent).toContain("결제 새로 짓기"));
    expect(row.textContent).toContain("한 프로젝트만");
    expect(row.textContent).not.toContain("결제 새로 짓기");
  });

  it("붙인 연결은 이름이 모두 같아서 번호의 끝 네 자리와 「이 맥」으로 가른다 (#8080)", async () => {
    withProjects();
    const id = (tail: string) => `00000000-0000-7000-8000-00000000${tail}`;
    const mine = (tail: string) => wireCredential({ id: id(tail), name: "Claude Code · 맥", scopes: WORK, projectRestricted: true, projectId: PAY });
    const theirs = wireCredential({ id: id("33cc"), memberId: OTHER, scopes: WORK, projectRestricted: true });
    routes[`GET ${CREDENTIALS}`] = ({ search }) => json({ credentials: search.includes("all") ? [mine("11aa"), mine("22bb"), theirs] : [mine("11aa"), mine("22bb")] });
    attached.rows = [{ connectionId: id("11aa").toUpperCase() }, { connectionId: id("33cc") }];
    try {
      await mountReady();
      fireEvent.click(await screen.findByTestId("dev-credentials-scope-all"));
      await screen.findByTestId(`dev-credential-row-${id("33cc")}`);
      const facts = (tail: string) => {
        const row = within(byId(`dev-credential-row-${id(tail)}`));
        return [row.queryByTestId("dev-credential-device")?.textContent ?? null, row.queryByTestId("dev-credential-number")?.textContent ?? null];
      };
      // 남의 줄에는 이 맥의 사실도 번호도 붙지 않는다.
      expect([facts("11aa"), facts("22bb"), facts("33cc")]).toEqual([["이 맥", "…11aa"], [null, "…22bb"], [null, null]]);
    } finally {
      attached.rows = null;
    }
  });

  it("배포 후(cliVerified) 프로젝트로 좁힌 연결은 저장소 폴더에 붙이라고 안내한다 (#8080)", async () => {
    const all = [...WORK, "dev:work:report"];
    withProjects([...DEV_READ_WRITE_SCOPES, ...all.slice(1)]);
    routes[`POST ${CREDENTIALS}`] = () => json(created({ scopes: all, projectId: PAY }), 201);
    await mountReady({ fromProject: PAY, cliVerified: true });
    await waitFor(() => expect(byId("dev-access-project").textContent).toContain("결제 새로 짓기"));
    await submitWith();
    await screen.findByTestId("dev-access-reveal");
    for (const tool of ["claude_code", "codex", "antigravity", "cli"] as const) {
      fireEvent.click(byId(`dev-command-tab-${tool}`));
      const stdio = byId("dev-command-option-stdio").textContent!;
      expect(stdio, tool).toContain("oort login --here --server ");
      expect(stdio, tool).toContain("저장소의 맨 위 폴더에서");
      if (tool !== "cli") expect(stdio, tool).toContain(`oort mcp --tool ${tool}`);
      // 하나의 로그인으로 쓰는 길은 이 연결을 거절한다.
      expect(byId("dev-command-panel").textContent, tool).not.toMatch(/--anywhere|oort token/);
    }
  });
});
