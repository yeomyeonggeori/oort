import { useEffect, useId, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import { CalendarClock, CalendarDays, Clock, Loader2, Sunrise } from "lucide-react";
import { SCHEDULED_COPY } from "@momo/core/features/scheduled/copy";
import type { ScheduleGate } from "@momo/core/features/scheduled/gate";
import type { ScheduledPreset } from "@momo/core/features/scheduled/presets";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 보내기 왼쪽 시계 단추와 예약 메뉴 (UI 명세 1.1·1.3, ADR-0208 D16, 시안 7 D4·D5·D6 #6586).
//
// 보내기 원(34) 왼쪽에 조용한 원형 시계 단추(34, `Button variant="ghost" size="icon"`)가 따로 선다.
// 메뉴는 프리미티브 `DropdownMenu`다(`side="top" align="end"`, 폭 272). 프리셋은 두 줄(이름 / 시각 · 날짜, 높이 44)과
// 앞 아이콘 1개씩이고, 구분선 1개 아래 「직접 고르기…」와 맨 아래 시간대 줄이 선다. 일요일에는 둘째 프리셋이 없다.
//
// ## 막힌 시계 단추는 툴팁과 누름 둘 다로 이유를 말한다
//
// 막히지 않았을 때도 이름 「예약해서 보내기」가 공용 `Tooltip`으로 뜬다. 막히면 `disabled`가 아니라
// `aria-disabled="true"`로 **포커스를 받고**, 폭 228 안에서 어절로 줄바꿈하는 툴팁과 `aria-describedby`가 이유를
// 싣는다. 누르면(포인터·Enter·Space·↓) 메뉴 대신 호출부가 이유를 말한다(`onBlockedPress`: 채널 입력창은 메타 슬롯의
// 3초 줄, 스레드는 안 보이는 낭독 노드). Radix 트리거는 `aria-disabled`여도 열려 하므로 `onOpenChange`가 막는다.
//
// ## 보내기 원 오른쪽 클릭
//
// `handleRef`를 통해 보내기 원을 오른쪽 클릭해도 같은 메뉴가 열린다(막혔으면 `onBlockedPress`, 요청 중이면 무반응).
//
// ## 한도(50개)
//
// 메뉴는 열리고 항목이 흐려지며 한도 문장이 맨 위에 선다. **흐린 항목은 `disabled`가 아니라 `aria-disabled`**다:
// Radix는 `disabled` 항목을 키보드 이동에서 건너뛰어 한도 문장을 못 듣게 된다. 항목마다 `aria-describedby`가 그
// 문장을 가리키고 `onSelect`에서 `preventDefault`한다(메뉴가 열린 채 남는다).
// =============================================================================

/** 호출부(보내기 원 오른쪽 클릭)가 같은 예약 메뉴를 열 때 쓰는 제어 손잡이. */
export interface ScheduleSendMenuHandle {
  openFromContext: () => void;
}

export interface ScheduleSendMenuProps {
  gate: ScheduleGate;
  /** 요청이 나는 중: `aria-busy` · 시계 자리에 돌림 표시가 서고 눌러도 열리지 않는다. */
  busy: boolean;
  /** 메뉴가 열릴 때 호출부가 새로 계산한 프리셋. */
  presets: readonly ScheduledPreset[];
  /** 「Asia/Seoul (UTC+9) 기준이에요」. */
  zoneLine: string;
  /** 메뉴가 열리려는 순간(프리셋을 새로 계산하라). `opener`는 시계 단추다. */
  onOpen: (opener: HTMLElement | null) => void;
  onPickPreset: (preset: ScheduledPreset) => void;
  /** 「직접 고르기…」: 메뉴가 닫힌 뒤에 부른다. `opener`는 시계 단추다(대화상자가 닫힐 때 초점이 돌아갈 곳). */
  onPickCustom: (opener: HTMLElement | null) => void;
  /** 막힌 시계 단추를 눌렀다. 호출부가 이유를 말한다. */
  onBlockedPress: () => void;
  /** 프리셋을 고른 뒤 초점이 돌아갈 곳(입력창). */
  returnFocus: () => void;
  /**
   * 막힌 사유의 한 문장 「이유. 다음 행동.」. 툴팁과 낭독(`aria-describedby`)이 싣는다. 이유가 없는 사유
   * (오프라인)는 호출부가 앱의 오프라인 문장을 넘긴다: 예약용 문장을 따로 만들지 않는다.
   */
  blockedTitle: string | null;
  /** `composer` 또는 `thread-composer`. */
  testIdPrefix: string;
  /** 호스트 표면(`channel` 기본, `thread`는 폭 320 스레드 판 왼쪽 경계 안으로 메뉴 자리를 맞춘다). */
  surface?: "channel" | "thread";
  /** 보내기 원 오른쪽 클릭으로 같은 메뉴를 열 때 호출부가 넘기는 손잡이 ref. */
  handleRef?: MutableRefObject<ScheduleSendMenuHandle | null>;
}

/**
 * 스레드 판(폭 320)의 예약 메뉴 가로 정렬 보정(px, #6598).
 *
 * 시계 단추(34) 오른쪽에 틈(4) + 보내기 원(34) = 38px가 서므로, 스레드 판에서 `align="end"` 기본값(0)은
 * 폭 272 메뉴가 시계 오른쪽 끝에서 왼쪽으로 펼쳐져 320 판 왼쪽 경계를 약 15px 넘는다. `-38`로 보내기 원
 * 오른쪽 끝에 맞추면 320 판 안에서 왼쪽 끝 ≥ 판 왼쪽 끝(+23px)으로 서고, 더 좁은 판에서는
 * `collisionBoundary`가 스레드 판 안쪽에 가둔다. 채널 입력창은 기본값(0) 그대로다.
 */
export const THREAD_SCHEDULE_MENU_ALIGN_OFFSET = -38;

/** 시계 단추(34 원, 600px 미만은 44). `Button variant="ghost" size="icon"` 위에 얹는 클래스. */
export const SCHEDULE_TRIGGER_CLASS =
  "tap-target shrink-0 aria-disabled:opacity-50 data-[state=open]:bg-surface-hover";

/** 예약 메뉴 판(폭 272, 좁은 창에서는 가용 폭에서 멈춤). */
export const SCHEDULE_MENU_CONTENT_CLASS = "w-menu-schedule max-w-menu-available";

/** 두 줄 프리셋 행(이름 / 시각 · 날짜, 높이 44 · 아이콘 1개). */
export const SCHEDULE_PRESET_ITEM_CLASS = "h-auto min-h-menu-two-line gap-3 py-0";

/** 직접 고르기 한 줄 행(높이 32 · 아이콘 1개). */
export const SCHEDULE_CUSTOM_ITEM_CLASS = "gap-3";

function presetIcon(id: ScheduledPreset["id"]) {
  return id === "tomorrow" ? (
    <Sunrise className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
  ) : (
    <CalendarDays className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
  );
}

export function ScheduleSendMenu({
  gate,
  busy,
  presets,
  zoneLine,
  onOpen,
  onPickPreset,
  onPickCustom,
  onBlockedPress,
  returnFocus,
  blockedTitle,
  testIdPrefix,
  surface = "channel",
  handleRef,
}: ScheduleSendMenuProps) {
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const chosen = useRef<"preset" | "custom" | null>(null);
  const reasonId = useId();
  const limitId = `${reasonId}-limit`;

  const hidden = gate.entry === "hidden";
  const blocked = gate.block !== null;
  const locked = blocked || busy;
  const limit = gate.limitReached;

  useEffect(() => {
    if (handleRef === undefined) return;
    handleRef.current = {
      openFromContext: () => {
        if (hidden || busy) return;
        if (blocked) {
          onBlockedPress();
          return;
        }
        if (!open) {
          onOpen(triggerRef.current);
          setOpen(true);
        }
      },
    };
    return () => {
      handleRef.current = null;
    };
  });

  if (hidden) return null;

  const triggerLabel = formatMessage(SCHEDULED_COPY.trigger.label);
  const inThread = surface === "thread";
  const threadBoundary = inThread
    ? (triggerRef.current?.closest<HTMLElement>('[data-testid="thread-panel"]') ?? undefined)
    : undefined;

  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          if (next) {
            if (locked) return;
            onOpen(triggerRef.current);
          }
          setOpen(next);
        }}
        modal={false}
      >
        <Tooltip
          label={blocked ? (blockedTitle ?? triggerLabel) : triggerLabel}
          maxWidth={blocked ? "reason" : undefined}
          side="top"
        >
          <DropdownMenuTrigger asChild>
            <Button
              ref={triggerRef}
              type="button"
              variant="ghost"
              size="icon"
              className={SCHEDULE_TRIGGER_CLASS}
              aria-label={triggerLabel}
              aria-haspopup="menu"
              aria-expanded={open}
              aria-disabled={blocked || undefined}
              aria-busy={busy || undefined}
              aria-describedby={blocked ? reasonId : undefined}
              data-testid={`${testIdPrefix}-schedule-trigger`}
              onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
                // 키보드의 누름이 이유를 말한다(Radix가 같은 키로 열려 하지만 `onOpenChange`가 막았다).
                if (!blocked) return;
                if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return;
                onBlockedPress();
              }}
              onClick={(event) => {
                // 마우스·손가락의 누름만 센다. 키보드의 클릭(detail 0)은 위 `onKeyDown`이 이미 말했다.
                if (blocked && event.detail > 0) onBlockedPress();
              }}
            >
              {busy ? (
                <Loader2 aria-hidden="true" className="spinner-busy" data-schedule-busy-spinner="" />
              ) : (
                <Clock aria-hidden="true" />
              )}
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          ref={contentRef}
          side="top"
          align="end"
          alignOffset={inThread ? THREAD_SCHEDULE_MENU_ALIGN_OFFSET : undefined}
          collisionBoundary={threadBoundary}
          className={SCHEDULE_MENU_CONTENT_CLASS}
          data-testid={`${testIdPrefix}-schedule-menu`}
          // 메뉴는 포털에 서지만 React 이벤트는 입력창 그릇까지 올라간다. 그릇은 빈 면적의 누름에 캐럿을 입력창으로
          // 돌려주는데(`Composer.tsx`의 `composer-frame`), 그러면 흐린 항목을 눌렀을 때 초점이 메뉴 밖으로 나가 메뉴가
          // 닫힌다(「흐린 항목을 눌러도 메뉴가 열린 채 남는다」가 깨진다). 메뉴 안의 누름은 여기서 멈춘다.
          onClick={(event) => event.stopPropagation()}
          // 메뉴가 열리면 초점은 **첫 항목**이다(UI 명세 1.10). Radix는 마우스로 열면 항목이 아니라 상자에 초점을
          // 두므로, 어떻게 열었든 같은 자리에서 시작하게 맞춘다.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
          }}
          onCloseAutoFocus={(event) => {
            const how = chosen.current;
            chosen.current = null;
            if (how === "preset") {
              event.preventDefault();
              returnFocus();
            } else if (how === "custom") {
              // 메뉴가 닫혔다: 이제 대화상자를 연다. 초점은 대화상자가 가져간다.
              event.preventDefault();
              onPickCustom(triggerRef.current);
            }
          }}
        >
          {limit && (
            <p
              id={limitId}
              className="max-w-pane break-keep px-2 py-1 text-meta text-ink-muted"
              data-testid={`${testIdPrefix}-schedule-limit`}
            >
              {formatMessage(SCHEDULED_COPY.disabled.limit)}
            </p>
          )}
          {presets.map((preset) => (
            <DropdownMenuItem
              key={preset.id}
              aria-label={preset.aria}
              aria-disabled={limit || undefined}
              aria-describedby={limit ? limitId : undefined}
              className={cn(SCHEDULE_PRESET_ITEM_CLASS, limit && "opacity-50")}
              data-testid={`${testIdPrefix}-schedule-preset-${preset.id}`}
              onSelect={(event) => {
                if (limit) {
                  event.preventDefault();
                  return;
                }
                chosen.current = "preset";
                onPickPreset(preset);
              }}
            >
              {presetIcon(preset.id)}
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-label text-ink">
                  {formatMessage(preset.labelKey)}
                </span>
                {" "}
                <span className="truncate text-meta text-ink-muted" data-numeric>
                  {preset.time} · {preset.date}
                </span>
              </div>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            aria-disabled={limit || undefined}
            aria-describedby={limit ? limitId : undefined}
            className={cn(SCHEDULE_CUSTOM_ITEM_CLASS, limit && "opacity-50")}
            data-testid={`${testIdPrefix}-schedule-custom`}
            onSelect={(event) => {
              if (limit) {
                event.preventDefault();
                return;
              }
              chosen.current = "custom";
            }}
          >
            <CalendarClock className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
            <span>{formatMessage(SCHEDULED_COPY.menu.custom)}</span>
          </DropdownMenuItem>
          {gate.routingNote && (
            <p
              className="max-w-pane break-keep px-2 pt-1 text-meta text-ink-muted"
              data-testid={`${testIdPrefix}-schedule-routing-note`}
            >
              {formatMessage(SCHEDULED_COPY.menu.routingNote)}
            </p>
          )}
          <p className="px-2 py-1 text-meta text-ink-muted" data-testid={`${testIdPrefix}-schedule-zone`}>
            {zoneLine}
          </p>
        </DropdownMenuContent>
      </DropdownMenu>
      {blocked && blockedTitle !== null && (
        // 막힌 이유를 낭독이 읽는 자리. 눈에는 보이지 않는다(보이는 이유는 호출부의 입력창 줄과 툴팁이 말한다).
        <span id={reasonId} className="sr-only" data-testid={`${testIdPrefix}-schedule-reason`}>
          {blockedTitle}
        </span>
      )}
    </>
  );
}
