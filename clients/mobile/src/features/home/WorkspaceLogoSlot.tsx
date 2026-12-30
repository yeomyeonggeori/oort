import React, {useState} from 'react';
import {Image, StyleSheet, View} from 'react-native';

import {useStyles} from '../../design/theme';
import {radius, type Palette} from '../../design/tokens';
import {bindSend} from '../../session/boundSend';
import {apiBase} from '../../storage/serverBase';
import {comettoSourceFor} from '../conversation/Avatar';
import type {WorkspaceLogo} from './workspaceLogo';

/** 로고 한 변. 홈 머리와 「멤버 초대」의 QR 가운데(확정 시안 phone-home-3)가 같은 크기다. */
export const WORKSPACE_LOGO = 44;

/**
 * 로고 자리 (44 둥근 사각, #8126 확정 시안 b2). 기본은 코메토이고 워크스페이스 이미지가 있으면 그것이다. 무엇을 그릴지는 `workspaceHeading` 이
 * 정했다. 옆의 큰 제목이 이름을 말하므로 이 그림은 보조기술에서 숨는다.
 */
export function WorkspaceLogoSlot({
  logo,
  flat = false,
  size = WORKSPACE_LOGO,
  corner = radius.row,
}: {
  logo: WorkspaceLogo;
  /** 그림자 없이. QR 가운데처럼 이미 종이 위에 놓인 자리다. */
  flat?: boolean;
  /** 홈 머리가 아닌 자리의 한 변과 모서리(워크스페이스 시트의 줄 · 추가 장, `WORKSPACE_PANE`). */
  size?: number;
  corner?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const box = size === WORKSPACE_LOGO ? null : {width: size, height: size, borderRadius: corner};
  const [failed, setFailed] = useState(false);
  let content: React.ReactNode = null;
  if (logo.kind === 'avatar' && !failed && apiBase() !== '') {
    // 그리는 그 자리의 계정 것이다: 주소와 토큰을 한 번에 읽는다(#4289).
    const send = bindSend();
    content = (
      <Image
        source={{uri: send.url(logo.path), headers: send.headers()}}
        onError={() => setFailed(true)}
        style={[styles.logoImage, box]}
        testID="home-logo-avatar-image"
      />
    );
  } else if (logo.kind !== 'pending') {
    content = (
      <Image source={comettoSourceFor(size)} style={[styles.logoImage, box]} testID="home-logo-brand-image" />
    );
  }
  return (
    <View
      style={[styles.logo, box, !flat && styles.raised]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={`home-logo-${logo.kind}`}>
      {content}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    logo: {
      width: WORKSPACE_LOGO,
      height: WORKSPACE_LOGO,
      // 워크스페이스는 사람(원)도 에이전트(작은 사각)도 아니다 — 확정 시안 b2 의 둥근 사각.
      borderRadius: radius.row,
      backgroundColor: color.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    raised: {boxShadow: color.elevationRest},
    logoImage: {width: WORKSPACE_LOGO, height: WORKSPACE_LOGO, borderRadius: radius.row},
  });
