import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, uuidEq, type Channel, type Message, type ReadState } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import {
  isServerItemUnread,
  type MailboxEntry,
  type MailboxFilter,
} from "../inbox/mailbox";
import { mentionMemberIds } from "../inbox/model";
import {
  parseMentionRenotifyResponse,
  type MentionRenotifyReceipt,
  type ServerInboxItem,
  type ServerMentionRenotify,
} from "../inbox/serverInbox";
import { idKey, memberFor, type Directory } from "../workspace/directory";

export { parseMentionRenotifyResponse, type MentionRenotifyReceipt };

// =============================================================================
// 읽음 여부를 드러내지 않는 멘션 재알림 (ADR-0199 증보 3, A1 #7508 · A2 #7509).
//
// 웹·데스크탑·폰이 같은 자격 기준, 같은 요청 키(멱등성), 같은 수신자 투영 규칙을
// 공유하는 순수 코어 모듈이다.
//
// 보안 불변식:
// - 발신자 경로는 상대의 읽음·음소거·개인 설정·채널 재직 여부를 조회하거나 분기하지 않는다.
// - 읽음·미확인·음소거에서 같은 접수 문구를 보여준다.
// - 계정·공간·서버가 바뀌면 이전 스코프의 요청 키·결과·한도 기록과 오래된 응답을 격리/폐기한다.
// - 수신자 받은편지함 줄은 배지·안 읽음 수에 더하지 않고, 기존 필터·만료·읽음·접근 상실을 따른다.
// =============================================================================

export const RENOTIFY_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const RENOTIFY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const RENOTIFY_MAX_PER_24H = 3;
export const RENOTIFY_WINDOW_MS = 24 * 60 * 60 * 1000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Group mention tokens (matches A1 `mention_renotify.rs` including Korean @all/@everyone forms).
export const GROUP_MENTION_TOKEN_RE = /^(?:channel|here|everyone|all|\uBAA8\uB450|\uC804\uCCB4)$/i;

const BARE_MENTION_RE = /@([^\s@,.!?;:()[\]{}"'`<>]+)/g;
const ANGLE_MENTION_RE = /<@([^>\s]+)>/g;

// ---- 본문 단일 멘션 확인 (A1 server-rust `body_mentions_only_single_target` 대응) ----

function isMentionBoundaryChar(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  if (/\s/.test(ch)) return true;
  return !/[\p{L}\p{N}_]/u.test(ch);
}

function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export function bodyHasOnlySingleTargetMention(
  body: string | undefined,
  target: {
    id: string;
    handle?: string | null;
    displayName: string;
  }
): boolean {
  if (!body || body.trim().length === 0) return false;

  const allowedTokens = new Set<string>();
  const normalizedId = normalizeMentionToken(target.id);
  if (normalizedId !== "") allowedTokens.add(normalizedId);
  if (target.handle) {
    const h = normalizeMentionToken(target.handle);
    if (h !== "") allowedTokens.add(h);
  }
  const dn = normalizeMentionToken(target.displayName);
  if (dn !== "") {
    allowedTokens.add(dn);
    const firstWord = dn.split(/\s+/)[0];
    if (firstWord) allowedTokens.add(firstWord);
  }

  let matchedTarget = 0;

  // 1. Angle-bracket mentions `<@token>`
  for (const match of body.matchAll(ANGLE_MENTION_RE)) {
    const token = normalizeMentionToken(match[1] ?? "");
    if (token === "" || GROUP_MENTION_TOKEN_RE.test(token)) return false;
    if (!allowedTokens.has(token)) return false;
    matchedTarget += 1;
  }

  // Strip `<@...>` before scanning bare `@token` so we do not double-parse.
  const withoutAngle = body.replace(ANGLE_MENTION_RE, " ");
  for (const match of withoutAngle.matchAll(BARE_MENTION_RE)) {
    const start = match.index ?? 0;
    const prev = start > 0 ? withoutAngle[start - 1] : undefined;
    // Skip email addresses like `user@example.com` (letter/digit before `@`).
    if (!isMentionBoundaryChar(prev)) continue;
    const token = normalizeMentionToken(match[1] ?? "");
    if (token === "") continue;
    if (GROUP_MENTION_TOKEN_RE.test(token)) return false;
    if (!allowedTokens.has(token)) return false;
    matchedTarget += 1;
  }

  return matchedTarget >= 1;
}

// ---- R1 자격 판정 (웹·데스크탑·폰 공용 단일 정본) ----

export type MentionRenotifyDisableReason =
  | "edited"
  | "already_requested"
  | "too_early"
  | "too_old"
  | "rate_limited";

export type MentionRenotifyEvaluation =
  | { status: "hidden" }
  | {
      status: "disabled";
      reason: MentionRenotifyDisableReason;
      availableAtMs?: number;
      targetMemberId: string;
      targetLabel: string;
    }
  | {
      status: "available";
      targetMemberId: string;
      targetLabel: string;
    };

export function isRenotifyAgeEligible(
  createdAtMs: number,
  nowMs: number
): "ok" | "too_early" | "too_old" {
  const ageMs = nowMs - createdAtMs;
  if (ageMs < RENOTIFY_MIN_AGE_MS) return "too_early";
  if (ageMs >= RENOTIFY_MAX_AGE_MS) return "too_old";
  return "ok";
}

function uniqueValidMentionUuids(message: Message): string[] {
  const rawIds = mentionMemberIds(message);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawIds) {
    const trimmed = raw.trim();
    if (!UUID_RE.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * 원글 메뉴(웹 ⋯·우클릭 / 폰 길게 누르기 시트)에서 「다시 알리기」 항목의 상태를 정한다.
 *
 * - 글의 성격상 절대 대상이 아닌 경우(남의 글·DM·보관 채널·답글·인용·복수/단체/에이전트/자기 멘션)는 `hidden`.
 * - 글의 성격은 맞으나 고친 글·이미 씀·24시간 전·7일 지남·24시간 3회 한도인 경우 `disabled` + 까닭.
 * - 그 외에는 `available`.
 *
 * 받는 사람의 읽음·음소거·알림 설정·채널 재직 여부는 입력에도 없고 절대 보지 않는다.
 */
export function evaluateMentionRenotify(input: {
  message: Message;
  selfMemberId: string | undefined;
  channelKind: Channel["kind"] | undefined;
  channelArchived?: boolean;
  directory: Directory;
  nowMs: number;
  alreadyRequested?: boolean;
  rateLimitUntilMs?: number | null;
}): MentionRenotifyEvaluation {
  const {
    message,
    selfMemberId,
    channelKind,
    channelArchived,
    directory,
    nowMs,
    alreadyRequested,
    rateLimitUntilMs,
  } = input;

  if (!selfMemberId || !uuidEq(message.authorMemberId, selfMemberId)) {
    return { status: "hidden" };
  }
  if (message.type !== "text") return { status: "hidden" };
  if (message.state === "deleted" || message.state === "failed") {
    return { status: "hidden" };
  }
  if (message.rootId !== undefined) return { status: "hidden" };
  if (message.replyToId !== undefined) return { status: "hidden" };
  if (channelKind !== "public" && channelKind !== "private") {
    return { status: "hidden" };
  }
  if (channelArchived === true) return { status: "hidden" };

  // Check exact single UUID BEFORE filtering humans so human+agent (2 mentions) is rejected.
  const uniqueIds = uniqueValidMentionUuids(message);
  if (uniqueIds.length !== 1) return { status: "hidden" };

  const targetMemberId = uniqueIds[0];
  if (uuidEq(targetMemberId, selfMemberId)) return { status: "hidden" };

  const target = memberFor(directory, targetMemberId);
  if (!target || target.kind !== "human") return { status: "hidden" };

  if (!bodyHasOnlySingleTargetMention(message.body, target)) {
    return { status: "hidden" };
  }

  const targetLabel =
    target.handle && target.handle.trim().length > 0
      ? target.handle.trim()
      : target.displayName.trim();

  if (message.state === "edited" || message.editedAtMs !== undefined) {
    return {
      status: "disabled",
      reason: "edited",
      targetMemberId,
      targetLabel,
    };
  }

  if (alreadyRequested === true) {
    return {
      status: "disabled",
      reason: "already_requested",
      targetMemberId,
      targetLabel,
    };
  }

  const age = isRenotifyAgeEligible(message.createdAtMs, nowMs);
  if (age === "too_early") {
    return {
      status: "disabled",
      reason: "too_early",
      availableAtMs: message.createdAtMs + RENOTIFY_MIN_AGE_MS,
      targetMemberId,
      targetLabel,
    };
  }
  if (age === "too_old") {
    return {
      status: "disabled",
      reason: "too_old",
      targetMemberId,
      targetLabel,
    };
  }

  if (
    rateLimitUntilMs !== undefined &&
    rateLimitUntilMs !== null &&
    rateLimitUntilMs > nowMs
  ) {
    return {
      status: "disabled",
      reason: "rate_limited",
      availableAtMs: rateLimitUntilMs,
      targetMemberId,
      targetLabel,
    };
  }

  return {
    status: "available",
    targetMemberId,
    targetLabel,
  };
}

// ---- 오류 분류 (요청자 한도와 연결 실패만 구분, 수신자 결과 추정 금지) ----

export type MentionRenotifyFailureKind =
  | "rate_limited"
  | "already_requested"
  | "request_id_conflict"
  | "ineligible"
  | "unsupported"
  | "network_error";

export interface MentionRenotifyClassifiedError {
  kind: MentionRenotifyFailureKind;
  retryAtMs?: number;
}

export function isMentionRenotifyUnsupportedError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 405 || error.status === 501) return true;
  return error.status === 404 && error.code !== "message_not_found";
}

export function classifyMentionRenotifyError(
  error: unknown,
  nowMs: number
): MentionRenotifyClassifiedError {
  if (error instanceof NetworkError) {
    return { kind: "network_error" };
  }
  if (error instanceof ApiError) {
    if (error.status === 429 || error.code === "rate_limit_exceeded") {
      const retryAtMs =
        error.retryAfterSeconds !== undefined && error.retryAfterSeconds > 0
          ? nowMs + error.retryAfterSeconds * 1000
          : undefined;
      return {
        kind: "rate_limited",
        ...(retryAtMs !== undefined ? { retryAtMs } : {}),
      };
    }
    if (error.status === 409 && error.code === "already_requested") {
      return { kind: "already_requested" };
    }
    if (error.status === 409 && error.code === "request_id_conflict") {
      return { kind: "request_id_conflict" };
    }
    if (isMentionRenotifyUnsupportedError(error)) {
      return { kind: "unsupported" };
    }
    if (error.status >= 500) {
      return { kind: "network_error" };
    }
    return { kind: "ineligible" };
  }
  return { kind: "network_error" };
}

// ---- 시각 · 문구 포맷 (일곱 언어 공용) ----

export type RenotifyLocale = Pick<
  LocaleService,
  "formatMessage" | "formatTime" | "formatDate" | "formatRelativeTime" | "context"
>;

interface ZonedDay {
  year: number;
  dayNumber: number;
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedDay(epochMs: number, timeZone: string): ZonedDay | null {
  try {
    let formatter = dayFormatters.get(timeZone);
    if (formatter === undefined) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
      });
      if (dayFormatters.size >= 16) dayFormatters.clear();
      dayFormatters.set(timeZone, formatter);
    }
    const parts = formatter.formatToParts(epochMs);
    const part = (type: string) =>
      Number(parts.find((entry) => entry.type === type)?.value);
    const year = part("year");
    const month = part("month");
    const day = part("day");
    if (![year, month, day].every(Number.isFinite)) return null;
    return { year, dayNumber: Date.UTC(year, month - 1, day) / 86_400_000 };
  } catch {
    return null;
  }
}

/** 「오늘 11:05」 · 「내일 09:30」 · 「어제 10:12」 · 「12월 17일 09:30」. */
export function formatRenotifyClockLabel(
  locale: RenotifyLocale,
  atMs: number,
  nowMs: number
): string {
  const time = locale.formatTime(atMs);
  const target = zonedDay(atMs, locale.context.timeZone);
  const today = zonedDay(nowMs, locale.context.timeZone);
  if (target !== null && today !== null) {
    const diffDays = target.dayNumber - today.dayNumber;
    if (diffDays === 0 || diffDays === 1 || diffDays === -1) {
      const day = locale.formatRelativeTime(atMs, nowMs, "day");
      return locale.formatMessage("timeline.renotify.dayTime", { day, time });
    }
  }
  const sameYear = target !== null && today !== null && target.year === today.year;
  const date = locale.formatDate(
    atMs,
    sameYear
      ? { month: "short", day: "numeric" }
      : { year: "numeric", month: "short", day: "numeric" }
  );
  return locale.formatMessage("timeline.renotify.dateTime", { date, time });
}

export interface MentionRenotifyMenuItemState {
  title: string;
  detail: string;
  disabled: boolean;
  warnDetail: boolean;
  alreadyRequested: boolean;
}

export function buildMentionRenotifyMenuItem(
  evaluation: MentionRenotifyEvaluation,
  locale: RenotifyLocale,
  nowMs: number,
  options: { pending?: boolean; unsupported?: boolean } = {}
): MentionRenotifyMenuItemState | null {
  if (evaluation.status === "hidden") return null;
  if (options.unsupported) {
    return {
      title: locale.formatMessage("timeline.renotify.action"),
      detail: locale.formatMessage("timeline.renotify.unsupported"),
      disabled: true,
      warnDetail: false,
      alreadyRequested: false,
    };
  }
  if (options.pending) {
    return {
      title: locale.formatMessage("timeline.renotify.action"),
      detail: locale.formatMessage("timeline.renotify.pending"),
      disabled: true,
      warnDetail: false,
      alreadyRequested: false,
    };
  }
  if (evaluation.status === "available") {
    return {
      title: locale.formatMessage("timeline.renotify.action"),
      detail: locale.formatMessage("timeline.renotify.onceHint", {
        target: evaluation.targetLabel,
      }),
      disabled: false,
      warnDetail: false,
      alreadyRequested: false,
    };
  }

  switch (evaluation.reason) {
    case "already_requested":
      return {
        title: locale.formatMessage("timeline.renotify.alreadyRequestedTitle"),
        detail: locale.formatMessage("timeline.renotify.reasonAlreadyRequested"),
        disabled: true,
        warnDetail: false,
        alreadyRequested: true,
      };
    case "edited":
      return {
        title: locale.formatMessage("timeline.renotify.action"),
        detail: locale.formatMessage("timeline.renotify.reasonEdited"),
        disabled: true,
        warnDetail: true,
        alreadyRequested: false,
      };
    case "too_early":
      return {
        title: locale.formatMessage("timeline.renotify.action"),
        detail: locale.formatMessage("timeline.renotify.reasonTooEarly", {
          time: formatRenotifyClockLabel(
            locale,
            evaluation.availableAtMs ?? nowMs,
            nowMs
          ),
        }),
        disabled: true,
        warnDetail: true,
        alreadyRequested: false,
      };
    case "too_old":
      return {
        title: locale.formatMessage("timeline.renotify.action"),
        detail: locale.formatMessage("timeline.renotify.reasonTooOld"),
        disabled: true,
        warnDetail: true,
        alreadyRequested: false,
      };
    case "rate_limited":
      return {
        title: locale.formatMessage("timeline.renotify.action"),
        detail:
          evaluation.availableAtMs !== undefined
            ? locale.formatMessage("timeline.renotify.reasonRateLimitedAt", {
                time: formatRenotifyClockLabel(
                  locale,
                  evaluation.availableAtMs,
                  nowMs
                ),
              })
            : locale.formatMessage("timeline.renotify.reasonRateLimited"),
        disabled: true,
        warnDetail: true,
        alreadyRequested: false,
      };
  }
}

// ---- R2 요청자 상태 스토어 (계정·공간 격리 + 동일 요청 키 재사용 + 오래된 응답 폐기) ----

export type MentionRenotifyInlinePhase =
  | "pending"
  | "accepted"
  | "rate_limited"
  | "network_error"
  | "already_requested"
  | "ineligible"
  | "unsupported";

export interface MentionRenotifyInlineNotice {
  phase: MentionRenotifyInlinePhase;
  channelId: string;
  retryAtMs?: number;
}

export interface MentionRenotifyScopeState {
  /** (messageId.toLowerCase()) -> reused idempotency key for taps & retries */
  requestKeys: Map<string, string>;
  /** (messageId.toLowerCase()) -> currently visible one-line inline notice */
  inlineNotices: Map<string, MentionRenotifyInlineNotice>;
  /** Message ids known to be already requested in this scope (menu stays "다시 알렸어요") */
  requestedMessageIds: Set<string>;
  /** Epoch ms of accepted requests within the rolling 24h window */
  acceptedTimestampsMs: number[];
  /** Server-reported 429 Retry-After unlock time */
  serverRateLimitUntilMs: number | null;
  /** True once this server answers 405/501/unsupported-404 */
  unsupported: boolean;
}

export function mentionRenotifyScopeKey(input: {
  serverBase: string;
  workspaceId: string;
  memberId: string;
}): string {
  return `${input.serverBase}|${input.workspaceId.toLowerCase()}|${input.memberId.toLowerCase()}`;
}

function emptyScopeState(): MentionRenotifyScopeState {
  return {
    requestKeys: new Map(),
    inlineNotices: new Map(),
    requestedMessageIds: new Set(),
    acceptedTimestampsMs: [],
    serverRateLimitUntilMs: null,
    unsupported: false,
  };
}

export class MentionRenotifyClientStore {
  private activeScope: string | null = null;
  private scopes = new Map<string, MentionRenotifyScopeState>();
  private listeners = new Set<() => void>();
  private version = 0;
  private generation = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /**
   * 계정·공간·서버가 바뀌면 이전 스코프 데이터를 모두 비워 다른 팀원/이전 공간의 상태가
   * 새 세션에 남거나 오래된 응답이 덮어쓰지 못하게 한다(Acceptance #4).
   */
  activateScope(scopeKey: string): void {
    if (this.activeScope === scopeKey) return;
    this.generation += 1;
    this.activeScope = scopeKey;
    for (const existing of [...this.scopes.keys()]) {
      if (existing !== scopeKey) this.scopes.delete(existing);
    }
    if (!this.scopes.has(scopeKey)) {
      this.scopes.set(scopeKey, emptyScopeState());
    }
    this.emit();
  }

  resetAll(): void {
    this.generation += 1;
    this.activeScope = null;
    this.scopes.clear();
    this.emit();
  }

  private stateOf(scopeKey: string): MentionRenotifyScopeState | null {
    if (this.activeScope !== scopeKey) return null;
    return this.scopes.get(scopeKey) ?? null;
  }

  getNotice(scopeKey: string, messageId: string): MentionRenotifyInlineNotice | null {
    const state = this.stateOf(scopeKey);
    if (!state) return null;
    return state.inlineNotices.get(idKey(messageId)) ?? null;
  }

  isAlreadyRequested(scopeKey: string, messageId: string): boolean {
    const state = this.stateOf(scopeKey);
    if (!state) return false;
    return state.requestedMessageIds.has(idKey(messageId));
  }

  isUnsupported(scopeKey: string): boolean {
    return this.stateOf(scopeKey)?.unsupported === true;
  }

  getRateLimitUntilMs(scopeKey: string, nowMs: number): number | null {
    const state = this.stateOf(scopeKey);
    if (!state) return null;
    const cutoff = nowMs - RENOTIFY_WINDOW_MS;
    const recent = state.acceptedTimestampsMs.filter((t) => t > cutoff);
    const localUntil =
      recent.length >= RENOTIFY_MAX_PER_24H
        ? Math.min(...recent) + RENOTIFY_WINDOW_MS
        : null;
    const serverUntil =
      state.serverRateLimitUntilMs !== null && state.serverRateLimitUntilMs > nowMs
        ? state.serverRateLimitUntilMs
        : null;
    if (localUntil === null) return serverUntil;
    if (serverUntil === null) return localUntil;
    return Math.max(localUntil, serverUntil);
  }

  /**
   * 채널을 다시 열 때 내 글 아래 한 줄 확인 문장을 비운다(R2-Q1 가).
   * 이미 요청한 글 기록(`requestedMessageIds`)과 24시간 횟수 기록은 유지해
   * 메뉴가 「다시 알렸어요」(흐림)로 남는다(R2-Q3 가).
   */
  clearChannelInlineNotices(scopeKey: string, channelId: string): void {
    const state = this.stateOf(scopeKey);
    if (!state) return;
    const target = idKey(channelId);
    let changed = false;
    for (const [msgKey, notice] of state.inlineNotices.entries()) {
      if (idKey(notice.channelId) === target && notice.phase !== "pending") {
        state.inlineNotices.delete(msgKey);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /**
   * 요청을 보낸다.
   * - 같은 `(scopeKey, messageId)`가 이미 `pending`이면 중복 요청을 보내지 않고 무시(연속 탭 방어).
   * - 같은 `(scopeKey, messageId)`의 `clientRequestId`를 유지해 연결 끊김 후 재시도에 같은 키를 쓴다.
   * - 응답이 도착했을 때 `activeScope`가 바뀌었으면 오래된 응답을 폐기한다.
   */
  async submit(input: {
    scopeKey: string;
    channelId: string;
    messageId: string;
    createId: () => string;
    send: (clientRequestId: string) => Promise<MentionRenotifyReceipt>;
    now?: () => number;
    offline?: boolean;
  }): Promise<MentionRenotifyInlinePhase | "ignored"> {
    const now = input.now ?? (() => Date.now());
    const state = this.stateOf(input.scopeKey);
    if (!state) return "ignored";
    const startGeneration = this.generation;

    const msgKey = idKey(input.messageId);
    const existingNotice = state.inlineNotices.get(msgKey);
    if (existingNotice?.phase === "pending") {
      return "ignored";
    }
    if (state.requestedMessageIds.has(msgKey)) {
      return "ignored";
    }

    let clientRequestId = state.requestKeys.get(msgKey);
    if (clientRequestId === undefined) {
      clientRequestId = input.createId();
      state.requestKeys.set(msgKey, clientRequestId);
    }

    if (input.offline) {
      state.inlineNotices.set(msgKey, {
        phase: "network_error",
        channelId: input.channelId,
      });
      this.emit();
      return "network_error";
    }

    state.inlineNotices.set(msgKey, {
      phase: "pending",
      channelId: input.channelId,
    });
    this.emit();

    try {
      const receipt = await input.send(clientRequestId);
      // Stale response guard: scope switched (including A -> B -> A) or reset while in flight.
      const current = this.stateOf(input.scopeKey);
      if (!current || current !== state || this.generation !== startGeneration) {
        return "ignored";
      }
      current.requestedMessageIds.add(msgKey);
      current.acceptedTimestampsMs = [
        ...current.acceptedTimestampsMs.filter((t) => t > now() - RENOTIFY_WINDOW_MS),
        receipt.requestedAtMs,
      ];
      current.inlineNotices.set(msgKey, {
        phase: "accepted",
        channelId: input.channelId,
      });
      this.emit();
      return "accepted";
    } catch (error: unknown) {
      const current = this.stateOf(input.scopeKey);
      if (!current || current !== state || this.generation !== startGeneration) {
        return "ignored";
      }
      const classified = classifyMentionRenotifyError(error, now());
      switch (classified.kind) {
        case "rate_limited": {
          if (classified.retryAtMs !== undefined) {
            current.serverRateLimitUntilMs = classified.retryAtMs;
          }
          current.inlineNotices.set(msgKey, {
            phase: "rate_limited",
            channelId: input.channelId,
            ...(classified.retryAtMs !== undefined
              ? { retryAtMs: classified.retryAtMs }
              : {}),
          });
          this.emit();
          return "rate_limited";
        }
        case "already_requested": {
          current.requestedMessageIds.add(msgKey);
          current.inlineNotices.set(msgKey, {
            phase: "already_requested",
            channelId: input.channelId,
          });
          this.emit();
          return "already_requested";
        }
        case "unsupported": {
          current.unsupported = true;
          current.inlineNotices.set(msgKey, {
            phase: "unsupported",
            channelId: input.channelId,
          });
          this.emit();
          return "unsupported";
        }
        case "network_error": {
          // Keep `clientRequestId` in `requestKeys` so retry reuses the exact same key!
          current.inlineNotices.set(msgKey, {
            phase: "network_error",
            channelId: input.channelId,
          });
          this.emit();
          return "network_error";
        }
        case "request_id_conflict":
        case "ineligible": {
          current.inlineNotices.set(msgKey, {
            phase: "ineligible",
            channelId: input.channelId,
          });
          this.emit();
          return "ineligible";
        }
      }
    }
  }
}

export interface MentionRenotifyInlineCopy {
  text: string;
  tone: "neutral" | "warn";
  retryable: boolean;
}

export function buildMentionRenotifyInlineCopy(
  notice: MentionRenotifyInlineNotice,
  locale: RenotifyLocale,
  nowMs: number
): MentionRenotifyInlineCopy {
  switch (notice.phase) {
    case "pending":
      return {
        text: locale.formatMessage("timeline.renotify.pending"),
        tone: "neutral",
        retryable: false,
      };
    case "accepted":
      return {
        text: locale.formatMessage("timeline.renotify.accepted"),
        tone: "neutral",
        retryable: false,
      };
    case "rate_limited":
      return {
        text:
          notice.retryAtMs !== undefined
            ? locale.formatMessage("timeline.renotify.rateLimitedAt", {
                time: formatRenotifyClockLabel(locale, notice.retryAtMs, nowMs),
              })
            : locale.formatMessage("timeline.renotify.rateLimited"),
        tone: "warn",
        retryable: false,
      };
    case "network_error":
      return {
        text: locale.formatMessage("timeline.renotify.networkError"),
        tone: "warn",
        retryable: true,
      };
    case "already_requested":
      return {
        text: locale.formatMessage("timeline.renotify.reasonAlreadyRequested"),
        tone: "neutral",
        retryable: false,
      };
    case "unsupported":
      return {
        text: locale.formatMessage("timeline.renotify.unsupported"),
        tone: "neutral",
        retryable: false,
      };
    case "ineligible":
      return {
        text: locale.formatMessage("timeline.renotify.ineligible"),
        tone: "warn",
        retryable: false,
      };
  }
}

// ---- R3 수신자 받은편지함 투영 (필터 · 만료 · 읽음 · 접근 상실 · 중복 제거) ----

/** 「전체 · 안 읽음 · 멘션」 칩에서만 표시(시안 R3). */
export function isRenotifyVisibleInFilter(
  filter: MailboxFilter | "reminders" | "needs-action" | "mentions" | "agents" | string
): boolean {
  return (
    filter === "all" ||
    filter === "unread" ||
    filter === "mention" ||
    filter === "mentions"
  );
}

export interface VisibleMentionRenotify {
  renotify: ServerMentionRenotify;
  /** 로드된 서버 목록에 원문 멘션 줄이 이미 있으면 연결(없어도 channelId/messageId로 표시·이동 가능). */
  matchedItem: ServerInboxItem | null;
}

export interface RenotifyListExclusion {
  renotify: ServerMentionRenotify;
  /** 채널 접근을 잃은 경우 해당 채널의 캐시된 일반 줄 미리보기도 함께 제외한다. */
  suppressChannel?: boolean;
}

export interface MentionRenotifyVisibilityInput {
  source: "probing" | "server" | "composed";
  renotify: ServerMentionRenotify | null | undefined;
  filter: string;
  nowMs: number;
  items: readonly ServerInboxItem[];
  readStatesByChannel: ReadonlyMap<string, Pick<ReadState, "lastReadSeq">>;
  activeChannelIds: ReadonlySet<string>;
  channelsLoaded: boolean;
  /** 현재 네트워크·서버 연결이 살아 있는가. `false`면 fail-closed 비노출. */
  online?: boolean;
  /**
   * 현재 세션의 최신 받은편지함·채널 접근 확인이 성공했는가.
   * 오프라인·재연결 미갱신·권한 오류·조회 실패 시 `false`로 넘겨 fail-closed 비노출한다.
   */
  accessVerified?: boolean;
  /**
   * 이미 채널 목록에서 빠진 것으로 확인되어 재허용 전까지 유지해야 하는 접근 상실 채널 ID 집합(소문자 `idKey`).
   * 접근 상실 뒤 오프라인·조회 오류·채널 재조회 실패가 겹쳐도 해당 채널의 다른 미리보기가 일반 목록으로 돌아오지 않게 한다.
   */
  confirmedAccessLostChannelIds?: ReadonlySet<string>;
  locallyReadItemIds?: ReadonlySet<string>;
}

export type MentionRenotifyVisibilityResult =
  | {
      status: "visible";
      visible: VisibleMentionRenotify;
      /** 상단 묶음에 표시 중이므로 아래 일반 목록에서 같은 줄을 중복 제거한다. */
      excludeFromList: RenotifyListExclusion;
    }
  | {
      status: "hidden";
      reason:
        | "unsupported_source"
        | "absent"
        | "offline"
        | "access_unverified"
        | "access_lost"
        | "filter"
        | "expired"
        | "read"
        | "deleted";
      visible: null;
      /**
       * 연결 끊김·접근 확인 실패·채널 접근 상실로 숨긴 경우에는 캐시된 재알림 미리보기가
       * 아래 일반 목록으로 떨어지지 않도록 제외 대상을 함께 돌려준다.
       */
      excludeFromList: RenotifyListExclusion | null;
    };

/**
 * 받은편지함 맨 위 「다시 알림」의 노출 여부와 일반 목록 제외 대상을 함께 판정한다(웹·폰 공용).
 *
 * 목록 중복 제거보다 **먼저** 연결 상태·세션 조회 성공·채널 접근 확인을 검사(fail-closed)한다:
 * - 오프라인(`online === false`)
 * - 받은편지함·채널 조회 미확인/실패(`accessVerified === false` 또는 `!channelsLoaded`)
 * - 채널 접근 상실(`!activeChannelIds.has(channelId)`)
 * 위 세 조건에서는 재알림 묶음을 숨기고(`visible: null`), 캐시된 재알림 항목(접근 상실 시 해당 채널 줄 포함)이
 * 일반 목록으로 되돌아와 미리보기가 남지 않도록 `excludeFromList`를 유지한다.
 */
export function evaluateMentionRenotifyVisibility(
  input: MentionRenotifyVisibilityInput
): MentionRenotifyVisibilityResult {
  if (input.source !== "server") {
    return {
      status: "hidden",
      reason: "unsupported_source",
      visible: null,
      excludeFromList: null,
    };
  }
  const { renotify } = input;
  if (!renotify) {
    return {
      status: "hidden",
      reason: "absent",
      visible: null,
      excludeFromList: null,
    };
  }

  const channelKey = idKey(renotify.channelId);
  const accessConfirmedAllowed =
    input.online !== false &&
    input.accessVerified !== false &&
    input.channelsLoaded &&
    input.activeChannelIds.has(channelKey);
  const channelMissingInLoadedList =
    input.channelsLoaded && !input.activeChannelIds.has(channelKey);
  const channelAccessLost =
    channelMissingInLoadedList ||
    (!accessConfirmedAllowed &&
      input.confirmedAccessLostChannelIds?.has(channelKey) === true);

  if (input.online === false) {
    return {
      status: "hidden",
      reason: "offline",
      visible: null,
      excludeFromList: { renotify, suppressChannel: channelAccessLost },
    };
  }

  if (input.accessVerified === false || !input.channelsLoaded) {
    return {
      status: "hidden",
      reason: "access_unverified",
      visible: null,
      excludeFromList: { renotify, suppressChannel: channelAccessLost },
    };
  }

  if (channelAccessLost) {
    return {
      status: "hidden",
      reason: "access_lost",
      visible: null,
      excludeFromList: { renotify, suppressChannel: true },
    };
  }

  if (!isRenotifyVisibleInFilter(input.filter)) {
    return {
      status: "hidden",
      reason: "filter",
      visible: null,
      excludeFromList: null,
    };
  }
  if (renotify.expiresAtMs <= input.nowMs) {
    return {
      status: "hidden",
      reason: "expired",
      visible: null,
      excludeFromList: null,
    };
  }

  const itemKey = idKey(renotify.inboxItemId);
  if (input.locallyReadItemIds?.has(itemKey)) {
    return {
      status: "hidden",
      reason: "read",
      visible: null,
      excludeFromList: null,
    };
  }

  const matchedItem =
    input.items.find(
      (item) =>
        uuidEq(item.id, renotify.inboxItemId) ||
        uuidEq(item.message.id, renotify.messageId)
    ) ?? null;

  const lastReadSeq = input.readStatesByChannel.get(channelKey)?.lastReadSeq;
  if (matchedItem !== null) {
    if (matchedItem.message.deleted) {
      return {
        status: "hidden",
        reason: "deleted",
        visible: null,
        excludeFromList: null,
      };
    }
    if (!isServerItemUnread(matchedItem, lastReadSeq)) {
      return {
        status: "hidden",
        reason: "read",
        visible: null,
        excludeFromList: null,
      };
    }
  }

  const visible: VisibleMentionRenotify = { renotify, matchedItem };
  return {
    status: "visible",
    visible,
    excludeFromList: { renotify, suppressChannel: false },
  };
}

/**
 * 받은편지함 맨 위 「다시 알림」 한 건이 지금 보여야 하는지 판정한다(웹·폰 공용).
 */
export function resolveVisibleMentionRenotify(
  input: MentionRenotifyVisibilityInput
): VisibleMentionRenotify | null {
  return evaluateMentionRenotifyVisibility(input).visible;
}

/**
 * 목록 한 줄(또는 선택 스냅샷)이 현재 재알림 제외 대상·확인된 접근 상실 채널·최신 접근 가능 채널 외 대상에 속하는지 판정한다.
 */
export function isEntryExcludedByRenotify(
  entry: Pick<MailboxEntry, "itemId" | "messageId"> & { channelId?: string },
  exclusion: VisibleMentionRenotify | RenotifyListExclusion | null | undefined,
  suppressedChannelIds?: ReadonlySet<string>,
  accessibleChannelIds?: ReadonlySet<string> | null
): boolean {
  const entryChannelKey =
    entry.channelId !== undefined && entry.channelId !== ""
      ? idKey(entry.channelId)
      : null;
  if (
    entryChannelKey !== null &&
    suppressedChannelIds !== undefined &&
    suppressedChannelIds.has(entryChannelKey)
  ) {
    return true;
  }
  if (
    entryChannelKey !== null &&
    accessibleChannelIds !== undefined &&
    accessibleChannelIds !== null &&
    !accessibleChannelIds.has(entryChannelKey)
  ) {
    return true;
  }
  if (exclusion == null) return false;
  const { renotify } = exclusion;
  const suppressChannel =
    "suppressChannel" in exclusion && exclusion.suppressChannel === true;
  if (entry.itemId !== undefined && uuidEq(entry.itemId, renotify.inboxItemId)) {
    return true;
  }
  if (entry.messageId !== undefined && uuidEq(entry.messageId, renotify.messageId)) {
    return true;
  }
  if (
    suppressChannel &&
    entry.channelId !== undefined &&
    uuidEq(entry.channelId, renotify.channelId)
  ) {
    return true;
  }
  return false;
}

/**
 * 「다시 알림」 묶음이 위에 서 있는 동안(중복 제거) 또는 연결 끊김·권한 확인 실패·채널 접근 상실로
 * 재알림을 숨긴 동안(미리보기 비노출), 아래 일반 목록에서 해당 멘션 줄(및 접근 상실 채널 줄)을 제외한다.
 * 페이지를 더 불러(`fetchMore`) 나중에 내려온 줄에도 그대로 적용된다.
 */
export function excludeRenotifiedEntry<
  T extends Pick<MailboxEntry, "itemId" | "messageId"> & { channelId?: string },
>(
  entries: readonly T[],
  exclusion: VisibleMentionRenotify | RenotifyListExclusion | null,
  suppressedChannelIds?: ReadonlySet<string>
): T[] {
  if (
    exclusion === null &&
    (suppressedChannelIds === undefined || suppressedChannelIds.size === 0)
  ) {
    return [...entries];
  }
  return entries.filter(
    (entry) => !isEntryExcludedByRenotify(entry, exclusion, suppressedChannelIds)
  );
}

export const RENOTIFY_MISSING_NOTICE_KEY =
  "timeline.renotify.missingMessage" satisfies PlainMessageKey;
