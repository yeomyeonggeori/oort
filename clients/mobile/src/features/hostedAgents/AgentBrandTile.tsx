import {
  resolveVerifiedBrandBadge,
  type VerifiedAgentBrandBadge,
} from '@momo/core/features/hostedAgents/quickAdd';
import React from 'react';
import {Image, StyleSheet, View, type ImageSourcePropType} from 'react-native';

import {MENU_ICONS} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {AGENT_BRAND_PLATE, radius, type Palette} from '../../design/tokens';

// =============================================================================
// 폰 초대 카드용 에이전트 로고 타일 (시안 I2 · 44×44 모서리 13, #7506).
//
// 공식 출처와 사용 조건이 확인되어 번들에 포함된 로고 파일만 등록한다.
// 이름 · 핸들 · 로컬 감지만으로 로고를 붙이지 않고, 서버가 검증해 내려준
// `verifiedBrandBadge` enum 과 번들 표 둘 다 일치할 때만 그림을 그린다.
// 엔진은 증명된 일반 팀 연결에도 배지를 항상 `null`로 내려주므로(ADR-0162:1757),
// 배지는 로고 표시 근거로만 쓰며 빠른 추가 허용 여부는 서버 자격 판정이 보장한다.
// 확인 전이거나 일반 연결은 Lucide `bot` 기본 아이콘(`agentSurface` / `agent`)이다.
// =============================================================================

export const VERIFIED_MOBILE_BRAND_LOGOS: Partial<
  Record<VerifiedAgentBrandBadge, ImageSourcePropType>
> = {
  grokbot: require('../../design/brand/agents/grokbot.png') as ImageSourcePropType,
  muse: require('../../design/brand/agents/muse.png') as ImageSourcePropType,
  dots: require('../../design/brand/agents/dots.png') as ImageSourcePropType,
  pickle: require('../../design/brand/agents/pickle.png') as ImageSourcePropType,
  hermes: require('../../design/brand/agents/hermes.png') as ImageSourcePropType,
};

const TILE_SIZE = 44;
const BOT_ICON_SIZE = 22;

export function AgentBrandTile({
  verifiedBrandBadge,
  logoRegistry = VERIFIED_MOBILE_BRAND_LOGOS,
  testID = 'agent-brand-tile',
}: {
  verifiedBrandBadge: VerifiedAgentBrandBadge | null | undefined;
  logoRegistry?: Partial<Record<VerifiedAgentBrandBadge, ImageSourcePropType>>;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const verified = resolveVerifiedBrandBadge(verifiedBrandBadge);
  const source = verified ? logoRegistry[verified] : undefined;

  if (source) {
    return (
      <View
        style={[styles.verifiedTile, verified === 'hermes' && styles.hermesPlate]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        testID={testID}>
        <Image
          source={source}
          style={styles.logoImage}
          resizeMode="cover"
          testID={`${testID}-img`}
        />
      </View>
    );
  }

  return (
    <View
      style={styles.defaultTile}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={testID}>
      <Image
        source={MENU_ICONS.agent}
        style={styles.botIcon}
        testID={`${testID}-default-icon`}
      />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    verifiedTile: {
      width: TILE_SIZE,
      height: TILE_SIZE,
      borderRadius: radius.row,
      overflow: 'hidden',
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    /** Hermes 그림은 모서리가 투명해서 늘 흰 판 위에 앉는다(`Avatar`와 같다). */
    hermesPlate: {backgroundColor: AGENT_BRAND_PLATE},
    logoImage: {
      width: TILE_SIZE,
      height: TILE_SIZE,
    },
    defaultTile: {
      width: TILE_SIZE,
      height: TILE_SIZE,
      borderRadius: radius.row,
      backgroundColor: color.agentSurface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    botIcon: {
      width: BOT_ICON_SIZE,
      height: BOT_ICON_SIZE,
      tintColor: color.agent,
    },
  });
