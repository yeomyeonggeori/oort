import type {ProjectStage} from '@momo/core/features/projects/model';
import type {WorkSteps} from '@momo/core/features/projects/steps';
import {actorOf, isPersonStage, STEP_OUTCOME_KEY} from '@momo/core/features/projects/words';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {idKey, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {useEffect, useRef, useState} from 'react';
import {ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {FOLDED_MAX_SCALE} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {DISABLED_OPACITY, font, line, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {Avatar} from '../conversation/Avatar';
import type {WorkWords} from '../workItems/useWorkWords';

// 단계 길 (#8202, 확정 시안 B). 누가 어느 단계를 맡았고 지금 어디인가. 웹 `WorkPath`와 같은 판정이고, 맡을 쪽이 누군가의 도구일 때만 다르다: 웹은 빈 얼굴에 도구 이름이고 여기는 그 주인의 얼굴에 「내 도구」다. 단계가 많거나 글자가 크면 옆으로 민다: 지금 단계가 보이게 선다.

const FACE = 32;
const LINE = 2;
/** 얼굴과 이어지는 선 사이. */
const LINE_GAP = 6;
/** 한 칸의 가장 좁은 폭. 360폭 화면에 다섯 단계가 든다. */
const MIN_CELL = 64;

export function WorkPath({item, stages, steps, words, directory}: {
  item: WorkItem;
  stages: readonly ProjectStage[];
  steps: WorkSteps | undefined;
  words: WorkWords;
  directory: Directory;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {width: windowWidth, fontScale} = useWindowDimensions();
  const [width, setWidth] = useState(windowWidth - SAFE_GUTTER * 2);
  const cell = Math.max(width / Math.max(1, stages.length), MIN_CELL * Math.min(Math.max(fontScale, 1), FOLDED_MAX_SCALE));
  const at = item.status === 'done' ? stages.length : stages.findIndex(stage => uuidEq(stage.id, item.flow?.stageId ?? ''));
  const stopped = item.flow?.halt != null;
  const overflows = cell * stages.length > width + 1;
  const scroll = useRef<ScrollView>(null);
  useEffect(() => {
    if (overflows) scroll.current?.scrollTo({x: Math.max(0, (at + 0.5) * cell - width / 2), animated: false});
  }, [overflows, at, cell, width]);
  return (
    <ScrollView
      ref={scroll}
      horizontal
      scrollEnabled={overflows}
      showsHorizontalScrollIndicator={false}
      onLayout={event => setWidth(event.nativeEvent.layout.width)}
      testID="work-path">
      {stages.map((stage, i) => {
        const past = i < at || (i === at && stopped);
        const now = i === at && !stopped;
        const did = past ? steps?.steps.find(step => uuidEq(step.stageId, stage.id) && (step.outcome === 'handed_on' || step.outcome === 'skipped')) : undefined;
        const open = now ? steps?.steps.find(step => step.outcome === 'open') : undefined;
        const planned = steps?.choices.get(idKey(stage.id)) ?? stage.handler;
        // 정한 쪽이 누군가의 도구면 그 주인의 얼굴에 「내 도구」다(확정 시안의 그만한 뒤).
        const plannedId = planned.kind === 'agent' ? planned.memberId : planned.kind === 'person' ? planned.memberId ?? item.assigneeMemberId : planned.kind === 'connection' ? planned.ownerMemberId : null;
        const id = past ? (did ? actorOf(did) : null) : now ? item.flow?.reviewerMemberId ?? open?.holderMemberId ?? plannedId : plannedId;
        // 도구가 쥐었거나 넘겼거나 맡을 단계다. 그 주인이 한 일이라고 적지 않는다.
        const byTool = planned.kind === 'connection';
        const held = past ? did?.person === false && did.holderMemberId !== null : now ? !item.flow?.reviewerMemberId && (open?.holderMemberId != null || byTool) : byTool;
        const name = id !== null ? (held ? words.holderName(id, true) : words.nameOf(id)) : past ? '' : words.handlerName(planned);
        const word = now ? formatMessage('workItems.project.now') : did ? formatMessage(STEP_OUTCOME_KEY[did.outcome]) : '';
        const reached = i > 0 && (i - 1 < at || (i - 1 === at && stopped));
        return (
          <View key={stage.id} accessible accessibilityLabel={[stage.name, name, word].filter(Boolean).join(', ')} style={[styles.cell, {width: cell}]} testID={`work-path-${i}`}>
            {i === 0 ? null : <View style={[styles.link, reached && styles.linkReached, {left: -(cell - FACE) / 2 + LINE_GAP, width: cell - FACE - LINE_GAP * 2}]} />}
            <View style={[styles.face, !past && !now && styles.ahead]}>
              {id !== null ? <Avatar directory={directory} memberId={id} /> : <View style={[styles.nobody, isPersonStage(stage) && styles.nobodyRound]} />}
            </View>
            <Text style={[styles.stage, now && styles.stageNow]} numberOfLines={1} maxFontSizeMultiplier={FOLDED_MAX_SCALE}>{stage.name}</Text>
            <Text style={styles.who} numberOfLines={1} maxFontSizeMultiplier={FOLDED_MAX_SCALE}>{name}</Text>
          </View>
        );
      })}
    </ScrollView>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    cell: {alignItems: 'center'},
    link: {position: 'absolute', top: (FACE - LINE) / 2, height: LINE, borderRadius: radius.pill, backgroundColor: color.textFaint, opacity: DISABLED_OPACITY},
    linkReached: {backgroundColor: color.text, opacity: 1},
    face: {marginBottom: space.sm},
    ahead: {opacity: DISABLED_OPACITY},
    // 아직 누구인지 정해지지 않은 자리. 에이전트의 단계는 둥근 네모, 사람의 단계는 원이다.
    nobody: {width: FACE, height: FACE, borderRadius: radius.badge, borderWidth: 1, borderStyle: 'dashed', borderColor: color.textFaint},
    nobodyRound: {borderRadius: radius.pill},
    stage: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, paddingHorizontal: space.xs},
    stageNow: {color: color.text, fontWeight: '700'},
    who: {fontSize: font.caption, lineHeight: line.caption, color: color.textMuted, paddingHorizontal: space.xs},
  });
