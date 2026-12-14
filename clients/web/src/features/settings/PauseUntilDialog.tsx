import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  customPauseUntil,
  customPauseUntilMessageKey,
  pauseUntilAtMs,
  pauseUntilConfirmLabelKey,
  pauseUntilCurrentLabel,
  pauseUntilDescriptionKey,
  pauseUntilHint,
  pauseUntilOptions,
  pauseUntilTitleKey,
  type PauseUntilChoice,
  type PauseUntilKind,
} from "@momo/core/features/presence/pauseUntil";
import {
  localDateInputValue,
  localTimeInputValue,
} from "@momo/core/features/presence/customStatus";
import {
  isCalendarDayInRange,
  parseCalendarDayKey,
  parseTimeValue,
  type CalendarRange,
} from "@momo/core/lib/calendar";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Calendar, TimePicker } from "@/design/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { BlockedReason } from "@/features/common/BlockedReason";

import { useLocaleService } from "@/i18n/useLocaleService";
// Reading this as: confirm dialog for a notification pause, opened from settings and
// from the sidebar profile menu, internal team users on web+Tauri, density 7/10,
// motion 2/10.

// =============================================================================
// 멈춤의 기한을 고르는 다이얼로그 (ADR-0204 D2, #2899).
//
// 알림 일시 중지(설정 › 알림)와 방해 금지(사이드바 프로필 메뉴)가 **같은 모양**으로
// 기한을 받는다. 두 스위치는 기한을 고르고 나서야 켜지고, 「직접 끌 때까지」는 목록에
// 없다. 이 다이얼로그는 쓰지 않는다 — 고른 끝 시각을 `onConfirm` 으로 올릴 뿐이고,
// 쓰기 길(방해 금지는 `PUT /presence`, 일시 중지는 `PATCH /notification-rules`)은
// 부르는 쪽이 갖는다. 길이 다르기 때문이다: 서버는 방해 금지를 고를 때 일시 중지를
// 같은 트랜잭션에서 묶어 켜므로, 방해 금지 쪽이 규칙을 따로 쓰면 묶음이 끊긴다.
//
// ## 왜 `ListboxSelect` 인가 (시각 결정의 근거)
//
// 상태 글의 만료(`SetStatusDialog`)가 이미 이 문법이다: 「만료」 `Select` 에
// 30분·1시간·오늘까지가 있고, 「시각 고르기」를 고를 때만 날짜·시간 칸이 선다. 같은
// 제품에서 「언제까지」를 고르는 두 자리가 다른 모양이면 사람이 한쪽을 배운 것이 다른
// 쪽에 안 통한다. 그래서 라디오 목록을 새로 만들지 않고 같은 닫힌 칸 + 날짜·시간
// `Input` 을 쓴다. 다만 열리는 목록은 OS 팝업(회색 반투명 메뉴)이 아니라 앱의 메뉴·팝오버
// 토큰으로 그리는 `ListboxSelect` 다(#4106, owner 0.1.32 실기). 옵션 글에 끝 시각을 붙여(「30분 ·
// 오후 9:37까지」) 누르기 전에 틀린 선택이 읽히게 하는 것은 그대로다 — 목록에서는 끝 시각이
// 라벨 아래 흐린 줄을 갖는다.
//
// ## 시계
//
// 「30분」은 **확인을 누른 시각**부터 센다(열어 둔 시간이 아니다). 옵션 글의 끝 시각은
// 그리는 때의 시계라, 열어 둔 채 오래 있으면 몇 분 어긋날 수 있다 — 서버에 가는 값은
// 언제나 확인 때의 시계로 새로 센다.
// =============================================================================

export function PauseUntilDialog({
  kind,
  open,
  onOpenChange,
  opener,
  running,
  currentUntilMs,
  pending,
  failure,
  offline: offlineProp,
  onConfirm,
  nowMs,
}: {
  kind: PauseUntilKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: DialogFocusTarget | null;
  /** 지금 이 멈춤이 켜져 있는가. 켜져 있으면 설명 아래에 진행 중인 기한 한 줄이 선다. */
  running: boolean;
  /** 켜져 있는 멈춤의 끝 시각. 없으면 기한 없는 행이다. */
  currentUntilMs?: number;
  /** 쓰기가 날고 있다. 확인은 잠기고, 이 동안은 Esc·바깥 누름으로 닫히지 않는다. */
  pending: boolean;
  /** 쓰기가 실패했을 때 부르는 쪽이 넘기는 문장. 다이얼로그가 열린 채 이유를 말한다. */
  failure: string | null;
  /** 생략하면 연결 상태를 스스로 읽는다. 설정 화면은 자기가 아는 값을 넘긴다. */
  offline?: boolean;
  onConfirm: (untilMs: number) => void;
  /** 시험이 시계를 고정한다. 생략하면 `Date.now()`. */
  nowMs?: number;
}) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const hookOffline = useOffline();
  const offline = offlineProp ?? hookOffline;
  const selectId = useId();
  const selectLabelId = useId();
  const timeId = useId();
  const seededRef = useRef(false);
  const [choice, setChoice] = useState<PauseUntilChoice | "">("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const now = nowMs ?? Date.now();
  const busy = pending || offline;
  // `customPauseUntil`은 `atMs <= nowMs`를 거절하므로 고를 수 있는 하한은 `now + 1`이다.
  const minAtMs = now + 1;
  const range: CalendarRange = { minAtMs };
  const parsedDay = parseCalendarDayKey(date);
  const parsedTime = parseTimeValue(time, {
    hourCycle: locale.context.hourCycle,
    locale: locale.context.formatLocale,
  });
  const canonicalTime = parsedTime?.value ?? time;
  const dayValid = parsedDay !== null && isCalendarDayInRange(parsedDay, range);
  const dateInvalid = customError !== null && !dayValid;
  const timeInvalid = customError !== null && (parsedTime === null || dayValid);

  useEffect(() => {
    if (!open) {
      // 닫히면 고른 것도 접는다. 다음에 열 때 지난번 선택이 이미 눌려 있으면 사람이
      // 확인만 눌러 같은 기한을 다시 거는 쪽이 사고다.
      seededRef.current = false;
      setChoice("");
      setCustomError(null);
      return;
    }
    if (seededRef.current) return;
    seededRef.current = true;
    // 「직접 고르기」를 열면 한 시간 뒤의 날짜·시각이 미리 채워져 있다(`SetStatusDialog`
    // 와 같은 씨앗). 자정을 넘는 한 시간 뒤면 날짜도 함께 넘어간다.
    const placeholder = (nowMs ?? Date.now()) + 60 * 60_000;
    setDate(localDateInputValue(placeholder));
    setTime(localTimeInputValue(placeholder));
  }, [open, nowMs]);

  const options = pauseUntilOptions(now);

  const confirm = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || choice === "") return;
    const clock = nowMs ?? Date.now();
    if (choice === "custom") {
      const parsed = customPauseUntil(date, canonicalTime, clock);
      if (!parsed.ok) {
        setCustomError(formatMessage(customPauseUntilMessageKey(parsed.reason)));
        return;
      }
      setCustomError(null);
      onConfirm(parsed.atMs);
      return;
    }
    onConfirm(pauseUntilAtMs(choice, clock));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        opener={opener}
        data-testid="pause-until-dialog"
        className={cn(
          "gap-3 overflow-hidden p-6",
          choice === "custom" && "max-w-pane-calendar"
        )}
      >
        <div className="flex shrink-0 flex-col gap-1">
          <DialogTitle>{formatMessage(pauseUntilTitleKey(kind))}</DialogTitle>
          <DialogDescription className="break-keep">
            {formatMessage(pauseUntilDescriptionKey(kind))}
          </DialogDescription>
        </div>

        <form
          className="flex min-h-0 flex-1 flex-col gap-3"
          onSubmit={confirm}
          noValidate
        >
          <div
            className="scrollbar-visible flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
            data-testid="pause-until-dialog-body"
          >
            {running ? (
              <p className="text-meta text-ink-muted" data-testid="pause-until-current">
                {pauseUntilCurrentLabel(formatMessage, currentUntilMs, now)}
              </p>
            ) : null}

            {offline && (
              <InlineBanner
                tone="neutral"
                message={<BlockedReason frame="changeIt" />}
                testId="pause-until-offline"
              />
            )}
            {failure && <InlineBanner message={failure} testId="pause-until-error" />}

            <div className="flex min-w-0 flex-col gap-1">
              <label id={selectLabelId} htmlFor={selectId} className="text-meta text-ink-muted">
                {formatMessage("presence.pauseUntil.durationLabel")}
              </label>
              <ListboxSelect
                id={selectId}
                aria-labelledby={selectLabelId}
                value={choice}
                disabled={busy}
                data-testid="pause-until-select"
                placeholder={formatMessage("presence.pauseUntil.durationPlaceholder")}
                options={options.map((option) => ({
                  value: option.id,
                  label: formatMessage(option.labelKey),
                  hint: option.id === "custom" ? undefined : pauseUntilHint(formatMessage, option.id, now),
                }))}
                onValueChange={(next) => {
                  setChoice(next);
                  setCustomError(null);
                }}
              />
            </div>

            {choice === "custom" ? (
              <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start">
                <Calendar
                  value={date}
                  onValueChange={(nextDate) => {
                    setDate(nextDate);
                    setCustomError(null);
                  }}
                  minAtMs={minAtMs}
                  nowMs={now}
                  disabled={busy}
                  invalid={dateInvalid}
                  gridLabel={formatMessage("common.calendar.dateLabel")}
                  prevMonthLabel={formatMessage("common.calendar.prevMonth")}
                  nextMonthLabel={formatMessage("common.calendar.nextMonth")}
                  testIdPrefix="pause-until-custom"
                  panelTestId="pause-until-custom-date"
                />
                <TimePicker
                  value={time}
                  onValueChange={(nextTime) => {
                    setTime(nextTime);
                    setCustomError(null);
                  }}
                  day={parsedDay}
                  minAtMs={minAtMs}
                  nowMs={now}
                  disabled={busy}
                  invalid={timeInvalid}
                  label={formatMessage("common.calendar.timeLabel")}
                  listLabel={formatMessage("common.calendar.timeList")}
                  inputId={timeId}
                  inputTestId="pause-until-custom-time"
                  listTestId="pause-until-custom-time-list"
                  optionTestIdPrefix="pause-until-custom-time-option"
                  onInvalidBlur={() =>
                    setCustomError(formatMessage(customPauseUntilMessageKey("invalid")))
                  }
                  className="min-w-0 flex-1"
                />
              </div>
            ) : null}
          </div>

          <div
            className={cn(
              "flex shrink-0 flex-col gap-2",
              choice === "custom" ? "border-t border-line pt-3" : "pt-1"
            )}
            data-testid="pause-until-dialog-footer"
          >
            {customError ? (
              <p
                className="text-meta text-danger"
                role="alert"
                data-testid="pause-until-custom-error"
              >
                {customError}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              {/* 저장 중에는 닫는 모든 길을 같은 규칙으로 막는다(Esc·바깥 누름·취소). 취소만 열려 있으면
                  사람이 「취소」를 눌렀는데 쓰기는 나가서 방해 금지·일시 중지가 켜지고, 늦게 온 실패는 닫힌 창
                  대신 다음에 여는 창에 먼저 보인다(design-review H1). */}
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                data-testid="pause-until-cancel"
                onClick={() => {
                  if (pending) return;
                  onOpenChange(false);
                }}
              >
                {formatMessage("common.action.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={busy || choice === ""}
                data-testid="pause-until-confirm"
              >
                {pending
                  ? formatMessage("presence.pauseUntil.saving")
                  : formatMessage(pauseUntilConfirmLabelKey(kind))}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
