import type {LocaleService} from '@momo/core/i18n/context';

import {HOME_PANE, line} from '../../../design/tokens';
import {byName, calls, type HomeRow} from './homeRows';

// =============================================================================
// 홈의 두 칸 (#8126, 확정 시안 phone-home-3). 순수 함수뿐이다.
//
// 멤버 칸에는 사람 · 그룹 대화 · 에이전트가, 채널 칸에는 채널이 선다. 칸 안의 차례는 고정한 줄(정한 차례) → 나머지(최근 글부터) → 아직 말을 나누지
// 않은 에이전트(이름 차례)다.
// =============================================================================

export type HomePaneKey = 'people' | 'rooms';
/** 왼쪽부터. */
export const HOME_PANES: readonly HomePaneKey[] = ['people', 'rooms'];

export interface HomeColumn {
  pins: readonly HomeRow[];
  rest: readonly HomeRow[];
  /** 아직 말을 나누지 않은 에이전트. 멤버 칸에만 있다. 1:1 이 없거나, 열어만 보고 나온 1:1 이다 — 다녀와도 줄이 자리를 옮기지 않는다. */
  newcomers: readonly HomeRow[];
  /** 안 읽은 **대화**의 수. 알림을 끈 대화는 나를 부른 글이 있을 때만 센다(`calls`). */
  unread: number;
}

/** 1:1 이 없는 에이전트 가운데 첫 말을 권하는 것(`unspoken`)만 선다. 동료의 개인 에이전트는 여기 없다. */
export function homeColumns(rows: readonly HomeRow[], pinIds: readonly string[], locale: LocaleService): Record<HomePaneKey, HomeColumn> {
  const order = [...new Set(pinIds.map(id => id.toLowerCase()))];
  const column = (own: readonly HomeRow[], newcomers: readonly HomeRow[] = []): HomeColumn => ({
    pins: order.flatMap(id => own.find(row => row.id === id) ?? []),
    rest: own.filter(row => !order.includes(row.id)),
    newcomers,
    unread: own.filter(calls).length,
  });
  const waits = (row: HomeRow) => row.unspoken && !order.includes(row.id);
  const open = rows.filter(row => row.row.kind !== 'agent' && !waits(row));
  const newcomers = byName(rows.filter(waits), locale);
  return {people: column(open.filter(row => row.kind !== 'channel'), newcomers), rooms: column(open.filter(row => row.kind === 'channel'))};
}

/**
 * 새 글을 바로 듣는 차례: 두 칸의 위에서부터 번갈아. 들을 수 있는 방은 정해져 있어서(`LISTEN_ROOMS`) 최근 글 차례로만 고르면 말이 많은 채널이 자리를 다 가져가고,
 * 멤버 칸의 글은 1분에 한 번 읽을 때까지 멈춘다. 한 칸이 짧으면 남은 자리는 다른 칸의 것이다. 어느 칸을 보든 같아서, 칸을 넘겨도 구독이 바뀌지 않는다.
 * 1:1 이 없는 에이전트는 들을 방이 없다.
 */
export function listenOrder(columns: Readonly<Record<HomePaneKey, HomeColumn>>): string[] {
  const own = HOME_PANES.map(pane => [...columns[pane].pins, ...columns[pane].rest, ...columns[pane].newcomers.filter(row => row.row.kind !== 'agent')]);
  const longest = Math.max(...own.map(rows => rows.length));
  return Array.from({length: longest}, (_, at) => own.flatMap(rows => rows[at]?.id ?? [])).flat();
}

/**
 * 한 줄의 높이. 승인을 기다리든 에이전트가 일하든 글이 길든 **어느 줄이나 이 값**이다: 글은 한 줄로 자르고, 큰 글자에서도 모든 줄이 같이 자란다.
 * 두 갈래(말풍선 · # 타일) 가운데 큰 쪽을 쓴다 — 칸을 넘겨도 줄이 어긋나지 않게.
 */
export function homeRowHeight(fontScale: number): number {
  const scale = Math.max(1, fontScale);
  const people = 2 * HOME_PANE.peoplePadY + line.label * scale + HOME_PANE.bubbleTop + Math.max(HOME_PANE.bubble, line.heading * scale + 2 * HOME_PANE.bubblePadY);
  const room = 2 * HOME_PANE.roomPadY + line.body * scale + line.heading * scale;
  return Math.max(HOME_PANE.rowHeight, Math.ceil(people), Math.ceil(room));
}
