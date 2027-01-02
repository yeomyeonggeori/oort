import {loadWordEditor, splitWords, wordProblem, type WordEditor} from '@momo/core/features/moderation/wordFilter';
import {isWorkspaceOperator} from '@momo/core/features/settings/model';
import {ApiError, type RosterMember} from '@momo/core/lib/api';
import React, {useSyncExternalStore} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {FailureBanner, LoadingState} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {PickedChip, QuietIconButton} from '../../design/PickedField';
import {InputPill, ListRow} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';

export function WordFilter({workspaceId, memberId, role, onOpen}: {
  workspaceId: string;
  memberId: string;
  role?: RosterMember['role'];
  onOpen?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const allowed = isWorkspaceOperator(role);
  const query = useGuardedCachedQuery({
    queryKey: ['word-filter', workspaceId, memberId],
    queryFn: () => loadWordEditor(workspaceId),
    enabled: allowed,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  if (!allowed || query.denied || (query.error instanceof ApiError && query.error.status === 404)) return null;
  if (query.data) return <WordField editor={query.data} onOpen={onOpen} />;
  if (onOpen) {
    return <ListRow title={formatMessage('moderation.words.title')} accessory="chevron" onPress={onOpen}
      value={formatMessage(query.isError ? 'common.action.retry' : 'common.state.loading')} />;
  }
  return query.isError ? (
    <FailureBanner message={formatMessage('connection.request.failed')} onRetry={() => void query.refetch()} />
  ) : <LoadingState label={formatMessage('common.state.loading')} />;
}

function WordField({editor, onOpen}: {editor: WordEditor; onOpen?: () => void}) {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {words, input, problem, busy} = useSyncExternalStore(editor.subscribe, editor.snapshot);
  if (onOpen) {
    return <ListRow title={formatMessage('moderation.words.title')} accessory="chevron" onPress={onOpen}
      value={formatMessage('moderation.words.count', {count: words.length})} testID="settings-word-filter" />;
  }
  const disabled = problem === 'unsupported';
  const label = formatMessage('moderation.words.input');
  return (
    <View style={styles.field} accessibilityState={{busy}}>
      <View style={styles.entry}>
        <InputPill accessibilityLabel={label} placeholder={label} value={input} onChangeText={editor.change}
          onSubmitEditing={() => editor.add()} submitBehavior="submit" returnKeyType="done" maxLength={200}
          autoCorrect={false} autoCapitalize="none" editable={!disabled} style={styles.input} testID="word-input" />
        {!disabled && splitWords(input).length > 0 && (
          <View style={styles.add}>
            <QuietIconButton icon={CONV_ICONS.up} size={CONV_ICON_SIZE.up} filled label={formatMessage('moderation.words.add')}
              onPress={() => editor.add()} testID="word-add" />
          </View>
        )}
      </View>
      {problem && <Text accessibilityRole="alert" style={[styles.note, styles.failure]}>{wordProblem(formatMessage, problem)}</Text>}
      {words.length > 0 && (
        <View style={styles.chips}>
          {words.map((word, index) => (
            <PickedChip key={word} name={word} wrap face={null} disabled={disabled} onPress={() => editor.remove(word)}
              label={formatMessage('moderation.words.remove', {word})} testID={`word-remove-${index}`} />
          ))}
        </View>
      )}
      <Text style={styles.note}>{formatMessage('moderation.words.hint')}</Text>
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  field: {gap: space.md},
  entry: {justifyContent: 'center'},
  input: {paddingRight: TOUCH_TARGET},
  add: {position: 'absolute', right: space.sm},
  chips: {flexDirection: 'row', flexWrap: 'wrap', gap: space.sm},
  note: {paddingHorizontal: space.xs, color: color.textMuted, fontSize: font.label, lineHeight: line.label},
  failure: {color: color.danger, fontWeight: '600'},
});
