import type { FitAddon, Terminal } from "./localTerminalRuntime";
import type { LocalSessions } from "./localSessions";
import { applyTerminalType, fitTerminal, watchTerminalType } from "./terminalFont";

// =============================================================================
// 세션마다 하나뿐인 보이는 터미널 (#8091, ADR-0190 증보 2026-12-25).
//
// xterm은 React 밖의 상자(`host`)에 산다. 탭을 바꾸거나 숨기면 상자를 칸에서 떼어 두고, 다시 보이면 같은 상자를 새 칸에 넣는다.
// 그래서 글뿐 아니라 올려 보던 자리와 골라 둔 글도 그대로다. 떼어 둔 동안에도 출력은 계속 받는다(xterm은 화면에 없으면 그리지
// 않는다). 세션이 끝나면 그때 버린다.
//
// 상자가 하나라 한 세션의 터미널이 두 곳에 그려질 수 없다: 「작업」 화면이 그리면 대화 옆에서는 빠진다.
// =============================================================================

/** 이보다 작은 상자에는 맞추지 않는다. 접히는 중이거나 아직 자리를 못 받은 칸의 크기(2×1)가 프로그램에 가지 않게 한다. */
const MIN_FIT_PX = 24;

export interface TerminalSurface {
  readonly host: HTMLDivElement;
  readonly terminal: Terminal;
  readonly fit: FitAddon;
  /** 마지막에 입힌 색(글자로). 같은 색을 다시 입히느라 화면을 통째로 그리지 않는다. */
  theme: string;
  dispose(): void;
}

const kept = new WeakMap<LocalSessions, Map<string, TerminalSurface>>();

/**
 * 붙인 터미널의 글꼴 · 줄 수 · 칸 수를 칸에 맞춰 둔다. 돌려주는 것은 그만두는 함수다. `returning`은 떼어 두었던 터미널이 돌아온 것이다.
 *
 * xterm은 화면에서 사라지면 그리기를 멈추고, 다시 붙여도 보이기 시작했다는 알림(IntersectionObserver)이 올 때까지 멈춰 있다. 그 사이에
 * 줄 수를 줄이면 스크롤이 옛 높이로 셈해져 맨 아래가 잘리고, xterm은 그것을 「사람이 올려 보는 중」으로 기억한다: 새 출력이 와도 글자를 쳐도
 * 옛 줄에 멈춰 있다. 그래서 같은 상자를 같은 방법으로 지켜보다가, 보이기 시작한 **다음 프레임**에 맞춘다(알림을 받는 차례는 엔진마다 달라
 * xterm보다 먼저 받을 수 있다). 안 보이는 동안에는 칸의 크기가 바뀌어도 맞추지 않는다.
 */
export function fitToPane({ terminal, fit, host }: TerminalSurface, mount: HTMLElement, returning: boolean): () => void {
  const screen = typeof IntersectionObserver === "undefined" ? null : host.querySelector(".xterm-screen");
  /** xterm이 그리고 있는가. */
  let drawing = screen === null || !returning;
  /** 글꼴을 다시 재야 하는가: 붙인 뒤 처음, 늦은 글꼴이 왔을 때, 설정이 바뀌었을 때. 재는 일도 아래 문을 지난 뒤에 한다. */
  let retype = true;
  let frame = 0;
  const refit = () => {
    if (!drawing) return;
    // 가려진 칸(최대화·좁은 자리)은 PTY 크기를 정하지 않는다. 트리 자리에서
    // 짜부라진 크기로 TUI를 다시 그리게 하지 않는다(design-review R6 M-1).
    if (mount.closest("[inert]") !== null) return;
    if (mount.clientWidth < MIN_FIT_PX || mount.clientHeight < MIN_FIT_PX) return;
    if (retype) retype = !applyTerminalType(terminal, mount);
    try {
      fitTerminal(terminal, fit);
    } catch {
      /* 배치 중인 칸. 다음 크기 변화가 다시 맞춘다 */
    }
  };
  const sight =
    screen === null
      ? null
      : new IntersectionObserver((entries) => {
          cancelAnimationFrame(frame);
          if (!entries.at(-1)!.isIntersecting) drawing = false;
          else if (!drawing) {
            frame = requestAnimationFrame(() => {
              drawing = true;
              refit();
            });
          }
        });
  if (screen !== null) sight?.observe(screen);
  const size = new ResizeObserver(refit);
  size.observe(mount);
  // 가림이 풀리는 순간에도 맞춘다(크기 변화 알림이 가림 해제보다 먼저 올 수 있다).
  const section = mount.closest("[data-pane-id]");
  const cover = new MutationObserver(refit);
  if (section) cover.observe(section, { attributes: true, attributeFilter: ["inert"] });
  // 새 터미널은 프로그램이 뜨기 전에 맞춘다. 돌아온 터미널을 여기서 바로 재면 부모가 칸의 크기를 아직 적지 않았다(`LocalTerminalPane`).
  if (!returning) refit();
  else if (screen === null) queueMicrotask(refit);
  // 칸 수는 정말 달라졌을 때만 프로그램에 간다(`onResize`).
  const stopType = watchTerminalType(mount, () => {
    retype = true;
    refit();
  });
  return () => {
    drawing = false;
    stopType();
    cancelAnimationFrame(frame);
    sight?.disconnect();
    size.disconnect();
    cover.disconnect();
  };
}

export function keptSurface(sessions: LocalSessions, paneId: string): TerminalSurface | null {
  return kept.get(sessions)?.get(paneId) ?? null;
}

/** 이 세션이 끝날 때까지 상자를 둔다. */
export function keepSurface(sessions: LocalSessions, paneId: string, surface: TerminalSurface): void {
  let map = kept.get(sessions);
  if (map === undefined) {
    const mine = new Map<string, TerminalSurface>();
    map = mine;
    kept.set(sessions, mine);
    sessions.subscribe(() => {
      for (const [id, old] of mine) {
        if (sessions.has(id)) continue;
        mine.delete(id);
        old.dispose();
      }
    });
  }
  map.set(paneId, surface);
}
