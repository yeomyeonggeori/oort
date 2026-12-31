import {cancelFailureOutcomeWith, type CancelWording} from '@momo/core/features/agents/runCancel';
import type {MessageService} from '@momo/core/i18n/types';

export function stopWords(t: MessageService['formatMessage'], queued: boolean): CancelWording {
  const action = t(queued ? 'timeline.delete.cancel' : 'timeline.requestCard.stop');
  const keep = t('timeline.requestCard.stopKeep');
  const confirm = queued ? [t('mobile.home.cancelAsk'), t('mobile.home.cancelDetail')].join(' ') : t('timeline.requestCard.stopConfirm');
  const other = t(queued ? 'mobile.home.cancelFailed' : 'timeline.requestCard.stopFailed');
  const forbidden = t(queued ? 'mobile.home.cancelForbidden' : 'timeline.requestCard.stopForbidden');
  return {
    action, commit: action, regionName: action, keep, dismissName: keep, armHint: confirm,
    armName: t(queued ? 'mobile.home.cancelAsk' : 'timeline.requestCard.stopAsk'),
    busy: t(queued ? 'mobile.home.cancelBusy' : 'timeline.requestCard.stopBusy'),
    announce: sentence => sentence, consequence: () => confirm,
    receipt: (result, name) => result.linkedWorkSessionIds.length && !result.workSessionsTerminated
      ? t('timeline.requestCard.stopReceiptLinked', {name, count: result.linkedWorkSessionIds.length})
      : queued ? t('timeline.agentRail.cancelled', {name}) : t('timeline.requestCard.stopReceipt', {name}),
    failure: (format, error) => {
      const outcome = cancelFailureOutcomeWith(format, error, {forbidden, other, gone: other, tooMany: other, server: other, network: () => other});
      return outcome.kind === 'alreadyOver' ? {...outcome, sentence: t(queued ? 'mobile.home.cancelOver' : 'timeline.requestCard.stopOver')} : outcome;
    },
  };
}

