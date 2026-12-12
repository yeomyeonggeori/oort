import { useEffect, useMemo, useRef, useState } from "react";
import type { Message } from "@momo/core/lib/api";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { getCurrentSlot } from "@/lib/session";
import { acquireSendLine, type SendLine } from "./sendLine";

// =============================================================================
// 스레드 패널의 대기 · 실패 줄 (#6910, 보내기 시안 3판 W-10).
//
// 답글은 대화의 글과 같은 세션의 보내기 줄을 탄다(#6897). 패널은 그 줄에서 **이 스레드의 행만** 읽어 대화와 같은 부품(`PendingRow`)으로
// 그린다. 줄은 셸이 쥐므로 패널을 닫았다 다시 열어도 기다리는 답글 · 실패한 답글이 그대로 선다(줄이 이 기기에 남긴 글도 들인다).
// 서버가 확정하면 줄이 행을 빼고, 같은 순간 패널이 확정본을 목록에 들인다(`onConfirmed`) - 행이 사라진 뒤 다시 읽기를 기다리는 빈 틈이 없다.
// =============================================================================

export function useThreadSendRows(input: {
  readonly workspaceId: string;
  readonly memberId: string | undefined;
  readonly channelId: string;
  readonly rootId: string;
  /** 이 스레드의 답글이 확정됐다(줄의 `confirmed`). */
  readonly onConfirmed: (message: Message) => void;
}): { readonly line: SendLine | null; readonly rows: readonly PendingMessage[] } {
  const { workspaceId, memberId, channelId, rootId } = input;
  const [slot] = useState(getCurrentSlot);
  const [line, setLine] = useState<SendLine | null>(null);
  const [version, setVersion] = useState(0);
  const confirmedRef = useRef(input.onConfirmed);
  confirmedRef.current = input.onConfirmed;
  useEffect(() => {
    if (memberId === undefined) return undefined;
    const handle = acquireSendLine({ workspaceId, memberId, slot });
    setLine(handle.line);
    return () => {
      setLine(null);
      handle.release();
    };
  }, [workspaceId, memberId, slot]);
  useEffect(() => {
    if (line === null) return undefined;
    const root = rootId.toLowerCase();
    setVersion((value) => value + 1);
    return line.subscribe((event) => {
      if (event.type === "confirmed" && event.row !== null && event.row.channelId === channelId && event.row.rootId?.toLowerCase() === root) {
        confirmedRef.current(event.message);
      }
      setVersion((value) => value + 1);
    });
  }, [line, channelId, rootId]);
  const rows = useMemo(
    () => (line === null ? [] : line.rowsForThread(channelId, rootId)),
    // `version`은 줄의 사건마다 오른다: 줄의 행은 바뀐 것만 새 객체라 다시 읽는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [line, channelId, rootId, version]
  );
  return { line, rows };
}
