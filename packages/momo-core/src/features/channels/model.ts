import { ApiError, type Channel, type MembershipRole } from "../../lib/api";
import { NetworkError, networkErrorRef, type NetworkErrorRef } from "../../lib/http";
import type { MessageKey } from "../../i18n/generated/messages";
import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { canBrowseChannelsNow } from "./browse";

// =============================================================================
// 채널 만들기 model (AX-1a / MOMO-614). Everything the dialog decides without
// React lives here, so the rules are under test rather than inside a component.
//
// The name rule is the server's, and since ADR-0225 it is not ascii any more:
// letters and numbers of every script, `-` and `_`, blanks become `-`, at most
// 80 code points. The single source of truth is the shared vectors file
// (`docs/api/channel-name.vectors.json`); `__fixtures__/channel-name.vectors.json`
// is this package's byte-identical copy and `model.test.ts` runs every row of
// it. A client that accepts what the server rejects turns a typo into a 400 the
// reader cannot act on, and a client that rejects what the server accepts makes
// a legal name look broken. Both are the same bug. The server is the authority;
// this is the quick hint.
// =============================================================================

export const CHANNEL_NAME_MAX = 80;
export const CHANNEL_TOPIC_MAX = 280;

/** Unicode `White_Space` (ADR-0225 D2), the 25 code points Rust's
 *  `char::is_whitespace` knows. Deliberately not the regex class for spaces:
 *  that adds U+FEFF and lacks U+0085. */
const BLANKS = new Set<number>([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
  0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** Letters and marks that draw nothing (ADR-0225 D4, second list). The
 *  control/format/private-use/surrogate half is decided by category instead. */
function isInvisibleLetterOrMark(cp: number): boolean {
  return (
    cp === 0x115f || cp === 0x1160 || cp === 0x3164 || cp === 0xffa0 ||
    cp === 0x034f || cp === 0x17b4 || cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

// The Unicode-property regexes are built the first time a name is judged, never
// at module load: an engine that does not know the syntax would otherwise fail
// to start the whole app (ADR-0225 D11; the same care as `design/fontName.ts`).
// An engine that cannot build them at all is remembered as `null` (one try, not
// one per keystroke): the judgement then stops at length and the hand list of
// invisible letters, and the server, which is the last word and has its own 400
// sentence, decides the rest. Rendering never throws.
interface CategoryPatterns {
  letter: RegExp;
  number: RegExp;
  mark: RegExp;
  unseen: RegExp;
}
let categoryPatterns: CategoryPatterns | null | undefined;
function categories(): CategoryPatterns | null {
  if (categoryPatterns === undefined) {
    try {
      categoryPatterns = {
        letter: new RegExp("^\\p{L}$", "u"),
        number: new RegExp("^\\p{N}$", "u"),
        mark: new RegExp("^\\p{M}$", "u"),
        unseen: new RegExp("^[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cs}]$", "u"),
      };
    } catch {
      categoryPatterns = null;
    }
  }
  return categoryPatterns;
}

/** Why a name was refused: the five labels of the shared vectors. The server
 *  answers with two errors (length, characters); telling the five apart is the
 *  screen's job. */
export type ChannelNameVerdict =
  | "required"
  | "tooLong"
  | "hidden"
  | "unsupported"
  | "edge";

export type ChannelNameJudgement =
  | { ok: true; name: string }
  | { ok: false; verdict: ChannelNameVerdict };

export type ChannelNameIssue =
  | "required"
  | "tooLong"
  | "hiddenCharacters"
  | "unsupportedCharacters"
  | "edgeSeparator";
export type ChannelTopicIssue = "tooLong";

/** What the server stores, ADR-0225 D3 steps 1-5 (no accept/refuse decision):
 *  NFC, fullwidth to halfwidth, blanks, lowercase, NFC. */
export function normalizeChannelName(raw: string): string {
  const folded: number[] = [];
  for (const ch of raw.normalize("NFC")) {
    const cp = ch.codePointAt(0)!;
    folded.push(cp >= 0xff01 && cp <= 0xff5e ? cp - 0xfee0 : cp);
  }
  const isSeparator = (cp: number | undefined) => cp === 0x2d || cp === 0x5f;
  const out: number[] = [];
  let i = 0;
  while (i < folded.length) {
    if (!BLANKS.has(folded[i])) {
      out.push(folded[i]);
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < folded.length && BLANKS.has(folded[i])) i += 1;
    if (i >= folded.length) break; // a trailing run: dropped
    if (runStart === 0) continue; // a leading run: dropped
    if (!isSeparator(out[out.length - 1]) && !isSeparator(folded[i])) out.push(0x2d);
  }
  return out
    .map((cp) => String.fromCodePoint(cp))
    .join("")
    .toLowerCase()
    .normalize("NFC");
}

/** ADR-0225 D1-D5, the server's `judge_channel_name`: fold, then length (code
 *  points) -> hidden -> characters -> edges, so an over-long name hears "too
 *  long" and a zero-width space hears "invisible". */
export function judgeChannelName(raw: string): ChannelNameJudgement {
  const name = normalizeChannelName(raw);
  const chars = Array.from(name);
  if (chars.length === 0) return { ok: false, verdict: "required" };
  if (chars.length > CHANNEL_NAME_MAX) return { ok: false, verdict: "tooLong" };
  const re = categories();
  if (re === null) {
    // No property regexes in this engine: the hand list is all that can be told
    // apart here, and anything else is left to the server's answer.
    if (chars.some((c) => isInvisibleLetterOrMark(c.codePointAt(0)!))) {
      return { ok: false, verdict: "hidden" };
    }
    return { ok: true, name };
  }
  if (chars.some((c) => re.unseen.test(c) || isInvisibleLetterOrMark(c.codePointAt(0)!))) {
    return { ok: false, verdict: "hidden" };
  }
  // A combining mark must lean on a letter or number (directly, or through
  // other marks), never on `-`, `_` or the start of the name.
  let afterBase = false;
  for (const c of chars) {
    if (re.letter.test(c) || re.number.test(c)) afterBase = true;
    else if (re.mark.test(c) && afterBase) continue;
    else if (c === "-" || c === "_") afterBase = false;
    else return { ok: false, verdict: "unsupported" };
  }
  const edge = (c: string) => c === "-" || c === "_";
  if (edge(chars[0]) || edge(chars[chars.length - 1])) {
    return { ok: false, verdict: "edge" };
  }
  return { ok: true, name };
}

/** Topic keeps its case; only the edges go. Empty means "no topic". */
export function normalizeChannelTopic(raw: string): string {
  return raw.trim();
}

export function channelNameIssue(raw: string): ChannelNameIssue | null {
  const judged = judgeChannelName(raw);
  if (judged.ok) return null;
  switch (judged.verdict) {
    case "required":
      return "required";
    case "tooLong":
      return "tooLong";
    case "hidden":
      return "hiddenCharacters";
    case "unsupported":
      return "unsupportedCharacters";
    case "edge":
      return "edgeSeparator";
  }
}

export function channelTopicIssue(raw: string): ChannelTopicIssue | null {
  return normalizeChannelTopic(raw).length > CHANNEL_TOPIC_MAX
    ? "tooLong"
    : null;
}

/** Dictionary keys of the name-rule sentences (`i18n/catalogs/<언어>/channels.json`,
 *  seven languages). Screens format these with their message service; `tooLong`
 *  takes `{max}` (`CHANNEL_NAME_MAX`). `serverRejected` is what a 400 on create
 *  or rename shows instead of the server's English. */
export const CHANNEL_NAME_ISSUE_KEYS = {
  required: "channels.nameRule.required",
  tooLong: "channels.nameRule.tooLong",
  hiddenCharacters: "channels.nameRule.hidden",
  unsupportedCharacters: "channels.nameRule.unsupported",
  edgeSeparator: "channels.nameRule.edge",
} as const satisfies Record<ChannelNameIssue, MessageKey>;

export const CHANNEL_NAME_SERVER_REJECTED_KEY =
  "channels.nameRule.serverRejected" as const satisfies MessageKey;

export function channelNameIssueKey(
  issue: ChannelNameIssue
): (typeof CHANNEL_NAME_ISSUE_KEYS)[ChannelNameIssue] {
  return CHANNEL_NAME_ISSUE_KEYS[issue];
}

/** Dictionary keys of the sentences a failed create shows (409, 403, 429,
 *  nothing answered, anything else; a 400 uses `CHANNEL_NAME_SERVER_REJECTED_KEY`). */
export const CHANNEL_CREATE_FAILURE_KEYS = {
  duplicate: "channels.createFailure.duplicate",
  forbidden: "channels.createFailure.forbidden",
  rateLimited: "channels.createFailure.rateLimited",
  network: "channels.createFailure.network",
  generic: "channels.createFailure.generic",
} as const satisfies Record<string, MessageKey>;

export function channelTopicIssueMessage(issue: ChannelTopicIssue): MessageRef<"channels.topic.tooLong"> {
  switch (issue) {
    case "tooLong":
      return { key: "channels.topic.tooLong", values: { max: CHANNEL_TOPIC_MAX } };
  }
}

// =============================================================================
// 채널 헤더 메뉴 (검수 피드백 #3, #1865). 헤더 우측 ⋮ 이 여는 메뉴의 낱말과,
// 어떤 항목이 서는가의 규칙. 낱말을 코어에 두는 이유는 만들기 폼과 같다: 두
// 클라(그리고 게이트)가 한 문장을 읽게 한다.
//
// 「이름 수정」은 이 메뉴에 없다. 2026-08-10 서버 라우트 전수 실측에서 채널 이름을
// 바꾸는 라우트(`PATCH …/channels/{ch}` 류)가 없었고, 누를 수 없는 항목을 그리는
// 것은 없는 항목보다 나쁘다. 별도 티켓으로 남긴다.
//
// 토픽도 같은 이유다: 읽기 다이얼로그는 있고, 갱신 라우트는 없다. 항목 이름은
// 「주제 보기」이지 「편집」이 아니다. 빈 토픽에는 항목 자체를 그리지 않는다.
// =============================================================================

export const CHANNEL_MUTE_KEY = "channels.menu.muteOn" satisfies PlainMessageKey;
export const CHANNEL_UNMUTE_KEY = "channels.menu.muteOff" satisfies PlainMessageKey;
export const CHANNEL_LEAVE_KEY = "channels.menu.leave" satisfies PlainMessageKey;
export const CHANNEL_TOPIC_VIEW_KEY = "channels.menu.topicView" satisfies PlainMessageKey;

/** 항목의 낱말은 상태다: 지금 켜짐·꺼짐을 말한다. */
export function channelMuteToggleKey(muted: boolean): PlainMessageKey {
  return muted ? CHANNEL_UNMUTE_KEY : CHANNEL_MUTE_KEY;
}

/**
 * 이 채널에 「채널 나가기」를 내놓는가 (#5778).
 *
 * 나가기는 **본인 길**(`DELETE …/channels/{ch}/members/me`, `leaveChannel`)이다. 서버는 사람이면 역할과 무관하게
 * 받고(소유자·관리자·멤버·게스트, 만든 사람, `general`, 마지막 멤버 모두 200 — 2026-11-14 로컬 스택 실측), DM 만
 * 403으로 거절한다. 그래서 가르는 것은 역할이 아니라 채널 종류다. 예전에는 관리자 전용 `remove_member` 로 자기를
 * 지웠고, 그래서 이 함수가 소유자·관리자에게만 열었다 — 일반 멤버는 채널을 나갈 길이 없었다.
 */
export function canLeaveChannel(kind: Channel["kind"]): boolean {
  return kind !== "dm";
}

/** 알림 설정을 바꾸지 못했을 때, 그 항목 자리에서 하는 말(토스트가 아니다). */
export const CHANNEL_MUTE_FAILURE_KEY =
  "channels.menu.muteFailed" satisfies PlainMessageKey;

/**
 * 확인 단계의 본문 사전 키(`{name}` = 채널 이름). 문장은 사전이 진다(`timeline.channelLeave.*` — 제목·단추·진행 낱말도
 * 같은 묶음이라, 한 확인 단계 안에서 본문만 기기 언어로 서고 나머지가 한국어로 남는 섞임이 없다).
 *
 * 「다시 들어오는 길」은 지금 있는 길만 말한다: 채널에 사람을 넣는 라우트(`add_member`)가 소유자·관리자 권한이라, 나간
 * 뒤 스스로 다시 들어올 길이 없다. 공개 채널은 「둘러보기에 보이기」가 켜졌을 때만 채널 둘러보기로 돌아오는 길이 있다
 * (ADR-0224 D4, `bodyPublicBrowse`). 꺼진 공개 채널은 비공개처럼 관리자의 추가뿐이라 그 길을 약속하지 않는다. 켜져 있어도
 * 둘러보기를 못 여는 사람(게스트, 역할을 모를 때)에게는 약속하지 않는다 — 문이 서는 판정(`canBrowseChannelsNow`)과 같은 자로 잰다.
 * 비공개 채널은 하나를 더 말한다: 마지막 멤버가 나가면 서버가 같은 tx 에서 채널을 보관하고(`archived: true`), 보관된
 * 채널에는 아무도 다시 넣을 수 없다(`add_member` 404, 2026-11-14 실측).
 */
export type ChannelLeaveConfirmBodyKey = Extract<MessageKey, `timeline.channelLeave.body${string}`>;

export function channelLeaveConfirmBodyKey(
  kind: Channel["kind"] | undefined,
  browseListed: boolean | undefined,
  selfRole: MembershipRole | undefined
): ChannelLeaveConfirmBodyKey {
  if (kind === "private") return "timeline.channelLeave.bodyPrivate";
  // 「둘러보기에 보이기」가 켜진 공개 채널만 둘러보기로 돌아온다(ADR-0224 「#5778과 맞물리는 곳」). 꺼졌거나 표시를
  // 모르면(옛 서버) 관리자의 추가가 유일한 길이라 지금 문장 그대로다.
  return kind === "public" && browseListed === true && canBrowseChannelsNow(true, selfRole)
    ? "timeline.channelLeave.bodyPublicBrowse"
    : "timeline.channelLeave.bodyPublic";
}

export type ChannelLeaveFailureKey = Extract<MessageKey, `timeline.channelLeave.error${string}`>;

/**
 * 나가기가 실패했을 때 그 자리에서 하는 말(사전 키, `{reason}` 은 전송 계층의 문장). 본인 길의 거절은 둘뿐이다:
 * 403 은 DM(표면이 내놓지 않는다)이거나 활성 멤버가 아닐 때, 404 는 이미 멤버가 아니거나 채널이 보관됐을 때.
 */
export function channelLeaveFailure(error: unknown): {
  key: ChannelLeaveFailureKey;
  reasonRef?: NetworkErrorRef;
} {
  if (error instanceof ApiError) {
    if (error.status === 403) return { key: "timeline.channelLeave.errorForbidden" };
    if (error.status === 404) return { key: "timeline.channelLeave.errorNotFound" };
  }
  if (error instanceof NetworkError) {
    // 전송 계층이 이미 「아무도 답하지 않았다」의 문구(시간 초과 대 도달 불가)를 쓴다. 한 실패에 두 어휘를 두지 않는다.
    return { key: "timeline.channelLeave.errorNetwork", reasonRef: networkErrorRef(error) };
  }
  return { key: "timeline.channelLeave.errorGeneric" };
}

// ---- 행에서 채널을 조작하는 낱말 (BT-1 / #1929) ------------------------------
//
// 채널 액션은 헤더 ⋮ 메뉴에만 있었다 — 「채널을 열지 않고 조작한다」는 문법이
// 아예 없었고, 사이드바 행 우클릭이 그 문을 연다. 두 표면이 같은 일을 하므로
// 낱말은 여기 한 벌뿐이다: `copyLabels.ts`가 메시지 쪽에서 같은 이유로 이미
// 코어에 있고(웹 메뉴와 폰 시트가 갈라졌던 자리), 링크 복사의 낱말은 그 파일
// 것을 그대로 든다 — 같은 뜻에 두 번째 이름을 만들지 않는다.

/** 이 채널의 안 읽음을 서버에 광고한다. 채널을 열지 않고. 낱말은 폰의 대화 메뉴(`mobile.home.toRead` · `toUnread`)와 같다(#8126). */
export const CHANNEL_MARK_READ_KEY = "channels.menu.markRead" satisfies PlainMessageKey;

/** 읽음 광고가 실패했을 때, 그 항목 자리에서 하는 말(토스트가 아니다). */
export const CHANNEL_MARK_READ_FAILURE_KEY =
  "channels.menu.markReadFailed" satisfies PlainMessageKey;

/** 채널 이름(또는 DM 상대의 이름)을 클립보드에 올린다. */
export const CHANNEL_COPY_NAME_KEY = "channels.menu.copyName" satisfies PlainMessageKey;

/** 이름이 클립보드에 올라간 뒤의 영수증. */
export const CHANNEL_COPY_NAME_DONE_KEY = "channels.menu.copyNameDone" satisfies PlainMessageKey;

/** 복사 항목의 낱말도 상태다 — `copyLinkActionKey`와 같은 결. */
export function channelCopyNameKey(copied: boolean): PlainMessageKey {
  return copied ? CHANNEL_COPY_NAME_DONE_KEY : CHANNEL_COPY_NAME_KEY;
}

// ---- 복사 · 읽지 않음으로 표시 · DM 닫기 (#3963) ----------------------------
//
// owner(2026-10-16)가 Buzz 캡처와 맞대어 준 메뉴 구성이다. 「복사 ▸」는 이 레포의 서브메뉴
// 금지(이슈 #1383, `dropdown-menu.tsx` 머리말)에 따라 **서브메뉴가 아니라 화면에 남는 행들
// 위의 제목**으로 옮겼다: 이름·링크·ID 세 행이 접히지 않고 서 있다.

/** 복사 무리의 제목. 항목이 아니라 그 아래 세 행의 이름이다. */
export const CHANNEL_COPY_GROUP_KEY = "channels.menu.copyGroup" satisfies PlainMessageKey;

/** 채널(또는 DM)의 ID를 클립보드에 올린다. */
export const CHANNEL_COPY_ID_KEY = "channels.menu.copyId" satisfies PlainMessageKey;

/** ID가 클립보드에 올라간 뒤의 영수증. */
export const CHANNEL_COPY_ID_DONE_KEY = "channels.menu.copyIdDone" satisfies PlainMessageKey;

/** 복사 항목의 낱말도 상태다 - `channelCopyNameKey` 과 같은 결. */
export function channelCopyIdKey(copied: boolean): PlainMessageKey {
  return copied ? CHANNEL_COPY_ID_DONE_KEY : CHANNEL_COPY_ID_KEY;
}

/**
 * 읽음 처리의 반대 방향. 다 읽은 채널의 **가장 최근 메시지**를 첫 안 읽음으로 남긴다
 * (ADR-0178 D5). 안 읽음이 이미 있는 채널에는 「읽음」이 서므로 둘은 한 자리의
 * 두 방향이고, 한 메뉴에 함께 서지 않는다.
 */
export const CHANNEL_MARK_UNREAD_KEY = "channels.menu.markUnread" satisfies PlainMessageKey;

/** 왕복이 도는 동안. 「명사 + 중」 꼴이다(진행 낱말 게이트). */
export const CHANNEL_MARK_UNREAD_BUSY_KEY = "channels.menu.markUnreadBusy" satisfies PlainMessageKey;

/** 표시가 거절됐을 때, 그 항목 자리에서 하는 말(토스트가 아니다). */
export const CHANNEL_MARK_UNREAD_FAILURE_KEY =
  "channels.menu.markUnreadFailed" satisfies PlainMessageKey;

/**
 * DM 행의 「목록에서 숨기기」 (2026-11-14 QA 11: 옛 낱말 「목록에서 숨기기」). 호버 X 와 우클릭 항목이 같은 낱말을 쓴다.
 * **대화를 지우는 것이 아니다**: 내 목록에서 숨길 뿐이고(서버가 기억해 모든 기기에서 숨는다, ADR-0177 D7), 새 메시지가
 * 오면 다시 나타난다. 그래서 확인 단계가 없다. 이 낱말이 「나가기」와 헷갈리지 않게 「닫기」를 쓰지 않는다.
 * 동작 이름(`close-dm`·`closure` 라우트)은 그대로이고 사람이 읽는 낱말만 바뀌었다.
 */
export const DM_CLOSE_KEY = "channels.menu.dmClose" satisfies PlainMessageKey;

/** 숨기기·다시 보이기가 서버에서 거절됐을 때 하는 말. 되돌려진 대화가 다시 서 있는 이유다. */
export const DM_CLOSE_FAILURE_KEY = "channels.menu.dmCloseFailed" satisfies PlainMessageKey;

export const DM_REOPEN_FAILURE_KEY = "channels.menu.dmReopenFailed" satisfies PlainMessageKey;

/** 호버 X 의 접근 가능한 이름. 행의 링크 이름 꼴(`이름, 뜻`)을 따른다. */
export function dmCloseButtonRef(name: string): MessageRef<"channels.menu.dmCloseAria"> {
  return { key: "channels.menu.dmCloseAria", values: { name } };
}

/**
 * 메뉴 안에서 실패 문장을 인 상자의 이름 (design-review #1937 N-5).
 *
 * `role="menu"` 의 직계 자식은 menuitem/group/separator 여야 하는데 실패 배너는
 * `role="alert"` 이다. `group` 한 겹으로 구조를 맞추면 그 group 은 이름을 가져야
 * 하고, 그 이름이 이 문장이다.
 */
export const CHANNEL_ACTION_ERROR_GROUP_KEY = "channels.menu.errorGroup" satisfies PlainMessageKey;

/** 읽음 광고가 도는 동안. */
export const CHANNEL_MARK_READ_BUSY_KEY = "channels.menu.markReadBusy" satisfies PlainMessageKey;

/**
 * 이 행의 메뉴가 스크린리더에게 자기를 부르는 이름 (design-review #1937 M-1).
 *
 * DM 에 「채널 메뉴」라고 말하지 않는다. 헤더 ⋮ 는 DM 에 아예 서지 않아서
 * 이 낱말이 DM 에 붙는 자리는 사이드바 행이 처음이고, 이 제품이 그 표면을
 * 부르는 이름은 사이드바 섹션 제목과 같은 「다이렉트 메시지」다.
 */
export function channelMenuAccessibleRef(
  name: string,
  isDm: boolean
): MessageRef<"channels.menu.ariaChannel" | "channels.menu.ariaDm"> {
  return { key: isDm ? "channels.menu.ariaDm" : "channels.menu.ariaChannel", values: { name } };
}

/**
 * 클립보드 자체가 없는 런타임에서 하는 말. 다시 눌러도 같으므로 「다시
 * 시도」라고 말하지 않는다 — `MessageRow`의 형제 문장과 같은 판정이다.
 */
export const CHANNEL_COPY_UNAVAILABLE_KEY =
  "channels.menu.copyUnavailable" satisfies PlainMessageKey;

/** 클립보드는 있는데 쓰기가 실패했을 때. 다시 누르면 될 수 있다. */
export const CHANNEL_COPY_FAILURE_KEY =
  "channels.menu.copyFailed" satisfies PlainMessageKey;

/**
 * May this member create a channel at all?
 *
 * `ChannelRoutes.create` runs `requireWorkspaceAdmin`, so a plain member's
 * every attempt ends in 403. Offering the action anyway would replace the dead
 * end this ticket removes with a slower one, so the entry points ask first.
 *
 * An absent role is treated as allowed on purpose: the roster projection marks
 * `role` optional, and hiding the only way to create a channel because a field
 * did not arrive is a worse failure than letting the server answer.
 */
export function canCreateChannel(role: MembershipRole | undefined): boolean {
  if (role === undefined) return true;
  return role === "owner" || role === "admin";
}

/**
 * The same question, asked while the roster may still be in flight.
 *
 * The fallback above answers "a roster that arrived without a role field", and
 * for that it is right. It cannot also answer "no roster yet", and it was being
 * asked both: on a slow roster every member saw the +, the ⌘K 만들기 item and
 * the body [채널 만들기] for a frame, then watched all three disappear (R2 M5).
 * An offer that is withdrawn is worse than an offer that arrives a beat late,
 * so until the roster settles the entry points say nothing. Once it settles,
 * including when it settles as an error, the documented fallback applies again
 * and the server keeps the last word.
 */
export function canCreateChannelNow(
  rosterSettled: boolean,
  role: MembershipRole | undefined
): boolean {
  if (!rosterSettled) return false;
  return canCreateChannel(role);
}

/**
 * A rejected creation, addressed to a place on the form.
 *
 * `field` is what makes this inline rather than a banner: a duplicate name is a
 * statement about the name box, so it is shown under the name box with the
 * value still in it, not floated somewhere the reader has to map back.
 */
export interface CreateChannelFailure {
  field: "name" | null;
  /** Every failure is a dictionary key; the screen formats it with its message
   *  service so the sentence follows the screen language. */
  messageKey:
    | typeof CHANNEL_NAME_SERVER_REJECTED_KEY
    | (typeof CHANNEL_CREATE_FAILURE_KEYS)[keyof typeof CHANNEL_CREATE_FAILURE_KEYS];
}

export function createChannelFailure(error: unknown): CreateChannelFailure {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return { field: "name", messageKey: CHANNEL_CREATE_FAILURE_KEYS.duplicate };
    }
    if (error.status === 400) {
      // The form judges with the server's own rule, so a 400 means the two
      // drifted. Say what the server will take rather than echoing its English.
      return { field: "name", messageKey: CHANNEL_NAME_SERVER_REJECTED_KEY };
    }
    if (error.status === 403) {
      return { field: null, messageKey: CHANNEL_CREATE_FAILURE_KEYS.forbidden };
    }
    if (error.status === 429) {
      return { field: null, messageKey: CHANNEL_CREATE_FAILURE_KEYS.rateLimited };
    }
  }
  // Nothing answered, or a 5xx / anything unknown: fixed dictionary sentences.
  // The transport's own message is not shown (it is one fixed language and
  // would break the screen language, the same way the server's English would).
  if (error instanceof NetworkError) {
    return { field: null, messageKey: CHANNEL_CREATE_FAILURE_KEYS.network };
  }
  return { field: null, messageKey: CHANNEL_CREATE_FAILURE_KEYS.generic };
}
