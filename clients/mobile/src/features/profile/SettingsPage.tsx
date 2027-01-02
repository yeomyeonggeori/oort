import {WordFilter} from './WordFilter';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {ConsentSettings} from '../aiConsent/ConsentSettings';
import {useConsent} from '../aiConsent/ConsentProvider';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {AgentMonthlyReport} from '../agents/AgentUsage';
import {AGENT_USAGE_COPY} from '@momo/core/features/settings/agentUsage';
import {
  declaredStatusLabelKey,
  effectivePresenceLabelKey,
  PRESENCE_DND_HINT_KEY,
  PRESENCE_MENU_LABEL_KEY,
  PRESENCE_OPTIONS,
  PRESENCE_WRITE_FAILED_KEY,
} from '@momo/core/features/presence/model';
import {
  PAUSE_ACTIVE_NOTE_KEY,
  PAUSE_UNTIL_NONE_ACTION_LABEL_KEY,
  pauseUntilLabel,
} from '@momo/core/features/presence/pauseUntil';
import {
  NOTIFICATION_PAUSE_DESCRIPTION,
  NOTIFICATION_PAUSE_LABEL,
  NOTIFICATION_PAUSE_LOAD_FAILED,
  NOTIFICATION_PAUSE_SAVE_FAILED,
  PUSH_WORK_COMPLETE_DETAIL_KEY,
  PUSH_WORK_COMPLETE_LABEL_KEY,
} from '@momo/core/features/settings/notificationRules';
import {
  CUSTOM_STATUS_MENU_LABEL_KEY,
  statusExpiryShortLabel,
  visibleCustomStatus,
} from '@momo/core/features/presence/customStatus';
import {
  memberFor,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {
  effectivePresence,
  type EffectivePresence,
  type Member,
  type PresenceStatus,
} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {Screen, Sentence} from '../../design/atoms';
import {FaceButton} from '../../design/FaceButton';
import {CONV_ICONS} from '../../design/icons';
import {PageHeader} from '../../design/SheetChrome';
import {ChoiceRow, ConfirmStep, GroupCard, ListRow} from '../../design/sheetParts';
import {ThemeControl} from '../../design/ThemeControl';
import {themeSummary, useStyles, useTheme} from '../../design/theme';
import {
  font,
  line,
  radius,
  SAFE_GUTTER,
  space,
  type Palette,
} from '../../design/tokens';
import {BlockedPeoplePage, BlockedPeopleSettingRow} from '../moderation/BlockedPeoplePage';
import {MyReportsPage, MyReportsSettingRow} from '../moderation/MyReportsPage';
import {useNow} from '../../lib/useNow';
import {EdgeSwipeBack, useLayerClose} from '../../nav/EdgeSwipeBack';
import {
  PUSH_PREVIEW_DETAIL_KEY,
  PUSH_PREVIEW_LABEL_KEY,
  PUSH_SHOW_SENDER_DETAIL_KEY,
  PUSH_SHOW_SENDER_LABEL_KEY,
  setPushPreview,
  setPushShowSender,
  usePushPreview,
  usePushShowSender,
} from '../../push/presentation';
import {
  PUSH_SWITCH_LABEL_KEY,
  PUSH_SWITCH_OFF_FAILED_KEY,
  pushSwitchDetailKey,
  usePushSwitch,
} from '../../push/usePushSwitch';
import {usePushTest} from '../../push/usePushTest';
import {useAccounts} from '../../session/accounts';
import {getServerBase} from '../../storage/serverBase';
import {Avatar} from '../conversation/Avatar';
import {SavedToast, useHomeToast} from '../home/HomeToast';
import {placeName} from '../workspace/accountCopy';
import {PROFILE_FACE, useFaceRing} from './ProfileFace';
import {formatRealtimeDiagnostics} from '../../realtime/diagnostics';
import {COPY_RECEIPT_MS, copyText} from '../conversation/copy';
import {currentAppVersionLabel} from './appVersion';
import {
  AppUpdateBanner,
  AppUpdateSheet,
} from '../appUpdate/AppUpdateBanner';
import {useAppUpdateOffer} from '../appUpdate/useAppUpdateOffer';
import {
  usePauseNotifications,
  usePushKinds,
  useRecheckWhenElapsed,
  useSetPresence,
} from './selfStatus';
import {PauseUntilPage} from './PauseUntilPage';
import {ProfileEditPage} from './ProfileEditPage';
import {PushTestRow} from './PushTestRow';
import {StatusSheet} from './StatusSheet';
import {ActionRow, SettingsNote, SettingsSection, SwitchRow} from './settingsRows';
import {DEVICE_KEY_TITLE_KEY, deviceKeyCopy} from '../deviceKey/copy';
import {DeviceKeyPanel} from '../deviceKey/DeviceKeyPanel';
import {useDeviceKey} from '../deviceKey/useDeviceKey';
import {MemoryPauseSection} from '../memory/MemoryPauseSection';
import {
  DEV_TOOLS_ROW_HINT,
  DEV_TOOLS_TITLE,
  DevToolsPage,
  devToolsCountLabel,
} from './DevToolsPage';
import {useDevToolsEntry} from './devTools';
import {LanguageSettingRow, LanguageSettingsPage} from '../../i18n/LanguageSettings';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {RELEASE_NOTES_SETTINGS_PAGE} from '@momo/core/features/releaseNotes/model';
import {
  ReleaseNotesSettingRow,
  ReleaseNotesSettingsPage,
} from '../releaseNotes/ReleaseNotesPage';
import {AppRunsSettingRow} from '../appRuns/AppRunsSettingRow';
import {ExpressionSuggestSettingRow} from './ExpressionSuggestSetting';
import {LinkPreviewSettingRow, LinkPreviewSettingsPage} from './LinkPreviewSettings';
import {TEAM_AI_HELPER_PAGE} from '@momo/core/features/settings/teamAiStageModel';
import {
  TeamAiHelperSettingRow,
  TeamAiHelperSettingsPage,
  useTeamAiHelperEntry,
} from './TeamAiHelperSettings';
import {
  AI_LIMITS_PAGE,
  TeamAiLimitsSettingRow,
  TeamAiLimitsSettingsPage,
} from './TeamAiLimitsSettings';
import {INVITE_PAGE, InviteMemberPage, InviteMemberSettingRow} from '../invite/InviteMemberPage';

// =============================================================================
// 「설정」 페이지 — 홈 머리의 내 얼굴이 여는 전체 화면 (#4457, owner 2026-10-25; 옛 `ProfileSheet` 의 자리).
//
// Buzz 설정 구조에 맞춰 홈 우측 상단 프로필 아바타에서 진입하는 전체 화면 설정 페이지로
// 개편하고, 닫기 글자 대신 원형 X 버튼을 두며 페이지·바텀시트의 역할을 분리했다.
//
// ## 페이지이지 시트가 아니다 — 전환 방식은 스택
//
// `docs/design-system/phone-sheets.md` §1 의 표가 정한다: 여러 묶음의 설정은 **페이지**이고, 페이지는
// 화면 스택에 쌓여 가장자리 밀기로 닫히며(`EdgeSwipeBack`), 머리 **오른쪽 위**에 원형 X 가 선다(#4691 — 닫기 X 는
// 시트와 같은 자리다. 안쪽 장의 ‹ 뒤로는 왼쪽). §5 분류표도
// 「내 프로필·설정 → 페이지(설정 페이지)」다. 그래서 이 화면은 셸의 한 층(`nav.settings`)이고 `Modal` 이
// 아니다. 모달 페이지로 지으면 ① 왼쪽 가장자리 밀기가 없고 ② 그 위의 「상태 설정」 시트와 새 버전 시트가
// **Modal 위의 Modal**이 된다(§1 규칙 2: Modal 위에 화면을 쌓지 않는다). 층은 그 둘을 한 번에 푼다.
//
// 이 안의 장(테마·지시 기기·명령줄·AI 도구·프로필·알림 일시 중지 기한·방해 금지 기한)은 설정 페이지 **위에 한 겹
// 더** 쌓이고, 그 머리의 **‹ 뒤로**(첫 장의 X 와 다르다: X 는 설정 전체를 닫고 ‹ 는 한 겹만 벗긴다)와
// 왼쪽 가장자리 밀기는 **한 겹만** 벗긴다(설정 페이지는 남는다 — 안쪽 `EdgeSwipeBack` 이 바깥을 무장 해제한다). 시트가 하던 「장 바꾸기」(`page` 상태로 한 화면을 갈아
// 끼움)와 다른 점: 설정 페이지는 마운트된 채 밑에 남아 스크롤 자리와 읽던 값이 그대로다.
//
// ## 무엇이 어디에 서는가 (Buzz 문법, 우리 항목)
//
//   얼굴        큰 원형 아바타와 연필(→ 프로필 한 장, 확정 시안 3 A) · 이름 · @핸들 · 상태 알약
//   [새 버전]   배너(있을 때만)
//   ① 보기 › 테마               → 테마 장 — **얼굴 영역(프로필) 바로 아래**(owner 10-31, #4936)
//   ② 상태 설정 ›              → 바텀시트 「상태 설정」 (짧은 편집 = 시트)
//   ③ 내 상태 라디오 3줄       온라인 · 자리 비움 · 방해 금지(→ 기한 장). 한 번에 고르는 3택이라 같은 자리에서
//   ④ 프로필 › 프로필 고치기·언어  얼굴과 같은 장을 연다(사진 · 이름)
//   ⑤ 알림 토글들               푸시 · 일시 중지(→ 기한 장) · 작업 끝남 · 항상 오는 알림
//   ⑥ 기억                      내 일시정지
//   ⑦ 연결                      서버(보조 줄) · 지시 기기 ›(→ 지시 기기 장) · 명령줄·AI 도구 ›(→ 목록·지우기 장, 쓸 수
//                               있는 사람에게만 선다: `devTools.ts` `useDevToolsEntry`)
//   ⑧ 정보 › 업데이트 소식 · 연결 기록 복사     **계정 위**(owner 10-31, #4936). 「업데이트 소식」(#4937)은 이 카드의 첫 줄이다
//   ⑨ 계정                      로그아웃 — **마지막, 위험 행**
//   바닥        버전 줄(길게 누르면 연결 기록 복사)
//
// 순서의 근거: Buzz 는 「상태 → 프로필 → 알림 → 연결」이고, 매일 만지는 것(상태·알림)이 위, 되돌릴 수 없는
// 것(로그아웃)이 맨 끝이다. 우리 항목이 더 많아 Buzz 의 넷 사이에 「기억」을 끼웠을 뿐 순서의 문법은 그대로다.
// 「업데이트 소식」(#4937)을 「정보」 카드의 첫 줄에 둔 근거: ① 「정보」는 이 설치본 자신에 대한 카드이고 소식은 지금 쓰는 앱
// 버전의 정보다(연결 기록 복사도 같은 종류). ② #4936 이 방금 정한 순서(정보 → 계정(마지막 위험 카드) → 바닥 버전 줄)를 건드리지
// 않고 한 줄 카드를 새로 만들지도 않는다. ③ 바닥 버전 줄 바로 위라서 「내가 쓰는 버전 → 그 버전에서 바뀐 것」이 이웃한다.
// ④ 페이지로 들어가는 행이라 셰브론 행 문법 그대로다. 물리친 자리: 맨 위 새 버전 배너 곁(그 배너는 「더 새 빌드가 있다」는
// 알림이고 소식은 이미 깔린 빌드의 이야기라 한 덩어리로 읽힌다), 「보기」(화면 취향 카드), 「연결」(서버·기기 진단 카드).
//
// 예외 둘은 owner 10-31 지시다: 테마는 긴 「알림」 목록 밑에 있어 찾아 내려가야 했으므로 얼굴 영역(프로필) 바로
// 아래로 올렸고, 연결 기록 복사는 위험 행인 로그아웃 위로 옮겨 로그아웃이 마지막 카드가 된다. 「프로필
// 설명 ›」은 서버에 없는 값이라 빈 약속 행으로 그리지 않는다.
//
// ## 상태는 모르는 것을 말하지 않는다
//
// 상태 알약은 웹 `ProfileCard` 와 같은 식으로 코어가 답한다: `effectivePresence(선언, 연결됨)`. 선언이
// 자리 비움·방해 금지면 그것이 답이고, 아니면 이 앱의 실시간 연결이 답이다. 명부가 아직 안 왔으면 알약도,
// 선언 상태 줄도, 상태 설정 행도 그리지 않는다 — 선언을 모르는 채 「온라인」을 말하면 방해 금지를 걸어 둔
// 사람에게 거짓을 보여 준다.
//
// ## 상태와 알림을 여기서 바로 바꾼다 (#2848)
//
// 방해 금지와 알림 일시 중지는 서버에서 다른 필드지만 한 트랜잭션으로 연동된다(ADR-0124 증보 2):
// 방해 금지(선언 상태)를 고르면 서버가 같은 트랜잭션에서 알림 일시 중지도 같은 기한으로 켜고,
// 풀면 켜기 전 값으로 돌린다. 쓰기는 `selfStatus.ts` 가 서버의 기존 두 계약으로만 한다. 두 스위치는
// **기한을 고르고서야 켜진다**(ADR-0204 D2, #2899): 「직접 끌 때까지」는 없다.
//
// ## 연결된 기기·지시 기기 (#3026)
//
// 폰은 기기 연결의 **받는 쪽**이라 연결된 기기 목록이 없다 — 없는 항목을 자리만 그려 두지 않는다.
// **이 폰 자신**이 지시 기기인가는 「연결」 카드의 한 줄이 상태로 말하고, 누르면 그 장이 지문과 다음
// 행동을 보인다(`features/deviceKey/DeviceKeyPanel`).
// =============================================================================

/** 설정 페이지 위에 한 겹 더 쌓이는 장. `main` 은 설정 페이지 자신이다. */
export type SettingsSubPage =
  | 'wordFilter'
  | 'aiConsent'
  | 'language'
  | 'releaseNotes'
  | 'linkPreview'
  | 'myReports'
  | 'blocked'
  | typeof TEAM_AI_HELPER_PAGE
  // 「사용 한도」 장(#5026). 이름은 `TeamAiLimitsSettings` 가 하이픈 낱말로 짓고 JSX 밖에서 선언한다(직접 문구 장부).
  | typeof AI_LIMITS_PAGE
  | typeof INVITE_PAGE
  | 'usage'
  | 'theme'
  | 'deviceKey'
  | 'devTools'
  | 'avatar'
  | 'pauseUntil'
  | 'dndUntil';
export type SettingsPageName = 'main' | SettingsSubPage;

/** 안쪽 장의 첫 요소 위 여백 — 설정 첫 장·시트와 같은 `space.md`. 스타일(`subContent`)과 기한 장의 펼침 셈(`revealAt`)이 함께 읽는다. */
const SUB_PAGE_TOP = space.md;

/** 이름이 사전에 있는 장. */
const SUB_PAGE_TITLE_KEY = {
  wordFilter: 'moderation.words.title',
  aiConsent: 'teamAi.consent.title',
  theme: 'settings.thisSetting.itemTheme',
  deviceKey: DEVICE_KEY_TITLE_KEY,
  dndUntil: declaredStatusLabelKey('dnd'),
} as const satisfies Partial<Record<SettingsSubPage, PlainMessageKey>>;

/** 이름이 아직 코어의 낱말인 장. */
const SUB_PAGE_TITLE: Record<
  Exclude<
    SettingsSubPage,
    | 'language' | 'releaseNotes' | 'linkPreview' | 'myReports' | 'avatar' | 'blocked' | keyof typeof SUB_PAGE_TITLE_KEY | typeof TEAM_AI_HELPER_PAGE | typeof AI_LIMITS_PAGE
    | typeof INVITE_PAGE
  >,
  string
> = {
  usage: AGENT_USAGE_COPY.report,
  devTools: DEV_TOOLS_TITLE,
  pauseUntil: NOTIFICATION_PAUSE_LABEL,
};

export function SettingsPage({
  workspaceId,
  member,
  directory,
  connected,
  onSignOut,
  onClose,
  initialPage = 'main',
  onOpenTeamMemoryGrants,
}: {
  workspaceId: string;
  member: Member;
  directory: Directory;
  /** 실시간 연결이 지금 붙어 있는가. 상태 알약의 `auto` 가 이것으로 풀린다. */
  connected: boolean;
  onSignOut: () => void;
  /** 페이지를 떠난다(머리의 원형 X). 안쪽 장의 ‹ 뒤로는 이것이 아니라 설정으로 돌아간다. */
  onClose: () => void;
  /** 처음 열 장. 앱은 늘 `main` 이고, 측정 하네스가 안쪽 장을 찍을 때 쓴다. */
  initialPage?: SettingsPageName;
  onOpenTeamMemoryGrants?: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const [page, setPage] = useState<SettingsPageName>(initialPage);
  const [statusOpen, setStatusOpen] = useState(false);
  const backToMain = useCallback(() => setPage('main'), []);
  // 프로필을 저장하고 돌아오면 이 페이지가 한 번 말한다.
  const {toast, say} = useHomeToast(true);

  const scrollRef = useRef<ScrollView>(null);
  const revealEnd = useCallback(
    () => scrollRef.current?.scrollToEnd({animated: true}),
    [],
  );

  // 페이지가 열려 있는 동안(어느 장이든) 알고 있는 기한이 지나면 서버에 다시 묻는다. 서버는 만료에
  // 이벤트를 보내지 않아서, 가만두면 지난 시각을 「…까지」로 말하는 방해 금지 줄이 남는다(design-review
  // H3). 화면을 스스로 풀지 않는다 — 서버의 새 답이 온 뒤에 그린다.
  const pagePause = usePauseNotifications(workspaceId);
  const self = memberFor(directory, member.id) ?? undefined;
  const selfName = self?.displayName ?? member.displayName;
  const knownDeadlines = [self?.dndUntilMs, pagePause.untilMs].filter(
    (at): at is number => at !== undefined,
  );
  useRecheckWhenElapsed(
    workspaceId,
    knownDeadlines.length > 0 ? Math.min(...knownDeadlines) : undefined,
  );

  return (
    <View style={styles.root} onAccessibilityEscape={onClose} testID="settings-page">
      <Screen>
        <PageHeader
          title={formatMessage('mobile.faceCard.settings')}
          closeLabel={formatMessage('settings.phonePage.close')}
          onClose={onClose}
          closeTestID="settings-close"
          titleTestID="settings-title"
          testID="settings-header"
        />
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={[
            styles.content,
            {paddingBottom: Math.max(insets.bottom, space.lg) + space.lg},
          ]}
          testID="settings-scroll">
          <SettingsContent
            workspaceId={workspaceId}
            member={member}
            directory={directory}
            connected={connected}
            onOpenUsage={() => setPage('usage')}
            onOpenTheme={() => setPage('theme')}
            onOpenLanguage={() => setPage('language')}
            onOpenReleaseNotes={() => setPage(RELEASE_NOTES_SETTINGS_PAGE)}
            onOpenLinkPreview={() => setPage('linkPreview')}
            onOpenMyReports={() => setPage('myReports')}
            onOpenBlocked={() => setPage('blocked')}
            onOpenTeamAiHelper={() => setPage(TEAM_AI_HELPER_PAGE)}
            onOpenWordFilter={() => setPage('wordFilter')}
            onOpenAiLimits={() => setPage(AI_LIMITS_PAGE)}
            onOpenInvite={() => setPage(INVITE_PAGE)}
            onOpenStatus={() => setStatusOpen(true)}
            onOpenTeamMemoryGrants={onOpenTeamMemoryGrants}
            onOpenConsent={() => setPage('aiConsent')}
            onOpenDeviceKey={() => setPage('deviceKey')}
            onOpenDevTools={() => setPage('devTools')}
            onOpenPauseUntil={() => setPage('pauseUntil')}
            onOpenDndUntil={() => setPage('dndUntil')}
            onOpenAvatar={() => setPage('avatar')}
            onSignOut={onSignOut}
            onRevealEnd={revealEnd}
            covered={page !== 'main' || statusOpen}
          />
        </ScrollView>
      </Screen>

      <SavedToast toast={toast} />

      {page !== 'main' ? (
        <EdgeSwipeBack
          accessibilityViewIsModal
          style={styles.subPane}
          onBack={backToMain}
          // 스택의 push 처럼 오른쪽에서 밀려 들어오고, ‹ 는 오른쪽으로 물러난다(동작 줄이기면 즉시).
          enter="push"
          testID="settings-sub-pane">
          {page === 'language' ? (
            <LanguageSettingsPage onBack={backToMain} />
          ) : page === RELEASE_NOTES_SETTINGS_PAGE ? (
            <ReleaseNotesSettingsPage onBack={backToMain} />
          ) : page === 'linkPreview' ? (
            <LinkPreviewSettingsPage onBack={backToMain} />
          ) : page === 'myReports' ? (
            <MyReportsPage workspaceId={workspaceId} memberId={member.id} directory={directory} onBack={backToMain} />
          ) : page === 'avatar' ? (
            <ProfileEditPage
              workspaceId={workspaceId}
              memberId={member.id}
              mine
              name={selfName}
              directory={directory}
              backLabel={formatMessage('mobile.locale.backToSettings')}
              onBack={backToMain}
              onSaved={() => say(formatMessage('settings.profile.saved'))}
            />
          ) : page === 'blocked' ? (
            <BlockedPeoplePage workspaceId={workspaceId} memberId={member.id} directory={directory} onBack={backToMain} />
          ) : page === TEAM_AI_HELPER_PAGE ? (
            <TeamAiHelperSettingsPage
              workspaceId={workspaceId}
              directory={directory}
              onBack={backToMain}
            />
          ) : page === AI_LIMITS_PAGE ? (
            <TeamAiLimitsSettingsPage workspaceId={workspaceId} directory={directory} onBack={backToMain} />
          ) : page === INVITE_PAGE ? (
            <InviteMemberPage
              workspaceId={workspaceId}
              member={member}
              directory={directory}
              onBack={backToMain}
            />
          ) : (
            <SubPage
              page={page}
              workspaceId={workspaceId}
              member={member}
              directory={directory}
              onBack={backToMain}
            />
          )}
        </EdgeSwipeBack>
      ) : null}

      {statusOpen ? (
        <StatusSheet
          workspaceId={workspaceId}
          selfId={member.id}
          self={self}
          onClose={() => setStatusOpen(false)}
        />
      ) : null}
    </View>
  );
}

/** 안쪽 장 하나: 머리(‹ 뒤로 → 설정으로) + 자기 스크롤. */
function SubPage({
  page,
  workspaceId,
  member,
  directory,
  onBack,
}: {
  page: Exclude<
    SettingsSubPage,
    | 'language' | 'releaseNotes' | 'linkPreview' | 'myReports' | 'avatar' | 'blocked' | typeof TEAM_AI_HELPER_PAGE | typeof AI_LIMITS_PAGE
    | typeof INVITE_PAGE
  >;
  workspaceId: string;
  member: Member;
  directory: Directory;
  onBack: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const scrollRef = useRef<ScrollView>(null);
  // 장의 윗변에서 잰 `y` 에 장 앞의 위쪽 여백(`SUB_PAGE_TOP`)을 더하고, 보이려는 요소가 윗변에서 12 아래에 서도록 한 번 뺀다.
  const revealAt = useCallback(
    (y: number) =>
      scrollRef.current?.scrollTo({y: y + SUB_PAGE_TOP - space.md, animated: true}),
    [],
  );
  // 긴 목록 장의 확인 단계가 서면 맨 위로 올린다: 목록 중간까지 내려 본 사람의 확인 카드가 화면 밖에 서지 않게.
  const scrollToTop = useCallback(
    () => scrollRef.current?.scrollTo({y: 0, animated: false}),
    [],
  );
  const title =
    page === 'usage' || page === 'devTools' || page === 'pauseUntil'
      ? SUB_PAGE_TITLE[page]
      : formatMessage(SUB_PAGE_TITLE_KEY[page]);
  // ‹ · VoiceOver escape · 「기한/사진을 고른 뒤 돌아가기」는 모두 같은 길로 한 겹만 벗긴다: 들어온 길의 반대로
  // 물러난 뒤 `onBack`(층 밖에서는 곧바로 `onBack`).
  const closeLayer = useLayerClose();
  const goBack = closeLayer ?? onBack;
  return (
    // VoiceOver 의 두 손가락 문지르기는 한 겹만 벗긴다 — 설정 페이지의 것(위쪽 뿌리)까지 올라가지 않는다.
    <View style={styles.root} onAccessibilityEscape={goBack} testID="settings-sub-page">
      <Screen>
        <PageHeader
          title={title}
          // 안쪽 장의 머리는 ‹ 뒤로다(X 가 아니다) — X 는 「설정 전체를 닫는다」이고 ‹ 는 「한 겹만 벗기고 설정으로
          // 돌아간다」(iOS 관례, planner 결정). 이름은 어디로 가는지 말한다.
          back={{
            label: formatMessage('mobile.locale.backToSettings'),
            onPress: goBack,
            testID: 'settings-back',
          }}
          titleTestID="settings-sub-title"
          testID="settings-sub-header"
        />
        <ScrollView
          ref={scrollRef}
          // 상태 글을 쓰다가 프리셋·지우기를 누르면 첫 탭이 키보드만 닫고 버려졌다(#2848 리뷰 M-3).
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.subContent,
            {paddingBottom: Math.max(insets.bottom, space.lg) + space.lg},
          ]}
          testID="settings-sub-scroll">
          {page === 'wordFilter' ? (
            <WordFilter workspaceId={workspaceId} memberId={member.id} role={memberFor(directory, member.id)?.role} />
          ) : page === 'aiConsent' ? (
            <ConsentSettings />
          ) : page === 'usage' ? (
            <AgentMonthlyReport workspaceId={workspaceId} />
          ) : page === 'theme' ? (
            <ThemePage />
          ) : page === 'deviceKey' ? (
            <DeviceKeyPage workspaceId={workspaceId} />
          ) : page === 'devTools' ? (
            <DevToolsPage
              workspaceId={workspaceId}
              selfId={member.id}
              memberRole={memberFor(directory, member.id)?.role}
              onTop={scrollToTop}
            />
          ) : (
            <PauseUntilPage
              kind={page === 'dndUntil' ? 'dnd' : 'pause'}
              workspaceId={workspaceId}
              selfId={member.id}
              self={memberFor(directory, member.id) ?? undefined}
              onDone={goBack}
              onReveal={revealAt}
            />
          )}
        </ScrollView>
      </Screen>
    </View>
  );
}

function ThemePage(): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.themePage}>
      <ThemeControl />
      <Sentence style={styles.caption}>
        {formatMessage('settings.phonePage.themeNote')}
      </Sentence>
    </View>
  );
}

function DeviceKeyPage({workspaceId}: {workspaceId: string}): React.JSX.Element {
  // 이 장을 연 사람에게만 스스로 다시 연결한다(#3103) — Face ID 창이 뜬다.
  const state = useDeviceKey(workspaceId, {autoReconnect: true});
  return <DeviceKeyPanel state={state} />;
}

/**
 * 설정 페이지의 내용(스크롤 안쪽). 캡처 하네스가 알림 묶음까지 끌어올려 찍는다(시뮬레이터는 스크롤할 수
 * 없다). 앱은 `SettingsPage` 안에서만 쓴다.
 */
export function SettingsContent({
  workspaceId,
  member,
  directory,
  connected,
  onOpenTheme,
  onOpenLanguage,
  onOpenReleaseNotes,
  onOpenLinkPreview,
  onOpenMyReports,
  onOpenBlocked,
  onOpenTeamAiHelper,
  onOpenWordFilter,
  onOpenAiLimits,
  onOpenInvite,
  onOpenStatus,
  onOpenTeamMemoryGrants,
  onOpenConsent,
  onOpenDeviceKey,
  onOpenDevTools,
  onOpenUsage,
  onOpenPauseUntil,
  onOpenDndUntil,
  onOpenAvatar,
  onSignOut,
  onRevealEnd,
  covered = false,
}: {
  workspaceId: string;
  member: Member;
  directory: Directory;
  connected: boolean;
  onOpenTheme: () => void;
  onOpenLanguage?: () => void;
  /** 「업데이트 소식」 장을 연다(#4937). 없으면 행이 서지 않는다(캡처 하네스). */
  onOpenReleaseNotes?: () => void;
  /** 「링크 미리보기」 장(작게·크게·끄기, #4883)을 연다. 없으면 행이 서지 않는다(캡처 하네스). */
  onOpenLinkPreview?: () => void;
  /** 「내가 한 신고」 장을 연다(ADR-0241 D11). 없으면 행이 서지 않는다(캡처 하네스). */
  onOpenMyReports?: () => void;
  /** 「차단한 사람」 장을 연다(ADR-0241 D11). 없으면 행이 서지 않는다(캡처 하네스). */
  onOpenBlocked?: () => void;
  /** 관리자의 팀 AI 장(이름·할 수 있는 일, #4945)을 연다. 없으면 행이 서지 않고 아무것도 읽지 않는다(캡처 하네스). */
  onOpenTeamAiHelper?: () => void;
  /** 「사용 한도」 장(#5026)을 연다. 없으면 행이 서지 않는다(캡처 하네스). 소유자·관리자에게만 선다. */
  onOpenAiLimits?: () => void;
  onOpenWordFilter?: () => void;
  /** 「멤버 초대」 장(ADR-0243)을 연다. 없으면 행이 서지 않는다(캡처 하네스). 소유자·관리자에게만 선다. */
  onOpenInvite?: () => void;
  /** 「상태 설정」 바텀시트를 연다. */
  onOpenStatus: () => void;
  onOpenTeamMemoryGrants?: () => void;
  onOpenConsent?: () => void;
  onOpenDeviceKey: () => void;
  /**
   * 「명령줄·AI 도구」 장(내 연결 목록·지우기)을 연다. 없으면 행이 서지 않고 아무것도 읽지 않는다(캡처 하네스가 이
   * 컴포넌트를 직접 부른다).
   */
  onOpenDevTools?: () => void;
  onOpenUsage?: () => void;
  /** 알림 일시 중지를 켜거나 기한을 바꾸는 장(`PauseUntilPage kind="pause"`). */
  onOpenPauseUntil: () => void;
  /** 방해 금지를 켜거나 기한을 바꾸는 장(`PauseUntilPage kind="dnd"`). */
  onOpenDndUntil: () => void;
  /** 프로필 한 장(사진 · 이름)을 연다. 없으면 얼굴은 눌리지 않고 「프로필 고치기」 행도 서지 않는다(캡처 하네스). */
  onOpenAvatar?: () => void;
  onSignOut: () => void;
  /** 확인 블록이 열리면 페이지를 끝까지 내린다 — 두 버튼이 접힌 곳 아래에 서지 않게. */
  onRevealEnd: () => void;
  /**
   * 안쪽 장이나 「상태 설정」 시트가 이 페이지 위에 덮여 있는가. 덮이면 **열려 있던 로그아웃 확인을 접는다** — 이 페이지는
   * 덮여도 마운트된 채 남지만(스크롤 자리·읽던 값을 지키려고) 옛 시트는 장을 갈아 끼워 확인이 저절로 닫혔다. 돌아왔을 때
   * 열려 있던 「로그아웃할까요?」가 눌러 달라는 듯 서 있지 않게 한다(보안 검수 F2).
   */
  covered?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  // 알림 카드·연결 카드의 안내 문장은 사전에서 읽는다(#5170 L2). 이름이 `formatMessage` 인 것은 일부러다 —
  // 직접 문구 장부는 그 이름의 호출 안 키를 문구가 아닌 것으로 읽는다(`useFormatMessage` 머리말).
  const formatMessage = useFormatMessage();
  const faceRing = useFaceRing();
  const {choice, themeId} = useTheme();
  const consent = useConsent();
  const push = usePushSwitch(workspaceId, member.id);
  const pushTest = usePushTest(workspaceId, member.id);
  // 알림이 어떻게 보이는가 (#4316, ADR-0204 증보 5): 이 폰의 선택 둘. 서버 값이 아니라 기기에 있어서
  // 읽는 중·못 읽음이 없고, 켜 두는 것이 처음 상태다.
  const previewOn = usePushPreview();
  const showSenderOn = usePushShowSender();
  const setPresence = useSetPresence(workspaceId, member.id);
  const pause = usePauseNotifications(workspaceId);
  const kinds = usePushKinds(workspaceId);
  const now = useNow();
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (covered) setConfirming(false);
  }, [covered]);
  const [diagCopied, setDiagCopied] = useState(false);
  // 새 버전 배너(#3905): 새 판이 있는 동안 상시 선다.
  const updateOffer = useAppUpdateOffer();
  const [updateSheetOpen, setUpdateSheetOpen] = useState(false);

  // 설정 › 정보의 명시적인 복사 경로 (#4783). 기존 버전 줄의 길게 누르기도 유지한다.
  const copyDiagnostics = useCallback(() => {
    const text = `${currentAppVersionLabel()}\n${formatRealtimeDiagnostics()}`;
    void copyText(text).then(ok => {
      if (ok) setDiagCopied(true);
    });
  }, []);
  useEffect(() => {
    if (!diagCopied) return;
    const id = setTimeout(() => setDiagCopied(false), COPY_RECEIPT_MS);
    return () => clearTimeout(id);
  }, [diagCopied]);

  // 375pt 기본 크기에서 확인 블록의 두 버튼이 화면 아래로 나갔다(#2702 캡처) — 「로그아웃」을 누른
  // 사람에게 다음 단계가 보이지 않으면 버튼이 안 먹은 것으로 읽힌다. 블록이 그려진 **뒤에** 내린다.
  useEffect(() => {
    if (confirming) onRevealEnd();
  }, [confirming, onRevealEnd]);

  const self = memberFor(directory, member.id);
  // 명부가 아직 안 왔으면 알약을 그리지 않는다 — 선언을 모르는 채 「온라인」을 말하면 방해 금지를
  // 걸어 둔 사람에게 거짓을 보여 준다.
  const presence: EffectivePresence | null = self
    ? effectivePresence(self.presenceStatus, connected)
    : null;
  const custom = self ? visibleCustomStatus(self, now) : null;
  const customLine = custom
    ? [custom.emoji, custom.text].filter(Boolean).join(' ')
    : null;
  // 시안 `.a-status .fx` — 「집중 모드 · 18:00까지」. 만료가 있을 때만 붙인다.
  const customPill =
    customLine && self?.statusExpiresAtMs !== undefined
      ? `${customLine} · ${statusExpiryShortLabel(formatMessage, self.statusExpiresAtMs, now)}`
      : customLine;
  const declared: PresenceStatus | null = self
    ? setPresence.isPending && setPresence.variables
      ? setPresence.variables.status
      : (self.presenceStatus ?? 'auto')
    : null;
  const pauseLocked = !pause.ready || pause.pending;
  const pauseDetail = pause.loadFailed
    ? NOTIFICATION_PAUSE_LOAD_FAILED
    : !pause.ready
      ? formatMessage('settings.notifications.checking')
      : pause.paused
        ? formatMessage(PAUSE_ACTIVE_NOTE_KEY)
        : NOTIFICATION_PAUSE_DESCRIPTION;
  const pushDetail = formatMessage(pushSwitchDetailKey(push));
  // 켜진 스위치는 한 번에 끄고, 꺼진 스위치는 기한을 고르는 장으로 간다(ADR-0204 D2).
  const togglePause = () => {
    if (pauseLocked) return;
    if (pause.paused) pause.resume();
    else onOpenPauseUntil();
  };
  const choosePresence = (status: PresenceStatus) => {
    if (setPresence.isPending) return;
    // 방해 금지도 기한을 고르고서야 켜진다. 이미 방해 금지여도 같은 장이 열려 기한을 바꾼다.
    if (status === 'dnd') {
      onOpenDndUntil();
      return;
    }
    if (status === declared) return;
    setPresence.mutate({status});
  };
  const server = getServerBase();
  // 줄의 값만 읽는다 — 승인을 기다리며 목록을 되읽는 일은 그 장이 열렸을 때만 한다.
  const deviceKey = deviceKeyCopy(useDeviceKey(workspaceId, {poll: false}).view);
  const deviceKeyBadge = formatMessage(deviceKey.badgeKey);
  const themeValue = themeSummary(themeId, choice);
  // 만들 수 있거나 이미 만든 연결이 있는 사람에게만 행이 선다(`useDevToolsEntry`). 정책이 오기 전에는 서지 않는다.
  const devTools = useDevToolsEntry(workspaceId, member.id, onOpenDevTools !== undefined);
  // 관리자(소유자·관리자)에게만 「관리자 설정」 카드가 선다. 팀 AI 행은 설정 가방을 읽었고 팀 AI가 켜져 있을 때만 선다.
  const isAdmin = self?.role === 'owner' || self?.role === 'admin';
  const openTeamMemory = isAdmin && isSurfaceProvided('teamMemory') ? onOpenTeamMemoryGrants : undefined;
  const teamAi = useTeamAiHelperEntry(workspaceId, directory, isAdmin && onOpenTeamAiHelper !== undefined);
  const teamAiRow =
    teamAi.visible && onOpenTeamAiHelper ? (
      <TeamAiHelperSettingRow helperName={teamAi.helperName} onPress={onOpenTeamAiHelper} />
    ) : null;
  const {accounts} = useAccounts();
  const multiWorkspace = accounts.length > 1;
  const currentAccount =
    accounts.find(account => account.active) ??
    accounts.find(account => account.workspaceId === workspaceId);
  const logoutHeadline = multiWorkspace
    ? formatMessage('mobile.workspaces.signOutAsk', {
        name: currentAccount
          ? placeName(formatMessage, currentAccount)
          : formatMessage('workspace.menu.fallbackTitle'),
      })
    : formatMessage('sidebar.profile.logoutTitle');
  const logoutDetail = multiWorkspace
    ? formatMessage('mobile.workspaces.signOutDetailOthersStay')
    : formatMessage('sidebar.profile.logoutDetail');

  return (
    <>
      <View style={styles.hero}>
        {/* 큰 얼굴과 「프로필」 카드의 「프로필 고치기」 행이 같은 장을 연다(확정 시안 3 A). 낭독은 그 행이 맡는다 — 같은 단추를 두 번
            읽지 않게 얼굴은 눈으로 누르는 길이다. */}
        {onOpenAvatar ? (
          <FaceButton
            icon={CONV_ICONS.pencil}
            label={formatMessage('settings.profile.edit')}
            silent
            onPress={onOpenAvatar}
            style={faceRing}
            testID="self-profile-avatar">
            <Avatar directory={directory} memberId={member.id} size={PROFILE_FACE} />
          </FaceButton>
        ) : (
          <View accessible accessibilityLabel={formatMessage('settings.phonePage.avatarBlurred')} style={faceRing} testID="self-profile-avatar">
            <Avatar directory={directory} memberId={member.id} size={PROFILE_FACE} />
          </View>
        )}
        <View style={styles.heroText}>
          {/* 두 줄까지 허용한 자리라 줄바꿈도 어절 단위다(`Sentence` = `hangul-word`) — 띄어쓰기가 있는 긴 이름이 어절
              가운데서 끊기지 않는다(r3 L1). */}
          <Sentence
            accessibilityRole="header"
            style={styles.name}
            numberOfLines={2}
            testID="self-profile-name">
            {self?.displayName ?? member.displayName}
          </Sentence>
          <Text style={styles.handle} numberOfLines={1} testID="self-profile-handle">
            @{member.handle}
          </Text>
        </View>
        {presence || customPill ? (
          <View style={styles.pills}>
            {presence ? (
              <View
                accessible
                accessibilityLabel={formatMessage('presence.menu.statusLine', {
                  status: formatMessage(effectivePresenceLabelKey(presence)),
                })}
                style={[styles.pill, pillTone(styles, presence)]}
                testID="self-profile-presence">
                <View style={[styles.pillDot, dotTone(styles, presence)]} />
                <Text style={[styles.pillLabel, pillLabelTone(styles, presence)]}>
                  {formatMessage(effectivePresenceLabelKey(presence))}
                </Text>
              </View>
            ) : null}
            {customPill ? (
              <View style={[styles.pill, styles.pillCustom]}>
                <Sentence style={styles.customStatus} testID="self-profile-custom-status">
                  {customPill}
                </Sentence>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {updateOffer ? (
        <AppUpdateBanner
          offer={updateOffer}
          onPress={() => setUpdateSheetOpen(true)}
          // 페이지의 스크롤이 이미 가로 여백을 준다 — 배너가 한 번 더 들이지 않는다.
          flush
          testID="profile-update-banner"
        />
      ) : null}
      {updateSheetOpen && updateOffer ? (
        <AppUpdateSheet offer={updateOffer} onClose={() => setUpdateSheetOpen(false)} />
      ) : null}

      {/* ① 보기 — 얼굴 영역(프로필: 얼굴·이름·상태 알약) 바로 아래(owner 10-31, #4936). 긴 「알림」 목록 밑에서 찾아 내려가던 것을
          올렸다. 새 버전 배너는 알림이라 얼굴 바로 밑에 그대로 서고, 테마는 그 다음이다. 맨 아래 「이모티콘 추천」 켜기·끄기(#5493)는 이 폰의 다른 보기 선택과 같은 카드에 둔다. */}
      <GroupCard label={formatMessage('settings.phonePage.view')} testID="settings-view-card">
        <ListRow
          title={formatMessage('settings.thisSetting.itemTheme')}
          value={themeValue}
          accessory="chevron"
          onPress={onOpenTheme}
          accessibilityLabel={formatMessage('settings.phonePage.themeAria', {value: themeValue})}
          accessibilityHint={formatMessage('settings.phonePage.themeHint')}
          testID="profile-theme-row"
        />
        {onOpenLinkPreview ? <LinkPreviewSettingRow onPress={onOpenLinkPreview} /> : null}
        <ExpressionSuggestSettingRow workspaceId={workspaceId} memberId={member.id} />
      </GroupCard>

      {/* ② 상태 설정 — 짧은 편집이라 시트가 연다. */}
      {self ? (
        <GroupCard testID="settings-status-card">
          <ListRow
            title={formatMessage(CUSTOM_STATUS_MENU_LABEL_KEY)}
            value={customLine ?? formatMessage('settings.phonePage.statusNone')}
            accessory="chevron"
            onPress={onOpenStatus}
            accessibilityLabel={formatMessage('presence.statusDialog.menuAria', {
              line: customLine ?? formatMessage('settings.phonePage.statusNone'),
            })}
            accessibilityHint={formatMessage('settings.phonePage.statusHint')}
            testID="profile-status-row"
          />
        </GroupCard>
      ) : null}

      {/* ③ 내 상태 — 한 번에 고르는 3택이라 같은 자리에서 고른다. 앞 칸(상태 점)이 없다: 설정 페이지는 앞 칸 없는 쪽이고
          (`phone-sheets.md` §4), 점이 있으면 이 카드만 글자 열이 38pt 안으로 들어가 이웃 카드와 어긋난다(design-review
          r1 H1). 상태의 색은 머리의 알약이 말하고, 고른 줄은 강조색·굵게·✓ 세 신호가 말한다. */}
      {declared ? (
        <SettingsSection>
          <View accessibilityRole="radiogroup" accessibilityLabel={formatMessage(PRESENCE_MENU_LABEL_KEY)}>
            <GroupCard label={formatMessage(PRESENCE_MENU_LABEL_KEY)} testID="settings-presence-card">
              {PRESENCE_OPTIONS.map(status => {
                const selected = status === declared;
                const label = formatMessage(declaredStatusLabelKey(status));
                return (
                  <ChoiceRow
                    key={status}
                    title={label}
                    detail={status === 'dnd' ? formatMessage(PRESENCE_DND_HINT_KEY) : undefined}
                    selected={selected}
                    disabled={setPresence.isPending && !selected}
                    onPress={() => choosePresence(status)}
                    accessibilityLabel={label}
                    accessibilityHint={
                      status === 'dnd'
                        ? formatMessage('presence.dnd.hintPick')
                        : undefined
                    }
                    testID={`presence-option-${status}`}
                    checkTestID={`presence-${status}-check`}
                  />
                );
              })}
              {/* 방해 금지가 켜져 있으면 끝나는 때와 그것을 바꾸는 길을 줄로 둔다(알림 일시 중지와 같은
                  문법). 기한 없는 행(옛 판이 만든 것)은 「기한 없음 · 기한 정하기」다(ADR-0204 D2). */}
              {declared === 'dnd' ? (
                <ListRow
                  title={
                    self?.dndUntilMs === undefined
                      ? formatMessage(PAUSE_UNTIL_NONE_ACTION_LABEL_KEY)
                      : formatMessage('presence.pauseUntil.labelWithChange', {
                          label: pauseUntilLabel(formatMessage, self.dndUntilMs, now),
                        })
                  }
                  accessory="chevron"
                  onPress={onOpenDndUntil}
                  accessibilityHint={formatMessage('settings.phonePage.dndUntilHint')}
                  testID="profile-dnd-until-row"
                />
              ) : null}
            </GroupCard>
          </View>
          {setPresence.isError ? (
            <SettingsNote tone="danger" testID="presence-failure">
              {formatMessage(PRESENCE_WRITE_FAILED_KEY)}
            </SettingsNote>
          ) : null}
        </SettingsSection>
      ) : null}

      {/* ④ 프로필. */}
      {onOpenAvatar || onOpenLanguage ? (
        <GroupCard label={formatMessage('settings.navD.sectionProfile')} testID="settings-profile-card">
          {onOpenAvatar ? (
            <ListRow
              title={formatMessage('settings.profile.edit')}
              accessory="chevron"
              onPress={onOpenAvatar}
              testID="self-profile-edit"
            />
          ) : null}
          {onOpenLanguage ? <LanguageSettingRow onPress={onOpenLanguage} /> : null}
        </GroupCard>
      ) : null}

      {/* ⑤ 알림. */}
      <SettingsSection>
        <GroupCard label={formatMessage('settings.navD.sectionNotifications')} testID="settings-notify-card">
          {/* 이 폰의 스위치 (#3924, ADR-0204 D1). 켬 = OS 허용 + 사람이 끄지 않음. 끄면 이 기기의 서버
              등록만 지워지고(데스크탑·다른 기기는 그대로), 다시 켜기 전에는 앱을 다시 켜도 등록하지
              않는다. OS 가 막았으면 누르는 것이 허용 창(묻지 않음)·iOS 설정(거부)을 연다 — 두 길 다
              스위치가 대신 서므로 따로 줄을 두지 않는다. */}
          <SwitchRow
            title={formatMessage(PUSH_SWITCH_LABEL_KEY)}
            detail={pushDetail}
            checked={push.on}
            a11yDisabled={push.busy || push.permission === 'checking'}
            onPress={push.toggle}
            accessibilityHint={pushDetail}
            control={
              push.permission === 'checking'
                ? // 권한을 아직 읽지 못했으면 「꺼짐」을 그리지 않는다 — 허용한 사람에게 거짓이다.
                  {kind: 'loading', testID: 'profile-push-loading'}
                : {
                    kind: 'switch',
                    value: push.on,
                    onValueChange: () => push.toggle(),
                    disabled: push.busy,
                    testID: 'profile-push-switch',
                  }
            }
            testID="profile-push-row"
          />
          {pushTest.offered ? <PushTestRow view={pushTest.view} onSend={pushTest.send} /> : null}
          {/* 알림이 어떻게 보이는가 (#4316, ADR-0204 증보 5). 이 폰의 선택이라 서버를 부르지 않고, 확장은
              MMKV 를 읽지 못해서 바꿀 때 App Group 으로도 쓴다(`push/presentation.ts`). 「보낸 사람 표시」를
              끄면 건넨 사진·채널 이름과 시스템에 기부한 기록이 함께 지워진다. */}
          <SwitchRow
            title={formatMessage(PUSH_PREVIEW_LABEL_KEY)}
            detail={formatMessage(PUSH_PREVIEW_DETAIL_KEY)}
            checked={previewOn}
            onPress={() => setPushPreview(!previewOn)}
            accessibilityHint={formatMessage(PUSH_PREVIEW_DETAIL_KEY)}
            control={{
              kind: 'switch',
              value: previewOn,
              onValueChange: setPushPreview,
              testID: 'profile-preview-switch',
            }}
            testID="profile-preview-row"
          />
          <SwitchRow
            title={formatMessage(PUSH_SHOW_SENDER_LABEL_KEY)}
            detail={formatMessage(PUSH_SHOW_SENDER_DETAIL_KEY)}
            checked={showSenderOn}
            onPress={() => setPushShowSender(!showSenderOn)}
            accessibilityHint={formatMessage(PUSH_SHOW_SENDER_DETAIL_KEY)}
            control={{
              kind: 'switch',
              value: showSenderOn,
              onValueChange: setPushShowSender,
              testID: 'profile-show-sender-switch',
            }}
            testID="profile-show-sender-row"
          />
          <SwitchRow
            title={NOTIFICATION_PAUSE_LABEL}
            detail={pauseDetail}
            checked={pause.paused}
            // 줄 전체를 흐리지 않는다 — 읽기 실패 문장까지 흐려지면 「읽지 말라」가 된다(#2848 리뷰
            // M-1). 잠김은 스위치 자신과 접근성 상태가 말한다.
            a11yDisabled={pauseLocked}
            onPress={togglePause}
            // 꺼진 스위치는 누르면 켜지는 대신 기한 장이 열린다 — 방해 금지 줄의 힌트와 같은 말로 알린다.
            accessibilityHint={
              pause.ready && !pause.paused ? formatMessage('settings.phonePage.pauseHint') : pauseDetail
            }
            control={
              pause.ready
                ? {
                    kind: 'switch',
                    value: pause.paused,
                    onValueChange: togglePause,
                    disabled: pauseLocked,
                    testID: 'profile-pause-switch',
                  }
                : pause.loadFailed
                  ? {kind: 'none'}
                  : // 서버 값을 모르는 동안 「꺼짐」을 그리지 않는다 — 켜 둔 사람에게 거짓이다.
                    {kind: 'loading', testID: 'profile-pause-loading'}
            }
            testID="profile-pause-row"
          />
          {/* 켜져 있으면 끝나는 때와 그것을 바꾸는 길을 따로 줄로 둔다 — 위 줄은 스위치라 누르면
              꺼지므로 같은 줄에 「기한 바꾸기」를 얹지 않는다. 기한 없는 행(옛 판이 만든 것)은 「기한
              없음 · 기한 정하기」다(ADR-0204 D2). */}
          {pause.ready && pause.paused ? (
            <ListRow
              title={
                pause.untilMs === undefined
                  ? formatMessage(PAUSE_UNTIL_NONE_ACTION_LABEL_KEY)
                  : formatMessage('presence.pauseUntil.labelWithChange', {
                      label: pauseUntilLabel(formatMessage, pause.untilMs, now),
                    })
              }
              accessory="chevron"
              onPress={onOpenPauseUntil}
              accessibilityHint={formatMessage('settings.phonePage.pauseUntilHint')}
              testID="profile-pause-until-row"
            />
          ) : null}
          {/* 읽기 실패의 복구 길: 옛 판의 `tone="accent"` 를 지킨다 — 기본색 행이면 눌리지 않는 정보 행(「서버」·「항상 오는
              알림」)과 같은 모양이라 눌러야 하는 줄이 안 보인다(design-review #4457 r3 M1). */}
          {pause.loadFailed ? (
            <ActionRow
              title={formatMessage('common.action.reload')}
              tone="accent"
              onPress={pause.retryLoad}
              testID="profile-pause-retry"
            />
          ) : null}
          {/* 종류별 스위치 (#3342, ADR-0120 부록 A). 서버가 이 경로를 모르면(아직 배포 전) 줄 자체를
              세우지 않는다 — 켜도 아무 일 없는 스위치는 약속이다. */}
          {kinds.absent ? null : (
            <SwitchRow
              title={formatMessage(PUSH_WORK_COMPLETE_LABEL_KEY)}
              detail={
                kinds.loadFailed
                  ? NOTIFICATION_PAUSE_LOAD_FAILED
                  : kinds.ready
                    ? formatMessage(PUSH_WORK_COMPLETE_DETAIL_KEY)
                    : formatMessage('settings.notifications.checking')
              }
              checked={kinds.workComplete}
              a11yDisabled={!kinds.ready || kinds.pending}
              onPress={() => kinds.setWorkComplete(!kinds.workComplete)}
              accessibilityHint={formatMessage(PUSH_WORK_COMPLETE_DETAIL_KEY)}
              control={
                kinds.ready
                  ? {
                      kind: 'switch',
                      value: kinds.workComplete,
                      onValueChange: next => kinds.setWorkComplete(next),
                      disabled: kinds.pending,
                      testID: 'profile-work-complete-switch',
                    }
                  : kinds.loadFailed
                    ? {kind: 'none'}
                    : {kind: 'loading', testID: 'profile-work-complete-loading'}
              }
              testID="profile-work-complete-row"
            />
          )}
          {kinds.loadFailed ? (
            <ActionRow
              title={formatMessage('common.action.reload')}
              tone="accent"
              onPress={kinds.retryLoad}
              testID="profile-work-complete-retry"
            />
          ) : null}
          {kinds.absent ? null : (
            <ListRow
              title={formatMessage('settings.phonePage.always')}
              detail={formatMessage('settings.notifications.alwaysDetail')}
              testID="profile-always-row"
            />
          )}
        </GroupCard>
        {push.failed ? (
          <SettingsNote tone="danger" testID="push-failure">
            {formatMessage(PUSH_SWITCH_OFF_FAILED_KEY)}
          </SettingsNote>
        ) : null}
        {pause.failed ? (
          <SettingsNote tone="danger" testID="pause-failure">
            {NOTIFICATION_PAUSE_SAVE_FAILED}
          </SettingsNote>
        ) : null}
        {kinds.failed ? (
          <SettingsNote tone="danger" testID="work-complete-failure">
            {NOTIFICATION_PAUSE_SAVE_FAILED}
          </SettingsNote>
        ) : null}
      </SettingsSection>

      {/* ⑥ AI와 기억. 개인 동의가 없는 서버에서도 팀 기억은 다시 열 수 있다. */}
      {(consent?.view && onOpenConsent) || openTeamMemory ? (
        <GroupCard>
          {consent?.view && onOpenConsent ? (
            <ListRow title={consent.view.settings.title} accessory="chevron" onPress={onOpenConsent} testID="settings-ai-consent" />
          ) : null}
          {openTeamMemory ? (
            <ListRow title={formatMessage('memoryGrantsAdmin.page.title')} accessory="chevron"
              onPress={() => openTeamMemory()} testID="settings-team-memory" />
          ) : null}
        </GroupCard>
      ) : null}
      <MemoryPauseSection workspaceId={workspaceId} />

      {/* ⑦ 연결. */}
      <GroupCard label={formatMessage('settings.phonePage.connection')} testID="settings-connect-card">
        <ListRow
          title={formatMessage('workspace.add.serverLabel')}
          detail={server ?? formatMessage('settings.connection.noServer')}
          testID="profile-server-row"
        />
        <ListRow
          title={formatMessage(DEVICE_KEY_TITLE_KEY)}
          value={deviceKeyBadge}
          accessory="chevron"
          onPress={onOpenDeviceKey}
          accessibilityLabel={formatMessage('auth.phoneKeyStatus.rowAccessibility', {badge: deviceKeyBadge})}
          accessibilityHint={formatMessage('settings.phonePage.deviceKeyHint')}
          testID="profile-device-key-row"
        />
        {devTools.visible && onOpenDevTools ? (
          <ListRow
            title={DEV_TOOLS_TITLE}
            value={
              devTools.count
                ? devToolsCountLabel(devTools.count)
                : devTools.off
                  ? formatMessage('auth.devAccessPhone.entryOff')
                  : undefined
            }
            accessory="chevron"
            onPress={onOpenDevTools}
            accessibilityHint={DEV_TOOLS_ROW_HINT}
            testID="profile-dev-tools-row"
          />
        ) : null}
      </GroupCard>

      {isAdmin && (onOpenInvite || onOpenUsage || teamAiRow || onOpenAiLimits || onOpenWordFilter) ? (
        <GroupCard label={formatMessage('settings.phonePage.admin')}>
          {onOpenInvite ? <InviteMemberSettingRow onPress={onOpenInvite} /> : null}
          {onOpenUsage ? (
            <ListRow title={AGENT_USAGE_COPY.report} accessory="chevron" onPress={onOpenUsage} testID="settings-agent-usage" />
          ) : null}
          {teamAiRow}
          {onOpenAiLimits ? <TeamAiLimitsSettingRow helperName={teamAi.helperName} onPress={onOpenAiLimits} /> : null}
          {onOpenWordFilter ? <WordFilter workspaceId={workspaceId} memberId={member.id} role={self?.role} onOpen={onOpenWordFilter} /> : null}
        </GroupCard>
      ) : null}

      {/* ⑧ 정보 — 연결 기록 복사. 계정(로그아웃) 위다(owner 10-31, #4936): 위험 행이 마지막 카드로 선다. */}
      <GroupCard label={formatMessage('settings.phonePage.about')} testID="settings-about-card">
        {onOpenReleaseNotes ? <ReleaseNotesSettingRow onPress={onOpenReleaseNotes} /> : null}
        {onOpenBlocked ? <BlockedPeopleSettingRow onPress={onOpenBlocked} /> : null}
        {onOpenMyReports ? <MyReportsSettingRow onPress={onOpenMyReports} /> : null}
        <ListRow
          title={formatMessage(
            diagCopied ? 'settings.phonePage.logCopied' : 'settings.connectionLog.copy',
          )}
          onPress={copyDiagnostics}
          testID="settings-copy-connection-log"
        />
        <AppRunsSettingRow workspaceId={workspaceId} />
      </GroupCard>

      {/* ⑨ 계정 — 마지막, 위험 행. 확인을 한 번 거친다. */}
      <GroupCard label={formatMessage('settings.phonePage.account')} testID="settings-account-card">
        {confirming ? (
          <ConfirmStep
            // 이 카드가 곧 확인의 그릇이라 카드를 한 겹 더 두지 않는다.
            inMenu
            testID="sign-out-confirm-block"
            // 하나뿐이면 웹 `ProfileCard` 의 확인 대화상자와 같은 두 문장이고, 둘 이상이면 지금 워크스페이스 이름과 다른 곳은 그대로임을 말한다(#4289).
            headline={logoutHeadline}
            detail={logoutDetail}
            confirmLabel={formatMessage('settings.profile.logoutLabel')}
            pendingLabel={formatMessage('settings.profile.logoutLabel')}
            cancelLabel={formatMessage('common.action.cancel')}
            onCancel={() => setConfirming(false)}
            onConfirm={onSignOut}
            cancelTestID="sign-out-cancel"
            confirmTestID="sign-out-confirm"
          />
        ) : (
          <ListRow
            title={formatMessage('settings.profile.logoutLabel')}
            tone="danger"
            onPress={() => setConfirming(true)}
            testID="sign-out"
          />
        )}
      </GroupCard>

      <Text
        style={styles.version}
        testID="profile-version"
        onLongPress={copyDiagnostics}
        accessibilityHint={formatMessage('settings.phonePage.versionHint')}>
        {diagCopied ? formatMessage('settings.phonePage.logCopied') : currentAppVersionLabel()}
      </Text>
    </>
  );
}

type Styles = ReturnType<typeof buildStyles>;

function pillTone(styles: Styles, presence: EffectivePresence) {
  switch (presence) {
    case 'online':
      return styles.pillOk;
    case 'away':
      return styles.pillWarn;
    case 'dnd':
      return styles.pillDanger;
    case 'offline':
      return styles.pillMuted;
  }
}

function pillLabelTone(styles: Styles, presence: EffectivePresence) {
  switch (presence) {
    case 'online':
      return styles.pillLabelOk;
    case 'away':
      return styles.pillLabelWarn;
    case 'dnd':
      return styles.pillLabelDanger;
    case 'offline':
      return styles.pillLabelMuted;
  }
}

function dotTone(styles: Styles, presence: EffectivePresence) {
  switch (presence) {
    case 'online':
      return styles.dotOk;
    case 'away':
      return styles.dotWarn;
    case 'dnd':
      return styles.dotDanger;
    case 'offline':
      return styles.dotMuted;
  }
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1},
    // 카드 사이 간격 16, 라벨·카드 사이 8 은 부품(`GroupCard`)이 쥔다 — 이 페이지는 카드 사이만 정한다.
    content: {
      paddingTop: space.md,
      paddingHorizontal: SAFE_GUTTER,
      gap: space.lg,
    },
    // 첫 요소 위 여백이 설정 첫 장(`content`)·시트(`SHEET.bodyTop`)와 같은 12 다 — 옛 시트의 24 가 남아 안쪽 장만 머리에서 더
    // 떨어져 보였다(design-review r1 L2). `PauseUntilPage` 의 `onReveal` 셈은 이 값(`SUB_PAGE_TOP`)을 읽는다. 한 장이 한
    // 자식이라 자식 사이 간격은 없다.
    subContent: {paddingTop: SUB_PAGE_TOP},
    // 설정 페이지 전체(안전 영역까지)를 덮는 한 겹. 불투명해야 밑의 설정이 비치지 않는다.
    subPane: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: color.bg,
    },
    // 머리 원 아래·알약 아래에 숨을 둔다 — 히어로가 카드 목록과 한 덩어리로 읽히지 않게(design-review r1 L1: Buzz 는
    // 머리 아래 ≈41pt, 알약 아래 ≈31pt). 카드 사이 간격(16)과 같으면 얼굴 영역이 첫 카드의 일부처럼 보인다.
    hero: {
      alignItems: 'center',
      gap: space.md,
      paddingTop: space.lg,
      paddingBottom: space.md,
    },
    heroText: {alignItems: 'center', gap: space.xs},
    name: {
      fontSize: font.title,
      fontWeight: '700',
      color: color.text,
      textAlign: 'center',
    },
    handle: {fontSize: font.label, color: color.textMuted},
    // 시안 `.a-status{display:flex;gap:6px}` — 두 알약이 한 줄에, 넘치면 접힌다. 6 은 폰 간격 격자 밖이라
    // 가장 가까운 `space.sm`(8)에 붙인다.
    pills: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      gap: space.sm,
    },
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingHorizontal: space.md,
      paddingVertical: space.xs,
      borderRadius: radius.pill,
    },
    // 테두리가 없다 (리뷰 M2) — 작은 테두리 알약은 이 팔레트에서 **컨트롤** 문법이고(디자인 시스템
    // §2.2), 이 알약은 누를 수 없다. 채움만으로 상태를 말한다.
    pillOk: {backgroundColor: color.okSurface},
    pillWarn: {backgroundColor: color.warnSurface},
    pillDanger: {backgroundColor: color.dangerSurface},
    pillMuted: {backgroundColor: color.surface},
    // 시안 `.a-status .fx{background:surface;color:ink2;box-shadow:sh1}`.
    pillCustom: {
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
      flexShrink: 1,
    },
    pillDot: {width: space.sm, height: space.sm, borderRadius: radius.pill},
    dotOk: {backgroundColor: color.ok},
    dotWarn: {backgroundColor: color.warn},
    dotDanger: {backgroundColor: color.danger},
    dotMuted: {backgroundColor: color.textFaint},
    pillLabel: {fontSize: font.label, fontWeight: '600'},
    pillLabelOk: {color: color.ok},
    pillLabelWarn: {color: color.warn},
    pillLabelDanger: {color: color.dangerText},
    pillLabelMuted: {color: color.textMuted},
    customStatus: {
      fontSize: font.label,
      fontWeight: '600',
      color: color.textMuted,
      textAlign: 'center',
    },
    themePage: {paddingHorizontal: SAFE_GUTTER, gap: space.sm},
    caption: {
      fontSize: font.label,
      color: color.textMuted,
      lineHeight: line.label,
      paddingHorizontal: space.xs,
    },
    // `textMuted` — `textFaint` 는 선 토큰이라 글자로는 AA 아래다 (리뷰 M3). 버그 신고에 옮겨 적히는 줄이다.
    version: {
      fontSize: font.meta,
      color: color.textMuted,
      textAlign: 'center',
    },
  });
