import {QueryClient} from '@tanstack/react-query';

import {createQueryClient} from './queryClient';

// =============================================================================
// 칸마다의 화면 캐시 (#4289, ADR-0227 D5 · I-4).
//
// 캐시의 열쇠는 멀리 가도 워크스페이스 id 까지다. 열쇠마다 계정을 넣지 않고 칸마다 캐시를 따로 두는 까닭: 열쇠 하나가 그것을 잊으면 한 계정의 답이 다른 계정의 화면에
// 선다. 로그인이 하나인 폰에는 지금까지처럼 캐시도 하나다(I-6).
// =============================================================================

export interface AccountClients {
  of(slot: number): QueryClient;
  /** 이 칸의 계정이 나갔다. 본 것도 함께 나간다(I-5). */
  forget(slot: number): void;
  /** 지금 칸과 바로 앞 칸의 것만 들고 있는다(D5). */
  keepOnly(...slots: readonly number[]): void;
}

export function createAccountClients(): AccountClients {
  const clients = new Map<number, ReturnType<typeof createQueryClient>>();
  const forget = (slot: number) => {
    const client = clients.get(slot);
    clients.delete(slot);
    client?.retire();
  };
  return {
    of(slot) {
      let client = clients.get(slot);
      if (client === undefined) {
        client = createQueryClient();
        clients.set(slot, client);
      }
      return client;
    },
    forget,
    keepOnly(...slots) {
      for (const slot of clients.keys()) if (!slots.includes(slot)) forget(slot);
    },
  };
}
