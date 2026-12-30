import {askDecisionMode} from '@momo/core/features/timeline/requestBundle';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {FeedItem} from '@momo/core/features/inbox/model';
import React, {useState} from 'react';
import {Image, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {LiftedPressable} from '../../design/LiftedPress';
import {useAsking} from './useAsking';
import {OutlineButton, PrimaryButton, Sentence, STACK_PILL_SCALE} from '../../design/atoms';
import {SHEET_ICONS} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {font, line, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {FeedListRow} from '../../design/feedRowParts';
import {RequestStateFace} from '../agents/RequestStatusChip';

/** 같은 칸에서 값만 펴거나, 확인할 내용을 펴고 결정을 받는다. 결정 단추는 머리의 누름 영역 밖에 둔다. */
export function InboxAsk({
  directory,
  viewer,
  actorId,
  actor,
  source,
  question,
  value,
  details,
  time,
  item,
  testID,
  sourceID,
  titleID,
  previewID,
  onOpen,
  onExpand,
  actions,
  review,
  blocked,
  onAsking,
}: {
  directory: Directory;
  viewer: string;
  actorId?: string;
  actor: string;
  source: string;
  question: string;
  value?: string;
  details?: string;
  time: string;
  item?: FeedItem;
  testID: string;
  sourceID?: string;
  titleID?: string;
  previewID?: string;
  onOpen?: () => void;
  onExpand?: () => void;
  actions: React.ReactNode | ((expanded: boolean) => React.ReactNode);
  review: boolean;
  blocked?: boolean;
  onAsking?: (on: boolean) => void;
}) {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const large = useWindowDimensions().fontScale >= STACK_PILL_SCALE;
  const [expanded, setExpanded] = useState(false);
  const [opened, setOpened] = useState(false);
  const requester = memberFor(directory, item?.onBehalfOf);
  const request =
    requester &&
    (requester.id.toLowerCase() === viewer.toLowerCase()
      ? t('timeline.origin.requesterSelf')
      : t('timeline.origin.requester', {name: requester.displayName}));
  const who = [item?.actorIsAgent ? t('inbox.row.agentActorAria', {name: actor}) : actor, request, source]
    .filter(Boolean)
    .join(' · ');
  const status = [t('inbox.feedOutcome.approval'), time, item?.note].filter(Boolean).join(' · ');
  const needsReview = review && askDecisionMode(item?.decisionMode, item?.reversible) === 'open';
  useAsking(opened && !onExpand, onAsking);
  const lead = actorId
    ? {kind: 'member' as const, directory, memberId: actorId}
    : {kind: 'tile' as const, icon: 'approval' as const, tone: 'warn' as const};
  if (onExpand) {
    return (
      <FeedListRow
        testID={testID}
        lead={lead}
        strong
        onPress={onExpand}
        title={question}
        titleTestID={titleID}
        titleLines={large ? 0 : 1}
        source={source}
        sourceTestID={sourceID}
        preview={
          <Sentence style={styles.meta} numberOfLines={large ? undefined : 1}>
            {[actor, request, status].filter(Boolean).join(' · ')}
          </Sentence>
        }
        accessibilityLabel={[who, question, status].filter(Boolean).join('. ')}
      />
    );
  }
  return (
    <FeedListRow
      testID={testID}
      lead={lead}
      title={[actor, request].filter(Boolean).join(' · ')}
      titleTestID={titleID}
      source={source}
      sourceTestID={sourceID}
      time={large ? time : undefined}
      strong
      onPress={onOpen}
      accessibilityLabel={[who, question].filter(Boolean).join('. ')}
      preview={
        <Sentence style={styles.question} testID={previewID}>
          {question}
        </Sentence>
      }
      actions={
        <>
          {value || (opened && details) ? (
            <LiftedPressable
              style={styles.value}
              accessibilityRole="button"
              accessibilityState={{expanded}}
              onPress={() => {
                setExpanded(!expanded);
                setOpened(false);
              }}
              testID={testID + '-value'}
            >
              <Sentence style={styles.words} numberOfLines={large || expanded ? undefined : 1}>
                {value ?? t('timeline.requestBundle.details')}
              </Sentence>
              <Image
                source={SHEET_ICONS.chevron}
                style={[styles.arrow, expanded && styles.up]}
                accessible={false}
              />
            </LiftedPressable>
          ) : null}
          {(expanded || (!value && !needsReview)) && details ? (
            <Sentence style={styles.meta}>{details}</Sentence>
          ) : null}
          {item?.managedBy ? (
            <Sentence style={styles.meta}>
              {t('inbox.approval.phoneManagedBy', {name: item.managedBy})}
            </Sentence>
          ) : null}
          {opened && !value && !details ? (
            <OutlineButton
              size="small"
              label={t('common.action.cancel')}
              testID={testID + '-cancel'}
              onPress={() => {
                setExpanded(false);
                setOpened(false);
              }}
            />
          ) : null}
          <View style={styles.foot}>
            <View style={styles.status}>
              <RequestStateFace state="approval" />
              {time && !large ? (
                <Text testID="ask-time" style={styles.meta}>
                  {time}
                </Text>
              ) : null}
              {item?.note ? <Sentence style={styles.warning}>{item.note}</Sentence> : null}
            </View>
            {needsReview && !opened ? (
              <PrimaryButton
                label={t('timeline.requestBundle.openDecision')}
                disabled={blocked}
                onPress={() => {
                  setExpanded(true);
                  setOpened(true);
                }}
                testID={testID + '-review'}
              />
            ) : typeof actions === 'function' ? (
              actions(expanded)
            ) : (
              actions
            )}
          </View>
        </>
      }
    />
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    words: {flex: 1, minWidth: 0, fontSize: font.label, lineHeight: line.label, color: color.text},
    question: {fontSize: font.body, lineHeight: line.body, color: color.text, fontWeight: '600'},
    meta: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    warning: {fontSize: font.meta, lineHeight: line.meta, color: color.warn},
    value: {
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: TOUCH_TARGET,
      backgroundColor: color.surfaceMuted,
      padding: space.sm,
      gap: space.sm,
      borderRadius: radius.sm,
    },
    arrow: {
      width: line.meta,
      height: line.meta,
      tintColor: color.textMuted,
      transform: [{rotate: '90deg'}],
    },
    up: {transform: [{rotate: '-90deg'}]},
    foot: {
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: space.sm,
      justifyContent: 'flex-end',
    },
    status: {
      marginRight: 'auto',
      maxWidth: '100%',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.xs,
      alignItems: 'center',
    },
  });
