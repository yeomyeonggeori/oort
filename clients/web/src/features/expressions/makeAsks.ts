import { useSyncExternalStore } from "react";

// =============================================================================
// 입력창에서 부탁한 이모티콘 (#8136): 대화 하나에 하나. 부탁은 에이전트와의 1:1 대화로 가고, 부탁한 사람은 쓰던 자리에 남는다. 그래서 「어느 부탁의
// 결과를 어느 입력창 위에 돌려줄까」를 입력창 밖에 적어 둔다. 채널을 옮겼다 와도 남고, 앱을 다시 켜면 풀린다(카드는 그 대화에 그대로 있다).
// =============================================================================

export interface MakeAsk {
  /** 보낸 부탁 메시지. 이 메시지가 부른 실행만 이 부탁의 결과다. */
  messageId: string;
  seq: number;
  /** 그 에이전트와의 1:1 대화. */
  channelId: string;
  agentId: string;
  agentName: string;
  name: string;
  /** 보낸 부탁의 글 그대로. 「다시 해 보기」가 같은 글을 새 부탁으로 보낸다. */
  body: string;
}

const asks = new Map<string, MakeAsk>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** 입력창 하나의 열쇠. 스레드 입력창은 그 스레드의 것이다. */
export const makeAskScope = (memberId: string, workspaceId: string, channelId: string, rootId?: string): string =>
  [memberId, workspaceId, channelId, rootId ?? ""].join(":");

/** 새 부탁은 앞 부탁의 자리를 잇는다. null 이면 치운다. */
export function setMakeAsk(scope: string, ask: MakeAsk | null): void {
  if (ask === null) asks.delete(scope);
  else asks.set(scope, ask);
  for (const listener of listeners) listener();
}

export function useMakeAsk(scope: string): MakeAsk | null {
  const read = () => asks.get(scope) ?? null;
  return useSyncExternalStore(subscribe, read, read);
}

/** 시험 사이에 비운다. */
export function resetMakeAsksForTest(): void {
  asks.clear();
}
