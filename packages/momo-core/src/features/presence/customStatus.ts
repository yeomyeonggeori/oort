import type { PresenceStatus } from "../../lib/api";
import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageService } from "../../i18n/types";

// 문구와 만료 시각 템플릿은 `i18n/catalogs/<언어>/presence.json`에 있다.

// =============================================================================
// Custom member status (ADR-0176 / A-42). Orthogonal to declared presence
// auto/away/dnd. Wire: the same PUT /presence body, per-key patch
// (omit = keep, JSON null = clear). Visibility is a read-edge fact: a reached
// expiry is not drawn, even if a stale roster row still carries the stamp.
// =============================================================================

export const CUSTOM_STATUS_TEXT_MAX = 80;
export const CUSTOM_STATUS_EMOJI_MAX = 32;

/**
 * 추천 상태. `expiry` 는 고르면 만료 칸에 함께 채워지는 기본 기한이다(웹 「상태 설정」).
 * 「시각 고르기」는 날짜를 요구하므로 프리셋 기본값이 될 수 없다.
 * 폰은 이 값을 읽지 않는다 — 폰 StatusPage 는 이모지·글만 채운다.
 */
export const CUSTOM_STATUS_PRESETS = [
  { id: "meeting", labelKey: "presence.statusPreset.meeting", emoji: "📅", expiry: "1h" },
  { id: "commute", labelKey: "presence.statusPreset.commute", emoji: "🚶", expiry: "30m" },
  { id: "sick", labelKey: "presence.statusPreset.sick", emoji: "🤒", expiry: "today" },
  { id: "vacation", labelKey: "presence.statusPreset.vacation", emoji: "🌴", expiry: "none" },
  { id: "wfh", labelKey: "presence.statusPreset.wfh", emoji: "🏠", expiry: "today" },
] as const satisfies readonly {
  id: string;
  labelKey: PlainMessageKey;
  emoji: string;
  expiry: Exclude<StatusExpiryChoice, "custom">;
}[];

export type CustomStatusPresetId = (typeof CUSTOM_STATUS_PRESETS)[number]["id"];

export type StatusExpiryChoice = "none" | "30m" | "1h" | "today" | "custom";

export const STATUS_EXPIRY_OPTIONS: readonly {
  id: StatusExpiryChoice;
  labelKey: PlainMessageKey;
}[] = [
  { id: "none", labelKey: "presence.statusExpiry.none" },
  { id: "30m", labelKey: "presence.statusExpiry.min30" },
  { id: "1h", labelKey: "presence.statusExpiry.hour1" },
  { id: "today", labelKey: "presence.statusExpiry.today" },
  { id: "custom", labelKey: "presence.statusExpiry.custom" },
];

export const CUSTOM_STATUS_DIALOG_TITLE_KEY = "presence.statusDialog.title" satisfies PlainMessageKey;
export const CUSTOM_STATUS_MENU_LABEL_KEY = "presence.statusDialog.menuLabel" satisfies PlainMessageKey;
export const CUSTOM_STATUS_SAVE_LABEL_KEY = "presence.statusDialog.save" satisfies PlainMessageKey;
export const CUSTOM_STATUS_SAVING_LABEL_KEY = "presence.statusDialog.saving" satisfies PlainMessageKey;
export const CUSTOM_STATUS_CLEAR_LABEL_KEY = "presence.statusDialog.clear" satisfies PlainMessageKey;
export const CUSTOM_STATUS_CANCEL_LABEL_KEY = "common.action.cancel" satisfies PlainMessageKey;
export const CUSTOM_STATUS_TEXT_LABEL_KEY = "presence.statusDialog.textLabel" satisfies PlainMessageKey;
export const CUSTOM_STATUS_TEXT_PLACEHOLDER_KEY = "presence.statusDialog.textPlaceholder" satisfies PlainMessageKey;
export const CUSTOM_STATUS_EMOJI_LABEL_KEY = "presence.statusDialog.emojiLabel" satisfies PlainMessageKey;
export const CUSTOM_STATUS_EMOJI_CLEAR_LABEL_KEY = "presence.statusDialog.emojiClear" satisfies PlainMessageKey;
export const CUSTOM_STATUS_EXPIRY_LABEL_KEY = "presence.statusDialog.expiryLabel" satisfies PlainMessageKey;
export const CUSTOM_STATUS_DIALOG_DESCRIPTION_KEY = "presence.statusDialog.description" satisfies PlainMessageKey;

export interface PresenceWrite {
  status: PresenceStatus;
  /**
   * Present = patch. `null` clears. Omitted leaves the stored value.
   * A present key is `string | null` only: `undefined` is not a wire
   * value and must not be read as a clear (design-review #1889 N-1).
   */
  statusEmoji?: string | null;
  statusText?: string | null;
  statusExpiresAtMs?: number | null;
  /**
   * ADR-0124 증보 2: DND expiry (epoch ms), only with `status: "dnd"`.
   * Omitted keeps a running expiry; `null` is open-ended. The server pauses
   * notifications until the same moment — never PUT notification-rules
   * alongside.
   */
  dndUntilMs?: number | null;
}

export interface PresenceSnapshot {
  status: PresenceStatus;
  /** ADR-0124 증보 2: present only while a timed DND is running. */
  dndUntilMs?: number;
  statusEmoji?: string;
  statusText?: string;
  statusExpiresAtMs?: number;
}

export interface VisibleCustomStatus {
  emoji?: string;
  text?: string;
}

export interface CustomStatusFields {
  statusEmoji?: string;
  statusText?: string;
  statusExpiresAtMs?: number;
}

export function clampStatusText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= CUSTOM_STATUS_TEXT_MAX) return trimmed;
  return trimmed.slice(0, CUSTOM_STATUS_TEXT_MAX);
}

export function clampStatusEmoji(raw: string): string {
  const trimmed = raw.trim();
  const scalars = [...trimmed];
  if (scalars.length <= CUSTOM_STATUS_EMOJI_MAX) return trimmed;
  return scalars.slice(0, CUSTOM_STATUS_EMOJI_MAX).join("");
}

function optionalStringForWire(value: string | null): string | null {
  if (value === null) return null;
  const clamped = clampStatusText(value);
  return clamped === "" ? null : clamped;
}

function optionalEmojiForWire(value: string | null): string | null {
  if (value === null) return null;
  const clamped = clampStatusEmoji(value);
  return clamped === "" ? null : clamped;
}

/**
 * PUT JSON body. Keys that are absent on `write` stay absent (keep). Keys that
 * are present, including `null`, are serialized so `JSON.stringify` emits
 * `null` rather than dropping them (clear). `undefined` is omit, not clear.
 */
export function presenceWriteBody(write: PresenceWrite): Record<string, unknown> {
  const body: Record<string, unknown> = { status: write.status };
  if (write.statusEmoji !== undefined) {
    body.statusEmoji = optionalEmojiForWire(write.statusEmoji);
  }
  if (write.statusText !== undefined) {
    body.statusText = optionalStringForWire(write.statusText);
  }
  if (write.statusExpiresAtMs !== undefined) {
    body.statusExpiresAtMs = write.statusExpiresAtMs;
  }
  if (write.dndUntilMs !== undefined) {
    body.dndUntilMs = write.dndUntilMs;
  }
  return body;
}

export function clearCustomStatusWrite(status: PresenceStatus): PresenceWrite {
  return {
    status,
    statusEmoji: null,
    statusText: null,
    statusExpiresAtMs: null,
  };
}

export function visibleCustomStatus(
  row: CustomStatusFields,
  nowMs: number
): VisibleCustomStatus | null {
  if (
    row.statusExpiresAtMs !== undefined &&
    row.statusExpiresAtMs < nowMs
  ) {
    return null;
  }
  const emoji = row.statusEmoji?.trim() ?? "";
  const text = row.statusText?.trim() ?? "";
  if (emoji === "" && text === "") return null;
  const visible: VisibleCustomStatus = {};
  if (emoji !== "") visible.emoji = emoji;
  if (text !== "") visible.text = text;
  return visible;
}

/**
 * Accessible name fragment for a visible custom status.
 *
 * Text is the fact when it is present (emoji stays decorative next to it).
 * An emoji-only status has no other words, so the emoji itself is the name
 * (design-review #1889 M-2).
 */
export function customStatusAccessibleText(
  row: CustomStatusFields,
  nowMs: number
): string | null {
  const visible = visibleCustomStatus(row, nowMs);
  if (!visible) return null;
  if (visible.text) return visible.text;
  return visible.emoji ?? null;
}

export function statusExpiryAtMs(
  id: Exclude<StatusExpiryChoice, "none" | "custom">,
  nowMs: number
): number {
  if (id === "30m") return nowMs + 30 * 60_000;
  if (id === "1h") return nowMs + 60 * 60_000;
  const end = new Date(nowMs);
  end.setHours(23, 59, 59, 999);
  return end.getTime();
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;

export function customExpiryAtMs(date: string, time: string): number | null {
  const dateMatch = DATE_RE.exec(date);
  const timeMatch = TIME_RE.exec(time);
  if (dateMatch === null || timeMatch === null) return null;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59) return null;
  const value = new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
  return Number.isFinite(value) ? value : null;
}

export function localDateInputValue(atMs: number): string {
  const date = new Date(atMs);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function localTimeInputValue(atMs: number): string {
  const date = new Date(atMs);
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${hour}:${minute}`;
}

export function customStatusFailureKey(): PlainMessageKey {
  return "presence.statusDialog.saveFailed";
}

export function customStatusClearFailureKey(): PlainMessageKey {
  return "presence.statusDialog.clearFailed";
}

// ---- 폰 프로필 시트의 상태 글 편집 (#2848) -----------------------------------
//
// 웹 `SetStatusDialog` 의 저장 규칙을 순수 함수로 꺼낸 것이다. 폰은 날짜·시각
// 입력 컨트롤이 없어(새 의존 없이) 「시각 고르기」를 싣지 않는 대신, 저장된
// 만료가 있으면 그것을 **그대로 두는** 선택지 `keep` 을 둔다 — 글만 고친 사람의
// 만료가 저장 한 번에 「지우지 않음」으로 바뀌면 안 된다.

/** 폰에서 고를 수 있는 지우기 선택. `keep` 은 저장된 만료를 건드리지 않는다. */
export type PhoneStatusExpiryChoice =
  | Exclude<StatusExpiryChoice, "custom">
  | "keep";

export interface CustomStatusDraft {
  emoji: string;
  text: string;
  expiry: PhoneStatusExpiryChoice;
}

/**
 * 편집 초안을 PUT 한 번의 쓰기로 바꾼다.
 *
 * - 이모지와 글이 모두 비면 지우기(세 키 모두 JSON null)다.
 * - `keep` 은 `statusExpiresAtMs` 키를 **빼서** 서버의 저장값을 둔다.
 * - `none` 은 null(만료 없음)이다. 선언 상태는 받은 그대로 다시 싣는다 —
 *   PUT 은 `status` 를 요구하고, 글을 고치는 일이 온라인·방해 금지를 바꾸면 안 된다.
 */
export function customStatusDraftWrite(
  draft: CustomStatusDraft,
  declared: PresenceStatus,
  nowMs: number
): PresenceWrite {
  const emoji = clampStatusEmoji(draft.emoji);
  const text = clampStatusText(draft.text);
  if (emoji === "" && text === "") return clearCustomStatusWrite(declared);
  const write: PresenceWrite = {
    status: declared,
    statusEmoji: emoji === "" ? null : emoji,
    statusText: text === "" ? null : text,
  };
  if (draft.expiry === "none") {
    write.statusExpiresAtMs = null;
  } else if (draft.expiry !== "keep") {
    write.statusExpiresAtMs = statusExpiryAtMs(draft.expiry, nowMs);
  }
  return write;
}

/**
 * 만료 시각의 짧은 이름 — 「18:00까지」, 날이 다르면 「9월 28일 18:00까지」.
 * 시안 A 프로필 시트의 두 번째 알약(`집중 모드 · 18:00까지`)이 쓰는 꼴이다.
 * 한국어 24시간·월일 모양을 지키려고 지역 달력 숫자를 떼어 사전 템플릿으로 푼다.
 */
export function statusExpiryShortLabel(
  formatMessage: MessageService["formatMessage"],
  atMs: number,
  nowMs: number
): string {
  const at = new Date(atMs);
  const now = new Date(nowMs);
  const time = localTimeInputValue(atMs);
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) {
    return formatMessage("presence.statusExpiry.untilToday", { time });
  }
  return formatMessage("presence.statusExpiry.untilDate", {
    month: String(at.getMonth() + 1),
    day: String(at.getDate()),
    time,
  });
}
