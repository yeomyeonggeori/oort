import { uuidEq } from "@momo/core/lib/api";

// =============================================================================
// Jump from an inbox row to the message it is about (R-1 §2: "Enter 원본으로
// 점프").
//
// The destination row lives in the virtualised timeline, which mounts rows on
// demand, so the jump is two parts: the route carries the target seq in the URL
// (inspectable, and it names the destination rather than hiding it in component
// state), and a short watcher scrolls the row into view once virtuoso has
// actually mounted it.
//
// The watcher reads the DOM rather than calling into the timeline because P1
// wave2 runs four surfaces in parallel and this ticket owns inbox/activity
// only; `data-seq` is already the timeline's published row identity (it is what
// the seq gate asserts against), so this leans on a contract that exists rather
// than reaching into another surface's state.
//
// ## 이 주소는 **한 번 쓰이고 지워진다** — 그래서 새로고침을 못 견딘다 (#1199 N-c)
//
// 이 머리말은 원래 "it survives a reload" 라고 적고 있었다. #1195 리뷰 B2 가 그
// 계약을 **뒤집었고**, 그 대가가 어디에도 적혀 있지 않다는 것이 이 문단의 이유다.
//
// 무슨 일이 있었나: `ChatShell` 이 `?msg=`/`?seq=` 를 읽은 **직후 주소에서 지운다**
// (`?work=` 가 이미 하던 규율). 지우지 않았을 때 같은 앵커를 두 번 가리키면 두
// 번째 주소가 첫 번째와 글자 단위로 같아 라우터가 아무것도 알리지 않았고, 그래서
// 서랍만 닫히고 아무 일도 일어나지 않았다 — 사람에게는 「눌렀는데 무동작」이다.
// 한 번의 누름이 한 번의 착지가 되는 것이 이 표면의 최소 계약이므로 그 수리가 옳고,
// 되돌리지 않는다.
//
// 그 대가는 이것이다: **붙여넣은 딥링크가 새로고침을 견디지 못한다.** 링크를 열면
// 착지하고, 그 순간 주소는 `#/c/{channel}` 이 된다. 거기서 F5 를 누르면 채널만
// 열린다(그 줄로 다시 가지 않는다). 링크를 다시 열면 다시 착지하므로 **공유는
// 멀쩡하고**, 잃는 것은 착지 뒤의 재적재 한 가지다.
//
// 되살리려면 「소비했음」을 주소가 아닌 곳에 적어야 하는데(예: 세션 스토리지의
// 토큰), 그러면 주소가 든 사실과 착지가 든 사실이 두 벌이 되고 둘은 반드시
// 갈라진다 — 지금 이 파일이 갖고 있지 않은 종류의 상태다. 값이 비용을 넘는다고
// 판단되면 그때 여는 것이 옳고, 이 문단이 그 판단의 재료다.
//
// 게이트가 이 계약을 **양방향으로** 잠근다: `gate-ade.mjs` 는 착지 뒤 주소에
// `msg=` 가 남아 있으면 실패하고(`ADE_GATE_PROVE_RED_ADDRESS` 가 그 실패를 이름
// 붙여 재현한다), 곧이어 같은 카드를 한 번 더 눌러 두 번째 착지를 단정한다.
// =============================================================================

/** How long to keep looking for the row before giving up quietly. */
const WATCH_MS = 3_000;
const POLL_MS = 80;
/** How long the landed message stays tinted. Feedback, not decoration. */
const HIGHLIGHT_MS = 1_600;
/** 내려앉은 줄에 잠깐 서는 표식. 색이 없다: 물들지 않는 착지(아래)도 시험과 게이트가 읽을 수 있게 한다. */
const LANDED_ATTRIBUTE = "data-landed";

// Written as a literal so the Tailwind scanner emits the class: it is applied
// imperatively below, not through JSX.
const HIGHLIGHT_CLASS = "landed-surface";

/**
 * 물들일 면 (#8092, owner 2027-01-02). 그 글의 말풍선에만 서고, 말풍선이 없는 모양이면 글자 바탕이다. 들어오고 나간 줄 · 날짜 · 대화의 시작에는 서지 않는다.
 */
function landedFace(row: HTMLElement): HTMLElement | null {
  if (row.dataset.testid !== "timeline-message") return null;
  return row.querySelector<HTMLElement>(".bubble-shape, .hidden-plate") ?? row.querySelector<HTMLElement>("[data-row-body]");
}

/** 이미 눈앞에 있는 글인가: 대화가 한 화면에 다 들어가거나, 그 글이 대화의 마지막 글이다. 높이를 모르면(그리기 전) 아니라고 본다. */
function alreadyInSight(row: HTMLElement): boolean {
  const list = row.closest<HTMLElement>("[data-virtuoso-scroller], [data-message-scroll-container]");
  if (list === null) return false;
  if (list.clientHeight > 0 && list.scrollHeight <= list.clientHeight + 1) return true;
  const rows = list.querySelectorAll('[data-testid="timeline-message"]');
  return rows[rows.length - 1] === row;
}

/**
 * Route for a channel, optionally anchored at a message seq.
 * `seq` is omitted when the source projection does not carry one, and the link
 * then simply opens the channel instead of pretending to know the position.
 */
export function channelPath(channelId: string, seq?: number): string {
  const path = `/c/${encodeURIComponent(channelId)}`;
  return seq === undefined ? path : `${path}?seq=${seq}`;
}

/**
 * 인박스 행이 여는 자리. 승인 카드처럼 메시지 id를 아는 행은 **그 카드**로,
 * seq만 아는 행은 seq로, 아무것도 모르면 채널로 간다 (#3738).
 *
 * 승인 행이 채널 맨 아래로 가면 사람은 카드를 찾으러 위로 스크롤하다가 놓친다.
 * 알림 배너·인박스 행·카드 링크가 같은 문(`?msg=`)을 쓰는 이유다.
 */
export function inboxTargetPath(target: {
  channelId: string;
  messageId?: string;
  seq?: number;
}): string {
  if (target.messageId !== undefined) {
    return messageAnchorPath(target.channelId, target.messageId);
  }
  return channelPath(target.channelId, target.seq);
}

/**
 * Route for a search hit (goal B12 H5).
 *
 * 두 열쇠를 **함께** 싣는다. `msg`는 정확한 신원이라 찾는 데 쓰이고, `seq`는
 * 채널의 순서값이라 **못 찾았을 때 이유를 말하는 데** 쓰인다: 목표 seq가 지금
 * 로드된 가장 오래된 seq보다 작으면 "더 위쪽에 있어 아직 불러오지 않았다"가
 * 추측이 아니라 사실이 된다. 검색 결과는 이미 둘 다 들고 있다
 * (`MessageSearchHit.messageId` / `.seq`).
 */
export function searchHitPath(
  channelId: string,
  messageId: string,
  seq: number
): string {
  return `${messageAnchorPath(channelId, messageId)}&seq=${seq}`;
}

/**
 * Route for a channel anchored at a message ID rather than a seq (MOMO-677).
 *
 * The goal layer knows its anchor thread by `rootMessageId` and never sees a
 * seq: the workstream projection carries no ordering number, and deriving one
 * would mean guessing. So the same jump gets a second key rather than a second
 * mechanism — one path helper, one watcher, two identities the timeline already
 * publishes on its rows.
 */
export function messageAnchorPath(channelId: string, messageId: string): string {
  return `/c/${encodeURIComponent(channelId)}?msg=${encodeURIComponent(
    messageId.toLowerCase()
  )}`;
}

/** `?thread=` 의 뿌리를 아직 모른다: 대화가 찾는다(`useRequestThreadLanding`). */
export const THREAD_UNKNOWN = "find";

/**
 * 업무 줄의 「답 보기」가 여는 자리 (#8126). 줄은 답의 id만 알고, 채널에서 부른 일의 답은 스레드 답글이라 채널에는 없다. 그래서 대화가 답을 찾아
 * 스레드 답이면 그 스레드를 열고, 채널에 선 글이면 그 글로 간다.
 */
export function answerPath(channelId: string, messageId: string): string {
  return `${messageAnchorPath(channelId, messageId)}&thread=${THREAD_UNKNOWN}`;
}

/**
 * 받은편지함 「다시 알림」 줄에서 원문으로 가는 경로 (A2 #7509 · 시안 R4).
 * 원문이 삭제됐거나 사라졌을 때 R4-d 한 줄 안내를 낼 수 있게 `renotify=1` 표식을 함께 싣는다.
 */
export function renotifyAnchorPath(
  channelId: string,
  messageId: string,
  seq?: number
): string {
  const base =
    seq !== undefined
      ? searchHitPath(channelId, messageId, seq)
      : messageAnchorPath(channelId, messageId);
  return `${base}&renotify=1`;
}

/**
 * Paste-anywhere URL for a message (UX-D3 / #1755).
 *
 * HashRouter speaks the hash, so the shareable address is origin + pathname +
 * `#` + {@link searchHitPath}. The origin is the one `absoluteApiBase()`
 * names — "to hand someone else" — not `window.location.origin`. In a web
 * tab those are the same; in the Tauri release shell the page origin is
 * `tauri://localhost` and is not a URL anyone can open.
 *
 * Both keys travel: `msg` finds the row, `seq` lets ChatShell say *why* it
 * missed (`anchorMissKind`). `search` on the real location is omitted on
 * purpose: a capture seam (`?agentwork=`) or an invite query must not ride
 * along. ChatShell consumes the params after the jump, so a reload after
 * landing does not re-seek (see the header).
 */
export function messageShareUrl(
  channelId: string,
  messageId: string,
  seq: number,
  location: Pick<Location, "origin" | "pathname">
): string {
  return `${location.origin}${location.pathname}#${searchHitPath(
    channelId,
    messageId,
    seq
  )}`;
}

/**
 * Paste-anywhere URL for a **channel** (BT-1 / #1929).
 *
 * `messageShareUrl`의 형제이고, 같은 두 규율을 그대로 쓴다: HashRouter 가
 * 해시를 말하므로 주소는 origin + pathname + `#` + 라우트이고, origin 은
 * `absoluteApiBase()` 가 이름 붙인 것 — 「남에게 건네는 주소」다. Tauri 릴리스
 * 셸의 페이지 origin(`tauri://localhost`)은 아무도 열 수 없다.
 *
 * 다른 점은 실리는 열쇠뿐이다: 채널 링크에는 자리(`msg`/`seq`)가 없다. 사이드바
 * 행이 아는 것은 「이 채널」까지이고, 없는 자리를 지어내면 착지가 거짓말을 한다.
 */
export function channelShareUrl(
  channelId: string,
  location: Pick<Location, "origin" | "pathname">
): string {
  return `${location.origin}${location.pathname}#${channelPath(channelId)}`;
}

/**
 * 주소가 가리킨 자리. 소속 채널을 함께 든다 — 방을 옮길 때만 소거하고,
 * 콜드 마운트에서 읽기 효과와 채널 효과가 같은 커밋에 돌아도 자기 채널
 * 앵커는 살아 있어야 붙여넣은 링크가 점프한다 (#1755 / design-review #1764 R2-B1).
 */
export type UrlAnchor = {
  channelId: string;
  msg: string | null;
  seq: string | null;
  renotify?: boolean;
  token: number;
};

/** 읽은 `?msg=`/`?seq=`를 상태로 옮긴다. 같은 곳을 두 번 가리키면 token이 오른다. */
export function takeUrlAnchor(
  previous: UrlAnchor | null,
  next: { channelId: string; msg: string | null; seq: string | null; renotify?: boolean }
): UrlAnchor {
  return {
    channelId: next.channelId,
    msg: next.msg,
    seq: next.seq,
    ...(next.renotify ? { renotify: true } : {}),
    token: (previous?.token ?? 0) + 1,
  };
}

/**
 * 방을 옮기면 앞선 주소가 가리키던 자리는 이 화면의 사실이 아니다.
 * 같은 채널이면 남긴다. `channelId`가 비면 소속할 방이 없으므로 비운다.
 */
export function urlAnchorForChannel(
  anchor: UrlAnchor | null,
  channelId: string | null
): UrlAnchor | null {
  if (anchor === null || channelId === null) return null;
  if (!uuidEq(anchor.channelId, channelId)) return null;
  return anchor;
}

/**
 * Why a jump expired. `seq` is the channel's order, so a target below the
 * oldest loaded row is "further up, not yet fetched" as a fact. Without a
 * seq the screen can only say it does not know.
 */
export function anchorMissKind(
  targetSeq: number | null,
  oldestLoaded: number
): "older" | "unknown" {
  if (targetSeq === null || !Number.isFinite(targetSeq)) return "unknown";
  return targetSeq < oldestLoaded ? "older" : "unknown";
}

/** Oldest seq in the loaded window, or +∞ when the list is empty. */
export function oldestLoadedSeq(
  messages: readonly { seq: number }[]
): number {
  return messages.reduce(
    (min, message) => Math.min(min, message.seq),
    Number.POSITIVE_INFINITY
  );
}

/**
 * Route for a channel with the 작업 세션 패널 opened on one session (MOMO-679).
 *
 * A goal's run ledger lists work sessions, and those live in a PANE inside the
 * channel surface rather than on a route of their own, so a row that hands the
 * reader to one has to name both the channel and the session. It travels in the
 * URL rather than in component state because the two surfaces are different
 * routes: 작업 흐름 상세 unmounts on the way there, and a message passed through
 * state would have nowhere to live in between.
 */
export function workSessionPath(channelId: string, sessionId: string): string {
  return `/c/${encodeURIComponent(channelId)}?work=${encodeURIComponent(
    sessionId.toLowerCase()
  )}`;
}

export function messageSelector(seq: number): string {
  return `[data-testid="timeline-message"][data-seq="${seq}"]`;
}

/**
 * UUIDs cross the wire mixed-case; the row publishes its id lower-cased.
 *
 * The id is INTERPOLATED INTO A CSS SELECTOR, so it is escaped rather than
 * assumed to be a uuid. `querySelector` throws `SyntaxError` on a malformed
 * selector, and since ChatShell now reads this anchor out of `?msg=` the value
 * arrives from the address bar: one pasted link carrying a quote would take the
 * whole channel surface down instead of quietly failing to find a row.
 *
 * The value sits inside a QUOTED attribute value, and a CSS string can hold
 * anything except an unescaped `"`, an unescaped `\` and a raw newline. So those
 * three are exactly what this escapes, rather than reaching for `CSS.escape`:
 * that helper escapes for the IDENTIFIER grammar (it would also backslash every
 * `-` leading a digit and every space), it is a DOM global this module otherwise
 * does not need, and a conditional fallback would leave the branch these tests
 * run in different from the branch the product runs in.
 */
export function messageIdSelector(messageId: string): string {
  return `[data-testid="timeline-message"][data-message-id="${escapeAttr(
    messageId
  )}"]`;
}

/** 시스템 줄(에이전트 도착 줄 등). 행 동작이 없어 이름은 다르지만 같은 `data-message-id`를 단다(`SystemLine`). */
export function systemLineSelector(messageId: string): string {
  return `[data-testid="system-line"][data-message-id="${escapeAttr(messageId)}"]`;
}

function escapeAttr(messageId: string): string {
  return messageId
    .toLowerCase()
    .replace(/["\\]/g, "\\$&")
    .replace(/[\n\r\f]/g, " ");
}

/**
 * 이 메시지를 **대신해 서 있는** 행 (design-review U4-5 H-1 · 코어
 * `timeline/deletedFold.ts`).
 *
 * 연달아 지워진 묘비는 한 줄로 접히고, 접혀 들어간 행은 DOM에 없다. 그 상태에서
 * 삭제 원본을 가리킨 인용을 누르면 위 선택자가 빈손으로 돌아오고 화면은 「위로
 * 올려 이전 대화를 더 불러오세요」라고 말한다 — 원본은 **이미 로드돼 있고 접혀
 * 있을 뿐인데**. 폰이 그 거짓 지시를 먼저 만났고(이슈 1105), 접기가 코어로 올라오면서
 * 웹에도 같은 자리가 생겼으므로 착지도 같은 계약으로 온다.
 *
 * 「인용된 묘비는 접지 않는다」가 아니라 이쪽인 이유는 `deletedFold.ts` 머리말에
 * 있다. 요지: 접힌 머리 행은 **원본이 지금 화면에서 서 있는 자리 그 자체**이고,
 * 「삭제된 메시지 3개」는 원본을 포함해서 하는 말이다.
 *
 * `~=`는 공백으로 이은 목록에서 낱개를 고른다. 그래서 이 착지는 새 상태도 새
 * 기계도 만들지 않는다 — 행이 이미 내보내는 속성 하나를 읽는 두 번째 선택자다.
 */
export function foldedStandInSelector(messageId: string): string {
  return `[data-testid="timeline-message"][data-deleted-folded-ids~="${escapeAttr(
    messageId
  )}"]`;
}

export interface WatchOptions {
  doc?: Document;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (handle: number) => void;
  watchMs?: number;
  /**
   * 행을 끝내 찾지 못하고 시한이 지났다. 호출자가 그 사실을 말할 수 있게 알린다
   * (goal B12 R1 High-3).
   *
   * 취소된 감시자는 부르지 않는다: 채널을 옮겨서 그만둔 것은 실패가 아니다.
   */
  onExpire?: () => void;
  /** 실제 행을 스크롤하고 강조했을 때 한 번 부른다. 같은 착지를 재실행하지 않게 해요. */
  onLand?: (row: HTMLElement) => void;
  /**
   * 내려앉은 글을 한 번 물들이는가(기본 참). 검색이나 알림에서 옛 글을 찾아간 때의 표시다(#8092): 대화 안에서 옮겨 간 것(인용 · 고정한 글 · 요청 스레드)은
   * 누른 사람이 어디로 가는지 이미 알므로 끈다. 켜도 한 화면에 드는 대화와 마지막 글은 물들지 않는다.
   */
  tint?: boolean;
  /**
   * 매 틱마다, 행을 찾기 전에 부른다. 가상 목록은 DOM 오버스캔에 행이 있어도
   * `scrollIntoView`만으로는 창을 옮기지 못하므로, 목록의 `scrollToIndex`를
   * 여기서 다시 민다 (#1755 콜드 착지).
   */
  nudge?: () => void;
}

/** 워처가 「착지했다」고 말할 수 있는 자리. 오버스캔의 화면 밖 행은 해당 없음. */
export function rowInViewport(
  row: { getBoundingClientRect(): { top: number; bottom: number; height: number } },
  viewportHeight?: number
): boolean {
  const box = row.getBoundingClientRect();
  if (box.height <= 0 || box.bottom <= 0) return false;
  const vh =
    viewportHeight ??
    (typeof window !== "undefined" ? window.innerHeight : 0);
  // jsdom 등 높이를 모르는 환경에서는 위쪽(bottom≤0)만 거른다.
  if (vh > 0 && box.top >= vh) return false;
  return true;
}

/**
 * 들어가는 중인 목록은 자리를 잡을 때까지 가려져 있다(`timeline/entryReveal.ts`). 그 사이 맨 위에 그려진 줄은 화면 안 좌표에 있어도 도착이
 * 아니다: 도착으로 치면 목록이 제자리로 가며 그 줄이 밀려나고, 표식은 아무도 못 본 채 지나간다(#8183).
 */
function stillHidden(row: HTMLElement): boolean {
  return row.ownerDocument?.defaultView?.getComputedStyle(row).visibility === "hidden";
}

/**
 * Scroll the row matching this selector into view once it mounts. Returns a
 * cancel function.
 *
 * 행이 끝내 나타나지 않으면(로드된 머리보다 오래된 메시지) 감시자는 조용히
 * 만료된다. 원래 그 침묵은 인박스·활동을 위한 판단이었다. 그 표면들의 행은
 * 대개 최근이라 거의 언제나 찾아지고, 드물게 못 찾아도 "채널은 열렸다"가 쓸 만한
 * 결과이기 때문이다.
 *
 * **검색에서는 그 가정이 뒤집힌다**: 검색은 정의상 머리에 없는 것을 찾는
 * 표면이라 만료가 예외가 아니라 흔한 경로다. 사용자는 화면에서 읽은 그 문장을
 * 눌렀는데 전혀 다른 메시지가 있는 채널 바닥에 도착하고, 표식도 문장도 재시도도
 * 없다. 그래서 침묵은 **기본값으로 남기되** 만료를 알릴 통로를 연다. 무엇을 할지는
 * 표면이 정한다.
 */
function watchForRow(
  selectors: string | readonly string[],
  options: WatchOptions = {}
): () => void {
  const doc = options.doc ?? document;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? window.setTimeout.bind(window);
  const cancel = options.cancel ?? window.clearTimeout.bind(window);
  const deadline = now() + (options.watchMs ?? WATCH_MS);
  // 선택자가 여럿이면 **순서가 곧 우선순위**다: 자기 행이 있으면 거기 서고, 없을
  // 때만 대신 서 있는 행으로 간다. 한 선택자에 `,`로 합치지 않는 이유가 이것이다 —
  // CSS의 선택자 목록은 문서 순서로 첫 요소를 돌려줄 뿐 어느 갈래가 맞았는지
  // 모르고, 그러면 대리 착지가 직접 착지를 앞지르는 순간이 생긴다.
  const list = typeof selectors === "string" ? [selectors] : selectors;

  let handle: number | null = null;
  let stopped = false;

  const find = (): HTMLElement | null => {
    for (const selector of list) {
      const hit = doc.querySelector<HTMLElement>(selector);
      if (hit !== null) return hit;
    }
    return null;
  };

  const tick = () => {
    if (stopped) return;
    options.nudge?.();
    const row = find();
    // 가상 목록의 오버스캔 행은 DOM에 있어도 화면 밖이다. 그걸 착지로
    // 세면 scrollToIndex가 채 먹히기 전에 워처가 끝나 하이라이트만 깜빡인다.
    if (row && !stillHidden(row) && rowInViewport(row)) {
      row.scrollIntoView({ block: "center" });
      const face = options.tint === false || alreadyInSight(row) ? null : landedFace(row);
      row.setAttribute(LANDED_ATTRIBUTE, "");
      face?.classList.add(HIGHLIGHT_CLASS);
      schedule(() => {
        row.removeAttribute(LANDED_ATTRIBUTE);
        face?.classList.remove(HIGHLIGHT_CLASS);
      }, HIGHLIGHT_MS);
      options.onLand?.(row);
      return;
    }
    if (now() >= deadline) {
      options.onExpire?.();
      return;
    }
    handle = schedule(tick, POLL_MS);
  };

  tick();

  return () => {
    stopped = true;
    if (handle !== null) cancel(handle);
  };
}

/** Jump to a message by its channel-ordered seq (인박스 · 활동). 가린 글이 겹쳐 있으면 그 글을 대신해 서 있는 줄이다(`moderation/HiddenRow`). */
export function watchForMessage(seq: number, options: WatchOptions = {}): () => void {
  return watchForRow([messageSelector(seq), `[data-testid="timeline-message"][data-hidden-seqs~="${seq}"]`], options);
}

/**
 * Jump to a message by its id (작업 흐름의 앵커 스레드 · 인용 점프).
 *
 * 세 자리를 이 순서로 본다: **그 행 자체**, 시스템 줄이면 **그 줄**, 그리고 없으면 **그것을
 * 대신해 서 있는 행**(연속 묘비 접기, U4-5 H-1). 넷째는 없다 — 로드되지 않은 메시지는 여전히
 * 없는 것이고, 그때 만료가 부르는 「더 위쪽에 있습니다」는 참인 말이다.
 */
export function watchForMessageId(
  messageId: string,
  options: WatchOptions = {}
): () => void {
  return watchForRow(
    [messageIdSelector(messageId), systemLineSelector(messageId), foldedStandInSelector(messageId)],
    options
  );
}
