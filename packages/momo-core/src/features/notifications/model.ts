import { isProjectNews } from "../projects/news";
import { uuidEq, type Message, type WorkSession } from "../../lib/api";
import { INVITE_MARK_KEY, inviteCodesIn, maskInvites } from "../../lib/inviteMask";
import { maskOortEnvelopes } from "../../lib/oortEnvelope";
import { payloadToMessage, type MessageNewEvent } from "../../lib/realtimeEvents";
import { attachmentPreviewLine } from "../attachments/model";
import { mentionsMember } from "../inbox/model";
import { agentCardModel, type ApprovalTitleKey } from "../timeline/agentCardModel";
import { approvalCardTitle } from "../timeline/agentInitiative";
import { parseWorkSessionEvent } from "../work/workSessionModel";
import { isSilentSignalSeverity, parseSignalMessage } from "../timeline/signal";

// =============================================================================
// Desktop notification decision (MOMO-607, ADR-0133 P2). Pure: no DOM, no Tauri,
// no React — every suppression rule below is asserted in model.test.ts instead
// of by watching a notification centre.
//
// The bridge that shows the banner is `src/lib/tauri.ts` (MOMO-603/766); this
// module owns the only question that bridge does not answer: **should anything
// be shown at all**. The default answer is no. A notification interrupts, so it
// has to earn the interruption:
//
//   - only on a surface that can raise OS notifications: the desktop shell, or
//     a browser tab whose user opted in and was granted permission (#3340). The
//     rules below are the same for both; only the gate differs;
//   - only for the events that are addressed to a person — a mention the
//     SERVER recorded, an approval request waiting on a human decision, (#4890)
//     a new reply from someone else in a thread the SERVER says this member
//     follows, and (#5595) a permission request from a work session on this
//     member's own Mac, to that session's owner only. The follow and the session
//     answers are handed in (`isFollowingThread`, `workSession`); this module
//     never infers a thread or an owner from who wrote in it;
//   - never when the window already has focus (zero-noise: the message is on
//     screen, or one keystroke away);
//   - never twice for the same message, never for one's own writing, never for
//     a channel the server says is muted, and never for a burst replayed by a
//     reconnect long after the fact;
//   - never while the member's own 알림 일시 중지 is on (#4197). The phone push
//     stops for it on the server (ADR-0124 증보 2, `judge_targets`), so a banner
//     that kept coming would make 「알림도 함께 멈춰요」 untrue on a surface that
//     decides for itself. The pause is the SERVER's value, handed in as
//     `paused`; this module never compares its expiry with a clock (see there).
//
// The copy is deliberately thin: sender as the title, one truncated line as the
// body. Code and secret-shaped tokens are replaced rather than forwarded — a
// notification is rendered by the OS, is retained by the notification centre,
// and is visible to anyone glancing at the screen.
// =============================================================================

/**
 * `dm` (#3339): a message in a direct conversation (including a consented group DM) that does not mention
 * you. Off by default on this device (`preference.ts`): a DM is the noisiest
 * thing a person can do to a teammate, so the person opts in.
 *
 * `thread-reply` (#4890, ADR-0206 증보 1): a new reply from someone else in a thread this member follows.
 * On by default; 「그만 따라가기」 is the per-thread off switch and the server's answer for that thread decides.
 */
export type NotifyKind = "mention" | "approval" | "dm" | "thread-reply";

/** Why nothing was shown. Every value is a rule someone can argue with. */
export type NotifySkip =
  /** No OS-notification surface: neither the desktop shell nor a granted, opted-in tab. */
  | "browser"
  /** Ordinary channel traffic — not addressed to this member. */
  | "not-notifiable"
  /** An edit is not news; the original already had its chance. */
  | "edited"
  /** One's own message, echoed back by the rail. */
  | "self"
  /** The server's per-member mute for this channel. */
  | "muted"
  /** The member's own 알림 일시 중지 is on — nothing becomes a banner, mentions and approvals included (#4197). */
  | "paused"
  /** momo is the window in front — showing a banner would be noise. */
  | "focused"
  /** Already announced this run. */
  | "duplicate"
  /** Replayed by a reconnect, not live. */
  | "stale"
  /** This device turned this kind off. */
  | "kind-disabled"
  /** A thread reply, and the server says this member does not follow that thread (#4890). */
  | "not-followed"
  /**
   * A thread reply that would otherwise show, whose follow state the server has not told this device yet (#4890).
   * The caller asks the server about that one thread and decides again with the answer; nothing is shown on a guess.
   */
  | "follow-unknown"
  /** A work-session permission request (#5595) for a session this member does not own: only its owner decides (ADR-0188 D3·D5). */
  | "not-owner"
  /**
   * A work-session permission request that would otherwise show, for a session this device has not read yet (#5595).
   * The caller reads the server's session ledger once and decides again; nothing is shown on a guess.
   */
  | "owner-unknown";

export interface DesktopNotification {
  kind: NotifyKind;
  messageId: string;
  channelId: string;
  /** Sender. The one thing that decides whether this is worth turning around for. */
  title: string;
  /** One line, truncated, code and secrets removed. Absent when there is none. */
  body?: string;
  /**
   * Set only for a work-session permission request (#5595): the session whose approval card the banner opens.
   * The card lives in that session's agent pane, not in the channel, so the caller routes by this id.
   */
  workSessionId?: string;
  /**
   * The name a grouped banner lists for this one, when the title is a kind word rather than a name (#5595: the
   * session's name under the title 「응답 필요」). Absent means the title is the name.
   */
  summaryLabel?: string;
  /**
   * The OS banner family this one is grouped with, when it is not its kind's own (#5595: a work permission request is
   * the same moment as the local pane's 「응답 필요」 banner — the agent waits for 허락 on this Mac — so they share one
   * group and one grouped title, 「응답 필요 N건」). Absent means the kind's own group.
   */
  bannerGroup?: "waiting";
}

export type NotifyDecision =
  | { show: true; notification: DesktopNotification }
  | { show: false; skip: NotifySkip };

// ---- copy ------------------------------------------------------------------

/** Dictionary copy a banner can show in the caller's current language. */
export type NotifyCopyKey =
  | "workItems.news.fallback"
  | "notifications.banner.code"
  | "notifications.banner.secret"
  | "notifications.banner.approvalTitle"
  | "attachments.preview.photos"
  | "attachments.preview.files"
  | "attachments.preview.photosAndFiles"
  | typeof INVITE_MARK_KEY
  | ApprovalTitleKey;
export type NotifyFormat = (
  key: NotifyCopyKey,
  values?: { actor: string } | { count: number } | { photos: string; files: string }
) => string;

/** Body budget. Longer than a macOS banner renders anyway. */
export const BODY_MAX = 80;

/** 뒤에 온 값을 통째로 가린다. 다른 꼴이 값의 일부만 먼저 가리면 나머지가 남으므로 가장 먼저 본다. */
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi;

/**
 * Token shapes that are secrets wherever they appear. The list is short and
 * literal on purpose: a greedy "looks random" heuristic would redact Korean
 * prose, ids and URLs, and a notification that says 비공개 값 where the message
 * said something ordinary is its own kind of lie.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/g, // JWT
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
];

const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;

/**
 * A message body as one safe line.
 *
 * A fenced block is removed and the prose around it is what gets shown — a
 * banner cannot render code legibly, and a pasted snippet is the likeliest
 * place for a credential to be sitting. A message that is *only* code says so
 * ("코드") rather than going out with no body at all. Everything after the first
 * line is dropped for the same reason the line is truncated: the notification
 * is a pointer to the message, not a copy of it.
 */
export function notificationBody(raw: string | undefined, formatMessage: NotifyFormat): string | undefined {
  if (raw === undefined) return undefined;
  // 초대 코드는 코드 조각을 걷기 전의 글에서 모은다: 링크만 백틱 안에 있고 같은 코드가 밖에 또 적힌 글에서도 남지 않게.
  const invites = inviteCodesIn(raw);
  let text = raw.replace(FENCED_CODE, "\n").replace(INLINE_CODE, ` ${formatMessage("notifications.banner.code")} `);
  const hadCode = text !== raw;
  const secret = formatMessage("notifications.banner.secret");
  // oort가 내는 자격(에이전트 초대 코드도)은 줄이기 전에 통째로 가린다. 80자로 자르면 앞부분이 배너에 남는다(ADR-0162 「가리는 자리」).
  // 이 문장은 서버가 가리지 않은 실시간 글에서 만든다. 그래서 서버의 가리개와 같은 규칙으로 초대도 여기서 가린다(ADR-0243 D12):
  // 앱이 초대로 읽는 모양은 모두 「[초대 링크]」, 백분율로 바꿔 쓴 자격은 「비공개 값」이다.
  text = maskInvites(
    maskOortEnvelopes(text.replace(BEARER, secret), secret).text,
    (kind) => (kind === "invite" ? formatMessage(INVITE_MARK_KEY) : secret),
    invites
  );
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, secret);
  }
  const line = text
    .split("\n")
    .map((candidate) => candidate.replace(/\s+/g, " ").trim())
    .find((candidate) => candidate.length > 0);
  if (line === undefined || line === "") return hadCode ? formatMessage("notifications.banner.code") : undefined;
  if (line.length <= BODY_MAX) return line;
  return `${line.slice(0, BODY_MAX - 1).trimEnd()}…`;
}

// ---- classification --------------------------------------------------------

/**
 * What this message is, to this member. `null` is the overwhelmingly common
 * answer and means "ordinary traffic".
 *
 * Mentions are the SERVER's decision, read back from `props.mention_member_ids`
 * (P7 / inbox model) — the client never re-parses a body looking for its own
 * name, because handles change and the recorded decision does not.
 *
 * An approval request counts while the ledger still says `pending`: that is the
 * agent-card `awaiting-approval` state, and it is the one row in the product
 * that is actively waiting on a human.
 */
export function notifiableKind(
  message: Message,
  selfMemberId: string,
  isDirect = false
): NotifyKind | null {
  if (message.state === "deleted") return null;
  if (message.type === "approval_request") {
    const card = agentCardModel(message);
    if (card?.kind === "approval" && card.status === "pending") return "approval";
  }
  if (mentionsMember(message, selfMemberId)) return "mention";
  // A DM that mentions you is a mention (the louder, default-on kind).
  // Only a person-readable text row: a join/system line or a tool call is not a DM.
  if (isDirect && message.type === "text") return "dm";
  return null;
}

/**
 * Could this be a 「참여한 스레드의 새 답글」 (#4890)? Only the **shape** is decided here: a person-readable text
 * reply (`rootId` set) outside a DM. Whether this member follows that thread is the SERVER's answer and is read
 * last in `notifyDecision`; a mention, a reply that quotes you, and the author's own writing are settled before it.
 *
 * A DM is out: every DM message already has its own kind, and the server refuses to follow a DM thread
 * (`thread_follow_not_applicable`).
 */
export function isThreadReplyCandidate(message: Message, isDirect = false): boolean {
  return (
    !isDirect &&
    message.type === "text" &&
    message.state !== "deleted" &&
    message.rootId !== undefined
  );
}

// ---- work-session permission request (#5595, ADR-0188 D5·D8) ---------------

/**
 * A permission request from a Claude Code·Codex session on a member's Mac, as the server records it: a System line in
 * the session thread (`work_sessions.rs` `validated_acp_event`: `props.kind = work_session_event`,
 * `event_type = approval.requested`). The phone push picks the same line by the same shape (`momo-push` `judgment.rs`,
 * arm `work_permission`): a System row, the request id (`event_id`), the session id (`event.work_session_id`), and at
 * least one decidable option (`allow_once`·`reject_once`, the only kinds the bridge records). Only ids and option
 * **kinds** are read — never the preview, the tool title or the option names (D5: notifications carry ids; the
 * preview is the owner's to read in the app).
 */
export interface WorkPermissionRequest {
  sessionId: string;
  requestEventId: string;
}

export function workPermissionRequestOf(message: Message): WorkPermissionRequest | null {
  if (message.type !== "system" || message.state === "deleted") return null;
  const event = parseWorkSessionEvent(message);
  if (event === null || event.type !== "approval.requested") return null;
  const options = Array.isArray(event.payload.options) ? event.payload.options : [];
  const decidable = options.some((option: unknown) => {
    if (typeof option !== "object" || option === null) return false;
    const kind = (option as Record<string, unknown>).kind;
    return kind === "allow_once" || kind === "reject_once";
  });
  return decidable ? { sessionId: event.sessionId, requestEventId: event.eventId } : null;
}

// ---- decision --------------------------------------------------------------

/**
 * How far behind the server clock an event may be and still count as news.
 *
 * A recoverable subscription replays everything missed while the machine was
 * asleep, and the window is by definition unfocused when it wakes: without this
 * the first reconnect of the morning would fire one banner per missed mention.
 * Both sides of the comparison are wall clocks (`hlc_ts` is the server's
 * `Date().timeIntervalSince1970 * 1000`), so this trades a clock-skew tolerance
 * for a bounded burst — and the missed mentions are all still in the inbox,
 * which is where a backlog belongs.
 */
export const MAX_AGE_MS = 120_000;

/**
 * Is a browser tab in front of the person? Both halves are needed: a tab can be
 * `visible` while another window has focus (split screen), and `hasFocus` alone
 * misses a hidden tab (#3340). Only a visible AND focused tab counts as front.
 */
export function windowIsFront(
  visibilityState: string | undefined,
  hasFocus: boolean
): boolean {
  return visibilityState === "visible" && hasFocus;
}

export interface NotifyContext {
  /**
   * This surface can raise OS notifications: the Tauri shell, or a browser tab
   * with Notification permission granted by an explicit click (#3340). False =
   * the whole feature is off. (Name kept for the desktop callers.)
   */
  isDesktop: boolean;
  /** The momo window is in front right now (see `windowIsFront` for a tab). */
  windowFocused: boolean;
  /**
   * Is this channel what the window is showing right now? A banner is
   * suppressed only when the window is focused AND the target is on screen
   * (#3339): a focused window looking at another channel still gets one.
   * Absent means "assume visible", the stricter pre-#3339 rule (any focus
   * suppresses).
   */
  isTargetVisible?: (channelId: string) => boolean;
  /** Is this channel a one-to-one DM? Absent means no channel is. */
  isDirect?: (channelId: string) => boolean;
  selfMemberId: string;
  /**
   * 이 멤버의 **알림 일시 중지**(서버 `notification_rule.dnd`)가 켜져 있다 (#4197). 켜져 있으면
   * 멘션·승인·DM 어느 것도 OS 배너가 되지 않는다: 폰 푸시는 같은 규칙으로 서버에서 멈추는데(ADR-0124
   * 증보 2, ADR-0204 D2) 배너만 계속 오면 「알림도 함께 멈춰요」가 이 기기에서만 거짓이 된다.
   * 채널 음소거·종류 스위치보다 위다(ADR-0124 D5: 일시 중지 > 채널 mute > 사유).
   *
   * **기한(`dndUntilMs`)을 여기서 시계와 비교하지 않는다.** 만료는 서버가 판정하고(증보 2 D7, 읽기도
   * 유효 값을 준다) 클라이언트는 기한이 지나면 규칙을 **다시 읽을** 뿐이다(ADR-0204 D3). 그러니 이 값은
   * 서버가 마지막으로 답한 `dnd` 그대로다. 못 읽었으면 비운다 — 읽지 못한 규칙으로 배너를 막지 않는다.
   * 배지·인박스는 이 입력과 무관하다(별개 원장, ADR-0124 D2).
   */
  paused?: boolean;
  /**
   * Does this member follow this thread (#4890)? **Only what the server told this device**: `ThreadRepliesPage.following`
   * and the answer of `PUT`/`DELETE …/follow` (`threadFollowStore`), never a guess from who wrote in it. `undefined` =
   * the server has not said (or the answer is too old): the decision then ends in `follow-unknown` and the caller asks
   * the server about that one thread. Absent means this surface has no follow answer, so a thread reply is ordinary
   * traffic and never a banner.
   */
  isFollowingThread?: (rootId: string) => boolean | undefined;
  /**
   * The work session a permission request belongs to (#5595), **as the server's session ledger says it**
   * (`GET …/work-sessions`): its owner, state and name. `undefined` = this device has not read that session yet: the
   * decision then ends in `owner-unknown` and the caller reads the ledger once and decides again. Absent means this
   * surface cannot open the approval card (a browser tab: allowing is the app's, ADR-0146 D-4), so a work permission
   * request is ordinary traffic there and never a banner.
   */
  workSession?: (sessionId: string) => Pick<WorkSession, "memberId" | "status" | "label"> | undefined;
  /**
   * Is this session's approval card on screen right now (its agent pane is open in this window, #5595)? Absent means
   * no. The channel being on screen proves nothing here: the request is a System line in the session thread and its
   * card lives in the pane.
   */
  isWorkSessionVisible?: (sessionId: string) => boolean;
  /**
   * The title of a work permission banner: the dictionary's `desktop.notify.workPermissionTitle` (「응답 필요」, the
   * word the local pane banner already uses for the same moment, `paneStatus.attentionCopy`). Read by the caller in
   * the current language like `inviteLinkSentence`. Absent means the session's name is the title.
   */
  workPermissionTitle?: () => string;
  /**
   * The body of a work permission banner for one session name: the dictionary's `desktop.notify.workPermission`
   * (「<세션 이름>: 맥에서 실행 허락을 기다려요」, the card's verb 허락 and the local pane banner's form). The message
   * body is the server's English (`Approval requested`) and is never shown.
   */
  workPermissionSentence?: (session: string) => string;
  /**
   * Is this thread what the window shows right now (its panel is open on this root)? A reply is **not** in the
   * visible main timeline, so for a thread reply the channel being on screen proves nothing (`isTargetVisible` is
   * the channel-level question and does not apply). Absent means "assume visible", like `isTargetVisible`.
   */
  isThreadVisible?: (rootId: string) => boolean;
  /** Server per-member mute for a channel (Channel.muted). */
  isMuted: (channelId: string) => boolean;
  /** Message ids already announced this run. */
  isAnnounced: (messageId: string) => boolean;
  /** Sender as a display token: `@handle` for agents, the name for people. */
  actorFor: (memberId: string) => string;
  /**
   * 도우미 초대 링크 메시지(#5025)의 알림이 서버의 `props.preview` 를 못 쓸 때(없음·빔·링크 모양) 말하는
   * **링크 없는 고정 문장**. 문구 사전의 것(`notifications.inviteLink.fallback`)을 호출자가 지금 언어로 읽어 준다:
   * 이 모듈은 사전도 언어도 모른다. 함수인 이유는 그런 메시지가 올 때만 읽기 위해서다.
   */
  inviteLinkSentence: () => string;
  /** The banner's own words (`NotifyCopyKey`), read by the caller in the current language like `inviteLinkSentence`. */
  formatMessage: NotifyFormat;
  nowMs: number;
  maxAgeMs?: number;
  /**
   * Device-local kind mute. Absent means every notifiable kind is on.
   * The web layer reads `momo.web.notifications.v1` and passes that here.
   */
  kindEnabled?: (kind: NotifyKind) => boolean;
}

/**
 * The whole rule, in the order the rules matter. The reasons are returned
 * rather than logged so the tests read as the product statement.
 */
export function notifyDecision(
  event: MessageNewEvent,
  context: NotifyContext
): NotifyDecision {
  if (!context.isDesktop) return { show: false, skip: "browser" };
  if (event.type !== "message.new") return { show: false, skip: "edited" };

  const message = payloadToMessage(event.payload);
  // ADR-0235 D3 · D5 (#7468): 알림(info/notice) 신호는 무음이며 원문 메타는 푸시·배너에 싣지 않는다.
  const signal = parseSignalMessage(message);
  if (signal !== null && isSilentSignalSeverity(signal.severity)) {
    return { show: false, skip: "not-notifiable" };
  }
  // 맥 작업 세션의 권한 요청(#5595): 세션 원장을 줄 수 있는 표면에서만 승인 갈래다(카드를 열 수 있는 곳).
  const work = context.workSession === undefined ? null : workPermissionRequestOf(message);
  if (work !== null) return workPermissionDecision(message, work, context);
  const isDirect = context.isDirect?.(message.channelId) ?? false;
  let kind = notifiableKind(message, context.selfMemberId, isDirect);
  // 스레드 답글 갈래(#4890): 멘션·승인·DM이 아닌 스레드 답글만 후보다. 따라가는지는 맨 끝에서 읽는다.
  const threadRootId =
    kind === null && context.isFollowingThread !== undefined && isThreadReplyCandidate(message, isDirect)
      ? message.rootId
      : undefined;
  if (threadRootId !== undefined) kind = "thread-reply";
  if (kind === null) return { show: false, skip: "not-notifiable" };
  if (uuidEq(message.authorMemberId, context.selfMemberId)) {
    return { show: false, skip: "self" };
  }
  // 일시 중지는 채널 음소거·종류 스위치보다 위다(ADR-0124 D5).
  if (context.paused) return { show: false, skip: "paused" };
  if (context.isMuted(message.channelId)) return { show: false, skip: "muted" };
  if (context.kindEnabled && !context.kindEnabled(kind)) {
    return { show: false, skip: "kind-disabled" };
  }

  const maxAgeMs = context.maxAgeMs ?? MAX_AGE_MS;
  // hlc_ts of 0 means the server did not stamp one; a live frame is the honest
  // reading of that, so an unstamped event is not treated as a replay.
  if (message.hlcTs > 0 && context.nowMs - message.hlcTs > maxAgeMs) {
    return { show: false, skip: "stale" };
  }
  if (context.isAnnounced(message.id)) return { show: false, skip: "duplicate" };
  if (context.windowFocused && onScreen(message, threadRootId, context)) {
    return { show: false, skip: "focused" };
  }
  // 스레드 답글은 여기까지 다른 이유로 걸러지지 않았을 때만 서버에 묻는다(`follow-unknown`): 묻는 값이 한 건의 요청이라
  // 걸러질 글에 쓰지 않는다. 서버가 따라간다고 말한 스레드만 배너가 된다.
  if (threadRootId !== undefined) {
    const following = context.isFollowingThread?.(threadRootId);
    if (following === undefined) return { show: false, skip: "follow-unknown" };
    if (!following) return { show: false, skip: "not-followed" };
  }

  const notification: DesktopNotification = {
    kind,
    messageId: message.id,
    channelId: message.channelId,
    title: context.actorFor(message.authorMemberId),
  };
  // 「무엇이 일어났나 + 어디서」 순서(#3339 시안): 승인은 종류 이름이 먼저다.
  if (kind === "approval") {
    notification.title = context.formatMessage("notifications.banner.approvalTitle", { actor: notification.title });
  }
  const body =
    notificationBody(notificationSource(message, kind, context), context.formatMessage) ??
    // 글 없이 사진·파일만 보낸 DM·멘션(#4294): 제목만 있는 배너가 되지 않게 개수로 말한다.
    // 본문이 있으면 본문이 이긴다(위 식이 이미 답했다). 승인 카드에는 첨부가 없다.
    (kind === "approval"
      ? undefined
      : (attachmentPreviewLine(context.formatMessage, message.attachments) ?? undefined));
  if (body !== undefined) notification.body = body;
  return { show: true, notification };
}

/**
 * The decision for a work-session permission request (#5595). Same rules as any approval — pause, mute, this device's
 * `approval` switch, replay, duplicate — with three differences, each from the server's own push judgment
 * (`judgment.rs` `work_permission`):
 *
 * - **No self exemption.** The session speaks as its owner unless a personal agent was called, so the line's author
 *   is very often the one person it is for. Skipping 「one's own message」 here would silence exactly the decider.
 * - **The owner, and nobody else.** The line is broadcast to the whole channel, but only the session's owner decides
 *   (ADR-0188 D3) and a non-owner sees the request nowhere (D5). The owner is the ledger's, never the author's (an
 *   alias is not its owner). Asked last, so a line filtered for another reason never costs a read.
 * - **On screen means the card.** A focused window suppresses the banner only while that session's pane is open.
 *
 * Copy (design-review M-1): the local pane banner's form for the same moment — title 「응답 필요」, body
 * 「<세션 이름>: 맥에서 실행 허락을 기다려요」, with the card's verb (허락). The session's name is the owner's own words
 * (the speaker's name when it has none). Nothing from the request itself.
 */
function workPermissionDecision(
  message: Message,
  work: WorkPermissionRequest,
  context: NotifyContext
): NotifyDecision {
  if (context.paused) return { show: false, skip: "paused" };
  if (context.isMuted(message.channelId)) return { show: false, skip: "muted" };
  if (context.kindEnabled && !context.kindEnabled("approval")) {
    return { show: false, skip: "kind-disabled" };
  }
  const maxAgeMs = context.maxAgeMs ?? MAX_AGE_MS;
  if (message.hlcTs > 0 && context.nowMs - message.hlcTs > maxAgeMs) {
    return { show: false, skip: "stale" };
  }
  if (context.isAnnounced(message.id)) return { show: false, skip: "duplicate" };
  if (context.windowFocused && (context.isWorkSessionVisible?.(work.sessionId) ?? false)) {
    return { show: false, skip: "focused" };
  }
  const session = context.workSession?.(work.sessionId);
  if (session === undefined) return { show: false, skip: "owner-unknown" };
  if (!uuidEq(session.memberId, context.selfMemberId)) return { show: false, skip: "not-owner" };
  // 끝난 세션의 요청은 이미 취소됐다(D5: 종료·revoke 때 대기 중인 승인은 취소된다).
  if (session.status !== "running" && session.status !== "idle") {
    return { show: false, skip: "not-notifiable" };
  }
  const label = session.label.trim();
  const subject = label === "" ? context.actorFor(message.authorMemberId) : label;
  const title = context.workPermissionTitle?.() ?? "";
  const notification: DesktopNotification = {
    kind: "approval",
    messageId: message.id,
    channelId: message.channelId,
    title: title === "" ? subject : title,
    workSessionId: work.sessionId,
    summaryLabel: subject,
    bannerGroup: "waiting",
  };
  const body = context.workPermissionSentence?.(subject);
  if (body !== undefined && body !== "") notification.body = notificationBody(body, context.formatMessage) ?? body;
  return { show: true, notification };
}

// ---- 도우미 초대 링크 메시지 (#5025, ADR-0201 증보 v3 B4-2) -----------------------

/**
 * 서버가 도우미의 초대 링크 메시지에 붙이는 `props.kind`(#4965, 서버 `momo-messaging`의
 * `invite_link::PROPS_KIND`와 같은 낱말). 폰 알림 확장(Swift `PushInviteLinkCopy.kind`)이 같은 낱말을
 * 읽는다 — 폰 시험이 둘을 맞댄다.
 */
export const INVITE_LINK_KIND = "team_ai_invite_link";

/**
 * 링크의 모양: 서버의 `…/join?code=…`(퍼센트 인코딩한 것도)이거나 `://`가 든 어떤 주소.
 * 서버가 `preview`에 링크를 실을 일은 없다(닫힌 객체). 이 모양 검사는 그 계약이 어긋난 날에도 알림 문장에
 * 링크가 0이게 하는 마지막 걸음쇠다: 모양이면 `preview`를 버리고 고정 문장으로 말한다.
 * Swift `PushInviteLinkCopy.carriesLink`가 같은 세 조각을 센다.
 */
const INVITE_LINK_SHAPE = /join\?code=|join%3fcode%3d|:\/\//i;

/**
 * 도우미의 초대 링크 메시지가 알림에서 말하는 한 문장.
 *
 * 그 메시지의 본문은 「문장 + 링크」다. 알림은 본문 어디도 읽지 않는다 — 배너와 잠금 화면은 같은 방의 눈에
 * 닿는 자리라서 링크는 대화 안에서만 보여야 한다(ADR-0201 증보 v3 B4-2: 푸시 미리보기에는 링크를 싣지
 * 않는다). 서버가 링크 없이 써 준 `props.preview`가 알림 문장이고, 없거나 비었거나 링크 모양이면 호출자가
 * 사전에서 읽어 준 고정 문장이다. 이 함수는 표지가 있는 메시지에만 문장을 낸다(`undefined`면 평범한 메시지).
 */
export function inviteLinkNotificationText(
  props: Message["props"],
  fallback: () => string
): string | undefined {
  if (props?.kind !== INVITE_LINK_KIND) return undefined;
  const preview = typeof props.preview === "string" ? props.preview.trim() : "";
  return preview !== "" && !INVITE_LINK_SHAPE.test(preview) ? preview : fallback();
}

/**
 * 알림 본문이 읽을 글: 도우미 초대 링크 메시지는 그 문장, 승인 카드는 카드 제목, 나머지는 본문이다.
 * 표지가 가장 먼저다 — 본문은 링크를 품은 글이라 어떤 갈래도 그것을 먼저 읽으면 안 된다.
 */
function notificationSource(
  message: Message,
  kind: NotifyKind,
  context: Pick<NotifyContext, "inviteLinkSentence" | "formatMessage">
): string | undefined {
  if (isProjectNews(message)) return context.formatMessage("workItems.news.fallback");
  return (
    inviteLinkNotificationText(message.props, context.inviteLinkSentence) ??
    approvalTitle(message, kind, context.formatMessage) ??
    message.body
  );
}

/**
 * 이 메시지가 지금 화면에 있는가 — 배너가 소음이 되는 때. 일반 메시지는 **채널**이 화면에 있으면 있다(#3339). 스레드 답글은
 * 본류 목록의 줄이 아니므로 **그 스레드 패널이 열려 있어야** 보인다(`isThreadVisible`). 옛날에 「대화에도 보내기」(#4887)로 보낸
 * 답글도 마찬가지다: 2026-11-05부터 화면은 그 답글을 스레드에만 그리므로, 채널이 화면에 있어도 본 것이 아니다.
 */
function onScreen(
  message: Message,
  threadRootId: string | undefined,
  context: NotifyContext
): boolean {
  if (threadRootId === undefined) return context.isTargetVisible?.(message.channelId) ?? true;
  return context.isThreadVisible?.(threadRootId) ?? true;
}

/**
 * An approval card carries the server's own public title, which says what is
 * being asked for. The raw body of that message is the same sentence at best
 * and internal vocabulary at worst, so the card copy wins when there is one.
 */
function approvalTitle(message: Message, kind: NotifyKind, formatMessage: NotifyFormat): string | undefined {
  if (kind !== "approval") return undefined;
  const card = agentCardModel(message);
  return card?.kind === "approval" ? approvalCardTitle(formatMessage, card) : undefined;
}

// ---- duplicate ledger ------------------------------------------------------

/** How many message ids to remember. Bounded so a long session cannot grow. */
export const ANNOUNCED_CAP = 200;

/**
 * Remember one announced message, oldest dropped first. Returns a new list, so
 * the caller can hold it in a ref and this stays testable without one.
 */
export function rememberAnnounced(
  announced: readonly string[],
  messageId: string,
  cap: number = ANNOUNCED_CAP
): string[] {
  if (announced.includes(messageId)) return announced.slice();
  const next = [...announced, messageId];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

// ---- thread banner flood cap (#5017) ---------------------------------------

/**
 * 한 스레드의 답글이 이 기기에서 배너가 될 수 있는 건수 — `THREAD_BANNER_WINDOW_MS` 동안. 폰 푸시의 대량 층과 같은 값이다
 * (ADR-0206 증보 1 F6: 스레드 루트당 60초에 개별 6건, `momo-notifier` `bulk.rs` 의 `INDIVIDUAL_PER_WINDOW`). 한 곳의 상수다.
 *
 * 폰과 다른 점 둘: 서버는 달력의 고정된 1분 창이라 경계에서 6+6이 나가지만, 여기는 미끄러지는 60초 창이라 **어느 60초에도 이 값을
 * 넘지 않는다**. 그리고 폰은 7번째부터 「새 글이 여러 개 있어요」 한 건으로 합쳐 보내지만 배너에는 합칠 곳이 없다 — 한도를 넘은
 * 답글은 배너가 **되지 않는다**(인박스·읽지 않음 표시에는 그대로 남는다).
 */
export const THREAD_BANNER_CAP = 6;
export const THREAD_BANNER_WINDOW_MS = 60_000;

/** 스레드 루트(소문자 id) → 그 창 안에서 배너로 허락한 시각들. 창 밖의 항목은 다음 판정에서 버려져 늘어나지 않는다. */
export type ThreadBannerLedger = ReadonlyMap<string, readonly number[]>;

export const EMPTY_THREAD_BANNER_LEDGER: ThreadBannerLedger = new Map();

/**
 * 이 스레드의 답글 하나를 배너로 허락하는가. 허락하면 시각을 적는다. 새 장부를 돌려주므로 호출부는 ref 에 쥐고 이 함수는
 * 그것 없이 시험된다(`rememberAnnounced` 와 같은 모양). 판정은 다른 이유로 걸러지지 않아 **배너가 될 답글에만** 쓴다:
 * 걸러질 글이 한도를 먹지 않게.
 */
export function admitThreadBanner(
  ledger: ThreadBannerLedger,
  rootId: string,
  nowMs: number
): { admitted: boolean; ledger: ThreadBannerLedger } {
  const next = new Map<string, readonly number[]>();
  for (const [key, stamps] of ledger) {
    const live = stamps.filter((at) => nowMs - at < THREAD_BANNER_WINDOW_MS);
    if (live.length > 0) next.set(key, live);
  }
  const key = rootId.toLowerCase();
  const live = next.get(key) ?? [];
  if (live.length >= THREAD_BANNER_CAP) return { admitted: false, ledger: next };
  next.set(key, [...live, nowMs]);
  return { admitted: true, ledger: next };
}

// ---- click landing ---------------------------------------------------------

/**
 * How long a shown notification stays the reason the window is being looked at.
 *
 * KNOWN APPROXIMATION, used only where the shell cannot report a click (#5059:
 * macOS reports it; this window is armed for another OS, a shell build without
 * the command, and a banner the shell shows plain). `notification_show`
 * (MOMO-603) is fire-and-forget: the shell reports permission and delivery,
 * never a click, so the web layer cannot be told which banner was clicked. What
 * it can observe is that clicking a macOS notification activates the app, and
 * the window was unfocused when the banner was shown (that is a precondition of
 * showing it at all). So the target is armed at show time and consumed by the
 * next focus.
 *
 * The failure mode is honest and small: someone who ignores the banner and
 * switches to momo within this window lands on the mentioned channel instead of
 * where they left off — one sidebar click away, and usually where they were
 * heading. The proper fix is a click event from the shell, which needs a Rust
 * notification path that keeps the handle: `notification_show_clickable` and
 * `momo:notification-click` (`clients/desktop/README.md`).
 */
export const OPEN_ARM_TTL_MS = 20_000;

export interface ArmedOpen {
  /** The channel every armed notification pointed at; null when they disagree. */
  channelId: string | null;
  /**
   * 무장된 알림이 **모두 같은 카드(메시지)** 를 가리킬 때만 있다 (#3738).
   * 승인 알림이 채널 맨 아래가 아니라 그 카드로 착지하게 한다. 같은 채널의 다른
   * 메시지가 끼면 사라지고, 그때는 채널로 간다 — 어느 카드를 뜻하는지 추측하지 않는다.
   */
  messageId?: string;
  /**
   * 무장된 알림이 **모두 같은 스레드의 답글**일 때만 있다(#5017). 카드(`messageId`)는 서로 달라도 가는 곳이 그 스레드 하나라서
   * 묶인 배너를 눌러도 채널이 아니라 그 스레드로 착지한다. 이때 `messageId` 는 그중 가장 늦은 답글이다.
   */
  rootId?: string;
  armedAtMs: number;
}

/**
 * Arm (or re-arm) the landing target. Two notifications for the same channel
 * still point at it; two channels cancel each other out, because guessing which
 * of them someone meant is worse than landing on the list that holds both.
 *
 * 같은 스레드의 답글끼리는 채널 안에서도 한 곳을 가리킨다(#5017): `rootId` 가 같으면 카드가 달라도 스레드가 목적지이고
 * 가장 늦은 답글을 기억한다. 스레드가 다르거나 스레드가 아닌 알림이 끼면 예전처럼 채널로 돌아간다.
 */
export function armOpen(
  current: ArmedOpen | null,
  channelId: string,
  nowMs: number,
  ttlMs: number = OPEN_ARM_TTL_MS,
  messageId?: string,
  rootId?: string
): ArmedOpen {
  const live = current !== null && nowMs - current.armedAtMs <= ttlMs;
  if (!live) {
    return {
      channelId,
      ...(messageId === undefined ? {} : { messageId }),
      ...(messageId === undefined || rootId === undefined ? {} : { rootId }),
      armedAtMs: nowMs,
    };
  }
  const same =
    current.channelId !== null && uuidEq(current.channelId, channelId);
  const sameCard =
    same &&
    messageId !== undefined &&
    current.messageId !== undefined &&
    uuidEq(current.messageId, messageId);
  const sameThread =
    same &&
    messageId !== undefined &&
    rootId !== undefined &&
    uuidEq(current.rootId, rootId);
  return sameCard || sameThread
    ? {
        channelId: current.channelId,
        messageId,
        ...(rootId === undefined ? {} : { rootId }),
        armedAtMs: nowMs,
      }
    : { channelId: same ? current.channelId : null, armedAtMs: nowMs };
}

/**
 * The route to land on, or null when nothing was armed or the arm has expired.
 * Several channels land on the mentions inbox — the honest "more than one thing
 * happened" destination.
 */
export function openTarget(
  armed: ArmedOpen | null,
  nowMs: number,
  ttlMs: number = OPEN_ARM_TTL_MS
): string | null {
  if (armed === null) return null;
  if (nowMs - armed.armedAtMs > ttlMs) return null;
  if (armed.channelId === null) return "/inbox?filter=mentions";
  if (armed.messageId !== undefined) {
    // `inbox/anchor.messageAnchorPath`와 같은 주소다(`?msg=`, 소문자 id). 웹의 헬퍼를
    // 코어가 부를 수 없어 모양만 같다 — 시험이 둘의 일치를 묶는다.
    return `/c/${encodeURIComponent(armed.channelId)}?msg=${encodeURIComponent(
      armed.messageId.toLowerCase()
    )}`;
  }
  return `/c/${armed.channelId}`;
}

// ---- 메뉴 막대 점·독 배지에 더하는 DM 몫 (#5660) ---------------------------------------------------------

/**
 * 안 읽은 DM은 맥의 메뉴 막대 점·독 배지도 켠다(owner 11-11). 배지의 규칙은 다른 몫(승인·응답 필요 칸·멘션)과 같다: ADR-0124 D2·D4-A
 * 「음소거·방해 금지는 푸시만 막고 배지·안 읽음은 그대로(돌아오면 확인)」. 그래서 채널 알림 끄기와 알림 일시 중지는 여기서 보지 않는다
 * (한 표시 안에서 몫마다 규칙이 다르면 안 된다, planner 11-11). 거르는 것은 둘뿐이다:
 *   - **지금 앞에서 보고 있는 대화**: 화면에 있는 글은 알릴 것이 아니다(배너 판정 `notifyDecision`의 `focused`와 같은 뜻).
 *   - **멘션과 두 번 세지 않기**: DM 안에서 나를 멘션한 글은 이미 멘션 수(`mentionCount`, 「나에게 필요한 일」)로 셌다.
 *
 * **수는 서버의 읽음 투영 그대로다**(`read-state`의 `unreadCount`). 이 기기가 세지 않으므로 다른 기기에서 읽으면 다음 투영에서 함께 줄어든다.
 * 내 글은 서버의 안 읽음에 들어가지 않는다(보내면 내 읽음 위치가 함께 오른다).
 *
 * 따라가는 스레드의 답글은 바로 아래 `followedRepliesForBadge`가 같은 규칙으로 센다(서버 #5667의 채널 줄 값).
 */
export interface DmBadgeInput {
  /** 내 대화 목록의 DM(1:1·그룹 DM). */
  readonly dms: readonly { readonly id: string }[];
  /** 서버 읽음 투영의 그 채널 줄. 없으면(아직 못 읽음) 세지 않는다. */
  readonly readState: (channelId: string) => { readonly unreadCount: number; readonly mentionCount: number } | undefined;
  /** 앞에 있는 창이 지금 보여 주는 대화. 창이 뒤에 있거나 대화가 아니면 null. */
  readonly viewingChannelId: string | null;
}

export function dmUnreadForBadge(input: DmBadgeInput): number {
  let total = 0;
  for (const dm of input.dms) {
    if (input.viewingChannelId !== null && uuidEq(input.viewingChannelId, dm.id)) continue;
    const row = input.readState(dm.id);
    if (row === undefined) continue;
    const unread = Number.isFinite(row.unreadCount) ? Math.max(0, Math.trunc(row.unreadCount)) : 0;
    const mentions = Number.isFinite(row.mentionCount) ? Math.max(0, Math.trunc(row.mentionCount)) : 0;
    total += Math.max(0, unread - mentions);
  }
  return total;
}

// ---- 메뉴 막대 점·독 배지에 더하는 따라가는 스레드의 답글 몫 (#5660) --------------------------------------

/**
 * 따라가는 스레드에 남이 단 답글도 맥의 메뉴 막대 점·독 배지를 켠다(owner 11-11, 폰은 이 답글에 울린다: 푸시 `thread_reply`). 규칙은 DM 몫과
 * 같다(ADR-0124 D2·D4-A): 채널 알림 끄기·알림 일시 중지는 보지 않는다. 입력에 그 값이 없다.
 *
 * **수는 서버 읽음 투영의 채널 줄 값 그대로다**(`followedUnreadReplyCount`, 서버 #5667: 그 채널에서 내가 따라가는 스레드들의 안 읽은 남의 답글
 * 합, 스레드 요약의 `unread_reply_count`와 같은 정의). 다른 기기에서 스레드를 읽으면 서버가 개인 채널로 신호(`followed_unread.updated`)를 보내고,
 * 다시 읽은 투영에서 줄어든다.
 *
 * - **필드가 없으면 0이다**: #5667 전 서버(셀프호스트는 서버가 늦게 올라갈 수 있다)에서는 이 몫이 없을 뿐 나머지는 그대로다.
 * - **멘션과 두 번 세지 않기, 덜 세는 쪽으로**: 나를 멘션한 답글은 서버가 `mentionCount`와 이 값 **양쪽**에 넣는다. 채널 줄에는 그 겹침의 수가
 *   없어서 정확히 뺄 수 없다. 그래서 채널마다 `max(답글 수 − 멘션 수, 0)`을 더한다: 그 채널의 합은 `max(멘션, 답글)`이 되어 실제(겹침을 뺀 합)보다
 *   크지 않다. 줄어드는 만큼은 그 채널의 멘션 수 이하이고, 멘션 몫이 이미 그 채널을 세므로 **켜져야 할 때는 언제나 켜진다**(꺼짐/켜짐은 맞고 수만
 *   ±로 작을 수 있다).
 * - **지금 앞에서 그 스레드를 보고 있으면 세지 않는다**: 값이 채널 단위라 스레드 하나만 뺄 수 없어서, 앞에 있는 창이 스레드를 열어 둔 **그 채널의 몫
 *   전체**를 뺀다(덜 세는 쪽). 같은 채널의 다른 따라가는 스레드는 패널을 닫거나 창이 뒤로 가면 다시 센다. 열어 둔 스레드는 읽음 신호
 *   (`PUT …/messages/{root}/read`)로 서버 값에서도 곧 빠진다 — 여기서 빼는 것은 그 사이 점이 깜빡이지 않게 하려는 것이다.
 * - DM은 이 몫에 없다: DM에는 따라가기가 없고(서버가 거절), DM의 답글은 DM 몫(`unreadCount`, 채널 seq 기준)이 이미 센다. 그래서 입력은 DM이
 *   아닌 채널만 받는다.
 */
export interface FollowedRepliesBadgeInput {
  /** 내 대화 목록의 채널(DM이 아닌 것). */
  readonly channels: readonly { readonly id: string }[];
  /** 서버 읽음 투영의 그 채널 줄. 없으면(아직 못 읽음) 세지 않는다. `followedUnreadReplyCount`가 없으면(옛 서버) 0이다. */
  readonly readState: (
    channelId: string
  ) => { readonly mentionCount: number; readonly followedUnreadReplyCount?: number } | undefined;
  /** 앞에 있는 창이 지금 열어 둔 스레드의 채널. 창이 뒤에 있거나 열린 스레드가 없으면 null. */
  readonly viewingThreadChannelId: string | null;
}

export function followedRepliesForBadge(input: FollowedRepliesBadgeInput): number {
  let total = 0;
  for (const channel of input.channels) {
    if (input.viewingThreadChannelId !== null && uuidEq(input.viewingThreadChannelId, channel.id)) continue;
    const row = input.readState(channel.id);
    if (row === undefined) continue;
    const raw = row.followedUnreadReplyCount;
    const replies = raw !== undefined && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
    const mentions = Number.isFinite(row.mentionCount) ? Math.max(0, Math.trunc(row.mentionCount)) : 0;
    total += Math.max(0, replies - mentions);
  }
  return total;
}
