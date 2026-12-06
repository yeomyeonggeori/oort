import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Huddle, JoinedHuddle, RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {useStyles} from '../src/design/theme';
import {font, space, type Palette} from '../src/design/tokens';
import {CONV} from '../src/features/conversation/convDesign';
import {HuddleHost} from '../src/features/huddle/HuddleHost';
import {HuddlePreviewLine} from '../src/features/huddle/HuddlePreviewLine';
import {HuddleRecordRow} from '../src/features/huddle/HuddleRecordRow';
import {
  HuddleCallProvider,
  useHuddleCall,
  type HuddleCallApi,
} from '../src/features/huddle/huddleCallSession';
import {createFakeHuddleRuntime, type FakeHuddleRuntime} from './huddleFakeRuntime';

// =============================================================================
// 폰 허들 화면의 캡처 표면 (#2768 1단계, 시안 19 U2 · U4 · U8). 실제 부품이 **가짜 통화 런타임 + 가짜 REST** 위에서 선다.
//
//   xcrun simctl launch <UDID> app.momo.ios --args -momoMeasure HUDDLE-<장면>     (라이트: LIGHT-HUDDLE-<장면>)
//
//   band          U4 ① 다른 대화 위의 통화 띠(4명) — 머리 줄 바로 아래
//   band-alone    U8 혼자 있어요
//   connecting    U8 연결 중(취소)
//   reconnecting  U8 다시 연결하는 중(15초)
//   listen        U8 듣기만 해요(마이크 허용)
//   lost          U8 연결이 끊겼어요(다시 참가)
//   call          U4 ② 통화 화면(얼굴 격자 3열 · 말하는 중 · 마이크 꺼짐 · 내 소리 · 단추 넷)
//   call-sound    U4 소리 나갈 곳 시트
//   record        U2 대화 안 카드(통화 중) · 끝난 한 줄 · U8-5 가득 찼어요
//   home          U2 홈 목록의 「통화 중 · 참가자 이름」
//
// 이름 · 대화는 시안의 지어낸 예시를 옮기지 않고 중립 이름을 쓴다. 이 표면은 서버도 통화 서버도 없다.
// =============================================================================

const WS = 'measure-ws';
const CH_A = 'cccccccc-0000-4000-8000-00000000000a';
const CH_B = 'cccccccc-0000-4000-8000-00000000000b';
const HUDDLE_ID = 'hhhhhhhh-0000-4000-8000-000000000001';
const MEMBERS = Array.from({length: 15}, (_, index) => ({
  id: `aaaaaaaa-0000-4000-8000-0000000000${String(index + 1).padStart(2, '0')}`,
  name: `참가자${index + 1}`,
}));
const ME = MEMBERS[0]!.id;

function roster(id: string, displayName: string): RosterMember {
  return {id, workspaceId: WS, kind: 'human', status: 'active', displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember;
}
const DIRECTORY = makeDirectory(MEMBERS.map(member => roster(member.id, member.name)));

function huddle(channelId: string, count: number): Huddle {
  return {
    id: HUDDLE_ID,
    workspaceId: WS,
    channelId,
    startedBy: ME,
    startedAtMs: Date.now() - 754_000,
    participants: MEMBERS.slice(0, count).map((member, index) => ({memberId: member.id, displayName: member.name, joinedAtMs: index})),
  };
}

function api(count: number): HuddleCallApi {
  return {
    fetchActiveHuddle: async (_ws, channelId) => huddle(channelId, count),
    startHuddle: async (_ws, channelId) => huddle(channelId, count),
    joinHuddle: async (): Promise<JoinedHuddle> => ({huddle: huddle(CH_A, count), livekitUrl: 'wss://call.invalid', token: 'measure', expiresAtMs: Date.now() + 600_000, ttlSeconds: 600}),
    leaveHuddle: async () => ({huddle: huddle(CH_A, 1), ended: false}),
  };
}

const TITLES: Record<string, string> = {[CH_A]: '# 채널가', [CH_B]: '# 채널나'};

/** 머리 줄 자리와 목록 줄 몇 개를 흉내 낸 바탕. 띠는 진짜 `HuddleHost`가 그 위에 뜬다. */
function Backdrop(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  return (
    <View style={styles.backdrop}>
      <View style={[styles.head, {paddingTop: insets.top, height: insets.top + CONV.headHeight}]}>
        <Text style={styles.headText}># 채널나</Text>
      </View>
      {[1, 2, 3, 4, 5, 6].map(row => (
        <View key={row} style={styles.row}>
          <Text style={styles.rowTitle}>{`참가자${row}`}</Text>
          <Text style={styles.rowBody}>대화 내용 자리</Text>
        </View>
      ))}
    </View>
  );
}

type Scene = 'band' | 'band-alone' | 'connecting' | 'reconnecting' | 'listen' | 'lost' | 'call' | 'call-sound';

function Driver({scene, fake}: {scene: Scene; fake: FakeHuddleRuntime}): null {
  const call = useHuddleCall();
  const started = useRef(false);
  const callRef = useRef(call);
  callRef.current = call;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const count = scene === 'band-alone' ? 1 : 4;
    void callRef.current.startOrJoin(CH_A, huddle(CH_A, count)).then(() => {
      if (scene === 'connecting') return;
      fake.peers([
        {identity: MEMBERS[0]!.id, speaking: false, micOn: true},
        {identity: MEMBERS[1]!.id, speaking: true, micOn: true},
        {identity: MEMBERS[2]!.id, speaking: false, micOn: false},
        {identity: MEMBERS[3]!.id, speaking: false, micOn: true},
      ]);
      if (scene === 'reconnecting') fake.reconnecting();
      if (scene === 'lost') fake.drop();
      if (scene === 'call' || scene === 'call-sound') callRef.current.setCallOpen(true);
    });
    // 「내 소리」 띠가 움직이는 모습.
    const timer = setInterval(() => fake.level(0.35 + 0.3 * Math.abs(Math.sin(Date.now() / 300))), 100);
    return () => clearInterval(timer);
  }, [fake, scene]);
  return null;
}

function CallScene({scene}: {scene: Scene}): React.JSX.Element {
  const [fake] = useState(() =>
    createFakeHuddleRuntime({autoConnect: scene !== 'connecting', microphonePublished: scene !== 'listen'}),
  );
  return (
    <HuddleCallProvider workspaceId={WS} runtime={fake.runtime} api={api(scene === 'band-alone' ? 1 : 4)} channelTitle={id => TITLES[id] ?? ''}>
      <Driver scene={scene} fake={fake} />
      <Backdrop />
      <HuddleHost openChannelId={CH_B} selfMemberId={ME} directory={DIRECTORY} onOpenChannel={() => {}} openSettings={() => {}} initialSoundOpen={scene === 'call-sound'} />
    </HuddleCallProvider>
  );
}

const RECORD_BASE = {kind: 'huddle', v: 1, huddle_id: HUDDLE_ID, started_by: ME, started_at: new Date(Date.now() - 754_000).toISOString(), participant_ids: MEMBERS.slice(0, 3).map(member => member.id)};

function RecordScene(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const fake = useState(() => createFakeHuddleRuntime())[0];
  const live = huddleRecordOf({
    type: 'system',
    state: 'sent',
    props: {...RECORD_BASE, state: 'live', ended_at: null, duration_s: null, participant_count: 3},
  })!;
  const ended = huddleRecordOf({
    type: 'system',
    state: 'sent',
    props: {...RECORD_BASE, state: 'ended', ended_at: new Date().toISOString(), duration_s: 1920, participant_count: 4},
  })!;
  return (
    <View style={styles.backdrop}>
      <View style={styles.recordStack}>
        {[3, 15].map(count => (
          <HuddleCallProvider key={count} workspaceId={WS} runtime={fake.runtime} api={api(count)} channelTitle={id => TITLES[id] ?? ''}>
            <HuddleRecordRow record={live} channelId={CH_A} directory={DIRECTORY} />
          </HuddleCallProvider>
        ))}
        <HuddleRecordRow record={ended} channelId={CH_A} directory={DIRECTORY} />
      </View>
    </View>
  );
}

function HomeScene(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.backdrop}>
      <View style={styles.recordStack}>
        <View style={styles.row}>
          <Text style={styles.rowTitle}>채널가</Text>
          <HuddlePreviewLine summary={{count: 3, names: MEMBERS.slice(0, 3).map(member => member.name)}} />
        </View>
        <View style={styles.row}>
          <Text style={styles.rowTitle}>채널나</Text>
          <Text style={styles.rowBody}>미리보기 줄 자리</Text>
        </View>
      </View>
    </View>
  );
}

export function HuddleSurface({which}: {which: string}): React.JSX.Element {
  if (which === 'record') return <RecordScene />;
  if (which === 'home') return <HomeScene />;
  const scene = (['band', 'band-alone', 'connecting', 'reconnecting', 'listen', 'lost', 'call', 'call-sound'] as const).find(
    candidate => candidate === which,
  );
  return <CallScene scene={scene ?? 'band'} />;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    backdrop: {flex: 1, backgroundColor: color.bg},
    head: {justifyContent: 'flex-end', paddingHorizontal: space.lg, paddingBottom: space.md},
    headText: {fontSize: font.body, fontWeight: '600', color: color.text},
    row: {paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xs},
    rowTitle: {fontSize: font.body, fontWeight: '600', color: color.text},
    rowBody: {fontSize: font.meta, color: color.textMuted},
    recordStack: {paddingTop: space.xl * 3, gap: space.sm},
  });
