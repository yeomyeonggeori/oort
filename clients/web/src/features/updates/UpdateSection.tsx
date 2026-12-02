import { useEffect } from "react";
import { Button } from "@/design/ui/button";
import { InlineBanner } from "@/features/common/States";
import { ConnectionDiagSection } from "@/features/settings/ConnectionDiagSection";
import { StatusChip } from "@/features/settings/SettingsFields";
import { SettingsRow } from "@/features/settings/shell/SettingsRow";
import { SettingsSection } from "@/features/settings/shell/SettingsSection";
import { CardBody } from "@/features/settings/workTierPolicy";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  formatCheckedAt,
  formatPublishedAt,
  progressLabel,
  progressPercent,
  restartCutLine,
  type UpdateState,
} from "./model";
import {
  checkForUpdate,
  installUpdate,
  registerUpdateNoticeSurface,
  relaunchIntoUpdate,
  useAppVersion,
  useLastCheckedAt,
  useRelaunchCountdown,
  useRelaunchHold,
  useUpdateState,
} from "./store";
import type { LocaleService } from "@momo/core/i18n";

// =============================================================================
// 설정 > 업데이트 (ADR-0133 P2, MOMO-606).
//
// The alpha channel asked a tester to download a zip, drag it over the old app
// and relaunch. Three manual steps is three chances to end up running a build
// nobody can identify from the bug report that follows. This panel replaces all
// three with one button, and then a second button for the restart, because
// restarting is the only part that costs the person anything.
//
// Rendered ONLY inside the desktop shell. A browser tab has no app bundle to
// replace: reloading already gets the newest bundle, so a section explaining
// that would be a panel whose entire content is "not applicable".
// =============================================================================

/** Status chip vocabulary, text-first: colour never carries the meaning alone. */
function StateChip({
  state,
  formatMessage,
}: {
  state: UpdateState;
  formatMessage: LocaleService["formatMessage"];
}) {
  switch (state.kind) {
    case "checking":
      return <StatusChip tone="muted">{formatMessage("settings.updates.chipChecking")}</StatusChip>;
    case "current":
      return <StatusChip tone="ok">{formatMessage("settings.updates.chipCurrent")}</StatusChip>;
    case "available":
      return <StatusChip tone="accent">{formatMessage("settings.updates.chipAvailable")}</StatusChip>;
    case "installing":
      return <StatusChip tone="accent">{formatMessage("settings.updates.chipInstalling")}</StatusChip>;
    case "installed":
      return <StatusChip tone="ok">{formatMessage("settings.updates.chipInstalled")}</StatusChip>;
    case "failed":
      return <StatusChip tone="danger">{formatMessage("settings.updates.chipFailed")}</StatusChip>;
    default:
      return null;
  }
}

/** 상태 칩 옆에 붙는 한 문장. 칩은 낱말이라 지금 무엇을 기다리는지는 이 줄이 말한다. */
function stateSentence(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string {
  switch (state.kind) {
    case "checking":
      return formatMessage("settings.updates.sentenceChecking");
    case "current":
      return formatMessage("settings.updates.sentenceCurrent");
    case "available":
      return formatMessage("settings.updates.sentenceAvailable");
    case "installing":
      return formatMessage("settings.updates.sentenceInstalling");
    case "installed":
      return formatMessage("settings.updates.sentenceInstalled");
    case "failed":
      return formatMessage("settings.updates.sentenceFailed");
    default:
      return formatMessage("settings.updates.sentenceIdle");
  }
}

export function UpdateSection() {
  const state = useUpdateState();
  const version = useAppVersion();
  const lastCheckedAt = useLastCheckedAt();
  const countdown = useRelaunchCountdown();
  const hold = useRelaunchHold();
  const formatMessage = useFormatMessage();
  // 다시 시작 상태를 보이는 곳이다: 마운트돼 있으면 저장소가 카운트다운을 시작할 수 있다(수리 3회차).
  useEffect(() => registerUpdateNoticeSurface(), []);
  // 설치를 마쳤는데 이 맥의 작업이 끝나기를 기다린다(#5661). 카드와 같은 판정이다.
  const holding = state.kind === "installed" && hold !== null && countdown === null;
  const cutLine = holding && hold.cut !== null ? restartCutLine(hold.cut, formatMessage) : null;
  // 설치를 마쳤는데 카운트다운이 돌지 않는다(기다림 · 「지금 말고」 · 다시 시작 실패): 「곧 다시 시작」이 아니다(수리 2회차).
  const notSoon = state.kind === "installed" && countdown === null;

  const hasUpdate =
    state.kind === "available" || state.kind === "installing" || state.kind === "installed";
  const published = hasUpdate ? formatPublishedAt(state.update.publishedAt) : null;
  const busy = state.kind === "checking" || state.kind === "installing";
  // 이 판은 피드를 묻지 않는다(#5661): 「최신」도 「직접 확인」 단추도 거짓이 된다. 사실 한 문장만 선다.
  const off = state.kind === "off";
  const checkedAt = !off && lastCheckedAt !== null ? formatCheckedAt(lastCheckedAt) : null;

  return (
    <div className="flex min-w-0 flex-col gap-8" data-testid="updates-page">
      <SettingsSection
        title={formatMessage("settings.updates.appLabel")}
        description={
          // 확인하지 않는 판에서 「앱이 스스로 새 버전으로 바꿔요」는 거짓이다(#5661): 상태 줄의 한 문장만 둔다.
          // 다시 시작은 이 맥에서 도는 작업이 끝나기를 기다릴 수 있다(#5661): 「3초 뒤에」라고 약속하지 않는다.
          off ? undefined : formatMessage("settings.updates.description")
        }
      >
        <SettingsRow label={formatMessage("settings.updates.currentVersionLabel")}>
          <span className="font-mono text-body text-ink" data-numeric>
            {version ?? formatMessage("settings.updates.chipChecking")}
          </span>
        </SettingsRow>
        {hasUpdate && (
          <SettingsRow label={formatMessage("settings.updates.newVersionLabel")}>
            <span className="font-mono text-body text-ink" data-numeric>
              {state.update.version}
            </span>
          </SettingsRow>
        )}
        {published && (
          <SettingsRow label={formatMessage("settings.updates.publishedLabel")}>
            <span className="text-body text-ink">{published}</span>
          </SettingsRow>
        )}
        <SettingsRow
          label={formatMessage("settings.updates.statusLabel")}
          description={
            off
              ? formatMessage("settings.updates.offSentence")
              : holding
                ? formatMessage("settings.updates.holdTitle")
                : notSoon
                  ? formatMessage("settings.updates.stoppedSentence")
                  : stateSentence(state, formatMessage)
          }
          keep
        >
          <div className="flex items-center gap-2" data-testid="update-status" data-update-state={state.kind}>
            {off ? (
              <StatusChip tone="muted">{formatMessage("settings.updates.offChip")}</StatusChip>
            ) : notSoon ? (
              <StatusChip tone="ok">{formatMessage("settings.updates.stoppedChip")}</StatusChip>
            ) : (
              <StateChip state={state} formatMessage={formatMessage} />
            )}
          </div>
        </SettingsRow>
        {checkedAt && (
          <SettingsRow label={formatMessage("settings.updates.lastCheckedLabel")}>
            <span className="font-mono text-body text-ink" data-numeric data-testid="update-last-checked">
              {checkedAt}
            </span>
          </SettingsRow>
        )}

        {state.kind === "failed" && (
          <CardBody>
            <InlineBanner
              message={formatMessage(state.messageKey)}
              actionLabel={formatMessage("common.action.retry")}
              onAction={() => void checkForUpdate()}
              separator={false}
              className="px-0"
              testId="update-error"
            />
            {state.detail && (
              <p className="break-all text-meta text-ink-muted">{state.detail}</p>
            )}
          </CardBody>
        )}

        {state.kind === "available" && state.update.notes && (
          <SettingsRow label={formatMessage("settings.updates.notesLabel")} stack>
            <p className="whitespace-pre-line text-body text-ink-muted" data-testid="update-notes">
              {state.update.notes}
            </p>
          </SettingsRow>
        )}

        {state.kind === "installing" && (
          <CardBody>
            <InstallProgress state={state} />
          </CardBody>
        )}

        {state.kind === "installed" && !notSoon && (
          <CardBody>
            <p className="text-body text-ink" data-testid="update-installed">
              {formatMessage("settings.updates.installedVersion", { version: state.update.version })}
            </p>
          </CardBody>
        )}

        {(state.kind === "available" || state.kind === "installed") && (
          <SettingsRow
            label={formatMessage(state.kind === "available" ? "settings.updates.installLabel" : "settings.updates.restartLabel")}
            description={
              state.kind === "available"
                ? formatMessage("settings.updates.installRowDescription")
                : (cutLine ?? formatMessage("settings.updates.restartDescription"))
            }
          >
            {state.kind === "available" ? (
              <Button size="sm" onClick={() => void installUpdate()} data-testid="update-install">
                {formatMessage("settings.updates.updateNow")}
              </Button>
            ) : (
              <Button size="sm" onClick={() => void relaunchIntoUpdate()} data-testid="update-relaunch">
                {formatMessage("settings.updates.restartNow")}
              </Button>
            )}
          </SettingsRow>
        )}
        {!off && (
          <SettingsRow label={formatMessage("settings.updates.manualCheckLabel")} description={formatMessage("settings.updates.manualCheckDescription")}>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void checkForUpdate()}
              data-testid="update-check"
            >
              {formatMessage(state.kind === "checking" ? "settings.updates.chipChecking" : "settings.updates.checkAction")}
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>
      {/* 연결 기록(#5587): 이 기기 안에만 남는 연결 판정 전이. 버그 보고가 닿는 이 페이지에 둔다(폰은 설정 > 정보). */}
      <ConnectionDiagSection appVersion={version} />
    </div>
  );
}

/**
 * Download progress. The bar is a native `<progress>` driven by value/max
 * attributes: CSP forbids the inline width an ordinary div bar would need, and
 * the platform control already announces itself to a screen reader. With no
 * length it is drawn WITHOUT `value`, which is the native indeterminate bar
 * (same as the sidebar card): a gauge that fills a width it does not know would
 * be a lie, but no gauge at all left 「0 B」 standing alone and looked frozen
 * (#4019). The words under it say 「받는 중」 instead of a byte count.
 */
function InstallProgress({
  state,
}: {
  state: Extract<UpdateState, { kind: "installing" }>;
}) {
  const formatMessage = useFormatMessage();
  const percent = progressPercent(state.downloaded, state.total);
  return (
    <div className="flex flex-col gap-1" data-testid="update-progress">
      <progress
        className="progress-bar"
        {...(percent !== null && state.total !== null
          ? { value: state.downloaded, max: state.total }
          : {})}
        aria-label={formatMessage("settings.updates.downloadingLabel")}
      />
      <p
        className={`${percent !== null ? "font-mono " : ""}text-meta text-ink-muted`}
        data-numeric={percent !== null ? true : undefined}
      >
        {progressLabel(state.downloaded, state.total, formatMessage)}
        {percent !== null ? ` (${percent}%)` : ""}
      </p>
    </div>
  );
}
