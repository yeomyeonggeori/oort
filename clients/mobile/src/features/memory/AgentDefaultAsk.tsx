import {answerAgentAsk, askFaces, grantFailureKey, isGrantConflict, type AskAction} from '@momo/core/features/memory/agentGrantPage';
import {agentTeamMemoryGrantsQueryKey} from '@momo/core/features/memory/agentGrantsApi';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import type {Directory} from '@momo/core/features/workspace/directory';
import {useMutation, useQueryClient} from '@tanstack/react-query';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Image, Pressable, StyleSheet, View} from 'react-native';

import {OutlineButton, PrimaryButton, QuietButton, Sentence} from '../../design/atoms';
import {SHEET_ICONS, SHEET_ICON_SIZE} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {font, line, space, TOUCH_TARGET, PRESSED_OPACITY, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {Avatar} from '../conversation/Avatar';

export function useAgentAsk(ws: string, memberId: string, askId?: string) {
  const client = useQueryClient();
  const warning = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(warning.current), []);
  const [answered, setAnswered] = useState<{ws: string; memberId: string; seq?: number; conflict?: boolean}>();
  const mine = answered?.ws === ws && answered.memberId === memberId ? answered : undefined;
  const write = useMutation({
    mutationKey: ['agent-ask', ws, memberId],
    mutationFn: (action: AskAction) => answerAgentAsk(ws, action),
    retry: false,
    networkMode: 'always',
    onSuccess(result, action) {
      setAnswered({ws, memberId, seq: action.kind === 'enable' && result ? result.seq : undefined});
    },
    onError() {
      warning.current = setTimeout(() => haptics.event('memoryChangeFailed'), 120);
    },
    onSettled(_, error) {
      if (error && !isGrantConflict(error)) return;
      if (error) setAnswered({ws, memberId, conflict: true});
      void client.invalidateQueries({queryKey: ['inbox', ws]});
      void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(ws)});
      void client.invalidateQueries({queryKey: agentTeamMemoryGrantsQueryKey(ws)});
    },
  });
  return {
    visible: mine ? mine.seq !== undefined || !!mine.conflict : !!askId,
    conflict: mine?.conflict,
    seq: mine?.seq,
    write,
    expire: useCallback(() => setAnswered({ws, memberId}), [ws, memberId]),
  };
}

export function AgentDefaultAsk({ask, directory, offline, choose}: {
  ask: ReturnType<typeof useAgentAsk>;
  directory: Directory;
  offline: boolean;
  choose: () => void;
}) {
  const t = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {seq, write, expire, conflict} = ask;
  const [touch, setTouch] = useState(false);
  const [focus, setFocus] = useState(false);
  const [hover, setHover] = useState(false);
  const locked = offline || write.isPending;
  const error = write.isError && (
    <Sentence style={styles.error} accessibilityRole="alert">{t(grantFailureKey(write.error))}</Sentence>
  );
  useEffect(() => {
    if ((!conflict && (seq === undefined || write.isError)) || touch || hover || focus || locked) return;
    const timer = setTimeout(expire, 4000);
    return () => clearTimeout(timer);
  }, [touch, hover, focus, seq, locked, write.isError, expire, conflict]);

  if (conflict || seq !== undefined) {
    return (
      <View style={styles.done} testID="agent-ask-done"
        onTouchStart={() => setTouch(true)} onTouchEnd={() => setTouch(false)} onTouchCancel={() => setTouch(false)}
        onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}>
        {conflict || seq === undefined ? error : <>
        <Image source={SHEET_ICONS.check} style={styles.check} accessibilityElementsHidden />
        <Sentence style={styles.title} accessibilityLiveRegion="polite">{t('memoryGrantsAdmin.page.enabled')}</Sentence>
        {error}
        <Pressable accessibilityRole="button" onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
          disabled={locked} accessibilityState={{disabled: locked}}
          style={({pressed}) => [styles.undo, pressed && styles.pressed]}
          onPress={() => write.mutate({kind: 'undo', seq})}>
          <Sentence style={styles.undoLabel}>{t('memoryGrantsAdmin.page.undo')}</Sentence>
        </Pressable>
        </>}
      </View>
    );
  }
  return (
    <View style={styles.ask} testID="agent-default-ask">
      <View style={styles.head}>
        <View style={styles.faces} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {askFaces(directory).map((agent, index) => (
            <View key={agent.id} style={index > 0 && styles.overlap}>
              <Avatar directory={directory} memberId={agent.id} />
            </View>
          ))}
        </View>
        <View style={styles.copy}>
          <Sentence style={styles.title}>{t('memoryGrantsAdmin.page.ask')}</Sentence>
          <Sentence style={styles.detail}>{t('memoryGrantsAdmin.page.lead')}</Sentence>
        </View>
      </View>
      {error}
      <View style={styles.actions} testID="agent-default-actions">
        <View style={styles.later}>
          <QuietButton label={t('memoryGrantsAdmin.page.later')} flush="start" disabled={locked}
            onPress={() => write.mutate({kind: 'later'})} testID="agent-ask-later" />
        </View>
        <OutlineButton label={t('memoryGrantsAdmin.page.choose')} disabled={write.isPending}
          onPress={choose} testID="agent-ask-choose" />
        <PrimaryButton label={t('memoryGrantsAdmin.page.enable')} testID="agent-ask-enable"
          disabled={locked} onPress={() => {
            haptics.light();
            write.mutate({kind: 'enable'});
          }} />
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  ask: {padding: space.lg, gap: space.md},
  head: {flexDirection: 'row', gap: space.md, alignItems: 'center'},
  faces: {flexDirection: 'row'},
  overlap: {marginLeft: -space.sm},
  copy: {flex: 1, gap: space.xs},
  title: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text, flexShrink: 1},
  detail: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
  actions: {flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', flexWrap: 'wrap', gap: space.sm},
  later: {marginRight: 'auto'},
  done: {flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, alignItems: 'center', paddingHorizontal: space.lg, paddingVertical: space.xs},
  check: {width: SHEET_ICON_SIZE.check, height: SHEET_ICON_SIZE.check, tintColor: color.ok},
  undo: {minHeight: TOUCH_TARGET, minWidth: TOUCH_TARGET, justifyContent: 'center', marginLeft: 'auto'},
  pressed: {opacity: PRESSED_OPACITY},
  undoLabel: {fontSize: font.label, color: color.textMuted, fontWeight: '600'},
  error: {color: color.danger, fontSize: font.label},
});
