import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {ApiError, type Huddle, type JoinedHuddle, type RosterMember} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {BAR_CONTROL_MAX_SCALE, Screen, ScreenHeader} from '../src/design/atoms';
import {useStyles} from '../src/design/theme';
import {font, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../src/design/tokens';
import {
  TopBandInsetProvider,
  TopBandSpacer,
  TopBandSurfaceScope,
  useReportHeaderHeight,
  useReportHeaderHeightValue,
} from '../src/design/topBandInset';
import {CONV} from '../src/features/conversation/convDesign';
import {BAND} from '../src/features/huddle/HuddleBand';
import {HuddleHost, huddleBandClearance, huddleTopHostShown} from '../src/features/huddle/HuddleHost';
import {HuddlePreviewLine} from '../src/features/huddle/HuddlePreviewLine';
import {HuddleRecordRow} from '../src/features/huddle/HuddleRecordRow';
import {
  HuddleCallProvider,
  useHuddleCall,
  type HuddleCallApi,
} from '../src/features/huddle/huddleCallSession';
import {confirmAndStartOrJoin} from '../src/features/huddle/huddleSwitch';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {HOME} from '../src/screens/SidebarScreen';
import {createFakeHuddleRuntime, type FakeHuddleRuntime} from './huddleFakeRuntime';

// =============================================================================
// 폰 허들 화면의 캡처 표면 (#2768 1단계, 시안 19 U2 · U4 · U8 · U9-6). 실제 부품이 **가짜 통화 런타임 + 가짜 REST** 위에서 선다.
//
//   xcrun simctl launch <UDID> app.momo.ios --args -momoMeasure HUDDLE-<장면>     (라이트: LIGHT-HUDDLE-<장면>)
//
//   band            U4 ① 다른 대화 위의 통화 띠(4명) — 머리 아래 비켜 서기
//   band-alone      U8 혼자 있어요
//   band-home       H1 띠가 선 홈 화면(홈 머리 높이 기준)
//   band-inbox      H1 띠가 선 받은함 화면(ScreenHeader 높이 기준)
//   connecting      U8 · M4 연결 중(「# 채널 · 연결 중」 + 「취소」)
//   reconnecting    U8 다시 연결하는 중(15초)
//   listen          U8 듣기만 해요(마이크 허용)
//   lost            U8 연결이 끊겼어요(다시 참가)
//   mic-fail-band   B1 · H-1 띠 위에서 마이크 켜기 실패 안내(띠 아래 흐름 + 첫 줄 비켜 서기)
//   mic-fail-call   B1 통화 화면 안에서 마이크 켜기 실패 안내(단추 줄 위)
//   notice-noband   H-1 띠 없이 알림만 서는 화면(다른 대화에서 가득 참 알림 + 첫 줄 비켜 서기)
//   card-switch     H2 다른 채널 통화 중 카드 「참가」의 「옮길까요?」 확인
//   call            U4 ② · M1 통화 화면(얼굴 격자 3열 · 말하는 중 · 마이크 꺼짐 · 내 소리 · 단추 넷)
//   call-sound      U4 소리 나갈 곳 시트
//   record          U2 · M2 · M3 대화 안 카드(통화 중 · 가득 찼어요 잠금 · 참가 중) · 끝난 한 줄(헤드폰 + 얼굴)
//   home            U2 홈 목록의 「통화 중 · 참가자 이름」
//   long-band       긴 채널 이름 통화 띠
//   long-call       긴 채널 · 참가자 이름 통화 화면
//   long-record     긴 시작자 이름 대화 안 카드
//   en-band         영어 통화 띠
//   en-connecting   영어 연결 중 띠
//   en-call         영어 통화 화면
//   en-record       영어 대화 안 카드 · 끝난 한 줄
//
// 이름 · 대화는 시안의 지어낸 예시를 옮기지 않고 중립 이름을 쓴다. 이 표면은 서버도 통화 서버도 없다.
// =============================================================================

const WS = 'measure-ws';
const CH_A = 'cccccccc-0000-4000-8000-00000000000a';
const CH_B = 'cccccccc-0000-4000-8000-00000000000b';
const HUDDLE_ID = 'hhhhhhhh-0000-4000-8000-000000000001';
const HUDDLE_B_ID = 'hhhhhhhh-0000-4000-8000-000000000002';

const MEMBERS = Array.from({length: 15}, (_, index) => ({
  id: `aaaaaaaa-0000-4000-8000-0000000000${String(index + 1).padStart(2, '0')}`,
  name: `참가자${index + 1}`,
}));
const EN_MEMBERS = MEMBERS.map((member, index) => ({
  id: member.id,
  name: `Member ${index + 1}`,
}));
const LONG_MEMBERS = MEMBERS.map((member, index) => ({
  id: member.id,
  name:
    index === 0
      ? '아주긴이름의참가자첫번째사람'
      : index === 1
        ? '아주긴이름의참가자두번째사람'
        : `긴이름참가자${index + 1}`,
}));
const ME = MEMBERS[0]!.id;

function roster(id: string, displayName: string): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName,
    handle: displayName,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as RosterMember;
}

const DIRECTORY = makeDirectory(MEMBERS.map(member => roster(member.id, member.name)));
const EN_DIRECTORY = makeDirectory(EN_MEMBERS.map(member => roster(member.id, member.name)));
const LONG_DIRECTORY = makeDirectory(LONG_MEMBERS.map(member => roster(member.id, member.name)));

const TITLES: Record<string, string> = {[CH_A]: '# 채널가', [CH_B]: '# 채널나'};
const EN_TITLES: Record<string, string> = {[CH_A]: '# channel-a', [CH_B]: '# channel-b'};
const LONG_TITLES: Record<string, string> = {
  [CH_A]: '# 아주긴이름의디자인시스템검수채널모음',
  [CH_B]: '# 아주긴이름의다른채널화면확인',
};

const createEnglishLocale = () =>
  createMobileLocaleController({
    port: {
      readPreference: () => 'en-US',
      writePreference: () => {},
      readDevice: () => ({languages: ['en-US'], timeZone: 'Asia/Seoul'}),
    },
  });

function makeHuddle(
  channelId: string,
  count: number,
  members: readonly {id: string; name: string}[] = MEMBERS,
  id: string = HUDDLE_ID,
): Huddle {
  return {
    id,
    workspaceId: WS,
    channelId,
    startedBy: ME,
    startedAtMs: Date.now() - 754_000,
    participants: members
      .slice(0, count)
      .map((member, index) => ({memberId: member.id, displayName: member.name, joinedAtMs: index})),
  };
}

function api(
  count: number,
  members: readonly {id: string; name: string}[] = MEMBERS,
  options?: {joinFull?: boolean},
): HuddleCallApi {
  return {
    fetchActiveHuddle: async (_ws, channelId) =>
      makeHuddle(channelId, count, members, channelId === CH_B ? HUDDLE_B_ID : HUDDLE_ID),
    startHuddle: async (_ws, channelId) =>
      makeHuddle(channelId, count, members, channelId === CH_B ? HUDDLE_B_ID : HUDDLE_ID),
    joinHuddle: async (): Promise<JoinedHuddle> => {
      if (options?.joinFull) throw new ApiError(409, 'full', 'huddle_full');
      return {
        huddle: makeHuddle(CH_A, count, members),
        livekitUrl: 'wss://call.invalid',
        token: 'measure',
        expiresAtMs: Date.now() + 600_000,
        ttlSeconds: 600,
      };
    },
    leaveHuddle: async () => ({huddle: makeHuddle(CH_A, 1, members), ended: false}),
  };
}

/** 대화 머리 + 띠 비켜 서기 + 목록 줄 바탕. */
function ConvBackdrop({
  headTitle,
  rowPrefix,
  rowBody,
}: {
  headTitle: string;
  rowPrefix: string;
  rowBody: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  useReportHeaderHeightValue(CONV.headHeight);
  return (
    <View style={styles.backdrop}>
      <View style={[styles.head, {paddingTop: insets.top, height: insets.top + CONV.headHeight}]}>
        <Text numberOfLines={1} style={styles.headText}>
          {headTitle}
        </Text>
      </View>
      <TopBandSpacer />
      {[1, 2, 3, 4, 5, 6].map(row => (
        <View key={row} style={styles.row}>
          <Text style={styles.rowTitle}>{`${rowPrefix}${row}`}</Text>
          <Text style={styles.rowBody}>{rowBody}</Text>
        </View>
      ))}
    </View>
  );
}

/** 홈 머리(`HOME` 치수 그대로) + 띠 비켜 서기 + 목록 줄 바탕. */
function HomeBandBackdrop(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const onTopLayout = useReportHeaderHeight(HOME.topPadTop + HOME.logo);
  return (
    <Screen>
      <View style={styles.homeTop} onLayout={onTopLayout}>
        <View style={styles.homeLogo}>
          <Text style={styles.homeLogoGlyph}>O</Text>
        </View>
        <Text
          accessibilityRole="header"
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={styles.homeTitle}>
          작업공간
        </Text>
        <View style={styles.homeAvatar}>
          <Text style={styles.homeAvatarGlyph}>참</Text>
        </View>
      </View>
      <TopBandSpacer />
      {['채널가', '채널나', '채널다', '채널라', '채널마'].map((name, index) => (
        <View key={name} style={styles.row}>
          <Text style={styles.rowTitle}>{`# ${name}`}</Text>
          <Text style={styles.rowBody}>{`최근 대화 미리보기 ${index + 1}`}</Text>
        </View>
      ))}
    </Screen>
  );
}

/** 받은함 머리(실제 `ScreenHeader`가 자기 높이를 측정하고 띠 스페이서를 둠) + 목록 줄 바탕. */
function InboxBandBackdrop(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <Screen>
      <ScreenHeader title={formatMessage('inbox.route.title')} />
      {[1, 2, 3, 4, 5].map(row => (
        <View key={row} style={styles.row}>
          <Text style={styles.rowTitle}>{`알림 항목 ${row}`}</Text>
          <Text style={styles.rowBody}>받은함 첫 줄이 띠 아래에서 시작해요</Text>
        </View>
      ))}
    </Screen>
  );
}

type CallSceneKind =
  | 'band'
  | 'band-alone'
  | 'band-home'
  | 'band-inbox'
  | 'connecting'
  | 'reconnecting'
  | 'listen'
  | 'lost'
  | 'mic-fail-band'
  | 'mic-fail-call'
  | 'notice-noband'
  | 'call'
  | 'call-sound'
  | 'long-band'
  | 'long-call'
  | 'en-band'
  | 'en-connecting'
  | 'en-call';

function Driver({
  scene,
  fake,
  members,
}: {
  scene: CallSceneKind;
  fake: FakeHuddleRuntime;
  members: readonly {id: string; name: string}[];
}): null {
  const call = useHuddleCall();
  const started = useRef(false);
  const callRef = useRef(call);
  callRef.current = call;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const count = scene === 'band-alone' ? 1 : scene === 'notice-noband' ? 15 : 4;
    void callRef.current.startOrJoin(CH_A, makeHuddle(CH_A, count, members)).then(async () => {
      if (scene === 'connecting' || scene === 'en-connecting' || scene === 'notice-noband') return;
      fake.peers([
        {identity: members[0]!.id, speaking: false, micOn: true},
        {identity: members[1]!.id, speaking: true, micOn: true},
        {identity: members[2]!.id, speaking: false, micOn: false},
        {identity: members[3]!.id, speaking: false, micOn: true},
      ]);
      if (scene === 'reconnecting') fake.reconnecting();
      if (scene === 'lost') fake.drop();
      if (
        scene === 'call' ||
        scene === 'call-sound' ||
        scene === 'mic-fail-call' ||
        scene === 'long-call' ||
        scene === 'en-call'
      ) {
        callRef.current.setCallOpen(true);
      }
      if (scene === 'mic-fail-band' || scene === 'mic-fail-call') {
        await callRef.current.toggleMicrophone();
      }
    });
    const timer = setInterval(
      () => fake.level(0.35 + 0.3 * Math.abs(Math.sin(Date.now() / 300))),
      100,
    );
    return () => clearInterval(timer);
  }, [fake, members, scene]);
  return null;
}

function CallSceneInner({
  scene,
  directory,
  titles,
}: {
  scene: CallSceneKind;
  directory: typeof DIRECTORY;
  titles: Record<string, string>;
}): React.JSX.Element {
  const huddle = useHuddleCall();
  const [headerHeight, setHeaderHeight] = useState<number>(CONV.headHeight);
  const [bandHeight, setBandHeight] = useState<number>(BAND.height);
  const onHeaderHeight = useCallback((_id: string, height: number) => {
    setHeaderHeight(prev => (prev === height ? prev : height));
  }, []);
  const openChannelId = scene === 'band-home' || scene === 'band-inbox' ? null : CH_B;
  const shown = huddleTopHostShown(huddle, openChannelId);
  const clearance = huddleBandClearance(shown, bandHeight);
  const isEnglish = scene.startsWith('en-');

  return (
    <TopBandInsetProvider
      activeSurface="measure"
      clearance={clearance}
      onHeaderHeight={onHeaderHeight}>
      <TopBandSurfaceScope surfaceId="measure">
        {scene === 'band-home' ? (
          <HomeBandBackdrop />
        ) : scene === 'band-inbox' ? (
          <InboxBandBackdrop />
        ) : (
          <ConvBackdrop
            headTitle={titles[CH_B] ?? '# 채널나'}
            rowPrefix={isEnglish ? 'Member ' : '참가자'}
            rowBody={isEnglish ? 'Message row placeholder' : '대화 내용 자리'}
          />
        )}
      </TopBandSurfaceScope>
      <HuddleHost
        openChannelId={openChannelId}
        selfMemberId={ME}
        directory={directory}
        onOpenChannel={() => {}}
        openSettings={() => {}}
        headerHeight={headerHeight}
        onBandHeightChange={setBandHeight}
        initialSoundOpen={scene === 'call-sound'}
      />
    </TopBandInsetProvider>
  );
}

function CallScene({scene}: {scene: CallSceneKind}): React.JSX.Element {
  const isEnglish = scene.startsWith('en-');
  const isLong = scene.startsWith('long-');
  const members = isEnglish ? EN_MEMBERS : isLong ? LONG_MEMBERS : MEMBERS;
  const directory = isEnglish ? EN_DIRECTORY : isLong ? LONG_DIRECTORY : DIRECTORY;
  const titles = isEnglish ? EN_TITLES : isLong ? LONG_TITLES : TITLES;
  const [fake] = useState(() =>
    createFakeHuddleRuntime({
      autoConnect: scene !== 'connecting' && scene !== 'en-connecting',
      microphonePublished: scene !== 'listen',
      muteError:
        scene === 'mic-fail-band' || scene === 'mic-fail-call'
          ? new Error('microphone_blocked')
          : undefined,
    }),
  );
  const content = (
    <HuddleCallProvider
      workspaceId={WS}
      runtime={fake.runtime}
      api={api(
        scene === 'band-alone' ? 1 : scene === 'notice-noband' ? 15 : 4,
        members,
        {joinFull: scene === 'notice-noband'},
      )}
      channelTitle={id => titles[id] ?? ''}>
      <Driver scene={scene} fake={fake} members={members} />
      <CallSceneInner scene={scene} directory={directory} titles={titles} />
    </HuddleCallProvider>
  );
  return isEnglish ? (
    <MobileLocaleProvider createController={createEnglishLocale}>{content}</MobileLocaleProvider>
  ) : (
    content
  );
}

/** H2: 다른 채널(# 채널가) 통화 중 # 채널나 카드의 「참가」를 눌러 「옮길까요?」 경고창이 뜬 장면. */
function CardSwitchDriver(): null {
  const huddle = useHuddleCall();
  const formatMessage = useFormatMessage();
  const started = useRef(false);
  const asked = useRef(false);
  const huddleRef = useRef(huddle);
  huddleRef.current = huddle;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void huddleRef.current.startOrJoin(CH_A, makeHuddle(CH_A, 3));
  }, []);
  // 카드를 누르는 사람은 「# 채널가 통화 중」이 그려진 화면을 보고 누른다. 그래서 통화 상태가 다시 그려진 뒤에
  // 실제 카드 참가와 같은 공용 확인 함수를 부른다(`startOrJoin`이 끝난 직후에는 아직 앞 그림의 값이라 묻지 않고 지나간다).
  const inA = huddle.call !== null && huddle.call.channelId === CH_A;
  useEffect(() => {
    if (!inA || asked.current) return;
    asked.current = true;
    void confirmAndStartOrJoin({
      huddle: huddleRef.current,
      channelId: CH_B,
      active: makeHuddle(CH_B, 3, MEMBERS, HUDDLE_B_ID),
      formatMessage,
    });
  }, [inA, formatMessage]);
  return null;
}

function CardSwitchInner({
  liveB,
}: {
  liveB: NonNullable<ReturnType<typeof huddleRecordOf>>;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const huddle = useHuddleCall();
  const [bandHeight, setBandHeight] = useState<number>(BAND.height);
  const shown = huddleTopHostShown(huddle, CH_B);
  const clearance = huddleBandClearance(shown, bandHeight);
  return (
    <TopBandInsetProvider activeSurface="switch" clearance={clearance} onHeaderHeight={() => {}}>
      <TopBandSurfaceScope surfaceId="switch">
        <View style={styles.backdrop}>
          <View style={[styles.head, {paddingTop: insets.top, height: insets.top + CONV.headHeight}]}>
            <Text style={styles.headText}># 채널나</Text>
          </View>
          <TopBandSpacer />
          <HuddleRecordRow record={liveB} channelId={CH_B} directory={DIRECTORY} />
        </View>
      </TopBandSurfaceScope>
      <HuddleHost
        openChannelId={CH_B}
        selfMemberId={ME}
        directory={DIRECTORY}
        onOpenChannel={() => {}}
        openSettings={() => {}}
        headerHeight={CONV.headHeight}
        onBandHeightChange={setBandHeight}
      />
    </TopBandInsetProvider>
  );
}

function CardSwitchScene(): React.JSX.Element {
  const [fake] = useState(() => createFakeHuddleRuntime());
  const liveB = huddleRecordOf({
    type: 'system',
    state: 'sent',
    props: {
      ...RECORD_BASE,
      huddle_id: HUDDLE_B_ID,
      state: 'live',
      ended_at: null,
      duration_s: null,
      participant_count: 3,
    },
  })!;

  return (
    <HuddleCallProvider
      workspaceId={WS}
      runtime={fake.runtime}
      api={api(3)}
      channelTitle={id => TITLES[id] ?? ''}>
      <CardSwitchDriver />
      <CardSwitchInner liveB={liveB} />
    </HuddleCallProvider>
  );
}

const RECORD_BASE = {
  kind: 'huddle',
  v: 1,
  huddle_id: HUDDLE_ID,
  started_by: ME,
  started_at: new Date(Date.now() - 754_000).toISOString(),
  participant_ids: MEMBERS.slice(0, 3).map(member => member.id),
};

function JoinedRecordDriver({members}: {members: readonly {id: string; name: string}[]}): null {
  const huddle = useHuddleCall();
  const started = useRef(false);
  const huddleRef = useRef(huddle);
  huddleRef.current = huddle;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void huddleRef.current.startOrJoin(CH_A, makeHuddle(CH_A, 3, members));
  }, [members]);
  return null;
}

function RecordScene({mode = 'ko'}: {mode?: 'ko' | 'en' | 'long'}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const members = mode === 'en' ? EN_MEMBERS : mode === 'long' ? LONG_MEMBERS : MEMBERS;
  const directory = mode === 'en' ? EN_DIRECTORY : mode === 'long' ? LONG_DIRECTORY : DIRECTORY;
  const titles = mode === 'en' ? EN_TITLES : mode === 'long' ? LONG_TITLES : TITLES;
  const [fakeJoin] = useState(() => createFakeHuddleRuntime());
  const [fakeFull] = useState(() => createFakeHuddleRuntime());
  const [fakeJoined] = useState(() => createFakeHuddleRuntime());
  const live = huddleRecordOf({
    type: 'system',
    state: 'sent',
    props: {...RECORD_BASE, state: 'live', ended_at: null, duration_s: null, participant_count: 3},
  })!;
  const ended = huddleRecordOf({
    type: 'system',
    state: 'sent',
    props: {
      ...RECORD_BASE,
      state: 'ended',
      ended_at: new Date().toISOString(),
      duration_s: 1920,
      participant_count: 4,
    },
  })!;
  const body = (
    <ScrollView style={styles.backdrop} contentContainerStyle={styles.recordStack}>
      <HuddleCallProvider
        workspaceId={WS}
        runtime={fakeJoin.runtime}
        api={api(3, members)}
        channelTitle={id => titles[id] ?? ''}>
        <HuddleRecordRow record={live} channelId={CH_A} directory={directory} />
      </HuddleCallProvider>
      <HuddleCallProvider
        workspaceId={WS}
        runtime={fakeFull.runtime}
        api={api(15, members)}
        channelTitle={id => titles[id] ?? ''}>
        <HuddleRecordRow record={live} channelId={CH_A} directory={directory} />
      </HuddleCallProvider>
      <HuddleCallProvider
        workspaceId={WS}
        runtime={fakeJoined.runtime}
        api={api(3, members)}
        channelTitle={id => titles[id] ?? ''}>
        <JoinedRecordDriver members={members} />
        <HuddleRecordRow record={live} channelId={CH_A} directory={directory} />
      </HuddleCallProvider>
      <HuddleRecordRow record={ended} channelId={CH_A} directory={directory} />
    </ScrollView>
  );
  return mode === 'en' ? (
    <MobileLocaleProvider createController={createEnglishLocale}>{body}</MobileLocaleProvider>
  ) : (
    body
  );
}

function HomeScene(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.backdrop}>
      <View style={styles.recordStack}>
        <View style={styles.row}>
          <Text style={styles.rowTitle}>채널가</Text>
          <HuddlePreviewLine
            summary={{count: 3, names: MEMBERS.slice(0, 3).map(member => member.name)}}
          />
        </View>
        <View style={styles.row}>
          <Text style={styles.rowTitle}>채널나</Text>
          <Text style={styles.rowBody}>미리보기 줄 자리</Text>
        </View>
      </View>
    </View>
  );
}

const CALL_SCENES: readonly CallSceneKind[] = [
  'band',
  'band-alone',
  'band-home',
  'band-inbox',
  'connecting',
  'reconnecting',
  'listen',
  'lost',
  'mic-fail-band',
  'mic-fail-call',
  'notice-noband',
  'call',
  'call-sound',
  'long-band',
  'long-call',
  'en-band',
  'en-connecting',
  'en-call',
];

export function HuddleSurface({which}: {which: string}): React.JSX.Element {
  if (which === 'record') return <RecordScene mode="ko" />;
  if (which === 'en-record') return <RecordScene mode="en" />;
  if (which === 'long-record') return <RecordScene mode="long" />;
  if (which === 'home') return <HomeScene />;
  if (which === 'card-switch') return <CardSwitchScene />;
  const scene = CALL_SCENES.find(candidate => candidate === which);
  return <CallScene scene={scene ?? 'band'} />;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    backdrop: {flex: 1, backgroundColor: color.bg},
    head: {justifyContent: 'flex-end', paddingHorizontal: space.lg, paddingBottom: space.md},
    headText: {fontSize: font.body, fontWeight: '600', color: color.text},
    homeTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: HOME.topGap,
      paddingTop: HOME.topPadTop,
      paddingHorizontal: HOME.topPadX,
    },
    homeLogo: {
      width: HOME.logo,
      height: HOME.logo,
      borderRadius: radius.pill,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    homeLogoGlyph: {fontSize: font.heading, fontWeight: '700', color: color.text},
    homeTitle: {
      flex: 1,
      fontSize: font.display,
      lineHeight: HOME.largeTitleLine,
      fontWeight: '700',
      color: color.text,
    },
    homeAvatar: {
      width: HOME.selfFace,
      height: HOME.selfFace,
      borderRadius: radius.pill,
      backgroundColor: color.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    homeAvatarGlyph: {fontSize: font.label, fontWeight: '600', color: color.text},
    row: {paddingHorizontal: SAFE_GUTTER, paddingVertical: space.md, gap: space.xs, minHeight: TOUCH_TARGET},
    rowTitle: {fontSize: font.body, fontWeight: '600', color: color.text},
    rowBody: {fontSize: font.meta, color: color.textMuted},
    recordStack: {paddingTop: space.xl * 3, paddingBottom: space.xl, gap: space.sm},
  });
