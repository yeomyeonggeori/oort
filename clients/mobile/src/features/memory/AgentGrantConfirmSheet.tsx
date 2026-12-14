import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {
  AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS,
  AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import type {AgentTeamMemoryGrant} from '@momo/core/features/memory/agentGrantsModel';
import React, {useEffect, useMemo} from 'react';
import {AccessibilityInfo, StyleSheet, View} from 'react-native';

import {PrimaryButton, QuietButton, Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {SettingsNote} from '../profile/settingsRows';
import {buildAgentGrantConfirmView} from './agentGrantsPhoneModel';

// =============================================================================
// Confirmation bottom sheet when turning ON team memory for an agent on phone
// (scene G6 ③, #7411). Reuses the shared PageSheet + SheetHeader + SheetScroll
// container and the exact same core dictionary keys as web scene G2.
// =============================================================================

const NOOP = () => undefined;

export function AgentGrantConfirmSheet({
  grant,
  online,
  busy,
  errorKey,
  onConfirm,
  onClose,
}: {
  grant: AgentTeamMemoryGrant;
  online: boolean;
  busy: boolean;
  errorKey: PlainMessageKey | null;
  onConfirm: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const view = useMemo(
    () => buildAgentGrantConfirmView(grant, formatMessage),
    [grant, formatMessage],
  );
  const closeLabel = formatMessage(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.closeLabel);

  useEffect(() => {
    if (errorKey !== null) {
      AccessibilityInfo.announceForAccessibility?.(formatMessage(errorKey));
    }
  }, [errorKey, formatMessage]);

  return (
    <PageSheet
      height="large"
      onClose={onClose}
      dirty={busy}
      onDiscardPrompt={NOOP}
      accessibilityLabel={grant.displayName}
      scrimLabel={closeLabel}
      scrimTestID="agent-grant-confirm-backdrop"
      testID="agent-grant-confirm-sheet">
      <SheetHeader
        title={grant.displayName}
        closeLabel={closeLabel}
        closeDisabled={busy}
        closeTestID="agent-grant-confirm-close"
        titleTestID="agent-grant-confirm-title"
      />
      <SheetScroll testID="agent-grant-confirm-scroll">
        <View style={styles.content}>
          <GroupCard testID="agent-grant-confirm-summary">
            {view.summaryRows.map(row => (
              <ListRow
                key={row.key}
                title={formatMessage(row.labelKey)}
                value={row.value}
                testID={`agent-grant-confirm-row-${row.key}`}
              />
            ))}
          </GroupCard>

          <View style={styles.notes}>
            {view.noticeKeys.map(key => (
              <Sentence
                key={key}
                style={styles.note}
                testID={`agent-grant-confirm-note-${key}`}>
                {formatMessage(key)}
              </Sentence>
            ))}
          </View>

          {!online ? (
            <SettingsNote tone="danger" testID="agent-grant-confirm-offline">
              {formatMessage(AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS.offline)}
            </SettingsNote>
          ) : null}

          {errorKey !== null ? (
            <SettingsNote tone="danger" testID="agent-grant-confirm-error">
              {formatMessage(errorKey)}
            </SettingsNote>
          ) : null}

          <View style={styles.actions}>
            <PrimaryButton
              label={formatMessage(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.submit)}
              busyLabel={formatMessage(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.submitting)}
              busy={busy}
              disabled={!online || busy}
              onPress={onConfirm}
              testID="agent-grant-confirm-submit"
            />
            <QuietButton
              label={formatMessage(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.cancel)}
              disabled={busy}
              onPress={onClose}
              testID="agent-grant-confirm-cancel"
            />
          </View>
        </View>
      </SheetScroll>
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    content: {
      gap: space.md,
    },
    notes: {
      gap: space.sm,
      paddingHorizontal: space.xs,
    },
    note: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
    actions: {
      gap: space.sm,
      marginTop: space.xs,
    },
  });
