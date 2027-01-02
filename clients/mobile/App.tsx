import {QueryClientProvider} from '@tanstack/react-query';
import React, {useEffect, useState} from 'react';
import {StatusBar, StyleSheet, View} from 'react-native';
import {initialWindowMetrics, SafeAreaProvider} from 'react-native-safe-area-context';
import {LaunchLayer} from './src/boot/LaunchLayer';
import {useLaunchDark, useLaunchHold} from './src/boot/launch';
import {bootSpawnPort} from './src/boot/spawnPort';
import {useRejoin} from './src/boot/useRejoin';
import type {Palette} from './src/design/tokens';
import {useRetainReduceMotion} from './src/lib/useReduceMotion';
import {BrandAppearance, ThemeProvider, usePalette, useStyles, useTheme} from './src/design/theme';
import {installReactQueryBridges} from './src/query/queryClient';
import ConnectScreen from './src/screens/ConnectScreen';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {WorkspaceArrivalProvider} from './src/features/workspace/arrival';
import {useFormatMessage} from './src/i18n/useFormatMessage';
import {useAppRunsServer} from './src/features/appRuns/useAppRuns';
import {useAccountStage} from './src/session/accountMove';
import {useAuthGate} from './src/session/useSession';
import AppShell from './src/shell/AppShell';
import {installJoinLinkInbox} from './src/deeplink/joinLink';
import {installOpenLinkInbox} from './src/deeplink/openLink';
import {removeLeftoverAttachFilesSync} from './src/features/attachments/clipboardImage';
import {forgetAttachmentContent} from './src/features/attachments/content';
import {startExpressionDiskBoot} from './src/features/expressions/disk/boot';
import {installLiveActivityLinkInbox} from './src/liveActivity/linkInbox';
import {getPersistedSession, initSessionStore} from './src/storage/secureSession';
import {MobileLocaleProvider} from './src/i18n/LocaleProvider';

// =============================================================================
// The app tree.
//
// Boot has one ordering rule and it is the same one the web client has: the
// keychain must answer BEFORE the first screen is chosen. `SessionPort` is
// synchronous because `@momo/core/lib/api.ts` reads the token inline on every
// request, but the keychain is not, so the gap is closed once at startup rather
// than papered over with a token that is null for the first few frames.
//
// Rendering the connect screen while that read is in flight would put a signed-in
// person in front of a sign-in form and leave them there, because nothing
// re-decides afterwards. So this shows nothing until it settles — which is
// honest, and on the order of milliseconds.
//
// `index.js` has already installed the URL polyfill and the core host by the
// time this module is evaluated; see the comment there.
//
// ## Two gates, not one (goal RN-C3)
//
// `initSessionStore()` answers "what was on this device". `useAuthGate()` answers
// "can this device talk to the server right now" — which is a second question,
// because the access token is memory-only by design and a resumed session has to
// spend one refresh rotation to get one. Collapsing the two would either show a
// sign-in form to someone who is signed in, or a shell whose every request 401s.
// The decision itself is a pure function in `src/session/authGate.ts`, tested
// there; this file only renders its three answers.
// =============================================================================

export default function App(): React.JSX.Element {
  // `ThemeProvider` 가 제일 바깥이다 (U2). 이 트리에서 색을 쓰는 첫 번째 것이
  // 부팅 화면이고, 그것도 사람이 고른 스킴으로 나와야 한다 — 프로바이더가
  // `Gate` 아래 있으면 앱을 열 때마다 다크 한 프레임이 먼저 지나간다.
  return (
    <ThemeProvider>
      {/* 켤 때의 밤하늘. 말을 준비하는 화면부터 홈의 첫 목록까지 하나가 이어서 덮는다(#8097). */}
      <LaunchLayer>
        <MobileLocaleProvider>
          <AppChrome />
        </MobileLocaleProvider>
      </LaunchLayer>
    </ThemeProvider>
  );
}

function AppChrome(): React.JSX.Element {
  const palette = usePalette();
  const {scheme} = useTheme();
  const launching = useLaunchDark();
  const {queryClient, turn, down} = useAccountStage();
  const [booted, setBooted] = useState(false);

  // 「동작 줄이기」를 앱이 시작할 때 한 번 읽어 앱이 사는 동안 간직한다(#4293 M-1). 새로 서는 화면(사진
  // 뷰어 Modal 은 첫 렌더의 값으로 이미 떠 버린다)이 모르는 채로 시작하지 않는다.
  useRetainReduceMotion();

  useEffect(() => {
    const teardown = installReactQueryBridges();
    const teardownLiveActivityLinks = installLiveActivityLinkInbox();
    const teardownJoinLinks = installJoinLinkInbox();
    const teardownOpenLinks = installOpenLinkInbox();
    bootSpawnPort();
    let cancelled = false;
    // 지난번에 보내지 않은 채 꺼진 첨부의 임시 파일을 지운다(#6589). 초안은 메모리에만 있어서 지금 남은 것은 모두 주인이 없다.
    removeLeftoverAttachFilesSync();
    // 지난번에 받은 첨부도 지운다(#4253). 다시 켠 뒤에는 쓰이지 않고, 지금 들어올 사람의 것인지도 모른다.
    forgetAttachmentContent();
    const sessionReady = initSessionStore();
    // 표현 그림의 기기 캐시 시작 청소(ADR-0218 §14 M2.5): 세션을 복원하기 **전에** 시작한다 — 앱이 죽어 남은 옛 임시 폴더와 수명이 지난 항목을 지우고, 세션 저장소가 자리를 잡으면
    // 저장된 자격이 없을 때 모든 칸을, 있을 때 현재 칸 밖을 지운다. 첫 화면을 기다리게 하지 않는다.
    void startExpressionDiskBoot({
      ready: sessionReady,
      current: () => {
        const member = getPersistedSession()?.member;
        return member ? {workspaceId: member.workspaceId, memberId: member.id} : null;
      },
    });
    sessionReady.finally(() => {
      if (!cancelled) {
        setBooted(true);
      }
    });
    return () => {
      cancelled = true;
      teardownJoinLinks();
      teardownOpenLinks();
      teardownLiveActivityLinks();
      teardown();
    };
  }, []);

  return (
    // 창에서 이미 읽어 둔 여백으로 첫 장부터 그린다. 주지 않으면 여백을 재는 동안 비어 있어, 어두운 앱을 켤 때마다 네이티브의 밝은 바탕이 번쩍인다(#8126).
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      {/* 상태바 글자는 배경의 반대다 (U2). 값을 「light-content」로 박아 두면
          라이트 스킴에서 종이 위에 흰 글자가 서고, 시계와 배터리가 사라진다. 켜는 화면은 고른 스킴이
          무엇이든 밤하늘이라 밝은 글자다(`launchSky`). */}
      <StatusBar
        barStyle={!launching && scheme === 'light' ? 'dark-content' : 'light-content'}
        backgroundColor={palette.bg}
      />
      {/* 화면 캐시는 계정마다 따로다. 계정이 바뀔 때는 앞 화면부터 내려가고, 새 화면은 처음부터 선다(#4289). */}
      <QueryClientProvider client={queryClient}>
        {!booted ? (
          <Booting testID="booting" />
        ) : (
          // 화면이 새로 서도 남아서, 어디에 들어왔는지를 새 홈에 건넨다.
          <WorkspaceArrivalProvider>{down ? <Between /> : <Gate key={turn} />}</WorkspaceArrivalProvider>
        )}
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

/** 앞 계정의 화면이 내려가고 새 계정의 화면이 서기까지. 기다리는 일이 없는 사이라 바탕만 둔다. */
function Between(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <View style={styles.booting} testID="account-between" />;
}

function Gate(): React.JSX.Element {
  const {gate, retry} = useAuthGate();
  const rejoin = useRejoin(gate.kind === 'restoring' && gate.unreachable, retry);
  const formatMessage = useFormatMessage();
  useAppRunsServer(gate.kind);
  if (gate.kind === 'restoring') {
    // A stored session whose rotation could not reach the server is still a
    // session. Saying so — and offering the retry — is the honest screen; a
    // sign-in form here would be this client throwing away a session because a
    // train went into a tunnel.
    return gate.unreachable ? (
      <Booting
        label={formatMessage(CONNECTION_KEYS.bootUnreachable)}
        onRetry={rejoin}
        testID="session-unreachable"
      />
    ) : (
      <Booting label={formatMessage(CONNECTION_KEYS.waitSignIn)} testID="session-restoring" />
    );
  }
  if (gate.kind === 'signedOut') {
    // 로그인 전 첫 화면은 테마 영향 밖이다(ADR-0174 D4 · #2719): 저장된 흑연·노을띠를
    // 입지 않는다. 스킴(라이트·다크)만 사람의 선택을 따른다.
    return (
      <BrandAppearance>
        <ConnectScreen sessionExpired={gate.expired} />
      </BrandAppearance>
    );
  }
  return <AppShell member={gate.member} />;
}

/**
 * 첫 화면을 고르기 전의 앱. 눈에 보이는 것(밤하늘 · 말 · 다시 시도)은 모두 `LaunchLayer` 가 맡는다: 여기는 앱의 바탕과, 화면을 읽어 주는
 * 기능에 닿는 이름뿐이다.
 */
export function Booting({
  label,
  onRetry = null,
  testID,
}: {
  label?: string;
  onRetry?: (() => void) | null;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  useLaunchHold(true, {retry: onRetry, speak: useFormatMessage()});
  return <View accessible={label !== undefined} accessibilityLabel={label} style={styles.booting} testID={testID} />;
}

const buildStyles = (color: Palette) => StyleSheet.create({
  booting: {flex: 1, backgroundColor: color.bg},
});
