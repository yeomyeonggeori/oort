import { useEffect, useMemo, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import {
  defaultWorkbenchLayout,
  paneIds,
  splitPane,
  type WorkbenchLayout,
} from "@momo/core/features/workbench/layoutTree";
import { DOCK_ENTRY, defaultDockPrefs, serializeDockPrefs } from "@momo/core/features/workbench/dockStore";
import { appendSession, oneView, placeBeside } from "@momo/core/features/workbench/dockView";
import {
  serializeWorkbenchLayout,
  workbenchLayoutEntry,
} from "@momo/core/features/workbench/layoutStore";
import { TerminalSection, TerminalThemeChoiceGroup } from "@/features/settings/TerminalSection";
import { isTerminalThemeChoice } from "@momo/core/features/workbench/terminalTheme";
import { setTerminalTheme } from "./terminalTheme";
import { writeAiDefaults } from "@/features/settings/aiDefaultsStore";
import { LocalTerminalDock } from "./LocalTerminalDock";
import { setSidebarBodySlot } from "@/features/sidebar/sidebarBodySlot";
import { setTitlebarSlot } from "@/app/titlebarSlot";
import { START_STORAGE_KEY } from "./startLocation";
import { createLocalSessions, DOCK_SESSION_KEY, loadBrowserMirror, type PtyPort } from "./localSessions";
import { Input } from "@/design/ui/input";
import { openDock, resetDockStateForTest } from "./dockState";
import { resetDockPlaceForTest, setDockMax } from "./dockPlace";
import { fixtureAgentSource, type AgentFixtureScene } from "../agent/agentPaneFixtures";
import { useAgentPaneBindings } from "../agent/agentPanes";

// Reading this as: 대화 옆 로컬 터미널 하네스(진단 표면) for internal team users on
// web+Tauri, density 7/10, motion 0/10.
//
// `#/design/local-terminal` (design 모드에서만). 브라우저에는 PTY가 없으므로
// 흉내 PTY가 셸 모양의 출력을 내고 입력을 되울린다. 캡처(`capture:local-terminal`)와
// 디자인 검수가 라이트·다크에서 터미널을 보는 자리다. 실제 PTY는 데스크탑 debug
// 앱에서 확인한다(PR 본문).
//
// 앱 셸과 같은 격자(`.app-shell`)에 빈 목록 열과 본문 판을 세우고, 그 옆에 터미널을 둔다.
// 대화 옆 장면의 모양은 주소로 고른다(#8091):
// `&place=bottom` 아래 자리 · `&sessions=4` 세션 수 · `&show=3` 나란히 보이는 수 · `&max=1` 키움 ·
// `&wait=2` 둘째 세션이 답을 기다림 · `&closed=1` 숨긴 채 시작 · `&tools=1` 세션을 Claude Code · Codex · 셸 차례로 띄우고 하던 일의
// 이름을 붙임 · `&work=1` 첫 세션이 일하는 중 · `&done=3` 셋째 세션이 턴을 끝냄 · `&folder=api` 처음 여는 셸의 폴더 이름. 창 머리에는
// 터미널 알약이 설 자리가 있다.
//
// `?scene=one|four|full|palette|type|exited|failed|exited-four|failed-four|exited-harness-four|storage-fail|stack3|stack3-exited|settings-web|settings-desktop`
// `agent-tab|agent-one|agent-observer|agent-long|agent-unavailable`(#2779): 「내 작업」 탭에
// A 칸(에이전트 작업 레인 진행 뷰)을 섞어 그린다. 원천은 흉내(`agentPaneFixtures`).
// `&term=dark|app|light`: 칸 색 테마(#2849). 없으면 저장된 값(기본 앱 테마 따르기).
// `palette` 장면은 ANSI 16색·powerline 모양 프롬프트·Claude Code 모양 TUI를 찍고,
// 채널 자리에 설정 › 터미널의 색 고르기를 둔다(바꾸면 칸이 바로 따라 바뀐다).
// `type` 장면은 글꼴을 본다(`terminalFont.browser.test.ts`가 이 줄들을 잰다): 상자 그림 · 표 · 나무 · 진행 막대 · 굵은 한글 · 프롬프트의 그림.

const ENC = new TextEncoder();

/** 한글을 되울리고 새 프롬프트를 낸다. */
const ECHO = ["\u001b[32m~/momo\u001b[0m $ echo 한글 입력 확인", "한글 입력 확인", "\u001b[32m~/momo\u001b[0m $ "];

const BANNER = [
  "\u001b[2mLast login: Sat Sep 26 20:02:58 on ttys004\u001b[0m",
  "\u001b[32m~/momo\u001b[0m \u001b[2m(feat/2774)\u001b[0m $ cargo test -p momo-desktop pty",
  "   Compiling momo-desktop v0.1.0",
  "    Finished `test` profile [unoptimized + debuginfo] target(s) in 4.21s",
  "test pty::tests::queued_input_arrives_in_order_and_in_full ... \u001b[32mok\u001b[0m",
  "test pty::tests::closing_the_app_kills_every_session ... \u001b[32mok\u001b[0m",
  "test result: \u001b[32mok\u001b[0m. 75 passed; 0 failed",
  ...ECHO,
].join("\r\n");

const ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

/**
 * 팔레트 장면(#2849). 이름표 글자는 ANSI 색 그대로, 바탕 조각은 ANSI 바탕색이다.
 * powerline 모양 프롬프트는 흔한 p10k 16색 모양(검은 조각 위 파랑·초록)을 흉내 낸다.
 * Claude Code 모양 줄은 24비트 색과 흐림(SGR 2)을 쓴다.
 */
const PALETTE_BANNER = [
  "\u001b[1mANSI 16\u001b[0m",
  ANSI_NAMES.map((n, i) => `\u001b[3${i}m${n.padEnd(8)}\u001b[0m`).join(" "),
  ANSI_NAMES.map((n, i) => `\u001b[9${i}m${("b-" + n).padEnd(8)}\u001b[0m`).join(" "),
  ANSI_NAMES.map((n, i) => `\u001b[4${i}m ${n.padEnd(7)}\u001b[0m`).join(" "),
  "\u001b[2m흐림(SGR 2) 글자: Last login: Sat Sep 26 20:02:58 on ttys004\u001b[0m",
  "",
  "\u001b[40m\u001b[34m ~/momo \u001b[0m ── \u001b[40m\u001b[32m ✔ system \u001b[90m00:22:16 \u001b[0m",
  "\u001b[32m❯\u001b[0m git status",
  "On branch \u001b[36mfix/2849-desktop-ansi\u001b[0m",
  "Changes not staged: \u001b[31mmodified: tokens.css\u001b[0m  \u001b[32mnew file: terminalTheme.ts\u001b[0m",
  "",
  "\u001b[38;2;215;119;87m✻\u001b[0m \u001b[1mClaude Code\u001b[0m \u001b[2mv2.1.280\u001b[0m",
  "\u001b[2m  Opus 5.5 (1M context) · /Users/demo\u001b[0m",
  "\u001b[2m" + "─".repeat(48) + "\u001b[0m",
  "\u001b[1m❯\u001b[0m 터미널 색을 어둡게로 바꿔 줘",
  "\u001b[2m" + "─".repeat(48) + "\u001b[0m",
  "  \u001b[33m⏵⏵ auto mode on\u001b[0m \u001b[2m(shift+tab to cycle)\u001b[0m",
  ...ECHO,
].join("\r\n");

/** 글꼴 장면. 프롬프트의 그림은 그 그림이 든 글꼴이 깔린 기기에서만 보인다. */
const TYPE_BANNER = `\u001b[44;30m \uf179 \u001b[34;40m\ue0b0\u001b[36m \uf07c ~/morning-app \u001b[30;42m\ue0b0 \uf126 main \uf00c \u001b[0;32m\ue0b0\u001b[0m
┌────────────────┬──────────┬────────────┐
│ 파일           │ 상태     │ 걸린 시간  │
├────────────────┼──────────┼────────────┤
│ orders.ts      │ \u001b[32m통과\u001b[0m     │ 1.3 s      │
│ 주문 목록.ts   │ \u001b[31m실패\u001b[0m     │ 0.8 s      │
└────────────────┴──────────┴────────────┘
╭──────────────────────╮
│ \u001b[1m저장할까요?\u001b[0m   (y/n)  │
╰──────────────────────╯
morning-app
├── src
│   ├── orders.ts
│   └── 주문 목록.ts
└── package.json
빌드 \u001b[32m████████████▌\u001b[0m\u001b[2m░░░░░░░\u001b[0m 62%
조각 █ ▌ ▐ ▀ ▄ ░ ▒ ▓
\u001b[1m굵은 한글과 Bold 0123\u001b[0m 보통 한글과 Regular 0123
~/momo $ `.replaceAll("\n", "\r\n");

/** 장면마다 처음에 찍는 글. */
const BANNERS: Record<string, string> = { palette: PALETTE_BANNER, type: TYPE_BANNER };

/** 알약 · 탭 장면(`tools=1`)의 하던 일. 터미널이 알려 주는 제목(OSC 0)으로 온다. */
const TASKS = ["Match the button spacing", "Move the order deadline", "Check before deploy", "Rebuild the checkout flow and its long summary"];

interface DemoSignals {
  /** 이 차례로 뜬 세션이 허락을 기다린다 · 일하는 중이다 · 턴을 끝냈다. 0이면 없다. */
  waits: number;
  works: number;
  done: number;
  named: boolean;
}

const QUIET: DemoSignals = { waits: 0, works: 0, done: 0, named: false };

/** 브라우저용 흉내 PTY. 입력을 그대로 되울리고, Enter에 새 프롬프트를 낸다. */
function demoPty(mode: "live" | "exited" | "failed" = "live", banner = BANNER, signals = QUIET): PtyPort {
  const outputs = new Map<number, (b: ArrayBuffer) => void>();
  let next = 1;
  const emit = (id: number, text: string) => {
    const bytes = ENC.encode(text);
    outputs.get(id)?.(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  };
  return {
    spawn: async (_request, onOutput, onExit, onSignal) => {
      if (mode === "failed") throw new Error("refused: folder is outside the home directory");
      const id = next++;
      outputs.set(id, onOutput);
      setTimeout(() => {
        emit(id, banner);
        if (mode === "exited") onExit({ id, code: 0, signal: null });
        if (signals.named) emit(id, `\u001b]0;${TASKS[(id - 1) % TASKS.length]}\u0007`);
        if (id === signals.waits) onSignal?.("waiting-permission");
        if (id === signals.works) onSignal?.("working");
        if (id === signals.done) onSignal?.("turn-done");
      }, 0);
      return id;
    },
    write: async (id, bytes) => {
      const text = new TextDecoder().decode(bytes);
      emit(id, text.replace(/\r/g, "\r\n\u001b[32m~/momo\u001b[0m $ "));
    },
    resize: async () => undefined,
    kill: async (id) => void outputs.delete(id),
    ack: async () => undefined,
    // 흉내 낸 셸은 늘 프롬프트에서 쉰다.
    inFront: async () => false,
  };
}

const SIZE = { width: 1600, height: 1000 };

const NO_BINDINGS = {};
const EMPTY_STORE = {
  get: () => NO_BINDINGS,
  subscribe: () => () => undefined,
  bind: () => undefined,
  unbind: () => undefined,
  prune: () => undefined,
};

const memoryMap = new Map<string, string>();
const memory = {
  getItem: (k: string) => memoryMap.get(k) ?? null,
  setItem: (k: string, v: string) => void memoryMap.set(k, v),
  removeItem: (k: string) => void memoryMap.delete(k),
  keys: () => [...memoryMap.keys()],
};

/** 전체 화면에서 아래로 두 번 나눈 배치(½·¼·¼). */
function stack3Layout(): WorkbenchLayout {
  let l = splitPane(defaultWorkbenchLayout(), "p1", "column", SIZE).layout;
  l = splitPane(l, "p2", "column", SIZE).layout;
  return l;
}

/** A 칸 장면: 로컬 칸 하나 | (A 기다림 / A 실행 중). */
function agentTabLayout(): WorkbenchLayout {
  let l = splitPane(defaultWorkbenchLayout(), "p1", "row", SIZE).layout;
  l = splitPane(l, "p2", "column", SIZE).layout;
  return focusPaneOrSame(l, "p2");
}

function focusPaneOrSame(l: WorkbenchLayout, id: string): WorkbenchLayout {
  return { ...l, focused: id };
}

/** 대화 옆 장면: 세션 `count`개를 새 세션과 같은 길로 더한다. */
function sessionLayout(count: number): WorkbenchLayout {
  let layout = defaultWorkbenchLayout();
  for (let i = 1; i < count; i++) layout = appendSession(layout).layout;
  return { ...layout, focused: "p1" };
}

function fourLayout(): WorkbenchLayout {
  let l = splitPane(defaultWorkbenchLayout(), "p1", "row", SIZE).layout;
  l = splitPane(l, "p1", "column", SIZE).layout;
  l = splitPane(l, "p2", "column", SIZE).layout;
  return l;
}

/**
 * `ai-account`·`ai-missing`·`ai-login` 장면(#3010): 기본 AI 표에서 로컬 터미널 새 세션을
 * 「Claude · 개인」으로 골라 둔 상태. 이 맥의 감지와 프로필 목록은 고정 값이다.
 */
/**
 * `start-*`(#2775): 새 세션 메뉴의 시작 위치. 폴더 검사·고르기는 흉내다(브라우저에는
 * 셸이 없다). `start-repo` git 저장소를 고른 상태, `start-plain` git이 아닌 폴더,
 * `start-home` 처음 쓰는 기기(홈, 최근 없음), `start-empty` 커밋 없는 저장소,
 * `start-fail` 이미 worktree를 켜 두면 만들기가 실패한다.
 */
const START_FOLDERS = {
  repo: { path: "/Users/demo/projects/oort", name: "oort", repo: "ready" as const },
  other: { path: "/Users/demo/projects/momo-landing", name: "momo-landing", repo: "ready" as const },
  plain: { path: "/Users/demo/notes", name: "notes", repo: "none" as const },
  empty: { path: "/Users/demo/projects/fresh", name: "fresh", repo: "empty" as const },
};

function startSource(scene: string, folder: string | null) {
  if (!scene.startsWith("start-") && folder === null) return undefined;
  const kind = scene.slice("start-".length);
  const chosen =
    folder !== null
      ? { path: `/Users/demo/work/${folder}`, name: folder, repo: "ready" as const }
      : kind === "plain" ? START_FOLDERS.plain : kind === "empty" ? START_FOLDERS.empty : kind === "home" ? null : START_FOLDERS.repo;
  const recent =
    kind === "home" ? [] : [START_FOLDERS.repo, START_FOLDERS.other, START_FOLDERS.plain, START_FOLDERS.empty];
  const map = new Map<string, string>();
  map.set(
    START_STORAGE_KEY,
    JSON.stringify({ choice: chosen ? { kind: "folder", folder: chosen } : { kind: "home" }, recent })
  );
  return {
    pick: async () => START_FOLDERS.other,
    inspect: async (path: string) => [chosen, ...Object.values(START_FOLDERS)].find((f) => f?.path === path) ?? START_FOLDERS.repo,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
    },
  };
}

function aiLaunchSource(scene: string) {
  if (!scene.startsWith("ai-")) return undefined;
  return {
    detect: async () => [
      { id: "claude" as const, installed: true, auth: "logged_in" as const },
      { id: "codex" as const, installed: true, auth: "needs_login" as const },
    ],
    deps: {
      prefs: () => ({ localTerminal: { kind: "profile" as const, harness: "claude" as const, label: "개인" } }),
      profiles: async () => (scene === "ai-missing" ? [] : [{ harness: "claude" as const, label: "개인" }]),
      hiddenDefaults: () => [],
      // `ai-checking`: 상태 명령이 끝나지 않는다(확인 줄을 찍는다).
      profileStatus: async () => {
        if (scene === "ai-checking") await new Promise<never>(() => undefined);
        return {
          id: "claude" as const,
          installed: true,
          auth: scene === "ai-login" ? ("needs_login" as const) : ("logged_in" as const),
        };
      },
    },
  };
}

const startLaunchSource = {
  detect: async () => [
    { id: "claude" as const, installed: true, auth: "logged_in" as const },
    { id: "codex" as const, installed: true, auth: "logged_in" as const },
  ],
  deps: {
    prefs: () => ({}),
    profiles: async () => [],
    hiddenDefaults: () => [],
    profileStatus: async () => ({ id: "claude" as const, installed: true, auth: "logged_in" as const }),
  },
};

export function LocalTerminalHarness() {
  const [params] = useSearchParams();
  const scene = params.get("scene") ?? "one";
  const count = (name: string, fallback = 0) => Number(params.get(name)) || fallback;
  const waits = count("wait");
  const works = count("work");
  const done = count("done");
  const tools = params.has("tools");
  const shown = count("show", 1);
  const max = scene === "full" || params.has("max");
  const sessions = useMemo(
    () =>
      createLocalSessions({
        worktree: async () => {
          if (scene === "start-fail") throw new Error("worktree_failed: git refused");
          return { path: "/Users/demo/.oort/worktrees/oort/wt-3f9a1c27" };
        },
        pty: demoPty(
          scene.startsWith("exited") || scene.endsWith("-exited")
            ? "exited"
            : scene.startsWith("failed")
              ? "failed"
              : "live",
          BANNERS[scene] ?? BANNER,
          { waits, works, done, named: tools }
        ),
        loadMirror: loadBrowserMirror,
        // 보통 장면은 메모리 저장소(저장 성공). `storage-fail`만 저장소 없음.
        storage: () => (scene === "storage-fail" ? null : memory),
      }),
    [scene, waits, works, done, tools]
  );
  const launchSource = useMemo(
    () => aiLaunchSource(scene) ?? (scene.startsWith("start-") ? startLaunchSource : undefined),
    [scene]
  );
  const folder = params.get("folder");
  const startFolders = useMemo(() => startSource(scene, folder), [scene, folder]);
  useMemo(() => {
    // 메뉴의 계정 표시는 저장된 선택을 읽는다(판정 재료는 `launchSource`).
    if (scene.startsWith("ai-")) writeAiDefaults(launchSource!.deps.prefs());
  }, [scene, launchSource]);
  const agentScene: AgentFixtureScene | null = scene.startsWith("agent-")
    ? (scene.slice("agent-".length) as AgentFixtureScene)
    : null;
  const agentBase = useMemo(() => (agentScene ? fixtureAgentSource(agentScene) : null), [agentScene]);
  const agentBindings = useAgentPaneBindings(agentBase?.store ?? EMPTY_STORE);
  const agent = agentBase ? { ...agentBase, bindings: agentBindings } : undefined;
  const term = params.get("term");
  // 칸이 처음 그려지기 전에 고른다(첫 테마부터 맞게).
  useMemo(() => {
    if (isTerminalThemeChoice(term)) setTerminalTheme(term);
  }, [term]);
  // `-harness` 장면: 칸들이 하네스(Claude Code)를 띄운 것으로 둔다. 상태 줄의 가장
  // 긴 단추 문구(「Claude Code 다시 시작」)를 좁은 칸에서 재기 위해서다.
  useMemo(() => {
    if (tools) {
      sessions.setPendingProgram("p1", { kind: "harness", id: "claude" });
      sessions.setPendingProgram("p2", { kind: "harness", id: "codex" });
    }
    if (!scene.includes("-harness")) return;
    for (const id of ["p1", "p2", "p3", "p4"]) sessions.setPendingProgram(id, { kind: "harness", id: "claude" });
  }, [scene, sessions, tools]);

  useMemo(() => {
    try {
      const layout = scene === "agent-tab"
        ? agentTabLayout()
        : scene.startsWith("stack3")
        ? stack3Layout()
        : scene === "four" || scene === "full" || scene.endsWith("-four")
          ? fourLayout()
          : sessionLayout(count("sessions", shown));
      window.localStorage.setItem(workbenchLayoutEntry(DOCK_SESSION_KEY), serializeWorkbenchLayout(layout));
      let view = oneView("p1");
      for (const id of paneIds(layout.root).slice(1, shown)) {
        const beside = placeBeside(view, id);
        if (beside.ok) view = beside.view;
      }
      const place = params.get("place") === "bottom" ? "bottom" : "right";
      window.localStorage.setItem(DOCK_ENTRY, serializeDockPrefs({ ...defaultDockPrefs(), place, view: { ...view, focused: "p1" } }));
      resetDockPlaceForTest();
    } catch {
      /* 저장소 없는 캡처 */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene]);

  useEffect(() => {
    resetDockStateForTest();
    setDockMax(max);
    if (!params.has("closed")) openDock();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene]);

  if (scene.startsWith("start-")) {
    return (
      <TabHarnessFrame>
        <LocalTerminalDock
          sessions={sessions}
          platform="mac"
          presentation="tab"
          launchSource={launchSource}
          startSource={startFolders}
        />
      </TabHarnessFrame>
    );
  }

  if (agent) {
    return (
      <TabHarnessFrame>
        <LocalTerminalDock sessions={sessions} platform="mac" presentation="tab" agent={agent} />
      </TabHarnessFrame>
    );
  }

  if (scene === "settings-web" || scene === "settings-desktop") {
    return (
      <div className="h-full overflow-auto bg-pane p-6 text-ink">
        <TerminalSection desktop={scene === "settings-desktop"} />
      </div>
    );
  }

  return (
    <div className="app-shell text-ink" data-desktop-shell="" data-testid="local-terminal-harness">
      <header className="app-titlebar" data-tauri-drag-region="">
        <span className="size-control-sm" />
        <div ref={setTitlebarSlot} className="app-titlebar-pill" />
      </header>
      <aside className="sidebar-drawer" />
      <main className="app-pane flex min-h-0 min-w-0 flex-col gap-2 p-4">
        <h1 id="local-terminal-harness-room" className="text-title font-medium"># engine</h1>
        <p className="text-body text-ink-muted">
          채널 화면 자리입니다. ⌃`로 로컬 터미널 도크를 열고 닫습니다.
        </p>
        <Input aria-labelledby="local-terminal-harness-room" data-testid="local-terminal-composer" className="mt-auto" />
        {scene === "palette" ? (
          <div className="max-w-md">
            <TerminalThemeChoiceGroup />
          </div>
        ) : null}
      </main>
      <LocalTerminalDock sessions={sessions} platform="mac" launchSource={launchSource} startSource={startFolders} />
    </div>
  );
}

/**
 * 「내 작업」 탭 하네스의 틀(#3334): 앱 셸에서는 세션 목록이 사이드바 목록 열의 본문 자리에
 * 포털로 선다(`sidebarBodySlot`). 셸이 없는 이 진단 표면은 같은 폭(268)의 자리를 직접 내놓는다.
 */
function TabHarnessFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 bg-pane text-ink" data-testid="local-terminal-harness">
      <aside className="sidebar-list sl-harness-column flex h-full flex-col">
        <div ref={setSidebarBodySlot} data-testid="sidebar-body-slot" className="flex min-h-0 flex-1 flex-col" />
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>
    </div>
  );
}
