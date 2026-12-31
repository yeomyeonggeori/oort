import React, { useState } from 'react';
import { Image, Linking, StyleSheet, Text, View } from 'react-native';
import { scheduleTime } from '@momo/core/features/aiConsent/actions';
import { FailureBanner, LoadingState, PrimaryButton } from '../../design/atoms';
import { MonthCalendar } from '../../design/MonthCalendar';
import { GroupCard, ListRow } from '../../design/sheetParts';
import { useStyles } from '../../design/theme';
import { ds2Radius, font, SAFE_GUTTER, space, type Palette } from '../../design/tokens';
import { useConnectionGates } from '../connection/useConnectionGates';
import { calendarDayFromEpoch, dateFilterToEpochMs } from '../conversation/conversationSearchModel';
import { SettingsNote } from '../profile/settingsRows';
import { useConsent } from './ConsentProvider';

const DAY = 86400000;
const MARK = 36;
const claude = require('../../design/brand/agents/claude.png');
const grok = require('../../design/brand/agents/grokbot.png');
const serverIcon = require('../../design/icons/server20.png');
const externalIcon = require('../../design/icons/external-link16.png');

function CompanyMark({ name, id }: { name: string; id: string }) {
  const styles = useStyles(buildStyles);
  const logo = id === 'company:anthropic' ? claude : id === 'company:xai' ? grok : null;
  return (
    <View style={styles.mark} accessibilityElementsHidden>
      {logo ? <Image source={logo} style={styles.logo} /> : <Text style={styles.initial}>{Array.from(name)[0]}</Text>}
    </View>
  );
}

function ServerMark() {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.mark} accessibilityElementsHidden>
      <Image source={serverIcon} style={styles.server} />
    </View>
  );
}

export function ConsentSettings() {
  const consent = useConsent();
  const styles = useStyles(buildStyles);
  // 달력은 관리자가 날짜를 앞당기려 할 때만 연다. 화면의 주인은 회사 목록이다.
  const [scheduling, setScheduling] = useState(false);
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
    <View style={styles.page}>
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
          <ListRow title={local.label} detail={local.agents.join(', ')} leading={<ServerMark />} leadingWidth={MARK} />
        </GroupCard>
      )}
      {schedule && (
        <GroupCard testID="consent-schedule">
          <ListRow
            title={schedule.label}
            detail={[view.effective, schedule.answered].filter(Boolean).join(' · ')}
            testID="consent-schedule-open"
            {...(first <= limit
              ? { accessory: 'expand' as const, expanded: scheduling, onPress: () => setScheduling(open => !open) }
              : {})}
          />
          {scheduling && first <= limit && (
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
          {scheduling && when !== undefined && scheduleTime(data, when, now) && (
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
          {scheduling && (
            <View style={styles.apply}>
              <PrimaryButton
                label={schedule.label}
                busy={busy && !consent.pending}
                disabled={locked || when === undefined || !scheduleTime(data, when, now)}
                onPress={() => when !== undefined && void save(() => actions.schedule(data, when, Date.now()))}
              />
            </View>
          )}
        </GroupCard>
      )}
      <GroupCard>
        {Object.entries(settings.links).map(([path, label]) => (
          <ListRow
            key={path}
            title={label}
            accessibilityRole="link"
            trailing={<Image source={externalIcon} style={styles.external} />}
            onPress={() => {
              void Linking.openURL(`${server}/${path}`).catch(failed);
            }}
          />
        ))}
      </GroupCard>
    </View>
  );
}

function buildStyles(color: Palette) {
  return StyleSheet.create({
    // 카드는 폭 전체로 서고 가로 여백은 이 장이 진다. 묶음 사이는 설정 본 페이지와 같다.
    page: { gap: space.lg, paddingHorizontal: SAFE_GUTTER },
    apply: { padding: space.lg, paddingTop: space.sm },
    external: { width: 16, height: 16, tintColor: color.textMuted },
    server: { width: 20, height: 20, tintColor: color.textMuted },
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
