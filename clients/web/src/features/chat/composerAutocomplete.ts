import type { LocaleService } from "@momo/core/i18n";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import type { CatalogEmoji, SkinTone } from "@/features/emoji/catalog";
import { displayGlyph } from "@/features/emoji/catalog";
import { EMOJI_CATALOG_COPY } from "@/features/emoji/copy";
import { filterEmojis, normalizeEmojiQuery } from "@/features/emoji/search";
import type { ComposerInsertion } from "./composerInsertion";
import type {
  CommandIcon,
  LocalCardArgs,
} from "@momo/core/features/commands/registry";
import { mentionAnnotation } from "@momo/core/features/ai/aiMention";
import { nameMatchTier } from "@momo/core/features/channels/nameSearch";
import { compareChannelNames } from "@momo/core/features/channels/nameCollation";
import {
  aliasHint,
  matchedAlias,
  preferredMentionName,
} from "@momo/core/features/routing/helperAliases";
import { slashCandidates } from "@momo/core/features/commands/slash";

// =============================================================================
// 컴포저 자동완성의 **한 기계** (#1930).
//
// `@`·`#`·`:` 는 서로 다른 세 기능이 아니라 한 문법의 세 글자다. 참조한 buzz 는
// 트리거마다 파일을 하나씩 두었고(MentionAutocomplete / ChannelAutocomplete /
// EmojiAutocomplete), 그 갈라짐의 대가는 앵커 규율이 세 벌이 되는 것이다 —
// `@` 쪽만 고치면 `#` 은 옛 규칙으로 남고, 둘의 차이는 아무 시험도 보지 않는다.
//
// 그래서 여기에는 파서가 하나, 후보 행 모양이 하나, (호출측의) 키보드 처리가
// 하나뿐이다. 트리거별 차이는 **데이터**로만 존재한다: 후보 소스와 삽입
// 직렬화, 그리고 최소 질의 길이. 새 트리거를 하나 더 열고 싶으면 아래 표에 줄을
// 하나 더하고 후보 빌더를 하나 쓰면 되고, 파서를 다시 쓸 일은 없다.
// =============================================================================

export type ComposerTriggerKind = "mention" | "channel" | "emoji" | "command";

/**
 * 후보 소스가 **비동기**인 트리거가 드는 문장 (design-review #1930 H-2).
 *
 * `@`·`#` 의 후보는 이미 받아 둔 스토어에서 즉시 온다. `:` 만 다르다 — 카탈로그
 * 는 176KB 청크이고 `:` 질의가 처음 열릴 때 dynamic import 된다. 그래서 이
 * 트리거에만 「아직 없다」와 「없다」가 서로 다른 사실이고, 그 차이를 화면이
 * 말하지 않으면 같은 키 입력의 결과를 네트워크 경주가 정한다.
 *
 * 그 차이는 트리거 **데이터**로 산다(계약 ①). 목록 기계는 이 값이 있는 트리거
 * 에서만 로딩·오류·무결과를 그리고, `@`·`#` 는 예전처럼 후보가 없으면 아무것도
 * 그리지 않는다.
 */
/** 키 표다(#6058): 목록이 그릴 때 `formatMessage`로 푼다. */
export interface ComposerDeferredCopy {
  error: PlainMessageKey;
  offline: PlainMessageKey;
  retry: PlainMessageKey;
  emptyHeadline: PlainMessageKey;
  emptyDetail: PlainMessageKey;
}

/**
 * 목록이 지금 그릴 것. `ready` 는 후보 목록(0줄이면 아무것도 아니다)이고,
 * 나머지 셋은 비동기 소스를 든 트리거에서만 생긴다.
 */
export type ComposerListStatus = "ready" | "loading" | "error" | "empty";

export interface ComposerTriggerSpec {
  kind: ComposerTriggerKind;
  /** 이 질의를 여는 한 글자. */
  char: string;
  /**
   * 트리거 뒤 최소 글자 수. 이보다 짧으면 질의가 아예 열리지 않는다.
   *
   * `:` 만 2를 요구한다. 콜론 한 글자로 이모지 카탈로그(실측 1914칸)가 통째로
   * 열리는 것은 자동완성이 아니라 사고이고, 피커가 같은 자리에서 같은 판정을
   * 이미 내려 두었다(`isEmojiSearchQuery`, design-review #1746 H-2).
   */
  minQuery: number;
  /** listbox 의 접근 이름. */
  listLabelKey: PlainMessageKey;
  /** DOM id·testid 의 조각. */
  slug: string;
  /**
   * 후보 소스가 비동기라는 사실과, 그때 화면이 할 말. 없으면 동기 소스다.
   *
   * 문장은 피커가 이미 쓰던 것이다(`features/emoji/copy.ts`) — 같은 사고를 두
   * 표면이 다른 말로 설명하지 않게.
   */
  deferred?: ComposerDeferredCopy;
  /**
   * 이 트리거가 어디서 열리는가. 없으면 `@`·`#`·`:`의 규칙(줄 시작이거나 공백
   * 뒤)이다. `message-start`는 **메시지 맨 앞**(인덱스 0)에서만 연다 — `/`가
   * 그렇다(#2942 GC-1). 문장 중간의 `/`는 경로·`and/or`·날짜의 글자이고, 거기서
   * 명령 목록이 뜨면 평범한 문장이 자동완성 창을 끌고 다닌다.
   *
   * 맨 앞 트리거는 질의 안의 **공백 하나**를 허락한다: `/연결 claude`의 인자가
   * 그 공백 뒤에 산다. 공백 둘부터는 명령이 아니라 문장이다.
   */
  anchor?: "message-start";
}

export const COMPOSER_TRIGGER_SPECS: readonly ComposerTriggerSpec[] = [
  {
    kind: "mention",
    char: "@",
    minQuery: 0,
    listLabelKey: "chat.autocomplete.mentionLabel",
    slug: "mention",
  },
  {
    kind: "channel",
    char: "#",
    minQuery: 0,
    listLabelKey: "chat.autocomplete.channelLabel",
    slug: "channel",
  },
  {
    kind: "emoji",
    char: ":",
    minQuery: 2,
    listLabelKey: "chat.autocomplete.emojiLabel",
    slug: "emoji",
    deferred: EMOJI_CATALOG_COPY,
  },
  {
    // 네 번째 줄 (#2942 GC-1). 후보는 레지스트리의 `client` 명령에서만 온다
    // (`@momo/core/features/commands/slash`). 알 수 없는 `/무엇`은 후보가 없어
    // 목록이 서지 않고, ↵는 평문 전송이다.
    kind: "command",
    char: "/",
    minQuery: 0,
    listLabelKey: "chat.autocomplete.commandLabel",
    slug: "command",
    anchor: "message-start",
  },
];

const SPEC_BY_CHAR = new Map(
  COMPOSER_TRIGGER_SPECS.map((spec) => [spec.char, spec])
);

/** 맨 앞 트리거의 질의: 줄바꿈 없음, 공백은 하나까지(`/연결 claude`). */
const MESSAGE_START_QUERY = /^[^\s]*(?: [^\s]*)?$/;

const SPEC_BY_KIND = new Map(
  COMPOSER_TRIGGER_SPECS.map((spec) => [spec.kind, spec])
);

export function composerTriggerSpec(kind: ComposerTriggerKind): ComposerTriggerSpec {
  const spec = SPEC_BY_KIND.get(kind);
  if (!spec) throw new Error(`Unknown composer trigger: ${kind}`);
  return spec;
}

/** 멘션과 같은 상한을 셋이 함께 쓴다. 목록 하나가 화면을 덮지 않는 길이. */
export const COMPOSER_CANDIDATE_LIMIT = 6;

export interface ComposerTriggerQuery {
  kind: ComposerTriggerKind;
  /** 질의를 연 트리거 글자의 인덱스. */
  start: number;
  text: string;
}

/**
 * `@` 질의. `mentionQueryAt` 이 돌려주는 모양이다.
 *
 * #1930 이전에는 선택 서식 트레이(#1902)가 이 모양으로 읽었지만, 지금 트레이는
 * `composerTriggerQueryAt` 을 직접 부른다(`composerFormat.ts`). 남은 호출자는
 * 시험뿐이고 그것이 이 타입이 사는 이유다 — 아래 `mentionQueryAt` 참조.
 */
export interface MentionQuery {
  start: number;
  text: string;
}

const FENCE_LINE = /^\s{0,3}```/;

/**
 * 이 자리가 코드 서식 **안**인가.
 *
 * 서식 트레이(#1902)가 넣는 두 가지를 본다: 인라인 코드 `` `…` `` 와 ```` ``` ````
 * 블록. 코드 안에서 `@`·`#`·`:` 는 사람이 부르는 이름이 아니라 코드의 글자이고,
 * 거기서 목록이 뜨면 붙여넣은 로그 한 줄이 자동완성 창을 계속 띄운다.
 *
 * 인덱스는 **트리거 글자의 자리**를 받는다. 캐럿이 아니라 트리거를 묻는 이유는
 * `` `npm run build` @her `` 처럼 코드가 이미 닫힌 뒤의 멘션은 코드가 아니기
 * 때문이다 — 그 판정은 트리거가 어디 섰는지로만 갈린다.
 */
export function isComposerCaretInCode(value: string, index: number): boolean {
  const at = Math.min(Math.max(index, 0), value.length);
  const lineStart = value.lastIndexOf("\n", at - 1) + 1;
  let fenceOpen = false;
  for (const line of value.slice(0, lineStart).split("\n")) {
    if (FENCE_LINE.test(line)) fenceOpen = !fenceOpen;
  }
  if (fenceOpen) return true;
  const line = value.slice(lineStart, at);
  // 여는 펜스 줄 자체(```` ```sh ````)도 본문이 아니다.
  if (FENCE_LINE.test(line)) return true;
  let ticks = 0;
  for (const char of line) {
    if (char === "`") ticks += 1;
  }
  return ticks % 2 === 1;
}

/**
 * 캐럿에 열려 있는 자동완성 질의, 없으면 null. **세 트리거의 유일한 파서다.**
 *
 * 규율은 멘션이 쓰던 것 그대로이고 셋이 함께 쓴다:
 *
 * 1. 질의에는 공백이 없다. 캐럿에서 뒤로 훑다 공백을 먼저 만나면 열린 질의가 없다.
 * 2. 트리거는 줄 시작이거나 공백 뒤에서만 연다(비공백 캐럿 앵커). 그래서
 *    `person@example.com` 도 `issue#1930` 도 질의가 아니다.
 * 3. 앵커에 실패한 트리거 글자는 **평범한 본문**이므로 거기서 멈추지 않고 계속
 *    뒤로 훑는다. `@hermes:` 를 칠 때 콜론 하나가 열려 있던 멘션 목록을 죽이면
 *    안 되고, 이 한 줄이 그것을 막는다.
 * 4. 코드 서식 안이면 열지 않는다(`allowInCode` 로만 끈다 — 아래 참조).
 * 5. `anchor: "message-start"` 트리거(`/`)는 인덱스 0에서만 연다. 다른 자리의
 *    그 글자는 3번처럼 평범한 본문이다. 1번의 예외도 이 트리거만 갖는다: 위
 *    훑기가 공백에서 멈춘 뒤, 본문이 그 글자로 시작하면 **맨 앞부터 캐럿까지**를
 *    질의로 한 번 더 본다(`MESSAGE_START_QUERY`). 훑기가 먼저인 이유는
 *    `/연결 @her`처럼 명령 뒤에 친 멘션이 멘션으로 열려야 하기 때문이다.
 */
export function composerTriggerQueryAt(
  value: string,
  caret: number,
  options?: {
    /**
     * 코드 억제를 끈다. 문법만 묻는 자리(`mentionQueryAt`)를 위한 것이고,
     * 자동완성 기계도 서식 트레이도 쓰지 않는다 — 제품 코드에서 이 옵션을 켜는
     * 호출자는 없다(#1930 N-1 실측).
     */
    allowInCode?: boolean;
  }
): ComposerTriggerQuery | null {
  const end = Math.min(Math.max(caret, 0), value.length);
  for (let at = end - 1; at >= 0; at -= 1) {
    const char = value[at];
    if (/\s/.test(char)) return messageStartQuery(value, end);
    const spec = SPEC_BY_CHAR.get(char);
    if (spec === undefined) continue;
    if (spec.anchor === "message-start") {
      if (at !== 0) continue;
    } else if (at > 0 && !/\s/.test(value[at - 1])) {
      continue;
    }
    const text = value.slice(at + 1, end);
    if (text.length < spec.minQuery) return null;
    if (options?.allowInCode !== true && isComposerCaretInCode(value, at)) {
      return null;
    }
    return { kind: spec.kind, start: at, text };
  }
  return null;
}

/** 규율 5의 두 번째 눈: 맨 앞 트리거가 공백 하나를 넘겨 열려 있는가. */
function messageStartQuery(value: string, end: number): ComposerTriggerQuery | null {
  const spec = SPEC_BY_CHAR.get(value[0] ?? "");
  if (spec === undefined || spec.anchor !== "message-start") return null;
  const text = value.slice(1, end);
  if (!MESSAGE_START_QUERY.test(text)) return null;
  return { kind: spec.kind, start: 0, text };
}

/**
 * 캐럿의 `@` 질의, 없으면 null. 같은 기계에서 멘션만 갈라 본다.
 *
 * **소비자는 시험이다** (#1930 N-1). 앞 판 주석은 선택 서식 트레이를 소비자로
 * 지목했지만 트레이는 `composerTriggerQueryAt` 을 직접 부르고(`composerFormat.ts`),
 * 그 전환에는 관측 가능한 결과가 하나 붙어 있다: 코드 서식 **안** 의 선택에서
 * 이제 트레이가 뜬다(전엔 코드 안이라 목록도 없는데 `@` 를 낀 선택이면 트레이도
 * 잃었다). 그 사실은 `composerFormat.test.ts` 가 적는다.
 *
 * 그래도 이 함수를 지운다는 뜻은 아니다. `@` 회귀 0(계약 ②)을 재는 정본 시험표가
 * 이 모양을 그대로 들고 있고, 그 표가 #1930 이전 값과 한 글자도 다르지 않다는
 * 사실이 통합의 증거다. 코드 억제를 끄는 것도 그래서다 — 이 함수가 답하는 것은
 * 「지금 멘션을 치는 중인가」라는 **문법** 질문이지 「목록을 열까」가 아니다.
 */
export function mentionQueryAt(value: string, caret: number): MentionQuery | null {
  const query = composerTriggerQueryAt(value, caret, { allowInCode: true });
  if (query === null || query.kind !== "mention") return null;
  return { start: query.start, text: query.text };
}

/**
 * 후보 행의 격을 말하는 글리프. 지금은 비공개 방 하나다.
 *
 * 사이드바·⌘K 가 이미 쓰는 그 자물쇠이고, 거기서 자물쇠는 `#` 를 **대신한다**
 * (`#이름` 은 이 제품에서 공개 방의 표기다). 목록 기계는 글리프를 문자열로 들지
 * 않는다 — 아이콘은 표면의 것이고, 후보는 어느 격인지만 말한다.
 */
export type ComposerCandidateMark = "private-channel";

/** 멘션 후보 아래 보조 줄과 오른쪽 칩. `mentionAnnotation` 의 결과 그대로다. */
export interface ComposerAgentAnnotation {
  /** `쓰는 AI · 부를 수 있는 사람` (+ 맥 꺼짐 · 문의 중 꼬리). */
  line: string;
  badge: string | null;
  /** 보는 사람이 못 부른다: 자물쇠 + 흐리게. 고르는 것은 막지 않는다. */
  locked: boolean;
}

/** 후보 한 줄. 세 트리거가 같은 모양으로 그려지고 같은 방식으로 삽입된다. */
export interface ComposerCandidate {
  kind: ComposerTriggerKind;
  /** 목록 key. 멤버 id · 채널 id · 이모지 글리프. */
  id: string;
  /** 왼쪽 자리. `@handle` · `#name`(비공개는 자물쇠 + 이름) · 이모지 글리프. */
  lead: string;
  /** 이름 앞에 설 격 글리프. 없으면 이름만. */
  mark?: ComposerCandidateMark;
  /**
   * 멘션 후보의 AI 주석 (AIH-9, #3439). 에이전트에만 붙는다. 문장은 코어 `aiAgentLabels` 가
   * 만들고 이 목록은 그리기만 한다. 서버가 쓰는 AI를 알려주지 않았으면 없다(줄을 그리지 않는다).
   */
  agent?: ComposerAgentAnnotation;
  /**
   * 멘션 후보만 (#3821): 아바타를 그릴 명부 행. 사람과 에이전트가 같은 컴포넌트로
   * 그려진다. 다른 트리거에는 없다.
   */
  member?: RosterMember;
  /** 오른쪽 흐린 자리. 사람 이름 · 채널 주제 · 이모지 숏코드. */
  hint: string;
  /** 트리거 자리부터 캐럿까지를 대체할 문자열. 뒤 공백을 포함한다. */
  insert: string;
  /**
   * 이모지만 — 빈도 가산의 기준 글리프.
   *
   * 스킨톤을 입힌 글자가 아니라 카탈로그의 신원을 센다. 피커가 같은 규율이다
   * (`EmojiPickerPanel.onPick(displayGlyph(entry, tone), entry.glyph)`): 톤을
   * 바꿨다고 「자주 씀」이 갈라지면 한 사람의 습관이 여섯 벌로 흩어진다.
   */
  base?: string;
  /**
   * 명령 줄만 (#2942). 이 줄은 **삽입하지 않고 실행한다** — 슬래시로 연 명령은
   * 전송되지 않는다. `insert`는 비어 있다.
   */
  command?: ComposerCommandPayload;
}

/** 명령 줄이 실행에 필요한 것과 그리는 데 필요한 것. */
export interface ComposerCommandPayload {
  commandId: string;
  args: LocalCardArgs;
  icon: CommandIcon;
  /** 줄 이름(`lead`) 앞에서 사람이 이미 친 글자 수. 그 앞머리를 강조한다. */
  matched: number;
}

/**
 * 활성 멤버를 핸들·표시 이름 부분일치로 좁힌다. #1930 이전 규칙 그대로이고, 서버가 별칭을
 * 보내면(ADR-0201 v2 H2) 별칭도 맞춘다: `@오르`·`@oo`·`@cla`가 도우미를 찾는다.
 *
 * 별칭이 맞춘 멤버는 **앞으로** 온다. 별칭은 그 이름으로 부르라고 서버가 등록한 것이라
 * `@oort`를 치는 사람이 찾는 것은 핸들에 우연히 `oo`가 든 사람이 아니라 도우미다.
 */
export function matchMembers(
  members: RosterMember[],
  query: string,
  limit = COMPOSER_CANDIDATE_LIMIT
): RosterMember[] {
  const needle = query.trim().toLowerCase();
  const active = members.filter((member) => member.status === "active");
  if (!needle) return active.slice(0, limit);
  const byAlias = active.filter((member) => matchedAlias(member, needle) !== null);
  const aliased = new Set(byAlias.map((member) => member.id));
  const byName = active.filter(
    (member) =>
      !aliased.has(member.id) &&
      (member.handle.toLowerCase().includes(needle) ||
        member.displayName.toLowerCase().includes(needle))
  );
  return [...byAlias, ...byName].slice(0, limit);
}

/**
 * 내가 든 채널 목록을 이름 부분일치로 좁힌다. 멘션과 같은 자다.
 *
 * DM 과 보관된 방은 후보가 아니다: `#` 는 **방 이름**을 부르는 글자이고, DM 은
 * 이름이 없고(스키마상 `name` 이 null), 보관된 방은 사이드바에서도 물러난 방이다.
 * 새 서버 표면을 열지 않는다 — 이미 받아 둔 채널 스토어를 그대로 읽는다.
 */
export function matchChannels(
  channels: Channel[],
  query: string,
  limit = COMPOSER_CANDIDATE_LIMIT,
  /** 보는 사람의 화면 언어. 있으면 같은 등급끼리 이 언어의 차례(숫자는 값)로 세운다. */
  locale?: string
): Channel[] {
  const needle = query.trim().toLowerCase();
  const open = channels.filter(
    (channel) =>
      channel.kind !== "dm" &&
      channel.archivedAtMs === undefined &&
      (channel.name ?? "") !== ""
  );
  if (!needle) {
    return (locale === undefined ? open : [...open].sort((a, b) => compareChannelNames(locale)(a.name ?? "", b.name ?? ""))).slice(0, limit);
  }
  const strict: Channel[] = [];
  const loose: Channel[] = [];
  for (const channel of open) {
    const name = (channel.name ?? "").toLowerCase();
    // 한글을 치는 도중(`디장`·`디ㅈ`)에도 줄이 남게 마지막 글자만 느슨하게 본다 (ADR-0225 D12).
    // 글자 그대로 맞은 줄이 늘 앞이다 — 느슨하게만 맞은 줄이 앞서거나 6줄 밖으로 밀어내지 않는다.
    const tier = nameMatchTier(name.includes(needle), needle, name);
    if (tier === "strict") strict.push(channel);
    else if (tier === "loose") loose.push(channel);
  }
  if (locale !== undefined) {
    const byName = compareChannelNames(locale);
    const order = (a: Channel, b: Channel) => byName(a.name ?? "", b.name ?? "");
    strict.sort(order);
    loose.sort(order);
  }
  return [...strict, ...loose].slice(0, limit);

}

export function memberCandidates(
  formatMessage: LocaleService["formatMessage"],
  members: RosterMember[],
  query: string,
  limit = COMPOSER_CANDIDATE_LIMIT,
  viewerHumanId?: string | null
): ComposerCandidate[] {
  return matchMembers(members, query, limit).map((member) => {
    const note = mentionAnnotation(formatMessage, member, viewerHumanId);
    // 별칭이 있는 멤버(도우미)는 별칭으로 넣는다. 넣는 이름은 멘션 문법이 다시 읽을 수
    // 있는 ASCII 별칭뿐이고(`@오르`를 쳐도 `@oort`), 없으면 핸들이다. 별칭이 없는 서버에서는
    // 아래 세 칸이 #1930 이전과 한 글자도 다르지 않다.
    const name = preferredMentionName(member);
    return {
      kind: "mention" as const,
      id: member.id,
      lead: `@${name}`,
      member,
      hint: aliasHint(member, query),
      // 코어 `mentionTokenAt` 이 읽는 그 문법이다. 삽입은 평문이고, 렌더가
      // 그 평문을 다시 토큰으로 읽는다 — 보이지 않는 신원을 본문에 심지 않는다.
      insert: `@${name} `,
      ...(note !== null && note.line !== null
        ? { agent: { line: note.line, badge: note.badge, locked: note.locked } }
        : {}),
    };
  });
}

// ## `#` 는 v1 에서 **삽입까지**다 — 렌더 링크화는 이 티켓이 하지 않는다 (#1930)
//
// 티켓의 축소 조항을 쓴다. 사유를 남겨 두는 이유는 다음 사람이 이것을 미완이
// 아니라 결정으로 읽어야 하기 때문이다.
//
// 1. **코어에 없는 문법이다.** 타임라인이 `@` 를 스타일하는 근거는
//    `mentionTokenAt` 의 핸들 문법 `[A-Za-z0-9_.-]+` 인데, 채널 `name` 은
//    스키마상 자유 텍스트다(`schema_v0.sql` channel.name text — 유일성 제약만
//    있고 글자 제약이 없다. 실제로 「엔진」처럼 한글이고 공백도 담을 수 있다).
//    `#` 를 렌더하려면 그 자유 텍스트를 담는 **새 토큰 문법**을 코어에 세워야
//    하고, 코어는 폰 클라이언트까지 함께 출하되는 정본이다.
// 2. **해소원이 렌더러에 없다.** 이름→채널 id 는 워크스페이스 채널 목록이
//    답하는데, `MessageBody` 가 드는 것은 `MentionRendering`(활성 핸들 집합)뿐
//    이다. 링크를 그리려면 채널 디렉터리를 그 옆에 하나 더 달아 타임라인·스레드·
//    검색·인박스 미리보기의 모든 호출부로 관통시켜야 한다.
//
// 그래서 v1 은 「삽입 = `#이름` 평문 + 후보 선택 UX」까지다. 삽입 직렬화는 멘션과
// 동형이다(트리거 글자 + 이름 + 공백). `/c/{id}` 딥링크 문법
// (`features/inbox/anchor.ts` `channelPath`)은 후속 티켓이 재사용할 자리다.
//
// **다만 이미 쓰인 글이 저절로 링크가 되지는 않는다** (design-review #1930 M-3).
// 위 1번이 적은 그 자유 텍스트가 그 이유다: `#엔진 팀 회의 ` 처럼 공백 든 이름은
// 파서 규율 1(질의에 공백이 없다)이 첫 공백에서 끊으므로 「트리거 글자 + 이름 +
// 공백」 문법으로 **다시 읽히지 않는다**. 후속 문법은 그 경우의 직렬화를 새로
// 정하고(따옴표든 id 든), 이미 저장된 본문에 대한 **마이그레이션을 함께 져야
// 한다**. 이 줄이 없으면 다음 사람이 「동형이니 그냥 켜면 된다」로 읽는다.
export function channelCandidates(
  channels: Channel[],
  query: string,
  limit = COMPOSER_CANDIDATE_LIMIT,
  locale?: string
): ComposerCandidate[] {
  return matchChannels(channels, query, limit, locale).map((channel) => {
    const name = channel.name ?? "";
    // 비공개 방은 후보로 **남고**, 격을 글리프로 말한다 (design-review #1930
    // M-2). 정보 누출이 아니다 — 이 스토어에는 내가 든 방만 있고, 같은 방이
    // 왼쪽 사이드바에 이미 자물쇠로 그려져 있다. 앞 판은 그 방을 컴포저에서만
    // `#김인턴작업` 으로 그려서, 한 화면 안에 같은 방의 두 표기가 있었다.
    const priv = channel.kind === "private";
    return {
      kind: "channel" as const,
      id: channel.id,
      lead: priv ? name : `#${name}`,
      ...(priv ? { mark: "private-channel" as const } : {}),
      hint: channel.topic ?? "",
      // 삽입은 두 격이 같다: v1 의 삽입은 평문이고 `#` 는 사람이 읽는 표기다.
      insert: `#${name} `,
    };
  });
}

/**
 * 오른쪽 흐린 자리에 **지금 친 글자가 맞춘 그 이름**을 보인다.
 *
 * 첫 숏코드를 그냥 쓰면 `:thu` 가 👍 를 맞춰 놓고 `:+1:` 이라고 적는다 —
 * 사람이 방금 친 글자와 화면이 보여 주는 이름이 다르면 그 줄이 왜 거기 있는지
 * 알 수 없다.
 *
 * 순위(#1930 H-1)가 서고도 이름·키워드로 걸린 줄은 남는다: `:thu` 의 여섯 줄
 * 끝자락에 🇱🇹(이름 `flag: Lithuania`)과 ⚡(키워드 `thunder`)가 그대로 산다.
 * 앞 판은 그 줄에 첫 숏코드(`:flag-lt:`·`:zap:`)를 적어서 「왜 여기 있나」에
 * 답하지 못했다(design-review #1930 N-3). 그래서 폴백은 첫 숏코드가 아니라
 * **실제로 걸린 그 글자**다 — 숏코드 > 이름 > 키워드 순으로 묻는다.
 */
function matchedLabel(entry: CatalogEmoji, needle: string): string {
  if (needle) {
    const code = entry.shortcodes.find((item) => item.includes(needle));
    if (code) return `:${code}:`;
    if (entry.name.toLowerCase().includes(needle)) return entry.name;
    const keyword = entry.keywords.find((word) => word.includes(needle));
    if (keyword) return keyword;
  }
  const first = entry.shortcodes[0];
  return first ? `:${first}:` : entry.name;
}

/**
 * 이모지 후보. **피커와 같은 열**이어야 한다.
 *
 * 순위를 여기서 다시 매기지 않고 `filterEmojis` 가 돌려준 순서를 그대로 자른다.
 * 검색 결과의 순서와 그 순위는 `features/emoji/search.ts` 가 지는 정본이고
 * (#1930 H-1 로 그 정본에 등급이 섰다), 같은 질의에 두 표면이 다른 첫 번째를
 * 내놓으면 사람이 외운 근육이 표면마다 갈라진다.
 */

export function emojiCandidates(
  entries: readonly CatalogEmoji[],
  query: string,
  tone: SkinTone,
  limit = COMPOSER_CANDIDATE_LIMIT
): ComposerCandidate[] {
  const needle = normalizeEmojiQuery(query);
  return filterEmojis(entries, query)
    .slice(0, limit)
    .map((entry) => {
      const shown = displayGlyph(entry, tone);
      return {
        kind: "emoji" as const,
        id: entry.glyph,
        lead: shown,
        hint: matchedLabel(entry, needle),
        insert: `${shown} `,
        base: entry.glyph,
      };
    });
}

/**
 * 명령 후보 (#2942). 줄은 레지스트리의 `client` 명령에서만 나온다 — 이 함수는
 * 코어의 슬래시 후보를 목록 행 모양으로 옮길 뿐, 이름·별칭·인자를 다시 적지
 * 않는다.
 */
export function commandCandidates(
  query: string,
  limit = COMPOSER_CANDIDATE_LIMIT,
  /** 이 채널에 카드 자리가 있는가. 없으면 줄이 설정 폴백을 말한다(H-1). */
  cardAvailable = false
): ComposerCandidate[] {
  return slashCandidates(query, undefined, limit, { cardAvailable }).map((row) => ({
    kind: "command" as const,
    id: row.id,
    lead: row.label,
    hint: row.hint,
    insert: "",
    command: {
      commandId: row.commandId,
      args: row.args,
      icon: row.icon,
      matched: row.matched,
    },
  }));
}

/**
 * 트리거 자리부터 캐럿까지를 후보의 직렬화로 갈아 끼우고, 그 뒤의 캐럿을 준다.
 *
 * 세 트리거가 이 한 함수를 지난다. 범위는 방어적으로 본문 안에 가둔다 —
 * selectionStart 와 String.length 는 둘 다 UTF-16 code unit 이라 이모지가
 * surrogate pair 여도 글자 수 변환이 필요 없다.
 */
export function insertComposerCandidate(
  value: string,
  caret: number,
  start: number,
  insert: string
): ComposerInsertion {
  const end = Math.min(Math.max(caret, 0), value.length);
  const from = Math.min(Math.max(start, 0), end);
  return {
    value: `${value.slice(0, from)}${insert}${value.slice(end)}`,
    caret: from + insert.length,
  };
}

/**
 * 멘션 삽입. #1930 이전과 한 글자도 다르지 않은 결과를 낸다.
 *
 * `mentionQueryAt` 과 같은 자리다: 제품 코드는 `insertComposerCandidate` 를
 * 지나가고, 이 함수는 그 동형성을 재는 시험이 든다(#1930 N-1).
 */
export function insertMention(
  value: string,
  caret: number,
  query: MentionQuery,
  handle: string
): ComposerInsertion {
  return insertComposerCandidate(value, caret, query.start, `@${handle} `);
}
