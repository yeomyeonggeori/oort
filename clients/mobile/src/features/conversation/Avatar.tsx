import {
  agentBrandFace,
  avatarIdentity,
  avatarCarriesIdentityColor,
  AVATAR_SHAPE,
  AVATAR_SIZE,
  defaultIdentityFace,
  type AgentBrand,
  type AvatarIdentity,
} from '@momo/core/features/workspace/avatar';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import React, {useMemo, useState} from 'react';
import {Image, StyleSheet, Text, View, type ImageSourcePropType, type TextStyle} from 'react-native';
import {AVATAR_INITIAL_MAX_SCALE} from '../../design/atoms';
import {AGENT_BRAND_PLATE, font, homeLook, radius, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {apiBase} from '../../storage/serverBase';
import {useMemberAvatarUri} from './memberAvatarImage';

// =============================================================================
// 폰의 아바타 (감사 H-11 · goal U4-6M)
//
// 폰 대화 화면(`features/conversation/`, 감사 캡처 `m-07`/`m-09`)에 아바타
// 이미지 렌더가 없어 그룹 머리가 이름 · 핸들 · 태그 · 관리자 · 시각 다섯 조각의
// **글자만**으로 서고 훑는 눈이 붙잡을 시각 기준점이 없던 문제를 닫는다.
//
// ## 판정은 하나도 여기 없다
//
// 무엇을 이니셜로 삼는가, 어떤 주소를 이미지로 믿는가, 크기가 몇인가, 사람과
// 에이전트를 무엇으로 가르는가 — 전부 코어
// `@momo/core/features/workspace/avatar` 가 답한다. 그 판정들이 클라마다 있으면
// 각자 다르게 틀리고, 그중 CSP 판정은 **틀리는 방식이 조용하다**(깨진 상자만
// 남는다). 이 파일은 그 답을 칠하기만 한다.
//
// ## 다만 폰에는 코어가 답할 수 없는 조각이 하나 있다 — **오리진**
//
// 코어의 `renderableAvatarUrl` 은 `img-src 'self' data:` 아래에서 실을 수 있는
// 것만 통과시키고, 상대 경로(`/media/…`)는 「정의상 self」라 그대로 돌려준다.
// 웹에서는 그것으로 끝이다. **폰에서는 아니다**: RN 의 `Image` 에는 문서 오리진이
// 없어서 `/media/…` 는 어디도 가리키지 않는다.
//
// 그래서 이 파일이 그 한 조각을 잇는다 — 이 기기가 고른 서버 주소
// (`storage/serverBase.ts`)를 앞에 붙인다. 그 파일이 이미 같은 사실을 자기
// 머리말에 적어 두었다: *"A native app has no origin."* 그것이 여기서 아바타에
// 대해 한 번 더 참이다.
//
// 서버를 아직 안 골랐으면(`apiBase() === ''`) 상대 주소는 **이미지가 아니다**.
// 아무 데도 안 가리키는 주소로 `Image` 를 세우면 회색 상자가 남고, 사람은
// 「아바타가 없는 사람」과 「주소를 못 만든 앱」을 구별할 수 없다. 이니셜이 선다.
//
// ## 어디에 서는가 — 왼쪽 칸 (`MessageRow` 의 `rowAvatarReserve`)
//
// 작성자 줄 **안**에 넣는 안을 버렸다. 감사 M-3 이 그 줄을 이미 「5조각 과적재」로
// 세었고, 여섯 번째 조각을 얹는 것은 이름 붙은 결함을 키우는 것이다. 그리고
// 32pt 짜리가 13pt 글자 옆 흐름에 들어오면 머리 행이 한 줄만큼 자란다.
//
// 대신 시각 칸(`rowTime`)의 **거울**로 세운다: 그릇이 왼쪽을 예약하고, 아바타는
// 절대 배치로 그 칸에 앉는다. 세로 비용 0 이고, 한 묶음의 모든 행이 같은 x 에서
// 시작한다 — 시각 칸이 오른쪽에 대해 사 온 것과 같은 성질을 왼쪽에서 산다.
// =============================================================================

/**
 * 코어가 통과시킨 주소를 **이 기기가 실제로 실을 수 있는 주소**로.
 *
 * `null` 은 「이미지가 없다」이고, 그 자리는 언제나 폴백이 선다.
 */
export function avatarImageSource(
  identity: AvatarIdentity,
  base: string,
): string | null {
  const url = identity.imageUrl;
  if (url === null) return null;
  // 코어가 이미 `data:image/` 만 통과시켰다. 그대로 실린다.
  if (url.startsWith('data:')) return url;
  if (url.startsWith('/')) return base === '' ? null : `${base}${url}`;
  // 남는 것은 이 서버의 절대 주소뿐 — 오리진 확인은 코어가 했다.
  return url;
}

/**
 * 한 멤버의 얼굴이 **실제로 싣는 사진 주소** — 없으면 `null`(이니셜·「모른다」 표지가 선다)이고, 판정(`identity`)을 함께 준다.
 *
 * `Avatar` 가 이것으로 그리고, 사진이 있을 때만 눌리는 큰 얼굴(프로필 시트의 「크게 보기」)이 같은 답을 읽는다 — 「누르면 열린다」와
 * 「그려져 있다」가 서로 다른 판정에서 나오면 사진 없는 얼굴이 눌리거나 사진 있는 얼굴이 안 눌린다.
 *
 * 서버 주소를 **의존성으로 든다.** `apiBase()` 를 메모 안에서만 부르면 기기가 서버를 고른 순간 이미 그려져 있던 아바타들이 옛 답
 * (주소 없음 → 이니셜)에 붙잡힌다. 값을 밖에서 한 번 읽고 그것으로 키를 잡으면 그 경로가 없다. 업로드된 사진(인가 content 경로)은
 * 베어러로 받아 오고, 받는 중·실패에는 `null` 이라 이니셜이 같은 크기로 서 있다. 옛 `avatarUrl` 은 기존 길 그대로.
 */
// =============================================================================
// 기본 신원(코메토)의 얼굴 (#6826, ADR-0201 증보 2026-12-10 KM14 · 새 그림 #8125)
//
// 웹 · 데스크탑과 같은 새 코메토다(정본 `docs/brand/cometto/faces/expressions.md`). 모자 끝과 방울까지 담기고 밤하늘 바탕이 칸을 채운다. 상자(크기 · 둥근
// 사각 틀)는 그대로이고 안쪽만 그림이다. 작은 얼굴이 카드의 큰 얼굴로 자라도(#8126) 같은 그림이다.
//
//   작은 자리   56pt 의 1 · 2 · 3배(`cometto-face`) — 대화 줄 · 목록 · 홈 머리 · 부르기 탭
//   큰 자리     336px 한 장(`cometto-portrait`) — 카드와 프로필
//
// 파일은 `docs/brand/cometto/render-phone.py` 가 떠낸다. 못 뜨면 지금의 이니셜이 같은 상자에 선다.
// =============================================================================

/** 얼굴 세트가 키우지 않고 채우는 가장 큰 한 변(pt): @3x 168px. */
export const FACE_SET_MAX = 56;
export const COMETTO_FACE = require('../../design/brand/cometto-face.png') as ImageSourcePropType;
const COMETTO_PORTRAIT = require('../../design/brand/cometto-portrait.png') as ImageSourcePropType;

/** 이 한 변에서 싣는 그림. */
export function comettoSourceFor(size: number): ImageSourcePropType {
  return size <= FACE_SET_MAX ? COMETTO_FACE : COMETTO_PORTRAIT;
}

function DefaultIdentityFace({
  size,
  fallback,
}: {
  size: number;
  fallback: React.ReactNode;
}): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  if (failed) return <>{fallback}</>;
  return (
    <Image
      source={comettoSourceFor(size)}
      // 늘이지 않는다(1:1 정사각 래스터를 정사각 상자에 `contain`).
      resizeMode="contain"
      style={{width: size, height: size}}
      onError={() => setFailed(true)}
      testID="avatar-default-identity-badge"
    />
  );
}

// =============================================================================
// 에이전트 얼굴의 공식 표시 (#8170, ADR-0193 D28 증보 2026-12-22) — 웹 `AgentBrandFace`와 같은 규칙이다.
// 어느 표시인지는 코어 `agentBrandFace`가 실행 정보와 사람이 고른 제품으로 정한다. Claude만 표식 둘레에 여백을 둔다.
// 출처 · 사용 조건: `legal/THIRD_PARTY_NOTICES.md` 「Agent face marks (#8170)」. 못 뜨면 이니셜이 선다.
// =============================================================================

const ART: Record<AgentBrand, ImageSourcePropType> = {
  hermes: require('../../design/brand/agents/hermes.png') as ImageSourcePropType,
  claude: require('../../design/brand/agents/claude.png') as ImageSourcePropType,
  muse: require('../../design/brand/agents/muse.png') as ImageSourcePropType,
  dots: require('../../design/brand/agents/dots.png') as ImageSourcePropType,
  grokbot: require('../../design/brand/agents/grokbot.png') as ImageSourcePropType,
  pickle: require('../../design/brand/agents/pickle.png') as ImageSourcePropType,
};
/** 표식 둘레의 빈자리: 상자에서 그림이 차지하는 비율(웹 `agent-brand-mark`와 같다). */
const MARK_RATIO = 0.64;

function AgentBrandFace({
  brand,
  size,
  fallback,
}: {
  brand: AgentBrand;
  size: number;
  fallback: React.ReactNode;
}): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  if (failed) return <>{fallback}</>;
  const side = brand === 'claude' ? Math.round(size * MARK_RATIO) : size;
  return (
    <Image
      source={ART[brand]}
      resizeMode={brand === 'claude' ? 'contain' : 'cover'}
      style={{width: side, height: side}}
      onError={() => setFailed(true)}
      testID={`avatar-brand-${brand}`}
    />
  );
}

export function useAvatarSource(
  directory: Directory,
  memberId: string,
): {identity: AvatarIdentity; source: string | null} {
  const base = apiBase();
  const identity = useMemo(
    () => avatarIdentity(memberFor(directory, memberId), base),
    [directory, memberId, base],
  );
  const uploaded = useMemberAvatarUri(identity.contentPath);
  return {identity, source: uploaded ?? avatarImageSource(identity, base)};
}

/** 얼굴에 글자가 아니라 그림(사진 · 기본 신원 · 공식 표시)이 서는가. 그림에는 테두리를 두르지 않는다(#8126). */
export function useAvatarPictured(directory: Directory, memberId: string): boolean {
  const {identity, source} = useAvatarSource(directory, memberId);
  const member = memberFor(directory, memberId);
  return source !== null || agentBrandFace(member, identity) !== null || defaultIdentityFace(member, identity, AVATAR_SIZE) !== null;
}

/**
 * 이니셜 글자의 크기 — 기본 아바타(32)에서 `font.label`(13) 이 앉는 비율을 `size` 로 키운 값. 큰 얼굴의 이니셜과 채널의 큰 `#` 얼굴(대화 정보
 * 페이지, #4319)이 **같은 비율**을 쓴다 — 글자 크기를 모듈마다 새로 짓지 않는다(`designSystem.test.ts` 의 타이포 스윕이 `fontSize` 계산식을 이 파일 하나에 둔다).
 */
export function avatarInitialMetrics(size: number): Required<Pick<TextStyle, 'fontSize' | 'lineHeight'>> {
  return {
    fontSize: Math.round((font.label * size) / AVATAR_SIZE),
    lineHeight: Math.round(((font.label + space.xs) * size) / AVATAR_SIZE),
  };
}

/**
 * 한 사람(또는 에이전트)의 아바타.
 *
 * **보조기술에는 나가지 않는다.** 행은 접근성 원소 하나이고 그 라벨은 이미
 * 작성자 이름을 말한다 — 아바타는 눈으로 훑을 때의 표지이지 소리로 들을 것이
 * 아니다. 웹이 같은 이유로 `aria-hidden` 을 건다.
 */
export function Avatar({
  directory,
  memberId,
  size = AVATAR_SIZE,
  ground = 'surface',
  squareRadius,
}: {
  /**
   * 사람 얼굴 원이 앉는 바닥. 대화 화면(DS2-4)의 바닥은 시안 `.a-conv` 대로 거의
   * `surface` 라, surface 원은 바닥에 녹아 이니셜만 떠 보인다. 거기서는 `muted`
   * (surface2 + 선)로 원이 선다. 배경이 비치는 홈의 줄에서는 `lift` 로, 밤에 한 단
   * 밝다(채널의 # 타일과 같은 바탕).
   * 다른 표면은 기본값 그대로다.
   */
  ground?: 'surface' | 'muted' | 'lift';
  directory: Directory;
  memberId: string;
  /**
   * 그리는 크기. 기본은 코어의 `AVATAR_SIZE`(타임라인·머리 버튼)이고, 프로필
   * 시트의 큰 얼굴만 이것을 키운다 (#2702). 모양·색·폴백 판정은 크기와 무관하게
   * 코어가 답한 그대로다.
   */
  size?: number;
  /**
   * 에이전트 **둥근 사각**의 모서리 반경. 기본은 작은 얼굴(32)이 쓰는 `radius.md` 이고, 큰 얼굴(프로필 시트 112)은 같은
   * 비율(1/4)로 키워 준다 — 8 을 그대로 두면 큰 사각이 모서리만 살짝 깎인 정사각으로 읽힌다. 사람의 원에는 듣지 않는다.
   */
  squareRadius?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {identity, source} = useAvatarSource(directory, memberId);
  const brandFace = defaultIdentityFace(memberFor(directory, memberId), identity, size);
  const officialMark = agentBrandFace(memberFor(directory, memberId), identity);
  const carriesColor = avatarCarriesIdentityColor(identity.kind);
  const round = AVATAR_SHAPE[identity.kind] === 'round';
  const sized =
    size === AVATAR_SIZE
      ? null
      : {
          width: size,
          height: size,
          ...(round ? {borderRadius: size / 2} : null),
        };
  // 사각의 반경을 키운 얼굴은 상자와 이미지가 같은 값을 든다(상자가 이미지를 자르지만, 이미지도 같은 모서리여야 투명 PNG 의 바닥이 비치지 않는다).
  const corner = !round && squareRadius !== undefined ? {borderRadius: squareRadius} : null;
  // 이니셜은 상자의 절반 남짓 — 기본 크기에서 `font.label`(13) 이 32 에 앉는
  // 비율을 그대로 키운다.
  const initialSized = size === AVATAR_SIZE ? null : avatarInitialMetrics(size);
  const initialNode =
    identity.fallback.kind === 'initial' ? (
      <Text
        style={[
          styles.initial,
          identity.kind === 'agent' && styles.initialAgent,
          initialSized,
        ]}
        // 이니셜은 상자에 갇힌 표지다 — 보조기술에서 숨고, 상자는 글자 크기를
        // 따라 커지지 않는다. 그래서 확대 글자에서 상자를 넘치지 않게 배율을
        // 묶는다(#2702 AX 캡처: 머리의 32 원에서 「곽」이 테두리를 넘었다).
        maxFontSizeMultiplier={AVATAR_INITIAL_MAX_SCALE}
        lineBreakStrategyIOS="hangul-word"
        testID="avatar-initial">
        {identity.fallback.text}
      </Text>
      ) : null;

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.box,
        round ? styles.round : styles.roundedSquare,
        !carriesColor && styles.unknown,
        carriesColor && identity.kind === 'agent' && styles.agent,
        officialMark !== null && styles.official,
        officialMark === 'hermes' && styles.hermesPlate,
        carriesColor && identity.kind === 'human' && styles.human,
        carriesColor && identity.kind === 'human' && ground === 'muted' && styles.humanMuted,
        // 테두리는 글자만 있는 얼굴의 윤곽이다. 사진에는 두르지 않는다.
        carriesColor && identity.kind === 'human' && ground === 'muted' && source === null && styles.humanEdge,
        carriesColor && identity.kind === 'human' && ground === 'lift' && styles.humanLift,
        sized,
        corner,
      ]}
      testID={`avatar-${identity.kind}`}>
      {brandFace !== null ? (
        // 기본 신원(코메토)의 얼굴 — 사진이 없을 때만 온다(코어 판정). 못 뜨면 지금의 이니셜(#6826).
        <DefaultIdentityFace size={size} fallback={initialNode} />
      ) : officialMark !== null ? (
        <AgentBrandFace brand={officialMark} size={size} fallback={initialNode} />
      ) : source !== null ? (
        <Image
          source={{uri: source}}
          style={[
            styles.image,
            identity.kind === 'human' && styles.imageHuman,
            round ? styles.round : styles.roundedSquare,
            sized,
            corner,
          ]}
          testID="avatar-image"
        />
      ) : identity.fallback.kind === 'initial' ? (
        initialNode
      ) : (
        // 「모른다」에는 글자를 그리지 않는다. 코어가 이 갈래를 따로 둔 이유가
        // 그것이다 — uuid 첫 글자를 이니셜인 척 그리면 읽는 사람은 그것을
        // 이름으로 읽는다 (H-11 3번).
        null
      )}
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  box: {
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
    // 겹치는 글자가 없도록 넘치는 이미지를 자른다.
    overflow: 'hidden',
  },
  /** 사람에게는 사진이 들어갈 자리이고, 원은 그 자리의 관례다. */
  round: {borderRadius: AVATAR_SIZE / 2},
  /**
   * 에이전트는 앞으로도 「얼굴」이 아니라 표식이다. 모양이 색과 **함께** 정체를
   * 나르므로, 색각 이상이 있는 사람에게도 구분이 남는다 (코어 `AVATAR_SHAPE`).
   */
  roundedSquare: {borderRadius: radius.md},
  human: {backgroundColor: color.surface},
  humanMuted: {backgroundColor: color.surfaceMuted},
  humanEdge: {borderWidth: StyleSheet.hairlineWidth, borderColor: color.border},
  humanLift: {backgroundColor: homeLook(color).lift},
  agent: {backgroundColor: color.agentSurface},
  /** 공식 표시의 바탕. 에이전트 색 위에 남의 표시를 얹지 않는다(#8170). */
  official: {backgroundColor: color.surface},
  /** Hermes 그림은 모서리가 투명한 검은 그림이라 어두운 화면에서도 흰 판 위에 앉힌다(웹 `--agent-brand-plate`). */
  hermesPlate: {backgroundColor: AGENT_BRAND_PLATE},
  /**
   * 모르는 작성자. 사람 쪽 **모양은 빌리되 정체 색은 안 쓴다** — 색까지 주면
   * 화면이 「이 사람은 사람이다」를 확인된 사실처럼 말하게 된다.
   * 채움 대신 테두리 하나: 자리는 지키되 아무것도 주장하지 않는다.
   */
  unknown: {borderWidth: 1, borderColor: color.border},
  // 투명 PNG 가 바닥(surface)에 녹지 않게 한 단 아래 채움을 깐다. 웹은 hover 계열
  // 토큰을 쓰는 자리이고, 폰에는 그 토큰이 없어 같은 역할의 `surfaceMuted` 다.
  image: {width: AVATAR_SIZE, height: AVATAR_SIZE},
  /** 사람 사진에만 — 에이전트는 상자의 `agentSurface` 가 비친다(웹 MessageRow 와 같다). */
  imageHuman: {backgroundColor: color.surfaceMuted},
  initial: {
    fontSize: font.label,
    fontWeight: '600',
    color: color.text,
    // 이니셜은 한 글자다 — 줄 상자를 선언해 상자 가운데에 앉힌다.
    lineHeight: font.label + space.xs,
  },
  initialAgent: {color: color.agent},
});
