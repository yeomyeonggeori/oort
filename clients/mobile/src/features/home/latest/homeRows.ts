import {isUncollected, uncollectedWord} from '@momo/core/features/agents/runWaiting';
import {conversationLineText, type ConversationLine, type ConversationLines} from '@momo/core/features/sidebar/latest';
import {idKey, memberFor, type Directory} from '@momo/core/features/workspace/directory';
import type {LocaleService} from '@momo/core/i18n/context';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {uuidEq} from '@momo/core/lib/api';

import {timeLabel} from '../../conversation/MessageActionSheet';
import type {SidebarRow, SidebarSection} from '../../sidebar/rows';
import type {RoomRun, WorkingRooms} from './useLatestConversations';

// =============================================================================
// 첫 화면 목록의 판정 (#8126, 확정 시안 phone-ui-b2). 순수 함수뿐이다.
//
// 이름 · 안 읽은 수 · 멘션 · 흐림은 예전 그대로 `sidebar/rows.ts` 의 것이다. 여기서 더하는 것은 마지막 글 한 줄 · 때 · 차례 · 거르기뿐이고,
// 줄은 늘 **지금의 채널 목록과 지금의 답**에서 만든다 — 답에 없는 방의 글을 앞의 답에서 가져오지 않는다(ADR-0239 D6).
// =============================================================================

export type HomeKind = 'channel' | 'person' | 'agent';
export interface HomeFilter {
  unread: boolean;
  kind: HomeKind | null;
}
export const NO_FILTER: HomeFilter = {unread: false, kind: null};
export const filtering = (filter: HomeFilter): boolean => filter.unread || filter.kind !== null;

export interface HomeRow {
  /** 소문자 channel id(1:1 이 아직 없는 에이전트는 member id). 차례와 열쇠. */
  id: string;
  row: SidebarRow;
  kind: HomeKind;
  line: ConversationLine | null;
  /** 이름 아래 한 줄. 아직 모르거나 글이 없으면 `null`. */
  words: string | null;
  /** 일하는 에이전트가 있으면 그 줄이 마지막 글 대신 선다. */
  working: boolean;
  /** 사람이 부른 일을 오래 아무도 가져가지 않았다. 줄을 누르면 부른 글로 가고, 꾹 누른 메뉴에서 바로 거둘 수 있다. */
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

export function homeRows({sections, lines, working, directory, selfMemberId, groupDms, locale, nowMs}: {
  sections: readonly SidebarSection[];
  lines: ConversationLines;
  working: WorkingRooms;
  directory: Directory;
  selfMemberId: string;
  /** 셋 넘게 모인 1:1 아닌 대화 — 채널처럼 누가 말했는지 적는다. */
  groupDms: ReadonlySet<string>;
  locale: LocaleService;
  nowMs: number;
}): HomeRow[] {
  const {formatMessage} = locale;
  const rows = sections.flatMap(section => section.data).map((row): HomeRow => {
    const id = idKey(row.targetId);
    const kind = kindOf(row);
    const line = row.kind === 'agent' ? null : lines[id] ?? null;
    const told = row.kind === 'agent' ? null : runToTell(working[id], nowMs);
    const worker = told === null ? null : memberFor(directory, told.run.agentId);
    const untaken = worker !== null && told?.untaken === true ? {runId: told.run.runId, messageId: told.run.messageId} : null;
    let words: string | null = null;
    if (worker !== null && untaken !== null) words = formatMessage('inbox.row.previewAuthor', {author: worker.displayName, text: uncollectedWord(formatMessage)});
    else if (worker !== null) words = formatMessage('mobile.home.working', {name: worker.displayName});
    else if (line !== null) {
      const said = conversationLineText(formatMessage, line);
      const author = memberFor(directory, line.authorMemberId);
      if (said === null) words = null;
      else if (uuidEq(line.authorMemberId, selfMemberId)) words = formatMessage('inbox.mailbox.previewMine', {text: said});
      else if ((kind === 'channel' || groupDms.has(id)) && author !== null) words = formatMessage('inbox.row.previewAuthor', {author: author.displayName, text: said});
      else words = said;
    }
    const time = line === null ? '' : whenLabel(locale, line.createdAtMs, nowMs);
    const speaker = worker?.id ?? (line !== null && memberFor(directory, line.authorMemberId) !== null ? line.authorMemberId : null);
    return {
      id, row, kind, line, words, working: worker !== null && untaken === null, untaken, time,
      faceId: kind === 'channel' ? speaker : row.avatarMemberId,
      accessibilityLabel: [row.accessibilityLabel, words, time].filter((part): part is string => Boolean(part)).join(', '),
    };
  });
  // 최근 글부터. 글이 없는 방은 서버가 준 차례 그대로 아래에 선다.
  return rows
    .map((row, at) => ({row, at}))
    .sort((a, b) => (b.row.line?.createdAtMs ?? 0) - (a.row.line?.createdAtMs ?? 0) || a.at - b.at)
    .map(entry => entry.row);
}

export const isUnread = (row: HomeRow): boolean => row.row.unreadCount > 0 || row.row.mentionCount > 0;

/** 「안 읽음」으로 세고 거르는 대화. 알림을 끈 대화는 나를 부른 글이 있을 때만이다 — 줄에는 흐린 수가 그대로 선다. */
export const calls = (row: HomeRow): boolean => row.row.mentionCount > 0 || (row.row.unreadCount > 0 && !row.row.muted);

/**
 * 거른 목록. `kept` 는 「안 읽음」을 보는 사이 읽은 줄 — 읽자마자 사라지면 손 아래의 목록이 튄다. 옅게 남았다가 거르기를 바꿀 때 걷힌다.
 * 고정한 대화는 거르지 않을 때만 위 한 줄로 빠지고, 아직 1:1 이 없는 에이전트는 「에이전트」를 볼 때만 선다.
 */
export function filterRows(rows: readonly HomeRow[], filter: HomeFilter, pins: ReadonlySet<string>, kept: ReadonlySet<string>): HomeRow[] {
  return rows.filter(row => {
    if (!filtering(filter)) return row.row.kind !== 'agent' && !pins.has(row.id);
    if (filter.kind !== null && row.kind !== filter.kind) return false;
    if (filter.unread) return calls(row) || kept.has(row.id);
    return true;
  });
}

const TITLE: Readonly<Record<HomeKind, PlainMessageKey>> = {
  channel: 'mobile.home.channels', person: 'mobile.home.people', agent: 'mobile.home.agents',
};
const UNREAD_TITLE: Readonly<Record<HomeKind, PlainMessageKey>> = {
  channel: 'mobile.home.titleUnreadChannels', person: 'mobile.home.titleUnreadPeople', agent: 'mobile.home.titleUnreadAgents',
};
/** 지금 보고 있는 것의 이름. 거르지 않으면 `null`(공간 이름이 선다). */
export function titleKeyOf(filter: HomeFilter): PlainMessageKey | null {
  if (filter.unread) return filter.kind === null ? 'mobile.home.titleUnread' : UNREAD_TITLE[filter.kind];
  return filter.kind === null ? null : TITLE[filter.kind];
}

export interface UnreadTally {
  all: number;
  channel: number;
  person: number;
  agent: number;
}
/** 안 읽은 **대화**의 수. 글의 수가 아니다. */
export function tallyUnread(rows: readonly HomeRow[]): UnreadTally {
  const tally = {all: 0, channel: 0, person: 0, agent: 0};
  for (const row of rows) {
    if (!calls(row)) continue;
    tally.all += 1;
    tally[row.kind] += 1;
  }
  return tally;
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
