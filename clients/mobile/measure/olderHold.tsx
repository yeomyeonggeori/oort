import type {PendingMessage} from '@momo/core/features/timeline/model';
import type {UnfurlMap} from '@momo/core/features/timeline/unfurl';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Message, RosterMember} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Animated, Easing, Keyboard, Settings, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import type {FlatList, LayoutChangeEvent, TextInput} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {Screen} from '../src/design/atoms';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {CONV} from '../src/features/conversation/convDesign';
import {clearDraft} from '../src/features/conversation/drafts';
import {Timeline} from '../src/features/conversation/Timeline';
import type {PillState, ScrollLogEntry, TimelineGeometry, TimelineJump} from '../src/features/conversation/Timeline';
import {conversationTailHeight} from '../src/features/conversation/TypingBar';
import {forgetUnfurlHeight} from '../src/features/conversation/unfurlReserve';
import {HiddenContext, NO_HIDING, type HiddenReports} from '../src/features/moderation/hiddenContext';
import {usePinnedServerBase} from './stubServerBase';

// =============================================================================
// 지난 글이 앞에 붙을 때 보던 글이 가만히 있는가 (#5641).
//
//   node measure/older-hold.mjs run --udid <내 시뮬레이터> --metro <내 Metro 포트> --out <폴더>
//
// 목록 부품이 실제로 셈하는 자리는 jest 가 못 본다(레이아웃이 없다). 그래서 대화 화면과 같은 모양(떠 있는 머리 · 목록 · 입력창)에 진짜 `Timeline` 을
// 세우고, 장면은 바깥 스크립트가 준다: 이 화면은 싱크(`-momoGapSink 127.0.0.1:<포트>`)에서 할 일을 하나씩 받아 그대로 하고 잰 값을 돌려준다. 장면과
// 판정은 `older-hold.mjs` 가 갖는다.
//
// 자는 **글의 아래 끝**(`foot`)이다. 옛 쪽이 붙으면 맨 위 글이 이름 줄을 잃어 줄의 위 끝은 내려오는 것이 맞고, 글이 놓인 아래 끝은 그대로여야 한다.
// `measureInWindow` 는 새 배치와 옛 민 양을 섞어 읽는 순간이 있어서(커밋 직후 한두 프레임) 판정은 가라앉은 뒤의 값으로 하고, 가는 동안은 스크립트가 찍은
// 영상으로 본다. 인물 · 글은 모두 지어낸 것이다.
// =============================================================================

const WS = '00000000-0000-7000-8000-000000564100';
const SELF = '00000000-0000-7000-8000-000000564101';
const A = '00000000-0000-7000-8000-000000564102';
const B = '00000000-0000-7000-8000-000000564103';
const AGENT = '00000000-0000-7000-8000-000000564104';
const person = (id: string, displayName: string, handle: string, kind: 'human' | 'agent' = 'human') =>
  ({id, workspaceId: WS, kind, status: 'active', displayName, handle, channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as unknown as RosterMember;
const DIRECTORY = makeDirectory([
  person(SELF, '이하늘', 'haneul'),
  person(A, '이도현', 'dohyun'),
  person(B, '박서연', 'seoyeon'),
  person(AGENT, '코메토', 'cometto', 'agent'),
]);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PAGE = 50;
/** 처음 든 쪽의 첫 글. 옛 쪽은 이 앞이다. */
const FIRST = 1001;
/** 오늘 0시 10분. 네 분에 한 글이라 쪽 여섯이 한 날에 든다. */
const MORNING = new Date().setHours(0, 10, 0, 0);
const NIGHT = MORNING + 23 * 60 * MINUTE;

/**
 * 붙는 쪽과 처음 든 쪽이 만나는 모양.
 *   turn    두 사람이 번갈아 말한다(같은 날)          newday  옛 쪽은 다른 날이다
 *   join    1000번과 1001번이 한 사람의 이어지는 말     reply   1001번이 1000번을 인용한 에이전트의 답(붙으면 인용을 걷는다) · 답글 줄이 달린 글들
 *   media   옛 쪽의 끝이 사진 · 링크 카드 · 파일 · 승인 카드 · 코드            card    1000번의 링크 카드가 글보다 1초 늦게 온다
 *   unread  든 글이 모두 안 읽음이라 구분선이 맨 위에 있다    fold    1001번이 1000번 승인 카드의 도구 결과다(붙으면 줄이 없어진다)
 *   deleted 998 ~ 1002번이 한 사람의 지운 글이다(한 줄로 접힌다)  tall    1001번이 한 화면보다 길다
 *   hidden  998 ~ 1002번은 내가 신고해 가린 글이다(쪽이 갈리는 곳에 걸쳐 한 줄로 겹친다)
 *   solo · few  처음 든 쪽에 보이는 글이 하나 · 일곱뿐이다(나머지는 스레드 답글). few 는 맨 아래도 맨 위 근처라 조금만 움직여도 옛 쪽을 부른다
 *   thin    옛 쪽마다 보이는 글이 둘뿐이다(나머지는 스레드 답글)     brief   한 마디씩 주고받은 짧은 대화. 모두 안 읽음이다
 *   sparse  쪽마다 보이는 글이 셋뿐이라 옛 쪽이 붙어도 화면을 못 채운다(나머지는 스레드 답글)    bulge  그런데 옛 쪽의 끝 글이 길어 화면을 넘긴다
 *   rooted  스레드처럼 맨 앞 글은 그대로이고 옛 글이 그 바로 뒤로 끼어든다
 */
type Kind = 'turn' | 'newday' | 'join' | 'reply' | 'media' | 'card' | 'unread' | 'fold' | 'deleted' | 'hidden' | 'tall' | 'solo' | 'few' | 'brief' | 'thin' | 'sparse' | 'bulge' | 'rooted';

const WORDS = '회의실은 삼층으로 잡아 두었어요 오후 세 시에 봬요 자료는 공유 폴더에 올렸고 빠진 표는 저녁까지 채워 둘게요 궁금한 점은 여기 남겨 주세요 좋아요 그렇게 해요 확인했어요'.split(' ');
/** 글마다 길이와 낱말이 다르다. 같은 모양이 되풀이되면 영상에서 얼마나 밀렸는지 셀 수 없다. */
function bodyOf(seq: number): string {
  const words = 1 + ((seq * 7919) % 97) % 23;
  return seq + '번 ' + Array.from({length: words}, (_, i) => WORDS[(seq * 31 + i * 17 + ((seq * i) % 11)) % WORDS.length]).join(' ');
}
const idOf = (seq: number) => '00000000-0000-7000-8000-00005641' + String(seq).padStart(4, '0');

/** 쪽이 갈리는 곳(1000번과 1001번 사이)에 걸친 가린 글. */
const HIDDEN: HiddenReports = {...NO_HIDING, book: {reported: new Set([998, 999, 1000, 1001, 1002].map(idOf))}, canReport: true};
const NOT_HIDDEN: HiddenReports = {...HIDDEN, book: {reported: new Set()}};

function make(kind: Kind, channelId: string, dm: boolean, seq: number): Message {
  const others = dm ? [A, SELF] : [A, B];
  const pairs = kind === 'join';
  const base = {
    id: idOf(seq), channelId, seq, hlcTs: seq, hlcCount: 0, type: 'text', body: bodyOf(seq), state: 'sent',
    authorMemberId: others[pairs ? Math.floor(seq / 2) % 2 : seq % 2],
    createdAtMs: MORNING + (seq - 801) * 4 * MINUTE + (kind === 'newday' ? (Math.floor((seq - 1) / PAGE) - (FIRST - 1) / PAGE) * DAY : 0) - (pairs && seq % 2 === 1 ? 4 * MINUTE - 20_000 : 0),
  } as unknown as Message;
  const lines = (count: number) => Array.from({length: count}, (_, i) => i + 1 + '째 줄이에요. ' + bodyOf(i + 3)).join('\n');
  const sparse = kind === 'sparse' || kind === 'bulge';
  if (kind === 'brief' || sparse) {
    if (kind === 'bulge' && seq === 1000) return {...base, body: lines(6)};
    // 쪽의 첫 글 하나에 나머지가 답글로 접힌다. 그 뒤로 한 마디가 이어진다.
    const first = seq - ((seq - FIRST) % PAGE + PAGE) % PAGE;
    const folded = sparse && seq > first && seq - first < PAGE - 2 && seq < FIRST + PAGE;
    return {...base, body: ['네', '좋아요', '그래요', '봤어요'][seq % 4], ...(folded ? {rootId: idOf(first)} : {}), ...(sparse && seq === first ? {thread: {reply_count: PAGE - 3, last_reply_seq: seq + PAGE - 3, last_reply_at: base.createdAtMs + MINUTE, participant_ids: [A, B], participant_count: 2}} : {})} as Message;
  }
  const thread = (count: number) => ({reply_count: count, last_reply_seq: seq + 1, last_reply_at: base.createdAtMs + MINUTE, participant_ids: [A, B], participant_count: 2});
  const photo = (n: number) => Array.from({length: n}, (_, i) => ({id: 'att-' + seq + '-' + i, name: '시안-' + i + '.png', mime: 'image/png', sizeBytes: 48_000, media: {width: 1200, height: 900}}));
  if (kind === 'reply') {
    if (seq === FIRST) return {...base, authorMemberId: AGENT, replyToId: idOf(seq - 1), replyTo: {id: idOf(seq - 1), seq: seq - 1, authorMemberId: A, type: 'text', body: bodyOf(seq - 1), state: 'sent'}} as Message;
    if (seq % 4 === 0) return {...base, thread: thread(3)} as Message;
    if (seq % 9 === 0) return {...base, replyToId: idOf(seq - 6), replyTo: {id: idOf(seq - 6), seq: seq - 6, authorMemberId: B, type: 'text', body: bodyOf(seq - 6), state: 'sent'}} as Message;
  }
  if (seq === LINK_AT[kind]) return {...base, body: '참고한 글이에요 https://design.example/post'};
  if (kind === 'media') {
    if (seq === 1000 || seq === 993) return {...base, body: '', attachments: photo(1)} as unknown as Message;
    if (seq === 998) return {...base, attachments: photo(3)} as unknown as Message;
    if (seq === 997) return {...base, attachments: [{id: 'att-file', name: '배포-글-2판.pdf', mime: 'application/pdf', sizeBytes: 5_000}]} as Message;
    if (seq === 996) return {...base, ...card('ap-996', 'pending')} as Message;
    if (seq === 995) return {...base, body: '```\nconst gap = 20;\nlist.padBottom = gap;\n```'};
  }
  if (kind === 'fold') {
    if (seq === 1000) return {...base, ...card('ap-1000', 'approved', 'call-1')} as Message;
    if (seq === FIRST) return {...base, authorMemberId: AGENT, type: 'tool_result', body: '', props: {call_id: 'call-1', output: '문서 세 건을 찾았어요', is_error: false}} as unknown as Message;
  }
  if (kind === 'deleted' && seq >= 998 && seq <= 1002) return {...base, authorMemberId: A, state: 'deleted', body: undefined, createdAtMs: MORNING + (998 - 801) * 4 * MINUTE + (seq - 998) * 10_000} as Message;
  if (kind === 'tall' && seq === FIRST) return {...base, body: lines(45)};
  if (kind === 'thin' && seq < FIRST) return seq % 25 === 0 ? ({...base, thread: thread(24)} as Message) : ({...base, rootId: idOf(Math.ceil(seq / 25) * 25)} as Message);
  if (kind === 'few' && seq >= FIRST) return (seq - FIRST) % 8 === 0 ? ({...base, thread: thread(7)} as Message) : ({...base, rootId: idOf(seq - ((seq - FIRST) % 8))} as Message);
  if (kind === 'solo' && seq >= FIRST) return seq === FIRST ? ({...base, thread: thread(49)} as Message) : ({...base, rootId: idOf(FIRST)} as Message);
  return base;
}
function card(approvalId: string, status: string, callId?: string): object {
  return {
    authorMemberId: AGENT, type: 'approval_request', body: '승인 요청: 문서 찾기',
    props: {approval_id: approvalId, approval_status: status, action_type: callId ? 'tool_call' : 'workspace_action', ...(callId ? {call_id: callId} : {}), title: '문서에서 찾아볼까요?', summary: '공유 폴더의 문서 세 건을 읽어요.', intent: '문서 찾기'},
  };
}
/** 링크 카드가 늦게 오는 글. */
const LINK_AT: {[K in Kind]?: number} = {media: 999, card: 1000};
const linkCard = (seq: number) =>
  ({[idOf(seq)]: [{id: 'card-' + seq, messageId: idOf(seq), url: 'https://design.example/post', status: 'ok', title: '첫 화면 문구를 쓰는 다섯 가지 방법', description: '읽는 사람이 한 번에 알아듣는 문장', domain: 'design.example'}]}) as unknown as UnfurlMap;

/** 할 일 하나 = [이름, 값]. 뜻은 아래 `run` 의 갈래에 있다. */
type Step = [string, (string | number | boolean)?];
interface Job {
  id: string;
  kind: Kind;
  dm?: boolean;
  /** 처음 든 글 수(기본 한 쪽). 쪽보다 적으면 짧은 대화이고, 앞에 더 받을 것이 없다. */
  held?: number;
  steps: Step[];
}
interface Reading {
  tag: string;
  seq: number;
  y: number | null;
  foot: number | null;
  offset: number;
  content: number;
  view: number;
  pill: boolean;
  asked: number;
  pages: number;
  kb: number;
}

const sink = Settings.get('momoGapSink') as string | undefined;
async function talk(path: string, body: unknown): Promise<unknown> {
  try {
    const answer = await fetch('http://' + sink + path, {method: 'POST', body: JSON.stringify(body)});
    return await answer.json();
  } catch {
    return null;
  }
}
const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const frame = () => new Promise<number>(done => requestAnimationFrame(() => done(Date.now())));
const round = (value: number) => Math.round(value * 100) / 100;

function Stage({job, index, onDone}: {job: Job; index: number; onDone: () => void}): React.JSX.Element {
  const {fontScale} = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const dm = job.dm === true;
  const held = job.held ?? PAGE;
  const channelId = 'older-hold-' + index;
  const of = useCallback((seq: number) => make(job.kind, channelId, dm, seq), [job.kind, channelId, dm]);
  const [head, setHead] = useState<number>(CONV.headHeight);
  const [state, setState] = useState(() => ({
    messages: [...(job.kind === 'rooted' ? [of(700)] : []), ...Array.from({length: held}, (_, i) => of(FIRST + i))],
    loadingOlder: false,
    reachedStart: held < PAGE,
    pages: 0,
    unfurls: {} as UnfurlMap,
    pending: [] as PendingMessage[],
    sent: 0,
    jump: undefined as TimelineJump | undefined,
    unread: job.kind === 'unread' || job.kind === 'brief',
  }));
  const [anchorSeq, setAnchorSeq] = useState(FIRST);
  const [phase, setPhase] = useState('');
  const anchorRef = useRef<View | null>(null);
  const listRef = useRef<FlatList<unknown> | null>(null);
  const metricsRef = useRef<TimelineGeometry | null>(null);
  const pillsRef = useRef<PillState | null>(null);
  const scrollLogRef = useRef<ScrollLogEntry[] | null>([]);
  const inputRef = useRef<TextInput | null>(null);
  const seen = useRef<{firstSeq: number; lastSeq: number} | null>(null);
  const asked = useRef(0);
  const loading = useRef(false);
  const auto = useRef<number | null>(null);
  const oldest = useRef(FIRST);
  const newest = useRef(FIRST + held - 1);
  const keyboard = useRef(0);
  const marks = useRef<{t: number; what: string}[]>([]);
  // 화면 실의 시계: 네이티브가 프레임마다 미는 값이라, 이웃한 두 값의 차이가 곧 화면이 멈춘 시간이다.
  const [clock] = useState(() => new Animated.Value(0));
  const beats = useRef<number[]>([]);
  useEffect(() => {
    const id = clock.addListener(({value}) => beats.current.push(value));
    const run = Animated.timing(clock, {toValue: 120_000, duration: 120_000, easing: Easing.linear, useNativeDriver: true});
    run.start();
    return () => {
      run.stop();
      clock.removeListener(id);
    };
  }, [clock]);
  useEffect(() => {
    const up = Keyboard.addListener('keyboardDidShow', event => (keyboard.current = event.endCoordinates.height));
    const down = Keyboard.addListener('keyboardDidHide', () => (keyboard.current = 0));
    return () => {
      up.remove();
      down.remove();
    };
  }, []);

  /** `useTimeline.loadOlder` 와 같은 한 커밋: 앞에 붙임 · 읽는 중 표시 끔 · 마지막 쪽이면 「앞에 더 없음」. */
  const attach = useCallback((rows: number, last: boolean) => {
    const from = oldest.current - rows;
    const page = Array.from({length: rows}, (_, i) => of(from + i));
    oldest.current = from;
    loading.current = false;
    marks.current.push({t: Date.now(), what: 'attach'});
    const front = job.kind === 'rooted' ? 1 : 0;
    setState(now => ({...now, messages: [...now.messages.slice(0, front), ...page, ...now.messages.slice(front)], loadingOlder: false, reachedStart: last || now.reachedStart, pages: now.pages + 1}));
    // 링크 카드는 글보다 늦게 온다(`hydrateUnfurls`).
    const linked = LINK_AT[job.kind];
    if (linked === undefined) return;
    // 처음 보는 글로 만든다: 한 번 본 카드는 자리를 미리 비워 두어(`unfurlReserve.ts`) 늦게 와도 줄이 자라지 않는다.
    forgetUnfurlHeight(idOf(linked));
    setTimeout(() => setState(now => ({...now, unfurls: linkCard(linked)})), 1000);
  }, [job.kind, of]);
  const onStartReached = useCallback(() => {
    if (loading.current || held < PAGE) return;
    loading.current = true;
    asked.current += 1;
    marks.current.push({t: Date.now(), what: 'asked'});
    setState(now => ({...now, loadingOlder: true}));
    if (auto.current !== null) setTimeout(() => attach(PAGE, false), auto.current);
  }, [attach, held]);

  const rect = useCallback(
    () =>
      new Promise<{y: number; foot: number} | null>(done => {
        const node = anchorRef.current;
        if (node === null) done(null);
        else node.measureInWindow((_x, y, _w, h) => done({y: round(y), foot: round(y + h)}));
      }),
    [],
  );
  const headBottom = insets.top + head;

  useEffect(() => {
    let live = true;
    const readings: Reading[] = [];
    const attached: object[] = [];
    const anchorNow = {seq: FIRST};
    const hold = async (seq: number) => {
      anchorNow.seq = seq;
      setAnchorSeq(seq);
      await frame();
      await frame();
      await wait(30);
    };
    const read = async (tag: string): Promise<Reading> => {
      const at = await rect();
      const g = metricsRef.current;
      return {
        tag, seq: anchorNow.seq, y: at?.y ?? null, foot: at?.foot ?? null, offset: round(g?.offsetY ?? 0), content: round(g?.contentHeight ?? 0), view: round(g?.viewportHeight ?? 0),
        pill: pillsRef.current?.latest === true, asked: asked.current, pages: (FIRST - oldest.current) / PAGE, kb: keyboard.current,
      };
    };
    /**
     * 손가락으로 옮긴 것과 같게 끌기의 시작과 끝을 함께 알린다. 아니면 목록이 「사람이 올라갔다」를 모른다. 바로 옆을 거쳐 간다: 단번에 뛰면 스크롤 보고가 하나뿐이라,
     * 창을 다시 셈한 뒤에 「맨 위에 닿았나」를 물을 기회가 없어 목록이 옛 쪽을 안 부를 수 있다.
     */
    const go = async (y: number) => {
      for (let tries = 0; tries < 8; tries += 1) {
        const hand = (listRef.current as unknown as {props?: {onScrollBeginDrag?: () => void; onScrollEndDrag?: () => void}} | null)?.props;
        hand?.onScrollBeginDrag?.();
        listRef.current?.scrollToOffset({offset: y > 0 ? y - 1 : 1, animated: false});
        await wait(120);
        listRef.current?.scrollToOffset({offset: y, animated: false});
        await wait(120);
        hand?.onScrollEndDrag?.();
        await wait(200);
        if (Math.abs((metricsRef.current?.offsetY ?? -1) - y) < 1) return;
      }
    };
    /** 옛 쪽을 붙이고 프레임마다 적는다. */
    const watch = async (rows: number, lastPage: boolean, ms: number) => {
      const before = await read('before');
      scrollLogRef.current = [];
      beats.current = [];
      const seenAt: (number | null)[][] = [];
      const t0 = Date.now();
      let last = t0;
      let jsGap = 0;
      attach(rows, lastPage);
      while (Date.now() - t0 < ms) {
        const now = await frame();
        jsGap = Math.max(jsGap, now - last);
        last = now;
        void rect().then(at => seenAt.push([now - t0, at?.foot ?? null, round(metricsRef.current?.offsetY ?? 0), round(metricsRef.current?.contentHeight ?? 0)]));
      }
      // 바쁜 기계에서는 줄을 다 그리기 전에 창이 닫힌다. 내용 길이가 0.5초 멈춘 뒤의 자리로 판정한다.
      for (let size = -1, still = 0, i = 0; still < 5 && i < 80; i += 1) {
        await wait(100);
        const length = metricsRef.current?.contentHeight ?? 0;
        still = length === size ? still + 1 : 0;
        size = length;
      }
      const ui = beats.current.map((value, i, all) => (i === 0 ? 0 : value - all[i - 1]));
      const after = await read('after');
      const steps = seenAt.filter((row, i) => i === 0 || row[1] !== seenAt[i - 1][1] || row[2] !== seenAt[i - 1][2]).slice(0, 60);
      attached.push({
        seq: before.seq, foot: [before.foot, after.foot], top: [before.y, after.y], offset: [before.offset, after.offset], content: [before.content, after.content],
        moved: before.foot === null || after.foot === null ? null : round(after.foot - before.foot), jsGap: Math.round(jsGap), uiGap: Math.round(Math.max(0, ...ui)), beats: ui.length, steps,
        scrolls: (scrollLogRef.current ?? []).slice(0, 40).map(e => (e.k === 's' ? [e.t - t0, round(e.y), round(e.content)] : [e.t - t0, e.k, e.on])),
      });
    };
    void (async () => {
      for (let i = 0; i < 100 && pillsRef.current?.settled !== true; i += 1) await wait(50);
      await wait(700);
      for (const [name, value] of job.steps) {
        if (!live) return;
        const n = Number(value ?? 0);
        if (name === 'go') await go(n);
        // 맨 아래로 돌아온다.
        else if (name === 'end') await go(Math.max(0, (metricsRef.current?.contentHeight ?? 0) - (metricsRef.current?.viewportHeight ?? 0)));
        else if (name === 'wait') await wait(n);
        // 옛 쪽을 부른 셈 친다. 화면을 못 채우는 방은 당겨야 부르는데, 스크립트는 맨 위 너머로 당기지 못한다.
        else if (name === 'ask') onStartReached();
        // 목록이 옛 쪽을 부를 때까지.
        else if (name === 'asked') for (let i = 0; i < 100 && asked.current < n; i += 1) await wait(50);
        // 머리 밑에 보이는 첫 글을 붙든다.
        else if (name === 'pick') {
          for (let seq = Math.max(oldest.current, seen.current?.firstSeq ?? oldest.current); seq <= newest.current; seq += 1) {
            await hold(seq);
            const at = await rect();
            if (at !== null && at.foot > headBottom + 8) break;
          }
        } else if (name === 'hold') await hold(n);
        else if (name === 'newest') await hold(newest.current);
        // 안 읽은 곳 구분선이 걷힌다.
        else if (name === 'seen') setState(now => ({...now, unread: false}));
        // 자리를 읽어 보낸다. 싱크가 화면을 찍은 뒤에 답한다.
        else if (name === 'read') {
          const at = await read(String(value));
          readings.push(at);
          await talk('/read', {job: job.id, ...at});
        } else if (name === 'attach') await watch(PAGE, false, 1800);
        // 마지막 쪽: 이만큼만 붙고 「앞에 더 없음」이 함께 선다.
        else if (name === 'last') await watch(n, true, 1800);
        // 부른 쪽이 오지 않았다(끊김).
        else if (name === 'miss') {
          loading.current = false;
          setState(now => ({...now, loadingOlder: false}));
        }
        // 이제부터 부를 때마다 이만큼 뒤에 저절로 붙인다(손가락 장면).
        else if (name === 'auto') {
          auto.current = n;
          if (loading.current) setTimeout(() => attach(PAGE, false), n);
        } else if (name === 'arrive') {
          for (let i = 0; i < n; i += 1) {
            newest.current += 1;
            const message = {...of(newest.current), authorMemberId: A};
            setState(now => ({...now, messages: [...now.messages, message]}));
            await wait(500);
          }
        }
        // 내 글: 메아리 → 0.3초 뒤 확정.
        else if (name === 'send') {
          newest.current += 1;
          const message = {...of(newest.current), authorMemberId: SELF, createdAtMs: NIGHT};
          const echo = {clientMsgId: 'send-' + message.seq, channelId, authorMemberId: SELF, body: message.body ?? '', createdAtMs: NIGHT, sinceSeq: message.seq - 1, status: 'sending'} as PendingMessage;
          setState(now => ({...now, pending: [echo], sent: now.sent + 1}));
          await wait(300);
          setState(now => ({...now, pending: [], messages: [...now.messages, message]}));
        } else if (name === 'jump') setState(now => ({...now, jump: {messageId: idOf(n), seq: n, token: (now.jump?.token ?? 0) + 1}}));
        // 한 커밋에 옛 쪽을 붙이고 그 안의 글로 간다(알림 · 찾기의 `seekOlder`).
        else if (name === 'seek') {
          attach(Math.ceil((oldest.current - n) / PAGE) * PAGE, false);
          setState(now => ({...now, jump: {messageId: idOf(n), seq: n, token: (now.jump?.token ?? 0) + 1}}));
        }
        // 그 글의 말이 짧아진다(가린 글처럼 같은 자리에서 줄이 줄어든다).
        else if (name === 'shrink') setState(now => ({...now, messages: now.messages.map(m => (m.seq === n ? {...m, body: '가린 글'} : m))}));
        else if (name === 'keyboard') {
          if (value) inputRef.current?.focus();
          else Keyboard.dismiss();
        }
        // 화면 왼쪽 위의 표식. Maestro 가 이 글을 기다린다.
        else if (name === 'say') setPhase(String(value));
        // 스크립트가 그 깃발을 들 때까지(손가락이 다 움직였다).
        else if (name === 'flag') while (live && (await talk('/flag', {name: value})) !== true) await wait(150);
      }
      await talk('/done', {job: job.id, kind: job.kind, dm, headBottom, readings, attached, marks: marks.current, log: scrollLogRef.current ?? []});
      if (live) onDone();
    })();
    return () => {
      live = false;
    };
    // 할 일은 마운트에 한 번 돈다.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Screen style={styles.bare}>
      <View pointerEvents="none" style={styles.marks}>
        {/* 붙은 쪽 수만큼 색이 바뀐다. 글과 같은 커밋이라 영상에서 「언제 붙었나」가 된다. */}
        <View style={[styles.mark, {backgroundColor: MARKS[state.pages % MARKS.length]}]} />
        <Animated.View style={[styles.beat, {transform: [{translateX: clock.interpolate({inputRange: [0, 120_000], outputRange: [0, 24_000]})}]}]} />
        {/* 손가락이 움직이기 시작해도 되는 때부터 흰색이다. 영상은 이때부터 센다(방에 들어서는 움직임은 세지 않는다). */}
        <View style={[styles.mark, styles.ready, phase !== '' && styles.on]} />
        <Text style={styles.phase} testID="older-hold-phase">{phase}</Text>
      </View>
      <View pointerEvents="box-none" style={styles.head} onLayout={(event: LayoutChangeEvent) => setHead(event.nativeEvent.layout.height - insets.top)}>
        <ConversationHeader title={dm ? '이도현' : '디자인'} kind={dm ? 'dm' : 'public'} peerId={dm ? A : undefined} directory={DIRECTORY} onBack={noop} onOpenMenu={noop} railStatus="connected" />
      </View>
      <ConversationLayout
        list={
          <HiddenContext.Provider value={job.kind === 'hidden' ? HIDDEN : NOT_HIDDEN}>
          <Timeline
            messages={state.messages}
            directory={DIRECTORY}
            status="ready"
            channelId={channelId}
            channelKind={dm ? 'dm' : 'public'}
            myMemberId={SELF}
            nowMs={NIGHT}
            lastReadSeq={state.unread ? FIRST - 30 : null}
            unreadCount={state.unread ? held + 29 : 0}
            unfurls={state.unfurls}
            pending={state.pending}
            selfSendToken={state.sent}
            loadingOlder={state.loadingOlder}
            reachedStart={state.reachedStart}
            onStartReached={onStartReached}
            jumpTarget={state.jump}
            anchorSeq={anchorSeq}
            anchorRef={anchorRef}
            metricsRef={metricsRef}
            scrollLogRef={scrollLogRef}
            pillsRef={pillsRef}
            listRef={listRef as never}
            tailGap={conversationTailHeight(fontScale)}
            contentTopInset={headBottom}
            topPillInset={headBottom}
            onVisibleSeqRange={range => {
              seen.current = range;
            }}
            jumpPills
          />
          </HiddenContext.Provider>
        }
        composer={<Composer recipient={dm ? 'person' : 'place'} channelLabel={dm ? '이도현' : '디자인'} directory={DIRECTORY} draftKey={DRAFT} inputRef={inputRef} onSend={noop} />}
      />
    </Screen>
  );
}

export function OlderHoldSurface(): React.JSX.Element | null {
  const [turn, setTurn] = useState<{job: Job | null; index: number}>({job: null, index: 0});
  // 사진은 아무도 없는 주소에서 받는다: 바깥 서버에 닿지 않고, 늘 같은 「못 받은 사진」이다.
  usePinnedServerBase('http://127.0.0.1:9');
  useState(() => {
    clearDraft(DRAFT);
    return null;
  });
  const next = useCallback(async () => {
    setTurn(now => ({...now, job: null}));
    const job = (await talk('/job', {})) as Job | null;
    if (job !== null) setTurn(now => ({job, index: now.index + 1}));
  }, []);
  useEffect(() => void next(), [next]);
  return turn.job === null ? null : <Stage key={turn.index} job={turn.job} index={turn.index} onDone={() => void next()} />;
}

const noop = () => {};
const DRAFT = 'measure:older-hold';
const MARKS = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff'];
const styles = StyleSheet.create({
  bare: {paddingTop: 0},
  head: {position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1},
  marks: {position: 'absolute', top: 0, left: 0, right: 0, height: 12, zIndex: 9, overflow: 'hidden'},
  mark: {position: 'absolute', left: 0, top: 0, width: 12, height: 12},
  beat: {position: 'absolute', left: 0, top: 0, width: 2, height: 4, backgroundColor: '#ffffff'},
  ready: {left: 12, backgroundColor: '#000000'},
  on: {backgroundColor: '#ffffff'},
  phase: {position: 'absolute', left: 28, top: 0, fontSize: 9, lineHeight: 11, color: '#888888'},
});
