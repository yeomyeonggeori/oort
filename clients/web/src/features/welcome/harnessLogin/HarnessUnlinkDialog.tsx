import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { Terminal } from "lucide-react";
import {
  UNLINK_BUSY_LABEL,
  UNLINK_DONE_STATUS,
  UNLINK_REMOVING_DETAIL,
  UNLINK_REMOVING_LINE,
  UNLINK_SIGNING_OUT_LINE,
  destructiveActionLabel,
  unlinkDialogBody,
  unlinkDialogTitle,
  unlinkFailedDetail,
  unlinkFailedLine,
  unlinkSigningOutDetail,
  type HarnessProfileRef,
  type MyAccountRow,
  type UnlinkPhase,
} from "@momo/core/features/settings/harnessProfiles";
import {
  LOGIN_CANCEL_KEY,
  LOGIN_CLOSE_KEY,
  LOGIN_RETRY_KEY,
  LOGIN_TERMINAL_HIDE_KEY,
  LOGIN_TERMINAL_SHOW_KEY,
} from "@momo/core/features/onboarding/harnessLogin";
import { keyPlatformOf } from "@momo/core/features/workbench/keymap";
import {
  impactLine,
  unlinkImpactLead,
  type AiDefaultImpact,
} from "@momo/core/features/settings/aiDefaults";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DialogNote, useRestoreFocusOnClose } from "@/design/ui/dialog";
import { loadBrowserMirror } from "@/features/workbench/local/localSessions";
import { LocalTerminalPane } from "@/features/workbench/local/LocalTerminalPane";
import { desktopPty, harnessProfileRemove } from "@/lib/tauri";
import { createUnlinkController, type UnlinkController } from "./unlinkController";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: settings (AI 연결 · 내 계정) for internal team users on Tauri
// desktop, density 5/10, motion 1/10 (the dialog's own enter/exit only).

/** design 캡처가 세우는 상태. 캡처는 PTY를 만들지 않는다. */
export interface HarnessUnlinkFixture {
  status: UnlinkPhase;
}

/**
 * 내 계정 줄의 파괴적 행동 확인 창 (#2878 AA-4 · #7487 모달 재디자인 D2).
 *
 * - oort 프로필: 「연결 해제」 → 숨은 PTY에서 공식 CLI 로그아웃 → 셸이 확인한 뒤
 *   폴더 삭제. 진행·실패를 이 창 안에서 말하고, 실패면 폴더가 남았다고 쓴다.
 * - 이 맥의 기본 로그인: 「목록에서 빼기」만. PTY도 셸 호출도 없다(Q2).
 *
 * 공용 확인 창(`ConfirmDialog`) 하나를 쓴다.
 */
export function HarnessUnlinkDialog({
  row,
  opener,
  onClose,
  onRemoveFromList,
  onUnlinked,
  fixture,
  impact = [],
}: {
  /**
   * 이 계정을 기본으로 고른 기본 AI 칸과 넘어갈 곳(#2881, 코어 `rowsUsingAccount`).
   * 비어 있으면 아무 줄도 그리지 않는다.
   */
  impact?: readonly AiDefaultImpact[];
  /** 대상 줄. null이면 닫혀 있다. */
  row: Pick<MyAccountRow, "harness" | "profile"> | null;
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** 기본 로그인 줄의 「목록에서 빼기」. 이 기기 설정만 바꾼다. */
  onRemoveFromList: (row: Pick<MyAccountRow, "harness">) => void;
  /**
   * 해제가 끝났거나(`done` = 폴더 삭제) 폴더 상태가 바뀌었을 수 있다: 목록을 다시
   * 묻는다.
   */
  onUnlinked: (done: boolean) => void;
  fixture?: HarnessUnlinkFixture | null;
}) {
  useRestoreFocusOnClose(row !== null, opener);
  if (row === null) return <></>;
  if (row.profile === null) {
    return (
      <RemoveFromListDialog
        row={row}
        opener={opener}
        impact={impact}
        onCancel={onClose}
        onConfirm={() => {
          onRemoveFromList(row);
          onClose();
        }}
      />
    );
  }
  return (
    <UnlinkProfileDialog
      key={`${row.harness}/${row.profile}`}
      profile={{ harness: row.harness, label: row.profile }}
      opener={opener}
      onClose={onClose}
      onUnlinked={onUnlinked}
      fixture={fixture ?? null}
      impact={impact}
    />
  );
}

/**
 * 해제 영향: 「기본 AI에서 이 계정을 쓰던 칸」과 그 칸이 넘어갈 곳(brief §3.4). 확인
 * 단계에만 선다. 조용히 폴백으로 바뀌지 않게 안내 줄(`DialogNote`)로 먼저 말한다.
 */
function ImpactList({ impact }: { impact: readonly AiDefaultImpact[] }) {
  const lead = unlinkImpactLead(impact);
  if (lead === null) return null;
  return (
    <DialogNote kind="scope" className="p-0" data-testid="my-account-unlink-impact">
      <p className="break-keep text-label text-ink">{lead}</p>
      <ul className="flex min-w-0 flex-col gap-1">
        {impact.map((item) => (
          <li key={item.rowId} className="break-keep text-meta text-ink-muted">
            {impactLine(item)}
          </li>
        ))}
      </ul>
    </DialogNote>
  );
}

function RemoveFromListDialog({
  row,
  opener,
  impact,
  onCancel,
  onConfirm,
}: {
  row: Pick<MyAccountRow, "harness" | "profile">;
  opener: RefObject<HTMLElement | null>;
  impact: readonly AiDefaultImpact[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const formatMessage = useFormatMessage();
  const hasImpact = unlinkImpactLead(impact) !== null;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      opener={opener.current}
      icon={<Terminal aria-hidden="true" />}
      title={unlinkDialogTitle(row)}
      description={unlinkDialogBody(row)}
      descriptionTestId="my-account-unlink-body"
      // 되돌릴 수 있는 이 기기 숨김이라 파괴 빨강이 아니다(「다시 보이기」가 있다).
      tone="default"
      confirmLabel={destructiveActionLabel(row)}
      busyLabel={destructiveActionLabel(row)}
      cancelLabel={formatMessage(LOGIN_CANCEL_KEY)}
      onConfirm={onConfirm}
      testId="my-account-unlink-dialog"
      cancelTestId="my-account-unlink-cancel"
      confirmTestId="my-account-unlink-confirm"
    >
      {hasImpact ? <ImpactList impact={impact} /> : null}
    </ConfirmDialog>
  );
}

const IDLE: { status: UnlinkPhase; paneId: string } = { status: { phase: "confirm" }, paneId: "" };

function noopSubscribe(): () => void {
  return () => undefined;
}

function UnlinkProfileDialog({
  profile,
  opener,
  onClose,
  onUnlinked,
  fixture,
  impact,
}: {
  profile: HarnessProfileRef;
  opener: RefObject<HTMLElement | null>;
  impact: readonly AiDefaultImpact[];
  onClose: () => void;
  onUnlinked: (done: boolean) => void;
  fixture: HarnessUnlinkFixture | null;
}) {
  const formatMessage = useFormatMessage();
  const controller: UnlinkController | null = useMemo(
    () =>
      fixture
        ? null
        : createUnlinkController(profile, {
            pty: desktopPty,
            loadMirror: loadBrowserMirror,
            remove: harnessProfileRemove,
          }),
    // 한 번 열린 창은 한 컨트롤러를 쓴다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  useEffect(() => () => controller?.dispose(), [controller]);
  const live = useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.getState ?? (() => IDLE),
    () => IDLE
  );
  const status = fixture?.status ?? live.status;
  const row = { harness: profile.harness, profile: profile.label };
  const lineId = useId();
  const [terminalOpen, setTerminalOpen] = useState(false);

  // 끝났다: 목록을 다시 묻고 닫는다. 실패도 폴더 상태가 바뀌었을 수 있어 목록을
  // 다시 묻는다(로그아웃은 됐는데 삭제가 안 된 경우 등).
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (fixture) return;
    if (status.phase !== "done" && status.phase !== "failed") return;
    const key = status.phase === "failed" ? `failed:${status.reason}:${live.paneId}` : "done";
    if (reported.current === key) return;
    reported.current = key;
    onUnlinked(status.phase === "done");
    if (status.phase === "done") onClose();
  }, [fixture, status, live.paneId, onUnlinked, onClose]);

  const busy = status.phase === "signing-out" || status.phase === "removing";
  const failed = status.phase === "failed";
  const canShowTerminal =
    (busy || (failed && status.reason !== "spawn")) && (controller === null || live.paneId !== "");
  const showImpact = status.phase === "confirm" && unlinkImpactLead(impact) !== null;

  let heading = unlinkDialogTitle(row);
  let body = unlinkDialogBody(row);
  if (status.phase === "signing-out") {
    heading = UNLINK_SIGNING_OUT_LINE;
    body = unlinkSigningOutDetail(profile.harness);
  } else if (status.phase === "removing") {
    heading = UNLINK_REMOVING_LINE;
    body = UNLINK_REMOVING_DETAIL;
  } else if (status.phase === "failed") {
    heading = unlinkFailedLine(status.reason);
    body = unlinkFailedDetail(profile.harness, status.reason);
  } else if (status.phase === "done") {
    heading = UNLINK_DONE_STATUS;
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      opener={opener.current}
      icon={<Terminal aria-hidden="true" />}
      title={heading}
      titleTestId="my-account-unlink-title"
      description={
        <span
          data-testid="my-account-unlink-profile"
          data-phase={status.phase}
          aria-busy={busy || undefined}
        >
          {body}
        </span>
      }
      descriptionTestId="my-account-unlink-body"
      descriptionRole={busy || failed ? "status" : undefined}
      tone="destructive"
      busy={busy}
      cancelLabel={formatMessage(failed ? LOGIN_CLOSE_KEY : LOGIN_CANCEL_KEY)}
      confirmLabel={failed ? formatMessage(LOGIN_RETRY_KEY) : destructiveActionLabel(row)}
      busyLabel={UNLINK_BUSY_LABEL}
      onConfirm={() => controller?.confirm()}
      testId="my-account-unlink-dialog"
      cancelTestId={failed ? "my-account-unlink-close" : "my-account-unlink-cancel"}
      confirmTestId={
        busy
          ? "my-account-unlink-busy"
          : failed
            ? "my-account-unlink-retry"
            : "my-account-unlink-confirm"
      }
    >
      {showImpact ? <ImpactList impact={impact} /> : null}
      {canShowTerminal ? (
        <div className="flex min-w-0 flex-col gap-2">
          <button
            type="button"
            className="harness-login-disclosure press focus-visible:focus-ring self-start"
            aria-expanded={terminalOpen}
            aria-controls={terminalOpen ? `${lineId}-terminal` : undefined}
            onClick={() => setTerminalOpen((open) => !open)}
            data-testid="my-account-unlink-terminal-toggle"
          >
            {formatMessage(terminalOpen ? LOGIN_TERMINAL_HIDE_KEY : LOGIN_TERMINAL_SHOW_KEY)}
          </button>
          {terminalOpen && controller !== null ? (
            <div id={`${lineId}-terminal`} className="harness-login-terminal" data-testid="my-account-unlink-terminal">
              <LocalTerminalPane
                key={live.paneId}
                pane={{ id: live.paneId, index: 1, focused: true, maximized: false }}
                platform={keyPlatformOf(navigator.platform || navigator.userAgent)}
                sessions={controller.sessions}
                label={formatMessage("onboarding.harnessLogin.terminalAria", { title: unlinkDialogTitle(row) })}
                restartable={false}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </ConfirmDialog>
  );
}
