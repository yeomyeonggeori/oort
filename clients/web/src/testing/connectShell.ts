// =============================================================================
// 온보딩의 연결 장을 진짜 엔진에서 끝까지 도는 가짜 데스크탑 다리와 가짜 서버 (#8091).
//
// `installConnectShell`은 페이지가 서기 전에 깔리는 글이라(`page.addInitScript`) 바깥 이름을 쓰지
// 않는다. 셸의 IPC(`__TAURI_INTERNALS__`)와 PTY 채널(@tauri-apps/api `Channel`: 순번이 붙은 말)을
// 흉내 내고, 시험이 쥘 손잡이를 `window.connectShell`에 둔다. 로그인 CLI의 글은 시험이 적는다.
// =============================================================================

export const CONNECT_IDS = {
  workspace: "00000000-0000-7000-8000-000000000001",
  me: "019f94e3-7a10-79cd-9dee-208f47edd9a8",
  host: "00000000-0000-7000-8000-0000000000b1",
  key: "00000000-0000-7000-8000-0000000000c1",
} as const;

type Auth = "logged_in" | "needs_login" | "unknown" | "missing";
type Tool = "claude" | "codex";

export interface ConnectShellHandles {
  auth: Record<Tool, Auth>;
  /** 이 맥이 작업 호스트로 등록돼 있는가. 아니면 남은 걸음이 생긴다. */
  registered: boolean;
  /** 이 맥이 내 기기로 등록돼 있는가. */
  signed: boolean;
  spawned: Array<{ id: number; tool: Tool; kind: string }>;
  killed: number[];
  opened: string[];
  print: (text: string) => void;
  signal: (signal: string | null) => void;
  exit: (code?: number) => void;
  /** 브라우저에 갔다가 돌아온 것처럼. */
  comeBack: () => void;
}

export function installConnectShell(options: {
  ids: typeof CONNECT_IDS;
  auth: Record<Tool, Auth>;
  registered: boolean;
  signed?: boolean;
  server: string;
}): void {
  const { ids } = options;
  const PUBLIC_KEY = "fixture-public-key";
  const callbacks = new Map<number, (raw: unknown) => void>();
  let nextCallback = 1;
  let nextPty = 1;
  const panes = new Map<number, { say: (name: "onOutput" | "onExit" | "onSignal", message: unknown) => void }>();
  let last = 0;
  const encoder = new TextEncoder();
  const shell: ConnectShellHandles = {
    auth: { ...options.auth },
    registered: options.registered,
    signed: options.signed !== false,
    spawned: [],
    killed: [],
    opened: [],
    print: (text) => panes.get(last)?.say("onOutput", encoder.encode(text).buffer),
    signal: (signal) => panes.get(last)?.say("onSignal", { from: "report", signal }),
    exit: (code = 0) => panes.get(last)?.say("onExit", { id: last, code, signal: null }),
    comeBack: () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    },
  };
  const hostStatus = () => ({
    sidecar: true,
    registered: shell.registered
      ? { hostId: ids.host, workspaceId: ids.workspace, ownerMemberId: ids.me, serverUrl: options.server }
      : null,
    running: shell.registered,
    heartbeat: shell.registered ? { lastOkAtMs: 1, failing: false } : null,
    adapters: ["claude", "codex"].map((key) => ({ key, executable: `${key}-acp`, found: true })),
    allowedTools: ["claude", "codex"],
    workFolder: "oort-work",
    displayNameSuggestion: "MyMac",
  });
  const keyStatus = () => ({
    support: "ready",
    publicKey: shell.signed ? PUBLIC_KEY : null,
    fingerprint: shell.signed ? "AB:CD" : null,
    root: shell.signed ? { keyId: ids.key } : null,
    host: null,
  });
  const invoke = async (command: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    // 진짜 셸처럼 답은 다음 차례에 온다.
    await new Promise((done) => setTimeout(done, 5));
    switch (command) {
      case "detect_local_harnesses":
        await new Promise((done) => setTimeout(done, 60));
        return [
          ...(["claude", "codex"] as const).map((id) => ({
            id,
            installed: shell.auth[id] !== "missing",
            auth: shell.auth[id] === "missing" ? "unknown" : shell.auth[id],
          })),
          { id: "grok", installed: false, auth: "unknown" },
          { id: "antigravity", installed: false, auth: "unknown" },
        ];
      case "pty_spawn": {
        const id = nextPty++;
        const counts = { onOutput: 0, onExit: 0, onSignal: 0 };
        const { program } = args.request as { program: { id: Tool; kind: string } };
        shell.spawned.push({ id, tool: program.kind === "workHostCodexLogin" ? "codex" : program.id, kind: program.kind });
        panes.set(id, {
          say: (name, message) =>
            callbacks.get((args[name] as { id: number }).id)?.({ index: counts[name]++, message }),
        });
        last = id;
        return id;
      }
      case "pty_kill":
        shell.killed.push(args.id as number);
        return null;
      case "device_key_status":
        return keyStatus();
      case "device_key_create":
        return { ...keyStatus(), publicKey: PUBLIC_KEY };
      case "device_key_bind_root":
        shell.signed = true;
        return keyStatus();
      case "work_host_status":
        return hostStatus();
      case "work_host_register":
        // 진짜 등록은 셸의 보조 프로그램이 서버에 한다. 가짜 서버에도 같은 때 알린다.
        await fetch(`${options.server}/v1/fixture/host-registered`, { method: "POST" });
        shell.registered = true;
        return hostStatus();
      case "open_external_url":
        shell.opened.push(String(args.url));
        return null;
      case "keychain_available":
        return true;
      case "deep_link_take_pending":
        return [];
      case "deep_link_take_open":
        return null;
      default:
        return command.startsWith("plugin:event|") ? 1 : null;
    }
  };
  Object.assign(window, {
    connectShell: shell,
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback: (callback: (raw: unknown) => void) => {
        callbacks.set(nextCallback, callback);
        return nextCallback++;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (path: string) => path,
      invoke,
    },
  });
}

export interface ConnectServer {
  agents: Array<{ id: string; handle: string; displayName: string; harness: string; enabled: boolean; label: string }>;
  /** 받은 요청(「METHOD /마지막 두 칸」). */
  asked: string[];
  registered: boolean;
  signed: boolean;
  /** 실행 자리가 질문용 폴더를 알렸는가. 등록 직후에는 아직이다. */
  folderReady: boolean;
  codexLogin?: boolean;
  lastSeenAtMs: number;
  answer: (method: string, path: string, body: string | null) => { status: number; body: unknown } | null;
}

/** 이 장이 부르는 서버 주소만 답한다. 모르는 주소는 null이다(부르는 쪽이 정한다). */
export function createConnectServer(input: { registered: boolean; signed?: boolean }): ConnectServer {
  const { workspace, me, host, key } = CONNECT_IDS;
  const ok = (body: unknown) => ({ status: 200, body });
  const server: ConnectServer = {
    agents: [],
    asked: [],
    registered: input.registered,
    signed: input.signed !== false,
    folderReady: input.registered,
    lastSeenAtMs: 10,
    answer(method, path, body) {
      server.asked.push(`${method} ${path.split("/").slice(-2).join("/")}`);
      if (path.endsWith("/personal-agents")) {
        if (method === "POST") {
          const { harness, alias } = JSON.parse(body ?? "{}") as { harness: string; alias: string };
          const agent = { id: `agent-${harness}`, handle: alias, displayName: alias, harness, enabled: true, label: "" };
          server.agents.push(agent);
          return ok({ agent });
        }
        return ok({ agents: server.agents });
      }
      if (path.endsWith("/signing-context")) {
        return ok({
          instanceId: "fixture-instance",
          serverTimeMs: Date.now(),
          maxLifetimeMs: 60_000,
          maxClockSkewMs: 30_000,
          humanControlSignatureRequired: true,
          hostRegisterSignatureRequired: false,
          sessionId: "fixture-session",
        });
      }
      if (path.endsWith("/fixture/host-registered")) {
        server.registered = true;
        return ok({});
      }
      if (path.endsWith("/device-keys")) {
        const deviceKey = {
          id: key,
          workspaceId: workspace,
          memberId: me,
          alg: "p256",
          publicKey: "fixture-public-key",
          platform: "macos",
          label: "Mac",
          state: "root",
          canInstruct: true,
          current: true,
          lineageLive: true,
          createdAtMs: 0,
        };
        if (method === "POST") {
          server.signed = true;
          return ok({ deviceKey });
        }
        return ok({ deviceKeys: server.signed ? [deviceKey] : [] });
      }
      if (path.endsWith("/work-hosts")) {
        return ok({
          workHosts: server.registered
            ? [
                {
                  id: host,
                  workspaceId: workspace,
                  scope: "member",
                  ownerMemberId: me,
                  type: "app",
                  displayName: "MyMac",
                  capabilities: server.codexLogin === undefined ? {} : { codex_login: server.codexLogin },
                  lastSeenAtMs: server.lastSeenAtMs,
                  createdAtMs: 0,
                  online: true,
                  ...(server.folderReady ? { defaultFolderId: "fld_0123456789abcdef0123" } : {}),
                },
              ]
            : [],
        });
      }
      if (path.endsWith("/roster")) {
        // 도구 프로필은 관리자만 읽는다. 「연결됐어요」까지 가려면 주인이어야 한다(D24 7).
        const member = { id: me, workspaceId: workspace, kind: "human", status: "active", displayName: "정하윤", handle: "hayun", role: "owner" };
        return ok({ members: [{ ...member, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }] });
      }
      if (path.endsWith("/work-tool-profiles")) {
        return ok({ workToolProfiles: ["claude", "codex"].map((toolKey) => ({ toolKey, enabled: true })) });
      }
      if (path.endsWith(`/workspaces/${workspace}`)) {
        return ok({
          workspace: {
            id: workspace,
            slug: "team",
            name: "아침상자",
            updatedAtMs: 0,
            roleLabels: {},
            welcomeAgentMemberId: null,
            welcomePrompt: "",
            subscriptionAgentsEnabled: true,
          },
        });
      }
      return null;
    },
  };
  return server;
}
