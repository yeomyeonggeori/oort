import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ArrowUpRight, CircleHelp, Hourglass, Trash2, UserRoundCheck, X } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { MODAL_CONTENT_MOTION, MODAL_OVERLAY_MOTION } from "@/design/motion";
import { Button } from "@/design/ui/button";
import { orderButtons } from "@/design/ui/button-row";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useDismissOnEntry } from "@/lib/useDismissOnEntry";

// shadcn/ui new-york Dialog (vendored, Radix primitive). The ⌘K palette
// consumes this same Root (`QuickSwitcher` PaletteLayer), not cmdk's
// `Command.Dialog`. A form dialog needs the root directly, so it is vendored
// here rather than hand-rolled (design-taste-web §1: reach for the primitive).
//
// House deviations from stock shadcn:
//   - Q7 close X rule (#7486, modal redesign M4): viewing dialogs with no
//     cancel button render one close X in DialogHeader (34px circle IconButton,
//     44px tap-target below 600px, 16px icon, Tooltip) and receive initial focus
//     there. Confirmation and input dialogs render 0 X buttons, close via Esc and
//     their trailing secondary cancel button, and receive initial focus on cancel.
//   - enter/exit is ADR-0179 D4 (open 200 / close 150) via motion.ts constants.
//     Radix Presence waits for the CSS animation on data-state=closed only when
//     Content stays mounted through close. `{open && <DialogContent/>}` unmounts
//     the Presence subtree first and the exit never plays. forceMount is not
//     added.

/**
 * Radix Root with one addition: a notification landing closes it (#4667).
 *
 * A notification click is a new entrance. Whatever dialog was open when the banner was clicked belongs to a
 * place the person has already left, and a global dialog (channel create, profile, member picker) survives
 * the route change, so the message the click was for sits behind it. Every dialog in the app is this Root,
 * so closing them is one subscription here instead of one per dialog.
 *
 * It closes through the dialog own onOpenChange(false), exactly the way Esc does: a dialog that refuses to
 * close while it is busy still refuses. Controlled (open) and uncontrolled (defaultOpen) dialogs both work;
 * the uncontrolled case keeps its state here, because Radix keeps that state inside its own Root and the
 * Root cannot be told from outside to close.
 *
 * Keep this comment free of quote characters: overlayMotion.test.ts reads this file for Tailwind class
 * tokens by pairing quotes, and an odd quote count in prose shifts every pair after it.
 */
export function Dialog({ open: openProp, defaultOpen = false, onOpenChange, ...rest }: DialogPrimitive.DialogProps) {
  const controlled = openProp !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = controlled ? openProp : uncontrolledOpen;
  const change = React.useCallback(
    (next: boolean) => {
      if (!controlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlled, onOpenChange]
  );
  useDismissOnEntry(() => {
    if (open) change(false);
  });
  return <DialogPrimitive.Root {...rest} open={open} onOpenChange={change} />;
}
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;

export type DialogFocusTarget = Pick<HTMLElement, "isConnected" | "focus">;

/** Returns focus to a programmatic dialog's opener when it still exists. */
export function restoreDialogOpenerFocus(opener: DialogFocusTarget | null): boolean {
  if (!opener?.isConnected) return false;
  opener.focus();
  return true;
}

type DialogOpener =
  | DialogFocusTarget
  | null
  | React.RefObject<DialogFocusTarget | null>;

function resolveDialogOpener(opener: DialogOpener): DialogFocusTarget | null {
  if (opener && "current" in opener) return opener.current;
  return opener;
}

/**
 * Restores focus after Radix's trap `useEffect` cleanup and before its
 * `onCloseAutoFocus` `setTimeout(0)`. Layout is too early: the trap is still
 * listening and pulls the caret back into the unmounting panel. The timeout is
 * too late: Playwright sees `detached` on the next animation frame (#1865 H-3).
 */
export function useRestoreFocusOnClose(open: boolean, opener: DialogOpener): void {
  const wasOpen = React.useRef(false);
  const openerRef = React.useRef<DialogFocusTarget | null>(null);
  const resolved = resolveDialogOpener(opener);
  if (resolved) openerRef.current = resolved;
  React.useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const target = openerRef.current;
    openerRef.current = null;
    restoreDialogOpenerFocus(target);
  }, [open]);
}

/**
 * The scrim. `bg-scrim`, not `bg-ink/20`: the overlay's job is to push the page
 * back, and ink is nearly white in dark mode, so borrowing it there brightened
 * the app and left the panel darker than its own surroundings. `--scrim`
 * darkens in both schemes and tokens.contrast.test.ts measures that it does.
 */
export const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay> & { motion?: string }
>(({ className, motion, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 bg-scrim scrim-blur layer-overlay-scrim",
      motion ?? MODAL_OVERLAY_MOTION,
      className
    )}
    {...props}
    data-overlay-layer="scrim"
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

/**
 * The panel. `dialog-panel` (tokens.css) caps its height at the window minus
 * the 32px inset it sits at, so a short window scrolls the panel body and never
 * the document (MOMO-610). Callers put the scrolling box inside.
 *
 * Its width is `max-w-pane-md` (512px), the same named measure the ⌘K palette
 * uses, because an overlay is a pane and a pane has a name. It used to be the
 * stock container scale, which is the same number wearing no name: width was
 * the one axis where a new surface could still take a dimension the token file
 * had never heard of (R2 M7, tokens.md §4). Naming the class in this comment
 * would be enough for Tailwind to emit it, so it is not named.
 *
 * Closing returns the caret to whatever opened the dialog. Radix's own
 * `onCloseAutoFocus` focuses `DialogTrigger`, and every dialog in this app is
 * opened programmatically (a sidebar button, a command palette item), so that
 * ref is null and focus fell to `<body>`: a keyboard reader who opened the form
 * from the sidebar + lost their place and had to Tab from the top of the
 * document. The opener is captured during the first render, before Radix's
 * focus scope has moved anything, and restored on the way out.
 */
interface DialogChromeContextValue {
  closeButtonRef: React.MutableRefObject<HTMLButtonElement | null>;
  cancelButtonRef: React.MutableRefObject<HTMLButtonElement | null>;
  setTitleId: (id: string | null) => void;
}

interface DialogLayoutContextValue {
  titleId: string | null;
  headerScroll: boolean;
  panelScrollEdges: DialogScrollEdges;
}

const DialogChromeContext = React.createContext<DialogChromeContextValue | null>(null);
const DialogLayoutContext = React.createContext<DialogLayoutContextValue | null>(null);

/** 창 본문(DialogBody)의 최소 높이 바닥(px). tokens.css의 --spacing-dialog-body-min과 같은 값이다. */
export const DIALOG_BODY_MIN_HEIGHT_PX = 120;

/** 머리 스크롤 모드에서 바깥 판이 굴러가고 발이 아래에 고정될 때, 초점이 발에 가려지거나
 *  판 위쪽으로 잘리지 않도록 필요한 scrollTop 변화량(px)을 계산한다. */
export function computeHeaderScrollFocusDelta(metrics: {
  panelTop: number;
  panelBottom: number;
  footerTop: number | null;
  targetTop: number;
  targetBottom: number;
  margin?: number;
}): number {
  const { panelTop, panelBottom, footerTop, targetTop, targetBottom, margin = 8 } = metrics;
  const visibleTop = panelTop;
  const visibleBottom =
    footerTop !== null && footerTop > panelTop
      ? Math.min(panelBottom, footerTop)
      : panelBottom;
  const visibleHeight = visibleBottom - visibleTop;
  if (visibleHeight <= 0) return 0;

  const targetHeight = Math.max(0, targetBottom - targetTop);
  const safeMargin = Math.max(0, Math.min(margin, Math.floor((visibleHeight - targetHeight) / 2)));
  const effectiveTop = visibleTop + safeMargin;
  const effectiveBottom = visibleBottom - safeMargin;

  if (targetBottom > effectiveBottom) {
    const neededDown = targetBottom - effectiveBottom;
    const maxDown = Math.max(0, targetTop - visibleTop);
    return Math.min(neededDown, maxDown);
  }
  if (targetTop < effectiveTop) {
    return targetTop - effectiveTop;
  }
  return 0;
}

/** 좁은 화면·큰 글자·긴 제목에서 머리와 발이 판 높이를 잠식해 본문이 바닥 높이 미만으로
 *  눌리면 판 자체가 단일 스크롤 영역으로 전환돼 머리도 함께 스크롤한다(#7486 r2 M6). */
export function shouldScrollDialogHeader(metrics: {
  panelHeight: number;
  headerHeight: number;
  bodyContentHeight: number;
  footerHeight: number;
  extraChromeHeight?: number;
  bodyPaddingTop?: number;
  bodyMinHeight?: number;
}): boolean {
  const {
    panelHeight,
    headerHeight,
    bodyContentHeight,
    footerHeight,
    extraChromeHeight = 0,
    bodyPaddingTop = 0,
    bodyMinHeight = DIALOG_BODY_MIN_HEIGHT_PX,
  } = metrics;
  if (panelHeight <= 0) return false;
  const availableForBody =
    panelHeight - headerHeight - extraChromeHeight - footerHeight - bodyPaddingTop;
  if (bodyContentHeight <= 0) {
    return availableForBody + 1 < 0;
  }
  const requiredBodyHeight = Math.min(bodyContentHeight, bodyMinHeight);
  return availableForBody + 1 < requiredBodyHeight;
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

export type DialogContentVariant = "modal" | "sheet" | "lightbox" | "full";

/**
 * DialogContent 배타적 변형별 기본 클래스 맵 (#7627).
 * 각 변형이 자기 폭·높이·배치 유틸만 들고 있어 시트·라이트박스·전폭 창과
 * 모달 폭 유틸(dialog-panel-width)이 서로 덮어쓰지 않는다.
 */
export const DIALOG_CONTENT_VARIANT_CLASS: Record<DialogContentVariant, string> = {
  modal:
    "dialog-panel dialog-panel-width layer-overlay-surface fixed left-1/2 top-8 flex max-w-pane-md -translate-x-1/2 flex-col rounded-2xl border border-line bg-surface-raised text-ink shadow-lg dialog-panel-header-scroll",
  sheet:
    "dialog-panel sheet-panel safe-area-bottom layer-overlay-surface fixed bottom-0 left-0 flex max-w-none origin-bottom flex-col rounded-lg border border-line bg-surface-raised text-ink shadow-lg dialog-panel-header-scroll",
  lightbox:
    "lightbox-panel layer-overlay-surface fixed left-0 top-0 flex h-full max-w-none flex-col overflow-hidden rounded-none border-0 bg-transparent text-ink shadow-lg",
  full:
    "dialog-panel dialog-panel-full layer-overlay-surface fixed left-1/2 top-8 flex max-w-pane-md -translate-x-1/2 flex-col rounded-2xl border border-line bg-surface-raised text-ink shadow-lg dialog-panel-header-scroll",
};

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    /** 표면 변형. modal(가운데 창, 기본) · sheet(아래 시트) · lightbox(전체 화면 뷰어) · full(전폭 창). */
    variant?: DialogContentVariant;
    /** 닫힐 때 포커스를 돌려줄 엘리먼트. 생략하면 activeElement 추정으로 폴백한다. */
    opener?: DialogFocusTarget | null;
    /** 포털 목적지. 생략하면 document.body. */
    container?: HTMLElement | null;
    /** 패널 움직임. 생략하면 MODAL_CONTENT_MOTION(줌 + 페이드). 화면 전체가 뷰어인 표면(라이트박스)이 불투명도만 쓰려고 바꾼다. */
    motion?: string;
    /** Stages animate their scrim beside a floating hero while keeping the focus trap open. */
    overlayMotion?: string;
    overlayRef?: React.Ref<HTMLDivElement>;
  }
>(({ className, children, tabIndex, onOpenAutoFocus, onCloseAutoFocus, variant = "modal", opener, container, motion, overlayMotion, overlayRef, ...props }, ref) => {
  // `document.activeElement` 추정은 Chromium에서만 맞다. WebKit은 마우스 클릭으로
  // <button>에 포커스를 주지 않아 캡처값이 <body>가 되고, 닫힐 때 돌려줄 자리가
  // 사라진다 — 데스크톱 셸이 WKWebView이므로 배포 대상의 절반이 그쪽이다.
  // 호출부가 실제 엘리먼트를 알고 있으면 `opener`로 넘겨라. 추정은 폴백이다.
  const openerRef = React.useRef<HTMLElement | null>(null);
  if (openerRef.current === null && typeof document !== "undefined") {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
  }

  const [panelEl, setPanelEl] = React.useState<HTMLDivElement | null>(null);
  const closeButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const [titleId, setTitleIdState] = React.useState<string | null>(null);
  const [headerScroll, setHeaderScroll] = React.useState(false);
  const [panelScrollEdges, setPanelScrollEdges] = React.useState<DialogScrollEdges>({
    top: false,
    bottom: false,
  });

  const setTitleId = React.useCallback((id: string | null) => {
    setTitleIdState((prev) => (prev === id ? prev : id));
  }, []);

  const setContentNode = React.useCallback(
    (node: HTMLDivElement | null) => {
      setPanelEl(node);
      assignRef(ref, node);
    },
    [ref]
  );

  React.useEffect(() => {
    const panel = panelEl;
    if (!panel || variant === "lightbox") return;
    const header = panel.querySelector<HTMLElement>("[data-dialog-header]");
    const body = panel.querySelector<HTMLElement>("[data-dialog-body]");
    if (!header && !body) return;

    const observed = new Set<Element>();
    let ro: ResizeObserver | null = null;
    const observeOnce = (el: Element | null) => {
      if (!ro || !el || observed.has(el)) return;
      observed.add(el);
      ro.observe(el);
    };

    const collectChromeSiblings = (
      currentBody: HTMLElement | null,
      currentHeader: HTMLElement | null,
      currentFooter: HTMLElement | null
    ): HTMLElement[] => {
      if (!currentBody) return [];
      const siblings: HTMLElement[] = [];
      let node: HTMLElement | null = currentBody;
      while (node && node !== panel) {
        const parent: HTMLElement | null = node.parentElement;
        if (!parent) break;
        const parentStyle = window.getComputedStyle(parent);
        const isOverlayGrid =
          parent.classList.contains("grid") ||
          parentStyle.display === "grid" ||
          parentStyle.display === "inline-grid";
        if (!isOverlayGrid) {
          for (const child of Array.from(parent.children)) {
            if (!(child instanceof HTMLElement)) continue;
            if (child === node) continue;
            if (child === currentHeader || child === currentFooter) continue;
            if (
              (currentHeader && child.contains(currentHeader)) ||
              (currentFooter && child.contains(currentFooter))
            ) {
              continue;
            }
            const style = window.getComputedStyle(child);
            if (style.position === "absolute" || style.position === "fixed") continue;
            siblings.push(child);
          }
        }
        node = parent;
      }
      return siblings;
    };

    const measure = () => {
      const currentHeader = panel.querySelector<HTMLElement>("[data-dialog-header]");
      const currentBody = panel.querySelector<HTMLElement>("[data-dialog-body]");
      const currentBodyContent = panel.querySelector<HTMLElement>("[data-dialog-body-content]");
      const currentFooter = panel.querySelector<HTMLElement>("[data-dialog-footer]");
      observeOnce(currentHeader);
      observeOnce(currentBody);
      observeOnce(currentBodyContent);
      observeOnce(currentFooter);
      const chromeSiblings = collectChromeSiblings(currentBody, currentHeader, currentFooter);
      for (const chromeEl of chromeSiblings) observeOnce(chromeEl);
      const panelHeight = panel.clientHeight;
      if (panelHeight <= 0) return;

      const headerHeight = currentHeader ? currentHeader.getBoundingClientRect().height : 0;
      const footerHeight = currentFooter ? currentFooter.getBoundingClientRect().height : 0;
      const extraChromeHeight = chromeSiblings.reduce((sum, el) => {
        const style = window.getComputedStyle(el);
        const marginTop = Number.parseFloat(style.marginTop) || 0;
        const marginBottom = Number.parseFloat(style.marginBottom) || 0;
        return sum + el.getBoundingClientRect().height + marginTop + marginBottom;
      }, 0);
      const bodyContentHeight = currentBodyContent
        ? currentBodyContent.getBoundingClientRect().height
        : 0;
      const bodyPaddingTop = currentBody
        ? Number.parseFloat(window.getComputedStyle(currentBody).paddingTop) || 0
        : 0;
      const tokenMin = Number.parseFloat(
        window.getComputedStyle(panel).getPropertyValue("--spacing-dialog-body-min")
      );
      const bodyMinHeight =
        Number.isFinite(tokenMin) && tokenMin > 0 ? tokenMin : DIALOG_BODY_MIN_HEIGHT_PX;

      const syncPanelEdges = () => {
        if (panel.scrollHeight === 0 && panel.clientHeight === 0) return;
        const nextEdges = computeDialogScrollEdges({
          scrollTop: panel.scrollTop,
          clientHeight: panel.clientHeight,
          scrollHeight: panel.scrollHeight,
        });
        setPanelScrollEdges((prev) =>
          prev.top === nextEdges.top && prev.bottom === nextEdges.bottom ? prev : nextEdges
        );
      };

      const next = shouldScrollDialogHeader({
        panelHeight,
        headerHeight,
        extraChromeHeight,
        bodyContentHeight,
        footerHeight,
        bodyPaddingTop,
        bodyMinHeight,
      });
      setHeaderScroll((prev) => (prev === next ? prev : next));
      if (next) {
        syncPanelEdges();
      } else {
        setPanelScrollEdges((prev) =>
          !prev.top && !prev.bottom ? prev : { top: false, bottom: false }
        );
      }
    };

    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      observeOnce(panel);
      observeOnce(header);
      observeOnce(body);
      observeOnce(panel.querySelector<HTMLElement>("[data-dialog-body-content]"));
      observeOnce(panel.querySelector<HTMLElement>("[data-dialog-footer]"));
    }
    measure();
    window.addEventListener("resize", measure, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [panelEl, variant]);

  React.useEffect(() => {
    const panel = panelEl;
    if (!panel || !headerScroll) return;

    const syncPanelEdges = () => {
      if (panel.scrollHeight === 0 && panel.clientHeight === 0) return;
      const nextEdges = computeDialogScrollEdges({
        scrollTop: panel.scrollTop,
        clientHeight: panel.clientHeight,
        scrollHeight: panel.scrollHeight,
      });
      setPanelScrollEdges((prev) =>
        prev.top === nextEdges.top && prev.bottom === nextEdges.bottom ? prev : nextEdges
      );
    };

    const keepFocusVisible = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === panel) return;
      const rawFooter = panel.querySelector<HTMLElement>("[data-dialog-footer]");
      const footer =
        rawFooter && !rawFooter.closest("[inert], [aria-hidden='true']") ? rawFooter : null;
      if (footer?.contains(target)) return;
      const panelRect = panel.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (panelRect.height <= 0 || (targetRect.height === 0 && targetRect.width === 0)) return;
      const footerRect = footer ? footer.getBoundingClientRect() : null;
      const footerTop = footerRect && footerRect.height > 0 ? footerRect.top : null;
      const delta = computeHeaderScrollFocusDelta({
        panelTop: panelRect.top,
        panelBottom: panelRect.bottom,
        footerTop,
        targetTop: targetRect.top,
        targetBottom: targetRect.bottom,
      });
      if (delta === 0) return;
      const rawNext = Math.max(0, panel.scrollTop + delta);
      const maxScrollTop =
        panel.scrollHeight > panel.clientHeight ? panel.scrollHeight - panel.clientHeight : null;
      panel.scrollTop = maxScrollTop !== null ? Math.min(maxScrollTop, rawNext) : rawNext;
      syncPanelEdges();
    };

    syncPanelEdges();
    panel.addEventListener("scroll", syncPanelEdges, { passive: true });
    panel.addEventListener("focusin", keepFocusVisible);
    return () => {
      panel.removeEventListener("scroll", syncPanelEdges);
      panel.removeEventListener("focusin", keepFocusVisible);
      panel.scrollTop = 0;
    };
  }, [panelEl, headerScroll]);

  const chromeContext = React.useMemo(
    () => ({ closeButtonRef, cancelButtonRef, setTitleId }),
    [setTitleId]
  );
  const layoutContext = React.useMemo(
    () => ({ titleId, headerScroll, panelScrollEdges }),
    [titleId, headerScroll, panelScrollEdges]
  );

  const resolvedTabIndex = headerScroll ? 0 : tabIndex;

  return (
    <DialogPortal container={container ?? undefined}>
      <DialogOverlay ref={overlayRef} motion={overlayMotion} />
      <DialogChromeContext.Provider value={chromeContext}>
        <DialogLayoutContext.Provider value={layoutContext}>
          <DialogPrimitive.Content
            ref={setContentNode}
            {...(resolvedTabIndex !== undefined ? { tabIndex: resolvedTabIndex } : {})}
            data-dialog-header-scroll={headerScroll ? "true" : undefined}
            data-scroll-top={headerScroll ? (panelScrollEdges.top ? "true" : "false") : undefined}
            data-scroll-bottom={
              headerScroll ? (panelScrollEdges.bottom ? "true" : "false") : undefined
            }
            className={cn(
              motion ?? MODAL_CONTENT_MOTION,
              DIALOG_CONTENT_VARIANT_CLASS[variant],
              headerScroll && "focus-visible:focus-ring",
              className
            )}
            onOpenAutoFocus={(event) => {
              onOpenAutoFocus?.(event);
              if (event.defaultPrevented) return;
              const target = closeButtonRef.current ?? cancelButtonRef.current;
              if (target) {
                event.preventDefault();
                target.focus({ preventScroll: true });
              }
            }}
            onCloseAutoFocus={(event) => {
              onCloseAutoFocus?.(event);
              if (event.defaultPrevented) return;
              const target = opener ?? openerRef.current;
              // preventDefault also skips Radix's own handler, which would send the
              // caret to a trigger that does not exist here.
              if (restoreDialogOpenerFocus(target)) {
                event.preventDefault();
              }
            }}
            {...props}
            data-dialog-variant={variant}
            data-overlay-layer="surface"
          >
            {children}
          </DialogPrimitive.Content>
        </DialogLayoutContext.Provider>
      </DialogChromeContext.Provider>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

/**
 * 16px, and the description under it stays 14px. Naming a role and a color in
 * one `cn()` used to cost the role: tailwind-merge read `text-title` as a color
 * and kept only `text-ink`, so this title shipped at body size and the dialog
 * had no first line (R2 H1). The two axes are separated in design/lib/cn.ts and
 * asserted in cn.test.ts, which is why the pair below is safe to write.
 */
export const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => {
  const chrome = React.useContext(DialogChromeContext);
  const setTitleId = chrome?.setTitleId;
  const innerRef = React.useRef<HTMLHeadingElement | null>(null);
  const setTitleRef = React.useCallback(
    (node: HTMLHeadingElement | null) => {
      innerRef.current = node;
      assignRef(ref, node);
    },
    [ref]
  );

  React.useEffect(() => {
    if (!setTitleId) return;
    setTitleId(innerRef.current?.id || null);
    return () => {
      setTitleId(null);
    };
  }, [setTitleId, props.id]);

  return (
    <DialogPrimitive.Title
      ref={setTitleRef}
      className={cn("text-title font-semibold text-ink", className)}
      {...props}
    />
  );
});
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-label text-ink-muted break-keep wrap-break-word", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export interface DialogHeaderProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** 선택 정체 타일(40px 반경 10, 아이콘 16px). */
  icon?: React.ReactNode;
  /** 타일 색조. 기본 muted, 에이전트는 agent. */
  iconTone?: "muted" | "agent";
  /** 창 제목(17/24, 자르지 않고 끝까지 줄바꿈). */
  title?: React.ReactNode;
  /** 제목 옆 선택 종류 칩. */
  chip?: React.ReactNode;
  /** 제목 아래 선택 부제(14/20). */
  description?: React.ReactNode;
  /** Q7: 취소가 없는 보기 창에서만 켠다. 오른쪽 위 닫기 X(데스크탑 34px 원 · 폰 폭 44px tap-target)를 표시한다. */
  showClose?: boolean;
  /** 닫기 X 접근 이름과 툴팁. 생략하면 공용 사전 common.action.close를 쓴다. */
  closeLabel?: string;
  /** 닫기 X 클릭 추가 처리기. 생략해도 DialogClose가 창을 닫는다. */
  onClose?: () => void;
  /** 닫기 X 버튼 ref. */
  closeRef?: React.Ref<HTMLButtonElement>;
  /** DialogTitle id 연결용. */
  titleId?: string;
  /** DialogDescription id 연결용. */
  descriptionId?: string;
}

export const DialogHeader = React.forwardRef<HTMLDivElement, DialogHeaderProps>(
  (
    {
      icon,
      iconTone = "muted",
      title,
      chip,
      description,
      showClose = false,
      closeLabel,
      onClose,
      closeRef,
      titleId,
      descriptionId,
      className,
      children,
      ...props
    },
    ref
  ) => {
    const formatMessage = useFormatMessage();
    const chrome = React.useContext(DialogChromeContext);
    const resolvedCloseLabel = closeLabel ?? formatMessage("common.action.close");

    const setCloseButtonRef = React.useCallback(
      (node: HTMLButtonElement | null) => {
        if (chrome) chrome.closeButtonRef.current = showClose ? node : null;
        assignRef(closeRef, node);
      },
      [chrome, closeRef, showClose]
    );

    React.useEffect(() => {
      return () => {
        if (chrome && showClose) chrome.closeButtonRef.current = null;
      };
    }, [chrome, showClose]);

    return (
      <header
        ref={ref}
        data-dialog-header=""
        className={cn("flex shrink-0 items-start gap-3 px-6 pt-6 pb-0", className)}
        {...props}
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
          {title !== undefined ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <DialogTitle
                {...(titleId !== undefined ? { id: titleId } : {})}
                className="min-w-0 break-keep [overflow-wrap:anywhere]"
              >
                {title}
              </DialogTitle>
              {chip}
            </div>
          ) : null}
          {description !== undefined ? (
            <DialogDescription {...(descriptionId !== undefined ? { id: descriptionId } : {})}>
              {description}
            </DialogDescription>
          ) : null}
          {children}
        </div>
        {showClose ? (
          <div className="shrink-0">
            <Tooltip label={resolvedCloseLabel} side="bottom" align="end">
              <DialogClose asChild>
                <IconButton
                  ref={setCloseButtonRef}
                  size="default"
                  variant="ghost"
                  label={resolvedCloseLabel}
                  tooltip={false}
                  onClick={onClose}
                  className="tap-target text-ink-muted"
                  data-dialog-close=""
                >
                  <X aria-hidden="true" className="size-4" />
                </IconButton>
              </DialogClose>
            </Tooltip>
          </div>
        ) : null}
      </header>
    );
  }
);
DialogHeader.displayName = "DialogHeader";

export interface DialogScrollEdges {
  top: boolean;
  bottom: boolean;
}

export function computeDialogScrollEdges(metrics: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): DialogScrollEdges {
  const { scrollTop, clientHeight, scrollHeight } = metrics;
  if (scrollHeight <= clientHeight + 1) {
    return { top: false, bottom: false };
  }
  return {
    top: scrollTop > 1,
    bottom: scrollTop + clientHeight < scrollHeight - 1,
  };
}

export interface DialogBodyProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 내부 스크롤 상자 ref. */
  scrollRef?: React.Ref<HTMLDivElement>;
  /** 내부 스크롤 상자에 더할 클래스. */
  scrollClassName?: string;
  /** 넘치는 본문 스크롤 영역의 접근 이름. 생략하면 창의 DialogTitle(aria-labelledby)을 가리킨다. */
  scrollLabel?: string;
}

export const DialogBody = React.forwardRef<HTMLDivElement, DialogBodyProps>(
  ({ className, scrollRef, scrollClassName, scrollLabel, children, ...props }, ref) => {
    const layout = React.useContext(DialogLayoutContext);
    const headerScroll = layout?.headerScroll ?? false;
    const innerScrollRef = React.useRef<HTMLDivElement | null>(null);
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    const topSentinelRef = React.useRef<HTMLSpanElement | null>(null);
    const bottomSentinelRef = React.useRef<HTMLSpanElement | null>(null);
    const ioVisibilityRef = React.useRef({ top: true, bottom: true });
    const [edges, setEdges] = React.useState<DialogScrollEdges>({
      top: false,
      bottom: false,
    });
    const [scrollable, setScrollable] = React.useState(false);
    const [fallbackTitleId, setFallbackTitleId] = React.useState<string | null>(null);

    const setScrollNode = React.useCallback(
      (node: HTMLDivElement | null) => {
        innerScrollRef.current = node;
        assignRef(scrollRef, node);
      },
      [scrollRef]
    );

    React.useEffect(() => {
      const scrollEl = innerScrollRef.current;
      const topSentinel = topSentinelRef.current;
      const bottomSentinel = bottomSentinelRef.current;
      if (!scrollEl || !topSentinel || !bottomSentinel) return;

      const dialogLabelledBy =
        scrollEl
          .closest('[role="dialog"], [role="alertdialog"]')
          ?.getAttribute("aria-labelledby") || null;
      if (dialogLabelledBy) {
        setFallbackTitleId((prev) => (prev === dialogLabelledBy ? prev : dialogLabelledBy));
      }

      if (headerScroll) return;

      const updateEdges = (next: DialogScrollEdges) => {
        setEdges((prev) =>
          prev.top === next.top && prev.bottom === next.bottom ? prev : next
        );
      };

      const syncFromMetrics = () => {
        if (scrollEl.scrollHeight === 0 && scrollEl.clientHeight === 0) return;
        updateEdges(
          computeDialogScrollEdges({
            scrollTop: scrollEl.scrollTop,
            clientHeight: scrollEl.clientHeight,
            scrollHeight: scrollEl.scrollHeight,
          })
        );
        const nextScrollable = scrollEl.scrollHeight > scrollEl.clientHeight + 1;
        setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
      };

      syncFromMetrics();

      let io: IntersectionObserver | null = null;
      if (typeof IntersectionObserver !== "undefined") {
        ioVisibilityRef.current = { top: true, bottom: true };
        io = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.target === topSentinel) {
                ioVisibilityRef.current.top = entry.isIntersecting;
              } else if (entry.target === bottomSentinel) {
                ioVisibilityRef.current.bottom = entry.isIntersecting;
              }
            }
            const top = !ioVisibilityRef.current.top;
            const bottom = !ioVisibilityRef.current.bottom;
            updateEdges({ top, bottom });
            const hasLayoutMetrics = scrollEl.scrollHeight > 0 || scrollEl.clientHeight > 0;
            const nextScrollable = hasLayoutMetrics
              ? scrollEl.scrollHeight > scrollEl.clientHeight + 1
              : top || bottom;
            setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
          },
          { root: scrollEl, threshold: 0 }
        );
        io.observe(topSentinel);
        io.observe(bottomSentinel);
      }

      scrollEl.addEventListener("scroll", syncFromMetrics, { passive: true });
      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(syncFromMetrics);
        ro.observe(scrollEl);
        if (contentRef.current) ro.observe(contentRef.current);
      }

      return () => {
        io?.disconnect();
        ro?.disconnect();
        scrollEl.removeEventListener("scroll", syncFromMetrics);
      };
    }, [headerScroll]);

    const effectiveEdges = headerScroll && layout ? layout.panelScrollEdges : edges;
    const isScrollableRegion = scrollable && !headerScroll;
    const resolvedLabelledBy = scrollLabel
      ? undefined
      : (layout?.titleId ?? fallbackTitleId ?? undefined);

    return (
      <div
        ref={ref}
        data-dialog-body=""
        data-scroll-top={effectiveEdges.top ? "true" : "false"}
        data-scroll-bottom={effectiveEdges.bottom ? "true" : "false"}
        className={cn("dialog-scroll-edge -mb-1 flex min-h-0 flex-1 flex-col pt-4", className)}
        {...props}
      >
        {/* 아래 4px(pb-1)은 본문 마지막 줄에서 도는 그림의 모서리가 넘칠 자리다. 없으면 그림이 도는 동안 스크롤 막대가 생겼다 사라지며
            창이 흔들린다(도는 네모의 모서리는 16px 그림에서 3.3px 나온다). 바깥의 -mb-1이 그만큼 되돌려 창의 크기와 발까지의 간격은 그대로다. */}
        <div
          ref={setScrollNode}
          data-dialog-scrollport=""
          tabIndex={isScrollableRegion ? 0 : undefined}
          role={isScrollableRegion ? "region" : undefined}
          aria-label={isScrollableRegion ? scrollLabel : undefined}
          aria-labelledby={isScrollableRegion ? resolvedLabelledBy : undefined}
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-y-auto rounded-sm px-6 pb-1 focus-visible:focus-ring",
            scrollClassName
          )}
        >
          <span
            ref={topSentinelRef}
            aria-hidden="true"
            data-dialog-sentinel="top"
            className="pointer-events-none block h-px w-full shrink-0 -mb-px"
          />
          <div ref={contentRef} data-dialog-body-content="" className="flex min-w-0 flex-col gap-4">
            {children}
          </div>
          <span
            ref={bottomSentinelRef}
            aria-hidden="true"
            data-dialog-sentinel="bottom"
            className="pointer-events-none block h-px w-full shrink-0 -mt-px"
          />
        </div>
      </div>
    );
  }
);
DialogBody.displayName = "DialogBody";

export interface DialogDangerEntry {
  label: string;
  onClick: () => void;
  icon?: React.ReactNode;
  disabled?: boolean;
  busy?: boolean;
  testId?: string;
}

export interface DialogFooterProps extends React.HTMLAttributes<HTMLElement> {
  /** 첫 줄 선택 뒷말(12px 아이콘 + text-meta). */
  footnote?: React.ReactNode;
  /** 뒷말 왼쪽 12px 아이콘(선택). */
  footnoteIcon?: React.ReactNode;
  /** 왼쪽 위험 입구(휴지통 + 빨강 글자, 채움 없음). */
  dangerEntry?: DialogDangerEntry;
  /** 왼쪽 자유 슬롯(dangerEntry 대신 쓸 때). */
  leading?: React.ReactNode;
  /** 오른쪽 보조 채움 취소 단추 낱말. */
  cancelLabel?: string;
  /** 취소 클릭 처리기. 생략하면 DialogClose가 창을 닫는다. */
  onCancel?: () => void;
  /** 취소 단추 ref. */
  cancelRef?: React.Ref<HTMLButtonElement>;
  cancelDisabled?: boolean;
  cancelTestId?: string;
  /** 오른쪽 주 단추 낱말. */
  primaryLabel?: string;
  onPrimary?: () => void;
  /** 마지막 위험 확인에서만 destructive(빨강 채움)를 쓴다. */
  primaryTone?: "default" | "destructive";
  primaryType?: "button" | "submit";
  primaryForm?: string;
  primaryBusy?: boolean;
  primaryDisabled?: boolean;
  primaryTestId?: string;
}

export const DialogFooter = React.forwardRef<HTMLElement, DialogFooterProps>(
  (
    {
      footnote,
      footnoteIcon,
      dangerEntry,
      leading,
      cancelLabel,
      onCancel,
      cancelRef,
      cancelDisabled,
      cancelTestId,
      primaryLabel,
      onPrimary,
      primaryTone = "default",
      primaryType = "button",
      primaryForm,
      primaryBusy,
      primaryDisabled,
      primaryTestId,
      className,
      children,
      ...props
    },
    ref
  ) => {
    const chrome = React.useContext(DialogChromeContext);
    const hasCancel = cancelLabel !== undefined;

    const setCancelButtonRef = React.useCallback(
      (node: HTMLButtonElement | null) => {
        if (chrome) chrome.cancelButtonRef.current = hasCancel ? node : null;
        assignRef(cancelRef, node);
      },
      [chrome, cancelRef, hasCancel]
    );

    React.useEffect(() => {
      return () => {
        if (chrome && hasCancel) chrome.cancelButtonRef.current = null;
      };
    }, [chrome, hasCancel]);

    const cancelButton =
      cancelLabel !== undefined ? (
        <Button
          ref={setCancelButtonRef}
          type="button"
          variant="secondary"
          disabled={cancelDisabled}
          onClick={onCancel}
          data-testid={cancelTestId}
          data-dialog-cancel=""
        >
          {cancelLabel}
        </Button>
      ) : null;

    const hasTrailing =
      cancelButton !== null || primaryLabel !== undefined || children !== undefined;

    return (
      <footer
        ref={ref}
        data-dialog-footer=""
        className={cn("flex shrink-0 flex-col gap-3 p-6", className)}
        {...props}
      >
        {footnote !== undefined ? (
          <p
            data-dialog-footnote=""
            className="flex min-w-0 items-start gap-2 text-meta text-ink-muted break-keep [overflow-wrap:anywhere]"
          >
            {footnoteIcon ? (
              <span
                aria-hidden="true"
                className="mt-1 inline-flex shrink-0 items-center text-icon [&_svg]:size-3"
              >
                {footnoteIcon}
              </span>
            ) : null}
            <span className="min-w-0 flex-1">{footnote}</span>
          </p>
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {dangerEntry ? (
            <Button
              type="button"
              variant="ghost"
              className="text-danger"
              disabled={dangerEntry.disabled}
              busy={dangerEntry.busy}
              onClick={dangerEntry.onClick}
              data-testid={dangerEntry.testId}
              data-dialog-danger-entry=""
            >
              {dangerEntry.icon ?? <Trash2 aria-hidden="true" className="size-4" />}
              {dangerEntry.label}
            </Button>
          ) : (
            leading ?? null
          )}
          {hasTrailing ? (
            <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              {cancelButton !== null ? (
                onCancel ? cancelButton : <DialogClose asChild>{cancelButton}</DialogClose>
              ) : null}
              {primaryLabel !== undefined ? (
                <Button
                  type={primaryType}
                  form={primaryForm}
                  variant={primaryTone === "destructive" ? "destructive" : "default"}
                  busy={primaryBusy}
                  disabled={primaryDisabled}
                  onClick={onPrimary}
                  data-testid={primaryTestId}
                  data-dialog-primary=""
                >
                  {primaryLabel}
                </Button>
              ) : null}
              {orderButtons(children)}
            </div>
          ) : null}
        </div>
      </footer>
    );
  }
);
DialogFooter.displayName = "DialogFooter";

export interface DialogGroupProps extends Omit<React.HTMLAttributes<HTMLElement>, "title"> {
  /** 묶음 머리글(text-meta font-semibold text-ink-muted). */
  title?: React.ReactNode;
  /** 머리글 오른쪽 요약 또는 수(data-numeric). */
  summary?: React.ReactNode;
  /** 줄 사이 1px 구분선(divide-y divide-line). 기본 true. */
  divided?: boolean;
  /** 묶음 그릇 아래 이어지는 보조 설명 또는 까닭 줄. */
  after?: React.ReactNode;
  /** 내부 bg-sheet 그릇에 추가할 클래스. */
  wellClassName?: string;
}

export const DialogGroup = React.forwardRef<HTMLElement, DialogGroupProps>(
  (
    {
      title,
      summary,
      divided = true,
      after,
      wellClassName,
      className,
      children,
      ...props
    },
    ref
  ) => {
    const headingId = React.useId();
    const hasHeading = title !== undefined || (summary !== undefined && summary !== null);
    return (
      <section
        ref={ref}
        aria-labelledby={title !== undefined ? headingId : undefined}
        data-dialog-group=""
        className={cn("flex min-w-0 flex-col gap-2", className)}
        {...props}
      >
        {hasHeading ? (
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 text-meta font-semibold text-ink-muted">
            {title !== undefined ? (
              <h3 id={headingId} className="min-w-0 break-keep">
                {title}
              </h3>
            ) : null}
            {summary !== undefined && summary !== null ? (
              <span className="shrink-0 font-normal" data-numeric="">
                {summary}
              </span>
            ) : null}
          </div>
        ) : null}
        <div
          data-dialog-well=""
          className={cn(
            "min-w-0 overflow-hidden rounded-lg bg-sheet",
            divided && "divide-y divide-line",
            wellClassName
          )}
        >
          {children}
        </div>
        {after}
      </section>
    );
  }
);
DialogGroup.displayName = "DialogGroup";

export interface DialogFactItem {
  key?: React.Key;
  /** 사실 이름 왼쪽 12px 아이콘(선택). */
  icon?: React.ReactNode;
  /** 사실 이름(text-meta text-ink-muted). */
  label: React.ReactNode;
  /** 사실 값(text-body font-medium text-ink). */
  value: React.ReactNode;
  /** 미지정 값처럼 흐리게 표시할 때 켠다. */
  muted?: boolean;
  /** 값 옆에 붙는 선택 칩. */
  chip?: React.ReactNode;
}

export interface DialogFactsProps extends React.HTMLAttributes<HTMLDListElement> {
  items?: readonly DialogFactItem[];
}

export const DialogFacts = React.forwardRef<HTMLDListElement, DialogFactsProps>(
  ({ items, className, children, ...props }, ref) => (
    <dl
      ref={ref}
      data-dialog-facts=""
      className={cn(
        "dialog-facts-grid min-w-0 overflow-hidden rounded-lg bg-sheet",
        className
      )}
      {...props}
    >
      {items?.map((item, index) => (
        <div
          key={item.key ?? index}
          data-dialog-fact=""
          className="flex min-w-0 flex-col gap-marker p-3"
        >
          <dt className="flex min-w-0 items-center gap-1 text-meta text-ink-muted">
            {item.icon ? (
              <span
                aria-hidden="true"
                className="inline-flex shrink-0 items-center text-icon [&_svg]:size-3"
              >
                {item.icon}
              </span>
            ) : null}
            <span className="min-w-0 break-keep">{item.label}</span>
          </dt>
          <dd
            className={cn(
              "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-body break-keep [overflow-wrap:anywhere]",
              item.muted ? "font-normal text-ink-muted" : "font-medium text-ink"
            )}
          >
            <span>{item.value}</span>
            {item.chip}
          </dd>
        </div>
      ))}
      {children}
    </dl>
  )
);
DialogFacts.displayName = "DialogFacts";

export type DialogNoteKind = "send" | "scope" | "wait" | "unknown";
export type DialogNoteTone = "default" | "warn";

function defaultNoteIcon(kind: DialogNoteKind): React.ReactNode {
  switch (kind) {
    case "send":
      return <ArrowUpRight aria-hidden="true" className="size-4" />;
    case "scope":
      return <UserRoundCheck aria-hidden="true" className="size-4" />;
    case "wait":
      return <Hourglass aria-hidden="true" className="size-4" />;
    case "unknown":
      return <CircleHelp aria-hidden="true" className="size-4" />;
  }
}

export interface DialogNoteProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 뜻 아이콘 종류(보냄 · 범위 · 대기 · 모름). 대기와 모름은 기본 경고색을 쓴다. */
  kind?: DialogNoteKind;
  /** 직접 넘기는 16px Lucide 아이콘(선택, kind보다 우선한다). */
  icon?: React.ReactNode;
  /** 경고색 강조 여부. 생략하면 wait · unknown일 때 warn, 나머지는 default다. */
  tone?: DialogNoteTone;
}

function resolveNoteVisual(
  kind: DialogNoteKind | undefined,
  tone: DialogNoteTone | undefined,
  icon: React.ReactNode | undefined
): { tone: DialogNoteTone; icon: React.ReactNode } {
  const effectiveKind: DialogNoteKind = kind ?? "scope";
  const effectiveTone: DialogNoteTone =
    tone ?? (effectiveKind === "wait" || effectiveKind === "unknown" ? "warn" : "default");
  return {
    tone: effectiveTone,
    icon: icon ?? defaultNoteIcon(effectiveKind),
  };
}

export const DialogNote = React.forwardRef<HTMLDivElement, DialogNoteProps>(
  ({ kind, icon, tone, className, children, ...props }, ref) => {
    const resolved = resolveNoteVisual(kind, tone, icon);

    return (
      <div
        ref={ref}
        data-dialog-note=""
        data-dialog-note-tone={resolved.tone}
        className={cn("flex min-w-0 items-start gap-3 p-3", className)}
        {...props}
      >
        <span
          aria-hidden="true"
          data-dialog-note-icon=""
          className={cn(
            "mt-marker inline-flex shrink-0 items-center [&_svg]:size-4",
            resolved.tone === "warn" ? "text-warn" : "text-icon"
          )}
        >
          {resolved.icon}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1 text-label text-ink break-keep [overflow-wrap:anywhere]">
          {children}
        </div>
      </div>
    );
  }
);
DialogNote.displayName = "DialogNote";
