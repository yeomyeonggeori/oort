import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Shirt } from "lucide-react";
import { formatTryOnRemaining, tryOnRemainingMs } from "@momo/core/design/themeTryOn";
import { useEffectiveAppearance } from "@/design/theme";
import {
  clearAppliedUndo,
  clearRevertedNotice,
  endThemeTryOn,
  undoLastAppliedTheme,
  useAppliedUndo,
  useRevertedNotice,
  useThemeTryOn,
} from "@/design/themeTryOn";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  useRestoreFocusOnClose,
} from "@/design/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  TRY_ON_PILL_WIDTH,
  findHeaderRowContext,
  measureHeaderSpareWidth,
  measureSlotNaturalWidth,
  pickTryOnChipDensity,
  pickTryOnHeadForm,
  useIsPhoneWidth,
  useTryOnSlotOwner,
  type TryOnHeadKind,
  type TryOnSlotLayer,
} from "./tryOnSlot";
import "@/design/appearance/try-on.css";

// =============================================================================
// 대화 · 화면 머리 오른쪽 안 입어 보기 칸 (#6245, owner 2026-12-16 확정 ②).
//
// - 평소(입어 보기 · 되돌리기 · 되돌림 알림 모두 꺼짐)에는 null을 돌려 DOM 0 · Tab 정거장 0.
// - 넓은 창(>= 600px): 머리 줄의 남는 폭만 써서 알약(322) → 줄인 알약(236) → 칩(78×32) 차례로
//   스스로 작아진다. 제목 폭은 지키고(칩조차 안 들어갈 때만 칩 몫만큼 양보), 머리 높이는 바뀌지 않는다.
// - 폰 폭(< 600px): 보이는 44×44 원형 칩(보이는 면 = 누름 면). 누르면 아래 시트가 열리고
//   적용 · 되돌리기(48px) 단추를 보이며, Esc · 밖 누름으로 닫으면 칩으로 초점이 돌아온다.
// - 덮는 판(스레드 · 작업 패널 · 관제 서랍 · 터미널 전체 화면)이 라우트를 덮으면 그 판의 머리 칸이
//   우선순위를 받아 단일 칸을 유지한다.
// =============================================================================

const UNDO_NAME_SLOT = "\u0000";

interface MeasuredSlotWidths {
  readonly scope: string;
  readonly widths: Readonly<Record<string, number>>;
}

const EMPTY_MEASURED_WIDTHS: Readonly<Record<string, number>> = {};
const INITIAL_MEASURED: MeasuredSlotWidths = { scope: "", widths: EMPTY_MEASURED_WIDTHS };

function splitAppliedUndoTemplate(templateWithSlot: string): { prefix: string; suffix: string } {
  const idx = templateWithSlot.indexOf(UNDO_NAME_SLOT);
  if (idx < 0) {
    return { prefix: "", suffix: templateWithSlot.trim() };
  }
  return {
    prefix: templateWithSlot.slice(0, idx).trim(),
    suffix: templateWithSlot.slice(idx + UNDO_NAME_SLOT.length).trim(),
  };
}

export interface TryOnHeadSlotProps {
  /** 라우트 머리("route") 또는 덮는 판 머리 우선순위. */
  layer?: TryOnSlotLayer;
  /** 자리 맞춤 보조 클래스(예: ms-auto). */
  className?: string;
}

export function TryOnHeadSlot({ layer = "route", className }: TryOnHeadSlotProps) {
  const t = useFormatMessage();
  const tryOn = useThemeTryOn();
  const undo = useAppliedUndo();
  const reverted = useRevertedNotice();
  const isPhone = useIsPhoneWidth();
  const { fontSize } = useEffectiveAppearance();

  const kind: TryOnHeadKind | null =
    tryOn !== null
      ? "try-on"
      : undo !== null && undo.showBar
        ? "undo"
        : reverted
          ? "reverted"
          : null;

  const isOwner = useTryOnSlotOwner(layer, kind !== null);
  const visible = kind !== null && isOwner;

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [availableWidth, setAvailableWidth] = useState<number>(TRY_ON_PILL_WIDTH);
  const [measured, setMeasured] = useState<MeasuredSlotWidths>(INITIAL_MEASURED);

  const slotRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const primaryActionRef = useRef<HTMLButtonElement>(null);
  const measureRef = useRef<() => void>(() => {});

  useRestoreFocusOnClose(isPhone && panelOpen, chipRef);

  // 입어 보기 중에는 1초마다 남은 시간을 갱신한다.
  useEffect(() => {
    if (tryOn === null) {
      setError(null);
      return;
    }
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [tryOn]);

  // 상태가 바뀌거나 칸이 내려가면 작은 창 · 시트를 닫는다.
  useEffect(() => {
    setPanelOpen(false);
  }, [kind, visible]);

  const contentKey =
    kind === "try-on" && tryOn !== null
      ? tryOn.source.origin.kind === "received"
        ? tryOn.source.origin.from
        : tryOn.name
      : kind === "undo" && undo !== null
        ? undo.appliedName
        : "";
  const scopePrefix = `${kind ?? "none"}|${fontSize}|${contentKey}`;
  const activeWidths = measured.scope.startsWith(`${scopePrefix}|`)
    ? measured.widths
    : EMPTY_MEASURED_WIDTHS;

  const form =
    kind === null
      ? "chip"
      : pickTryOnHeadForm({
          isPhone,
          pillOpen: tryOn?.pillOpen ?? true,
          availableWidth,
          kind,
          thresholds: {
            pill: activeWidths.pill,
            compact: activeWidths.compact,
          },
        });
  const chipDensity =
    kind === null
      ? "icon"
      : pickTryOnChipDensity({
          isPhone,
          availableWidth,
          kind,
          labeledWidth: activeWidths["chip-labeled"],
        });
  const formKey = form === "chip" ? `chip-${chipDensity}` : form;

  const measure = useCallback(() => {
    const el = slotRef.current;
    if (!el) return;
    const spare = measureHeaderSpareWidth(el);
    const nextAvailable = spare ?? TRY_ON_PILL_WIDTH;
    setAvailableWidth((prev) => (prev === nextAvailable ? prev : nextAvailable));

    const actual = measureSlotNaturalWidth(el);
    if (actual !== null) {
      const domFont = getComputedStyle(el).fontSize;
      const nextScope = `${scopePrefix}|${domFont}`;
      setMeasured((prev) => {
        const base = prev.scope === nextScope ? prev.widths : EMPTY_MEASURED_WIDTHS;
        const recorded = base[formKey] ?? 0;
        const nextRecorded = Math.max(recorded, actual);
        if (prev.scope === nextScope && nextRecorded === recorded) return prev;
        return { scope: nextScope, widths: { ...base, [formKey]: nextRecorded } };
      });
    }
  }, [scopePrefix, formKey]);
  measureRef.current = measure;

  // 꼴 · 글자 크기 · 내용 전환 직후 그리기 전에 남는 폭과 실제 꼴 폭을 다시 잰다.
  useLayoutEffect(() => {
    if (!visible || isPhone) return;
    measure();
  }, [visible, isPhone, measure]);

  // 머리 폭 · 제목 길이 · 루트 글자 크기 속성이 바뀔 때마다 남는 폭을 다시 잰다.
  useLayoutEffect(() => {
    if (!visible || isPhone) return;
    const el = slotRef.current;
    if (!el) return;

    const trigger = () => measureRef.current();
    const ctx = findHeaderRowContext(el);
    const row = ctx?.row ?? el.parentElement;
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && row) {
      ro = new ResizeObserver(trigger);
      ro.observe(row);
      for (const child of Array.from(row.children)) {
        if (child instanceof HTMLElement && child !== ctx?.branch && child !== el) {
          ro.observe(child);
        }
      }
    }
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && row) {
      mo = new MutationObserver(trigger);
      mo.observe(row, { childList: true, subtree: true, characterData: true });
    }
    let rootMo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      rootMo = new MutationObserver(trigger);
      rootMo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-font-size", "data-density"],
      });
    }
    window.addEventListener("resize", trigger);
    return () => {
      ro?.disconnect();
      mo?.disconnect();
      rootMo?.disconnect();
      window.removeEventListener("resize", trigger);
    };
  }, [visible, isPhone, kind]);

  useEffect(() => {
    if (form !== "chip" && panelOpen) setPanelOpen(false);
  }, [form, panelOpen]);

  if (!visible || kind === null) return null;

  const focusPrimaryOnOpen = (event: Event) => {
    if (primaryActionRef.current) {
      event.preventDefault();
      primaryActionRef.current.focus();
    }
  };

  if (kind === "try-on" && tryOn !== null) {
    const remaining = formatTryOnRemaining(tryOnRemainingMs(tryOn.expiresAtMs, nowMs)).text;
    const subject =
      tryOn.source.origin.kind === "received"
        ? t("attachments.themeCard.from", { name: tryOn.source.origin.from })
        : tryOn.name;
    const statusShort = t("settings.thisSetting.tryOnPillStatus", { remaining });
    const statusFull = t("attachments.themeCard.tryingOnFoot", { remaining });
    const regionLabel = t("settings.thisSetting.tryingOn", { name: subject });
    const chipLabel = t("settings.thisSetting.tryOnBeamLabel", { name: subject, remaining });

    const apply = async () => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const { revalidateAndApplyTryOn } = await import("./applyThemeFile");
        const result = await revalidateAndApplyTryOn(tryOn.source, true);
        if (!result.ok) {
          setError(t(result.messageKey));
        } else {
          setPanelOpen(false);
        }
      } finally {
        setBusy(false);
      }
    };

    const revert = () => {
      setPanelOpen(false);
      endThemeTryOn();
    };

    if (form !== "chip") {
      return (
        <div
          ref={slotRef}
          className={cn("try-on-head-slot", className)}
          data-testid="theme-try-on-head-slot"
          data-try-on-slot={form}
          data-try-on-kind="try-on"
        >
          <div
            role="region"
            aria-label={regionLabel}
            data-testid="theme-try-on-pill"
            data-try-on-form={form}
            className={cn(
              "try-on-head-pill rounded-full border border-line bg-surface shadow-sm",
              form === "compact" && "try-on-head-pill-compact"
            )}
          >
            <span className="flex min-w-0 flex-1 items-baseline gap-1 text-meta">
              {form === "pill" ? (
                <strong
                  className="try-on-pill-subject font-semibold text-ink"
                  data-testid="theme-try-on-name"
                >
                  {subject}
                </strong>
              ) : null}
              <span
                className="shrink-0 whitespace-nowrap text-ink-muted"
                data-numeric=""
                data-testid="theme-try-on-remaining"
              >
                {statusShort}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="sm"
                className="tap-target"
                disabled={busy}
                aria-busy={busy || undefined}
                onClick={() => void apply()}
                data-testid="theme-try-on-apply"
              >
                {t("settings.thisSetting.apply")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                disabled={busy}
                onClick={revert}
                data-testid="theme-try-on-revert"
              >
                {t("settings.thisSetting.revert")}
              </Button>
            </span>
          </div>
          {error ? (
            <p
              role="alert"
              className="try-on-head-error break-keep rounded-full border border-line bg-surface px-3 py-1 text-meta text-danger shadow-lg"
              data-testid="theme-try-on-error"
            >
              {error}
            </p>
          ) : null}
        </div>
      );
    }

    if (isPhone) {
      return (
        <div
          ref={slotRef}
          className={cn("try-on-head-slot", className)}
          data-testid="theme-try-on-head-slot"
          data-try-on-slot="chip"
          data-try-on-kind="try-on"
        >
          <Button
            ref={chipRef}
            type="button"
            variant="ghost"
            size="icon"
            aria-label={chipLabel}
            aria-expanded={panelOpen}
            aria-haspopup="dialog"
            onClick={() => setPanelOpen(true)}
            data-testid="theme-try-on-chip"
            className="try-on-head-chip-phone tap-target relative rounded-full border border-line bg-surface text-signal-text shadow-sm"
          >
            <span aria-hidden="true" className="try-on-chip-ring" />
            <Shirt aria-hidden="true" className="size-4" />
          </Button>
          <Dialog open={panelOpen} onOpenChange={setPanelOpen}>
            <DialogContent
              opener={chipRef.current}
              onOpenAutoFocus={focusPrimaryOnOpen}
              data-testid="theme-try-on-sheet"
              className="try-on-sheet safe-area-bottom bottom-0 left-0 top-auto max-w-none origin-bottom translate-x-0"
            >
              <div className="try-on-sheet-body flex flex-col gap-3">
                <span aria-hidden="true" className="try-on-sheet-grip" />
                <div className="flex flex-col gap-1">
                  <DialogTitle className="flex items-center gap-2">
                    <Shirt aria-hidden="true" className="size-4 shrink-0 text-signal-text" />
                    <span className="min-w-0 truncate" data-testid="theme-try-on-name">
                      {subject}
                    </span>
                  </DialogTitle>
                  <DialogDescription data-numeric="" data-testid="theme-try-on-remaining">
                    {statusFull}
                  </DialogDescription>
                </div>
                {error ? (
                  <p
                    role="alert"
                    className="break-keep text-meta text-danger"
                    data-testid="theme-try-on-error"
                  >
                    {error}
                  </p>
                ) : null}
                <div className="flex flex-col gap-2">
                  <Button
                    ref={primaryActionRef}
                    type="button"
                    size="lg"
                    className="try-on-sheet-action tap-target"
                    disabled={busy}
                    aria-busy={busy || undefined}
                    onClick={() => void apply()}
                    data-testid="theme-try-on-apply"
                  >
                    {t("settings.thisSetting.apply")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    className="try-on-sheet-action tap-target"
                    disabled={busy}
                    onClick={revert}
                    data-testid="theme-try-on-revert"
                  >
                    {t("settings.thisSetting.revert")}
                  </Button>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      );
    }

    return (
      <div
        ref={slotRef}
        className={cn("try-on-head-slot", className)}
        data-testid="theme-try-on-head-slot"
        data-try-on-slot="chip"
        data-try-on-kind="try-on"
      >
        <Popover open={panelOpen} onOpenChange={setPanelOpen}>
          <PopoverTrigger asChild>
            <Button
              ref={chipRef}
              type="button"
              variant="ghost"
              size={chipDensity === "icon" ? "icon" : "sm"}
              aria-label={chipLabel}
              aria-expanded={panelOpen}
              data-testid="theme-try-on-chip"
              data-try-on-chip-density={chipDensity}
              className={cn(
                "try-on-head-chip rounded-full border border-line bg-surface font-semibold text-ink shadow-sm",
                chipDensity === "icon" && "try-on-head-chip-icon"
              )}
            >
              <Shirt aria-hidden="true" className="try-on-chip-icon text-signal-text" />
              {chipDensity === "labeled" ? (
                <>
                  <span data-numeric="" data-testid="theme-try-on-remaining">
                    {remaining}
                  </span>
                  <ChevronDown aria-hidden="true" className="try-on-chip-chevron text-ink-muted" />
                </>
              ) : null}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            opener={chipRef.current}
            onOpenAutoFocus={focusPrimaryOnOpen}
            data-testid="theme-try-on-popover"
            className="try-on-popover flex flex-col gap-2"
          >
            <div className="flex min-w-0 items-center gap-2 text-meta">
              <Shirt aria-hidden="true" className="size-4 shrink-0 text-signal-text" />
              <strong className="min-w-0 truncate font-semibold text-ink" data-testid="theme-try-on-name">
                {subject}
              </strong>
            </div>
            <p className="text-meta text-ink-muted" data-numeric="">
              {statusFull}
            </p>
            {error ? (
              <p role="alert" className="break-keep text-meta text-danger" data-testid="theme-try-on-error">
                {error}
              </p>
            ) : null}
            <div className="flex items-center gap-2 pt-1">
              <Button
                ref={primaryActionRef}
                type="button"
                size="sm"
                className="tap-target"
                disabled={busy}
                aria-busy={busy || undefined}
                onClick={() => void apply()}
                data-testid="theme-try-on-apply"
              >
                {t("settings.thisSetting.apply")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                disabled={busy}
                onClick={revert}
                data-testid="theme-try-on-revert"
              >
                {t("settings.thisSetting.revert")}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    );
  }

  if (kind === "undo" && undo !== null) {
    const { prefix: undoPrefix, suffix: undoSuffix } = splitAppliedUndoTemplate(
      t("settings.thisSetting.tryOnAppliedUndo", { name: UNDO_NAME_SLOT })
    );
    const fullUndoLabel = t("settings.thisSetting.tryOnAppliedUndo", { name: undo.appliedName });
    const undoStatusBadge = t("attachments.themeCard.applied");

    const handleUndo = () => {
      setPanelOpen(false);
      undoLastAppliedTheme();
    };

    const handleClose = () => {
      setPanelOpen(false);
      clearAppliedUndo();
    };

    const renderUndoLabel = () => (
      <span
        className="try-on-undo-label flex min-w-0 flex-1 items-baseline gap-1 text-meta text-ink"
        data-testid="theme-undo-bar-label"
      >
        {undoPrefix ? (
          <>
            <span className="shrink-0 whitespace-nowrap" data-testid="theme-undo-bar-status">
              {undoPrefix}
            </span>{" "}
          </>
        ) : null}
        <strong className="try-on-undo-name font-semibold text-ink" data-testid="theme-undo-bar-name">
          {undo.appliedName}
        </strong>
        {undoSuffix ? (
          <>
            {" "}
            <span className="shrink-0 whitespace-nowrap" data-testid="theme-undo-bar-status">
              {undoSuffix}
            </span>
          </>
        ) : null}
      </span>
    );

    if (form !== "chip") {
      return (
        <div
          ref={slotRef}
          className={cn("try-on-head-slot", className)}
          data-testid="theme-try-on-head-slot"
          data-try-on-slot={form}
          data-try-on-kind="undo"
        >
          <div
            role="status"
            data-testid="theme-undo-bar"
            className="try-on-head-pill try-on-head-pill-undo rounded-full border border-line bg-surface shadow-sm"
          >
            {renderUndoLabel()}
            <span className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={handleUndo}
                data-testid="theme-undo-bar-revert"
              >
                {t("settings.thisSetting.revert")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="tap-target"
                onClick={handleClose}
                data-testid="theme-undo-bar-close"
              >
                {t("common.action.close")}
              </Button>
            </span>
          </div>
        </div>
      );
    }

    if (isPhone) {
      return (
        <div
          ref={slotRef}
          className={cn("try-on-head-slot", className)}
          data-testid="theme-try-on-head-slot"
          data-try-on-slot="chip"
          data-try-on-kind="undo"
        >
          <Button
            ref={chipRef}
            type="button"
            variant="ghost"
            size="icon"
            aria-label={fullUndoLabel}
            aria-expanded={panelOpen}
            aria-haspopup="dialog"
            onClick={() => setPanelOpen(true)}
            data-testid="theme-undo-chip"
            className="try-on-head-chip-phone tap-target relative rounded-full border border-line bg-surface text-signal-text shadow-sm"
          >
            <Check aria-hidden="true" className="size-4" />
          </Button>
          <Dialog open={panelOpen} onOpenChange={setPanelOpen}>
            <DialogContent
              opener={chipRef.current}
              onOpenAutoFocus={focusPrimaryOnOpen}
              data-testid="theme-undo-bar"
              className="try-on-sheet safe-area-bottom bottom-0 left-0 top-auto max-w-none origin-bottom translate-x-0"
            >
              <div className="try-on-sheet-body flex flex-col gap-3">
                <span aria-hidden="true" className="try-on-sheet-grip" />
                <div className="flex flex-col gap-1">
                  <DialogTitle className="flex min-w-0 items-center gap-2">
                    <Check aria-hidden="true" className="size-4 shrink-0 text-signal-text" />
                    {renderUndoLabel()}
                  </DialogTitle>
                  <DialogDescription>{t("attachments.themeCard.thisDevice")}</DialogDescription>
                </div>
                <div className="flex flex-col gap-2">
                  <Button
                    ref={primaryActionRef}
                    type="button"
                    variant="secondary"
                    size="lg"
                    className="try-on-sheet-action tap-target"
                    onClick={handleUndo}
                    data-testid="theme-undo-bar-revert"
                  >
                    {t("settings.thisSetting.revert")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="lg"
                    className="try-on-sheet-action tap-target"
                    onClick={handleClose}
                    data-testid="theme-undo-bar-close"
                  >
                    {t("common.action.close")}
                  </Button>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      );
    }

    return (
      <div
        ref={slotRef}
        className={cn("try-on-head-slot", className)}
        data-testid="theme-try-on-head-slot"
        data-try-on-slot="chip"
        data-try-on-kind="undo"
      >
        <Popover open={panelOpen} onOpenChange={setPanelOpen}>
          <PopoverTrigger asChild>
            <Button
              ref={chipRef}
              type="button"
              variant="ghost"
              size={chipDensity === "icon" ? "icon" : "sm"}
              aria-label={fullUndoLabel}
              aria-expanded={panelOpen}
              data-testid="theme-undo-chip"
              data-try-on-chip-density={chipDensity}
              className={cn(
                "try-on-head-chip try-on-head-chip-undo rounded-full border border-line bg-surface font-semibold text-ink shadow-sm",
                chipDensity === "icon" && "try-on-head-chip-icon"
              )}
            >
              <Check aria-hidden="true" className="try-on-chip-icon text-signal-text" />
              {chipDensity === "labeled" ? (
                <>
                  <span className="shrink-0 whitespace-nowrap">{undoStatusBadge}</span>
                  <ChevronDown aria-hidden="true" className="try-on-chip-chevron text-ink-muted" />
                </>
              ) : null}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            opener={chipRef.current}
            onOpenAutoFocus={focusPrimaryOnOpen}
            data-testid="theme-undo-bar"
            className="try-on-popover flex flex-col gap-2"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Check aria-hidden="true" className="size-4 shrink-0 text-signal-text" />
              {renderUndoLabel()}
            </div>
            <div className="flex items-center gap-2 pt-1">
              <Button
                ref={primaryActionRef}
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={handleUndo}
                data-testid="theme-undo-bar-revert"
              >
                {t("settings.thisSetting.revert")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="tap-target"
                onClick={handleClose}
                data-testid="theme-undo-bar-close"
              >
                {t("common.action.close")}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    );
  }

  // kind === "reverted": 시간 제한 없이 같은 칸에 머물며 닫기로 지운다(r3 M2 해소).
  const revertedText = t("settings.thisSetting.reverted");

  if (form !== "chip") {
    return (
      <div
        ref={slotRef}
        className={cn("try-on-head-slot", className)}
        data-testid="theme-try-on-head-slot"
        data-try-on-slot={form}
        data-try-on-kind="reverted"
      >
        <div
          role="status"
          data-testid="theme-reverted-bar"
          className="try-on-head-pill rounded-full border border-line bg-surface shadow-sm"
        >
          <span className="min-w-0 truncate text-meta text-ink">{revertedText}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="tap-target shrink-0"
            onClick={() => clearRevertedNotice()}
            data-testid="theme-reverted-bar-close"
          >
            {t("common.action.close")}
          </Button>
        </div>
      </div>
    );
  }

  if (isPhone) {
    return (
      <div
        ref={slotRef}
        className={cn("try-on-head-slot", className)}
        data-testid="theme-try-on-head-slot"
        data-try-on-slot="chip"
        data-try-on-kind="reverted"
      >
        <Button
          ref={chipRef}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={revertedText}
          aria-expanded={panelOpen}
          aria-haspopup="dialog"
          onClick={() => setPanelOpen(true)}
          data-testid="theme-reverted-chip"
          className="try-on-head-chip-phone tap-target relative rounded-full border border-line bg-surface text-signal-text shadow-sm"
        >
          <Check aria-hidden="true" className="size-4" />
        </Button>
        <Dialog open={panelOpen} onOpenChange={setPanelOpen}>
          <DialogContent
            opener={chipRef.current}
            onOpenAutoFocus={focusPrimaryOnOpen}
            data-testid="theme-reverted-bar"
            className="try-on-sheet safe-area-bottom bottom-0 left-0 top-auto max-w-none origin-bottom translate-x-0"
          >
            <div className="try-on-sheet-body flex flex-col gap-3">
              <span aria-hidden="true" className="try-on-sheet-grip" />
              <DialogTitle className="flex items-center gap-2">
                <Check aria-hidden="true" className="size-4 shrink-0 text-signal-text" />
                <span>{revertedText}</span>
              </DialogTitle>
              <DialogDescription className="sr-only">{revertedText}</DialogDescription>
              <div className="flex flex-col gap-2">
                <Button
                  ref={primaryActionRef}
                  type="button"
                  variant="secondary"
                  size="lg"
                  className="try-on-sheet-action tap-target"
                  onClick={() => {
                    setPanelOpen(false);
                    clearRevertedNotice();
                  }}
                  data-testid="theme-reverted-bar-close"
                >
                  {t("common.action.close")}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  return (
    <div
      ref={slotRef}
      className={cn("try-on-head-slot", className)}
      data-testid="theme-try-on-head-slot"
      data-try-on-slot="chip"
      data-try-on-kind="reverted"
    >
      <Popover open={panelOpen} onOpenChange={setPanelOpen}>
        <PopoverTrigger asChild>
          <Button
            ref={chipRef}
            type="button"
            variant="ghost"
            size={chipDensity === "icon" ? "icon" : "sm"}
            aria-label={revertedText}
            aria-expanded={panelOpen}
            data-testid="theme-reverted-chip"
            data-try-on-chip-density={chipDensity}
            className={cn(
              "try-on-head-chip rounded-full border border-line bg-surface font-semibold text-ink shadow-sm",
              chipDensity === "icon" && "try-on-head-chip-icon"
            )}
          >
            <Check aria-hidden="true" className="try-on-chip-icon text-signal-text" />
            {chipDensity === "labeled" ? (
              <ChevronDown aria-hidden="true" className="try-on-chip-chevron text-ink-muted" />
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          opener={chipRef.current}
          onOpenAutoFocus={focusPrimaryOnOpen}
          data-testid="theme-reverted-bar"
          className="try-on-popover flex flex-col gap-2"
        >
          <p className="text-meta text-ink">{revertedText}</p>
          <div className="flex items-center gap-2 pt-1">
            <Button
              ref={primaryActionRef}
              type="button"
              variant="secondary"
              size="sm"
              className="tap-target"
              onClick={() => {
                setPanelOpen(false);
                clearRevertedNotice();
              }}
              data-testid="theme-reverted-bar-close"
            >
              {t("common.action.close")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
