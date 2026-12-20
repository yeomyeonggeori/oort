import {mergeResolvedMessageRefs, pendingOriginRefMessageIds, type OriginRefMessageShape, type ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {channelLabelParts, memberFor, memberNameParts, type Directory} from '@momo/core/features/workspace/directory';
import type {LocaleService} from '@momo/core/i18n';
import {ApiError, resolveVisibleOriginRefs, uuidEq, type Channel} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {HEAD_MAX_SCALE} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useRosterServerSnapshot} from '../workspace/queries';

export interface OriginLineCopy { visual: string; spoken: string; muted: boolean; }
export const EMPTY_ORIGIN_REFS: ReadonlyMap<string, readonly ResolvedMessageRef[]> = new Map();
type Format = LocaleService['formatMessage'];

function requesterText(id: string | undefined, dir: Directory, me: string | undefined, fm: Format): string {
  const t = id?.trim();
  if (!t) return fm('timeline.origin.requesterAnonymous');
  if (me !== undefined && uuidEq(t, me)) return fm('timeline.origin.requesterSelf');
  if (dir.members.length === 0) return fm('timeline.origin.requesterAnonymous');
  const m = memberFor(dir, t);
  if (!m || m.displayName.trim() === '') return fm('timeline.origin.requesterGone');
  const p = memberNameParts(dir, t, m.displayName);
  return fm('timeline.origin.requester', {name: p.handle ? `${p.name} ${p.handle}` : p.name});
}

export function originLineCopy(ref: ResolvedMessageRef, ctx: {directory: Directory; channels?: readonly Channel[]; myMemberId?: string; formatMessage: Format}): OriginLineCopy {
  const {directory: dir, channels, myMemberId: me, formatMessage: fm} = ctx;
  const who = requesterText(ref.onBehalfOfMemberId, dir, me, fm);
  const plain = (where: string): OriginLineCopy => ({visual: fm('timeline.origin.linePlain', {who, where}), spoken: [who, where].join(', '), muted: true});
  if (ref.state === 'hidden') return plain(fm('timeline.sentPlaces.hidden'));
  if (ref.state === 'deleted') return plain(fm('timeline.origin.deleted'));
  const ch = ref.channelId ? channels?.find(c => uuidEq(c.id, ref.channelId)) : undefined;
  if (!ch || (ch.kind === 'dm' && !me)) return plain(fm('timeline.sentPlaces.hidden'));
  const p = channelLabelParts(fm, ch, dir, me ?? '');
  const where = ch.kind === 'dm' ? (p.kind === 'peer' ? fm('timeline.origin.dm', {name: p.handle ? `${p.text} ${p.handle}` : p.text}) : p.text) : (ref.rootId ? fm('timeline.origin.channelThread', {channel: p.text}) : `#${p.text}`);
  return {visual: fm('timeline.origin.lineReady', {who, where}), spoken: [who, where].join(', '), muted: false};
}

export function OriginLine({originRef, directory, channels, myMemberId, end = false}: {
  originRef: ResolvedMessageRef | undefined; directory: Directory; channels?: readonly Channel[]; myMemberId?: string; end?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles), formatMessage = useFormatMessage();
  if (originRef === undefined) return (<View style={[styles.row, end && styles.rowEnd]} testID="origin-line-pending"><Text accessibilityElementsHidden importantForAccessibility="no-hide-descendants" maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={[styles.text, styles.hold]} testID="origin-line-hold">{'\u00A0'}</Text></View>);
  const copy = originLineCopy(originRef, {directory, channels, myMemberId, formatMessage});
  return (<View accessible accessibilityLabel={copy.spoken} style={[styles.row, end && styles.rowEnd]} testID="origin-line"><Text ellipsizeMode="tail" maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={[styles.text, copy.muted && styles.muted]} testID="origin-line-text">{copy.visual}</Text></View>);
}

export function useOriginRefs(workspaceId: string, channelId: string | null, viewerMemberId: string) {
  const {authDeniedAtSeq} = useRosterServerSnapshot(workspaceId);
  const [originRefs, setOriginRefs] = useState(EMPTY_ORIGIN_REFS);
  const mapRef = useRef(originRefs), seenRef = useRef(new Set<string>()), genRef = useRef(0), controllersRef = useRef(new Set<AbortController>()), wsRef = useRef(workspaceId);
  wsRef.current = workspaceId;
  const reset = useCallback(() => {
    genRef.current += 1; for (const c of controllersRef.current) c.abort();
    controllersRef.current.clear(); seenRef.current = new Set(); mapRef.current = EMPTY_ORIGIN_REFS; setOriginRefs(EMPTY_ORIGIN_REFS);
  }, []);
  useEffect(() => {
    const controllers = controllersRef.current; reset();
    return () => { genRef.current += 1; for (const c of controllers) c.abort(); controllers.clear(); };
  }, [workspaceId, channelId, viewerMemberId, authDeniedAtSeq, reset]);
  const clearMessage = useCallback((id: string) => {
    const k = id.toLowerCase(); seenRef.current.delete(k);
    if (!mapRef.current.has(k)) return;
    const next = new Map(mapRef.current); next.delete(k); mapRef.current = next; setOriginRefs(next);
  }, []);
  const resolveVisible = useCallback((visible: readonly OriginRefMessageShape[]) => {
    const ids = pendingOriginRefMessageIds(visible, seenRef.current);
    if (ids.length === 0) return;
    const wanted = new Set(ids.map(id => id.toLowerCase())), batch: OriginRefMessageShape[] = [];
    for (const m of visible) { const k = m.id.trim().toLowerCase(); if (wanted.delete(k)) { seenRef.current.add(k); batch.push(m); } }
    const gen = genRef.current, controller = new AbortController(); controllersRef.current.add(controller);
    void resolveVisibleOriginRefs(wsRef.current, batch, undefined, {signal: controller.signal})
      .then(res => { if (genRef.current === gen && !controller.signal.aborted && Object.keys(res.refs).length > 0) { const next = mergeResolvedMessageRefs(mapRef.current, res); mapRef.current = next; setOriginRefs(next); } })
      .catch(err => { if (genRef.current === gen && !controller.signal.aborted && err instanceof ApiError && (err.status === 401 || err.status === 403)) reset(); })
      .finally(() => { controllersRef.current.delete(controller); });
  }, [reset]);
  return {originRefs, resolveVisible, clearMessage, reset};
}

const buildStyles = (color: Palette) => StyleSheet.create({
  row: {alignSelf: 'flex-start', maxWidth: '100%'}, rowEnd: {alignSelf: 'flex-end'},
  text: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontWeight: '600'}, muted: {fontWeight: '400'}, hold: {opacity: 0},
});
