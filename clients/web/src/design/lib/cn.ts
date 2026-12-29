import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// =============================================================================
// shadcn/ui class-merge helper, taught the house typography scale.
//
// tokens.css clears Tailwind's stock text sizes (`--text-*: initial`) and
// replaces them with semantic ROLES: text-timestamp / text-meta / text-code / text-label / text-body / text-heading /
// text-title / text-display (SKILL §3). tailwind-merge ships with the stock
// scale, so it does not recognise those names, falls back to its catch-all
// `text-<anything>` rule, and files them under text-COLOR. A later color in the
// same call then "wins" the conflict and the size class is dropped:
//
//   twMerge("px-1 text-timestamp", "bg-agent-soft text-agent")
//     -> "px-1 bg-agent-soft text-agent"        // 11px silently became 14px
//
// It fails silently in both directions (nothing throws, the class simply is not
// in the DOM), which is how the sidebar turn pill shipped at body size next to
// an 11px unread count. Registering the roles as font sizes makes the two
// groups distinct again: a role and a color coexist, two roles still collapse
// to the last one, which is what a size conflict should do.
// =============================================================================

/** The semantic type roles from tokens.css `@theme { --text-* }`. */
const TEXT_ROLES = ["timestamp", "meta", "code", "label", "body", "heading", "title", "display"] as const;

/**
 * The named measures from tokens.css `@theme { --spacing-* }` that are words,
 * not numbers: marker(2) · row(6) · row-fixed(6, 밀도를 안 따르는 쌍둥이) · 대화 밀도 4종
 * row-head/message-avatar/prose/list-item (AP-2a #4189) · head-face(28, #8126) · tag-face(18, #8126) · thread-face/thread-face-overlap (#4878) ·
 * control-xs/control-sm/control/control-lg(26/28/32/40) ·
 * action-sm/action/action-band(96/144/216~240) · chat-min · rail 3종 · pane 5종 ·
 * diff-body · terminal-body · terminal-dock 3종 · terminal-floor · theme-tile-min ·
 * timeline-strip · preview-frame · unfurl-hero · unfurl-tile · unfurl-thumb · tray-max · tray-thumb · tray-card · tray-card-wide · inline-image-* · onboarding-mark ·
 * onboarding-copy · overflow-bowl · 새벽하늘 프리미티브(ADR-0189, DS2-1) pill ·
 * pill-inline · field · icon-button · card · loader-hero · loader-bleed.
 * `--spacing-px`만 뺀다 — `w-px`류는
 * stock Tailwind라 tailwind-merge가 이미 안다. 이 목록과 tokens.css의 일치는
 * cn.test.ts가 정본을 읽어 단정한다.
 *
 * Same failure class as the text roles above, caught on the sizing axis
 * (2026-08-23 재연 QA): stock tailwind-merge does not recognise `max-w-pane-md`,
 * so it cannot see that `max-w-none` conflicts with it. Both classes reach the
 * DOM and the STYLESHEET order picks the winner — which was `max-w-pane-md`,
 * so the image lightbox (#1686) that passes `max-w-none` to escape the dialog
 * width cap rendered as a 512px strip pinned to the viewport's left edge.
 * Registering the whole word-measure vocabulary in every sizing group makes
 * "later class wins" hold wherever a named measure can appear.
 */
export const NAMED_MEASURES = [
  "float-bar",
  "float-pill",
  "conversation-card",
  "marker",
  "meter",
  "row",
  "row-fixed",
  "row-head",
  "message-avatar",
  "bubble-avatar",
  "head-face",
  "tag-face",
  "prose",
  "list-item",
  "thread-face",
  "thread-face-overlap",
  "control-xs",
  "control-sm",
  "control",
  "control-lg",
  "toolbar",
  "tooltip-y",
  "action-sm",
  "avatar-action",
  "avatar-hero",
  "avatar-preview",
  "action",
  "action-band",
  "name-floor",
  "scroll-box",
  "hex-field",
  "chat-min",
  "rail",
  "rail-tile",
  "rail-marker",
  "work-tab-bar",
  "work-board-bar",
  "work-board-drawer",
  "work-item-props",
  "work-item-key",
  "pane-sm",
  "menu-wide",
  "select-list-min",
  "select-list-max",
  "sent-place-card",
  "invite-card",
  "menu-schedule",
  "menu-two-line",
  "tooltip-reason",
  "composer-banner",
  "dialog-fact-min",
  "dialog-body-min",
  "pane",
  "pane-md",
  "pane-calendar",
  "pane-lg",
  "pane-picker",
  "pane-command",
  "pane-ask",
  "calendar-day",
  "calendar-list",
  "qr-module",
  "diff-body",
  "terminal-body",
  "terminal-dock",
  "terminal-dock-lg",
  "terminal-dock-reserve",
  "terminal-floor",
  "theme-tile-min",
  "timeline-strip",
  "preview-frame",
  "unfurl-hero",
  "unfurl-tile",
  "unfurl-thumb",
  "tray-max",
  "tray-thumb",
  "tray-card",
  "tray-card-wide",
  "inline-image-w",
  "inline-image-h",
  "inline-image-tile",
  "inline-image-tile-sm",
  "onboarding-mark",
  "onboarding-copy",
  "onboarding-guide-head",
  "onboarding-guide-hero",
  "onboarding-top",
  "onboarding-col",
  "onboarding-control",
  "onboarding-dot",
  "onboarding-dot-bar",
  "onboarding-wide",
  "onboarding-aside",
  "onboarding-aside-gap",
  "objet-large",
  "objet-medium",
  "objet-small",
  "overflow-bowl",
  "pill",
  "pill-inline",
  "field",
  "icon-button",
  "header-count",
  "card",
  "tab",
  "tab-dot",
  "admin-chip",
  "admin-tile",
  "admin-band-y",
  "admin-card-gap",
  "admin-body",
  "admin-head-gap",
  "admin-max",
  "admin-hero-avatar",
  "cometto-band",
  "cometto-empty",
  "cometto-line",
  "cometto-row",
  "cometto-card",
  "empty-line",
  "band-action",
  "loader-hero",
  "loader-bleed",
] as const;

/** Overlay stacking names (#2044). One spelling only: the `layer-*` class.
 * tokens.css deliberately does not register `--z-index-*` in `@theme`, so
 * `z-content-float` does not compile and is not taught here either (#2485
 * R1 N-1). Joining the `z` group is what makes a leftover `z-10` and a named
 * layer collapse to the later one instead of both surviving the merge. */
const LAYER_NAMES = [
  "content-float",
  "overlay-scrim",
  "overlay-surface",
] as const;

/** Dialog panel inline-size utilities (#7486). Registering them in the `w`
 * class group makes caller `w-*` overrides (and sheet/full roles) evict
 * `dialog-panel-width` deterministically instead of losing to stylesheet order. */
const DIALOG_WIDTH_UTILITIES = [
  "dialog-panel-width",
  "dialog-panel-full",
  "sheet-panel",
] as const;

/** Dialog panel block-size cap utility (#7486). Registering `dialog-panel` in
 * `max-h` lets caller `max-h-*` overrides and full-viewport `lightbox-panel`
 * evict the default `calc(100dvh - 64px)` cap deterministically instead of
 * depending on stylesheet emission order. */
const DIALOG_MAX_HEIGHT_UTILITIES = ["dialog-panel"] as const;

const twMerge = extendTailwindMerge<"lightbox-panel">({
  extend: {
    classGroups: {
      "font-size": [{ text: [...TEXT_ROLES] }, "button-text-sm"],
      // 보조 단추의 테두리는 그림자로 그린다(ADR-0189 증보 9). 호출처의 `shadow-*` 가 이긴다.
      shadow: ["control-edge"],
      w: [{ w: [...NAMED_MEASURES] }, ...DIALOG_WIDTH_UTILITIES],
      "min-w": [{ "min-w": [...NAMED_MEASURES] }],
      "max-w": [{ "max-w": [...NAMED_MEASURES] }],
      h: [{ h: [...NAMED_MEASURES] }],
      "min-h": [{ "min-h": [...NAMED_MEASURES] }],
      "max-h": [{ "max-h": [...NAMED_MEASURES, "none"] }, ...DIALOG_MAX_HEIGHT_UTILITIES],
      // 전체 화면 뷰어(`ImageLightbox` · `DecisionStage`)는 폭(`inline-size: 100%`)과
      // 높이 상한(`max-block-size: 100dvh`) 두 축을 함께 덮으므로 별도 그룹으로 두고
      // 아래 `conflictingClassGroups`에서 `w` · `max-h`를 모두 교체한다(#7486 r2 H1).
      "lightbox-panel": ["lightbox-panel"],
      // DS2-1: 프리미티브가 이름 치수를 패딩·정사각에도 쓴다(`px-pill-inline`,
      // `p-card`, `size-icon-button`). 호출처가 `px-2` 를 넘기면 나중 것이 이긴다.
      size: [{ size: [...NAMED_MEASURES] }],
      p: [{ p: [...NAMED_MEASURES] }],
      px: [{ px: [...NAMED_MEASURES] }],
      z: [{ layer: [...LAYER_NAMES] }],
      // 단추 모양(C10-16): 단추 모서리 유틸도 반경 묶음이다. 호출처가 `rounded-md` 를 넘기면 나중 것이 이긴다.
      rounded: [{ rounded: ["button", "button-sm"] }],
    },
    conflictingClassGroups: {
      "lightbox-panel": ["w", "max-h"],
    },
  },
});

/** shadcn/ui class-merge helper. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
