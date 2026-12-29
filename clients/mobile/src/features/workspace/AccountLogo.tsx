import {avatarInitial} from '@momo/core/features/workspace/avatar';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {AVATAR_INITIAL_MAX_SCALE} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {WORKSPACE_PANE, type Palette} from '../../design/tokens';
import type {PhoneAccount} from '../../session/accounts';
import {avatarInitialMetrics} from '../conversation/Avatar';
import {isWorkspaceAvatarPath} from '../home/workspaceLogo';
import {WorkspaceLogoSlot} from '../home/WorkspaceLogoSlot';

/**
 * 시트의 한 줄에 서는 워크스페이스 그림 (#4289). 지금 보는 곳은 홈 머리와 같은 그림이다. 다른 곳의 그림은 그 계정의 토큰으로만 받을 수 있어(`PhoneAccount.iconUrl`)
 * 요청하지 않고 이름의 첫 글자를 세운다: 웹 레일이 쉬는 워크스페이스를 그리는 법과 같고, 그림이 없는 곳이 여럿이어도 서로 갈린다. 로그인이 끝난 곳도 그렇다: 그림을
 * 받을 토큰이 없다.
 */
export function AccountLogo({
  account,
  size = WORKSPACE_PANE.logo,
  corner = WORKSPACE_PANE.logoRadius,
}: {
  account: Pick<PhoneAccount, 'active' | 'iconUrl' | 'needsLogin' | 'workspaceName'>;
  size?: number;
  corner?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const letter = avatarInitial(account.workspaceName);
  const here = account.active && !account.needsLogin;
  if (here || letter === null) {
    const path = here ? account.iconUrl : null;
    return (
      <WorkspaceLogoSlot
        flat
        size={size}
        corner={corner}
        logo={path !== null && isWorkspaceAvatarPath(path) ? {kind: 'avatar', path} : {kind: 'brand'}}
      />
    );
  }
  return (
    <View
      style={[styles.tile, {width: size, height: size, borderRadius: corner}]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="workspace-letter">
      <Text style={[styles.letter, avatarInitialMetrics(size)]} maxFontSizeMultiplier={AVATAR_INITIAL_MAX_SCALE}>
        {letter}
      </Text>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    tile: {alignItems: 'center', justifyContent: 'center', backgroundColor: color.surfaceMuted, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border},
    letter: {fontWeight: '700', color: color.text},
  });
