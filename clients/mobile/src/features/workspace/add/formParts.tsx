import {EMAIL_AUTOFILL_HINT, passwordAutofillHint, type ConnectMode} from '@momo/core/features/auth/connectModel';
import React, {useEffect, useRef} from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {FailureBanner, PrimaryButton, Screen} from '../../../design/atoms';
import {FormRow} from '../../../design/FormRow';
import {PageHeader} from '../../../design/SheetChrome';
import {useStyles} from '../../../design/theme';
import {SAFE_GUTTER, space, WORKSPACE_PANE, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {useHoldEdgeSwipe, useLayerClose} from '../../../nav/EdgeSwipeBack';
import {Canvas} from '../../../shell/ShellChrome';

// 「추가」 장들이 함께 쓰는 틀과 칸 (#4289, 확정 시안 phone-home-3 의 `hm-page`).

/** 장 하나: 머리의 ‹ 와 제목, 그 아래 굴러가는 몸. 닫을 때는 층의 움직임을 쓴다. */
export function AddPage({title, onBack, busy = false, children, testID}: {
  title: string;
  onBack: () => void;
  /** 보낸 답을 기다린다. 이미 시작한 일이라 뒤로 가도 멈추지 않는다: 떠난 뒤에 온 답은 보던 화면을 바꾸고, 안 된 까닭은 말할 자리가 없다. 그래서 뒤로가 쉰다. */
  busy?: boolean;
  children: React.ReactNode;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionRef();
  const goBack = useLayerClose() ?? onBack;
  useHoldEdgeSwipe(busy);
  const scroll = useRef<ScrollView>(null);
  // 단추가 늘 칸 바로 아래에 있다. 자판이 다 올라오면 끝까지 내려, 적는 칸과 단추가 함께 보인다. 다 보이면 움직이지 않는다.
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => scroll.current?.scrollToEnd({animated: !reduceMotion.current}));
    return () => shown.remove();
  }, [reduceMotion]);
  return (
    <View style={styles.root} onAccessibilityEscape={() => (busy ? undefined : goBack())} testID={testID}>
      <Canvas>
        <Screen onCanvas>
          <PageHeader
            title={title}
            back={{label: formatMessage('auth.navigation.back'), onPress: goBack, disabled: busy, testID: `${testID}-back`}}
            titleTestID={`${testID}-title`}
          />
          <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <ScrollView
              ref={scroll}
              style={styles.fill}
              contentContainerStyle={[styles.content, {paddingBottom: insets.bottom + space.lg}]}
              alwaysBounceVertical={false}
              keyboardShouldPersistTaps="handled"
              testID={`${testID}-body`}>
              {children}
            </ScrollView>
          </KeyboardAvoidingView>
        </Screen>
      </Canvas>
    </View>
  );
}

/** 이메일 칸과 비밀번호 칸. 로그인 화면과 같은 규칙이다: 비밀번호는 가려지고 드러내는 단추가 없고, 암호 자동 채우기의 짝이 붙는다. `GroupCard` 의 두 줄이다. */
export function credentialRows({mode, email, onEmail, password, onPassword, onSubmit, passwordRef, busy, labels, passwordHint}: {
  mode: ConnectMode;
  email: string;
  onEmail: (next: string) => void;
  password: string;
  onPassword: (next: string) => void;
  onSubmit: () => void;
  passwordRef: React.RefObject<{focus: () => void} | null>;
  busy: boolean;
  labels: {email: string; password: string};
  passwordHint?: string;
}): React.JSX.Element[] {
  return [
    <FormRow
      key="email"
      label={labels.email}
      value={email}
      onChangeText={onEmail}
      keyboardType="email-address"
      textContentType={EMAIL_AUTOFILL_HINT}
      returnKeyType="next"
      submitBehavior="submit"
      onSubmitEditing={() => passwordRef.current?.focus()}
      editable={!busy}
      testID="workspace-email"
    />,
    <FormRow
      key="password"
      ref={passwordRef}
      secret
      label={labels.password}
      value={password}
      onChangeText={onPassword}
      textContentType={passwordAutofillHint(mode)}
      accessibilityHint={passwordHint}
      returnKeyType="go"
      onSubmitEditing={onSubmit}
      editable={!busy}
      testID="workspace-password"
    />,
  ];
}

/** 칸 아래의 까닭과 단추 하나. 까닭이 새로 서면 낭독한다. */
export function Submit({failure, label, busyLabel, busy, ready, onPress, testID}: {
  failure: string | null;
  label: string;
  busyLabel: string;
  busy: boolean;
  ready: boolean;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  useEffect(() => {
    if (failure !== null) AccessibilityInfo.announceForAccessibility(failure);
  }, [failure]);
  return (
    <>
      {failure === null ? null : <FailureBanner message={failure} testID="workspace-add-failure" />}
      <View style={styles.submit}>
        <PrimaryButton size="large" label={label} busyLabel={busyLabel} busy={busy} disabled={!ready} onPress={onPress} testID={testID} />
      </View>
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1, backgroundColor: color.bg},
    fill: {flex: 1},
    content: {gap: WORKSPACE_PANE.gap, paddingHorizontal: SAFE_GUTTER, paddingTop: space.md},
    submit: {marginTop: space.sm},
  });
