import React, { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { joinNotice, watchJoinPreview, type JoinChoice } from '@momo/core/features/aiConsent/join';
import { PressSurface } from '../../design/huddleParts';
import { GroupCard, ListRow } from '../../design/sheetParts';
import { useStyles } from '../../design/theme';
import { font, line, SHEET, space, TOUCH_TARGET, type Palette } from '../../design/tokens';
import { useLocaleService } from '../../i18n/useLocaleService';

export function useJoinConsent(base: string, code: string, disabled: boolean) {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const invite = useMemo(() => ({ base, code }), [base, code]);
  const [preview, setPreview] = useState<{ invite: typeof invite; choice: JoinChoice }>();
  useEffect(() => watchJoinPreview(invite.base, invite.code, choice => setPreview({ invite, choice })), [invite]);

  // Invalidate the previous answer during render, even if both invites have the same companies.
  if (!preview || preview.invite !== invite) return { panel: null, aiConsents: undefined };
  const { choice } = preview;
  const { title, before, companies, after, labels, aiConsents } = joinNotice(locale, choice);
  const update = (patch: Partial<Pick<JoinChoice, 'allowed' | 'expanded'>>) =>
    setPreview({ invite, choice: { ...choice, ...patch } });
  const panel = (
    <GroupCard testID="consent-join">
      <View>
        <ListRow title={title} accessibilityHint={before + companies + after} disabled={disabled} accessory="toggle"
          toggle={{ value: choice.allowed, onValueChange: allowed => update({ allowed }) }} />
        <PressSurface accessibilityRole="button" accessibilityLabel={companies}
          accessibilityState={{ expanded: choice.expanded, disabled }} disabled={disabled}
          style={styles.detail} onPress={() => update({ expanded: !choice.expanded })}>
          <Text style={styles.note}>{before}<Text style={styles.link}>{companies}</Text>{after}</Text>
        </PressSurface>
        {choice.expanded && <Text accessibilityLiveRegion="polite" style={styles.names}>{labels}</Text>}
      </View>
    </GroupCard>
  );
  return { panel, aiConsents };
}

function buildStyles(color: Palette) {
  return StyleSheet.create({
    detail: { minHeight: TOUCH_TARGET, paddingHorizontal: SHEET.cardInset, paddingBottom: space.sm, justifyContent: 'center' },
    note: { color: color.textMuted, fontSize: font.label, lineHeight: line.label },
    link: { color: color.text, textDecorationLine: 'underline' },
    names: { paddingHorizontal: SHEET.cardInset, paddingBottom: space.md, color: color.text, fontSize: font.label, lineHeight: line.label },
  });
}
