import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { RotateCcw } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { subscribeEffectiveAppearance } from "@/design/theme";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import { isTerminalAppKey, type KeyPlatform } from "@momo/core/features/workbench/keymap";
import type { WorkbenchPaneInfo } from "../WorkbenchGrid";
import { localSessions, type LocalSessions, type LocalSessionView, type PaneStart } from "./localSessions";
import { attachHangulInput, isImeProcessedKey } from "./hangulInput";
import type { ITheme, Terminal } from "./localTerminalRuntime";
import { fitToPane, keepSurface, keptSurface, type TerminalSurface } from "./terminalSurface";
import { terminalSchemeAttribute, useTerminalTheme } from "./terminalTheme";
import "./terminal.css";

// Reading this as: 작업 공간 격자의 로컬 터미널 칸 for internal team users on
// Tauri desktop, density 7/10, motion 0/10.
//
// PTY와 미러는 세션 관리자(localSessions.ts)가 들고, 보이는 xterm은 세션마다 하나다
// (terminalSurface.ts). 이 칸은 그 상자를 붙였다 뗀다. `keep`이면 칸이 사라져도(탭 바꾸기,
// 숨기기, 자리 옮기기) 같은 터미널이 남아 글 · 올려 보던 자리 · 골라 둔 글이 그대로 돌아온다.
// 끄면(로그인 창) 칸과 함께 버리고, 다시 붙을 때 미러가 받아 둔 화면부터 그린다.
//
// 키: 터미널 입력이 먼저다(ADR-0190 D5). D5 표의 앱 키(`isTerminalAppKey`)만
// xterm에 주지 않고 위로 흘려 격자와 도크가 받는다. 나머지 키는 xterm이 받고,
// 도크 뿌리(LocalTerminalDock)가 전파를 끊어 앱의 다른 단축키(⌘K, ⌥↑ 등)가
// 보지 못하게 한다. Esc도 터미널 것이다(vim). 칸을 떠나는 길은 ⌃`(숨기기,
// 연 곳으로 캐럿 복귀)와 ⌘]·⌘[(다음·이전 칸)이다.
//
// 한글: WKWebView는 조합 중인 글자를 「바꿔 넣기」 input 사건으로 보내고 xterm은
// 그것을 버린다. hangulInput.ts가 그 사건을 받아 DEL과 새 글자로 보낸다.
//
// 색은 관전 터미널(ObserverTerminal)과 같은 방식으로 DOM에서 읽는다. 토큰을
// 다시 적지 않는다. 팔레트는 tokens.css의 `--term-*`이고(#2849), 기본은 앱의
// 밝기를 따른다(#8091). 사람이 「밝게」 · 「어둡게」를 골랐으면 틀이 `data-term-scheme`으로
// 스킴을 고정하고, 틀 안의 탐침이 그 스킴의 값을 낸다. 글 대비는 xterm이 4.5 아래로
// 내려가지 않게 색을 옮긴다(`minimumContrastRatio`, 흐린 글자는 terminal.css).

type AnsiKey =
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "brightBlack"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite";

/** ANSI 16색 탐침. Tailwind가 읽을 수 있게 클래스 이름을 글자 그대로 적는다. */
const ANSI_PROBES: ReadonlyArray<readonly [AnsiKey, string]> = [
  ["black", "text-term-ansi-black"],
  ["red", "text-term-ansi-red"],
  ["green", "text-term-ansi-green"],
  ["yellow", "text-term-ansi-yellow"],
  ["blue", "text-term-ansi-blue"],
  ["magenta", "text-term-ansi-magenta"],
  ["cyan", "text-term-ansi-cyan"],
  ["white", "text-term-ansi-white"],
  ["brightBlack", "text-term-ansi-bright-black"],
  ["brightRed", "text-term-ansi-bright-red"],
  ["brightGreen", "text-term-ansi-bright-green"],
  ["brightYellow", "text-term-ansi-bright-yellow"],
  ["brightBlue", "text-term-ansi-bright-blue"],
  ["brightMagenta", "text-term-ansi-bright-magenta"],
  ["brightCyan", "text-term-ansi-bright-cyan"],
  ["brightWhite", "text-term-ansi-bright-white"],
];

type TerminalTheme = Pick<
  ITheme,
  | "background"
  | "foreground"
  | "cursor"
  | "cursorAccent"
  | "selectionBackground"
  | "selectionInactiveBackground"
  | AnsiKey
>;

/** 섞은 색(`color-mix`)의 계산값은 `color(srgb …)` 꼴이다. xterm이 읽는 여섯 자리 색으로 바꾼다. 나머지는 그대로 둔다. */
export function solidColor(css: string): string {
  const mixed = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)/.exec(css);
  if (mixed === null) return css;
  return "#" + mixed.slice(1, 4).map((part) => Math.round(Number(part) * 255).toString(16).padStart(2, "0")).join("");
}

/** 칸 틀 안의 탐침에서 xterm 테마 전체를 읽는다. */
export function readTerminalTheme(surface: HTMLElement, probes: HTMLElement): TerminalTheme {
  const surfaceStyle = getComputedStyle(surface);
  const probe = (name: string) => probes.querySelector<HTMLElement>(`[data-term-probe="${name}"]`);
  const bgOf = (name: string) => {
    const el = probe(name);
    return el ? solidColor(getComputedStyle(el).backgroundColor) : undefined;
  };
  // 대화 옆에서는 터미널이 비치고 판이 바탕이다. xterm에는 그 자리의 불투명한 색을 준다: 글 대비를 이 색으로 셈한다.
  const ground = bgOf("ground");
  const theme: TerminalTheme = {
    background: ground,
    foreground: surfaceStyle.color,
    // 입력을 받는 터미널이므로 커서가 보여야 한다. 신호색(한 표면 하나의 신호)이
    // 곧 캐럿 색이다(design-taste-web §2 「caret」). 탐침이 틀 안에 있어 터미널
    // 스킴의 신호색이다.
    cursor: bgOf("cursor"),
    cursorAccent: ground,
    selectionBackground: bgOf("selection"),
    selectionInactiveBackground: bgOf("selection-inactive"),
  };
  for (const [key] of ANSI_PROBES) {
    const el = probe(key);
    if (el) theme[key] = getComputedStyle(el).color;
  }
  return theme;
}

/** 줄 높이와 글 대비의 바닥. 세션마다 xterm이 하나라 어느 자리에서나 같다. */
const LINE_HEIGHT = 1.42;
const MIN_CONTRAST = 4.5;

/** 한글 서체(terminal.css `Term KR`)를 기다리는 가장 긴 시간. 이 기기의 서체라 보통 한 프레임 안이다. */
const FONT_WAIT_MS = 300;

/** xterm은 글자마다 폭을 한 번 재서 기억한다. 한글 서체가 서기 전에 재면 그 폭으로 굳으므로 먼저 부른다. */
async function terminalFontReady(font: { fontFamily: string; fontSize: number }): Promise<void> {
  if (typeof document === "undefined" || !document.fonts?.load) return;
  const load = Promise.all(["", "bold "].map((weight) => document.fonts.load(`${weight}${font.fontSize}px ${font.fontFamily}`, "한")));
  await Promise.race([load.catch(() => undefined), new Promise((done) => setTimeout(done, FONT_WAIT_MS))]);
}

/** 칸의 글꼴과 크기. 큰 글자 설정을 바꾸면 살아 있는 터미널도 다음에 붙을 때 따라온다. */
function readTerminalFont(surface: HTMLElement): { fontFamily: string; fontSize: number } {
  const style = getComputedStyle(surface);
  return { fontFamily: style.fontFamily, fontSize: Number.parseFloat(style.fontSize) || 12 };
}

/** 캐럿이 이미 이 칸(머리 포함) 안에 있는가. */
function paneOwnsFocus(mount: HTMLElement): boolean {
  const section = mount.closest("[data-pane-id]");
  const active = typeof document === "undefined" ? null : document.activeElement;
  return section !== null && active !== null && section !== active && section.contains(active);
}

const EMPTY_VIEW: ReadonlyMap<string, LocalSessionView> = new Map();

export function useLocalSessionView(
  paneId: string,
  sessions: LocalSessions = localSessions()
): LocalSessionView | null {
  const map = useSyncExternalStore(
    sessions.subscribe,
    sessions.getSnapshot,
    () => EMPTY_VIEW
  );
  return map.get(paneId) ?? null;
}

/** 하네스 표시 이름. 새 세션 메뉴·칸 제목·다시 시작 단추가 같은 이름을 쓴다. */
export const HARNESS_LABEL: Readonly<Record<string, string>> = {
  claude: LOCAL_TOOL_NAME.claude,
  codex: LOCAL_TOOL_NAME.codex,
  grok: LOCAL_TOOL_NAME.grok,
};

function programLabel(view: LocalSessionView | null): string {
  if (view?.program.kind !== "harness") return "셸";
  return HARNESS_LABEL[view.program.id] ?? view.program.id;
}

/**
 * 도는 칸의 알림 한 줄(격자 상태 줄이나 대화 옆 판에 뜬다). 어느 칸인지 앞에 붙인다: 격자는 칸 번호, 번호가 보이지 않는 대화 옆은
 * 세션의 이름(`nameOf`)이다. 입력 거부가 저장 실패보다 먼저다(방금 친 키에 대한 답이다).
 */
export function runningPaneNotice(
  views: ReadonlyMap<string, LocalSessionView>,
  paneOrder: readonly string[],
  nameOf: (paneId: string, at: number) => string = (_id, at) => `${at + 1}번 칸`
): string | null {
  for (const pick of ["input", "storage"] as const) {
    for (let i = 0; i < paneOrder.length; i++) {
      const v = views.get(paneOrder[i]!);
      if (!v || v.phase !== "running") continue;
      if (pick === "input" && v.inputNotice) return `${nameOf(v.paneId, i)}: ${v.inputNotice}`;
      if (pick === "storage" && v.storageFailed) {
        return `${nameOf(v.paneId, i)}의 화면을 저장하지 못했어요. 앱을 다시 열면 이 화면은 사라져요.`;
      }
    }
  }
  return null;
}

/** 칸 머리 제목. `로컬`로 시작해 에이전트 칸과 문구로 구분한다(ADR-0190 D7). */
export function localPaneTitle(view: LocalSessionView | null): string {
  const program = programLabel(view);
  const title = view?.title;
  return title ? `로컬 · ${program} · ${title}` : `로컬 · ${program}`;
}

export function LocalTerminalPane({
  pane,
  platform,
  sessions = localSessions(),
  label,
  hint,
  startAt,
  restartable = true,
  keep = false,
}: {
  pane: WorkbenchPaneInfo;
  platform: KeyPlatform;
  sessions?: LocalSessions;
  /** 터미널의 접근성 이름. 없으면 격자 칸 이름(「N번 칸 로컬 터미널」). */
  label?: string;
  /** 접근성 설명(입력이 어디로 가는지와 나가는 키). `label`을 준 자리는 이것도 정한다. */
  hint?: string;
  /** 고르지 않고 연 첫 셸이 시작할 곳. 새 세션 메뉴에서 고른 것이 있으면 그것이 이긴다. 없으면 홈이다. */
  startAt?: () => PaneStart;
  /**
   * 끝난 칸에 「다시 시작」을 두는가. 로그인 모달(#2816)은 끄고 자기 [다시 시도]로
   * 흐름을 다시 연다(모달 밖에서 로그인 명령이 다시 뜨지 않게).
   */
  restartable?: boolean;
  /** 칸이 사라져도 세션이 끝날 때까지 같은 터미널을 남긴다(대화 옆 터미널과 「작업」 화면). */
  keep?: boolean;
}) {
  const view = useLocalSessionView(pane.id, sessions);
  const mountRef = useRef<HTMLDivElement>(null);
  const probesRef = useRef<HTMLDivElement>(null);
  const applyThemeRef = useRef<(() => void) | null>(null);
  const formatMessage = useFormatMessage();
  const { theme: terminalTheme } = useTerminalTheme();
  const terminalRef = useRef<Terminal | null>(null);
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const focusedRef = useRef(pane.focused);
  focusedRef.current = pane.focused;
  const startAtRef = useRef(startAt);
  startAtRef.current = startAt;

  // 이 세션의 터미널을 칸에 붙인다. 살아 있으면 그 상자를 그대로 넣고(그리기 전에, 빈 칸이 한 프레임도 보이지 않게),
  // 없으면 만든다. 칸이 사라지면 떼기만 하고(`keep`), 아니면 버린다. 어느 쪽이든 세션은 남는다.
  //
  // 돌아온 터미널의 크기는 이 커밋이 끝나고 화면에 보이기 시작한 뒤에 맞춘다(`fitToPane`). 칸의 몫(`--wb-share`)과 판의 폭(`--dock-w`)은
  // 부모의 효과가 적는데, 그 효과는 이 효과보다 늦다. 여기서 바로 재면 탭을 바꿀 때마다 엉뚱한 크기가 먼저 프로그램에 가고(화면을 두 번
  // 그린다) 골라 둔 글도 지워진다.
  useLayoutEffect(() => {
    const mount = mountRef.current;
    const probes = probesRef.current;
    if (!mount || !probes) return;
    let cancelled = false;
    let detach: (() => void) | null = null;

    /** 상자를 칸에 넣고 크기를 맞춘다. */
    const show = (surface: TerminalSurface, returning: boolean) => {
      const { terminal, host } = surface;
      if (host.parentElement !== mount) mount.append(host);
      const font = readTerminalFont(mount);
      if (terminal.options.fontSize !== font.fontSize) terminal.options.fontSize = font.fontSize;
      if (terminal.options.fontFamily !== font.fontFamily) terminal.options.fontFamily = font.fontFamily;
      terminalRef.current = terminal;
      const applyTheme = () => {
        const theme = readTerminalTheme(mount, probes);
        const key = JSON.stringify(theme);
        if (key === surface.theme) return;
        surface.theme = key;
        terminal.options.theme = theme;
      };
      applyTheme();
      const stopFit = fitToPane(surface, mount, returning);
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      applyThemeRef.current = applyTheme;
      media.addEventListener("change", applyTheme);
      const unsubscribeTheme = subscribeEffectiveAppearance(applyTheme);
      // 카탈로그 테마와 내 테마의 색은 고른 뒤에 따로 받아 루트에 꽂힌다(`derivedApplier`). 위 알림 때 읽으면 앞 테마의 바탕으로 굳는다.
      const paletteWatch = new MutationObserver(applyTheme);
      paletteWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
      detach = () => {
        stopFit();
        media.removeEventListener("change", applyTheme);
        unsubscribeTheme();
        paletteWatch.disconnect();
        applyThemeRef.current = null;
        terminalRef.current = null;
        if (host.parentElement === mount) host.remove();
        if (!keep) surface.dispose();
      };
    };

    const alive = keep ? keptSurface(sessions, pane.id) : null;
    if (alive) {
      show(alive, true);
      if (pane.focused && !paneOwnsFocus(mount)) alive.terminal.focus();
    } else {
      void (async () => {
        let runtime: typeof import("./localTerminalRuntime");
        try {
          runtime = await import("./localTerminalRuntime");
        } catch {
          if (!cancelled) setRuntimeFailed(true);
          return;
        }
        if (cancelled) return;
        const font = readTerminalFont(mount);
        await terminalFontReady(font);
        if (cancelled) return;
        const host = document.createElement("div");
        host.className = "term-host";
        mount.append(host);
        const theme = readTerminalTheme(mount, probes);
        const terminal = new runtime.Terminal({
          ...font,
          lineHeight: LINE_HEIGHT,
          minimumContrastRatio: MIN_CONTRAST,
          scrollback: 5_000,
          cursorBlink: false,
          // 신호색은 「키가 여기로 간다」 한 곳에만(칸 링 + 그 칸의 커서). 포커스
          // 없는 칸은 커서를 그리지 않는다(관전 터미널과 같은 선택).
          cursorInactiveStyle: "none",
          macOptionIsMeta: false,
          allowProposedApi: true,
          theme,
        });
        terminal.attachCustomKeyEventHandler(
          (event) => !isImeProcessedKey(event) && !isTerminalAppKey(event, platformRef.current)
        );
        const fit = new runtime.FitAddon();
        terminal.loadAddon(fit);
        terminal.open(host);
        host.querySelector(".xterm-viewport")?.setAttribute("data-scroll-x", "");
        const cleanups: Array<() => void> = [() => terminal.dispose()];
        const surface: TerminalSurface = {
          host,
          terminal,
          fit,
          theme: JSON.stringify(theme),
          // 두 번 불러도 한 번만 버린다(만드는 사이에 칸이 사라진 길).
          dispose() {
            for (const run of cleanups.splice(0).reverse()) run();
            host.remove();
          },
        };
        show(surface, false);
        await sessions.ensure(pane.id, terminal.cols, terminal.rows, startAtRef.current?.());
        if (cancelled) {
          // 만드는 사이에 칸이 사라졌다. `detach`가 이미 떼었고, 남길 것은 아직 없다.
          surface.dispose();
          return;
        }
        cleanups.push(sessions.attach(pane.id, terminal));
        const helper = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
        if (helper) cleanups.push(attachHangulInput(host, helper, (text) => sessions.input(pane.id, text)));
        const data = terminal.onData((text) => sessions.input(pane.id, text));
        const binary = terminal.onBinary((raw) => {
          const bytes = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
          sessions.input(pane.id, bytes);
        });
        const resized = terminal.onResize(({ cols, rows }) => sessions.resize(pane.id, cols, rows));
        cleanups.push(() => [data, binary, resized].forEach((sub) => sub.dispose()));
        sessions.resize(pane.id, terminal.cols, terminal.rows);
        if (keep) keepSurface(sessions, pane.id, surface);
        if (focusedRef.current && !paneOwnsFocus(mount)) terminal.focus();
      })();
    }
    return () => {
      cancelled = true;
      detach?.();
    };
    // 칸 id가 같으면 같은 xterm을 쓴다. 포커스는 아래 효과가 따로 맞춘다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id, sessions, keep]);

  // 격자의 포커스 칸이 이 칸이 되면 키가 터미널로 가게 한다. 단 캐럿이 이미
  // 이 칸 안(머리 단추 등)에 있으면 그대로 둔다: Tab으로 머리 단추에 온
  // 사람의 캐럿을 셸로 끌어가면 다음 Tab이 셸에 먹힌다(design-review H2).
  useEffect(() => {
    const mount = mountRef.current;
    if (!pane.focused || !mount || paneOwnsFocus(mount)) return;
    terminalRef.current?.focus();
  }, [pane.focused]);

  // 설정 › 터미널에서 테마를 바꾸면 틀의 `data-term-scheme`이 바뀐다. 탐침은
  // 커밋 뒤에야 새 스킴의 값을 내므로 효과에서 다시 읽는다(저장소 구독자에서
  // 읽으면 한 박자 늦은 색을 읽는다).
  useEffect(() => {
    applyThemeRef.current?.();
  }, [terminalTheme]);

  const phase = view?.phase ?? "starting";

  return (
    <div className="term-pane flex min-h-0 flex-1 flex-col" data-testid="local-terminal-pane">
      {/* 틀과 마운트는 두 상자다. FitAddon은 부모의 계산 높이를 테두리 상자로
          읽어서, 마운트에 안쪽 여백이 있으면 한 줄을 더 제안한다(ObserverTerminal
          머리말의 실측). 여백은 바깥 틀이 진다(terminal.css). */}
      <div
        className="term-frame"
        data-term-scheme={terminalSchemeAttribute(terminalTheme)}
        data-testid="local-terminal-frame"
      >
        <div
          ref={mountRef}
          role="group"
          aria-label={label ?? `${pane.index}번 칸 로컬 터미널`}
          aria-description={hint ?? (label === undefined ? formatMessage("desktop.terminal.paneHint") : undefined)}
          data-testid="local-terminal"
          data-phase={phase}
          className="term-text relative min-h-0 flex-1 overflow-hidden"
        />
        <div ref={probesRef} aria-hidden="true" className="hidden">
          <span data-term-probe="ground" className="term-ground" />
          <span data-term-probe="selection" className="bg-term-selection" />
          <span data-term-probe="selection-inactive" className="bg-term-selection-inactive" />
          <span data-term-probe="cursor" className="bg-signal" />
          {ANSI_PROBES.map(([key, className]) => (
            <span key={key} data-term-probe={key} className={className} />
          ))}
        </div>
      </div>
      <PaneFooter
        view={view}
        runtimeFailed={runtimeFailed}
        onRestart={restartable ? () => void sessions.restart(pane.id) : null}
      />
    </div>
  );
}

function PaneFooter({
  view,
  runtimeFailed,
  onRestart,
}: {
  view: LocalSessionView | null;
  runtimeFailed: boolean;
  onRestart: (() => void) | null;
}) {
  const formatMessage = useFormatMessage();
  // 문장은 짧게: 240px 칸(최소 폭)에서도 두 줄 안에 든다. 다음 행동은 단추가 말한다.
  let message: string | null = null;
  let detail: string | null = null;
  let action: string | null = null;
  if (runtimeFailed) {
    message = formatMessage("desktop.terminal.viewFailed");
  } else if (view === null || view.phase === "starting") {
    message = null;
  } else if (view.phase === "failed") {
    message = formatMessage("desktop.terminal.openFailed");
    // 셸의 거부 사유는 영어 원문이라 화면 문장에 섞지 않고 풀이에만 둔다.
    detail = view.error;
    action = formatMessage("desktop.terminal.reopen");
  } else if (view.phase === "exited") {
    message = formatMessage("desktop.terminal.ended");
    action =
      view.program.kind === "harness"
        ? formatMessage("desktop.terminal.restartNamed", { name: programLabel(view) })
        : formatMessage("desktop.terminal.newShell");
  }
  // 도는 칸의 알림(입력 거부·저장 실패)은 칸 안에 두지 않는다. 캐럿 줄을 가리거나
  // PTY 크기를 바꾸기 때문이다. 도크가 격자 상태 줄에 띄운다(`runningPaneNotice`).
  return (
    // 상태 줄은 칸 폭(창 폭이 아니다)으로 모양을 정한다. 좁으면(20rem 미만)
    // 문장 한 줄, 단추 한 줄로 쌓고, 넓으면 한 줄에 둔다(design-review R3 B1).
    <div
      className={cn("term-footer @container shrink-0", message ? "block" : "hidden")}
      data-testid="local-terminal-status"
    >
      <div className="flex flex-col items-start gap-1 px-3 py-1 text-meta text-ink @xs:flex-row @xs:items-center @xs:gap-2">
        <p
          role="status"
          aria-live="polite"
          className="w-full min-w-0 break-keep @xs:w-auto @xs:flex-1"
          title={detail ? `${message ?? ""} (${detail})` : undefined}
        >
          {message ?? ""}
        </p>
        {action && onRestart ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onRestart}
            className="shrink-0"
            data-testid="local-terminal-restart"
          >
            <RotateCcw aria-hidden className="size-4" />
            {action}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
