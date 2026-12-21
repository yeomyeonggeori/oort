// =============================================================================
// 실시간 연결이 끊겼다가 서버에 다시 붙은 순간을 알리는 작은 통로 (#6014).
//
// `ConnectionProvider`(연결 상태 모델)가 소켓이 `disconnected`를 거친 뒤 다시
// `connected`가 된 순간을 알리고, 데스크탑 업데이트 확인 일정(`updates/store.ts`)이
// 이를 들어 30분 바닥 밖이면 곧바로 새 판을 확인한다. 새 폴링을 만들지 않고 이미
// 있는 연결 상태 모델의 전이만 옮긴다.
// =============================================================================

export type ServerReconnectListener = () => void;

const listeners = new Set<ServerReconnectListener>();

/** 서버 재연결이 일어났음을 구독자에게 알린다. */
export function notifyServerReconnect(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 한 구독자의 오류가 연결 상태 모델로 번지지 않게.
    }
  }
}

/** 서버 재연결을 듣는다. 돌려주는 함수가 해지다. */
export function subscribeServerReconnect(listener: ServerReconnectListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 시험 전용: 남아 있는 구독을 비운다. */
export function resetServerReconnectForTest(): void {
  listeners.clear();
}
