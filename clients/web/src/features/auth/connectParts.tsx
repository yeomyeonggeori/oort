import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { ReactNode } from "react";
import { Globe } from "lucide-react";
import { Button } from "@/design/ui/button";
import { InlineBanner } from "@/features/common/States";
import { splitNoticeSentence } from "@/lib/sessionNotice";
import { serverLabel } from "./entryInput";
import "./loginNotice.css";

// Reading this as: onboarding for internal team users on web+Tauri,
// density 5/10, motion 2/10.
//
// 로그인 전 세 화면(D0·D1·D1′)이 나눠 쓰는 조각. 값은 시안
// `claudedocs/onboarding-2.0/mockups.html`의 `.field`·`.chip`·`.svr`·`.divider`다.

/**
 * 시안 `.field`: 라벨(13/600 잉크 흐림) + 그릇 + 힌트나 오류. 오류가 있으면 힌트
 * 자리를 오류가 대신한다(문제 자리의 합니다체 오류, D11).
 */
export function OnboardingFieldBlock({
  id,
  label,
  optional = false,
  hint,
  hintId,
  error,
  errorId,
  errorTestId,
  quiet = false,
  children,
}: {
  id: string;
  label: string;
  optional?: boolean;
  hint?: string;
  hintId?: string;
  error?: string | null;
  errorId?: string;
  errorTestId?: string;
  /** 칸이 하나뿐이고 자리 글이 같은 말을 하는 화면(#8155): 이름표와 힌트를 읽는 도구에만 남긴다. 오류는 늘 보인다. */
  quiet?: boolean;
  children: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  return (
    <div className="onboarding-field-block">
      <label htmlFor={id} className={quiet ? "sr-only" : "onboarding-field-label"}>
        {label}
        {optional && <span className="font-normal">{formatMessage("auth.field.optionalMarker")}</span>}
      </label>
      {children}
      {error ? (
        <p
          id={errorId}
          role="alert"
          className="break-keep text-meta text-danger [overflow-wrap:anywhere]"
          data-testid={errorTestId}
        >
          {error}
        </p>
      ) : hint ? (
        <p
          id={hintId}
          className={quiet ? "sr-only" : "break-keep text-meta text-ink-muted [overflow-wrap:anywhere]"}
        >
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * 시안 `.chip`: 이 화면이 어느 서버를 향하는지. [바꾸기]는 D0로 돌아간다.
 * 칩은 정보이고, 행동은 옆의 버튼 하나다.
 */
export function ServerChip({
  base,
  onChange,
  changeDisabled = false,
}: {
  base: string;
  onChange?: () => void;
  changeDisabled?: boolean;
}) {
  const formatMessage = useFormatMessage();
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="connect-server-chip">
      <span className="onboarding-chip">
        <Globe className="size-4 shrink-0" aria-hidden="true" />
        <span className="sr-only">{formatMessage("auth.serverChip.prefix")}</span>
        <b className="min-w-0 truncate font-semibold text-ink" data-testid="connect-server-chip-host">
          {serverLabel(base)}
        </b>
      </span>
      {onChange && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-ink-muted"
          onClick={onChange}
          disabled={changeDisabled}
          aria-label={formatMessage("auth.serverChip.changeLabel", { host: serverLabel(base) })}
          data-testid="connect-server-change"
        >
          {formatMessage("auth.serverChip.change")}
        </Button>
      )}
    </div>
  );
}

/** 시안 `.divider`: 가는 선 사이의 작은 제목. 목록의 이름표다. */
export function OnboardingDivider({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="onboarding-divider">
      {children}
    </p>
  );
}

/**
 * 시안 `.svr`: 발견·최근 서버 한 줄. 초록 점은 「이 네트워크에서 방금 보였다」는
 * 사실에만 선다(최근 서버는 살아 있는지 모르므로 점이 없다).
 */
export function ServerRow({
  name,
  base,
  detail,
  live,
  onGo,
  testId,
}: {
  name: string;
  base: string;
  /** 둘째 줄. 없으면 스킴을 뗀 주소. */
  detail?: string;
  live: boolean;
  onGo: () => void;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  return (
    <li className="onboarding-server-row glass" data-testid={testId}>
      {live ? (
        <span className="onboarding-server-dot" aria-hidden="true" />
      ) : null}
      <span className="min-w-0 flex-1">
        <b className="block truncate text-body font-semibold text-ink">{name}</b>
        <span className="block truncate font-mono text-meta text-ink-muted">
          {detail ?? serverLabel(base)}
        </span>
      </span>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="onboarding-action-sm"
        data-variant="secondary"
        onClick={onGo}
        aria-label={formatMessage("auth.serverRow.selectLabel", { name })}
        data-testid={`${testId}-go`}
      >
        {formatMessage("auth.serverRow.select")}
      </Button>
    </li>
  );
}

/**
 * 로그인 열의 안내 줄 한 벌(위쪽 띠 시안 12-11 B-2 · C-1 ~ C-3, #6879 · #6919). 서버 칩 아래 · 폼 위의 안내 자리(`notices`)에
 * 서는 안내(업데이트 · 오프라인 · 세션 안내)가 모두 이 줄로 선다. 그릇은 같은 화면 서버 줄의 값(둥근 안내 띠 · `--surface` +
 * `--elevation-rest`), 단추는 서버 줄 「선택」과 같은 `onboarding-action-sm`(그림자 없음, `loginNotice.css` #7065). 안내 띠의 기본 면(`--surface-muted`)은 이 바닥
 * 위에서 거의 안 보여 서버 줄과 같은 면을 쓴다. 문장은 사전 문장 그대로이고, 화면에서만 첫 문장(굵게)과 나머지(보조 줄)로 나눠 보인다.
 * 줄 사이 간격은 열 간격(`.onboarding-frame-col`의 `--spacing-4`) 그대로라 감싸는 상자를 두지 않는다.
 */
export function LoginNoticeRow({
  text,
  testId,
  actionLabel,
  actionBusy,
  onAction,
}: {
  text: string;
  testId: string;
  actionLabel?: string;
  actionBusy?: boolean;
  onAction?: () => void;
}) {
  const { lead, rest } = splitNoticeSentence(text);
  return (
    <InlineBanner
      variant="band"
      tone="neutral"
      message={lead}
      detail={rest ?? undefined}
      actionLabel={actionLabel}
      actionBusy={actionBusy}
      onAction={onAction}
      actionClassName="onboarding-action-sm"
      testId={testId}
      className="login-notice-row bg-surface shadow-sm"
    />
  );
}
