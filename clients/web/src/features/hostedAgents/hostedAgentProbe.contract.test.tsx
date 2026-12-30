// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_AGENT_SIGNATURES } from "@momo/core/features/hostedAgents/detect";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { ExternalPresetPicker } from "@/features/aiHub/ExternalPresetPicker";
import { GrokBotInvite } from "./GrokBotInvite";

// =============================================================================
// 이 맥에 무엇이 깔려 있는지(#8092).
//
// 1. 셸과 코어가 표를 나눠 갖는다. 셸의 시험(`detect.rs`)과 같은 파일을 읽어, 한쪽만 고치면 붉어진다.
// 2. 결과는 이 맥 밖으로 나가지 않는다. 진짜 다리(`lib/tauri.ts`)와 진짜 훅으로 두 화면을 세우고, 나가는
//    길과 남는 길을 모두 엿들어 결과의 글자가 하나도 없는지 본다. 그리고 결과를 읽는 파일을 닫힌 목록으로 둔다.
// =============================================================================

const REPO = resolve(__dirname, "../../../../..");
const shell = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: shell.invoke }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  IS_TAURI: true,
}));

describe("셸의 표와 코어의 표", () => {
  it("줄 · 차례 · 글자가 같고, 경로가 없는 줄은 셸이 번들 id로만 정한다", () => {
    const shared = JSON.parse(readFileSync(join(REPO, "clients/desktop/src-tauri/tests/fixtures/hosted_agents.json"), "utf8")) as unknown;
    expect(
      HOSTED_AGENT_SIGNATURES.map(({ id, bundlePaths, bundleIds, processNames }) => ({
        id, bundlePaths, bundleIds, processNames, byIdOnly: bundlePaths.length === 0,
      }))
    ).toEqual(shared);
  });
});

describe("결과는 이 맥 밖으로 나가지 않는다", () => {
  const WS = "00000000-0000-7000-8000-000000000001";
  const session = {
    session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS, displayName: "이서연", handle: "seoyeon" } },
    workspaceId: WS,
  } as unknown as SessionContextValue;

  let out: string[] = [];
  let requests: string[] = [];
  let client: QueryClient;
  let host: HTMLElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  beforeEach(() => {
    out = [];
    requests = [];
    const text = (value: unknown): string =>
      value instanceof Headers ? JSON.stringify([...value]) : value instanceof Error ? String(value.stack) : typeof value === "string" ? value : JSON.stringify(value) ?? "";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      out.push(String(input), text(init?.headers), text(init?.body));
      return new Response(JSON.stringify({ connections: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const never = (name: string) => vi.fn(function () { throw new Error(`${name}을 열었다`); });
    vi.stubGlobal("XMLHttpRequest", never("XMLHttpRequest"));
    vi.stubGlobal("WebSocket", never("WebSocket"));
    vi.stubGlobal("EventSource", never("EventSource"));
    Object.defineProperty(navigator, "sendBeacon", { value: never("sendBeacon"), configurable: true });
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void out.push(...args.map(text)));
    }
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => void out.push(key, value));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    shell.invoke.mockReset();
  });

  async function openBoth(answer: () => Promise<unknown>) {
    shell.invoke.mockImplementation(answer);
    act(() => {
      root.render(
        createElement(QueryClientProvider, { client },
          createElement(SessionProvider, { value: session },
            createElement(GrokBotInvite, { mayCreate: true, offline: false, members: [], onLaunch: () => {} }),
            createElement(ExternalPresetPicker, { open: true, onOpenChange: () => {}, onChoose: () => {} })))
      );
    });
    await waitFor(() => expect(shell.invoke).toHaveBeenCalledTimes(2));
    await act(() => new Promise((done) => setTimeout(done, 20)));
    // 셸에는 이름 하나만 건넨다: 경로도 id도 웹뷰가 정하지 못한다.
    for (const call of shell.invoke.mock.calls) expect(call).toEqual(["detect_hosted_agents", undefined]);
    out.push(JSON.stringify(client.getQueryCache().getAll().map((query) => [query.queryKey, query.state])));
  }
  const mac = (...found: string[]) => () =>
    Promise.resolve(["muse", "dots", "grok"].map((id) => ({ id, bundlePresent: found.includes(id), processRunning: found.includes(id) })));

  const LEAK = /muse|dots|grok|chatgpt|뮤즈|닷츠|그록봇|com\.meta|com\.openai|com\.anysphere|bundlePresent|processRunning/i;

  it("셋을 모두 찾아도 나가는 글 · 남는 글 · 기록에 결과가 없다", async () => {
    await openBoth(mac("muse", "dots", "grok"));
    // 엿듣는 것이 헛돌지 않았는지: 그록봇 줄은 지금처럼 연결 목록을 한 번 묻는다.
    expect(requests).toEqual([expect.stringMatching(new RegExp(`^GET .*/v1/workspaces/${WS}/hosted-agent-connections$`))]);
    expect(out.join("\n")).not.toMatch(LEAK);
  });

  it.each([
    ["뮤즈와 닷츠만 찾음", mac("muse", "dots")],
    ["없음", mac()],
    ["셸이 거절함", () => Promise.reject(new Error("muse com.meta.endo"))],
  ])("%s: 요청이 0이고 기록도 남지 않는다", async (_name, answer) => {
    await openBoth(answer);
    expect(requests).toEqual([]);
    expect(out.join("\n")).not.toMatch(LEAK);
  });

  // 새로 읽는 곳은 여기에 이름을 올려야 한다. 올릴 때 그 화면의 요청과 기록에 결과가 실리지 않는지 함께 본다.
  it("결과를 읽는 제품 파일은 이 여섯뿐이고, 읽는 곳은 보내거나 남기지 않는다", () => {
    const files = ["clients/web/src", "clients/mobile/src", "packages/momo-core/src"].flatMap((base) =>
      (readdirSync(join(REPO, base), { recursive: true }) as string[])
        .filter((name) => /\.[jt]sx?$/.test(name) && !/\.(?:test|spec)\.[jt]sx?$/.test(name))
        .map((name) => join(REPO, base, name))
    );
    const readers = files
      .map((path) => ({ path: relative(REPO, path), code: readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "") }))
      .filter(({ code }) => /detect_hosted_agents|detectHostedAgents|HostedAgentProbe\b|hostedAgent(?:Found|Detected)|foundAssistants|bundlePresent|processRunning/.test(code));
    expect(readers.map(({ path }) => path).sort()).toEqual([
      "clients/web/src/features/aiHub/ExternalPresetPicker.tsx",
      "clients/web/src/features/hostedAgents/GrokBotInvite.tsx",
      "clients/web/src/features/hostedAgents/useHostedAgentProbe.ts",
      "clients/web/src/lib/tauri.ts",
      "packages/momo-core/src/features/hostedAgents/detect.ts",
      "packages/momo-core/src/features/hostedAgents/foundAssistants.ts",
    ]);
    for (const { path, code } of readers) {
      // 다리 파일은 다른 명령도 들고 있어 이 함수의 몸만 본다.
      const own = path.endsWith("lib/tauri.ts") ? /function detectHostedAgents\(\)[\s\S]*?\n\}/.exec(code)?.[0] : code;
      expect(own, path).toBeTruthy();
      expect(own, path).not.toMatch(/\bfetch\(|authedRe|hostedRequest|console\.|localStorage|sessionStorage|indexedDB|sendBeacon|setQueryData|connectionDiag|reportError/);
    }
  });
});
