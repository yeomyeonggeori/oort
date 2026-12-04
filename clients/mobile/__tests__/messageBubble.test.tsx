import type {Message} from '@momo/core/lib/api';
import {contrast} from '@momo/core/design/color';
import {catalogEntries, deriveCatalogMode} from '@momo/core/design/deriveCatalog';
import {SIGNAL_PRESETS} from '@momo/core/design/signal';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, render, screen} from './fixtures/darkWorld';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {Dimensions} from 'react-native';

import {resolveAppearance} from '../src/design/appearanceState';
import {DS2_COMBOS} from '../src/design/ds2Tokens';
import {FixedScheme} from '../src/design/theme';
import {color, darkPalette, ds2Radius, lightPalette, SAFE_GUTTER, type Palette} from '../src/design/tokens';
import {
  bubbleFor,
  BUBBLE_MIN_CONTRAST,
  failedBubbleFor,
  otherBubbleFill,
  quoteHeadFor,
} from '../src/features/conversation/bubble';
import {CONV} from '../src/features/conversation/convDesign';
import {LandedTintFade} from '../src/features/conversation/LandedTintFade';
import {
  BubbleProbeContext,
  MessageBody,
  type BubbleProbeEvent,
} from '../src/features/conversation/MessageBody';
import {MessageRow, PendingRow, rowPressedBackground} from '../src/features/conversation/MessageRow';
import {
  blendOver,
  landedFace,
  LANDED_TINT_ALPHA,
  LANDED_TINT_MAX_ALPHA,
  PRESS_FACE_MIN_CONTRAST,
  pressFace,
  ROW_FACE,
} from '../src/features/conversation/rowFace';
import {flat, member} from './testkit';

// =============================================================================
// #4300 — 폰 말풍선(Buzz 식) + 눌림·착지 강조 면.
//
// 각 단정은 일부러 구현을 깨 봐서 빨개지는 것을 확인했다. 결과표는 PR 본문(= progress.md
// 「사보타주」). 각 `it` 끝 「깨뜨리면」이 그 사보타주다.
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BASE_MS = 1_700_000_000_000;

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '박서연', handle: 'seoyeon'}),
  member({id: OTHER, displayName: '이도현', handle: 'dohyeon'}),
]);

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    channelId: 'ch',
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: '네네',
    state: 'sent',
    createdAtMs: BASE_MS,
    ...over,
  };
}

const ACTIONS = {
  myMemberId: SELF,
  onToggleReaction: async () => {},
  onEdit: async () => {},
  onDelete: async () => {},
};

function row(over: Partial<React.ComponentProps<typeof MessageRow>> = {}) {
  return (
    <MessageRow
      message={message()}
      startsGroup
      directory={DIRECTORY}
      chips={[]}
      nowMs={BASE_MS}
      actions={ACTIONS}
      {...over}
    />
  );
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
const SRC = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, '../src/features/conversation', name), 'utf8');

afterEach(cleanup);

/** 눌린 상태의 `rowInner` 스타일 — Pressable 의 style 함수를 `pressed: true` 로 부른다. */
function pressedStyle() {
  const pressable = screen.UNSAFE_root.findAll(
    (node: {props?: Record<string, any>}) => node.props?.testID === 'message-press' && typeof node.props.style === 'function',
  )[0];
  const fn = pressable.props.style as (s: {pressed: boolean}) => unknown;
  return flat(fn({pressed: true}));
}

// -----------------------------------------------------------------------------
// 눌림·착지 강조 면
// -----------------------------------------------------------------------------

describe('행 강조 면 — 화면 끝에서 띄운 둥근 면', () => {
  it('바깥 + 안쪽 = 옛 거터, 모서리는 DS2 행 사다리다 — 말풍선 모서리를 읽지 않는다', () => {
    expect(ROW_FACE.outer + ROW_FACE.inner).toBe(SAFE_GUTTER);
    expect(ROW_FACE.radius).toBe(ds2Radius.row);
    // 말풍선 모서리(#4307 에서 owner 가 키울 수 있다)와 **다른 값이고**, 읽는 길도 없다.
    expect(CONV.bubbleRadius).not.toBe(ROW_FACE.radius);
    const code = codeOnly(SRC('rowFace.ts')) + codeOnly(SRC('LandedTintFade.tsx'));
    expect(code).not.toMatch(/bubble/i);
    // 깨뜨리면: ROW_FACE.radius 를 CONV.bubbleRadius 로 → 위 두 단정이 빨개진다.
  });

  it('세 겹(눌림 · 서 있는 착지 · 물러나는 덮개)이 같은 상자·같은 모서리다', () => {
    const view = render(row({landed: true}));
    const bowl = flat(screen.getByTestId('message-row').props.style);
    // 서 있는 착지 = 그릇의 배경. 그릇이 화면 끝에서 outer 떨어진 둥근 상자다.
    expect(bowl.marginHorizontal).toBe(ROW_FACE.outer);
    expect(bowl.borderRadius).toBe(ROW_FACE.radius);
    expect(bowl.backgroundColor).toBe(landedFace(color));
    // 테두리는 없다(owner 2026-10-31, #4949) — 덧그림 뷰도, 그릇의 테두리도.
    expect(screen.queryByTestId('message-row-landed-edge')).toBeNull();
    expect(bowl.borderWidth).toBeUndefined();

    // 눌림 = 그릇 안쪽 Pressable 이 같은 상자를 꽉 채운다(마진 없음 = 그릇과 같은 경계).
    const pressed = pressedStyle();
    expect(pressed.borderRadius).toBe(bowl.borderRadius);
    expect(pressed.marginHorizontal).toBeUndefined();
    expect(pressed.paddingHorizontal).toBe(ROW_FACE.inner);
    expect(pressed.backgroundColor).toBe(rowPressedBackground(color));

    // 물러나는 덮개 = 그릇을 네 변 0 으로 꽉 채우는 절대 배치 + 같은 모서리.
    view.rerender(row({landed: false}));
    const fade = flat(screen.getByTestId('message-row-landed-fade').props.style);
    expect(fade).toMatchObject({top: 0, right: 0, bottom: 0, left: 0});
    expect(fade.borderRadius).toBe(bowl.borderRadius);
    expect(fade.backgroundColor).toBe(bowl.backgroundColor);
    // 덮개도 테두리를 들지 않는다 — 서 있던 면과 같은 색·같은 상자로 이어받아 녹는다.
    expect(fade.borderWidth).toBeUndefined();
    expect(fade.borderColor).toBeUndefined();
    // 깨뜨리면(각각): 그릇 borderRadius 제거 · rowInner borderRadius 제거 · 덮개 borderRadius 제거
    //                 · 덮개를 다른 값으로 → 해당 줄만 빨개진다.
  });

  it('아바타·이름·본문이 강조 면 가장자리에 닿지 않고, 본문 x 는 옛 자리 그대로다', () => {
    render(row({startsGroup: true}));
    const bowl = flat(screen.getByTestId('message-row').props.style);
    const inner = flat(screen.getByTestId('message-press').props.style);
    // 화면 왼쪽 끝 → 내용: 바깥 마진 + 안쪽 패딩 = 옛 거터 16 + 아바타 40 + 간격 10 = 66.
    expect(Number(bowl.marginHorizontal) + Number(inner.paddingLeft)).toBe(
      SAFE_GUTTER + CONV.avatar + CONV.avatarGap,
    );
    // 면 가장자리 → 내용 시작 ≥ 안쪽 여백 10(아바타는 절대 배치 left 가 같은 값).
    expect(Number(inner.paddingLeft) - CONV.avatar - CONV.avatarGap).toBe(ROW_FACE.inner);
    expect(inner.paddingHorizontal).toBe(ROW_FACE.inner);
    // 아바타 칸은 면 안쪽 여백만큼 안에서 시작한다(옛 SAFE_GUTTER 가 아니다 — 그릇이 6 안쪽).
    const slot = flat(screen.getByTestId('message-avatar-slot').props.style);
    expect(slot.left).toBe(ROW_FACE.inner);
    // 깨뜨리면: rowAvatar.left 를 SAFE_GUTTER 로 되돌리면 아바타가 6 어긋난다.
  });

  it('PendingRow(낙관적 메아리)도 같은 그릇·같은 안쪽 여백을 진다', () => {
    render(
      <PendingRow
        pending={{
          clientMsgId: 'c-1',
          channelId: 'ch',
          authorMemberId: SELF,
          body: '보내는 중',
          status: 'sending',
        } as never}
        startsGroup
        directory={DIRECTORY}
      />,
    );
    const bowl = flat(screen.getByTestId('pending-row').props.style);
    expect(bowl.marginHorizontal).toBe(ROW_FACE.outer);
  });
});

describe('눌림 틴트 — 강조색 10%, 안 보이는 테마만 surface', () => {
  it('기본 팔레트에서는 강조색 10% 알파 틴트다', () => {
    expect(rowPressedBackground(color)).toBe(color.accent + '1a');
    // 깨뜨리면: pressFace 가 항상 surface 를 돌려주게 → 빨강.
  });

  it('틴트 합성면이 바닥에서 안 갈리면(바닥 한계 미만) surface 로 물러난다', () => {
    // accent 가 바닥과 거의 같은 가상 팔레트 — 틴트는 눈에 안 보인다.
    const face = pressFace({accent: '#101010', bg: '#111111', surface: '#222222'});
    expect(face).toEqual({color: '#222222', fellBack: true});
    // 깨뜨리면: 문턱 비교를 항상 참으로 → 이 줄 빨강.
  });

  const COMBOS = [
    ...DS2_COMBOS.flatMap(([theme, mode]) =>
      [null, ...Object.keys(SIGNAL_PRESETS)].map(preset => {
        const p = resolveAppearance(theme, mode, preset ? {preset} as never : null).palette;
        return [`${theme}/${mode}/${preset ?? 'default'}`, p] as const;
      }),
    ),
    ...catalogEntries().flatMap(e =>
      (['light', 'dark'] as const).flatMap(mode => {
        const d = deriveCatalogMode(e.id, mode);
        if (!d) return [];
        const t = d.tokens as unknown as {
          color: Record<string, string>;
          derived: Record<string, string>;
          canvas: string[];
        };
        return [
          [
            `catalog:${e.id}/${mode}`,
            {
              accent: t.color.signal,
              onAccent: t.color['on-signal'],
              surface: t.color.surface,
              surfacePressed: t.derived['surface-pressed'],
              text: t.color.ink,
              bg: t.canvas[1],
              warn: t.color.warn,
              warnSurface: t.color['warn-soft'],
            },
          ] as const,
        ];
      }),
    ),
  ];

  /** 서 있는 착지 면이 바닥에서 이만큼은 갈려야 테두리 없이 면만으로 선다(`PRESS_FACE_MIN_CONTRAST` 와 같은 줄). */
  const LANDED_FACE_MIN_CONTRAST = 1.1;
  /**
   * 내 말풍선(accent 채움)이 착지 면 위에서도 갈려야 하는 최소 대비. 이전 면(`warnSurface`)의 최저는 3.05 였다.
   * 새 면(경고색 ≈9.8%)의 최저는 `noeul/light/default` 의 2.91 — 그 테마는 맨 바닥과도 3.0x 라 면이 깎은 것은
   * 0.1 안쪽이다. 면을 더 옅게 하면 분리는 늘지만 가시성(1.10)이 깨진다(8% 에서 1.08) — 가시성을 지켰다.
   */
  const LANDED_OWN_BUBBLE_MIN_CONTRAST = 2.9;

  it('조합 수가 많다 — 내장 3 테마 × 2 모드 × (기본 + 프리셋) + 카탈로그 전체', () => {
    expect(COMBOS.length).toBeGreaterThan(60);
  });

  it('모든 조합에서 눌림 면이 바닥에서 보인다', () => {
    const fellBack: string[] = [];
    for (const [name, p] of COMBOS) {
      const face = pressFace(p);
      if (face.fellBack) {
        fellBack.push(name);
        // 물러난 테마는 surface 가 최소한 바닥과 갈려야 한다(1.0 이면 눌림이 안 보인다).
        expect(`${name} ${contrast(p.surface, p.bg) > 1.0}`).toBe(`${name} true`);
      } else {
        const seen = blendOver(p.accent, p.bg, 0.1);
        expect(`${name} ${contrast(seen, p.bg) >= PRESS_FACE_MIN_CONTRAST}`).toBe(`${name} true`);
      }
    }
    // 눈으로 볼 수 있게 이름을 남긴다 — 물러난 테마가 늘면 이 목록이 증거다.
    expect(fellBack.length).toBeLessThan(COMBOS.length / 4);
  });

  it('모든 조합에서 착지 면은 경고색 10% 이하이고, 테두리 없이 면만으로 바닥에서 보이며, 내 말풍선과 갈린다 (#4949)', () => {
    expect(LANDED_TINT_ALPHA).toBeLessThanOrEqual(LANDED_TINT_MAX_ALPHA);
    for (const [name, p] of COMBOS) {
      const warn = (p as {warn?: string}).warn;
      expect(`${name} warn=${warn !== undefined}`).toBe(`${name} warn=true`);
      const face = landedFace({warn: warn as string});
      // 실제로 칠해지는 색의 알파 바이트를 읽는다 — 상수가 아니라 결과를 잰다.
      expect(face).toMatch(/^#[0-9a-f]{6}[0-9a-f]{2}$/i);
      const alpha = parseInt(face.slice(7), 16) / 255;
      expect(`${name} alpha<=${alpha <= LANDED_TINT_MAX_ALPHA}`).toBe(`${name} alpha<=true`);
      // 알파 면이 바닥 위에 합성된 색.
      const seen = blendOver(face.slice(0, 7), p.bg, alpha);
      expect(`${name} visible=${contrast(seen, p.bg) >= LANDED_FACE_MIN_CONTRAST}`).toBe(
        `${name} visible=true`,
      );
      expect(`${name} bubble=${contrast(p.accent, seen) >= LANDED_OWN_BUBBLE_MIN_CONTRAST}`).toBe(
        `${name} bubble=true`,
      );
    }
    // 깨뜨리면(각각): LANDED_TINT_ALPHA 를 0.2 로 → alpha 줄이 빨강 · 0.03 으로 → visible 줄이 빨강 ·
    //                 warn 대신 accent 로 칠하면 → bubble 줄이 빨강.
  });
});

// -----------------------------------------------------------------------------
// 말풍선
// -----------------------------------------------------------------------------

describe('말풍선 — 토큰으로만 그린다', () => {
  it('내 글은 강조색 말풍선 + onAccent 글자다', () => {
    render(row({message: message({authorMemberId: SELF, body: '내가 쓴 글'})}));
    const mine = flat(screen.getByTestId('message-bubble').props.style);
    expect(mine.backgroundColor).toBe(color.accent);
    expect(flat(screen.getByText('내가 쓴 글').props.style).color).toBe(color.onAccent);
  });

  it('남 글(사람·에이전트)은 표면 말풍선 + 본문 글자다', () => {
    render(row({message: message({authorMemberId: OTHER, body: '남이 쓴 글'})}));
    const other = flat(screen.getByTestId('message-bubble').props.style);
    expect(other.backgroundColor).toBe(otherBubbleFill(color));
    expect(flat(screen.getByText('남이 쓴 글').props.style).color).toBe(color.text);
    // 깨뜨리면: 내 글/남 글 판정을 뒤집으면 두 시험 모두 빨강(색 뒤바뀜 사보타주).
  });

  // 시안 6 B1(owner 2026-11-30 확정, #6187)이 #4300의 「내 글도 왼쪽」을 대체했다: 내 글은 오른쪽, 남의 글은 왼쪽이다. 자리의 계약은
  // `phoneSideLayout.test.tsx` 가 재고, 여기는 말풍선 모양(내용 폭 · 반경 · 안쪽 여백)이 양쪽에서 같은지를 본다.
  it('남의 글은 왼쪽 정렬·내용 폭 — 짧은 글은 좁다', () => {
    render(row({message: message({authorMemberId: OTHER, body: '네네'})}));
    const style = flat(screen.getByTestId('message-bubble').props.style);
    expect(style.alignSelf).toBe('flex-start');
    // 내용 폭이다(폭을 못 박지 않는다). 상한은 본문 칸에서 시각 칸 42를 비운 pt 값이다(#6188, 시안 6 덧물음 ㄷ — 폭마다의 수는 `phoneSideLayout`).
    expect(style.width).toBeUndefined();
    const column = Dimensions.get('window').width - 2 * (ROW_FACE.outer + ROW_FACE.inner) - CONV.avatar - CONV.avatarGap;
    // 시험 창의 글자 배율(2)에서는 시각 칸이 배율 상한(1.6)까지 넓어져 상한이 42보다 더 준다 — 수용 기준은 「본문 칸 − 42 이하」다.
    expect(typeof style.maxWidth).toBe('number');
    expect(style.maxWidth).toBeLessThanOrEqual(column - 42);
    expect(style.marginLeft).toBeUndefined();
    expect(style.borderRadius).toBe(CONV.bubbleRadius);
    expect(style.paddingHorizontal).toBe(CONV.bubblePadX);
    expect(style.paddingVertical).toBe(CONV.bubblePadY);
    // 깨뜨리면: alignSelf 를 'stretch'/'flex-end' 로 → 빨강.
  });

  it('내 글은 오른쪽 끝 · 내용 폭 — 모양(반경 · 안쪽 여백)은 남의 글과 같다', () => {
    render(row({message: message({authorMemberId: SELF, body: '네네'})}));
    const style = flat(screen.getByTestId('message-bubble').props.style);
    expect(style.alignSelf).toBe('flex-end');
    expect(style.marginLeft).toBeUndefined();
    expect(style.borderRadius).toBe(CONV.bubbleRadius);
    expect(style.paddingHorizontal).toBe(CONV.bubblePadX);
    expect(style.paddingVertical).toBe(CONV.bubblePadY);
  });

  it('말풍선 모서리는 행 강조 면 모서리와 따로다', () => {
    render(row());
    expect(flat(screen.getByTestId('message-bubble').props.style).borderRadius).toBe(
      CONV.bubbleRadius,
    );
    expect(flat(screen.getByTestId('message-row').props.style).borderRadius).toBe(ROW_FACE.radius);
  });

  it('코드 블록은 말풍선에 가두지 않는다 — 앞뒤 산문만 각자 말풍선에 든다', () => {
    render(
      <MessageBody
        bubble="other"
        body={'먼저 이걸 돌려 보세요.\n\n```sh\necho hi\n```\n\n그다음 알려 주세요.'}
      />,
    );
    const bubbles = screen.getAllByTestId('message-bubble');
    expect(bubbles).toHaveLength(2);
    const code = screen.getByTestId('message-code-block');
    for (const bubble of bubbles) {
      expect(bubble.findAll((n: unknown) => n === code)).toHaveLength(0);
    }
    // 코드 상자가 말풍선의 padding 을 물지 않는다: 부모 중에 말풍선이 없다.
    let node = code as unknown as {parent: unknown; props?: {testID?: string}} | null;
    while (node) {
      expect(node.props?.testID).not.toBe('message-bubble');
      node = node.parent as typeof node;
    }
    // 깨뜨리면: 'code' 갈래를 run 에 넣으면(전부 한 말풍선) 위 단정이 빨강.
  });

  it('말풍선 안 링크·인라인 코드는 말풍선 잉크로 읽힌다(내 글: 신호색 채움 위)', () => {
    render(
      <MessageBody
        bubble="mine"
        body={'`npm test` 와 [문서](https://example.com) 를 봐 주세요'}
      />,
    );
    expect(flat(screen.getByTestId('message-link').props.style).color).toBe(color.onAccent);
    const code = flat(screen.getByTestId('message-inline-code').props.style);
    expect(code.backgroundColor).toBe(color.onAccent + '2e');
  });

  it('말풍선 밖(bubble 없음)은 예전 그대로다 — 말풍선이 생기지 않는다', () => {
    render(<MessageBody body={'평문 하나'} />);
    expect(screen.queryByTestId('message-bubble')).toBeNull();
  });

  it('카드·첨부는 말풍선 밖이다 — 말풍선은 본문(MessageBody)만 감싼다', () => {
    const code = codeOnly(SRC('MessageRow.tsx'));
    // 말풍선 prop 은 MessageBody(와 본문이 없을 때 인용 머리를 자기 말풍선에 담는 QuoteHeadBubble, #5381)에만 걸리고
    // AgentCard·ArtifactCard·AttachmentList 에는 없다.
    const uses = code.match(/bubble=/g) ?? [];
    expect(uses).toHaveLength(4); // (확정 행 + 낙관적 메아리) × (본문 + 단독 인용 머리)
    expect(code.match(/<MessageBody[\s\S]*?bubble=/g) ?? []).toHaveLength(2);
    expect(code.match(/<QuoteHeadBubble[^>]*bubble=/g) ?? []).toHaveLength(2);
    expect(code).not.toMatch(/<(AgentCard|ArtifactCard|AttachmentList)[^>]*bubble/);
  });

  it('낙관적 메아리는 내 말풍선이다(서버 사본이 대체해도 모양이 안 바뀐다 — 흐리지 않는다, #4455)', () => {
    render(
      <PendingRow
        pending={{
          clientMsgId: 'c-1',
          channelId: 'ch',
          authorMemberId: SELF,
          body: '보내는 중',
          status: 'sending',
        } as never}
        startsGroup
        directory={DIRECTORY}
      />,
    );
    const style = flat(screen.getByTestId('message-bubble').props.style);
    expect(style.backgroundColor).toBe(color.accent);
    // 정상 전송의 메아리는 서버 사본과 같은 불투명도다 — 0.6 에서 1.0 으로 튀면 그것이 곧 색 깜빡임이다.
    expect(style.opacity).toBeUndefined();
  });

  it('실패한 메아리만 옅다 — 채움만 옅고 불투명도 막은 없다 (실패 줄은 예전 그대로, #5294)', () => {
    render(
      <PendingRow
        pending={{
          clientMsgId: 'c-1',
          channelId: 'ch',
          authorMemberId: SELF,
          body: '못 보낸 글',
          status: 'failed',
        } as never}
        startsGroup
        directory={DIRECTORY}
      />,
    );
    const style = flat(screen.getByTestId('message-bubble').props.style);
    const faded = failedBubbleFor(color, bubbleFor(color).mine);
    expect(style.backgroundColor).toBe(faded.bg);
    // 옅다: 정상 전송 메아리의 신호색 채움이 아니다.
    expect(style.backgroundColor).not.toBe(color.accent);
    // 옅기는 채움의 몫이다 — 말풍선 전체에 막(opacity)을 걸면 글자가 바탕으로 함께 녹는다(밝음 2.66:1 · 어두움 3.52:1).
    expect(style.opacity).toBeUndefined();
    // 깨뜨리면: MessageBody 가 muted 에 `opacity: 0.6` 을 되돌리면 → 마지막 단정이 빨갛다.
  });
});

/** 모든 테마·모드·신호색 조합 + 카탈로그 팔레트의 말풍선 입력(채움·글자·보조 글자 토큰). */
function allBubblePalettes(): (readonly [string, Record<string, string>])[] {
  return [
    ...DS2_COMBOS.flatMap(([theme, mode]) =>
      [null, ...Object.keys(SIGNAL_PRESETS)].map(preset => [
        `${theme}/${mode}/${preset ?? 'default'}`,
        resolveAppearance(theme, mode, preset ? ({preset} as never) : null).palette as unknown as Record<string, string>,
      ] as const),
    ),
    ...catalogEntries().flatMap(e =>
      (['light', 'dark'] as const).flatMap(mode => {
        const d = deriveCatalogMode(e.id, mode);
        if (!d) return [];
        const t = d.tokens as unknown as {
          color: Record<string, string>;
          derived: Record<string, string>;
          canvas: string[];
        };
        return [
          [
            `catalog:${e.id}/${mode}`,
            {
              // `mode`·`backdrop` 이 없으면 `otherBubbleFill` 이 조용히 바닥을 `bg` 로 읽는다(#5421) — 라이트 행을 옛 규칙으로 재는 초록이 된다.
              mode,
              backdrop: 'canvas',
              accent: t.color.signal,
              onAccent: t.color['on-signal'],
              surface: t.color.surface,
              surfacePressed: t.derived['surface-pressed'],
              text: t.color.ink,
              textMuted: t.color['ink-muted'],
              bg: t.canvas[1],
            },
          ] as const,
        ];
      }),
    ),
  ];
}

describe('말풍선 토큰 — 덮어쓰기와 대비', () => {
  it('layout·radius 덮어쓰기를 받고, 범위를 벗어나면 기본으로 돌아간다', () => {
    expect(bubbleFor(color, {layout: 'row'}).layout).toBe('row');
    expect(bubbleFor(color).layout).toBe('bubble');
    expect(bubbleFor(color, {radius: 24}).radius).toBe(24);
    expect(bubbleFor(color, {radius: 99}).radius).toBe(CONV.bubbleRadius);
    // 깨뜨리면: layout 갈래를 'bubble' 고정으로 → 첫 줄 빨강.
  });

  it('대비를 못 지키는 덮어쓰기는 통째로 버린다(반쪽만 먹이지 않는다)', () => {
    const t = bubbleFor(color, {mine: {bg: '#ffffff', fg: '#fefefe'}});
    expect(t.mine).toEqual({bg: color.accent, fg: color.onAccent});
    const ok = bubbleFor(color, {mine: {bg: '#000000', fg: '#ffffff'}});
    expect(ok.mine).toEqual({bg: '#000000', fg: '#ffffff'});
    // 깨뜨리면: 대비 검사를 지우면 첫 줄 빨강.
  });

  it('모든 조합에서 두 말풍선의 글자 대비가 4.5:1 이상이다', () => {
    const bad: string[] = [];
    const all = allBubblePalettes();
    for (const [name, p] of all) {
      const b = bubbleFor(p as never);
      if (contrast(b.mine.fg, b.mine.bg) < BUBBLE_MIN_CONTRAST) bad.push(`${name} mine`);
      if (contrast(b.other.fg, b.other.bg) < BUBBLE_MIN_CONTRAST) bad.push(`${name} other`);
      // 보내지 못한 내 말풍선(#5294): 옅힌 채움 위에서도 글자 대비가 4.5:1 이상 — 모든 테마·신호색·모드에서.
      const failed = failedBubbleFor(p as never, b.mine);
      if (contrast(failed.fg, failed.bg) < BUBBLE_MIN_CONTRAST) bad.push(`${name} mine-failed`);
    }
    expect(bad).toEqual([]);
    expect(all.length).toBeGreaterThan(60);
    // 깨뜨리면: 내 말풍선 글자를 text 로(onAccent 대신) → 다수 조합이 빨강.
    // 깨뜨리면: failedBubbleFor 가 글자색을 tone.fg(onAccent) 그대로 두고 채움만 옅히면 → 모든 조합의 mine-failed 가 빨강.
  });
});

describe('인용 머리의 색 (#5381 Q4) — 말풍선 안 윗칸', () => {
  it('모든 조합에서 머리 글자가 띠 위에서 4.5:1 이상이고, 띠는 말풍선과 갈려 보이거나 말풍선 그대로다', () => {
    const bad: string[] = [];
    let bands = 0;
    for (const [name, p] of allBubblePalettes()) {
      const b = bubbleFor(p as never);
      const cases = [
        ['mine', b.mine, true],
        ['other', b.other, false],
        ['mine-failed', failedBubbleFor(p as never, b.mine), true],
      ] as const;
      for (const [kind, tone, mine] of cases) {
        const head = quoteHeadFor(p as never, tone, mine);
        if (contrast(head.label, head.fill) < BUBBLE_MIN_CONTRAST) bad.push(`${name} ${kind} label`);
        if (contrast(head.excerpt, head.fill) < BUBBLE_MIN_CONTRAST) bad.push(`${name} ${kind} excerpt`);
        if (head.fill !== tone.bg) {
          bands += 1;
          // 띠가 섰다면 말풍선과 보이게 갈려 있다.
          if (contrast(head.fill, tone.bg) < 1.08) bad.push(`${name} ${kind} band invisible`);
        }
        // 구분선은 띠 위에서 보인다(띠와 같은 색이면 선이 없는 것이다).
        if (head.line === head.fill) bad.push(`${name} ${kind} line`);
      }
    }
    expect(bad).toEqual([]);
    // 띠가 서는 조합이 대다수다(전부 물러나면 이 검사가 아무것도 재지 않는 초록이다).
    expect(bands).toBeGreaterThan(100);
    // 깨뜨리면: 띠 단계가 글자 대비를 안 보고 첫 단계를 쓰면 → 다크의 신호색(밝은 말풍선) 위 어두운 글자 조합이 빨강.
    // 깨뜨리면: 띠를 `tone.bg` 그대로 두면(어둡히지 않으면) → `bands` 가 0 이라 마지막 단정이 빨강.
  });

  it('내 말풍선 글자는 말풍선 본래 글자색이고, 남 말풍선 글자는 보조 글자색이다', () => {
    const b = bubbleFor(color);
    expect(quoteHeadFor(color, b.mine, true).label).toBe(b.mine.fg);
    expect(quoteHeadFor(color, b.other, false).label).toBe(color.textMuted);
  });
});

// -----------------------------------------------------------------------------
// #5294 (화면 검수 5a M5) — 보내지 못한 내 말풍선의 글자는 두 스킴 모두 본문 AA(4.5:1)를 지킨다.
//
// 옛 판은 말풍선 전체에 `opacity: 0.6` 을 걸었다. RN 은 불투명도를 자식(글자)까지 한 장으로 합성하므로 채움과 글자가 함께 바탕(`bg`)으로
// 녹아 밝음 2.66:1 · 어두움 3.52:1 이었다. 그래서 여기서는 **그려진 트리**의 채움·글자·불투명도를 읽어 바탕 위에 합성한 뒤 잰다.
// -----------------------------------------------------------------------------

const FAILED_ECHO = {
  clientMsgId: 'c-1',
  channelId: 'ch',
  authorMemberId: SELF,
  body: '못 보낸 글',
  status: 'failed',
} as never;

describe.each([
  ['light', lightPalette],
  ['dark', darkPalette],
] as ReadonlyArray<readonly ['light' | 'dark', Palette]>)('보내지 못한 내 말풍선 글자 대비 — %s (#5294)', (scheme, palette) => {
  it('그려진 채움 위 글자가 바탕에 합성된 뒤에도 4.5:1 이상이고, 못 보냈다는 것은 채움으로 보인다', () => {
    render(
      <FixedScheme scheme={scheme}>
        <PendingRow pending={FAILED_ECHO} startsGroup directory={DIRECTORY} />
      </FixedScheme>,
    );
    const bubble = flat(screen.getByTestId('message-bubble').props.style);
    const text = flat(screen.getByText('못 보낸 글').props.style);
    const alpha = typeof bubble.opacity === 'number' ? bubble.opacity : 1;
    // 불투명도는 자식까지 한 장으로 합성된다 — 채움도 글자도 같은 알파로 바탕(`bg`) 위에 얹힌다.
    const fill = blendOver(String(bubble.backgroundColor), palette.bg, alpha);
    const ink = blendOver(String(text.color), palette.bg, alpha);
    expect(contrast(ink, fill)).toBeGreaterThanOrEqual(BUBBLE_MIN_CONTRAST);
    // 옅기는 여전히 보인다 — 채움이 정상 전송의 신호색이 아니다(그냥 막을 걷어 낸 것이 아니다).
    expect(String(bubble.backgroundColor).toLowerCase()).not.toBe(palette.accent.toLowerCase());
    // 깨뜨리면: MessageBody 가 muted 에 `opacity: 0.6` 을 되돌리면 → 밝음 2.66 · 어두움 3.52 로 첫 단정이 빨갛다.
  });
});

// 덮개 단독 렌더 — 모서리가 컴포넌트 자체의 것임을 한 번 더(행 밖에서도).
describe('LandedTintFade 단독', () => {
  it('덮개 자체가 둥근 모서리를 든다', () => {
    const view = render(<LandedTintFade landed />);
    view.rerender(<LandedTintFade landed={false} />);
    act(() => {});
    const fade = screen.queryByTestId('message-row-landed-fade');
    if (fade) expect(flat(fade.props.style).borderRadius).toBe(ROW_FACE.radius);
  });
});

// -----------------------------------------------------------------------------
// #4894 — 말풍선 안 글이 잘리거나 말풍선 밖으로 넘치지 않는다.
//
// **이 파일의 단정은 보조다.** jest 에는 Yoga 도 TextKit 도 없어 폭이 전부 0 이라, 잘림은 여기서 못 잰다.
// 재는 곳은 시뮬레이터이고 구동기는 `measure/run-bubble-clip.sh`(→ `bubbleClip.tsx` + `bubble-clip-check.mjs`)다.
// 여기서는 그 측정이 짚어 낸 **원인 한 줄**(목록 글의 `flex: 1`)이 되돌아오지 않게 하는 것과, 측정 seam 이 앱에서
// 아무것도 붙이지 않는다는 것만 지킨다.
// -----------------------------------------------------------------------------

describe('말풍선 안 목록 글 — 내용 폭 말풍선에서 0 폭으로 접히지 않는다 (#4894)', () => {
  function listText(body: string) {
    render(<MessageBody bubble="other" body={body} />);
    return flat(screen.getByText('둘째 항목은 조금 더 길어요').props.style);
  }

  it('목록 글은 flexShrink 1 이다 — flexBasis 0 인 flex: 1 이 아니다', () => {
    const style = listText('- 첫째\n- 둘째 항목은 조금 더 길어요');
    // `flex: 1` 은 flexBasis 0 이라 내용 폭 말풍선(`alignSelf: 'flex-start'`)의 폭에 0 을 낸다. 시뮬레이터 실측(수리 전):
    // 목록만 있는 글은 말풍선 38pt · 글 상자 0pt(안 보임), 문단 + 목록은 글 높이 합 345pt 가 말풍선 170pt 밖으로 넘쳤다.
    expect(style.flexShrink).toBe(1);
    expect(style.flex).toBeUndefined();
    expect(style.flexGrow).toBeUndefined();
    // 깨뜨리면: listText 를 `{flex: 1, …}` 로 되돌린다 → 빨강(시뮬레이터 측정은 H·G 가 빨강).
  });

  it('번호 목록도 같다', () => {
    const style = listText('1. 첫째\n2. 둘째 항목은 조금 더 길어요');
    expect(style.flexShrink).toBe(1);
    expect(style.flex).toBeUndefined();
  });
});

describe('측정 seam — 하네스가 없으면 앱에는 아무 핸들러도 붙지 않는다 (#4894)', () => {
  const BODY = '가운데에 **굵게** 가 든 글이라 마크다운 갈래로 간다.\n\n- 목록 항목';

  it('Provider 가 없으면 말풍선·문단·목록 글에 onLayout / onTextLayout 이 없다', () => {
    render(<MessageBody bubble="other" body={BODY} />);
    const bubble = screen.getByTestId('message-bubble');
    expect(bubble.props.onLayout).toBeUndefined();
    const paragraph = screen.getByText(/가운데에/);
    expect(paragraph.props.onLayout).toBeUndefined();
    expect(paragraph.props.onTextLayout).toBeUndefined();
    const item = screen.getByText('목록 항목');
    expect(item.props.onLayout).toBeUndefined();
    expect(item.props.onTextLayout).toBeUndefined();
    // 깨뜨리면: probe 가 null 이어도 핸들러를 붙이도록(`paragraphProbeProps` 의 첫 줄을 지움) → 빨강.
  });

  it('평문 갈래도 같다', () => {
    render(<MessageBody bubble="other" body="평문 한 줄" />);
    expect(screen.getByTestId('message-bubble').props.onLayout).toBeUndefined();
    expect(screen.getByText('평문 한 줄').props.onLayout).toBeUndefined();
    expect(screen.getByText('평문 한 줄').props.onTextLayout).toBeUndefined();
  });

  it('Provider 가 있으면 말풍선·문단·목록 글이 key 와 함께 틀을 보고한다', () => {
    const events: BubbleProbeEvent[] = [];
    render(
      <BubbleProbeContext.Provider value={event => events.push(event)}>
        <MessageBody bubble="other" body={BODY} />
      </BubbleProbeContext.Provider>,
    );
    const frame = {nativeEvent: {layout: {x: 1, y: 2, width: 30, height: 40}}} as never;
    screen.getByTestId('message-bubble').props.onLayout(frame);
    screen.getByText(/가운데에/).props.onLayout(frame);
    screen.getByText('목록 항목').props.onLayout(frame);
    screen
      .getByText('목록 항목')
      .props.onTextLayout({nativeEvent: {lines: [{x: 0, y: 0, width: 5, height: 6, text: '목록'}]}} as never);
    expect(events.map(e => `${e.kind}:${e.key}`)).toEqual([
      'bubble:0',
      'text:0.0',
      'text:0.1.0',
      'lines:0.1.0',
    ]);
    // 깨뜨리면: 목록 글의 `paragraphProbeProps` 를 지운다 → onLayout 이 undefined 라 TypeError, 빨강.
  });
});

