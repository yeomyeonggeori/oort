import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Plus, X } from "lucide-react";
import { Button } from "@/design/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { useTitlebarSlot } from "@/app/titlebarSlot";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { PaneId } from "@momo/core/features/workbench/layoutTree";
import { DockSessionRow, type DockTab } from "./DockTabs";
import { stateWord } from "./dockWords";

// Reading this as: 창 머리의 터미널 알약 for internal team users on Tauri desktop, density 6/10, motion 1/10(「실행 중」 점의 숨쉬기).
//
// 터미널을 숨겨 두었거나 다른 화면에 있어도, 하던 일이 답을 기다리는지 · 도는지 · 끝났는지를 창에서 한 줄로 말한다. 셋 가운데 아무것도
// 아니면 서지 않는다. 「응답 필요」에는 수를 적지 않는다: 답할 것의 수는 인박스 한 곳에만 있다(ADR-0222 K8).

interface PillState {
  waiting: boolean;
  /** 일한다고 알린 세션의 수. */
  running: number;
  /** 위 둘이 없을 때만 보이는 말. */
  rest: "done" | "failed" | null;
}

function pillState(tabs: readonly DockTab[]): PillState | null {
  const waiting = tabs.some((tab) => tab.mark === "waiting");
  const running = tabs.filter((tab) => tab.mark === "running").length;
  const has = (mark: DockTab["mark"]) => tabs.some((tab) => tab.mark === mark);
  // 실패한 턴은 끝난 것이지만 「끝남」의 초록 체크로 그리지 않는다.
  const rest = waiting || running > 0 ? null : has("failed") ? "failed" : has("done") ? "done" : null;
  return waiting || running > 0 || rest !== null ? { waiting, running, rest } : null;
}

export function DockPill({
  tabs,
  shown,
  onPick,
  onNew,
  onSettle,
}: {
  tabs: readonly DockTab[];
  /** 지금 보이는 세션. 숨겨 두었으면 비어 있다. */
  shown: readonly PaneId[];
  /** 고른 세션을 연다. `from`은 목록을 열기 전에 캐럿이 있던 곳이다. */
  onPick: (id: PaneId, from: Element | null) => void;
  onNew: (from: Element | null) => void;
  /** 고른 뒤 목록이 닫혔다: 캐럿을 둘 곳을 정한다. 고르지 않고 닫으면 알약으로 돌아간다. */
  onSettle: (event: Event) => void;
}) {
  const formatMessage = useFormatMessage();
  const slot = useTitlebarSlot();
  const from = useRef<Element | null>(null);
  const picked = useRef(false);
  const state = pillState(tabs);
  if (slot === null || state === null) return null;

  const words: ReactNode[] = [];
  const said: string[] = [formatMessage("desktop.terminal.pill")];
  if (state.waiting) {
    said.push(stateWord(formatMessage, "waiting"));
    words.push(
      <span key="waiting" data-state-word="waiting">
        <i aria-hidden className="dock-dot" />
        {stateWord(formatMessage, "waiting")}
      </span>
    );
  }
  if (state.running > 0) {
    const text = formatMessage("desktop.terminal.pillRunning", { count: state.running });
    said.push(text);
    words.push(
      <span key="running" data-state-word="running">
        <i aria-hidden className="dock-pill-running" />
        {text}
      </span>
    );
  }
  if (state.rest !== null) {
    said.push(stateWord(formatMessage, state.rest));
    words.push(
      <span key="rest" data-state-word={state.rest}>
        {state.rest === "done" ? <Check aria-hidden /> : <X aria-hidden />}
        {stateWord(formatMessage, state.rest)}
      </span>
    );
  }

  const choose = (run: () => void) => () => {
    picked.current = true;
    run();
  };
  return createPortal(
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) from.current = document.activeElement;
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" aria-label={said.join(", ")} data-testid="terminal-pill" className="dock-pill">
          {words}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="dock-menu"
        data-testid="terminal-pill-list"
        onCloseAutoFocus={(event) => {
          if (picked.current) onSettle(event);
          picked.current = false;
        }}
      >
        {tabs.map((tab) => (
          <DockSessionRow
            key={tab.id}
            tab={tab}
            shown={shown.includes(tab.id)}
            onSelect={choose(() => onPick(tab.id, from.current))}
            testId="terminal-pill-row"
          />
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={choose(() => onNew(from.current))} data-testid="terminal-pill-new">
          <Plus aria-hidden className="size-4 shrink-0 text-ink-muted" />
          {formatMessage("desktop.terminal.newSession")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
    slot
  );
}
