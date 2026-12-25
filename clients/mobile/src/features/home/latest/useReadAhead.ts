import {rowEmphasis} from '@momo/core/features/sidebar/rowEmphasis';
import {useCallback, useEffect, useMemo, useState} from 'react';

import {isUnread, type HomeRow} from './homeRows';

/** 읽음을 보낸 줄은 답을 기다리지 않고 읽은 모습이 된다. 실패하면 돌아온다. */
function asRead(row: HomeRow): HomeRow {
  const {muted} = row.row;
  return {...row, row: {...row.row, unreadCount: 0, mentionCount: 0, emphasis: rowEmphasis({unreadCount: 0, mentionCount: 0, muted, tracksRead: true, mayDim: true, selected: false})}};
}

export interface ReadAhead {
  rows: readonly HomeRow[];
  /** 이 줄은 `seq` 까지 읽었다고 보냈다. */
  hold: (id: string, seq: number) => void;
  letGo: (id: string) => void;
}

/** 읽음을 보낸 사이의 줄. 목록의 줄과 머리의 칸 수가 같은 답을 보도록 화면이 든다. */
export function useReadAhead(given: readonly HomeRow[]): ReadAhead {
  const [reading, setReading] = useState<ReadonlyMap<string, number>>(new Map());
  const rows = useMemo(() => given.map(row => (reading.has(row.id) && isUnread(row) ? asRead(row) : row)), [given, reading]);
  // 서버의 새 답이 읽은 것으로 말하거나 그 사이 새 글이 왔으면 손을 뗀다.
  useEffect(() => {
    if (reading.size === 0) return;
    const next = new Map([...reading].filter(([id, seq]) => {
      const row = given.find(known => known.id === id);
      return row !== undefined && isUnread(row) && (row.line?.seq ?? 0) <= seq;
    }));
    if (next.size !== reading.size) setReading(next);
  }, [given, reading]);
  const hold = useCallback((id: string, seq: number) => setReading(known => new Map(known).set(id, seq)), []);
  const letGo = useCallback((id: string) => setReading(known => {
    if (!known.has(id)) return known;
    const next = new Map(known);
    next.delete(id);
    return next;
  }), []);
  return {rows, hold, letGo};
}
