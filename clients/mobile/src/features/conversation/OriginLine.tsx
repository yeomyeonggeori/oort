import {mergeResolvedMessageRefs, originRefStub, pendingOriginRefMessageIds, resolvedOriginRef, type OriginRefMessageShape, type ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {channelLabelParts, labelName, labelSpoken, memberFor, memberNameParts, type Directory} from '@momo/core/features/workspace/directory';
import type {LocaleService} from '@momo/core/i18n';
import {resolveVisibleOriginRefs, uuidEq, type Channel} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {HEAD_MAX_SCALE} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useHiddenVerdict, type Said} from '../moderation/hiddenContext';
import {
  getRosterServerSnapshot,
  getWorkspaceAuthSnapshot,
  isWorkspaceAuthStale,
  nextWorkspaceAuthSeq,
  recordWorkspaceAuthDenial,
  useRosterServerSnapshot,
  useWorkspaceAuthSnapshot,
} from '../workspace/queries';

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

export function originLineCopy(ref: ResolvedMessageRef, ctx: {
  directory: Directory; channels?: readonly Channel[]; myMemberId?: string; formatMessage: Format;
  /** 부탁한 글이 가린 글이다: 그 사람의 이름도 가린다(ADR-0241 D5). */
  hidden?: boolean;
}): OriginLineCopy {
  const {directory: dir, channels, myMemberId: me, formatMessage: fm} = ctx;
  const who = requesterText(ctx.hidden ? undefined : ref.onBehalfOfMemberId, dir, me, fm);
  const plain = (where: string): OriginLineCopy => ({visual: fm('timeline.origin.linePlain', {who, where}), spoken: [who, where].join(', '), muted: true});
  if (ref.state === 'hidden') return plain(fm('timeline.sentPlaces.hidden'));
  const ch = ref.channelId ? channels?.find(c => uuidEq(c.id, ref.channelId)) : undefined;
  if (!ch || (ch.kind === 'dm' && !me)) return plain(fm('timeline.sentPlaces.hidden'));
  if (ref.state === 'deleted') return plain(fm('timeline.origin.deleted'));
  const p = channelLabelParts(fm, ch, dir, me ?? '');
  // 에이전트가 함께 있는 대화도 그 사람과의 대화다. 함께 있는 에이전트는 문장 뒤에 붙는다(「윤서 님과의 대화, 코메토 함께」, #8126). 웹의 출처 줄과 같다.
  const where = ch.kind === 'dm' ? labelSpoken(fm, p, dir, p.kind === 'peer' || p.person !== undefined ? fm('timeline.origin.dm', {name: labelName(p)}) : p.text) : (ref.rootId ? fm('timeline.origin.channelThread', {channel: p.text}) : `#${p.text}`);
  return {visual: fm('timeline.origin.lineReady', {who, where}), spoken: [who, where].join(', '), muted: false};
}

/** 출처 줄이 가리키는 글을 쓴 사람과 부탁한 사람. */
export const saidOfOrigin = (ref: ResolvedMessageRef | null | undefined): Said => ({authorMemberId: ref?.authorMemberId, requesterMemberId: ref?.onBehalfOfMemberId});

export function OriginLine({originRef, directory, channels, myMemberId, end = false}: {
  originRef: ResolvedMessageRef | undefined; directory: Directory; channels?: readonly Channel[]; myMemberId?: string; end?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles), formatMessage = useFormatMessage();
  const hidden = useHiddenVerdict()(originRef?.messageId, saidOfOrigin(originRef)) !== null;
  if (originRef === undefined) return (<View style={[styles.row, end && styles.rowEnd]} testID="origin-line-pending"><Text accessibilityElementsHidden importantForAccessibility="no-hide-descendants" maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={[styles.text, styles.hold]} testID="origin-line-hold">{'\u00A0'}</Text></View>);
  const copy = originLineCopy(originRef, {directory, channels, myMemberId, formatMessage, hidden});
  return (<View accessible accessibilityLabel={copy.spoken} style={[styles.row, end && styles.rowEnd]} testID="origin-line"><Text ellipsizeMode="tail" maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={1} style={[styles.text, copy.muted && styles.muted]} testID="origin-line-text">{copy.visual}</Text></View>);
}

export function useOriginRefs(workspaceId: string, channelId: string | null, viewerMemberId: string) {
  const rosterServer = useRosterServerSnapshot(workspaceId);
  const wsAuth = useWorkspaceAuthSnapshot(workspaceId);
  const scope = `${workspaceId}\0${channelId ?? ''}\0${viewerMemberId}`;
  const [originState, setOriginState] = useState<{
    scope: string;
    invalidatedAtSeq: number;
    refs: ReadonlyMap<string, readonly ResolvedMessageRef[]>;
  }>(() => ({scope, invalidatedAtSeq: wsAuth.invalidatedAtSeq, refs: EMPTY_ORIGIN_REFS}));
  const mapRef = useRef(EMPTY_ORIGIN_REFS);
  const mapMetaRef = useRef({scope, invalidatedAtSeq: wsAuth.invalidatedAtSeq});
  const seenRef = useRef(new Set<string>());
  const genRef = useRef(0);
  const lastResetSeqRef = useRef(0);
  const lastAppliedInvalidatedRef = useRef(wsAuth.invalidatedAtSeq);
  const prevScopeRef = useRef(scope);
  const controllersRef = useRef(new Set<AbortController>());
  const wsRef = useRef(workspaceId);
  const scopeRef = useRef(scope);
  wsRef.current = workspaceId;
  scopeRef.current = scope;
  const syncRefStorage = useCallback((ws: string, currentScope: string) => {
    const inv = getWorkspaceAuthSnapshot(ws).invalidatedAtSeq;
    if (mapMetaRef.current.scope !== currentScope || mapMetaRef.current.invalidatedAtSeq !== inv) {
      mapRef.current = EMPTY_ORIGIN_REFS;
      seenRef.current = new Set();
      mapMetaRef.current = {scope: currentScope, invalidatedAtSeq: inv};
    }
    return inv;
  }, []);
  const resetWithSeq = useCallback((minSeq: number) => {
    genRef.current += 1;
    lastResetSeqRef.current = Math.max(lastResetSeqRef.current, minSeq);
    for (const c of controllersRef.current) c.abort();
    controllersRef.current.clear();
    seenRef.current = new Set();
    mapRef.current = EMPTY_ORIGIN_REFS;
    const inv = getWorkspaceAuthSnapshot(wsRef.current).invalidatedAtSeq;
    mapMetaRef.current = {scope: scopeRef.current, invalidatedAtSeq: inv};
    setOriginState({scope: scopeRef.current, invalidatedAtSeq: inv, refs: EMPTY_ORIGIN_REFS});
  }, []);
  const reset = useCallback(() => {
    resetWithSeq(nextWorkspaceAuthSeq());
  }, [resetWithSeq]);
  useEffect(() => {
    const controllers = controllersRef.current;
    const scopeChanged = prevScopeRef.current !== scope;
    const invChanged = lastAppliedInvalidatedRef.current !== wsAuth.invalidatedAtSeq;
    prevScopeRef.current = scope;
    lastAppliedInvalidatedRef.current = wsAuth.invalidatedAtSeq;
    if (scopeChanged) {
      resetWithSeq(nextWorkspaceAuthSeq());
    } else if (invChanged) {
      resetWithSeq(wsAuth.invalidatedAtSeq);
    }
    return () => {
      genRef.current += 1;
      for (const c of controllers) c.abort();
      controllers.clear();
    };
  }, [scope, wsAuth.invalidatedAtSeq, resetWithSeq]);
  const acceptInline = useCallback((messages: readonly OriginRefMessageShape[], startedAtSeq: number) => {
    const ws = wsRef.current, currentScope = scopeRef.current;
    if (isWorkspaceAuthStale(ws, startedAtSeq) || startedAtSeq <= lastResetSeqRef.current) return;
    const inv = syncRefStorage(ws, currentScope);
    let next: Map<string, readonly ResolvedMessageRef[]> | null = null;
    for (const m of messages) {
      const stub = originRefStub(m);
      if (!stub || m.resolvedRefs === undefined) continue;
      if (resolvedOriginRef(m) == null) continue;
      const k = m.id.trim().toLowerCase();
      if (!k) continue;
      seenRef.current.add(k);
      if (next === null) next = new Map(mapRef.current);
      next.set(k, m.resolvedRefs);
    }
    if (next !== null) {
      mapRef.current = next;
      setOriginState({scope: currentScope, invalidatedAtSeq: inv, refs: next});
    }
  }, [syncRefStorage]);
  const clearMessage = useCallback((id: string) => {
    const k = id.toLowerCase(); seenRef.current.delete(k);
    if (!mapRef.current.has(k)) return;
    const next = new Map(mapRef.current); next.delete(k); mapRef.current = next;
    setOriginState(s => (s.scope === scopeRef.current ? {...s, refs: next} : s));
  }, []);
  const resolveVisible = useCallback((visible: readonly OriginRefMessageShape[]) => {
    const ws = wsRef.current, currentScope = scopeRef.current;
    if (getRosterServerSnapshot(ws).authDeniedAtSeq !== null) return;
    const inv = syncRefStorage(ws, currentScope);
    const startedAtSeq = nextWorkspaceAuthSeq();
    if (startedAtSeq <= inv) return;
    const ignoreInline = inv > 0;
    const ids = pendingOriginRefMessageIds(visible, seenRef.current, {ignoreInline});
    if (ids.length === 0) return;
    const wanted = new Set(ids.map(id => id.toLowerCase())), batch: OriginRefMessageShape[] = [];
    for (const m of visible) { const k = m.id.trim().toLowerCase(); if (wanted.delete(k)) { seenRef.current.add(k); batch.push(m); } }
    const gen = genRef.current, controller = new AbortController(); controllersRef.current.add(controller);
    void resolveVisibleOriginRefs(ws, batch, undefined, {signal: controller.signal, ignoreInline})
      .then(res => {
        if (genRef.current !== gen || controller.signal.aborted || scopeRef.current !== currentScope) return;
        if (isWorkspaceAuthStale(ws, startedAtSeq) || startedAtSeq <= lastResetSeqRef.current) return;
        if (Object.keys(res.refs).length > 0) {
          const currentInv = syncRefStorage(ws, currentScope);
          const next = mergeResolvedMessageRefs(mapRef.current, res);
          mapRef.current = next;
          setOriginState({scope: currentScope, invalidatedAtSeq: currentInv, refs: next});
        }
      })
      .catch(err => {
        if (genRef.current !== gen || controller.signal.aborted || scopeRef.current !== currentScope) return;
        const seq = recordWorkspaceAuthDenial(ws, err);
        if (seq !== null) {
          lastAppliedInvalidatedRef.current = seq;
          resetWithSeq(seq);
        }
      })
      .finally(() => { controllersRef.current.delete(controller); });
  }, [resetWithSeq, syncRefStorage]);
  const originRefs =
    rosterServer.authDeniedAtSeq !== null ||
    originState.scope !== scope ||
    originState.invalidatedAtSeq !== wsAuth.invalidatedAtSeq
      ? EMPTY_ORIGIN_REFS
      : originState.refs;
  return {originRefs, acceptInline, resolveVisible, clearMessage, reset};
}

const buildStyles = (color: Palette) => StyleSheet.create({
  row: {alignSelf: 'flex-start', maxWidth: '100%'}, rowEnd: {alignSelf: 'flex-end'},
  text: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontWeight: '600'}, muted: {fontWeight: '400'}, hold: {opacity: 0},
});
