import type {ProjectDetail} from '@momo/core/features/projects/model';
import type {WorkItem} from '@momo/core/features/workItems/model';
import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useRef} from 'react';
import {AccessibilityInfo, findNodeHandle, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {FailureBanner, LoadingState, Sentence} from '../../design/atoms';
import {GroupCard} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useWorkWords} from '../workItems/useWorkWords';
import {useWorkMoves} from './useWorkMoves';
import {useWorkLinks, useWorkSteps} from './useWorkItemDetail';
import {WorkHistory} from './WorkHistory';
import {WorkNow} from './WorkNow';
import {WorkPath} from './WorkPath';
import {WorkProperties} from './WorkProperties';

// =============================================================================
// 프로젝트 업무의 상세 (#8202, 확정 시안 B): 글 → 단계 길 → 지금 할 것 → 값 → 단계 기록.
//
// 처음에는 단계 줄과 링크까지 받은 뒤에 한 번에 선다: 답하는 단추가 손 밑에서 밀리지 않는다. 못 읽은 것은 없는 것처럼 두지 않고 말한다.
// =============================================================================

interface Read {data: unknown; isError: boolean; refetch: () => unknown}
const waiting = (read: Read) => read.data === undefined && !read.isError;
const failed = (read: Read) => read.data === undefined && read.isError;

export function ProjectWorkDetail({item, projectId, project, active, online, directory}: {
  item: WorkItem;
  projectId: string;
  project: Read & {data: ProjectDetail | undefined};
  active: boolean;
  online: boolean;
  directory: Directory;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const {workspaceId, member} = useSession();
  const words = useWorkWords(directory, member.id);
  const steps = useWorkSteps(workspaceId, item, active);
  const links = useWorkLinks(workspaceId, item);
  const moves = useWorkMoves(workspaceId, item.number, projectId);
  const scroll = useRef<ScrollView>(null);
  const offset = useRef(0);
  const reveal = useCallback((bottom: number, keyboardTop: number) => {
    const hidden = bottom + space.sm - keyboardTop;
    if (hidden > 0) scroll.current?.scrollTo({y: offset.current + hidden, animated: true});
  }, []);

  const heading = useRef<Text>(null);
  const reread = useCallback(() => {
    scroll.current?.scrollTo({y: 0, animated: true});
    const node = heading.current === null ? null : findNodeHandle(heading.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, []);

  const reads: Read[] = [project, steps, links];
  if (online && reads.some(waiting)) return <LoadingState label={formatMessage('common.state.loading')} testID="work-item-loading" />;
  const lost = reads.filter(failed);
  const detail = project.data;
  return (
    <ScrollView
      ref={scroll}
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      onScroll={event => {
        offset.current = event.nativeEvent.contentOffset.y;
      }}
      scrollEventThrottle={16}
      contentContainerStyle={[styles.content, {paddingBottom: Math.max(insets.bottom, space.lg) + space.xl}]}
      testID="work-item-detail">
      <View style={styles.words}>
        <Sentence ref={heading} accessibilityRole="header" style={styles.title} testID="work-item-heading">{item.title}</Sentence>
        {item.description ? <Sentence style={styles.description} testID="work-item-description">{item.description}</Sentence> : null}
      </View>
      {lost.length > 0 ? (
        <FailureBanner
          message={formatMessage('workItems.project.partial')}
          retryLabel={formatMessage('workItems.error.retry')}
          onRetry={() => {
            for (const read of lost) void read.refetch();
          }}
          testID="work-item-partial"
        />
      ) : null}
      {item.proposal ? (
        // 받기 전의 제안에는 단계도 맡는 쪽도 없다.
        <GroupCard testID="work-item-proposal">
          <Sentence style={styles.proposal}>{formatMessage('workItems.flow.proposed')}</Sentence>
        </GroupCard>
      ) : (
        <>
          {detail && item.flow ? <WorkPath item={item} stages={detail.stages} steps={steps.data} words={words} directory={directory} /> : null}
          <WorkNow item={item} detail={detail} steps={steps} links={links.data ?? []} moves={moves} words={words} directory={directory} onReveal={reveal} onReread={reread} />
          {detail ? <WorkProperties item={item} detail={detail} steps={steps.data} moves={moves} words={words} directory={directory} /> : null}
          {steps.data ? <WorkHistory steps={steps.data.steps} words={words} directory={directory} /> : null}
        </>
      )}
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    content: {paddingHorizontal: SAFE_GUTTER, gap: space.lg},
    words: {gap: space.xs, paddingHorizontal: space.xs},
    title: {fontSize: font.title, lineHeight: line.title, fontWeight: '700', color: color.text},
    description: {fontSize: font.body, lineHeight: line.body, color: color.textMuted},
    proposal: {fontSize: font.body, lineHeight: line.body, color: color.text, paddingHorizontal: SHEET.cardInset, paddingVertical: space.lg},
  });
