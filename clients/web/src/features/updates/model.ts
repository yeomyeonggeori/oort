import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import type { LocalWorkVerdict } from "@momo/core/features/workbench/localWork";
import type { AvailableUpdate } from "@/lib/tauri";
import {
  CARD_CHANGE_LINES,
  CARD_CHANGE_MAX_CHARS,
  desktopCardItems,
  findReleaseNote,
  itemKind,
  type ReleaseNote,
  type ReleaseNoteItemKind,
} from "@momo/core/features/releaseNotes/model";

// =============================================================================
// Update channel state (ADR-0133 P2, MOMO-606).
//
// Pure: no React, no Tauri, no timers. Everything below is a value the store
// hands to a renderer, so the whole state machine can be asserted in a unit
// test instead of clicked through a signed build.
//
// The vocabulary is deliberately six states, not "loading / done". Each one
// answers a different question a tester actually has:
//
//   idle       nothing asked yet (a browser tab, or the first second of a run)
//   checking   asking the manifest
//   current    asked, and this IS the newest build
//   available  a newer build exists, nothing downloaded
//   installing bytes moving; the app is still fully usable
//   installed  swapped on disk, waiting for a restart THEY choose
//   failed     say what broke and offer the retry
//   off        this build never asks (no channel flag); new builds come by hand
//
// Collapsing `current` into `idle` is the tempting simplification and it is
// wrong: "up to date" is a fact worth showing, and "never asked" is not. The
// same goes for `off` (#5661): an owner's app said 「최신」 for six days while it
// had never looked at a feed.
// =============================================================================

/**
 * The rejection `updater_check` gives in a build that never asks the feed: a
 * local, dev or debug build, or a DMG built without the channel flag (#5661).
 * Same string as `UPDATER_DISABLED` in `clients/desktop/src-tauri/src/updater.rs`;
 * `shell_contract.rs` pins the pair. It lives here, not in `lib/tauri.ts`, so
 * the tests that mock the bridge module do not have to repeat it.
 */
export const UPDATER_DISABLED = "updater_disabled";

export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "off" }
  | { kind: "available"; update: AvailableUpdate }
  | {
      kind: "installing";
      update: AvailableUpdate;
      downloaded: number;
      total: number | null;
    }
  | { kind: "installed"; update: AvailableUpdate }
  | {
      kind: "failed";
      /**
       * Which act failed. `check` (the manifest was unreachable, e.g. offline)
       * says nothing about whether an update exists, so the sidebar pill stays
       * hidden for it; `install` means an update DID exist and the swap broke,
       * which is exactly when the pill must keep offering a retry.
       */
      phase: "check" | "install";
      /** A sentence for the person: what happened and what to do next. */
      messageKey: PlainMessageKey;
      /** The underlying error, for a bug report. Never the whole story alone. */
      detail: string | null;
      update: AvailableUpdate | null;
    };

/** The version on offer, when there is one. */
export function offeredVersion(state: UpdateState): string | null {
  switch (state.kind) {
    case "available":
    case "installing":
    case "installed":
      return state.update.version;
    default:
      return null;
  }
}

/**
 * True when the sidebar should show anything at all.
 *
 * A quiet channel is the normal case, and a permanent "up to date" chip in the
 * sidebar is noise that trains people to stop reading that corner. So the badge
 * appears only when there is something to act on, and the full state (including
 * "up to date" and any failure) lives in settings where it was asked for.
 */
export function badgeWorthShowing(state: UpdateState): boolean {
  return (
    state.kind === "available" ||
    state.kind === "installing" ||
    state.kind === "installed"
  );
}

/**
 * Download progress as a whole percent, or null when the server sent no length.
 *
 * Clamped, because a truncated Content-Length would otherwise render 130% and
 * make the one honest number on the screen the least believable thing on it.
 */
export function progressPercent(
  downloaded: number,
  total: number | null
): number | null {
  if (total === null || total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((downloaded / total) * 100)));
}

/**
 * Size for humans. Binary units (MiB) with SI names is the lie every download
 * UI tells; this one divides by 1000 so 12.4 MB means 12,400,000 bytes.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const mb = bytes / 1_000_000;
  if (mb < 1) return `${Math.round(bytes / 1000)} KB`;
  return `${mb.toFixed(1)} MB`;
}

/**
 * "3.2 / 12.4 MB" while a length is known, "받는 중" when it is not (#4019).
 *
 * The shared unit is printed once. Two units in one label ("3.2 MB / 12.4 MB")
 * makes the reader parse the string instead of the ratio, which is the only
 * thing the label is for.
 *
 * With no length there is no ratio, and a bare byte count is worse than none:
 * before the first chunk it read 「0 B」 and looked frozen (2026-10-16 staging
 * update run). The honest unknown is a word, not a number.
 */
export function progressLabel(
  downloaded: number,
  total: number | null,
  formatMessage: LocaleService["formatMessage"]
): string {
  if (total === null || total <= 0) return formatMessage("settings.updates.progressUnknown");
  const done = formatBytes(downloaded);
  const all = formatBytes(total);
  const unit = all.slice(all.indexOf(" "));
  const short = done.endsWith(unit) ? done.slice(0, -unit.length) : done;
  return `${short} / ${all}`;
}

/** What the gauge says while the size is not known (no Content-Length yet). */
/**
 * The publish date, rendered in the reader's locale, or null when the manifest
 * carried none or carried something unparseable. A bad timestamp is dropped
 * rather than shown as "Invalid Date", which tells a tester nothing and looks
 * like the app is broken.
 */
export function formatPublishedAt(
  value: string | null,
  locale = "ko-KR"
): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

/**
 * When the last check ran, for 설정 > 업데이트 (#5661): month, day and minute in
 * the reader's locale. The point is to see that the app still asks — a date
 * that stopped moving is the six-day story told on screen. An unusable time is
 * dropped (null) rather than shown as "Invalid Date".
 */
export function formatCheckedAt(at: number, locale?: string): string | null {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * One sentence for the sidebar badge. Short on purpose: the badge lives in a
 * 240px column next to a name that can already be truncating.
 */
export function badgeLabel(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string | null {
  switch (state.kind) {
    case "available":
      return formatMessage("settings.updates.badgeAvailable", { version: state.update.version });
    case "installing": {
      const percent = progressPercent(state.downloaded, state.total);
      return percent === null
        ? formatMessage("settings.updates.badgeInstallingUnknown")
        : formatMessage("settings.updates.badgeInstalling", { percent });
    }
    case "installed":
      return formatMessage("settings.updates.badgeInstalled");
    default:
      return null;
  }
}

/**
 * One line that says what 「지금 다시 시작」 stops when work is running on this Mac (#5661): terminal panes,
 * work sessions, and work it could not check. Counts come from the core verdict (`localWorkVerdict`).
 */
export function restartCutLine(
  cut: Extract<LocalWorkVerdict, { kind: "busy" }>,
  formatMessage: LocaleService["formatMessage"]
): string {
  const items: string[] = [];
  if (cut.panes > 0) items.push(formatMessage("settings.updates.cutPanes", { count: cut.panes }));
  if (cut.sessions > 0) items.push(formatMessage("settings.updates.cutSessions", { count: cut.sessions }));
  if (cut.unknown) items.push(formatMessage("settings.updates.cutUnknown"));
  return formatMessage("settings.updates.cutLine", { items: items.join(", ") });
}

/**
 * 카드 머리의 한 줄(#8126): 다시 시작하면 멈추는 것. 카드의 높이가 바뀌지 않게 늘 한 줄에 드는 문장 하나다. 한 갈래면 그 이름과 수를, 섞여 있으면 수만 말한다
 * (확인하지 못한 것이 더 있으면 「이상」). 갈래마다의 수는 설정 › 업데이트의 줄(`restartCutLine`)이 말한다.
 */
export function cardStopLine(
  cut: Extract<LocalWorkVerdict, { kind: "busy" }>,
  formatMessage: LocaleService["formatMessage"]
): string {
  const count = cut.panes + cut.sessions;
  if (count === 0) return formatMessage("settings.updates.cardStopUnknown");
  if (cut.unknown) return formatMessage("settings.updates.cardStopAtLeast", { count });
  if (cut.sessions === 0) return formatMessage("settings.updates.cardStopTerminals", { count });
  if (cut.panes === 0) return formatMessage("settings.updates.cardStopSessions", { count });
  return formatMessage("settings.updates.cardStopMixed", { count });
}

/**
 * True when the profile row should carry the 「업데이트」 pill (owner 결정 2026-10-16).
 *
 * The pill stays for as long as an update exists: no dismiss, no snooze. That is
 * the three live states, plus an INSTALL failure (an update existed and the swap
 * broke). A failed CHECK is not on the list: an offline laptop does not know
 * there is an update, and a standing 「업데이트」 button it cannot honour would be
 * a regression from showing nothing.
 */
export function pillWorthShowing(state: UpdateState): boolean {
  return (
    state.kind === "available" ||
    state.kind === "installing" ||
    state.kind === "installed" ||
    (state.kind === "failed" && state.phase === "install")
  );
}

/**
 * The hover/focus tooltip for the pill. Plain sentences, no em-dash (house copy
 * rule), and one per state so the tooltip is the same fact the card will show.
 */
export function pillTooltip(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string | null {
  switch (state.kind) {
    case "available":
      return formatMessage("settings.updates.tooltipAvailable", { version: state.update.version });
    case "installing": {
      const percent = progressPercent(state.downloaded, state.total);
      return percent === null
        ? formatMessage("settings.updates.tooltipInstallingUnknown")
        : formatMessage("settings.updates.tooltipInstalling", { percent });
    }
    case "installed":
      return formatMessage("settings.updates.tooltipInstalled");
    case "failed":
      return state.phase === "install"
        ? formatMessage("settings.updates.tooltipFailed")
        : null;
    default:
      return null;
  }
}

/**
 * 단추가 그리는 그림(#6083, #8126): 새 판 있음과 받는 중은 내려받기(받는 중은 면이 차올라 갈린다), 크기를 모르는 받는 중은 차오를 면이 없어 도는
 * 표시, 다시 시작 대기는 다시 시작 화살표. 설치 실패는 다시 받기를 권하므로 새 판 있음과 같다. 그림은 `UpdateButton`이 고른다.
 */
export type PillGlyph = "download" | "progress" | "restart";

export function pillGlyph(state: UpdateState): PillGlyph {
  if (state.kind === "installing" && progressPercent(state.downloaded, state.total) === null) return "progress";
  if (state.kind === "installed") return "restart";
  return "download";
}

/**
 * 펼친 단추의 낱말(#8126): 새 판 있음 「업데이트」 · 받는 중 「받는 중」 · 다시 시작 대기 「다시 시작」. 퍼센트는 낱말이 아니라 줄 끝에 따로 선다
 * (접은 단추에는 퍼센트만 선다).
 */
export function pillWord(state: UpdateState, formatMessage: LocaleService["formatMessage"]): string {
  if (state.kind === "installing") return formatMessage("settings.updates.progressUnknown");
  if (state.kind === "installed") return formatMessage("settings.updates.restartLabel");
  return formatMessage("settings.updates.label");
}

/**
 * 피드가 바뀐 점마다 고를 수 있는 그림의 이름(#8126, `oort_notes.icons`). Lucide의 이름 그대로다. 피드는 밖에서 오는 글이라 여기 있는 이름만 받는다.
 * 이름을 빼면 이미 올린 소식의 그림이 기본 그림으로 돌아간다.
 */
export const CARD_CHANGE_ICONS = [
  "bell",
  "bot",
  "calendar",
  "flag",
  "folder",
  "git-branch",
  "globe",
  "hash",
  "headphones",
  "image",
  "inbox",
  "key-round",
  "languages",
  "list-checks",
  "lock",
  "message-square",
  "mic",
  "monitor",
  "palette",
  "paperclip",
  "pencil",
  "plug",
  "qr-code",
  "search",
  "settings",
  "shield-check",
  "smartphone",
  "smile",
  "square-terminal",
  "user-plus",
  "users",
  "zap",
] as const;
export type CardChangeIcon = (typeof CARD_CHANGE_ICONS)[number];
const KNOWN_ICONS: ReadonlySet<unknown> = new Set(CARD_CHANGE_ICONS);
export const isKnownIcon = (value: unknown): value is CardChangeIcon => KNOWN_ICONS.has(value);

export interface CardChange {
  id: string | number;
  kind: ReleaseNoteItemKind;
  text: string;
  /** 이 줄의 그림. `null`이면 갈래의 기본 그림(새로 생긴 것은 반짝임, 고친 것은 체크)이다. */
  icon: CardChangeIcon | null;
}

function feedLines(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.length > CARD_CHANGE_LINES) return null;
  const lines: string[] = [];
  for (const line of value) {
    if (typeof line !== "string" || [...line].length > CARD_CHANGE_MAX_CHARS) return null;
    const text = line.replace(/\r\n|[\r\n\u0085\u2028\u2029]/gu, " ")
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim();
    if (!text) return null;
    lines.push(text);
  }
  return lines;
}

function feedChanges(value: unknown, locale: string): CardChange[] {
  if (!value || typeof value !== "object" || !("v" in value) || value.v !== 1) return [];
  if (new TextEncoder().encode(JSON.stringify(value)).length > 4096) return [];
  const ko = "ko" in value ? feedLines(value.ko) : undefined;
  const en = "en" in value ? feedLines(value.en) : undefined;
  if (ko === null || en === null) return [];
  const lines = locale === "ko-KR" ? ko ?? en : en;
  // 그림은 꾸밈이다: 칸이 없거나 틀렸어도 글은 그대로 두고 그 줄만 기본 그림으로 선다.
  const icons: readonly unknown[] = "icons" in value && Array.isArray(value.icons) ? value.icons : [];
  return (lines ?? []).map((text, id) => {
    const icon = icons[id];
    return { id, kind: "new", text, icon: isKnownIcon(icon) ? icon : null };
  });
}

/**
 * Only a missing feed field falls back to the bundle for the exact offered version.
 * 다 받은 뒤에도 같은 줄을 돌려준다(#8126): 카드가 받는 중부터 다시 시작까지 같은 높이로 선다.
 */
export function cardChanges(
  notes: readonly ReleaseNote[],
  state: UpdateState,
  locale: string,
  formatMessage: LocaleService["formatMessage"],
): readonly CardChange[] {
  if (state.kind !== "available" && state.kind !== "installing" && state.kind !== "installed") return [];
  if (state.update.oortNotes !== undefined) return feedChanges(state.update.oortNotes, locale);
  const note = findReleaseNote(notes, state.update.version);
  if (!note) return [];
  return desktopCardItems(note).map(item => ({
    id: item.id,
    kind: itemKind(item),
    text: formatMessage(item.title),
    icon: null,
  }));
}

export const RAIL_CARD_GAP = 8;
const RAIL_CARD_SIDE_OFFSET = 8;
/** 카드 폭(접은 메뉴 272)보다 넉넉한 값: 카드가 닿을 수 있는 가로 끝. */
const RAIL_CARD_REACH = 360;

/**
 * 접힌 레일의 카드가 아래쪽에 비워 둘 높이(#5661 수리 2회차 H2): 카드가 닿는 폭 안에 선 입력창 독(`data-composer-shell`) 가운데
 * 가장 높이 선 것의 위 끝보다 8px 위까지만 내려온다. 그래서 저절로 열린 카드가 쓰던 글을 가리지 않는다(대화 아래 귀퉁이는 덮을 수
 * 있다). 오른쪽 스레드 판처럼 카드가 닿지 않는 입력창과, 입력창이 없는 화면은 기본 여백 8px.
 */
export function railCardBottomPadding(pillRight: number, viewportHeight: number, composers: readonly DOMRectReadOnly[]): number {
  const reach = pillRight + RAIL_CARD_SIDE_OFFSET + RAIL_CARD_REACH;
  let top = viewportHeight;
  for (const r of composers) {
    if (r.width <= 0 || r.height <= 0 || r.left >= reach) continue;
    top = Math.min(top, r.top);
  }
  return Math.max(RAIL_CARD_GAP, viewportHeight - top + RAIL_CARD_GAP);
}
