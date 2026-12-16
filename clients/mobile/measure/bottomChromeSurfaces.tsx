import React from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {FeedListRow, FeedWell} from '../src/design/feedRowParts';
import {useStyles} from '../src/design/theme';
import {FEED_ROW, font, line, space, type Palette} from '../src/design/tokens';
import {workMenuEntry} from '../src/features/workItems/model';
import {PlusMenu, type PlusMenuItem} from '../src/shell/PlusMenu';
import {
  Canvas,
  ScrollFade,
  ShellBottomBar,
  TabBarClearanceProvider,
  useTabBarClearance,
} from '../src/shell/ShellChrome';
import {SPECIMEN_DIRECTORY} from './feedRowSurfaces';

// =============================================================================
// 하단 크롬 · + 팝오버 캡처 하네스 (#7514 IFS-4, 12-15 확정 시안 P3-A · P3-M1~M2 · P3-S1).
//
// 실제 배송되는 `Canvas` · `TabBarClearanceProvider` · `ScrollFade` · `ShellBottomBar` ·
// `PlusMenu` · `workMenuEntry` 로 두 장면을 세운다:
//   - `bottom-chrome-scroll-end`        스크롤 끝까지 내려도 마지막 줄이 가리지 않음(P3-S1)
//   - `bottom-chrome-menu-work-member`  업무 표시 켬 + 채널 생성 권한 없음(P3-M2, 3항목)
//
// 세 탭(`shell-home` · `shell-inbox` · `shell-search`)과 기본 메뉴(`shell-plus-menu`)는
// 실제 `Shell` 표면으로 그대로 캡처한다.
// =============================================================================

export type BottomChromeWhich = 'scroll-end' | 'menu-work-member';

const SAMPLE_ROWS = [
  {id: 'row-1', memberId: '00000000-0000-7000-8000-000000751102', title: '다온', source: 'DM', time: '12분 전', preview: '내일 회의 10시로 옮겨도 괜찮을까요?', unread: true},
  {id: 'row-2', memberId: '00000000-0000-7000-8000-000000751105', title: '하루', source: '#출시-준비', time: '40분 전', preview: '좋아요, 그 일정이면 QA를 목요일에 끝낼 수 있어요.', unread: true},
  {id: 'row-3', memberId: '00000000-0000-7000-8000-000000751107', title: '새봄', source: '#디자인-리뷰', time: '2시간 전', preview: '좋아요, 카드 안 단추도 높이 44로 같이 맞출게요.', unread: false},
  {id: 'row-4', memberId: '00000000-0000-7000-8000-000000751108', title: '김인턴', source: 'DM', time: '어제', preview: '요청하신 주간 요약을 정리했어요. 확인해 보시겠어요?', unread: false},
  {id: 'row-5', memberId: '00000000-0000-7000-8000-000000751106', title: '루나', source: '#루나-프로젝트', time: '11월 4일', preview: '마지막 줄까지 하단 탭과 + 단추에 가리지 않아요.', unread: false},
] as const;

const WORK_MEMBER_ITEMS: readonly PlusMenuItem[] = [
  {
    key: 'dm',
    icon: 'dm',
    labelKey: 'sidebar.newDm.title',
    hintKey: 'sidebar.plus.newDmHint',
    onPress: () => {},
  },
  {
    key: 'ai',
    icon: 'agent',
    labelKey: 'sidebar.ai.title',
    hintKey: 'sidebar.plus.aiHint',
    onPress: () => {},
  },
  {
    key: 'work',
    icon: 'work',
    ...workMenuEntry(true),
    onPress: () => {},
  },
];

export function BottomChromeSurface({which}: {which: BottomChromeWhich}): React.JSX.Element {
  return (
    <Canvas>
      <TabBarClearanceProvider>
        <BottomChromeBody which={which} />
      </TabBarClearanceProvider>
      <ScrollFade />
      <ShellBottomBar
        current={which === 'menu-work-member' ? 'home' : 'inbox'}
        inboxCount={which === 'menu-work-member' ? 0 : 3}
        homeUnread={which === 'scroll-end'}
        onSelect={() => {}}
        onPlus={() => {}}
        plusOpen={which === 'menu-work-member'}
      />
      {which === 'menu-work-member' ? (
        <PlusMenu items={WORK_MEMBER_ITEMS} onClose={() => {}} />
      ) : null}
    </Canvas>
  );
}

function BottomChromeBody({which}: {which: BottomChromeWhich}): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const clearance = useTabBarClearance();
  const styles = useStyles(buildStyles);
  return (
    <ScrollView
      contentContainerStyle={[
        styles.content,
        {
          paddingTop: insets.top + space.md,
          paddingBottom: space.lg + clearance,
        },
        which === 'scroll-end' && styles.alignBottom,
      ]}
      testID={`bottom-chrome-${which}-list`}>
      <View style={styles.header}>
        <Text style={styles.title}>
          {which === 'menu-work-member' ? '홈' : '인박스'}
        </Text>
      </View>
      <FeedWell testID={`bottom-chrome-${which}-well`}>
        {SAMPLE_ROWS.map(row => (
          <FeedListRow
            key={row.id}
            lead={{kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: row.memberId}}
            title={row.title}
            source={row.source}
            time={row.time}
            preview={row.preview}
            unread={row.unread}
            accessibilityLabel={`${row.title}, ${row.source}`}
            testID={`bottom-chrome-row-${row.id}`}
          />
        ))}
      </FeedWell>
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    content: {
      flexGrow: 1,
      gap: space.md,
    },
    alignBottom: {
      justifyContent: 'flex-end',
    },
    header: {
      paddingHorizontal: FEED_ROW.padX,
    },
    title: {
      fontSize: font.display,
      lineHeight: line.display,
      fontWeight: '700',
      color: color.text,
    },
  });
