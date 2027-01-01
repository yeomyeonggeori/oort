import { useSyncExternalStore } from "react";
import { X } from "lucide-react";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { LOGIN_TERMINAL_HIDE_KEY } from "@momo/core/features/onboarding/harnessLogin";
import { keyPlatformOf } from "@momo/core/features/workbench/keymap";
import { Button } from "@/design/ui/button";
import { LocalTerminalPane } from "@/features/workbench/local/LocalTerminalPane";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CONNECT_TOOL_NAME } from "../connectToolName";
import { ConnectToolMark } from "../ConnectToolMark";
import type { LoginController } from "./loginController";

// Reading this as: onboarding (연결 장 옆에 떠 있는 둥근 터미널 칸, #8091 · 시안 O4a ~ O4d) for
// internal team users on Tauri desktop, density 5/10, motion 2/10.
//
// 칸 안은 진짜 터미널이다. 앱은 칸에 글자를 넣지 않고 칸의 글을 읽지 않는다(ADR-0193 D25).

export function ConnectTerminal({
  harness,
  controller,
  asking,
  onHide,
}: {
  harness: LocalHarnessId;
  controller: LoginController;
  asking: boolean;
  onHide: () => void;
}) {
  const formatMessage = useFormatMessage();
  const paneId = useSyncExternalStore(controller.subscribe, () => controller.getState().paneId);
  const name = CONNECT_TOOL_NAME[harness];
  const label = formatMessage("onboarding.harnessLogin.terminalAria", { title: name });
  return (
    <section
      className="connect-term"
      aria-label={label}
      data-testid="agent-connect-terminal"
      data-harness={harness}
      data-asking={asking ? "" : undefined}
    >
      <header className="connect-term-head">
        <ConnectToolMark harness={harness} size="small" />
        <b>{name}</b>
        {/* 전용 자리의 경로는 표시하지 않는다. */}
        <span className="connect-term-path" aria-hidden="true">
          {harness === "claude" ? "~" : null}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="connect-term-hide text-ink-muted"
          aria-label={formatMessage(LOGIN_TERMINAL_HIDE_KEY)}
          onClick={onHide}
          data-testid="agent-connect-terminal-hide"
        >
          <X aria-hidden="true" />
        </Button>
      </header>
      {paneId !== "" && (
        <LocalTerminalPane
          key={paneId}
          pane={{ id: paneId, index: 1, focused: false, maximized: false }}
          platform={keyPlatformOf(navigator.platform || navigator.userAgent)}
          sessions={controller.sessions}
          label={label}
          restartable={false}
        />
      )}
    </section>
  );
}
