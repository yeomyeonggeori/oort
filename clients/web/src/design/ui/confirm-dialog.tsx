import * as React from "react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
} from "@/design/ui/dialog";

// Reading this as: a destructive-or-weighty confirmation for internal team users on web + the
// Tauri shell, density 6/10, motion 2/10.

// =============================================================================
// 확인 창 (#5780 · #7487 모달 재디자인 M2(c) · M4).
// 「누르면 되돌리기 어려운 일」 앞의 한 걸음을 D1 공용 창 부품 위에 한 문법으로 세운다.
//
//   [대상 줄] · [40px 정체 타일] 제목(무엇을 할지 묻는 한 문장) · 설명 ·
//   [본문(안내 줄 · 묶음 등)] · [경고 한 줄] · [오류] · [잠긴 까닭] ·
//   보조 채움 알약 취소 | 확정 단추
//
// ## 두 그릇, 한 몸
//
// - `ConfirmDialog`: 화면 위에 처음 뜨는 확인 창. `Dialog` + `role="alertdialog"`.
// - `ConfirmStage`: **이미 떠 있는 표면 안의 단계**. 표면(층 300) 위에 두 번째 대화상자를 세우면 그 스크림(층 200)이
//   앞 표면 아래에 깔려 앞 표면만 밝게 남는다 — 디자인 시스템 §3.4(#4986)가 그 결함을 적고 「확인은 표면 안의 단계로
//   선다」고 정했다. 멤버 프로필의 역할 바꾸기 · 채널 멤버 내보내기 · GitHub 비공개 구독 확인이 이 그릇을 쓴다.
//
// 두 그릇의 몸(`ConfirmBody`)은 같다. 여백 24px(`px-6 pt-6` · `DialogBody` · `DialogFooter p-6`),
// 동적 스크롤 가장자리 선(`DialogBody`), 보조 채움 알약 취소(`variant="secondary"`), 닫기 X 0개,
// 설명을 둘러싼 상자 0개를 함께 지킨다.
//
// ## 계약
//
// - 초점은 열리면 **안전한 쪽(취소)** 으로 들어간다(§3.4 · Q7). 확정은 한 번 더 Tab 이다.
// - `tone="destructive"` 면 확정 단추가 위험 채움이다(파괴 > 주 > 보조, §3.1 · Q8). 기본은 주 단추(잉크).
// - `busy` 면 확정 단추가 `aria-busy` + 진행 낱말이고 다시 눌러도 아무 일 없다. **취소도 `aria-disabled` 이고 눌러도
//   아무 일 없다**: 요청이 이미 나갔으면 취소는 아무것도 되돌리지 못하니, 취소된 것처럼 물러서면 안 된다(#5780 검수 r1 H1).
//   초점은 남는다(`disabled` 가 아니다). 두 그릇 모두 같다 — 대화상자는 Esc·바깥 누름도 같은 가드(`requestClose`)를 거친다.
// - `lockedReason` 이 있으면 확정이 `aria-disabled` 로 잠기고 그 문장을 가리킨다(오프라인 등). 초점은 남는다.
// - **확정은 서고 나서 `CONFIRM_ARM_MS`(500ms) 동안 눌림을 받지 않는다**(#5781, #5818 검수 High): 메뉴 줄·관리 줄을 누른
//   자리에 위험 확정 단추가 서면, 더블클릭이나 떨리는 손의 둘째 누름(250~400ms 뒤)이 그대로 확정을 누른다. 그동안의 누름·
//   Enter·Space 는 아무 일도 하지 않고, 모양은 그대로다(깜빡임·흐림 없음 — 사람이 읽고 누르는 데는 500ms 보다 오래 걸린다).
//   취소는 처음부터 받는다. 줄인 움직임 설정과 무관하게 같은 시간이다(움직임이 아니라 입력의 문제다).
// - **누르고 있는 Enter 의 되풀이로는 확정되지 않는다**(#8080): 거절된 뒤 내용이 새로 서면 떼지 않은 키가 읽지 않은 것을 확정한다.
//   내용이 창 안에서 바뀌는 확인은 `armKey` 로 바뀐 것을 알린다. 그때부터 `CONFIRM_ARM_MS` 를 다시 센다.
// - 문구는 이 파일에 없다. 부르는 쪽이 사전 키로 넘긴다(직접 문구 장부).
// =============================================================================

type ConfirmTone = "default" | "destructive";

/** 확인이 선 뒤 확정 단추가 눌림을 받지 않는 시간(ms). 사람의 더블클릭 간격(대개 500ms 안)을 덮는다. */
export const CONFIRM_ARM_MS = 500;

export interface ConfirmBodyProps {
  /** 선택 정체 타일(40px 반경 10, 아이콘 16px). D1 DialogHeader와 같은 타일을 쓴다. */
  icon?: React.ReactNode;
  /** 정체 타일 색조. 기본 muted, 에이전트는 agent. */
  iconTone?: "muted" | "agent";
  /** 제목 위의 「누구에 대한」 줄(작은 얼굴 + 이름 등). 단계가 본문을 덮어도 대상이 남게 한다. */
  subject?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  /** 설명 아래 본문(DialogBody)에 놓일 선택 내용(안내 줄 · 묶음 · 터미널 펼치기 등). */
  children?: React.ReactNode;
  /** 확정이 되돌릴 수 없을 때 등, 설명 뒤에 위험색으로 서는 한 줄. */
  warning?: string;
  confirmLabel: string;
  /** 요청이 도는 동안 확정 단추의 낱말. */
  busyLabel: string;
  cancelLabel: string;
  tone?: ConfirmTone;
  busy?: boolean;
  /** 실패를 그 자리에서 말한다(토스트가 아니다). */
  error?: string | null;
  /** 확정을 잠그는 까닭(오프라인 등). 주면 확정이 `aria-disabled` 가 되고 이 문장을 가리킨다. */
  lockedReason?: React.ReactNode;
  /** 잠긴 까닭을 시각적으로 숨기고 낭독만 남길 때(로딩 안내 등). */
  lockedReasonSrOnly?: boolean;
  /** 발 첫 줄 선택 뒷말(DialogFooter). */
  footnote?: React.ReactNode;
  /** 발 첫 줄 뒷말 아이콘(12px). */
  footnoteIcon?: React.ReactNode;
  /** 확인받는 내용. 바뀌면 확정이 눌림을 받기까지의 시간을 다시 센다. */
  armKey?: unknown;
  onConfirm: () => void;
  onCancel: () => void;
  /** `data-testid` 접두사: `<id>`·`<id>-confirm`·`<id>-cancel`·`<id>-error`·`<id>-warning`. */
  testId?: string;
  titleTestId?: string;
  descriptionTestId?: string;
  descriptionRole?: React.AriaRole;
  cancelTestId?: string;
  confirmTestId?: string;
  errorTestId?: string;
  lockedReasonId?: string;
  lockedReasonTestId?: string;
}

function ConfirmBody({
  icon,
  iconTone = "muted",
  subject,
  title,
  description,
  children,
  warning,
  confirmLabel,
  busyLabel,
  cancelLabel,
  tone = "default",
  busy = false,
  error = null,
  lockedReason,
  lockedReasonSrOnly = false,
  footnote,
  footnoteIcon,
  armKey,
  onConfirm,
  onCancel,
  testId,
  titleTestId,
  descriptionTestId,
  descriptionRole,
  cancelTestId,
  confirmTestId,
  errorTestId,
  lockedReasonId,
  lockedReasonTestId,
  host,
  cancelRef,
  titleId,
  descriptionId,
}: ConfirmBodyProps & {
  host: "dialog" | "stage";
  cancelRef: React.RefObject<HTMLButtonElement>;
  titleId: string;
  descriptionId: string;
}) {
  const generatedLockedId = React.useId();
  const resolvedLockedId = lockedReasonId ?? generatedLockedId;
  const locked = busy || lockedReason !== undefined;
  // 선 순간부터 `CONFIRM_ARM_MS` 동안 확정은 눌림을 받지 않는다(머리말). 다시 그려져도 시계는 다시 걸리지 않는다(서는 순간 한 번, 그리고 `armKey` 가 바뀔 때).
  const [armedFor, setArmedFor] = React.useState<{ key: unknown } | null>(null);
  const armed = armedFor !== null && Object.is(armedFor.key, armKey);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setArmedFor({ key: armKey }), CONFIRM_ARM_MS);
    return () => window.clearTimeout(timer);
  }, [armKey]);
  const holdKey = (event: React.KeyboardEvent) => {
    // 되풀이를 막는 것은 Enter 뿐이다. Space 는 뗄 때 한 번 누른다.
    if ((!armed && (event.key === "Enter" || event.key === " ")) || (event.repeat && event.key === "Enter")) event.preventDefault();
  };
  const id = (suffix: string) => (testId ? `${testId}-${suffix}` : undefined);
  const hasChildren = children !== undefined && children !== null && children !== false;
  const hasVisibleBody =
    hasChildren ||
    Boolean(warning) ||
    Boolean(error) ||
    (lockedReason !== undefined && !lockedReasonSrOnly);

  const renderedTitle = titleTestId ? <span data-testid={titleTestId}>{title}</span> : title;

  return (
    <>
      {subject !== undefined ? (
        <div data-confirm-subject="" className="shrink-0 px-6 pt-6 pb-0">
          {subject}
        </div>
      ) : null}
      {host === "dialog" ? (
        <DialogHeader
          icon={icon}
          iconTone={iconTone}
          title={renderedTitle}
          titleId={titleId}
          className={subject !== undefined ? "pt-3" : undefined}
        >
          {description !== undefined ? (
            <DialogDescription
              id={descriptionId}
              asChild
              role={descriptionRole}
              data-testid={descriptionTestId}
            >
              <div>{description}</div>
            </DialogDescription>
          ) : null}
        </DialogHeader>
      ) : (
        <header
          data-dialog-header=""
          className={cn(
            "flex shrink-0 items-start gap-3 px-6 pb-0",
            subject !== undefined ? "pt-3" : "pt-6"
          )}
        >
          {icon ? (
            <span
              aria-hidden="true"
              data-dialog-header-tile={iconTone}
              className={cn(
                "flex size-control-lg shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
                iconTone === "agent" ? "bg-agent-soft text-agent" : "bg-surface-muted text-icon"
              )}
            >
              {icon}
            </span>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h3
              id={titleId}
              className="min-w-0 text-title font-semibold text-ink break-keep [overflow-wrap:anywhere]"
              data-testid={titleTestId}
            >
              {title}
            </h3>
            {description !== undefined ? (
              <div
                id={descriptionId}
                role={descriptionRole}
                className="text-label text-ink-muted break-keep wrap-break-word"
                data-testid={descriptionTestId}
              >
                {description}
              </div>
            ) : null}
          </div>
        </header>
      )}
      {hasVisibleBody ? (
        <DialogBody scrollLabel={title}>
          {children}
          {warning ? (
            <p className="break-keep text-body font-semibold text-danger" data-testid={id("warning")}>
              {warning}
            </p>
          ) : null}
          {error ? (
            <p
              className="break-keep text-meta text-danger"
              role="alert"
              data-testid={errorTestId ?? id("error")}
            >
              {error}
            </p>
          ) : null}
          {lockedReason !== undefined && !lockedReasonSrOnly ? (
            <p
              id={resolvedLockedId}
              className="break-keep text-meta text-ink-muted"
              data-testid={lockedReasonTestId}
            >
              {lockedReason}
            </p>
          ) : null}
        </DialogBody>
      ) : null}
      {lockedReason !== undefined && lockedReasonSrOnly ? (
        <p id={resolvedLockedId} className="sr-only" data-testid={lockedReasonTestId}>
          {lockedReason}
        </p>
      ) : null}
      <DialogFooter footnote={footnote} footnoteIcon={footnoteIcon}>
        <Button
          ref={cancelRef}
          type="button"
          variant="secondary"
          className={cn(busy && "opacity-50 hover:opacity-50")}
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onCancel();
          }}
          data-testid={cancelTestId ?? id("cancel")}
          data-dialog-cancel=""
        >
          {cancelLabel}
        </Button>
        <Button
          type="button"
          variant={tone === "destructive" ? "destructive" : "default"}
          busy={busy}
          className={cn(lockedReason !== undefined && !busy && "opacity-50 hover:opacity-50")}
          aria-disabled={locked || undefined}
          aria-describedby={lockedReason !== undefined ? resolvedLockedId : undefined}
          onClick={() => {
            if (armed && !locked) onConfirm();
          }}
          onKeyDown={holdKey}
          onKeyUp={holdKey}
          data-testid={confirmTestId ?? id("confirm")}
          data-tone={tone}
          data-armed={armed ? "true" : "false"}
          data-dialog-primary=""
        >
          {busy ? busyLabel : confirmLabel}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * 화면 위에 처음 뜨는 확인 창. 닫히면 초점이 `opener` 로 돌아간다(`DialogContent`).
 * 요청이 도는 동안(`busy`)에는 Esc·바깥 누름이 닫지 않는다.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  opener,
  ...body
}: Omit<ConfirmBodyProps, "onCancel"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener?: HTMLElement | null;
}) {
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();
  // 닫는 길(Esc·바깥 누름·취소)은 하나의 가드를 거친다: 요청이 도는 동안에는 닫히지 않는다.
  const requestClose = (next: boolean) => {
    if (body.busy && !next) return;
    onOpenChange(next);
  };
  return (
    <Dialog open={open} onOpenChange={requestClose}>
      {open && (
        <DialogContent
          role="alertdialog"
          opener={opener ?? null}
          // 제목이 자기 id 를 쓰므로(`titleId`) Radix 가 자동으로 거는 이름 연결은 없는 요소를 가리킨다 → 창의 이름이 비었다(#5818 검수 r2).
          aria-labelledby={titleId}
          aria-describedby={body.description !== undefined ? descriptionId : undefined}
          data-testid={body.testId}
          onEscapeKeyDown={(event) => {
            if (body.busy) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (body.busy) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelRef.current?.focus({ preventScroll: true });
          }}
        >
          <ConfirmBody
            {...body}
            host="dialog"
            cancelRef={cancelRef}
            titleId={titleId}
            descriptionId={descriptionId}
            onCancel={() => requestClose(false)}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

/**
 * 떠 있는 표면 **안의** 확인 단계(§3.4). 부르는 쪽이 자기 본문 자리에 이것을 세우고, Esc·바깥 누름은 그 표면이
 * 받아 `onCancel` 로 보낸다. 서면 초점이 취소로 들어간다.
 */
export function ConfirmStage({
  className,
  autoFocus = true,
  ...body
}: ConfirmBodyProps & {
  className?: string;
  /** 서면 초점을 취소로 옮길지. 기본은 옮긴다(§3.4). 견본(갤러리)처럼 사람이 부르지 않은 단계만 끈다. */
  autoFocus?: boolean;
}) {
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();
  React.useEffect(() => {
    if (autoFocus) cancelRef.current?.focus({ preventScroll: true });
    // 서는 순간 한 번만: 다시 그려질 때 초점을 빼앗지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      role="group"
      aria-labelledby={titleId}
      aria-describedby={body.description !== undefined ? descriptionId : undefined}
      className={cn("flex min-h-0 min-w-0 flex-col overflow-y-auto", className)}
      data-testid={body.testId}
    >
      <ConfirmBody {...body} host="stage" cancelRef={cancelRef} titleId={titleId} descriptionId={descriptionId} />
    </div>
  );
}
