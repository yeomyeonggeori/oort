import {isUncollected, uncollectedWord} from '@momo/core/features/agents/runWaiting';
import {tokenizeExpressions} from '@momo/core/features/expressions/message';
import type {Expression} from '@momo/core/features/expressions/types';
import {hiddenVerdict, type HiddenBook} from '@momo/core/features/moderation/hidden';
import {customStatusAccessibleText, visibleCustomStatus} from '@momo/core/features/presence/customStatus';
import {conversationLineText, type ConversationLine, type ConversationLines} from '@momo/core/features/sidebar/latest';
import {idKey, memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {LocaleService} from '@momo/core/i18n/context';
import {uuidEq} from '@momo/core/lib/api';

import {timeLabel} from '../../conversation/MessageActionSheet';
import {NOTHING_HIDDEN} from '../../moderation/hiddenContext';
import type {SidebarRow, SidebarSection} from '../../sidebar/rows';
import type {RoomRun, WorkingRooms} from './useLatestConversations';

// =============================================================================
// 첫 화면 목록의 판정 (#8126, 확정 시안 phone-ui-b2). 순수 함수뿐이다.
//
// 이름 · 안 읽은 수 · 멘션 · 흐림은 예전 그대로 `sidebar/rows.ts` 의 것이다. 여기서 더하는 것은 마지막 글 한 줄 · 때 · 차례 · 거르기뿐이고,
// 줄은 늘 **지금의 채널 목록과 지금의 답**에서 만든다 — 답에 없는 방의 글을 앞의 답에서 가져오지 않는다(ADR-0239 D6).
// =============================================================================

export type HomeKind = 'channel' | 'person' | 'agent';
export interface HomeRow {
  /** 소문자 channel id(1:1 이 아직 없는 에이전트는 member id). 차례와 열쇠. */
  id: string;
  row: SidebarRow;
  kind: HomeKind;
  line: ConversationLine | null;
  /** 이름 아래 한 줄. 아직 모르거나 글이 없으면 `null`. */
  words: string | null;
  /** 그 줄의 앞부분(「나: 」 · 「이름: 」)과 글. 앞부분은 흐리게 적는다. */
  lead: string | null;
  said: string | null;
  /** 상대가 적어 둔 상태 한마디. 1:1 에만 있다. */
  note: string | null;
  /** 아직 말을 나누지 않은 에이전트. 시각 없이 첫 말을 권한다. */
  unspoken: boolean;
  /** 일하는 에이전트가 있으면 그 줄이 마지막 글 대신 선다. */
  working: boolean;
  /** 그 에이전트. 채널 줄은 작은 얼굴과 이름을 적는다. */
  worker: {id: string; name: string} | null;
  /**
   * 사람이 부른 일을 오래 아무도 가져가지 않았다. 꾹 누른 메뉴에서 바로 거둘 수 있다(`runId`). `messageId`는 줄을 누르면 갈 그 글이고, 줄이 그 일을 말할 때만
   * 있다: 안 읽은 새 글이 있으면 줄은 새 글을 말하고 누르면 다른 줄처럼 새 글 구분선으로 간다(#8092).
   */
  untaken: {runId?: string; messageId?: string} | null;
  time: string;
  /** 줄의 얼굴. 채널은 마지막에 말한 사람. */
  faceId: string | null;
  accessibilityLabel: string;
}

/** 이 방이 말할 일 하나(ADR-0239 D5 — 새것부터). 방금 들어와 기다리는 일과 사람의 승인을 기다리는 일은 말하지 않는다. */
function runToTell(runs: readonly RoomRun[] | undefined, nowMs: number): {run: RoomRun; untaken: boolean} | null {
  for (const run of runs ?? []) {
    if (run.facts === undefined || run.facts.phase === 'claimed' || run.facts.phase === 'running') return {run, untaken: false};
    if (isUncollected(run.facts, nowMs)) return {run, untaken: true};
  }
  return null;
}

const DAY_MS = 86_400_000;
const startOfDay = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

/** 오늘은 시각, 어제는 「어제」, 이레 안은 요일, 그보다 오래면 날짜. */
export function whenLabel(locale: LocaleService, atMs: number, nowMs: number): string {
  const days = Math.round((startOfDay(nowMs) - startOfDay(atMs)) / DAY_MS);
  if (days <= 0) return timeLabel(atMs);
  if (days === 1) return locale.formatMessage('mobile.home.yesterday');
  if (days < 7) return locale.formatDate(atMs, {weekday: 'long'});
  const sameYear = new Date(atMs).getFullYear() === new Date(nowMs).getFullYear();
  return locale.formatDate(atMs, sameYear ? {month: 'short', day: 'numeric'} : {year: 'numeric', month: 'numeric', day: 'numeric'});
}

const kindOf = (row: SidebarRow): HomeKind => (row.kind === 'channel' ? 'channel' : row.isAgent ? 'agent' : 'person');

/** 글이 들어갈 자리의 표식. 「나: …」 같은 문장 틀을 앞부분과 글로 가르는 데만 쓴다. */
const SLOT = '\uE000';
/** 틀이 글 뒤에 무엇을 더 붙이는 언어면 가르지 않고 문장 그대로 둔다. */
function inFrame(frame: (text: string) => string, said: string): Pick<HomeRow, 'words' | 'lead' | 'said'> {
  const words = frame(said);
  const [lead, after] = frame(SLOT).split(SLOT);
  return lead && after === '' ? {words, lead, said} : {words, lead: null, said: words};
}
const whole = (words: string | null): Pick<HomeRow, 'words' | 'lead' | 'said'> => ({words, lead: null, said: words});

/** 이모티콘만 이어 보낸 글인가. 몇 개든 같다: 하나라도 `:이름:` 이 줄에 서면 암호로 보인다. */
const onlyExpressions = (text: string, expressions: readonly Expression[]): boolean => {
  const tokens = tokenizeExpressions(text, expressions);
  return tokens.some(({type}) => type === 'expression') && tokens.every(token => token.type === 'expression' || token.text.trim() === '');
};
/** 서버는 긴 글을 80자에서 자르고 「…」 을 붙인다. 이름의 가운데에서 잘렸으면 그 조각을 빼고 본다. */
const isExpression = (text: string, expressions: readonly Expression[]): boolean => {
  if (!text.endsWith('…')) return onlyExpressions(text, expressions);
  const kept = text.slice(0, -1);
  return onlyExpressions(kept, expressions) || onlyExpressions(kept.replace(/:[a-z0-9_-]*$/, ''), expressions);
};

export function homeRows({sections, lines, working, directory, expressions, selfMemberId, groupDms, locale, nowMs, book = NOTHING_HIDDEN, blank, listed}: {
  sections: readonly SidebarSection[];
  lines: ConversationLines;
  working: WorkingRooms;
  directory: Directory;
  /** 이 공간의 이모티콘 명부. 이모티콘만 보낸 글이 `:이름:` 으로 보이지 않게 한다. */
  expressions: readonly Expression[];
  selfMemberId: string;
  /** 셋 넘게 모인 1:1 아닌 대화 — 채널처럼 누가 말했는지 적는다. */
  groupDms: ReadonlySet<string>;
  locale: LocaleService;
  nowMs: number;
  /** 내가 신고한 글(ADR-0241 D5). 아직 모르면(`null`) 말 없이 이름과 때만 선다. 대화의 이름과 차례는 어느 쪽이든 그대로다. */
  book?: HiddenBook | null;
  /** 이 방(소문자 id)에 글이 하나도 없는 것을 아는가. 마지막 글을 아직 모르는 것과 가른다. */
  blank?: (channelId: string) => boolean;
  /** 첫 말을 권하는 에이전트인가(코어 `dmListedAgent`). 명부에는 동료의 개인 에이전트도 있다. */
  listed?: (memberId: string) => boolean;
}): HomeRow[] {
  const {formatMessage} = locale;
  const rows = sections.flatMap(section => section.data).map((row): HomeRow => {
    const id = idKey(row.targetId);
    const kind = kindOf(row);
    const line = row.kind === 'agent' ? null : lines[id] ?? null;
    const told = row.kind === 'agent' ? null : runToTell(working[id], nowMs);
    const agent = told === null ? null : memberFor(directory, told.run.agentId);
    // 어제의 안 가져간 부름이 오늘의 새 글을 가리지 않는다. 거두는 길(`runId`)만 남기고 줄은 마지막 글을 말한다.
    const hushed = told?.untaken === true && unread(row);
    const worker = hushed ? null : agent;
    const untaken = agent !== null && told?.untaken === true ? {runId: told.run.runId, ...(hushed ? {} : {messageId: told.run.messageId})} : null;
    const veiled = line !== null && (book === null || hiddenVerdict(book, {messageId: line.id}) !== null);
    const agentId = row.kind === 'agent' ? row.targetId : row.avatarMemberId;
    const unspoken = kind === 'agent' && agentId !== null && listed?.(agentId) === true && (row.kind === 'agent' || (line === null && worker === null && blank?.(id) === true));
    let sentence = whole(null);
    if (unspoken) sentence = whole(formatMessage('mobile.home.firstWord'));
    else if (worker !== null && untaken !== null) sentence = whole(formatMessage('inbox.row.previewAuthor', {author: worker.displayName, text: uncollectedWord(formatMessage)}));
    else if (worker !== null) sentence = whole(formatMessage('mobile.home.working', {name: worker.displayName}));
    else if (veiled) sentence = whole(book === null ? null : formatMessage('moderation.hidden.text'));
    else if (line !== null) {
      const nameOf = (memberId: string) => memberFor(directory, memberId)?.displayName;
      const said =
        line.text !== undefined && isExpression(line.text, expressions)
          ? formatMessage('sidebar.latest.expression')
          : conversationLineText(formatMessage, line, {viewerId: selfMemberId, nameOf});
      const author = memberFor(directory, line.authorMemberId);
      // 에이전트를 부른 문장은 이미 누가 불렀는지 말하므로 앞에 「나: 」나 이름을 또 붙이지 않는다.
      const calledAgent =
        line.agentCall !== undefined &&
        line.text === undefined &&
        line.images + line.videos + line.files === 0 &&
        line.type !== 'image' &&
        line.type !== 'video' &&
        line.type !== 'file' &&
        Boolean(
          (line.agentCall.agentMemberId ? nameOf(line.agentCall.agentMemberId)?.trim() : undefined) ||
            line.agentCall.agentName?.trim(),
        );
      if (said === null) sentence = whole(null);
      else if (calledAgent) sentence = whole(said);
      else if (uuidEq(line.authorMemberId, selfMemberId)) sentence = inFrame(text => formatMessage('inbox.mailbox.previewMine', {text}), said);
      else if ((kind === 'channel' || groupDms.has(id)) && author !== null) sentence = inFrame(text => formatMessage('inbox.row.previewAuthor', {author: author.displayName, text}), said);
      else sentence = whole(said);
    }
    const peer = row.kind === 'dm' && row.avatarMemberId !== null ? memberFor(directory, row.avatarMemberId) : null;
    const status = peer === null ? null : visibleCustomStatus(peer, nowMs);
    const time = line === null ? '' : whenLabel(locale, line.createdAtMs, nowMs);
    const speaker = worker?.id ?? (line !== null && !veiled && memberFor(directory, line.authorMemberId) !== null ? line.authorMemberId : null);
    return {
      id, row, kind, line, ...sentence, untaken, unspoken, time,
      note: status === null ? null : [status.emoji, status.text].filter(Boolean).join(' '),
      working: worker !== null && untaken === null,
      worker: worker !== null && untaken === null ? {id: worker.id, name: worker.displayName} : null,
      faceId: kind === 'channel' ? speaker : row.avatarMemberId,
      accessibilityLabel: [row.accessibilityLabel, peer === null ? null : customStatusAccessibleText(peer, nowMs), sentence.words, time]
        .filter((part): part is string => Boolean(part)).join(', '),
    };
  });
  // 최근 글부터. 글이 없는 방은 서버가 준 차례 그대로 아래에 선다.
  return rows
    .map((row, at) => ({row, at}))
    .sort((a, b) => (b.row.line?.createdAtMs ?? 0) - (a.row.line?.createdAtMs ?? 0) || a.at - b.at)
    .map(entry => entry.row);
}

const unread = (row: SidebarRow): boolean => row.unreadCount > 0 || row.mentionCount > 0;
export const isUnread = (row: HomeRow): boolean => unread(row.row);

/** 「안 읽음」으로 세고 거르는 대화. 알림을 끈 대화는 나를 부른 글이 있을 때만이다 — 줄에는 흐린 수가 그대로 선다. */
export const calls = (row: HomeRow): boolean => row.row.mentionCount > 0 || (row.row.unreadCount > 0 && !row.row.muted);

/**
 * 찾기의 칩이 고른 대화들. `kept` 는 「안 읽음」을 보는 사이 읽은 줄이다 — 읽자마자 사라지면 손 아래의 목록이 튄다. 칩을 바꿀 때 걷힌다.
 * 아직 1:1 이 없는 에이전트는 「에이전트」에만 선다.
 */
export function filterRows(rows: readonly HomeRow[], filter: HomeKind | 'unread', kept: ReadonlySet<string>): HomeRow[] {
  return rows.filter(row => (filter === 'unread' ? calls(row) || kept.has(row.id) : row.kind === filter));
}

// ---- 차례로 훑기 ------------------------------------------------------------------

/** 채널이 이보다 많을 때만 이름 차례와 훑는 줄이 선다. */
export const INDEX_FROM = 15;
/** 첫소리 열아홉의 글자 번호. 된소리는 제 예사소리로 모은다(까치는 ㄱ). */
const FIRST_SOUNDS = [
  0x3131, 0x3131, 0x3134, 0x3137, 0x3137, 0x3139, 0x3141, 0x3142, 0x3142, 0x3145, 0x3145, 0x3147, 0x3148, 0x3148, 0x314a, 0x314b, 0x314c, 0x314d, 0x314e,
] as const;
/** 훑는 줄의 글자: 한글은 첫소리, 라틴 글자는 대문자, 그 밖(숫자 · 가나 · 한자)은 `#`. */
export function initialOf(name: string): string {
  const first = [...name.trim()][0] ?? '';
  const code = first.charCodeAt(0) - 0xac00;
  if (code >= 0 && code <= 11_171) return String.fromCharCode(FIRST_SOUNDS[Math.floor(code / 588)] ?? 0x23);
  const latin = first.normalize('NFD')[0]?.toUpperCase() ?? '';
  return /^[A-Z]$/.test(latin) ? latin : '#';
}
export function byName(rows: readonly HomeRow[], locale: LocaleService): HomeRow[] {
  const as = (row: HomeRow) => ({text: row.row.title, id: row.id});
  return [...rows].sort((a, b) => locale.compareDisplay(as(a), as(b), {sensitivity: 'base', numeric: true}));
}
/** 글자마다 그 글자로 시작하는 첫 줄의 자리. 목록의 차례 그대로다. */
export function indexOfRows(rows: readonly HomeRow[]): {letter: string; at: number}[] {
  const seen = new Set<string>();
  return rows.flatMap((row, at) => {
    const letter = initialOf(row.row.title);
    if (seen.has(letter)) return [];
    seen.add(letter);
    return [{letter, at}];
  });
}

// ---- 자리 지키기 ------------------------------------------------------------------

/**
 * 내려가 읽는 동안 줄의 차례를 붙든다. 줄의 글 · 수 · 때는 그대로 새것이고 **자리만** 옛것이다. 새로 생긴 방은 끝에, 사라진 방은 빠진다.
 * `fresh` 는 붙든 뒤 남이 새로 말한 대화의 수다.
 */
export function holdOrder(rows: readonly HomeRow[], held: {ids: readonly string[]; newest: number} | null, selfMemberId: string): {rows: HomeRow[]; fresh: number} {
  if (held === null) return {rows: [...rows], fresh: 0};
  const byId = new Map(rows.map(row => [row.id, row]));
  const kept = held.ids.flatMap(id => byId.get(id) ?? []);
  const known = new Set(held.ids);
  return {
    rows: [...kept, ...rows.filter(row => !known.has(row.id))],
    fresh: rows.filter(row => row.line !== null && row.line.createdAtMs > held.newest && !uuidEq(row.line.authorMemberId, selfMemberId)).length,
  };
}
export const newestOf = (rows: readonly HomeRow[]): number => rows.reduce((top, row) => Math.max(top, row.line?.createdAtMs ?? 0), 0);
