import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FlatList, Settings, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {Screen} from '../src/design/atoms';
import {AppBackground} from '../src/design/background/AppBackground';
import {usePalette} from '../src/design/theme';
import {conversationFloor} from '../src/features/conversation/bubble';
import {CONV} from '../src/features/conversation/convDesign';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {clearDraft, saveDraft} from '../src/features/conversation/drafts';
import {Timeline} from '../src/features/conversation/Timeline';
import {conversationTailHeight} from '../src/features/conversation/TypingBar';

// 내 말풍선 색 흐름과 입력창 밑으로 지나가는 목록(#8126). 실제 부품을 대화 화면과 같은 순서로 세운다.
//   -momoMeasure BUBBLE-FLOW[+n1000][+paged][+grow][+scroll<pt>][+row][+back][+run][+where]
const WS = '00000000-0000-7000-8000-000000008126';
const SELF = '00000000-0000-7000-8000-000000008127';
const PEER = '00000000-0000-7000-8000-000000008128';
const KEY = 'measure:bubble-flow';
const member = (id: string, displayName: string) =>
  ({id, displayName, handle: displayName, workspaceId: WS, kind: 'human', status: 'active', channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as unknown as RosterMember;
const PEOPLE = makeDirectory([member(SELF, '이도현'), member(PEER, '박서연')]);
const SAID = ['좋은 아침이에요', '오늘 공개 전에 확인할 것 세 가지만 정리해 주실 수 있어요?', '네! 배너, 받기 단추, 폰 글자 크기요', '배너는 낮과 밤 둘 다 봤고요, 받기 단추는 맥 두 종류에서 눌러 봤어요. 폰 글자 크기만 남았어요', '폰은 제가 볼게요', '고마워요', '글자 크게 해도 안 잘려요. 배너도 그대로고요', '그럼 오늘 다섯 시에 공개해요', '좋아요, 공지는 제가 쓸게요', '빠르다'];
const NOW = Date.now();
const all = (n: number): Message[] =>
  Array.from({length: n}, (_, i) => ({
    id: `00000000-0000-7000-8000-${String(100000 + i).padStart(12, '0')}`, channelId: 'flow', seq: i + 1, hlcTs: i + 1, hlcCount: 0,
    authorMemberId: (i * 7) % 5 < 3 ? SELF : PEER, type: 'text', body: `${i + 1}. ${SAID[(i * 3) % SAID.length]}`, state: 'sent', createdAtMs: NOW - (n - i) * 95_000,
  }) as unknown as Message);
const noop = () => {};
const done = async () => {};
const ACTIONS = {myMemberId: SELF, onToggleReaction: done, onEdit: done, onDelete: done, onTogglePin: done, onOpenThread: noop, onQuote: noop};

export function BubbleFlowSurface({flags}: {flags: string}): React.JSX.Element {
  const has = (f: string) => flags.split('+').includes(f);
  const num = (f: string, d: number) => Number(flags.split('+').find(x => new RegExp('^' + f + '\\d+$').test(x))?.slice(f.length) ?? d);
  const total = num('n', 60);
  const [every] = useState(() => all(total));
  const [from, setFrom] = useState(has('paged') ? Math.max(0, total - 50) : 0);
  const insets = useSafeAreaInsets();
  const pal = usePalette();
  const plain = pal.backdrop === 'canvas';
  const {fontScale} = useWindowDimensions();
  const listRef = useRef<FlatList<never> | null>(null);
  const metricsRef = useRef<{contentHeight: number; viewportHeight: number; offsetY: number} | null>(null);
  const [note, setNote] = useState('');
  useState(() => {
    if (has('grow')) saveDraft(KEY, '배포 순서 정리했어요.\n1) 서버를 먼저 올리고\n2) 앱은 그다음에 올려요\n3) 끝나면 여기에 남길게요');
    else clearDraft(KEY);
    return null;
  });
  const busy = useRef(false);
  const older = useCallback(() => {
    if (busy.current || !has('paged')) return;
    busy.current = true;
    setTimeout(() => {
      setFrom(at => Math.max(0, at - 50));
      setTimeout(() => (busy.current = false), 250);
    }, 120);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 재는 조건(flags)은 화면이 서 있는 동안 바뀌지 않는다
  }, []);
  useEffect(() => {
    const at = num('scroll', 0);
    if (at === 0) return undefined;
    const t = setTimeout(() => {
      const list = listRef.current as unknown as {_listRef?: {_scrollMetrics?: {offset: number}}; scrollToOffset: (p: object) => void} | null;
      list?.scrollToOffset({offset: Math.max(0, (list._listRef?._scrollMetrics?.offset ?? 0) - at), animated: false});
    }, 1800);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 재는 조건(flags)은 화면이 서 있는 동안 바뀌지 않는다
  }, []);
  useEffect(() => {
    if (!has('run')) return undefined;
    // 사람의 튕김을 흉내 낸 고른 밀기. 자바스크립트 장면 간격과 함께 적는다.
    let frame = 0;
    let last = 0;
    const gaps: number[] = [];
    const start = setTimeout(() => {
      const list = listRef.current as unknown as {_listRef?: {_scrollMetrics?: {offset: number}}; scrollToOffset: (p: object) => void} | null;
      let at = list?._listRef?._scrollMetrics?.offset ?? 0;
      const t0 = Date.now();
      const tick = (now: number) => {
        if (last) gaps.push(now - last);
        last = now;
        const t = Date.now() - t0;
        at += (Math.floor(t / 4000) % 2 ? 1 : -1) * 26;
        list?.scrollToOffset({offset: at, animated: false});
        if (t < 16000) frame = requestAnimationFrame(tick);
        else {
          gaps.sort((a, b) => a - b);
          const line = {flags, frames: gaps.length, p50: gaps[Math.floor(gaps.length / 2)], p95: gaps[Math.floor(gaps.length * 0.95)], late: gaps.filter(g => g > 25).length};
          setNote(JSON.stringify(line));
          const sink = Settings.get('momoGapSink');
          if (typeof sink === 'string' && sink !== '') void fetch(`http://${sink}/flow`, {method: 'POST', body: JSON.stringify(line)}).catch(noop);
        }
      };
      frame = requestAnimationFrame(tick);
    }, 4000);
    return () => {
      clearTimeout(start);
      cancelAnimationFrame(frame);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 재는 조건(flags)은 화면이 서 있는 동안 바뀌지 않는다
  }, []);
  useEffect(() => {
    if (!has('where')) return undefined;
    const sink = Settings.get('momoGapSink');
    const t = setTimeout(() => {
      const m = metricsRef.current;
      void fetch(`http://${String(sink)}/where`, {method: 'POST', body: JSON.stringify({flags, m, left: m ? Math.round(m.contentHeight - m.viewportHeight - m.offsetY) : null})}).catch(noop);
    }, 4000);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 재는 조건(flags)은 화면이 서 있는 동안 바뀌지 않는다
  }, []);
  const inset = insets.top + CONV.headHeight;
  return (
    <Screen style={(plain ? {paddingTop: 0, experimental_backgroundImage: `linear-gradient(180deg, ${pal.canvasTop} 0%, ${conversationFloor(pal)} 25%)`} : {paddingTop: 0}) as never}>
      <AppBackground />
      <ConversationLayout
        floor={plain ? conversationFloor(pal) : undefined}
        list={
          <Timeline
            messages={every.slice(from)} directory={PEOPLE} actions={ACTIONS} status="ready" channelKind="dm" channelId="flow" myMemberId={SELF} nowMs={NOW} jumpPills
            listRef={listRef as never} metricsRef={metricsRef as never} contentTopInset={inset} topPillInset={inset} tailGap={conversationTailHeight(fontScale)} reachedStart={from === 0} onStartReached={older}
          />
        }
        composer={<Composer recipient="person" channelLabel="박서연" directory={PEOPLE} draftKey={KEY} attachmentTarget={{workspaceId: WS, channelId: 'flow'}} onSend={noop} />}
      />
      <View style={styles.head} pointerEvents="box-none">
        <ConversationHeader title="박서연" kind="dm" peerId={PEER} peerStatusTone="ok" peerStatusLabel="온라인" directory={PEOPLE} onBack={noop} onOpenMenu={noop} onOpenInfo={noop} onOpenSearch={noop} railStatus="connected" />
      </View>
      {note ? <Text testID="flow-note" style={styles.note}>{note}</Text> : null}
    </Screen>
  );
}
const styles = StyleSheet.create({head: {position: 'absolute', left: 0, right: 0, top: 0}, note: {position: 'absolute', top: 120, left: 8, right: 8, fontSize: 11, color: '#fff', backgroundColor: '#000'}});
