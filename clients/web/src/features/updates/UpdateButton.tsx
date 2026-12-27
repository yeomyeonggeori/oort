import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { ArrowDownToLine, Check, CircleAlert, Loader2, RefreshCw, Sparkles } from "lucide-react";
import {
  RELEASE_NOTES_SETTINGS_PAGE,
  type ReleaseNote,
} from "@momo/core/features/releaseNotes/model";
import { RELEASE_NOTES } from "@momo/core/features/releaseNotes/notes";
import { applyKeyboardModality } from "@/design/focusModality";
import { Button } from "@/design/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/design/ui/popover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useAppLocale } from "@/i18n/localeContext";
import {
  cardChanges,
  type CardChange,
  cardVersionLine,
  pillGlyph,
  pillTooltip,
  pillWord,
  pillWorthShowing,
  RAIL_CARD_GAP,
  railCardBottomPadding,
  progressLabel,
  progressPercent,
  restartCutLine,
  type UpdateState,
} from "./model";
import {
  checkForUpdate,
  installUpdate,
  noteUpdateCardClosed,
  relaunchIntoUpdate,
  updateCardDismissed,
  useRestartCut,
  useUpdateState,
} from "./store";
import { Tooltip } from "@/design/ui/tooltip";
import type { LocaleService } from "@momo/core/i18n";

// =============================================================================
// 「업데이트」 단추 + 진행 카드 (owner 결재 2026-10-16, Cursor 방식 · 자리와 모양은 #8126 물음 ③ C, owner 2026-12-26).
//
// 새 버전이 있는 동안만 프로필 **바로 위**에 서는 단추 하나다. 점·배너·X는 없다: 업데이트가
// 있으면 단추가 있고, 없으면 없다. 펼친 사이드바에서는 「찾거나 시키기」 칸과 같은 폭의 한 줄(`placement="row"`),
// 접힘(⌘B)에서는 레일의 내 얼굴 위 44 × 36에 그림 하나(`placement="rail"`)다. 어느 쪽도 내 이름과 얼굴의 자리를 쓰지 않는다.
// 받는 동안에는 단추의 면이 왼쪽부터 받은 만큼 차오르고 퍼센트가 선다. 둘은 동시에 마운트되지 않는다. 브라우저 탭에서는
// 업데이트 상태가 생기지 않아(`startUpdateWatch` 는 데스크탑 전용) 아무것도 그리지 않는다.
//
// 누르면: 새 버전이면 받기를 시작하고, 어떤 상태든 단추 위쪽에 카드가 열린다. 받는
// 동안은 게이지, 끝나면 「다시 시작할까요?」와 「나중에 · 지금 다시 시작」(#8115, owner 2026-12-22: 앱이 스스로
// 다시 시작하지 않는다), 실패하면 이유와 「다시 확인」. 이 맥에서 로컬 작업이 돌면 지금 누를 때 무엇이 끊기는지
// 한 줄을 보인다(#5661, 판정은 코어 `localWork.ts`). 「나중에」 뒤에는 단추만 남고, 누르면 같은 물음이 열린다.
//
// 설명은 공용 툴팁이 눈에, 단추의 이름(「업데이트. <설명>」)이 낭독에 말한다. 카드가 열리면 툴팁은 물러난다.
// 차오르는 면과 카드의 게이지는 `<progress>` 의 value/max 속성이라 인라인 스타일이 필요 없다.
// =============================================================================

function cardTitle(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string {
  switch (state.kind) {
    case "available":
      return cardVersionLine(state, formatMessage) ?? formatMessage("settings.updates.cardTitleAvailable", { version: state.update.version });
    case "installing":
      return cardVersionLine(state, formatMessage) ?? formatMessage("settings.updates.cardTitleInstalling");
    case "installed":
      return formatMessage("settings.updates.cardTitleRestart");
    case "failed":
      return formatMessage("settings.updates.cardTitleFailed");
    case "checking":
      return formatMessage("settings.updates.cardTitleChecking");
    case "current":
      return formatMessage("settings.updates.cardTitleCurrent");
    default:
      return formatMessage("settings.updates.label");
  }
}

function cardSubline(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string | null {
  switch (state.kind) {
    case "available":
      return formatMessage("settings.updates.cardSublineAvailable");
    case "installing":
      return formatMessage("settings.updates.cardSublineInstalling");
    case "installed":
      return formatMessage("settings.updates.cardSublineRestart");
    case "failed":
      return formatMessage(state.messageKey);
    default:
      return null;
  }
}

/** 레일 카드의 아래 여백을 지금 화면에서 잰다(순수 판정은 `model.ts` `railCardBottomPadding`). */
function readRailCardBottomPadding(pill: HTMLElement | null): number {
  if (typeof window === "undefined" || pill === null) return RAIL_CARD_GAP;
  const composers = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-shell]"), (el) => el.getBoundingClientRect());
  return railCardBottomPadding(pill.getBoundingClientRect().right, window.innerHeight, composers);
}

function CardIcon({ state }: { state: UpdateState }) {
  const cls = "size-4";
  if (state.kind === "installed") return <Check className={cls} aria-hidden="true" />;
  if (state.kind === "failed")
    return <CircleAlert className={`${cls} text-danger`} aria-hidden="true" />;
  return <ArrowDownToLine className={`${cls} text-signal-text`} aria-hidden="true" />;
}

/** 단추의 그림. 크기를 모르는 받는 중에는 차오를 면도 퍼센트도 없어 도는 표시가 상태를 말한다. */
function PillIcon({ state }: { state: UpdateState }) {
  const glyph = pillGlyph(state);
  if (glyph === "progress") return <Loader2 aria-hidden="true" className="spinner-busy" data-pill-glyph={glyph} />;
  if (glyph === "restart") return <RefreshCw aria-hidden="true" data-pill-glyph={glyph} />;
  return <ArrowDownToLine aria-hidden="true" data-pill-glyph={glyph} />;
}

/** 카드의 단추. 글이 카드보다 넓으면(큰 글자 · 긴 낱말) 카드 밖으로 나가지 않고 글이 접힌다(#8126). */
const CARD_BUTTON = "h-auto min-h-control max-w-full whitespace-normal py-1";

/**
 * 카드의 바뀐 점(#6083): 새로 생긴 것은 반짝임, 고친 것은 체크 한 칸과 한 줄 제목, 그 아래 「전체 보기」. 세 줄을 넘지 않고
 * 줄이 없으면 이 묶음 자체를 그리지 않는다(부르는 쪽).
 */
function CardChanges({
  items,
  onSeeAll,
  formatMessage,
}: {
  items: readonly CardChange[];
  onSeeAll: (() => void) | null;
  formatMessage: LocaleService["formatMessage"];
}) {
  return (
    <div className="flex flex-col gap-1" data-testid="update-card-changes">
      <ul className="flex flex-col gap-1">
        {items.map((item) => (
          <li key={item.id} className="flex items-start gap-2 text-meta text-ink" data-change-kind={item.kind}>
            {item.kind === "fix" ? (
              <Check aria-hidden="true" className="mt-px size-4 shrink-0 text-ink-muted" />
            ) : (
              <Sparkles aria-hidden="true" className="mt-px size-4 shrink-0 text-ink-muted" />
            )}
            <span className="min-w-0 break-keep">{item.text}</span>
          </li>
        ))}
      </ul>
      {onSeeAll && (
        <Button
          size="sm"
          variant="ghost"
          className="ml-3 self-start text-signal-text"
          onClick={onSeeAll}
          data-testid="update-card-see-all"
        >
          {formatMessage("settings.updates.cardSeeAll")}
        </Button>
      )}
    </div>
  );
}

/** 「전체 보기」는 카드를 닫고 설정의 업데이트 소식으로 간다(경로는 객체로: 한 줄 문자열은 직접 문구 장부가 문장으로 센다). */
function RoutedCardChanges({
  close,
  ...rest
}: { close: () => void } & Omit<Parameters<typeof CardChanges>[0], "onSeeAll">) {
  const navigate = useNavigate();
  const onSeeAll = () => {
    close();
    navigate({ pathname: "/settings", search: `?section=${RELEASE_NOTES_SETTINGS_PAGE}` });
  };
  return <CardChanges {...rest} onSeeAll={onSeeAll} />;
}

/**
 * 카드 안에서 Tab은 카드가 직접 옮긴다(#5708): 틀(초점은 여기서 시작) → 첫 단추 → … → 마지막 단추 → 첫 단추, Shift+Tab은 거꾸로(틀에서는
 * 마지막 단추). WebKit 기본 설정은 Tab이 단추에 서지 않아(맥 「키보드 탐색」 꺼짐) 브라우저 순서에 맡기면 초점이 `body`로 나가 카드가 닫힌다.
 */
function moveCardFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab" || event.ctrlKey || event.metaKey) return;
  const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled)"));
  if (stops.length === 0) return;
  event.preventDefault();
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const step = event.shiftKey ? -1 : 1;
  const next = at === -1 ? (event.shiftKey ? stops.length - 1 : 0) : (at + step + stops.length) % stops.length;
  // Radix 초점 범위(`FocusScope`, 끝에서 도는 규칙)도 같은 키를 읽고 끝 단추에서 스스로 옮긴다. 같은 자리로 가지만 우리가 먼저 옮기면
  // 그 뒤 범위가 옮긴 자리를 끝으로 읽고 한 번 더 옮겨 버린다 — 그 처리가 끝난 뒤에 옮긴다.
  queueMicrotask(() => stops[next]?.focus());
}

export function UpdateButton({
  placement = "row",
  notes = RELEASE_NOTES,
}: {
  placement?: "row" | "rail";
  /** 카드의 바뀐 점이 읽는 소식(앱에 묶인 소식 파일). 시험 · 캡처가 바꿔 넣는다. */
  notes?: readonly ReleaseNote[];
}) {
  const state = useUpdateState();
  const formatMessage = useFormatMessage();
  const messageLocale = useAppLocale()?.service.messageLocale ?? "en-US";
  const inRouter = useInRouterContext();
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  // 다시 시작할지 묻는 카드가 열려 있는 동안만 이 맥의 작업을 읽는다.
  const cut = useRestartCut(open && state.kind === "installed");
  // 사람이 누르지 않았는데 열린 카드인가(#5661 H2). 그 카드는 초점을 가져가지 않는다: 받기가 끝나는
  // 순간 입력창에서 글을 쓰던 사람의 다음 Space·Enter가 카드 단추(「지금 다시 시작」)를 누르게 된다. 알약을 눌러 연 카드만 초점이 들어간다.
  const autoOpened = useRef(false);
  // 저절로 열린 카드가 뜰 때 초점이 있던 곳(쓰던 입력창). 「나중에」를 누르면 그리로 돌아간다.
  const focusBefore = useRef<HTMLElement | null>(null);
  // 카드 바깥을 눌러(또는 초점을 바깥으로 옮겨) 닫았나(수리 2회차 H1). 그렇게 닫힌 카드는 초점을 알약으로 되돌리지 않는다: 사람은
  // 누른 곳(입력창)으로 갔고, 알약에 남은 초점은 다음 Enter·Space 두 번을 묻지 않는 「지금 다시 시작」으로 바꾼다. Esc로 닫을 때만 연 곳으로.
  const closedFromOutside = useRef(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const cutId = useId();
  const textId = useId();
  const actionsId = useId();
  const rail = placement === "rail";
  // 접힌 레일의 카드는 입력창 독 위에 선다. 초안이 자라 독이 커지면 그 자리에서 다시 잰다(수리 3회차 M2 — 다음 그리기를 기다리지 않음).
  const [, remeasure] = useState(0);
  useEffect(() => {
    if (!rail || !open || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => remeasure((n) => n + 1));
    for (const dock of document.querySelectorAll("[data-composer-shell]")) observer.observe(dock);
    return () => observer.disconnect();
  }, [rail, open]);
  // 설치가 끝나면 카드를 열어 다시 시작할지 묻는다. 어디서 시작했든(설정 화면 포함) 펼침·접힘 가운데 마운트된 쪽이 연다.
  // 사람이 닫은 뒤에는 새로 마운트된 알약(목록 열 접기·펴기, 설정 화면)이 다시 열지 않는다(수리 2회차).
  useEffect(() => {
    if (state.kind === "installed" && !openRef.current && !updateCardDismissed()) {
      autoOpened.current = true;
      setOpen(true);
    }
  }, [state.kind]);

  const cutLine = state.kind === "installed" && cut !== null ? restartCutLine(cut, formatMessage) : null;
  const subline = cutLine ?? cardSubline(state, formatMessage);

  // 카드가 열려 있는 동안은 상태가 확인 중·최신·확인 실패로 바뀌어도 단추를 유지한다.
  // 「다시 확인」을 누른 사람이 결과를 보기 전에 줄이 사라지면 아무 일도 없었던 것처럼 읽힌다.
  if (!pillWorthShowing(state) && !open) return null;

  const tooltip = pillTooltip(state, formatMessage);
  const label = tooltip
    ? formatMessage("settings.updates.labelWithDescription", { description: tooltip })
    : formatMessage("settings.updates.label");
  const percent =
    state.kind === "installing" ? progressPercent(state.downloaded, state.total) : null;
  const amount = percent === null ? null : formatMessage("settings.updates.pillPercent", { percent });
  // 단추 줄은 설치를 마친 카드에만 이름을 단다(낭독 설명에 이어 붙임). 다른 상태의 단추는 그대로.
  const cardHasActions = state.kind === "installed";
  const changes = cardChanges(notes, state, messageLocale, formatMessage);

  const onPill = (event: MouseEvent<HTMLButtonElement>) => {
    autoOpened.current = false;
    // 키보드(Enter·Space)로 눌렀으면 표지를 올려 틀의 초점 고리가 서게 한다(#5708): Enter·Space는 표지를 올리지 않아 `pointer`인 채면 링이 걷힌다.
    // 마우스로 누르면 `detail`이 1 이상이라 표지가 그대로(`pointer`) 링이 뜨지 않는다.
    if (event.detail === 0) applyKeyboardModality(document);
    setOpen(true);
    if (state.kind === "available") void installUpdate();
  };
  // 닫는 길은 셋(「나중에」·Esc·바깥 누름)이고 뜻은 하나다: 다시 마운트돼도 저절로 열지 않는다(수리 2회차).
  const onLater = () => {
    setOpen(false);
    noteUpdateCardClosed();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) noteUpdateCardClosed();
      }}
      modal={false}
    >
      <PopoverAnchor virtualRef={buttonRef} />
      <Tooltip
        label={open ? undefined : (tooltip ?? undefined)}
        side={rail ? "right" : "top"}
        maxWidth="reason"
        className={rail ? undefined : "mt-2 flex"}
      >
        <button
          ref={buttonRef}
          type="button"
          onClick={onPill}
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="update-pill"
          data-placement={placement}
          data-update-state={state.kind}
          className="update-entry band-surface hover:bg-surface press-instant-fill focus-visible:focus-ring"
        >
          {percent !== null && state.kind === "installing" && state.total !== null && (
            <progress className="update-fill" value={state.downloaded} max={state.total} aria-hidden="true" />
          )}
          {/* 접은 칸에는 하나만 선다: 그림, 받는 중이면 퍼센트. */}
          {(!rail || amount === null) && <PillIcon state={state} />}
          {!rail && <span data-testid="update-pill-word">{pillWord(state, formatMessage)}</span>}
          {amount !== null && (
            <span className="update-amount" data-numeric data-testid="update-pill-amount">
              {amount}
            </span>
          )}
        </button>
      </Tooltip>
      <PopoverContent
        side={rail ? "right" : "top"}
        align={rail ? "end" : "start"}
        sideOffset={rail ? 10 : 16}
        opener={buttonRef.current}
        // 다시 시작을 실행하는 단추는 어떤 길로 열려도 첫 초점을 받지 않는다(수리 3회차 H1): 알약으로 연 카드는 카드 틀에 초점을 두고
        // (단추는 Tab으로 가야 닿는다), 저절로 연 카드는 초점을 옮기지 않는다. 닫힐 때도 초점이 카드 밖 어딘가(입력창)에 있으면 알약으로
        // 끌어오지 않는다. 틀에 초점이 오면 낭독은 카드 이름 · 제목 · 부제 · 단추 이름을 읽는다(`aria-describedby`).
        onOpenAutoFocus={(event) => {
          closedFromOutside.current = false;
          focusBefore.current = autoOpened.current && document.activeElement instanceof HTMLElement ? document.activeElement : null;
          event.preventDefault();
          if (!autoOpened.current && event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
        }}
        onInteractOutside={() => {
          closedFromOutside.current = true;
        }}
        onCloseAutoFocus={(event) => {
          const back = focusBefore.current;
          if (
            closedFromOutside.current ||
            (autoOpened.current && document.activeElement && document.activeElement !== document.body)
          )
            event.preventDefault();
          else if (back !== null && back !== document.body && back.isConnected) {
            event.preventDefault();
            back.focus();
          }
        }}
        // 접힌 레일: 카드는 입력창 위쪽 끝보다 위에 선다(H2). 붙은 알약에서 떨어져도 끝까지 밀어 올린다.
        {...(rail ? { collisionPadding: { top: RAIL_CARD_GAP, bottom: readRailCardBottomPadding(buttonRef.current) }, sticky: "always" as const } : {})}

        onKeyDown={moveCardFocus}
        aria-label={formatMessage("settings.updates.appLabel")}
        aria-describedby={cardHasActions ? `${textId} ${actionsId}` : textId}
        data-testid="update-card"
        data-update-state={state.kind}
        className="update-card flex flex-col gap-3 p-4 focus-visible:focus-ring"
      >
        <div className="flex items-start gap-3">
          <span className="mt-1 flex size-6 shrink-0 items-center justify-center rounded-md bg-surface-muted">
            <CardIcon state={state} />
          </span>
          <div id={textId} className="min-w-0 flex-1" aria-live="polite">
            <p
              className="break-keep text-body font-semibold text-ink"
              data-numeric={cardVersionLine(state, formatMessage) !== null ? true : undefined}
              data-testid="update-card-title"
            >
              {cardTitle(state, formatMessage)}
            </p>
            {subline && (
              <p id={cutId} className="break-keep text-meta text-ink-muted" data-testid="update-card-subline">
                {subline}
              </p>
            )}
          </div>
        </div>

        {changes.length > 0 &&
          (inRouter ? (
            <RoutedCardChanges items={changes} close={() => setOpen(false)} formatMessage={formatMessage} />
          ) : (
            <CardChanges items={changes} onSeeAll={null} formatMessage={formatMessage} />
          ))}

        {state.kind === "installing" && (
          <div className="flex flex-col gap-1" data-testid="update-card-progress">
            {/* value 를 빼면 네이티브 불확정(indeterminate) 막대다: 길이를 모르는데
                채워진 척하는 막대는 거짓이다. */}
            <progress
              className="progress-bar"
              {...(percent !== null && state.total !== null
                ? { value: state.downloaded, max: state.total }
                : {})}
              aria-label={formatMessage("settings.updates.downloadingLabel")}
            />
            <p
              className={`flex justify-between ${percent !== null ? "font-mono " : ""}text-meta text-ink-muted`}
              data-numeric={percent !== null ? true : undefined}
            >
              <span>{progressLabel(state.downloaded, state.total, formatMessage)}</span>
              {percent !== null && <span>{percent}%</span>}
            </p>
          </div>
        )}

        {state.kind === "available" && (
          <div className="flex justify-end">
            <Button size="sm" className={CARD_BUTTON} onClick={() => void installUpdate()} data-testid="update-card-install">
              {formatMessage("settings.updates.downloadNow")}
            </Button>
          </div>
        )}
        {state.kind === "installed" && (
          // 이 폭에는 두 단추가 겨우 한 줄이다. 왼쪽 여백을 12까지 나눠 쓰고, 그래도 모자라면 두 줄로 접는다(#8126).
          <div id={actionsId} className="-ms-3 flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="secondary" className={CARD_BUTTON} onClick={onLater} data-testid="update-card-later">
              {formatMessage("settings.updates.later")}
            </Button>
            <Button
              size="sm"
              className={CARD_BUTTON}
              onClick={() => void relaunchIntoUpdate()}
              // 무엇이 끊기는지(위 부제)를 단추와 함께 읽힌다.
              aria-describedby={cutLine ? cutId : undefined}
              data-testid="update-card-now"
            >
              <RefreshCw aria-hidden="true" />
              {formatMessage("settings.updates.restartNow")}
            </Button>
          </div>
        )}
        {state.kind === "failed" && (
          <div className="flex justify-end">
            <Button
              size="sm"
              className={CARD_BUTTON}
              onClick={() => void checkForUpdate()}
              data-testid="update-card-recheck"
            >
              {formatMessage("common.action.checkAgain")}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
