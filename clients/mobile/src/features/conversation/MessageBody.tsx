import {useExpressionItems} from '../expressions/ExpressionProvider';
import {ExpressionImage} from '../expressions/ExpressionImage';
import {
  ExpressionText,
  ExpressionTextContext,
  prepareExpressionBody,
  useExpressionLiteral,
} from '../expressions/ExpressionText';
import {
  isPlainText,
  parseMarkdown,
  safeHref,
  type Block,
  type Inline,
} from '@momo/core/features/timeline/markdown';
import type {Directory} from '@momo/core/features/workspace/directory';
import {mentionTargetMap, type MentionTarget} from '@momo/core/features/routing/helperAliases';
import {uuidEq} from '@momo/core/lib/api';
import React, {useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {
  Animated,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type TextLayoutEventData,
} from 'react-native';
import {EASE_OUT, SEND_CORNER_MS} from '../../design/motion';
import {LandedTintFade, ReduceMotionRefContext} from './LandedTintFade';
import {landedOn} from './rowFace';
import {BUBBLE_LINK_MIN_CONTRAST} from '@momo/core/design/bubble';
import {contrast} from '@momo/core/design/color';
import {headroomLineHeight} from '../../design/lineHeadroom';
import {font, homeLook, line, PRESSED_OPACITY, radius, space, type Palette} from '../../design/tokens';
import {usePalette, useStyles, useTheme} from '../../design/theme';
import { useFormatMessage } from '../../i18n/useFormatMessage';
import type {QuoteBlock as QuoteBlockModel} from '@momo/core/features/timeline/quote';
import {MatchScope, type SearchMatchSpec} from '../search/MatchedText';
import {
  bubbleFor,
  failedBubbleFor,
  inlineCodeFor,
  otherBubbleFill,
  quoteHeadFor,
  quoteHeadOnFlow,
  weakestFlowFill,
  currentMatchFor,
  searchMatchFor,
} from './bubble';
import {CONV} from './convDesign';
import {Growing, GrowBubble} from './TypingBar';
import {BubbleFlowFill, useInBubbleFlow} from './bubbleFlow';
import {matchRing, useMatchHop} from './searchMatchRing';
import {useSpreadBubble} from './searchSpread';
import type {PhoneShape} from './groupEnds';
import {COPY_RECEIPT_MS, copyText} from './copy';
import {Avatar} from './Avatar';
import {QuoteBlock, type QuoteVeil} from './Quote';
import {RaisedBubbleContext, ThreadLeadContext} from './rowContexts';

// =============================================================================
// 메시지 본문 — 웹 `MessageBody.tsx` 의 RN 판 (goal U4-a / #1048, BL-1·BL-3).
//
// ## 무엇이 고장나 있었나
//
// 이 파일 이전의 폰은 본문을 이렇게 그렸다:
//
//   body.includes('```') ? <CodeBlock text={body} /> : <Text>{body}</Text>
//
// 두 갈래 다 결함이고, **앞엣것이 지배적**이다. 에이전트가 답 안에 코드 조각을
// 하나라도 넣으면 그 분기가 **답 전체를 코드 상자로 만든다** — 설명 문장까지
// 통째로 모노스페이스가 되어 가로 스크롤 상자 안에 들어간다. 사람이 읽으려던
// 산문이 로그처럼 보이고, 정작 코드는 그 안에서 구별되지 않는다.
//
// 뒤엣것은 「**결론**: 실패」를 별표까지 그대로 출력한다. 웹이 같은 결함을 두고
// 적어 둔 문장이 그대로 여기에도 해당한다: *"그것은 스타일 문제가 아니라 사람이
// 업무 채널 안에서 마크업을 눈으로 파싱해야 하는 것이다."*
//
// ## 파서는 코어의 것이다 — 여기서 한 글자도 해석하지 않는다
//
// `@momo/core/features/timeline/markdown` 이 정본이고, 이 파일은 그 트리를
// **그리기만** 한다. 새 파서도, 서드파티 마크다운 라이브러리도 없다(패킷 금지
// 조항이자 코어 머리말의 결정: 라이브러리는 신뢰해야 할 문자열과 신뢰해야 할
// 새니타이저를 함께 들여온다).
//
// 안전은 구조로 온다. 여기에는 HTML 이 없고 모든 잎이 RN `Text` 노드이므로
// `<img onerror=…>` 를 담은 본문은 그 글자들을 그대로 그린다. 공격자가 값을
// 넣을 수 있는 유일한 **속성**이 링크 대상이고, 그 값은 코어 `safeHref` 의
// 스킴 허용목록을 이미 통과한 것이다.
//
// ## 그래도 여는 자리에서 한 번 더 본다
//
// `Linking.openURL` 은 웹의 `<a href>` 와 성질이 다르다: iOS 는 기기가 핸들러를
// 가진 **모든** 스킴을 연다(`tel:`·`sms:`·설치된 앱의 커스텀 스킴). 그래서 누르는
// 순간 **코어의 같은 함수**로 한 번 더 확인한다. 두 번째 허용목록을 만드는 것이
// 아니다 — 판정하는 함수는 하나뿐이고, 이것은 그 함수를 두 번 부르는 것이다.
// 이 클라이언트가 「작성 중」에서 이미 고른 모양이기도 하다(서버가 403 으로 막아도
// 화면이 한 번 더 거른다).
// =============================================================================

/**
 * 「기울임」을 라틴 글자에만 건다.
 *
 * 웹은 이것을 CSS 한 줄로 한다 — `em-latin-only { font-style: italic;
 * font-synthesis-style: none; }`. 뜻은 **"기울임을 요청하되, 폰트에 진짜 이탤릭
 * 페이스가 없으면 만들어내지 말라"** 이고, 한글 폰트에는 이탤릭 페이스가 없으므로
 * 한글은 똑바로 선다. 저자가 긋지 않은 획을 기계가 그리지 않는다는 결정이다.
 *
 * RN 에는 `fontSynthesis` 가 없다. `fontStyle: 'italic'` 을 한글에 걸면 Core Text
 * 가 그대로 기울여 버리므로, 웹이 거부한 그 결과가 폰에서만 나온다. 그래서 같은
 * **결과**를 다른 기계로 만든다: 글자를 스크립트별로 끊어 라틴 구간에만 기울임을
 * 건다. 끊는 기준은 「이탤릭 페이스가 있을 만한 글자인가」 하나뿐이라 목록이
 * 자라지 않는다.
 */
const LATIN_ITALIC = /[A-Za-z0-9À-ɏ]/;

export function splitItalicRuns(
  text: string,
): {text: string; italic: boolean}[] {
  const runs: {text: string; italic: boolean}[] = [];
  for (const char of text) {
    // 공백은 앞 구간에 붙는다. 따로 떼면 「hello 세계」에서 공백 하나가 구간을
    // 셋으로 쪼개고, RN 이 구간마다 줄바꿈 기회를 주면서 글이 다르게 접힌다.
    const italic = LATIN_ITALIC.test(char);
    const last = runs[runs.length - 1];
    if (last !== undefined && (last.italic === italic || /\s/.test(char))) {
      last.text += char;
      continue;
    }
    runs.push({text: char, italic});
  }
  return runs;
}

/**
 * 링크 하나를 연다. **이 앱에서 밖으로 나가는 문은 이것 하나뿐이다.**
 *
 * 본문의 링크와 아티팩트 카드의 주소가 같은 함수를 지난다 — 둘 다 BL-3 이 지목한
 * 자리이고, 「눌리는가」와 「무엇을 열어도 되는가」를 두 벌로 두면 그 둘이 갈리는
 * 날이 온다.
 */
export function openLink(href: string): void {
  // 코어의 판정을 한 번 더. 여기서 null 이면 애초에 링크가 아니었어야 하는 값이다.
  const safe = safeHref(href);
  if (safe === null) return;
  void Linking.openURL(safe).catch(() => {
    // 열 수 있는 앱이 없다. 조용히 아무 일도 안 하는 것이 맞다 — 사람이 누른 것은
    // 링크이고, 실패한 것은 이 기기의 사정이며, 그 사정에 대해 이 행이 할 말은 없다.
  });
}

/**
 * 이 본문이 품고 있는 **행 안의 컨트롤들** (design-review H-1).
 *
 * 행은 접근성 원소 **하나**여야 한다(이 클라이언트가 웹에서 6→1 로 줄인 그
 * 규칙). 그런데 이번 배치가 행 안에 누를 것을 넷 더 넣었고 — 인용 점프·코드
 * 복사·본문 링크·아티팩트 주소 — 그중 셋은 **본문 안**에 있다. 손가락은 닿지만
 * VoiceOver 는 못 닿는 상태였다.
 *
 * 답은 「원소를 늘린다」가 아니라 **로터 액션으로 등재한다**이다. 그러려면 행이
 * 자기 본문에 무엇이 들었는지 알아야 하는데, 파싱은 이 파일 안에서 일어난다.
 * 그래서 파서를 한 번 더 도는 **순수 함수**를 내준다 — 행이 `useMemo(body)` 로
 * 부르고, 행 자체가 memo 되어 있으므로 이 비용은 프레임당이 아니라 **메시지당**
 * 이다.
 *
 * 링크가 여럿이면 **첫 개만** 로터에 올린다. 스무 개짜리 답에 액션 스무 개를
 * 얹으면 로터가 그 자체로 못 쓸 물건이 되고, 그것은 「하나의 원소」 규칙을 다른
 * 방식으로 깨는 것이다. 대신 라벨이 총 개수를 말한다 — 첫 개만 준다는 사실을
 * 숨기지 않는다.
 */
interface BodyAffordances {
  firstLink: string | null;
  linkCount: number;
  firstCode: string | null;
  codeCount: number;
}

function walkInline(
  nodes: Inline[],
  out: {links: string[]},
): void {
  for (const node of nodes) {
    if (node.kind === 'link') out.links.push(node.href);
    if (node.kind === 'link' || node.kind === 'strong' || node.kind === 'em') {
      walkInline(node.children, out);
    }
  }
}

export function bodyAffordances(body: string): BodyAffordances {
  const empty: BodyAffordances = {
    firstLink: null,
    linkCount: 0,
    firstCode: null,
    codeCount: 0,
  };
  if (body === '' || isPlainText(body)) return empty;
  const out = {links: [] as string[]};
  const codes: string[] = [];
  for (const block of parseMarkdown(body)) {
    if (block.kind === 'code') {
      codes.push(block.text);
      continue;
    }
    if (block.kind === 'list') {
      for (const item of block.items) walkInline(item, out);
      continue;
    }
    for (const line of block.lines) walkInline(line, out);
  }
  return {
    firstLink: out.links[0] ?? null,
    linkCount: out.links.length,
    firstCode: codes[0] ?? null,
    codeCount: codes.length,
  };
}

/**
 * 글 속에서 눌리는 낱말 둘(멘션 · 링크)이 행의 제스처와 나누는 것. 멘션은 그 멤버의 프로필을 열고(#4319, owner 10-27 — 프로필 문은
 * 얼굴과 멘션뿐이다), 링크는 그 주소를 연다. 길게 누르기와 그 뒤 따라 울리는 탭은 행의 제스처(`useLongPress`)가 받는다: 낱말이 메뉴를
 * 여는 손가락을 가로채지 않는다. 넘기지 않으면 링크를 꾹 누른 손가락을 떼는 순간 앱 밖으로 나간다.
 */
interface WordTap {
  /** 프로필 문이 없는 화면에서는 비어 있고, 그때 멘션은 글자일 뿐이다. */
  onOpen?: (memberId: string) => void;
  onLongPress?: () => void;
  consumeTap?: () => boolean;
}

interface MentionRendering {
  directory: Directory | null;
  targets: ReadonlyMap<string, MentionTarget>;
  selfMemberId: string | null;
  tap: WordTap | undefined;
}

const NO_MENTIONS: MentionRendering = {
  directory: null,
  targets: new Map<string, MentionTarget>(),
  selfMemberId: null,
  tap: undefined,
};

/**
 * 말풍선 안에서 글자가 입는 잉크. 중첩 `Text` 는 색을 상속하지만 링크·멘션·인라인 코드는
 * 자기 색을 박고 있어(채움이 바닥 기준으로 정해진 값) 말풍선 채움 위에서 깨진다 — 그 셋만
 * 이 맥락을 읽어 말풍선 잉크로 갈아입는다. 말풍선 밖(`null`)은 예전 그대로다.
 */
const BubbleInk = React.createContext<{fg: string; bg: string; mine: boolean} | null>(null);

// =============================================================================
// 측정 seam (#4894) — 말풍선·문단이 **네이티브에서 실제로 받은 틀**을 하네스가 읽는 문.
//
// 「긴 글이 말풍선에서 잘린다」는 jest 로 못 잰다: jest 에는 Yoga 도 TextKit 도 없어 폭이 전부 0 이다.
// 재는 곳은 시뮬레이터이고, 잴 것은 세 숫자다 — 말풍선 틀, 그 안 글 상자 틀, 글 상자가 실제로 그린 줄들
// (`onTextLayout`). 하네스(`measure/bubbleClip.tsx`)가 이 Provider 로 함수를 꽂을 때만 보고한다.
// 앱에서는 값이 `null` 이라 핸들러가 **아예 붙지 않는다**(`probe === null` → 상수 빈 객체).
// =============================================================================
export interface ProbeFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}
/**
 * `key` 는 어느 말풍선·어느 문단인지다: 말풍선 `"<n>"`(코드 블록 앞뒤로 갈리면 n 이 는다), 그 안 문단 `"<n>.<블록>"`,
 * 목록 항목 `"<n>.<블록>.<항목>"`. 한 문단의 `text`(틀)와 `lines`(그린 줄)는 같은 key 로 짝지어 읽는다.
 */
export type BubbleProbeEvent =
  | {kind: 'bubble'; key: string; frame: ProbeFrame}
  | {kind: 'text'; key: string; frame: ProbeFrame}
  | {kind: 'lines'; key: string; lines: (ProbeFrame & {text: string})[]};
/** 두 번째 인자는 이 말풍선이 담은 **메시지 본문**이다 — 목록 한가운데서 한 Provider 가 여러 행의 보고를 받을 때(`dmConversation.tsx`) 행을 가리는 표지다. */
export type BubbleProbe = (event: BubbleProbeEvent, body: string) => void;
export const BubbleProbeContext = React.createContext<BubbleProbe | null>(null);

/**
 * 말풍선 산문(평문 · 문단 · 목록 항목)의 한국어는 **어절 단위로** 꺾는다 (#5313) - iOS 기본은 글자 단위라 「두었으/니」·「오/전 9시」처럼 낱말 가운데서 끊긴다.
 * 앱 안의 다른 글(`Sentence`·`NoticeBlock`·입력창)이 이미 같은 규칙이다(#4982·#5288). 줄 높이 여유(`headroomLineHeight`)가 이 전략을 실제로 켠다 -
 * 컨테이너 높이가 줄 수의 요구와 정확히 같으면 전략이 꺼져 있었다(`design/lineHeadroom.ts` 5번). 공백이 없는 긴 낱말·주소는 여전히 글자 단위로 꺾이고 넘치지
 * 않는다(`measure/bubbleClip.tsx` url 묶음). 속성은 문단 단위라 안쪽에 겹친 `Text`(굵게·인라인 코드·멘션·링크)는 바깥을 따르고, 코드 블록은 가로 스크롤이라 대상이 아니다.
 */
const WORD_WRAP = 'hangul-word' as const;

const NO_PROBE_PROPS = {} as const;

/** 문단 `Text` 에 펼치는 핸들러. 하네스가 없으면 상수 빈 객체라 앱의 Text 에는 아무것도 붙지 않는다. */
function paragraphProbeProps(
  probe: BubbleProbe | null,
  key: string,
  body: string,
): {
  onLayout?: (event: LayoutChangeEvent) => void;
  onTextLayout?: (event: NativeSyntheticEvent<TextLayoutEventData>) => void;
} {
  if (probe === null) return NO_PROBE_PROPS;
  return {
    onLayout: event => probe({kind: 'text', key, frame: event.nativeEvent.layout}, body),
    onTextLayout: event =>
      probe(
        {
          kind: 'lines',
          key,
          lines: event.nativeEvent.lines.map(({x, y, width, height, text}) => ({x, y, width, height, text})),
        },
        body,
      ),
  };
}

/** 이보다 긴 이름은 큰 글자의 좁은 말풍선에서 한 줄을 넘을 수 있다. */
const MENTION_KEEP_LETTERS = 8;

/**
 * 보낸 글 안의 태그 한 조각 (시안 A): 바탕 없이 18pt 프로필 그림 + 이름.
 *
 * iOS `Text` 안의 중첩 `View`는 폭·높이를 숫자로 못 박아야 `NSTextAttachment`로 자리를 잡는다.
 * 글자 배율(`fontScale`)에 맞춰 크기를 키우고(기본 18pt <= 줄 높이 23pt), 그림과 이름 사이
 * 4pt(`space.xs`)는 상자 폭에 포함해 iOS의 margin 무시를 피한다. 단어 이음 문자(`\u2060`)와
 * 줄바꿈 없는 공백(`\u00A0`)으로 그림과 이름이 줄 가운데서 갈라지지 않게 묶고, 그림은 보조기술에서
 * 숨겨 이름만 읽히게 한다.
 */
function MentionTag({
  target,
  self,
  directory,
  tap,
}: {
  target: MentionTarget;
  self: boolean;
  directory: Directory;
  tap: WordTap | undefined;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const ink = useContext(BubbleInk);
  const {fontScale} = useWindowDimensions();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const faceSize = Math.round(CONV.mentionFace * scale);
  const faceBoxWidth = faceSize + space.xs;
  // 줄이 세는 높이는 글자의 키보다 낮다: 얼굴만큼 높으면 그 줄의 글자만 아래로 밀려 줄 사이가 들쭉날쭉해진다. 얼굴은 상자 밖으로 그려진다.
  const boxHeight = Math.round(CONV.mentionFaceSeat * scale);
  const faceTop = boxHeight - faceSize + Math.round(CONV.mentionFaceOffset * scale);
  const open = tap?.onOpen;
  // 한글은 글자 사이 어디서나 줄이 바뀐다. 짧은 이름은 글자를 이어 한 줄에 두고, 한 줄에 안 들 수 있는 긴 이름은 바뀌게 둔다.
  const letters = Array.from(target.name.replace(/ /g, '\u00A0'));
  const label = letters.join(letters.length <= MENTION_KEEP_LETTERS ? '\u2060' : '');
  const inkColor =
    ink && (ink.mine || contrast(palette.accentText, ink.bg) < BUBBLE_LINK_MIN_CONTRAST)
      ? {color: ink.fg}
      : null;
  return (
    <Text
      style={[styles.mention, inkColor]}
      // 링크와 같은 문법이다: 행은 접근성 원소 하나이고 멘션은 그 문장 안의 낱말로 읽힌다.
      accessibilityRole={open ? 'link' : undefined}
      onPress={
        open
          ? () => {
              // 길게 눌러 시트를 연 손가락을 떼면 따라 울리는 탭은 그 제스처의 것이다.
              if (tap?.consumeTap?.()) return;
              open(target.member.id);
            }
          : undefined
      }
      onLongPress={open ? tap?.onLongPress : undefined}
      testID={self ? 'message-self-mention' : 'message-mention'}>
      <View
        collapsable={false}
        pointerEvents="none"
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.mentionFaceBox,
          {
            width: faceBoxWidth,
            height: boxHeight,
          },
        ]}
        testID="message-mention-face">
        <View style={[styles.mentionFace, {top: faceTop}]}>
          <Avatar
            directory={directory}
            memberId={target.member.id}
            size={faceSize}
            squareRadius={faceSize / 4}
            ground={ink ? 'surface' : 'muted'}
          />
        </View>
      </View>
      {'\u2060'}
      <Text>{label}</Text>
    </Text>
  );
}

/**
 * 줄의 첫 글자가 그림이면 iOS는 그 문단에서 줄 높이를 잃는다(말풍선이 3pt 낮아지고 여러 줄의
 * 간격이 좁아진다). 글이 아닌 것으로 시작하는 줄 앞에 보이지 않는 글자를 하나 둔다.
 */
function lineLead(nodes: Inline[]): string | null {
  return nodes.length > 0 && nodes[0].kind !== 'text' ? '\u200B' : null;
}

function InlineNodes({
  nodes,
  mentions,
}: {
  nodes: Inline[];
  mentions: MentionRendering;
}): React.JSX.Element {
  return (
    <>
      {nodes.map((node, index) => (
        <InlineNode key={index} node={node} mentions={mentions} />
      ))}
    </>
  );
}

function InlineNode({
  node,
  mentions,
}: {
  node: Inline;
  mentions: MentionRendering;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const ink = useContext(BubbleInk);
  const literal = useExpressionLiteral();
  if (node.kind === 'text') return <ExpressionText text={node.text} />;
  if (node.kind === 'strong') {
    return (
      <Text style={styles.strong}>
        <InlineNodes nodes={node.children} mentions={mentions} />
      </Text>
    );
  }
  if (node.kind === 'em') {
    return (
      <Text testID="message-em">
        <EmphasisNodes nodes={node.children} mentions={mentions} />
      </Text>
    );
  }
  if (node.kind === 'code') {
    return (
      <Text
        style={[
          styles.inlineCode,
          // 말풍선(내·남 모두) 안에서는 글자 대비 4.5:1 이상을 지키는 칩 채움으로 푼다.
          ink && {backgroundColor: inlineCodeFor(palette, ink, ink.mine)},
        ]}
        testID="message-inline-code">
        {literal(node.text)}
      </Text>
    );
  }
  if (node.kind === 'mention') {
    const target = mentions.targets.get(node.handle);
    if (target === undefined || mentions.directory === null) return <>{node.raw}</>;
    const self =
      mentions.selfMemberId !== null &&
      uuidEq(target.member.id, mentions.selfMemberId);
    return (
      <MentionTag
        target={target}
        self={self}
        directory={mentions.directory}
        tap={mentions.tap}
      />
    );
  }
  return (
    <Text
      accessibilityRole="link"
      // 링크 하나가 행의 탭 스톱을 하나 늘리지 않는다: 행은 접근성 원소 하나이고
      // (`MessageRow` 의 규칙), 링크는 그 문장 안의 낱말로 읽힌다. 누르는 것은
      // `onPress` 가 받는다.
      onPress={() => {
        if (mentions.tap?.consumeTap?.()) return;
        openLink(literal(node.href));
      }}
      // 꾹 누르면 보통 글과 똑같이 그 글의 메뉴다(답장 · 반응 · 복사).
      onLongPress={mentions.tap?.onLongPress}
      style={[
        styles.link,
        ink && (ink.mine || contrast(palette.accentText, ink.bg) < BUBBLE_LINK_MIN_CONTRAST)
          ? {color: ink.fg}
          : null,
      ]}
      testID="message-link">
      <InlineNodes nodes={node.children} mentions={mentions} />
    </Text>
  );
}

/** `em` 안쪽. 텍스트 잎만 스크립트별로 끊고, 나머지는 그대로 내려간다. */
function EmphasisNodes({
  nodes,
  mentions,
}: {
  nodes: Inline[];
  mentions: MentionRendering;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <>
      {nodes.map((node, index) => {
        if (node.kind !== 'text') {
          return <InlineNode key={index} node={node} mentions={mentions} />;
        }
        return (
          <React.Fragment key={index}>
            {node.text
              .split(/(\uE000+\d+\uE001)/)
              .flatMap(part => /^\uE000/.test(part)
                ? [{text: part, italic: false}]
                : splitItalicRuns(part))
              .map((run, runIndex) => (
              <Text key={runIndex} style={run.italic ? styles.em : undefined}>
                <ExpressionText text={run.text} />
              </Text>
            ))}
          </React.Fragment>
        );
      })}
    </>
  );
}

/**
 * RN 은 `View` 를 통해 글자 색을 상속시키지 않는다 — 웹이 컨테이너 한 곳에
 * `text-ink-muted` 를 걸어 끝낸 자리가 여기서는 각 텍스트 컨테이너로 내려가야
 * 한다. **중첩된 `Text` 끼리는 상속되므로**(그래서 인라인 코드는 색을 안 박는다)
 * 내려보낼 자리는 문단·목록 두 곳뿐이다.
 */
/**
 * 코드 한 상자를 클립보드로.
 *
 * 상태를 자기가 든다(「복사됨」 한 순간). 부모에 올리면 코드 블록 하나가 바뀔
 * 때마다 본문 전체가 다시 그려지고, 그것은 이 배치가 계속 피해 온 전파다.
 */
function CodeCopyButton({text}: {text: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [done, setDone] = useState(false);
  // 되돌리는 타이머. **끄는 자리가 필요하다** — 사람이 복사하고 바로 스크롤하면
  // 이 행은 가상화에서 빠지는데, 1.5초 뒤 타이머는 살아 있다. 그 자체로 큰 해는
  // 아니지만 타임라인에서 코드 블록은 흔하고, 끄지 않는 타이머가 흔한 컴포넌트에
  // 붙어 있는 것은 이 클라이언트가 「작성 중」에서 통째로 거부한 모양이다.
  // (제스트가 이것을 먼저 말해 줬다: "Jest did not exit one second after…".)
  const revertRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (revertRef.current !== null) clearTimeout(revertRef.current);
    },
    [],
  );
  const onPress = useCallback(() => {
    void copyText(text).then(ok => {
      if (!ok) return;
      setDone(true);
      // 한 순간의 영수증이다. 안 되돌리면 그 상자는 영원히 「복사됨」이라고
      // 말하는 상자가 된다.
      if (revertRef.current !== null) clearTimeout(revertRef.current);
      revertRef.current = setTimeout(() => setDone(false), COPY_RECEIPT_MS);
    });
  }, [text]);
  return (
    <Pressable
      accessibilityRole="button"
      // -----------------------------------------------------------------
      // 액션 이름은 `~기` 서술형이다 (design-review N-1).
      //
      // 이 규칙은 발명한 것이 아니라 **이미 이 앱을 지배하고 있던 것**이다:
      // 답글 달기 · 인용해서 답하기 · 메시지 복사하기 · 고치기 · 지우기 ·
      // 닫기 · 스레드 열기 · 링크 열기 · 다시 보내기 · 오류 닫기. 복사만
      // 두 형태로 갈라져 있었다 — 시트에서는 「메시지 복사하기」인데 코드
      // 상자에서는 「복사」, 로터에서는 「코드 복사」.
      //
      // **한 메시지 안에서 사람이 그 둘을 다 만난다.** 마크다운 답 하나에
      // 코드 상자가 있으면 시트의 「메시지 복사하기」와 상자의 「복사」가 같은
      // 화면에 있고, 이름이 다르면 다른 일이라고 읽는다.
      //
      // 영수증은 완료형 `~됨` 이다(복사됨 · 코드 복사됨) — 이미 일관적이라
      // 그대로 둔다. 이름과 영수증은 다른 종류의 문장이다.
      // -----------------------------------------------------------------
      accessibilityLabel={formatMessage(done ? 'chat.code.copied' : 'chat.code.copy',
      )}
      // 24pt 의 시각 높이에 위아래 10pt 씩 — 엄지에게는 **44pt**, 레이아웃에는
      // 24pt (design-review M-9: 첫 판은 8pt 라 40pt 였다). 실제 높이를 44 로
      // 올리지 않는 이유는 반응 칩에서 이미 고른 거래와 같다: 코드 상자마다
      // 머리줄이 그만큼 두꺼워지고, 답 하나에 상자가 셋이면 화면 한 뼘이 사라진다.
      hitSlop={{top: 10, bottom: 10, left: 8, right: 8}}
      onPress={onPress}
      style={({pressed}) => [styles.codeCopy, pressed && styles.pressed]}
      testID="code-copy">
      <Text style={styles.codeCopyLabel}>{formatMessage(done ? 'chat.copy.copied' : 'chat.copy.action')}</Text>
    </Pressable>
  );
}

function BlockNode({
  block,
  muted,
  selectable,
  mentions,
  probeKey,
  probeBody,
  codePress,
}: {
  codePress?: BubbleEdge;
  block: Block;
  muted: boolean;
  selectable: boolean;
  mentions: MentionRendering;
  /** 측정 seam 의 문단 이름(`BubbleProbeEvent.key`)과 메시지 본문. 하네스가 없으면 쓰이지 않는다. */
  probeKey: string;
  probeBody: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const lead = useContext(ThreadLeadContext);
  const ink = useContext(BubbleInk);
  const probe = useContext(BubbleProbeContext);
  const literal = useExpressionLiteral();
  // 말풍선 안 글자는 말풍선 잉크다 — `muted` 보다 뒤에 놓여 이긴다(보내는 중 흐림은 말풍선이 진다).
  const inkStyle = ink ? {color: ink.fg} : null;
  if (block.kind === 'code') {
    return (
      <View style={styles.codeWrap} testID="message-code-block">
        {/* 머리줄: 언어 라벨(왼쪽)과 복사(오른쪽). */}
        <View style={styles.codeHead}>
          {block.lang ? (
            // 언어 라벨. 웹은 이것을 `data-lang` 과 `aria-label` 로만 들고 있지만
            // 폰에는 hover 도 개발자도구도 없으므로 보이게 적는다 — 그리고 그것이
            // 「이 상자는 코드다」를 말하는 가장 싼 방법이다.
            <Text style={styles.codeLang} testID="message-code-lang">
              {literal(block.lang)}
            </Text>
          ) : (
            <View />
          )}
          {/* 코드 블록만 자기 복사를 갖는다 (H-9). 시트의 「메시지 복사」는 답
              전체를 주는데, 사람이 터미널에 붙여 넣으려는 것은 **이 상자 안의
              것**이고 그 둘은 다르다 — 답 전체를 붙이면 산문까지 따라간다.
              펜스 마커도 안 들어간다: 붙여 넣을 곳은 마크다운을 모른다. */}
          <CodeCopyButton text={literal(block.text)} />
        </View>
        <BubblePress edge={codePress} label={codePress?.label}>
          <ScrollView
            horizontal
            // 가로로 끌리는 것이 이 상자의 일이다. 긴 로그 한 줄이 대화 전체를
            // 옆으로 끌고 가면 안 되므로, 스크롤은 여기서 끝난다.
            style={styles.codeScroll}
            contentContainerStyle={styles.codeContent}
            showsHorizontalScrollIndicator>
            <Text
              selectable={selectable}
              style={[styles.code, muted && styles.muted]}>
              {literal(block.text)}
            </Text>
          </ScrollView>
        </BubblePress>
      </View>
    );
  }

  if (block.kind === 'list') {
    return (
      <View style={styles.list} testID="message-list">
        {block.items.map((item, index) => (
          <View key={index} style={styles.listItem}>
            {/* 마커가 자기 칸을 갖는다(웹의 `list-outside`). 같은 `Text` 안에
                넣으면 접힌 한글 둘째 줄이 마커 **밑**에서 시작해, 항목 경계가
                눈으로 사라진다. */}
            {block.ordered ? (
              <Text style={[styles.listMarker, muted && styles.muted, inkStyle]}>
                {`${block.start + index}.`}
              </Text>
            ) : (
              // 불릿은 **글자가 아니라 도형**이다 (design-review M-4).
              //
              // 칸을 좁히는 것(`minWidth: 18 → 10`)만으로 빈칸은 17.0pt →
              // 10.0pt 가 됐다(실측). 남은 것은 칸이 아니라 **글리프**였다:
              // `'•'` 의 잉크는 자기 advance 안에서 2.0~4.7pt 에 앉는다 — 폭도
              // 위치도 서체가 정하고, 우리는 그것을 못 고른다. 게다가 줄의
              // 세로 중심이 아니라 **베이스라인**에 선다(22pt 행간에서 눈에
              // 띈다).
              //
              // 도형으로 그리면 셋 다 우리 값이 된다: 점 4pt, 칸 10pt 안의
              // 정중앙, 세로도 중앙. 사진에서 빈칸 **8.0pt**.
              //
              // (첫 판정은 「서체가 전각으로 준다」였는데 **그건 틀렸다** —
              // 캡처를 2x 로 환산해서 나온 오독이었다. 이 기기는 3x 다.)
              <View style={styles.listBulletCell} testID="list-bullet">
                <View
                  style={[
                    styles.listBulletDot,
                    muted && styles.listBulletDotMuted,
                    ink && {backgroundColor: ink.fg},
                  ]}
                />
              </View>
            )}
            <Text
              selectable={selectable}
              lineBreakStrategyIOS={WORD_WRAP}
              style={[styles.listText, lead && styles.lead, muted && styles.muted, inkStyle]}
              {...paragraphProbeProps(probe, `${probeKey}.${index}`, probeBody)}>
              {lineLead(item)}
              <InlineNodes nodes={item} mentions={mentions} />
            </Text>
          </View>
        ))}
      </View>
    );
  }

  return (
    <Text
      selectable={selectable}
      lineBreakStrategyIOS={WORD_WRAP}
      style={[styles.paragraph, lead && styles.lead, muted && styles.muted, inkStyle]}
      {...paragraphProbeProps(probe, probeKey, probeBody)}>
      {block.lines.map((line, index) => (
        <React.Fragment key={index}>
          {index > 0 ? '\n' : null}
          {lineLead(line)}
          <InlineNodes nodes={line} mentions={mentions} />
        </React.Fragment>
      ))}
    </Text>
  );
}

/**
 * 말풍선 위쪽 윗칸이 그려야 할 인용 머리의 재료 (#5381 Q4). `MessageRow` 가 **데이터로** 건네고, 색은 이 파일이 말풍선에서 유도한다.
 * 함수가 아니라 값이다 — 행이 다시 그려질 때마다 새 함수를 만들지 않는다.
 */
export interface QuoteHeadSpec {
  block: QuoteBlockModel;
  directory: Directory;
  /** 원본 줄로 이동. 없으면 머리는 누를 수 없는 글이다. */
  onJump?: (() => void) | undefined;
  attachmentCount?: number | undefined;
  veil?: QuoteVeil | undefined;
}

/**
 * 말풍선의 색·모서리 — 본문(`MessageBody`)과 단독 머리(`QuoteHeadBubble`)가 **같은 값**을 읽는다.
 * 보내지 못한 글(`muted`)의 옅은 채움까지 한 곳에서 정하므로, 머리가 말풍선과 다른 색 위에 서는 일이 없다.
 */
function useBubbleTone(bubble: 'mine' | 'other' | null, muted: boolean) {
  const {palette, bubble: bubbleChoice, signal} = useTheme();
  // 개인 덮어쓰기(#4383): 줄 보기(`layout: 'row'`)·색·모서리. 대비가 모자란 색은 `bubbleFor` 가 버린다.
  const tokens = useMemo(
    () => bubbleFor(palette, bubbleChoice, signal),
    [palette, bubbleChoice, signal],
  );
  // 스레드 화면의 원글(#8126)은 말풍선 없이 선다.
  const lead = useContext(ThreadLeadContext);
  // 뜬 층에 선 남의 말풍선(#8126)은 홈의 카드와 같은 떠 보이는 면이다.
  const onLayer = useContext(RaisedBubbleContext);
  const raised = onLayer && bubble === 'other';
  const own = bubble !== null && !lead && tokens.layout === 'bubble' ? tokens[bubble] : null;
  const baseTone = useMemo(
    () => (own !== null && raised ? {bg: homeLook(palette).lift, fg: palette.text} : own),
    [own, raised, palette],
  );
  // 보내지 못한 말풍선(`muted`, #5294 검수 5a M5): 옅기는 채움만 맡고 글자는 그 위에서 4.5:1 을 지키는 잉크다(`failedBubbleFor`). 말풍선 전체에
  // 불투명도 막을 걸면 글자까지 바탕으로 녹아 밝음 2.66:1 · 어두움 3.52:1 이 됐다.
  const tone = useMemo(
    () => baseTone !== null && muted ? failedBubbleFor(palette, baseTone) : baseTone,
    [baseTone, muted, palette],
  );
  // 말풍선이 실제로 서는 내 글인가(줄 보기 배치에서는 말풍선이 없어 거짓이다). 머리 색과 본문 잉크가 같은 판정을 읽는다.
  const mine = tone !== null && bubble === 'mine';
  // 색 흐름(#8126)은 목록 안에 선 내 글에만 깔린다. 못 보낸 글은 옅은 한 색이다.
  const inFlow = useInBubbleFlow();
  const flow = mine && inFlow ? tokens.mineFlow : null;
  return {palette, tokens, tone, mine, flow, shadow: raised ? palette.elevationRest : undefined, claim: onLayer ? always : undefined};
}

/** 뜬 층에서는 말풍선 밖의 빈 곳을 누르면 층이 닫힌다. 말풍선은 그 누름을 제가 받아 읽던 답이 사라지지 않게 한다. */
const always = () => true;

/**
 * 인용 머리를 **자기 말풍선**에 담아 단독으로 그린다. 말풍선 **안** 윗칸이 되어야 할 머리가 앉을 말풍선이 없는 자리에서 쓴다:
 * 본문이 없는 답장(첨부만·카드만 보낸 행), 코드 블록이 첫 블록인 글, 이모티콘만 보낸 글, 줄 보기 배치(`layout: 'row'`).
 * 말풍선이 있는 행에서는 쓰지 않는다 — 그때 머리는 첫 말풍선의 윗칸이다(`MessageBody` 의 `quoteHead`).
 */
function bubbleShape(corners?: PhoneShape['corners']) {
  return corners && {
    minWidth: CONV.bubbleMinWidth,
    borderTopLeftRadius: corners.topLeft,
    borderTopRightRadius: corners.topRight,
    borderBottomLeftRadius: corners.bottomLeft,
    borderBottomRightRadius: corners.bottomRight,
  };
}

export function QuoteHeadBubble({
  corners,
  quoteHead,
  bubble,
  muted = false,
}: {
  corners?: PhoneShape['corners'];
  quoteHead: QuoteHeadSpec;
  bubble: 'mine' | 'other' | null;
  muted?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {palette, tokens, tone, mine, flow} = useBubbleTone(bubble, muted);
  const base = useMemo(
    () => tone ?? {bg: otherBubbleFill(palette), fg: palette.text},
    [tone, palette],
  );
  // 머리뿐인 말풍선: 띠를 따로 어둡히지 않는다(말풍선 전체가 머리다) — 구분선도 없다.
  const colors = useMemo(
    () => ({...quoteHeadFor(palette, base, mine), fill: base.bg}),
    [palette, base, mine],
  );
  return (
    <View
      testID="quote-head-bubble"
      style={[styles.bubble, {backgroundColor: base.bg, borderRadius: tokens.radius}, bubbleShape(corners)]}>
      {flow !== null && !muted ? <BubbleFlowFill stops={flow} shape={[{borderRadius: tokens.radius}, bubbleShape(corners)]} /> : null}
      <QuoteBlock {...quoteHead} colors={flow !== null && !muted ? {...quoteHeadOnFlow(flow, base), fill: 'transparent'} : colors} radius={tokens.radius} corners={corners} />
    </View>
  );
}

/**
 * 한 메시지의 본문.
 *
 * `muted` 는 보내는 중인 메아리의 유일한 차이다 — 같은 해부, 흐린 색. 서버 사본이
 * 이 행을 대체할 때 글이 다시 흐르면 안 되므로 모양은 하나뿐이다.
 *
 * ## 평문 경로는 예전 그대로다
 *
 * 마크업이 없는 본문은 **예전과 같은 `Text` 하나**로 그려진다. 이 타임라인의
 * 대부분이 그런 메시지이므로, 그 자리에서 밀도가 바뀌면 이 배치는 고친 것보다
 * 많은 것을 바꾼 셈이 된다. `isPlainText` 가 그 갈림을 판정하고, 그것도 코어의
 * 함수다.
 */
/**
 * 내 글의 배치 (#6187, 시안 6 B1, 2026-11-30 확정). 주면 말풍선이 줄의 **오른쪽 끝**에 묶이고 폭 상한이 pt 값이 된다.
 *
 * - `maxWidth`: 말풍선 폭 상한(화면 폭 × `CONV.mineMaxRatio`). 시각 칸이 무엇을 들든 이 값이 말풍선의 폭을 정한다.
 * - `beside`: 마지막 말풍선의 바깥 아래 옆(왼쪽)에 서는 칸(`BubbleSideMeta`). 마지막 덩어리가 말풍선이 아니면(코드 블록 · 큰 이모티콘)
 *   옆자리가 없으므로 그 덩어리 **아래 오른쪽**에 한 줄로 선다.
 * - `bleed`: 말풍선 줄이 본문 칸 왼쪽 밖으로 나가도 되는 폭. 행은 아바타 칸을 그대로 비워 두고(폭 전체를 쓰는 카드 · 코드 블록의 자리와 폭이
 *   그대로다), 말풍선 · 오른쪽 끝에 서는 딸린 것들(#6365 — 사진 · 링크 카드 · 큰 이모티콘 · 단독 인용 머리)의 줄만 그 칸까지 써서 시각 칸이 설 자리를 얻는다.
 *
 * 남의 글(#6188, `side: 'end'`)은 거울이다: 말풍선은 왼쪽 그대로이고 폭 상한이 「본문 칸 − 시각 칸」(pt)이다. `beside` 는 **마지막 산문 말풍선**
 * (코드 블록이 뒤따라도) 또는 큰 이모티콘의 오른쪽 아래에 선다. 옆자리가 없는 아래 줄(`below`)은 없다 — 덩어리가 없는 줄의 시각은 이름 줄이 진다.
 */
export type BubbleEdge = {
  onPillAnchor?: ((width: number, emojiOnly: boolean) => void) | undefined;
  sendTone?: Animated.Value;
  /** 말풍선의 어느 쪽에 시각 칸이 서는가 — `'start'`(기본) 내 글은 왼쪽, `'end'` 남의 글은 오른쪽(#6188). */
  side?: 'start' | 'end';
  maxWidth: number;
  beside: React.ReactNode | null;
  /**
   * 마지막 덩어리가 말풍선이 아닐 때 그 아래 한 줄에 세우는 칸(#6187 코드 High 5). 시각을 내려놓은 줄에서도 시각 줄의 높이를 지키는 판
   * (`BubbleSideMeta` 의 `holdTime`)이라, 다음 글이 붙어도 이 줄이 낮아지지 않는다. 안 주면 `beside` 다.
   */
  below?: React.ReactNode | null;
  bleed: number;
  /**
   * 행이 낭독 원소 하나로 합쳐지지 않는 줄(칩 · 재시도 단추가 따로 읽히는 줄)에서 **첫 말풍선**이 말할 행의 낭독 문장(#6187 코드 High 3).
   * 이름 줄이 없는 내 글은 이 문장이 글쓴이 · 시각을 말할 자리다. 칩과 단추는 말풍선 밖이라 독립 초점을 지킨다.
   */
  label?: string;
  /**
   * 말풍선을 누르면(#6838, 보내기 시안 3판 P-6 — 실패한 글의 이유를 눌러 펼친다). 주면 말풍선이 단추가 되고 행의 낭독 문장(`label`)을 단추가 말한다.
   */
  onPress?: () => void;
  /** 말풍선을 길게 누르면(#6838 — 10초가 지난 기다리는 글의 메뉴). */
  onLongPress?: () => void;
  /** 누르면 무엇이 되는지(낭독 힌트). */
  pressHint?: string;
  /** 누르면 펼치는 것이 펼쳐져 있나(낭독의 펼침 상태). */
  expanded?: boolean;
};

export function BubblePress({edge, label, children, prose}: {
  edge?: BubbleEdge;
  label?: string;
  children: React.ReactNode;
  prose?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  if (!edge) return <>{children}</>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={edge.pressHint}
      accessibilityState={edge.expanded === undefined ? undefined : {expanded: edge.expanded}}
      onPress={edge.onPress}
      onLongPress={edge.onLongPress}
      style={prose ? styles.bubblePress : undefined}
      testID="message-bubble-press">
      {children}
    </Pressable>
  );
}

// 이미 서 있던 내 말풍선에 다음 글이 붙을 때만 오른쪽 아래를 접는다.
function useSendCorner(corners?: PhoneShape['corners']) {
  const reduce = useContext(ReduceMotionRefContext);
  const target = corners?.bottomRight;
  const joined = corners && corners.bottomRight < corners.bottomLeft;
  const previous = useRef(target);
  const [value] = useState(() => new Animated.Value(target ?? 0));
  React.useLayoutEffect(() => {
    const from = previous.current;
    previous.current = target;
    if (target === undefined) return;
    if (!joined || reduce?.current || from === undefined || from <= target) {
      value.setValue(target);
      return;
    }
    const run = Animated.timing(value, {
      toValue: target, duration: SEND_CORNER_MS, easing: EASE_OUT, useNativeDriver: true,
    });
    run.start();
    return () => run.stop();
  }, [joined, target, reduce, value]);
  return joined ? {borderBottomRightRadius: value} : undefined;
}

export function MessageBody({
  sendScale,
  corners,
  body,
  muted = false,
  selectable = false,
  directory,
  selfMemberId,
  bubble = null,
  wordTap,
  quoteHead,
  searchMatch,
  searchCurrent = false,
  landed = false,
  edge,
}: {
  corners?: PhoneShape['corners'];
  sendScale?: Animated.AnimatedInterpolation<number>;
  body: string;
  /**
   * 말풍선 (#4300). `'mine'`·`'other'` 면 **산문**(문단·목록)을 그 사람의 말풍선에 담고,
   * 코드 블록은 말풍선 밖 **전체 폭**에 둔다(에이전트 출력은 넓게 — 긴 로그 한 줄이 말풍선을
   * 늘리지 않는다). `null`(기본)이나 외양 토큰 `bubble.layout === 'row'` 면 예전 평면 행이다.
   */
  bubble?: 'mine' | 'other' | null;
  muted?: boolean;
  /** Active roster members are the authority for whether a token is a mention. */
  directory?: Directory;
  /** Current member, used to mark self mentions (`message-self-mention`). */
  selfMemberId?: string;
  /**
   * 본문 텍스트를 손가락으로 고를 수 있나.
   *
   * iOS 의 텍스트 선택은 그 자체가 길게 누르기라 메시지 액션 시트와 같은 제스처를
   * 다툰다. 그 판정은 행이 들고 있으므로(행만이 자기에게 시트가 있는지 안다)
   * 여기서는 받기만 한다.
   *
   * **마크다운 경로에도 내려간다** (design-review M-1). 첫 판은 평문 경로에만
   * 걸어서, 마크다운을 담은 낙관적 메아리(시트가 없는 행 — 그래서 선택이 텍스트를
   * 꺼내는 **유일한** 길인 행)에서 그 길이 사라졌다. BL-2 의 잔여였다.
   */
  selectable?: boolean;
  /** 글 속의 멘션과 링크가 행의 제스처와 나누는 것. 안 주면 멘션은 글자 스타일뿐이고, 링크는 누르기만 있다. */
  wordTap?: WordTap;
  /**
   * 인용 머리의 재료 (#5381 Q4). 주면 이 본문의 **첫 말풍선 안 윗칸**에 머리가 서고 가는 선 아래가 본문이다. 첫 말풍선이 없는 자리(코드 블록이
   * 첫 블록 · 이모티콘만 · 줄 보기 배치)에서는 머리가 자기 말풍선으로 본문 **위**에 선다(`QuoteHeadBubble`) — 인용을 그리지 않는 길은 없다.
   */
  quoteHead?: QuoteHeadSpec | undefined;
  /**
   * 대화 안 검색으로 착지한 메시지의 **찾은 말**(#5384). 주면 본문의 글자 조각 중 이 말과 같은 곳이 말풍선 안에서 칠해진다(`MatchedText`). 인용 머리·코드 블록·인라인 코드·멘션은
   * 본문 글자 잎을 거치지 않아 칠해지지 않는다. 안 주면(기본) 행은 평소와 같다.
   */
  searchMatch?: string | undefined;
  /** 지금 보고 있는 결과인가(#8126). 말풍선에 고리가 서고 찾은 글자가 진해진다. */
  searchCurrent?: boolean | undefined;
  /** 검색이나 알림으로 찾아온 글이다: 말풍선이(없는 배치면 글자 바탕이) 한 번 물든다(#8092). */
  landed?: boolean;
  /** 좌우 배치(#6187 내 글 · #6188 남의 글 `side: 'end'`) — 위 `BubbleEdge`. 안 주면(줄 보기 배치 · 배치를 모르는 표면) 예전 그대로 왼쪽 · 본문 칸 폭이다. */
  edge?: BubbleEdge | undefined;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const expressions = useExpressionItems();
  const expressionBody = useMemo(
    () => prepareExpressionBody(body, expressions),
    [body, expressions],
  );
  const blocks = useMemo(
    () => isPlainText(expressionBody.markdown) ? null : parseMarkdown(expressionBody.markdown),
    [expressionBody.markdown],
  );
  const probe = useContext(BubbleProbeContext);
  const lead = useContext(ThreadLeadContext);
  const growing = useContext(Growing);
  const {palette, tokens, tone, mine, flow, shadow, claim} = useBubbleTone(bubble, muted);
  const sendCorner = useSendCorner(mine ? corners : undefined);
  const ink = useMemo(
    () =>
      tone !== null && bubble !== null
        ? {fg: tone.fg, bg: flow !== null && !muted ? weakestFlowFill(flow, tone.fg) : tone.bg, mine}
        : null,
    [tone, bubble, mine, flow, muted],
  );
  // 찾은 글자 강조(#5384): 칩 색은 말풍선에서 유도한다(내 말풍선이 신호색이어도 읽힌다). 말풍선이 없는 평면 행은 바탕 위 본문 글자색이 기준이다.
  const matchSpec = useMemo<SearchMatchSpec | null>(() => {
    if (searchMatch === undefined || searchMatch.trim() === '') return null;
    const base = tone ?? {bg: palette.bg, fg: palette.text};
    if (searchCurrent) {
      const {fill, ink: letters} = currentMatchFor(palette, base, mine);
      return {query: searchMatch, style: [styles.match, {backgroundColor: fill, color: letters}]};
    }
    const {fill} = searchMatchFor(palette, base, mine);
    return {query: searchMatch, style: fill === null ? styles.match : [styles.match, {backgroundColor: fill}]};
  }, [searchMatch, searchCurrent, palette, tone, mine, styles.match]);
  const spreadBubble = useSpreadBubble();
  const hop = useMatchHop(searchCurrent);
  // 인용 머리 (#5381). 말풍선 안 윗칸(`inBubbleHead`)과 단독 말풍선(`standaloneHead`)은 같은 재료에서 나온다. 단독은 줄 보기 배치·첫 블록이 코드인 글·
  // 이모티콘에서 말풍선 대신 선다 — 그 자리에서 머리를 빼면 인용이 말없이 사라진다.
  const headTone = useMemo(
    () => tone ?? {bg: otherBubbleFill(palette), fg: palette.text},
    [tone, palette],
  );
  const headColors = useMemo(
    () => (flow !== null && !muted ? quoteHeadOnFlow(flow, headTone) : quoteHeadFor(palette, headTone, mine)),
    [flow, muted, palette, headTone, mine],
  );
  // 머리 띠는 말풍선 가장자리까지 차므로 위쪽 두 모서리를 말풍선과 같은 반경으로 둥글린다(자르기 `overflow` 없이).
  const inBubbleHead =
    quoteHead === undefined ? null : (
      <QuoteBlock {...quoteHead} colors={headColors} divider radius={tokens.radius} corners={corners} />
    );
  const standaloneHeadBubble =
    quoteHead === undefined ? null : (
      <QuoteHeadBubble corners={corners} quoteHead={quoteHead} bubble={bubble} muted={muted} />
    );
  // 말풍선이 실제로 서는 내 글 배치인가(줄 보기 배치에서는 말풍선이 없어 `edge` 가 와도 예전 그대로다).
  const edged = edge !== undefined && tone !== null ? edge : undefined;
  // 남의 글의 거울 배치(#6188): 말풍선은 왼쪽, 시각 칸은 그 오른쪽.
  const endEdge = edged !== undefined && edged.side === 'end' ? edged : undefined;
  // 남의 글(#6188): 단독 머리 말풍선도 시각 칸을 비운 상한 안이고 `[머리][시각 칸]` 줄이다. 본문이 코드 블록뿐이면 그 머리가 이 줄의 맨 아래
  // 덩어리라 시각이 그 옆에 선다(수리 1 — 행 · 목록의 `standaloneQuoteHead` 가 이 줄을 덩어리로 센다). 시각이 없어도 줄 모양은 같다.
  const headBeside =
    endEdge !== undefined && blocks !== null && blocks.length > 0 && blocks.every(block => block.kind === 'code')
      ? endEdge.beside
      : null;
  // 내 글(#6365): 단독 머리 말풍선도 오른쪽 끝에 서고 폭 상한 안이다(머리 + 코드 블록 — 코드 블록은 그대로 왼쪽 본문 칸).
  const mineEdge = edged !== undefined && endEdge === undefined ? edged : undefined;
  const standaloneHead =
    standaloneHeadBubble !== null && mineEdge !== undefined ? (
      <View style={[styles.mineChunk, {maxWidth: mineEdge.maxWidth}]} testID="quote-head-mine">
        {standaloneHeadBubble}
      </View>
    ) : standaloneHeadBubble !== null && endEdge !== undefined ? (
      <View style={[styles.edgeLine, styles.edgeLineEnd]} testID="quote-head-line">
        <View style={[styles.edgeChunkEnd, {maxWidth: endEdge.maxWidth}]}>{standaloneHeadBubble}</View>
        {headBeside}
      </View>
    ) : (
      standaloneHeadBubble
    );
  // 마지막 덩어리에 옆자리가 없을 때(코드 블록 · 큰 이모티콘) 시각 칸은 그 아래 오른쪽 한 줄이다(내 글만).
  const belowNode = edged === undefined || endEdge !== undefined ? null : edged.below !== undefined ? edged.below : edged.beside;
  const edgeBelow =
    belowNode === null || belowNode === undefined ? null : (
      <View style={styles.edgeBelow} testID="row-side-meta-below">
        {belowNode}
      </View>
    );
  // 행의 낭독 문장은 첫 말풍선 하나가 진다(`BubbleEdge.label`).
  let labelPending = edged?.label !== undefined;
  // 접고 펼칠 때 자리를 맞추는 것은 줄의 첫 말풍선이다(#8126).
  let spreadPending = spreadBubble !== undefined;
  const wrapProse = (
    children: React.ReactNode,
    key?: number,
    withHead = false,
    last = false,
  ): React.JSX.Element => {
    if (tone === null) {
      // 줄 보기 배치: 말풍선이 없다. 머리는 단독 말풍선으로 본문 위에 선다.
      return (
        <React.Fragment key={key}>
          {withHead ? standaloneHead : null}
          {children}
        </React.Fragment>
      );
    }
    const head = withHead ? inBubbleHead : null;
    const spoken = labelPending ? edged?.label : undefined;
    // 이 말풍선이 시각 칸과 한 줄로 묶이는가(묶이면 열쇠는 줄이 진다). 남의 글은 시각이 없어도 같은 줄이다(아래).
    const lined = edged !== undefined && last;
    labelPending = false;
    // 내 글의 말풍선이 단추인가(#6838): 그러면 낭독 문장은 단추가 말하고 말풍선 상자는 말하지 않는다.
    const press =
      edged !== undefined && endEdge === undefined && (edged.onPress !== undefined || edged.onLongPress !== undefined)
        ? edged
        : undefined;
    const shellSpoken = press === undefined ? spoken : undefined;
    // 기다림과 확정은 같은 내 글 색이다. 실패만 대비를 지키는 옅은 채움으로 이어진다.
    // 흐름 위에서는 실패의 옅은 채움이 그 위로 배어 나온다(색을 섞으면 기다리는 동안 한 색으로 덮인다).
    const fill = flow !== null ? undefined : edged?.sendTone?.interpolate({inputRange: [0, 1], outputRange: [tokens.mine.bg, tone.bg]});
    const fade = flow !== null ? edged?.sendTone : undefined;
    const flowing = flow !== null && (!muted || fade !== undefined);
    const spreadRef = spreadPending ? spreadBubble : undefined;
    spreadPending = false;
    const box = (
      <Animated.View
        ref={spreadRef as never}
        accessible={shellSpoken !== undefined ? true : undefined}
        accessibilityLabel={shellSpoken}
        key={lined || press !== undefined ? undefined : key}
        onStartShouldSetResponder={claim}
        testID="message-bubble"
        onLayout={probe || (lined && edged.onPillAnchor) ? event => {
          const frame = event.nativeEvent.layout;
          if (lined) edged.onPillAnchor?.(frame.width, false);
          probe?.({kind: 'bubble', key: String(key ?? 0), frame}, body);
        } : undefined}
        style={[
          styles.bubble,
          {backgroundColor: tone.bg, borderRadius: tokens.radius, boxShadow: shadow},
          bubbleShape(corners),
          sendCorner,
          sendScale && [styles.sendOrigin, {transform: [{scale: sendScale}]}],
          searchCurrent ? {boxShadow: matchRing(palette), transform: [{scale: hop}]} : null,
          // 머리가 있는 말풍선: 머리는 말풍선 가장자리까지 가득 차고(띠), 본문은 안쪽 여백을 따로 진다.
          head === null ? {paddingHorizontal: tokens.padX, paddingVertical: tokens.padY} : null,
          // 내 글: 오른쪽 끝에 묶고 폭 상한은 pt 값이다. 시각 칸은 이 폭을 정하지 않는다(줄지 않는다).
          // 남의 글(#6188): 왼쪽 그대로, 폭 상한은 「본문 칸 − 시각 칸」이다 — 시각이 서지 않는 말풍선도 같은 상한이라 시각이 옮겨 가도 다시 흐르지 않는다.
          endEdge !== undefined
            ? [styles.bubbleEdgeEnd, {maxWidth: endEdge.maxWidth}]
            : edged !== undefined
            ? [styles.bubbleEdge, {maxWidth: edged.maxWidth}]
            : null,
        ]}>
        {flowing && flow !== null ? <BubbleFlowFill stops={flow} shape={[{borderRadius: tokens.radius}, bubbleShape(corners), sendCorner]} /> : null}
        {fade ? (
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, {backgroundColor: tone.bg, opacity: fade, borderRadius: tokens.radius}, bubbleShape(corners), sendCorner]}
            testID="send-bubble-tone"
          />
        ) : null}
        {fill ? (
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, {backgroundColor: fill, borderRadius: tokens.radius}, bubbleShape(corners), sendCorner]}
            testID="send-bubble-tone"
          />
        ) : null}
        <LandedTintFade landed={landed} fill={mine ? landedOn(tone.fg) : undefined} shape={[{borderRadius: tokens.radius}, bubbleShape(corners), sendCorner]} />
        {head}
        {head === null ? (
          children
        ) : (
          <View style={{paddingHorizontal: tokens.padX, paddingVertical: tokens.padY}}>{children}</View>
        )}
      </Animated.View>
    );
    const shell =
      press === undefined ? (
        box
      ) : (
        <BubblePress key={lined ? undefined : key} edge={press} label={spoken} prose>
          {box}
        </BubblePress>
      );
    if (endEdge !== undefined) {
      if (!last) return shell;
      // 남의 글의 시각이 서는 말풍선 줄: [말풍선][시각 칸], 왼쪽 맞춤 · 아래 맞춤(#6188 — 내 글 줄의 거울).
      // 시각이 다른 줄로 가도(`beside` 가 `null`) 줄을 그대로 둔다 — 줄을 빼면 말풍선이 새로 마운트된다(수리 1).
      return (
        <View key={key} style={[styles.edgeLine, styles.edgeLineEnd]} testID="message-bubble-line">
          {growing ? <GrowBubble fill={tone.bg} radius={tokens.radius} topLeft={corners?.topLeft}>{shell}</GrowBubble> : shell}
          {endEdge.beside}
        </View>
      );
    }
    if (edged === undefined || !last) return shell;
    // 마지막 말풍선의 줄: [시각 칸][말풍선], 오른쪽 맞춤 · 아래 맞춤(시안 `.bl{display:flex;align-items:flex-end;gap:6px}`).
    return (
      <View key={key} style={[styles.edgeLine, {marginLeft: -edged.bleed}]} testID="message-bubble-line">
        {edged.beside}
        {shell}
      </View>
    );
  };
  const mentions = useMemo<MentionRendering>(() => {
    // Keep the pre-markdown path cheap: ordinary prose neither walks the
    // directory nor changes its rendered shape just because this prop exists.
    if (blocks === null || directory === undefined) return NO_MENTIONS;
    // 활성 멤버의 핸들 · ASCII 별칭을 지금 멤버와 표시 이름으로 푼다(ADR-0201 v2 H2, 시안 A).
    return {
      directory,
      targets: mentionTargetMap(directory.members),
      selfMemberId: selfMemberId ?? null,
      tap: wordTap,
    };
  }, [blocks, directory, selfMemberId, wordTap]);

  if (expressionBody.replacements.size > 0 && expressionBody.size !== 'inline') {
    const row = (
      <View onLayout={edged?.onPillAnchor ? e => edged.onPillAnchor?.(e.nativeEvent.layout.width, true) : undefined}
        style={styles.expressionRow} testID={`expression-body-${expressionBody.size}`}>
        {expressionBody.tokens.map((token, index) => token.type === 'expression'
          ? ( <ExpressionImage key={index} expression={token.expression} size={expressionBody.size} />
          )
          : null)}
      </View>
    );
    // 이모티콘만 보낸 답장: 말풍선이 없다 — 머리는 단독 말풍선으로 이모티콘 위에 선다(인용을 말없이 지우지 않는다).
    // 내 글의 시각 칸은 옆자리가 없어 아래 오른쪽 한 줄이다(#6187). 남의 글은 큰 이모티콘의 오른쪽 아래다(#6188, 시안 6 B4).
    // 남의 글의 이모티콘 줄은 시각이 있든 없든 같은 줄이고 상한(본문 칸 − 시각 칸) 안에서 다음 줄로 넘어간다(수리 1).
    const emoji =
      mineEdge !== undefined ? (
        // 내 글(#6365): 큰 이모티콘도 오른쪽 끝에 서고 폭 상한 안에서 줄을 바꾼다. 시각 칸은 그 왼쪽 아래(칸이 비어도 줄 모양은 그대로).
        <View style={[styles.edgeLine, {marginLeft: -mineEdge.bleed}]} testID="message-bubble-line">
          {mineEdge.beside}
          <View style={[styles.edgeChunkEnd, {maxWidth: mineEdge.maxWidth}]}>{row}</View>
        </View>
      ) : endEdge !== undefined ? (
        <View style={[styles.edgeLine, styles.edgeLineEnd]} testID="message-bubble-line">
          <View style={[styles.edgeChunkEnd, {maxWidth: endEdge.maxWidth}]}>{row}</View>
          {endEdge.beside}
        </View>
      ) : (
        row
      );
    // 내 글의 이모티콘 줄은 시각 칸이 옆(왼쪽)에 있어 아래 줄이 없다.
    const emojiBelow = mineEdge !== undefined ? null : edgeBelow;
    return standaloneHead === null && emojiBelow === null ? (
      emoji
    ) : (
      <View style={styles.markdown}>
        {standaloneHead}
        {emoji}
        {emojiBelow}
      </View>
    );
  }

  if (blocks === null || blocks.length === 0) {
    return (
      <MatchScope spec={matchSpec}>
      <ExpressionTextContext.Provider value={expressionBody.replacements}>
      <BubbleInk.Provider value={ink}>
        {wrapProse(
          <Text
            style={[styles.paragraph, lead && styles.lead, muted && styles.muted, ink && {color: ink.fg}]}
            selectable={selectable}
            lineBreakStrategyIOS={WORD_WRAP}
            {...paragraphProbeProps(probe, '0.0', body)}>
            <ExpressionText text={expressionBody.markdown} />
          </Text>,
          undefined,
          true,
          true,
        )}
      </BubbleInk.Provider>
      </ExpressionTextContext.Provider>
      </MatchScope>
    );
  }

  if (tone === null) {
    return (
      <MatchScope spec={matchSpec}>
      <ExpressionTextContext.Provider value={expressionBody.replacements}>
      <View style={styles.markdown} testID="message-markdown">
        {standaloneHead}
        {blocks.map((block, index) => (
          <BlockNode
            key={index}
            block={block}
            muted={muted}
            selectable={selectable}
            mentions={mentions}
            probeKey={`0.${index}`}
            probeBody={body}
          />
        ))}
      </View>
      </ExpressionTextContext.Provider>
      </MatchScope>
    );
  }

  // 산문 블록은 이어진 것끼리 한 말풍선에, 코드 블록은 말풍선 밖에서 끊는다.
  const nodes: React.JSX.Element[] = [];
  let run: React.JSX.Element[] = [];
  // 인용 머리(#5381)는 **맨 위**에 한 번만 선다: 첫 블록이 산문이면 그 첫 말풍선의 윗칸이고, 코드 블록이 먼저면 말풍선이 없으므로 단독 말풍선으로 먼저 선다.
  let headPlaced = quoteHead === undefined;
  const flush = (last = false): void => {
    if (run.length === 0) return;
    nodes.push(
      wrapProse(<View style={styles.markdown}>{run}</View>, nodes.length, !headPlaced, last),
    );
    headPlaced = true;
    run = [];
  };
  blocks.forEach((block, index) => {
    const node = (
      <BlockNode
        key={index}
        block={block}
        codePress={index === blocks.length - 1 && mineEdge?.onPress ? mineEdge : undefined}
        muted={muted}
        selectable={selectable}
        mentions={mentions}
        // 이 블록이 앉을 말풍선의 이름: 코드 블록이나 앞 말풍선이 `nodes` 에 이미 들어간 만큼이다.
        probeKey={`${nodes.length}.${index}`}
        probeBody={body}
      />
    );
    if (block.kind === 'code') {
      // 남의 글(#6188): 시각은 마지막 **산문** 말풍선 옆이다 — 뒤에 코드 블록만 남았으면 지금 닫는 말풍선이 그것이다.
      flush(endEdge !== undefined && !blocks.slice(index + 1).some(rest => rest.kind !== 'code'));
      if (!headPlaced) {
        // 코드 블록이 첫 블록이다(앞 산문이 있었다면 위 `flush` 가 이미 첫 말풍선에 머리를 놓았다).
        nodes.push(<React.Fragment key="quote-head">{standaloneHead}</React.Fragment>);
        headPlaced = true;
      }
      nodes.push(<React.Fragment key={`c${index}`}>{node}</React.Fragment>);
    } else {
      run.push(node);
    }
  });
  // 마지막 덩어리가 산문이면 그 말풍선이 시각 칸을 옆에 둔다. 코드 블록이 마지막이면 아래 오른쪽 한 줄이다.
  const endsInProse = run.length > 0;
  flush(true);
  if (!endsInProse && edgeBelow !== null) nodes.push(<React.Fragment key="side-below">{edgeBelow}</React.Fragment>);

  return (
    <MatchScope spec={matchSpec}>
    <ExpressionTextContext.Provider value={expressionBody.replacements}>
    <BubbleInk.Provider value={ink}>
      <View style={styles.markdown} testID="message-markdown">
        {nodes}
      </View>
    </BubbleInk.Provider>
    </ExpressionTextContext.Provider>
    </MatchScope>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  expressionRow: {flexDirection: 'row', flexWrap: 'wrap', gap: space.xs},
  markdown: {gap: space.sm},
  // 말풍선은 내용 폭까지만 — 짧은 글(「네네」)은 좁다. 가장 넓어도 행 칸(본문 열)을 넘지 않는다.
  sendOrigin: {transformOrigin: 'right bottom'},
  bubble: {alignSelf: 'flex-start', maxWidth: '100%'},
  // 내 글의 말풍선(#6187): 줄의 오른쪽 끝에 서고 줄지 않는다 — 옆 칸이 무엇을 들든 폭은 `maxWidth`(pt)와 내용이 정한다.
  bubbleEdge: {alignSelf: 'flex-end', flexShrink: 0},
  // 단추가 된 내 말풍선(#6838)의 상자 — 말풍선과 같은 자리 · 같은 폭(줄지 않는다).
  bubblePress: {alignSelf: 'flex-end', flexShrink: 0},
  // 남의 글의 말풍선(#6188): 왼쪽 그대로 · 줄지 않는다 — 폭은 `maxWidth`(본문 칸 − 시각 칸)와 내용이 정하고 시각 칸이 남는 자리에 선다.
  bubbleEdgeEnd: {flexShrink: 0},
  // 남의 글의 시각 줄: [덩어리][시각 칸], 왼쪽 맞춤.
  edgeLineEnd: {justifyContent: 'flex-start'},
  // 내 글의 단독 인용 머리(#6365): 오른쪽 끝에 서는 상자 — 폭은 내용, 상한은 `maxWidth`.
  mineChunk: {alignSelf: 'flex-end'},
  // 큰 이모티콘 묶음은 줄지 않는다 — 시각 칸이 남는 자리에 선다.
  edgeChunkEnd: {flexShrink: 0},
  // 마지막 말풍선의 줄: 시각 칸 + 말풍선, 오른쪽 맞춤 · 아래 맞춤. 왼쪽으로 `bleed` 만큼 본문 칸 밖까지 쓴다(`BubbleEdge`).
  // 말풍선 ↔ 칸은 공용 격자 4(시안 `.bl{gap:6px}`).
  edgeLine: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'flex-end',
    alignSelf: 'stretch',
    gap: space.xs,
  },
  // 옆자리가 없는 마지막 덩어리(코드 블록 · 큰 이모티콘) 아래의 시각 한 줄 — 오른쪽 맞춤.
  // 칸은 줄 폭을 다 받고(칩이 쓸 폭을 재려고 — `SideMetaRoom`) 안의 것들이 오른쪽 끝에 붙는다.
  edgeBelow: {alignItems: 'stretch'},
  // 줄 높이에 여유(0.01pt)를 둔다(#5288·#4894): 두 줄로 접힌 글이 첫 줄만 그려지고 말풍선 오른쪽에서 잘리던 결함의 원인은 글 상자 높이가
  // float 반올림으로 줄 수의 요구보다 1e-4pt 낮게 내려오는 것이다 — 정수 줄 높이 글은 매번 그 길에 든다. 근거·실측은 `design/lineHeadroom.ts`.
  paragraph: {fontSize: font.body, color: color.text, lineHeight: headroomLineHeight(line.body)},
  /** 스레드 화면 원글의 글(#8126, 확정 시안 18/27). 답글의 말풍선 글(16)보다 한 단 크다. */
  lead: {fontSize: 18, lineHeight: headroomLineHeight(27)},
  muted: {color: color.textMuted},
  strong: {fontWeight: '700'},
  // 찾은 글자(#5384). 채움은 말풍선에서 유도한 값이라 스타일에 못 박지 않고 `matchSpec` 이 얹는다. 글자색은 두지 않는다 — 말풍선 잉크를 상속한다.
  match: {fontWeight: '700'},
  em: {fontStyle: 'italic'},
  // 인라인 코드와 코드 블록은 한 얼굴을 쓴다: 인용된 글자이지 카드가 아니다.
  // 색을 따로 박지 않는다 — **상속**되어야 보내는 중인 행의 흐린 색이 그 안의
  // 코드까지 닿는다(웹이 같은 이유로 색을 뺐다).
  inlineCode: {
    fontFamily: 'Menlo',
    fontSize: font.label,
    backgroundColor: color.surfacePressed,
  },
  link: {color: color.accentText, textDecorationLine: 'underline'},
  /**
   * 보낸 글 안의 태그 (시안 A): 바탕 없이 18pt 프로필 그림 + 이름, 신호 글자색, 굵기 600.
   * 사람 · 에이전트 · 나를 부른 태그가 같은 꼴이고, 내 말풍선이나 대비가 모자라는 말풍선
   * 색 위에서는 말풍선 잉크(`ink.fg`)를 따른다.
   */
  mention: {
    color: color.accentText,
    fontWeight: '600',
  },
  mentionFaceBox: {overflow: 'visible'},
  mentionFace: {position: 'absolute', left: 0},
  // N-1: `#0b0d11` 은 토큰이 아니었고 **앱 배경보다 더 어두웠다**. 웹은 반대
  // 방향으로 한 단 **올린다**(`bg-surface-hover`) — 코드 상자는 파묻히는 것이
  // 아니라 떠 있는 것이다. 폰의 그 한 단이 `surface` 이고, 이 파일의 카드들이
  // 이미 쓰는 값이다.
  codeWrap: {
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.surface,
    overflow: 'hidden',
  },
  codeHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: space.sm,
    paddingRight: space.xs,
    paddingTop: space.xs,
  },
  codeLang: {fontSize: font.meta, color: color.textFaint},
  // 44pt 는 `hitSlop` 으로 만든다 — 실제 높이를 44 로 올리면 코드 상자마다 머리줄이
  // 그만큼 두꺼워지고, 답 하나에 상자가 셋이면 화면 한 뼘이 사라진다.
  codeCopy: {minHeight: 24, justifyContent: 'center', paddingHorizontal: space.sm},
  codeCopyLabel: {fontSize: font.meta, color: color.textMuted, fontWeight: '600'},
  pressed: {opacity: PRESSED_OPACITY},
  codeScroll: {},
  codeContent: {padding: space.sm},
  // ===========================================================================
  // 색을 박지 않는다 (design-review H-4).
  //
  // 첫 판은 `color: textMuted` 를 박았는데, 그 값이 **`muted` 와 같은 값**이었다
  // — 즉 확정된 코드 블록과 「보내는 중」 본문이 같은 잉크였다. 그리고 낙관적
  // 메아리가 흐려질 때 그 안의 코드만 안 흐려졌다: 자기 상태에 대해 두 가지를
  // 말하는 행이다.
  //
  // 같은 파일이 인라인 코드에 대해 이미 그 규칙을 적어 뒀는데(「색을 따로 박지
  // 않는다 — 상속되어야 …」) 블록이 그것을 깨고 있었다. 웹도 `CODE_CLASS` 에
  // 색이 없고 같은 문장을 적어 뒀다.
  //
  // RN 은 `View` 를 통해 색을 상속시키지 않으므로 「안 박는다」가 곧 「부모를
  // 따라간다」가 아니다 — 그래서 `muted` 를 명시적으로 내려보낸다(이 파일이
  // 문단·목록에서 이미 하는 것과 같은 배선). 기본은 본문과 **같은 잉크**다:
  // 사람이 꺼내러 온 것(명령어·해시·경로)이 산문보다 한 급 아래일 이유가 없다.
  // ===========================================================================
  code: {fontFamily: 'Menlo', fontSize: font.meta, color: color.text, lineHeight: headroomLineHeight(line.code)},
  list: {gap: space.xs},
  listItem: {flexDirection: 'row', gap: space.xs},
  // ===========================================================================
  // 마커 칸 (design-review M-4)
  //
  // 첫 판은 불릿과 숫자에 **같은 칸**(`minWidth: 18`)을 줬다. 그 하나의 값은 둘
  // 다에게 틀렸다:
  //
  // - 불릿 `•` 는 1.5 글자쯤 되는 칸 안에서 왼쪽에 붙고, 글머리와 본문 사이가
  //   이유 없이 벌어진다.
  // - 숫자는 `1.` 과 `10.` 의 폭이 다른데 왼쪽 정렬이라 **마침표가 어긋난다** —
  //   9번과 10번 사이에서 본문 시작점이 한 글자씩 밀린다.
  //
  // 그래서 칸을 가른다. 불릿은 글자 하나만큼, 숫자는 두 자리 + 마침표만큼 잡고
  // **오른쪽 정렬**한다(마침표가 한 줄에 선다 = 본문 시작점이 한 줄에 선다).
  // ===========================================================================
  listMarker: {
    fontSize: font.body,
    lineHeight: headroomLineHeight(line.body),
    color: color.textMuted,
    // 두 자리 + 마침표만큼. **오른쪽 정렬**이라 마침표가 한 줄에 서고, 그래서
    // 9번과 10번의 본문 시작점도 한 줄에 선다.
    minWidth: 22,
    textAlign: 'right',
  },
  // 불릿 칸. 글자가 아니라 도형이므로 폭이 서체와 무관하다.
  listBulletCell: {width: 10, height: 22, alignItems: 'center', justifyContent: 'center'},
  listBulletDot: {width: 4, height: 4, borderRadius: 2, backgroundColor: color.textMuted},
  listBulletDotMuted: {backgroundColor: color.textFaint},
  // ===========================================================================
  // 목록 글은 `flex: 1` 이 아니라 `flexShrink: 1` 이다 (#4894).
  //
  // 말풍선은 **내용 폭**(`alignSelf: 'flex-start'` + `maxWidth: '100%'`)이고, 그 안쪽 폭은 자식들의 자연 폭 중 가장 넓은
  // 것이다. `flex: 1` 은 `flexBasis: 0` 이라 자연 폭에 **0 을 낸다** — 목록 글은 말풍선 폭에 아무 몫도 못 하고, 폭은
  // 다른 형제(앞 문단)나 마커 칸만으로 정해졌다. 시뮬레이터에서 잰 결과(수리 전, 폭 375~430 모두):
  //
  //   - 목록만 있는 글: 말풍선 폭 38pt(= 안쪽 여백 24 + 불릿 칸 14), 글 상자 폭 0pt — 글이 **아예 안 보인다**.
  //   - 문단 + 목록: 말풍선이 문단 폭(115pt)으로 접히고, 목록 글은 그 77pt 에서 줄바꿈하는데 말풍선 높이(170pt)는
  //     넓은 폭으로 쟀던 첫 판의 값이라, 글 높이 합 345pt 가 **말풍선 아래로 넘쳐 다음 행을 덮는다**.
  //
  // `flexShrink: 1` 은 자연 폭(`AtMost` 로 잰 줄바꿈 폭)을 몫으로 내고, 모자랄 때만 줄어든다. 줄어든 폭에서의 높이는
  // 가로줄의 교차축이라 마지막 판에서 다시 재어지므로, 말풍선 폭과 글 높이가 같은 폭을 본다.
  // ===========================================================================
  listText: {flexShrink: 1, fontSize: font.body, color: color.text, lineHeight: headroomLineHeight(line.body)},
});
