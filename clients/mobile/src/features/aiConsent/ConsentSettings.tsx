import React, { useState } from 'react';
import { Image, Linking, StyleSheet, Text, View } from 'react-native';
import { scheduleTime } from '@momo/core/features/aiConsent/actions';
import { FailureBanner, LoadingState, PrimaryButton } from '../../design/atoms';
import { MonthCalendar } from '../../design/MonthCalendar';
import { GroupCard, ListRow } from '../../design/sheetParts';
import { useStyles } from '../../design/theme';
import { ds2Radius, font, space, type Palette } from '../../design/tokens';
import { useConnectionGates } from '../connection/useConnectionGates';
import { calendarDayFromEpoch, dateFilterToEpochMs } from '../conversation/conversationSearchModel';
import { SettingsNote } from '../profile/settingsRows';
import { useConsent } from './ConsentProvider';

const DAY = 86400000;
const MARK = 36;
const claude = require('../../design/brand/agents/claude.png');
const grok = require('../../design/brand/agents/grokbot.png');

function CompanyMark({ name, id }: { name: string; id: string }) {
  const styles = useStyles(buildStyles);
  const logo = id === 'company:anthropic' ? claude : id === 'company:xai' ? grok : null;
  return (
    <View style={styles.mark} accessibilityElementsHidden>
      {logo ? <Image source={logo} style={styles.logo} /> : <Text style={styles.initial}>{Array.from(name)[0]}</Text>}
    </View>
  );
}

export function ConsentSettings() {
  const consent = useConsent();
  const { canSend } = useConnectionGates();
  const [withdrawn, setWithdrawn] = useState(false);
  const [when, setWhen] = useState<number>();
  if (!consent || consent.data?.mode === 'off') return null;
  const { data, view, locale, q, busy, actions, save, device, refreshDevice, server, setError, setPending } = consent;
  const t = locale.formatMessage;
  const failed = () => setError(t('teamAi.consent.failed'));
  if (!data || !view)
    return q.isLoading ? (
      <LoadingState label={t('teamAi.consent.title')} />
    ) : (
      <FailureBanner message={t('teamAi.consent.refresh')} onRetry={() => void q.refetch()} />
    );
  const settings = view.settings;
  const { rows, schedule, unavailable } = settings;
  const local = rows.find(row => row.key === 'local');
  const external = rows.filter(row => row.key !== 'local');
  const locked = busy || !canSend || q.isFetching;
  const now = Date.now();
  const first = (Math.floor(now / DAY) + 1) * DAY;
  const limit = Math.min(now + 90 * DAY, schedule?.onAt ? Date.parse(schedule.onAt) : Infinity);
  const start = (day: ReturnType<typeof calendarDayFromEpoch>) =>
    Math.max(first, Math.min(limit, dateFilterToEpochMs(day)));
  return (
    <>
      <SettingsNote>{settings.summary}</SettingsNote>
      {settings.device || external.length || unavailable.length ? (
        <GroupCard testID="consent-companies">
          {settings.device && (
            <ListRow
              title={settings.device.label}
              accessory="toggle"
              toggle={{
                value: settings.device.checked,
                onValueChange(next) {
                  try {
                    device.write(next);
                    refreshDevice();
                    setError(undefined);
                    setWithdrawn(!next);
                  } catch {
                    failed();
                  }
                },
              }}
            />
          )}
          {external.map(({ key, label, agents, warning, removed, toggle }) => (
            <ListRow
              key={key}
              title={label}
              testID={`consent-company-${key}`}
              leading={<CompanyMark id={key} name={label} />}
              leadingWidth={MARK}
              detail={[agents.join(', '), warning, removed].filter(Boolean).join(' · ')}
              accessory={toggle ? 'toggle' : 'none'}
              disabled={!!toggle && (locked || toggle.disabled)}
              toggle={
                toggle
                  ? {
                      value: toggle.checked,
                      onValueChange(allowed) {
                        if (data.mode === 'missing' || (toggle.disableOnly && allowed)) return;
                        setWithdrawn(!allowed);
                        void save(() => actions.toggle(data, { key, allowed }, setPending));
                      },
                    }
                  : undefined
              }
            />
          ))}
          {unavailable.map(({ text, hint }, i) => (
            <ListRow key={i} title={text} detail={hint ?? undefined} />
          ))}
        </GroupCard>
      ) : null}
      {consent.error ? (
        <FailureBanner message={consent.error} />
      ) : q.isError ? (
        <FailureBanner message={t('teamAi.consent.refresh')} onRetry={() => void q.refetch()} />
      ) : withdrawn ? (
        <SettingsNote>{settings.withdraw}</SettingsNote>
      ) : null}
      {local && (
        <GroupCard>
          <ListRow title={local.label} detail={local.agents.join(', ')} />
        </GroupCard>
      )}
      {schedule && (
        <GroupCard testID="consent-schedule">
          <ListRow title={schedule.label} detail={[view.effective, schedule.answered].filter(Boolean).join(' · ')} />
          {first <= limit && (
            <MonthCalendar
              today={calendarDayFromEpoch(now)}
              openAt={calendarDayFromEpoch(first)}
              firstDay={calendarDayFromEpoch(first)}
              lastDay={calendarDayFromEpoch(limit)}
              locked={locked}
              mark={day =>
                when !== undefined && dateFilterToEpochMs(calendarDayFromEpoch(when)) === dateFilterToEpochMs(day)
                  ? 'on'
                  : null
              }
              onPick={day => setWhen(start(day))}
              labels={{ prev: t('common.calendar.prevMonth'), next: t('common.calendar.nextMonth') }}
              testIDs={{
                prev: 'consent-prev',
                next: 'consent-next',
                month: 'consent-month',
                day: key => `consent-day-${key}`,
              }}
            />
          )}
          {when !== undefined && scheduleTime(data, when, now) && (
            <ListRow
              title={t('teamAi.consent.effective', {
                date: locale.formatDate(when, {
                  year: 'numeric',
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                }),
              })}
            />
          )}
          <PrimaryButton
            label={schedule.label}
            busy={busy && !consent.pending}
            disabled={locked || when === undefined || !scheduleTime(data, when, now)}
            onPress={() => when !== undefined && void save(() => actions.schedule(data, when, Date.now()))}
          />
        </GroupCard>
      )}
      <GroupCard>
        {Object.entries(settings.links).map(([path, label]) => (
          <ListRow
            key={path}
            title={label}
            accessibilityRole="link"
            accessory="chevron"
            onPress={() => {
              void Linking.openURL(`${server}/${path}`).catch(failed);
            }}
          />
        ))}
      </GroupCard>
    </>
  );
}

function buildStyles(color: Palette) {
  return StyleSheet.create({
    mark: {
      width: MARK,
      height: MARK,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.surfacePressed,
      borderRadius: ds2Radius.badge,
    },
    logo: { width: space.xl, height: space.xl },
    initial: { fontSize: font.body, color: color.text, fontWeight: '700' },
  });
}
