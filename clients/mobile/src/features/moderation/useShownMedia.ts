import type {ChannelMediaItem} from '@momo/core/features/attachments/channelMedia';
import type {HiddenVerdict} from '@momo/core/features/moderation/hidden';
import {useCallback, useMemo} from 'react';

import {useHiddenVerdict} from './hiddenContext';

/**
 * 대화의 사진 · 동영상 모음에서 가린 글의 것(ADR-0241 D5). 격자에서는 제자리에 무늬 칸으로 서고(받지도 부르지도 않는다), 크게 보기에는 넣지
 * 않는다: 넘길 때 건너뛰고 「N / 전체」에서도 뺀다.
 */
export function useShownMedia({items, total}: {items: readonly ChannelMediaItem[]; total: number | null}): {
  veilOf: (entry: ChannelMediaItem) => HiddenVerdict;
  shown: readonly ChannelMediaItem[];
  shownTotal: number;
} {
  const verdictOf = useHiddenVerdict();
  const veilOf = useCallback((entry: ChannelMediaItem) => verdictOf(entry.message.id, entry.message), [verdictOf]);
  const shown = useMemo(() => items.filter(entry => veilOf(entry) === null), [items, veilOf]);
  return {veilOf, shown, shownTotal: total === null ? shown.length : total - (items.length - shown.length)};
}
