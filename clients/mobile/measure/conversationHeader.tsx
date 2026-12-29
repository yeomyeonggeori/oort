import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {Screen} from '../src/design/atoms';
import {useStyles} from '../src/design/theme';
import {font, SAFE_GUTTER, space, type Palette} from '../src/design/tokens';
import {ConversationHeader, type HuddleJoined, type HuddleLink, type HuddleSlot} from '../src/features/conversation/ConversationHeader';

// =============================================================================
// 대화 머리 가운데 알약의 캡처 표면 (#4319). 배송되는 `ConversationHeader` 를 그 자리 그대로 세운다 — 알약은 `onOpenInfo` 가 있을 때만 단추다.
//
//   -momoMeasure CONVHEADER-<이름>   (라이트: LIGHT-CONVHEADER-<이름>)
//
//   dm                 사람 DM(박서연, 자리 비움) — 얼굴 + 상태 점 + 이름 + 상태 낱말(「자리 비움」) 한 줄
//   dm-agent           에이전트 DM(달무리 도우미, 응답함) — 둥근 사각 얼굴 + 점 + 상태 낱말
//   channel            공개 채널(# 디자인) — `#` + 이름 + 짧은 멤버 수(「6명」)
//   channel-long-name  아주 긴 채널 이름 — 이름이 줄어 말줄임, 멤버 수는 그대로(SE 에서 찍는다)
//   dm-long-name       긴 DM 이름 — 보조 글(상태 낱말)이 이름 바닥(다섯 글자)을 지키려고 통째로 숨는다(SE 에서 찍는다)
//
// 허들 묶음 · 칩 (#6423, 시안 19 U9) — 통화 상태가 아직 없어(#2768) 값을 이 표면이 직접 넣는다:
//
//   huddle-off              서버에 허들이 꺼져 있다 — 묶음은 찾기 · ⋮ 둘(U9-1)
//   huddle-idle             허들이 열려 있지 않다 — 묶음 셋(허들 · 찾기 · ⋮)
//   huddle-refreshing       허들 없는 대화를 다시 확인 중 — 같은 자리 · 같은 모양 · 누름만 막기(#6545)
//   huddle-open[-many]      열렸지만 안 들어감 — 헤드폰 칸이 초록 바탕 + 작은 수(U9-2). `-many` 는 두 자리 수
//   huddle-idle-dm          칸 셋 + 긴 DM 이름 — 좁은 폭과 큰 글자에서 얼굴이 비키고 이름 다섯 글자가 남는지(#8126)
//   huddle-joined[-speaking|-muted|-connecting|-reconnecting|-listen]   참가 중 — 칩(U9-3 ~ U9-5)
//   huddle-joined-long      참가 중 + 긴 채널 이름 — 이름 알약이 왼쪽으로 비킨다(U9-6)
//   agents-<수>[-channel][-joined|-muted]   대표 얼굴과 수 (#8126, ADR-0217 증보 4). 수가 0이면 ＋. `-joined` · `-muted` 는 허들 칩과 함께 선다
//   huddle-demo[-auto]      눌러 보는 장면: 헤드폰 칸을 누르면 참가(움직임), 칩을 길게 눌러 나가기 → 묶음으로 돌아간다. `-auto` 는 1.5초에 참가 · 5초에 나간다
//
// 알약이 가운데에 서는지(양쪽 칸이 같은 폭)와 머리 높이가 안 움직이는지가 사진으로 볼 것이다. 아래는 유리 띠가 비칠 가상의 대화 줄이다.
// 모든 이름은 가상 인물이다(이도현·박서연·최민수, 에이전트 달무리 도우미, 회사 달무리 스튜디오).
// =============================================================================

const WS = '00000000-0000-7000-8000-000000004b00';
const SELF_ID = '00000000-0000-7000-8000-000000004b01';
const SEOYEON_ID = '00000000-0000-7000-8000-000000004b02';
const HELPER_ID = '00000000-0000-7000-8000-000000004b03';
const LONG_ID = '00000000-0000-7000-8000-000000004b04';

function person(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    role: 'member',
    channelCount: 2,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const LONG_NAME = '달무리 스튜디오 디자인팀 도우미';

const DIRECTORY = makeDirectory([
  person({id: SELF_ID, displayName: '이도현', handle: 'dohyun', role: 'owner'}),
  person({id: SEOYEON_ID, displayName: '박서연', handle: 'seoyeon', presenceStatus: 'away'}),
  person({id: HELPER_ID, kind: 'agent', displayName: '달무리 도우미', handle: 'dalmuri-helper'}),
  person({id: LONG_ID, kind: 'agent', displayName: LONG_NAME, handle: 'dalmuri-design-helper'}),
]);

const noop = () => {};

// 대화 화면과 같다: 머리 띠가 안전 영역 윗부분을 직접 덮는다(`ConversationScreen` 의 `screen.paddingTop: 0`).
const NO_TOP = {paddingTop: 0} as const;

const LINES = [
  '오늘 배포 끝나면 알려 주세요.',
  '네, 서버를 먼저 올리고 앱은 그다음에 올릴게요.',
  '끝나면 여기에 남길게요.',
];

function Frame({children}: {children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Screen style={NO_TOP}>
      {children}
      <View style={styles.body}>
        {LINES.map(line => (
          <Text key={line} style={styles.line}>
            {line}
          </Text>
        ))}
      </View>
    </Screen>
  );
}

const JOINED: HuddleJoined = {
  state: 'joined',
  count: 4,
  speaking: false,
  micOff: false,
  link: 'connected',
  label: '허들, 4명, 마이크 켜짐. 통화 화면 열기',
  onOpen: noop,
  menu: {
    title: '허들',
    closeLabel: '허들 메뉴 닫기',
    muteLabel: '마이크 끄기',
    leaveLabel: '나가기',
    onToggleMute: noop,
    onLeave: noop,
  },
};

const AGENTS = Array.from({length: 12}, (_, i) =>
  person({id: `${WS.slice(0, -2)}${(0x10 + i).toString(16)}`, kind: 'agent', displayName: '달무리 도우미', handle: `helper-${i}`}),
);

const AGENTS_DIRECTORY = makeDirectory([...DIRECTORY.members, ...AGENTS]);

function AgentsScene({which}: {which: string}): React.JSX.Element {
  const agents = AGENTS.slice(0, Number(which.split('-')[1]));
  const channel = which.includes('channel');
  const title = channel ? '디자인' : '박서연';
  const joined: HuddleJoined = which.includes('muted')
    ? {...JOINED, count: 12, link: 'connected', micOff: true, speaking: false}
    : {...JOINED, count: 12};
  return (
    <Frame>
      <ConversationHeader
        title={title}
        memberCount="12명"
        kind={channel ? 'public' : 'dm'}
        peerId={channel ? undefined : SEOYEON_ID}
        peerStatusTone={channel ? undefined : 'warn'}
        peerStatusLabel={channel ? undefined : '자리 비움'}
        directory={AGENTS_DIRECTORY}
        onBack={noop}
        onOpenMenu={noop}
        onOpenSearch={noop}
        onOpenInfo={noop}
        agents={agents.length > 0 ? {agents, spoken: title} : undefined}
        onOpenAgents={noop}
        onAddAgent={noop}
        railStatus="connected"
        huddle={/joined|muted/.test(which) ? joined : undefined}
      />
    </Frame>
  );
}

function HuddleScene({which}: {which: string}): React.JSX.Element {
  const kind = which.replace(/^huddle-?/, '');
  const [demoJoined, setDemoJoined] = React.useState(false);
  // `-auto`: 손 없이 캡처하려고 1.5초에 참가하고 5초에 나간다(영상으로 중간 프레임을 뽑는다).
  React.useEffect(() => {
    if (!kind.includes('auto')) return undefined;
    const join = setTimeout(() => setDemoJoined(true), 1500);
    const leave = setTimeout(() => setDemoJoined(false), 5000);
    return () => {
      clearTimeout(join);
      clearTimeout(leave);
    };
  }, [kind]);
  let huddle: HuddleSlot | undefined;
  let title = '디자인';
  if (kind === 'off') huddle = undefined;
  else if (kind === 'idle') huddle = {state: 'idle', label: '허들 시작', onPress: noop};
  else if (kind === 'refreshing') {
    huddle = {state: 'idle', label: '허들 다시 확인 중', busy: true, disabled: true, onPress: noop};
  }
  else if (kind === 'idle-dm') huddle = {state: 'idle', label: '허들 시작', onPress: noop};
  else if (kind === 'open') huddle = {state: 'open', label: '허들 참가', value: '3명 통화 중', onPress: noop, count: 3};
  else if (kind === 'open-many') huddle = {state: 'open', label: '허들 참가', value: '12명 통화 중', onPress: noop, count: 12};
  else if (kind.startsWith('demo')) {
    huddle = demoJoined
      ? {
          ...JOINED,
          menu: {...JOINED.menu, onLeave: () => setDemoJoined(false)},
        }
      : {state: 'open', label: '허들 참가', value: '3명 통화 중', onPress: () => setDemoJoined(true), count: 3};
  } else {
    const link: HuddleLink = kind.includes('reconnecting')
      ? 'reconnecting'
      : kind.includes('connecting')
        ? 'connecting'
        : kind.includes('listen')
          ? 'listenOnly'
          : 'connected';
    const micOff = kind.includes('muted');
    huddle =
      link === 'connecting' || link === 'listenOnly'
        ? {...JOINED, link, micOff, speaking: false}
        : micOff
          ? {...JOINED, link, micOff: true, speaking: false}
          : {...JOINED, link, micOff: false, speaking: kind.includes('speaking')};
    if (kind.includes('long')) title = 'agent-lab-platform-engineering-oncall';
  }
  const dm = kind === 'idle-dm';
  return (
    <Frame>
      <ConversationHeader
        title={dm ? LONG_NAME : title}
        memberCount="6명"
        kind={dm ? 'dm' : 'public'}
        peerId={dm ? LONG_ID : undefined}
        peerStatusTone={dm ? 'ok' : undefined}
        peerStatusLabel={dm ? '응답함' : undefined}
        directory={DIRECTORY}
        onBack={noop}
        onOpenMenu={noop}
        onOpenSearch={noop}
        onOpenInfo={noop}
        railStatus="connected"
        huddle={huddle}
      />
    </Frame>
  );
}

export function ConversationHeaderSurface({which}: {which: string}): React.JSX.Element {
  if (which.startsWith('agents-')) return <AgentsScene which={which} />;
  if (which.startsWith('huddle')) return <HuddleScene which={which} />;
  switch (which) {
    case 'dm-agent':
      return (
        <Frame>
          <ConversationHeader
            title="달무리 도우미"
            kind="dm"
            peerId={HELPER_ID}
            peerStatusTone="ok"
            peerStatusLabel="응답함 3분 전"
            directory={DIRECTORY}
            onBack={noop}
            onOpenMenu={noop}
            onOpenInfo={noop}
            railStatus="connected"
          />
        </Frame>
      );
    case 'channel':
      return (
        <Frame>
          <ConversationHeader
            title="디자인"
            memberCount="6명"
            kind="public"
            directory={DIRECTORY}
            onBack={noop}
            onOpenMenu={noop}
            onOpenInfo={noop}
            railStatus="connected"
          />
        </Frame>
      );
    case 'channel-long-name':
      return (
        <Frame>
          <ConversationHeader
            title="agent-lab-platform-engineering-oncall"
            memberCount="6명"
            kind="public"
            directory={DIRECTORY}
            onBack={noop}
            onOpenMenu={noop}
            onOpenInfo={noop}
            railStatus="connected"
          />
        </Frame>
      );
    case 'dm-long-name':
      return (
        <Frame>
          <ConversationHeader
            title={LONG_NAME}
            kind="dm"
            peerId={LONG_ID}
            peerStatusTone="ok"
            peerStatusLabel="응답함 3분 전"
            directory={DIRECTORY}
            onBack={noop}
            onOpenMenu={noop}
            onOpenInfo={noop}
            railStatus="connected"
          />
        </Frame>
      );
    default:
      return (
        <Frame>
          <ConversationHeader
            title="박서연"
            kind="dm"
            peerId={SEOYEON_ID}
            peerStatusTone="warn"
            peerStatusLabel="자리 비움"
            directory={DIRECTORY}
            onBack={noop}
            onOpenMenu={noop}
            onOpenInfo={noop}
            railStatus="connected"
          />
        </Frame>
      );
  }
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {paddingHorizontal: SAFE_GUTTER, paddingTop: space.lg, gap: space.md},
    line: {fontSize: font.body, color: color.text},
  });
