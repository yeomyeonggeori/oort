import type { MessageRefStub } from "./originRef";
import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { uuidEq, type Message, type QuotedMessage } from "../../lib/api";
import { copyWithoutInvites } from "../../lib/inviteMask";
import { memberFor, type Directory } from "../workspace/directory";
import { hasRenderableBody } from "./bodySlot";
import { COMPLETION_REPORT_KIND } from "./completionReportCard";

// =============================================================================
// 인용 답글 — 두 클라이언트가 공유하는 정본 (ADR-0148, goal B3 W1/M1).
//
// 이 파일이 있는 이유는 인용이 렌더 규칙 하나가 아니라 **여러 개의 작은 판단**의
// 묶음이기 때문이다: 어디까지 자르나, 삭제된 원본을 뭐라고 부르나, 에이전트의
// 긴 출력이 인용되면 무엇을 보여주나, 인용의 인용은 어디까지 그리나. 웹과 폰이
// 그 판단을 각자 내리면 같은 대화가 두 기기에서 다르게 읽힌다 — 인용은 정의상
// "저기서 저 말을 했다"를 주장하는 장치라서, 두 화면이 다르게 자르면 주장 자체가
// 흔들린다.
//
// **스냅샷이 아니라 참조다** (ADR-0148 규칙 3). 서버는 페이지를 읽을 때마다 원본
// 행에서 인용을 다시 만든다(`PagedMessage.reply_to`). 그래서 클라가 할 일은
// 「받은 것을 그린다」이고, 인용을 그리기 위해 **추가 요청을 하지 않는다**. 원본이
// 수정되면 다음 페이지에서 따라 바뀌고, 삭제되면 tombstone으로 온다.
//
// 그런데 실시간 프레임에는 `reply_to`가 없다(`reply_to_id`만 있다 —
// `momo-messaging::build_broadcast_payload`가 그렇게 쓴 이유는 outbox 행이 한 번
// 쓰이고 영원히 재생되므로 본문을 실으면 그게 곧 금지된 스냅샷이기 때문이다).
// 그래서 [`resolveQuote`]는 두 경로를 갖는다: 서버가 풀어 준 것이 있으면 그것을
// 쓰고, 없으면 **이미 화면에 들고 있는 같은 채널의 행**에서 푼다. 두 번째 경로도
// 재조회가 아니다 — 인용 대상은 같은 채널 안에 있어야 하므로(규칙 2) 대개 방금
// 읽던 그 행이다.
// =============================================================================

/**
 * 인용 블록이 본문을 몇 줄까지 보여주나 (ADR-0148 미결 1).
 *
 * **1줄이다** (owner 2026-11-05, #5381 — 인용 모양 Q4, 카드 윗칸 머리). 처음에는 2줄이었다
 * (ADR-0148 결정 당시). 인용이 카드의 **윗칸**으로 들어가면 머리 한 줄(「○○에게 답장」)
 * 아래에 원문 한 줄이 서는 것이 한 덩어리 카드의 모양이고, 줄 수를 확인한 앱(Telegram 일반
 * 답장, Buzz 입력창 배너)도 모두 1줄이다. 줄 수는 **웹·폰이 같은 한 값**이다(아래
 * [`QUOTE_EXCERPT_MAX_CHARS`]의 같은 이유) — 이 상수만 바꾸면 두 기기가 같이 따라간다.
 */
export const QUOTE_EXCERPT_MAX_LINES = 1;

/**
 * 한 줄이 몇 글자에서 잘리나.
 *
 * 두 값은 **웹과 폰이 같다**. ADR-0148이 "폰과 웹이 달라도 되는지"를 열어 두었고,
 * 답은 같아야 한다는 쪽이다: 인용 블록은 자기를 인용한 메시지 **위에** 앉으므로,
 * 원본이 답글보다 높으면 타임라인이 "원본을 다시 올렸다"로 읽힌다. 한 줄은 블록이
 * 종속적으로 남는 상한이고, 그 판단은 화면 폭이 아니라 대화의 모양에서 나오므로
 * 기기별로 갈릴 이유가 없다. 글자 수는 화면 폭 밖에서 재는 **문자 예산**이라 1줄이
 * 되어도 그대로다 — 폭이 모자라면 화면이 말줄임으로 자른다(웹 `truncate`, 폰
 * `numberOfLines`).
 */
export const QUOTE_EXCERPT_MAX_CHARS = 140;

/** 삭제된 원본이 인용된 자리. 우리 문장이므로 마크다운을 타지 않는다. */
export const QUOTE_DELETED_KEY = "timeline.quote.deleted" satisfies PlainMessageKey;

/**
 * 규칙 4 — 인용의 인용은 원본만 그린다. 두 번째 겹은 이 표시뿐이고, 대상 id가
 * 애초에 와이어에 없으므로(`quotesAnother`는 boolean이다) 계단을 만들 재료 자체가
 * 없다.
 */
export const QUOTE_NESTED_KEY = "timeline.quote.nestedMark" satisfies PlainMessageKey;

/**
 * 컴포저 칩과 행 액션이 쓰는 어휘. 스레드의 「답글」과 절대 겹치지 않는다.
 *
 * **「인용하기」가 아니라 「인용해서 답하기」다** (2026-08-05 양 클라 정본). 이 낱말은
 * 메뉴에서 「답글 달기」 **바로 옆**에 서므로, 무엇을 하는지만 말하면 두 항목이 「답을
 * 단다」로 똑같이 읽힌다. 갈리는 지점은 *답이 어디로 가는가*다 — 답글은 대화를
 * 스레드로 치우고, 인용은 본류에 남기면서 맥락만 끌어온다(ADR-0148의 핵심 문장).
 * 「해서 답하기」가 그 「본류에 남는다」를 낱말 안에 넣는다.
 */
export const QUOTE_ACTION_KEY = "timeline.quote.action" satisfies PlainMessageKey;
export const QUOTE_CANCEL_KEY = "timeline.quote.cancel" satisfies PlainMessageKey;
export const QUOTE_JUMP_KEY = "timeline.quote.jump" satisfies PlainMessageKey;

/**
 * 본문이 내용이 아닌 메시지 종류의 이름 (ADR-0148 미결 2).
 *
 * 에이전트의 긴 출력이 인용되면 `body`를 자르는 것은 답이 아니다. 도구 실행이나
 * diff의 `body`는 사람이 읽을 문장이 아니고, 우리가 `detail.rows`를 전부 펼치는
 * 문제를 인용 블록 안으로 한 번 더 들여오는 일이다. 종류를 말하고 원본으로 보낸다.
 */
const KIND_LABELS: Readonly<Record<string, PlainMessageKey>> = {
  tool_call: "timeline.quote.kindToolCall",
  tool_result: "timeline.quote.kindToolResult",
  diff: "timeline.quote.kindDiff",
  artifact: "timeline.quote.kindArtifact",
  approval_request: "timeline.quote.kindApproval",
  system: "timeline.quote.kindSystem",
};

/**
 * 종류를 아는 카드의 이름 (`props.kind` → 낱말, #1510).
 *
 * 위의 [`KIND_LABELS`]와 같은 물음의 두 번째 축이다. 저 표는 **메시지 타입**으로
 * 갈리지만, 카드 체계는 타입을 늘리지 않고 `props.kind` 로 갈린다(로그인 핸드오프·
 * 완료 리포트가 `message_type` enum 에 값을 더하지 않은 이유 — `loginHandoffCard.ts`
 * 머리말). 그래서 「본문이 내용이 아닌 메시지」가 타입만으로는 다 잡히지 않는다.
 *
 * 지금 한 줄인 것은 목록이 미완이라서가 아니라 **여기 올 자격이 하나뿐**이기
 * 때문이다: 자기 타입 라벨이 없는 타입(`text`)을 타면서 본문 없이 오는 카드가
 * 완료 리포트뿐이다(#1454). 승인 카드 가족(`login_handoff`)이나 세션 카드
 * (`work_session`)는 `approval_request`·`system` 을 타므로 타입 라벨이 먼저 답한다.
 *
 * 낱말은 카드가 스스로를 부르는 그 이름을 그대로 쓴다 — 인용이 카드와 다른 낱말을
 * 쓰면 「저기서 저것을 가리킨다」가 두 이름을 갖게 된다.
 */
const PROPS_KIND_LABELS: Readonly<Record<string, PlainMessageKey>> = {
  [COMPLETION_REPORT_KIND]: "timeline.quote.kindCompletionReport",
};

/**
 * 이름을 모르는 카드의 자리.
 *
 * 어댑터도 워커도 `props.kind` 를 새로 쓸 수 있고, 코어가 그 낱말을 모를 때가
 * 온다. 그때 「내용 없는 메시지」로 떨어뜨리면 **내용이 있는 것을 없다고** 말한다 —
 * 카드는 자기 내용을 `props` 에 들고 있다. 아는 만큼만 말한다: 카드다.
 */
export const QUOTE_CARD_KEY = "timeline.quote.kindCard" satisfies PlainMessageKey;

/**
 * 인용 블록이 그리는 것. `kind`는 세 갈래뿐이고 그 셋이 서로 배타인 것이 요점이다
 * — 「삭제됐다」와 「아직 못 불러왔다」를 한 상태로 뭉치면 화면이 삭제되지 않은
 * 메시지를 삭제됐다고 말하게 된다.
 */
export type QuoteBlock =
  | {
      kind: "ready";
      /** 원본의 id. 점프의 목적지. */
      targetId: string;
      /** 원본의 seq. 못 찾았을 때 「더 위쪽이다」를 사실로 말할 수 있게 한다. */
      targetSeq: number | null;
      authorMemberId: string;
      /** 표시할 줄. 종류 라벨이면 한 줄이다. */
      lines: string[];
      /** 잘렸다. 「원본으로 이동」이 있다는 뜻이 아니라, 이게 전부가 아니라는 뜻. */
      truncated: boolean;
      /** 규칙 4 — 이 원본이 또 무언가를 인용했다. 표시만. */
      quotesAnother: boolean;
      /** 원본이 수정된 뒤의 상태. 인용은 참조이므로 따라 바뀐 것이 맞다. */
      edited: boolean;
      /** 원본의 참조 자리표. 「○○ 님 요청」 글이면 가릴지 정할 때 읽는다(ADR-0241 D5). */
      refs?: readonly MessageRefStub[];
    }
  | {
      /** 원본이 지워졌다. 사본을 남기지 않는 것이 삭제의 뜻이다. */
      kind: "deleted";
      targetId: string;
      targetSeq: number | null;
      authorMemberId: string | null;
    }
  | {
      /**
       * 이 메시지는 무언가를 가리키는데, 그 무언가가 지금 이 화면에 없다.
       *
       * 실시간으로 도착한 인용 답글이 여기 온다(프레임에 `reply_to`가 없고, 원본이
       * 로드된 창 위쪽에 있는 경우). 「인용했다」는 참이므로 지우지 않고, 「무엇을」은
       * 모르므로 말하지 않는다.
       */
      kind: "unresolved";
      targetId: string;
      targetSeq: null;
    };

function normalizeLines(body: string): string[] {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * 인용 블록에 들어갈 줄과, 그것이 잘렸는지.
 *
 * 빈 줄을 버리는 이유: 인용이 쓸 수 있는 줄은 [`QUOTE_EXCERPT_MAX_LINES`]뿐이고, 원본이
 * 문단 사이를 빈 줄로 띄웠다면 그 빈 줄이 인용의 예산을 먹는다(첫 줄이 빈 줄인 메시지의
 * 인용이 빈 머리가 된다). 잘림 판정은 줄 수와 글자 수 **둘 다** 본다 — 한 줄에 500자를
 * 쓴 메시지는 줄 수로는 안 잘리지만 화면에서는 확실히 잘린다.
 */
export function quoteExcerpt(
  body: string,
  maxLines = QUOTE_EXCERPT_MAX_LINES,
  maxChars = QUOTE_EXCERPT_MAX_CHARS
): { lines: string[]; truncated: boolean } {
  const all = normalizeLines(body);
  if (all.length === 0) return { lines: [], truncated: false };
  const kept = all.slice(0, Math.max(1, maxLines));
  let truncated = kept.length < all.length;
  const lines: string[] = [];
  let budget = Math.max(1, maxChars);
  for (const line of kept) {
    if (budget <= 0) {
      truncated = true;
      break;
    }
    if (line.length > budget) {
      lines.push(line.slice(0, budget));
      truncated = true;
      budget = 0;
      continue;
    }
    lines.push(line);
    budget -= line.length;
  }
  return { lines, truncated };
}

/** 이 종류의 메시지가 인용됐을 때 본문 대신 말할 이름, 또는 null(본문을 쓴다). */
export function quotedKindKey(type: string): PlainMessageKey | null {
  return KIND_LABELS[type] ?? null;
}

/** 이 `props.kind` 카드가 인용됐을 때 말할 이름. 모르는 종류는 「카드 메시지」다. */
export function quotedPropsKindKey(propsKind: string): PlainMessageKey {
  return PROPS_KIND_LABELS[propsKind] ?? QUOTE_CARD_KEY;
}

/**
 * 이 인용이 실어 온 본문, **없으면 `undefined`** (이슈 #1498).
 *
 * 타입은 `body?: string`이라 말하지만 전선은 `"body": null`을 싣는다
 * (`momo_messaging::build_broadcast_payload`). 그리고 그 `null`이 여기 오는 길에
 * 정규화가 **한 줄도 없다**: `payloadToMessage`는 `p.body ?? undefined`로 접지만
 * 그것은 실시간 프레임 경로뿐이고, REST 페이지는 `isMessage`가 본문을 **보지 않은
 * 채** 통과시켜(`lib/api.ts`) 와이어 객체가 그대로 `Message`·`QuotedMessage`가 된다.
 * 선언 타입은 런타임 `null`을 막지 못한다 — `artifacts.ts`가 같은 사실로 타임라인을
 * 통째로 백지화했던 그 자리다(#1476).
 *
 * 이 파일에서 그 `null`은 던지지 않고 **조용히 틀렸다**. `=== undefined`로 묻던
 * 자리가 둘이었고 둘 다 샜다: 묘비 판정은 본문 없는 text를 못 알아봐 인용이 빈
 * 블록으로 서고, 로컬 행 → 인용 스냅샷은 `body: string | undefined`라고 선언된
 * 자리에 `null`을 실어 날랐다.
 *
 * **`null`까지만 부재로 접는다.** `''`와 공백뿐인 본문은 「본문이 없다」가 아니라
 * 「본문에 읽을 것이 없다」이고, 두 표면이 그 자리에 이미 다른 말을 세워 뒀다
 * (「내용 없는 메시지」 — 웹 `QuoteBlock.tsx`, 폰 `Quote.tsx`, 그리고 코어의
 * `PIN_EMPTY_BODY_TEXT`). 그 셋을 묘비로 접으면 화면이 **지워지지 않은 메시지를
 * 지워졌다고** 말한다 — ADR-0148이 가장 경계한 거짓말이고, 공백뿐인 본문의 인용은
 * 폰이 이미 「묘비가 아니므로 삭제라 말할 수 없다」로 못 박아 둔 경우다.
 * 그래서 `bodySlot.hasRenderableBody`는 묘비 판정이 아니라 **발췌가 비는 자리**에서
 * 지켜진다: `quoteExcerpt`의 `normalizeLines`가 줄마다 `trim`하고 빈 줄을 버리므로
 * 「줄이 하나도 없다」와 「읽을 글자가 없다」는 같은 답이고, `quote.test.ts`가 그
 * 일치를 못으로 박는다.
 */
function presentBody(body: string | null | undefined): string | undefined {
  return body ?? undefined;
}

/**
 * 이 인용이 실어 온 카드 종류, **없거나 낱말이 아니면 `undefined`** (#1510).
 *
 * `body`를 [`presentBody`]로 한 번만 읽는 것과 같은 이유로 여기 있다: `props.kind`는
 * 두 경로로 들어오고(서버가 푼 `QuotedMessage.propsKind`, 화면의 행이 들고 있는
 * `Message.props`), 두 자리에서 각자 읽으면 「카드인가」가 경로마다 다른 답을 갖는다.
 *
 * 선언 타입은 `string`이지만 `Message.props`는 `Record<string, unknown>`이라
 * 런타임 값이 무엇이든 될 수 있다. 문자열이 아닌 `kind`는 **없는 것으로 접는다** —
 * 있다고 읽으면 카드도 아닌 행이 묘비 판정을 빠져나가고, 그것은 이 이슈가 고치는
 * 거짓말의 반대 방향 거짓말이다.
 */
function presentPropsKind(kind: unknown): string | undefined {
  return typeof kind === "string" && kind !== "" ? kind : undefined;
}

/**
 * 이 인용이 묘비인가.
 *
 * `body`와 `propsKind`는 호출자가 [`presentBody`]·[`presentPropsKind`]로 이미 한 번
 * 읽은 값이다 — 같은 사실을 두 번 읽으면 두 물음이 갈라지고, 갈라진 둘 중 하나만
 * 고쳐지는 것이 이 파일이 겪은 결함이다.
 */
function isDeletedQuote(
  quoted: QuotedMessage,
  body: string | undefined,
  propsKind: string | undefined
): boolean {
  if (quoted.state === "deleted") return true;
  if (quoted.deletedAtMs !== undefined) return true;
  // 본문이 아예 없는 text는 tombstone이다 (서버가 `body`를 뺀다 — 키를 빼든 `null`을
  // 싣든 「본문이 없다」는 같은 사실이다). 종류 라벨이 있는 메시지는 본문이 없어도
  // 지워진 것이 아니다.
  //
  // **카드도 아니다** (#1510). 카드 메시지는 `type: "text"` + 본문 없음으로 오고
  // (#1454 완료 리포트 — 카드가 곧 메시지라서 본문이 없다), 그 셋만 보면 묘비와
  // 글자 하나 다르지 않다. 그래서 이 벨트는 카드를 「삭제된 메시지」로 세웠다.
  // `props.kind`가 있다는 것은 이 행이 **자기 내용을 다른 칸에 들고 있다**는 뜻이고,
  // 서버는 묘비에 그 신호를 싣지 않는다(투영이 `state='deleted'`를 NULL로 접는다).
  return quoted.type === "text" && body === undefined && propsKind === undefined;
}

/** 서버가 풀어 준 인용 하나를 블록으로. */
export function quoteBlockFrom(
  formatMessage: LocaleService["formatMessage"],
  quoted: QuotedMessage
): QuoteBlock {
  // 본문은 여기서 **한 번만** 읽는다: 묘비 판정과 발췌가 같은 값을 본다.
  const body = presentBody(quoted.body);
  const propsKind = presentPropsKind(quoted.propsKind);
  if (isDeletedQuote(quoted, body, propsKind)) {
    return {
      kind: "deleted",
      targetId: quoted.id,
      targetSeq: quoted.seq,
      authorMemberId: quoted.authorMemberId,
    };
  }
  // 라벨은 두 축에서 나온다(`KIND_LABELS`/`PROPS_KIND_LABELS` 머리말). 타입이 먼저
  // 답하고, 답하지 못한 타입(`text`)에서만 카드 종류를 묻는다. 그리고 카드 종류는
  // **읽을 본문이 없을 때만** 말한다 — 요약을 쓴 완료 리포트에서 그 요약이 카드
  // 이름으로 덮이면, 인용이 원본의 문장 대신 분류명을 가리키게 된다.
  const labelKey =
    quotedKindKey(quoted.type) ??
    (propsKind !== undefined && !hasRenderableBody(body)
      ? quotedPropsKindKey(propsKind)
      : null);
  const label = labelKey === null ? null : formatMessage(labelKey);
  // 인용은 사본이다: 초대 코드는 싣지 않는다(ADR-0243 D12). 서버가 푼 인용은 이미 가려져 있고, 화면의 행에서 푼 것은 여기서 가린다.
  const excerpt =
    label === null
      ? quoteExcerpt(copyWithoutInvites(body ?? "", formatMessage))
      : { lines: [label], truncated: false };
  return {
    kind: "ready",
    targetId: quoted.id,
    targetSeq: quoted.seq,
    authorMemberId: quoted.authorMemberId,
    lines: excerpt.lines,
    truncated: excerpt.truncated,
    quotesAnother: quoted.quotesAnother === true,
    edited: quoted.state === "edited" || quoted.editedAtMs !== undefined,
    ...(quoted.refs === undefined ? {} : { refs: quoted.refs }),
  };
}

/**
 * 화면에 이미 있는 행 하나를 인용 블록으로 (실시간 프레임 경로).
 *
 * 여기서 만드는 `QuotedMessage`는 **서버가 준 것과 같은 모양이어야 한다** — 이
 * 함수의 존재 이유가 「프레임에는 `reply_to`가 없다」이고, 두 경로가 다른 모양을
 * 만들면 같은 원본이 실시간에 도착했을 때와 새로고침한 뒤에 다르게 읽힌다.
 * 그래서 본문도 [`presentBody`]를 지나서만 실린다: 로컬 행의 런타임 `null`을 그대로
 * 옮기면 `body: string | undefined`라고 선언된 자리에 `null`이 앉고, 그 `null`은
 * 묘비 판정을 지나쳐 빈 인용 블록이 된다(#1498).
 *
 * **카드 신호도 같은 이유로 옮긴다** (#1510). 서버가 인용에 `propsKind`를 싣는 그
 * 사실을 로컬 행은 `props.kind`로 이미 들고 있다(실시간 프레임도 `props`를 나른다 —
 * `realtimeEvents.payloadToMessage`). 여기서 옮기지 않으면 본문 없는 카드가
 * **실시간으로 도착했을 때만** 묘비로 서고, 새로고침하면 멀쩡해진다 — 같은 원본이
 * 두 경로에서 다르게 읽히는 것이 이 함수가 막으라고 있는 그 결함이다.
 */
function quoteBlockFromLocal(
  formatMessage: LocaleService["formatMessage"],
  message: Message
): QuoteBlock {
  const body = presentBody(message.body);
  const propsKind = presentPropsKind(message.props?.["kind"]);
  return quoteBlockFrom(formatMessage, {
    id: message.id,
    seq: message.seq,
    authorMemberId: message.authorMemberId,
    type: message.type,
    ...(body === undefined ? {} : { body }),
    ...(propsKind === undefined ? {} : { propsKind }),
    state: message.state ?? "sent",
    ...(message.editedAtMs === undefined ? {} : { editedAtMs: message.editedAtMs }),
    ...(message.deletedAtMs === undefined
      ? {}
      : { deletedAtMs: message.deletedAtMs }),
    ...(message.refs === undefined ? {} : { refs: message.refs }),
    // 로컬 행이 또 무엇을 인용했는지는 그 행의 `replyToId`가 말해 준다. 대상의
    // 대상까지는 여전히 그리지 않는다 — 표시만이다(규칙 4).
    quotesAnother: message.replyToId !== undefined,
  });
}

/**
 * 이 메시지가 그려야 할 인용 블록, 또는 null.
 *
 * **여기서 네트워크 요청은 일어나지 않는다.** 두 재료만 쓴다: 서버가 페이지에
 * 동봉한 `replyTo`, 그리고 호출자가 이미 들고 있는 같은 채널의 행들. 인용을 풀기
 * 위해 fetch를 한 번이라도 하면 채널 하나 여는 데 N+1이 되고, 서버가 LEFT JOIN으로
 * 이미 갚아 둔 값을 두 번 사는 일이다.
 *
 * `loaded`는 「id로 행을 찾는다」 하나만 요구한다(배열 순회든 Map이든 호출자 사정).
 */
export function resolveQuote(
  formatMessage: LocaleService["formatMessage"],
  message: Pick<Message, "replyToId" | "replyTo">,
  loaded?: (messageId: string) => Message | undefined
): QuoteBlock | null {
  const targetId = message.replyToId;
  if (targetId === undefined) return null;
  if (message.replyTo !== undefined) return quoteBlockFrom(formatMessage, message.replyTo);
  const local = loaded?.(targetId);
  if (local !== undefined) return quoteBlockFromLocal(formatMessage, local);
  return { kind: "unresolved", targetId, targetSeq: null };
}

// =============================================================================
// 바로 위를 가리키는 에이전트의 인용은 그리지 않는다 (#5357, owner 2026-11-05).
//
// 에이전트가 본류에서 답하면 답한 메시지를 `reply_to_id`로 가리킨다(ADR-0148 규칙 6).
// 1:1 DM처럼 답이 질문 바로 다음에 놓이면, 인용 블록은 **바로 위에 보이는 말을 한 번 더
// 보여 줄 뿐**이다. 인용은 「저기서 저 말을 했다」를 주장하는 장치인데, 저기가 바로
// 위이면 주장할 거리가 없다 — 정보를 더할 때만 보여야 한다.
//
// **그리는 쪽의 규칙이다. 데이터는 그대로다.** `reply_to_id`도 서버가 풀어 주는
// `replyTo`도 건드리지 않고, 알림(규칙 5)·점프는 그 id를 계속 읽는다(「답함」 칩은 #5382로 없어졌다).
// 지우는 것은 블록을 그리는 마지막 한 걸음뿐이라서 [`resolveQuote`]는 그대로이고,
// 걸러 내지 않은 블록이 필요한 길(폰의 위임 줄이 원문을 읽는 자리)이 그대로 산다.
//
// 거르는 조건은 **셋이 모두 참일 때뿐**이다 — 하나라도 거짓이면 지금 그대로 그린다:
//
//   1. 이 행을 쓴 쪽이 에이전트다. 사람이 직접 고른 인용은 「이 말에 답한다」는 뜻을
//      사람이 골라서 정한 것이므로, 바로 위여도 그 선택을 지우지 않는다.
//   2. 블록이 `ready`다. 지워진 원본(`deleted`)과 못 푼 인용(`unresolved`)은 **원본이
//      말해 줄 수 없는 자리**를 인용이 대신 말하는 갈래라서, 바로 위에 무엇이 서 있든
//      이 블록이 가진 정보가 다르다.
//   3. 인용 대상이 **같은 목록에서 이 행 바로 위에 그려진 메시지**다. 사이에 다른 말이
//      하나라도 끼면 인용은 다시 정보를 더하므로 그대로 보인다.
//
// 「바로 위」는 목록 하나가 정한다 — 본류는 본류 목록에서, 스레드는 루트와 답글을 이은
// 목록에서 센다. 그 계산이 [`messageAboveIds`]이고, 웹·폰의 목록이 같은 함수를 쓴다.
//
// ## 스레드 root를 가리키는 인용도 그리지 않는다 (#5381, 요청 고리 §4.2)
//
// 위 셋과 **다른 규칙**이 같은 함수 안에 하나 더 선다. 스레드 화면에서는 root가 맨 위에
// 늘 그려져 있다(웹 `ThreadPanel`의 첫 행, 폰 스레드 목록의 첫 행). 그 안의 답이 root를
// 인용하면 인용은 **화면 맨 위에 서 있는 말을 한 번 더** 보여 줄 뿐이다 — 채널의 답이
// 트리거 아래 스레드로 모이면(#4646) 모든 답이 root를 가리키므로 이 군더더기가 답마다
// 반복된다. 조건은 하나다: **인용 대상 id가 이 스레드의 root id다.**
//
//   - **작성자를 묻지 않는다.** 위 규칙 1이 에이전트만 보는 것은 「사람이 직접 골랐다」를
//     지키려는 것인데, 스레드 안에서 root를 인용하는 길은 사람에게 없다(스레드 화면에는
//     「인용해서 답하기」가 없다 — 결과가 그 패널 뒤 입력창에 떨어져 눈에 안 보인다). 이
//     자리의 인용은 사람이 고른 것이 아니라 스레드에 답이 달린다는 사실의 반복이다.
//   - **블록 갈래를 묻지 않는다.** 위 규칙 2는 「원본이 말해 줄 수 없는 자리」를 지키는데,
//     root는 **지금 그 화면에 있다.** 실시간 프레임에는 `reply_to`가 없어서 스레드 안의
//     새 답은 `unresolved`(「이 화면에 없습니다」)로 오는데, root가 바로 위에 보이는 화면에서
//     그 문장은 거짓이다. 지워진 root(`deleted`)도 첫 행이 이미 묘비로 말한다.
//   - **본류에서는 걸지 않는다.** `threadRootId`는 스레드 화면의 목록만 넘긴다. 같은 답이
//     본류(스레드 밖)에서 읽히면 이 규칙이 아니라 위 규칙들과 인용의 원래 뜻이 판단한다.
// =============================================================================

/**
 * 이 인용이 **이 스레드의 root**를 가리키나 (#5381). `threadRootId`가 없으면(스레드 화면이
 * 아니다) 언제나 `false`다. id는 와이어의 대소문자를 접어 비교한다.
 */
export function isQuoteOfThreadRoot(
  block: QuoteBlock | null,
  threadRootId: string | undefined
): boolean {
  if (block === null || threadRootId === undefined) return false;
  return isQuoteTarget(block, threadRootId);
}

/**
 * 이 행의 인용을 그리지 않아도 되는가.
 *
 *   - 스레드 화면에서 인용 대상이 그 스레드의 root다 (#5381, [`isQuoteOfThreadRoot`]).
 *   - 에이전트의 답이 바로 위 메시지를 가리킨다 (#5357).
 *
 * `true`이면 호출자는 인용 블록을 그리지 **않고**, 그 블록을 말하던 자리(화면 낭독의
 * 「인용」 문장·「인용한 원본으로 이동」 동작)도 함께 내려야 한다 — 그리지 않는 블록을
 * 읽어 주면 귀로는 보이지 않는 것이 들린다.
 *
 * 에이전트인지는 여기서 정한다. 호출자가 각자 `kind === "agent"`를 적으면 두 기기가
 * 「에이전트」를 다르게 읽을 길이 열리고, 이 규칙이 갈리는 곳은 그 한 줄이다. 명부에
 * 없는 저자(아직 못 불러왔거나 나간 멤버)는 에이전트라고 말할 수 없으므로 거르지 않는다.
 */
export function isQuoteRedundant(
  block: QuoteBlock | null,
  row: {
    directory: Directory;
    authorMemberId: string;
    /** 같은 목록에서 이 행 바로 위에 그려진 메시지의 id. 없으면 `undefined`. */
    aboveMessageId: string | undefined;
    /** 이 행이 서 있는 **스레드 화면의 root id**. 스레드가 아닌 목록(본류)은 넘기지 않는다. */
    threadRootId?: string | undefined;
  }
): boolean {
  // 스레드 root는 작성자도 블록 갈래도 묻지 않는다(위 머리말). 아래 규칙들보다 먼저다.
  if (isQuoteOfThreadRoot(block, row.threadRootId)) return true;
  if (block === null || block.kind !== "ready") return false;
  if (row.aboveMessageId === undefined) return false;
  if (memberFor(row.directory, row.authorMemberId)?.kind !== "agent") {
    return false;
  }
  return isQuoteTarget(block, row.aboveMessageId);
}

/**
 * 머리 「{이름}에게 답장」이 부를 저자의 id, **이름을 말할 수 없으면 `null`** (#5381).
 *
 * `unresolved`는 대상이 어느 메시지인지만 알고 쓴 사람은 모른다. 지워진 원본도 저자를
 * 잃었을 수 있다(`authorMemberId: null`). 그때 머리는 이름 없는 문장(「메시지에 답장」)을
 * 말한다 — 이름을 지어내지 않는다. 웹·폰이 같은 판정을 읽어 두 기기가 같은 자리에서 같은
 * 문장을 고른다(`timeline.quote.head` / `timeline.quote.headUnnamed`).
 */
export function quoteHeadAuthorId(block: QuoteBlock): string | null {
  return block.kind === "unresolved" ? null : block.authorMemberId;
}

/** 이웃을 끊지 않는 목록 항목: 말이 아니라 구분선이다. */
const TRANSPARENT_ITEM_KINDS: ReadonlySet<string> = new Set([
  "day",
  "unread",
  "recovery",
]);

/**
 * 목록의 각 메시지 행 **바로 위에 그려진 메시지**의 id (소문자 id → 소문자 id).
 *
 * `items`는 **그리는 목록 그대로**여야 한다 — 접기·가리기를 다 거친 뒤의 배열이다.
 * 메시지 배열에서 이웃을 세면 화면이 가린 행(접힌 알림, 닫힌 도구 호출)을 사이의
 * 말로 세어 버리고, 화면이 접은 묘비를 건너뛴다. 「바로 위」는 눈이 본 이웃이다.
 *
 * 세는 법은 셋이다:
 * - **메시지**(`kind: "message"`)가 이웃이다. 시스템 줄과 접힌 묘비도 메시지다 — 사이에
 *   말이 하나 끼어 있다는 사실은 줄의 종류와 상관이 없다.
 * - **구분선**(날짜·안 읽음·재연결)은 투명하다. 구분선은 말이 아니어서, 질문과 답 사이에
 *   「새 메시지」 선이 서도 답은 여전히 질문 바로 다음 말이다.
 * - 그 밖의 행(보내는 중인 에코·작업 중 자리·채널 소개)은 **벽**이다. 사이에 눈에 보이는
 *   무언가가 서 있는데 「바로 위」라고 말하면 인용을 지운 자리가 비어 보인다. 벽 다음의
 *   메시지는 이웃이 없다.
 *
 * 맨 위 메시지는 표에 오르지 않는다(`get`이 `undefined`).
 */
export function messageAboveIds(
  items: readonly { kind: string; message?: Pick<Message, "id"> }[]
): ReadonlyMap<string, string> {
  const above = new Map<string, string>();
  let previous: string | undefined;
  for (const item of items) {
    if (item.kind === "message" && item.message !== undefined) {
      const id = item.message.id.toLowerCase();
      if (previous !== undefined) above.set(id, previous);
      previous = id;
    } else if (!TRANSPARENT_ITEM_KINDS.has(item.kind)) {
      previous = undefined;
    }
  }
  return above;
}

/**
 * 인용을 걸어 둔 컴포저의 상태. `body`가 아니라 이미 만든 블록을 들고 다니는 이유:
 * 칩이 그리는 것과 본류의 인용 블록이 그리는 것이 같은 규칙에서 나와야, 보내기
 * 전에 본 것과 보낸 뒤에 보이는 것이 어긋나지 않는다.
 */
export interface QuoteDraft {
  targetId: string;
  targetSeq: number | null;
  authorMemberId: string;
  block: QuoteBlock;
}

/**
 * 이 메시지를 인용할 수 있나.
 *
 * 삭제된 메시지는 인용하지 않는다 — 서버는 tombstone을 대상으로 받아 주지만
 * (`validate_quote_target_in_tx`가 행의 존재만 본다), 그렇게 만든 인용은 태어날
 * 때부터 「삭제된 메시지」다. 실패하지 않는다고 해서 제안할 이유는 아니다.
 *
 * `rootId`는 보지 않는다. 규칙 1이 둘을 배타로 두지 않았고, 스레드 안에서 그
 * 스레드의 특정 답글을 인용하는 것이 ADR이 직접 든 예다.
 */
export function canQuoteMessage(message: Message): boolean {
  if (message.state === "deleted") return false;
  return true;
}

/** 행 하나를 컴포저에 걸 인용 초안으로. 걸 수 없으면 null. */
export function quoteDraftFor(
  formatMessage: LocaleService["formatMessage"],
  message: Message
): QuoteDraft | null {
  if (!canQuoteMessage(message)) return null;
  return {
    targetId: message.id,
    targetSeq: message.seq,
    authorMemberId: message.authorMemberId,
    block: quoteBlockFromLocal(formatMessage, message),
  };
}

/**
 * 인용을 건 채로 채널을 옮기거나 원본이 지워졌다. 초안을 버려야 하나.
 *
 * 컴포저는 채널 표면 안에 살지만 인용 대상은 **행**이라, 그 행이 사라지는 길이
 * 두 개 있다: 채널 이동(이 초안은 다른 방의 것이다)과 원본 삭제(규칙 2가 같은
 * 채널을 요구하므로 서버가 받아는 주지만, 보내면 태어날 때부터 tombstone이다).
 */
export function quoteDraftStillValid(
  draft: QuoteDraft,
  lookup: (messageId: string) => Message | undefined
): boolean {
  const current = lookup(draft.targetId);
  // 창 밖으로 스크롤돼 로드에서 빠진 것은 사라진 것이 아니다: 서버는 여전히 그
  // 행을 알고, 인용은 id로 걸린다. 「지워진 것을 봤다」만 무효로 만든다.
  if (current === undefined) return true;
  return canQuoteMessage(current);
}

/** 두 id가 같은 메시지를 가리키나 (와이어 대소문자 접기). */
export function isQuoteTarget(block: QuoteBlock, messageId: string): boolean {
  return uuidEq(block.targetId, messageId);
}
