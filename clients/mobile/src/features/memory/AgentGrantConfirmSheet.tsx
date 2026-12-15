import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {
  AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS,
  AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS,
  AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import type {AgentTeamMemoryGrant} from '@momo/core/features/memory/agentGrantsModel';
import type {MemoryOperatorSwitches} from '@momo/core/features/memory/model';
import React, {useEffect, useMemo, useState} from 'react';
import {AccessibilityInfo, StyleSheet, View} from 'react-native';

import {PrimaryButton, QuietButton, Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {CONFIRM_ARM_MS, GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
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
  operatorSwitches,
  onConfirm,
  onClose,
}: {
  grant: AgentTeamMemoryGrant;
  online: boolean;
  busy: boolean;
  errorKey: PlainMessageKey | null;
  operatorSwitches?: MemoryOperatorSwitches;
  onConfirm: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const view = useMemo(
    () => buildAgentGrantConfirmView(grant, formatMessage, operatorSwitches),
    [grant, formatMessage, operatorSwitches],
  );
  const closeLabel = formatMessage(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.closeLabel);

  // 스위치를 빠르게 두 번 누르면 둘째 누름이 시트가 선 자리의 확정 단추에 떨어진다 — 읽기 전에 켜지지 않게,
  // 시트가 선 뒤 `CONFIRM_ARM_MS` 동안은 확정 누름을 받지 않는다(`ConfirmStep` 의 `confirmArmMs` 와 같은 계약·같은 값).
  // 취소·닫기는 처음부터 받는다. 서는 순간 한 번 시계를 건다.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(timer);
  }, []);

  // 어느 에이전트의 무엇을 못 했는지 + 까닭 — 웹과 같은 한 문장(`memoryGrantsAdmin.error.grantFailed`), 확정 단추 곁(시트 안)에 선다.
  const errorText =
    errorKey === null
      ? null
      : formatMessage(AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS.grant, {
          name: grant.displayName,
          reason: formatMessage(errorKey),
        });
  useEffect(() => {
    if (errorText !== null) {
      AccessibilityInfo.announceForAccessibility?.(errorText);
    }
  }, [errorText]);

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
                // 값은 줄 수를 막지 않는다 — 「이름 · 사실」 값이 말줄임으로 잘리면 읽어야 할 「주인 컴퓨터」 · 「주인만」이 사라진다(r1 H2).
                valueLines={0}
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
                {formatMessage(key, view.noticeValues[key] as never)}
              </Sentence>
            ))}
          </View>

          {!online ? (
            <SettingsNote tone="danger" testID="agent-grant-confirm-offline">
              {formatMessage(AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS.offline)}
            </SettingsNote>
          ) : null}

          {errorText !== null ? (
            <View testID="agent-grant-confirm-error">
              <SettingsNote tone="danger">{errorText}</SettingsNote>
            </View>
          ) : null}

          <View style={styles.actions}>
            <PrimaryButton
              label={formatMessage('memoryGrantsAdmin.confirm.submit')}
              busyLabel={formatMessage(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS.submitting)}
              busy={busy}
              disabled={!online || busy}
              onPress={() => {
                if (armed) onConfirm();
              }}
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
