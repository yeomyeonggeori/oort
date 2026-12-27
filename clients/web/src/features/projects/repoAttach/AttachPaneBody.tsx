import { Check, Loader2 } from "lucide-react";
import { connectionToolName } from "@momo/core/features/projects/words";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CODEX_SETTINGS, shortFolder } from "./folderNames";
import type { AttachPane } from "./useRepoAttach";

// Reading this as: what the app runs while it attaches one folder, for internal team users on the macOS app, density 7/10, motion 1/10.
//
// 터미널처럼 보이는 글이다. PTY도 셸도 아니라 글자를 받지 않고, 프로그램이 낸 글은 오지 않는다(ADR-0190 D3-l). 여기 서는 것은 앱의 말뿐이다.

const SAID = {
  attach: { running: { key: "workItems.attach.paneLogin" }, done: { key: "workItems.attach.paneLoggedIn" }, failed: { key: "workItems.attach.paneNotLoggedIn" } },
  add: { running: { withTool: "workItems.attach.paneAdding" }, done: { withTool: "workItems.attach.paneAdded" }, failed: { withTool: "workItems.attach.paneNotAdded" } },
} as const;

export function AttachPaneBody({ label, pane, busy, byHand, codex }: {
  label: string;
  pane: AttachPane;
  busy: boolean;
  /** 도구에 넣지 못했을 때 사람이 터미널에 칠 것. */
  byHand: string | null;
  /** Codex에 아직 안 넣은 세 줄. */
  codex: string | null;
}) {
  const formatMessage = useFormatMessage();
  const tool = connectionToolName(pane.tool);
  const steps = pane.steps.flatMap(({ step, state, line }) => {
    if (step !== "attach" && step !== "add") return [];
    // 답 없이 끝났으면 된 것이 아니다.
    const now = state === "running" && !busy ? "failed" : state;
    return [{ step, line, state: now, said: SAID[step][now] }];
  });
  const isOver = !busy && steps.every((one) => one.state === "done");
  const isAdded = steps.some((one) => one.step === "add");
  return (
    <div role="log" tabIndex={0} aria-label={label} className="attach-pane focus-visible:focus-ring" data-testid="attach-pane">
      <p className="text-ok">{shortFolder(pane.folder)}</p>
      {steps.map((one) => (
        <div key={one.step} data-step={one.step} data-state={one.state}>
          <p className="attach-pane-line">{one.line}</p>
          <p className={one.state === "failed" ? "text-danger" : one.state === "running" ? "attach-pane-running" : undefined}>
            {one.state === "running" ? <Loader2 aria-hidden="true" className="spinner-busy" /> : null}
            <span>{"key" in one.said ? formatMessage(one.said.key) : formatMessage(one.said.withTool, { tool })}</span>
          </p>
          {one.step === "add" && one.state === "failed" && byHand !== null ? (
            <p>{formatMessage("workItems.attach.paneByHand", { tool })}<code>{byHand}</code></p>
          ) : null}
        </div>
      ))}
      {isOver && pane.tool === "claude_code" && !isAdded ? <div>{formatMessage("workItems.attach.paneHasIt", { tool })}</div> : null}
      {isOver && codex === null ? <p className="attach-pane-done"><Check aria-hidden="true" className="text-ok" /><span><span className="text-ok">{formatMessage("workItems.attach.paneDone")}</span> {formatMessage("workItems.attach.paneNext", { tool })}</span></p> : null}
      {isOver && codex !== null ? (
        <div>
          <p><b>{formatMessage("workItems.attach.paneCodex")}</b> <span className="text-ink-muted">{CODEX_SETTINGS}</span></p>
          <pre>{codex}</pre>
        </div>
      ) : null}
    </div>
  );
}
