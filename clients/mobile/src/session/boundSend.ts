import {apiErrorOf, rotateAfterUnauthorized, type JsonRequest} from '@momo/core/lib/api';
import {fetchWithDeadline} from '@momo/core/lib/http';
import {bindingOfAccount, credentialUrl} from '@momo/core/lib/requestBinding';
import {accountStillHolds, anotherSessionStored, currentAccount, sessionStamp, type SessionStamp} from '@momo/core/lib/sessionStamp';
import {responseRecord} from '@momo/core/lib/wire';
import type {AccountPort} from '@momo/core/runtime/host';

// =============================================================================
// 코어의 요청 층을 지나지 않고 토큰을 싣는 요청 (#4289, ADR-0227 I-1 · I-2 · D4).
//
// 첨부와 그림은 네이티브가 나르고 푸시 등록은 제 요청을 만든다. 그래서 누구의 요청인지를 스스로 붙들어야 한다. 요청을 만드는 그 자리에서 `bindSend` 를 한 번
// 부르고, 그 뒤로는 기다림이 몇 번 끼어도 여기 잡힌 것만 쓴다. 그사이 사람이 다른 계정으로 옮겨 가도 주소 · 토큰 · 다시 보내기 · 만료는 모두 처음 만든 계정의 것이다.
//
// 토큰이나 서버를 여기 말고 따로 읽는 자리는 `__tests__/credentialReadSites.test.ts` 의 표에 까닭과 함께 있다. 표에 없는 새 자리는 그 시험이 막는다.
// =============================================================================

export interface BoundSend {
  /** 그 계정의 서버에 붙인 주소. 토큰이 제 서버를 벗어나게 되면 보내기 전에 던진다(`AccountOriginRefused`). */
  url(path: string): string;
  headers(): Record<string, string>;
  /**
   * 401 뒤의 단 한 번. 참이면 새 토큰을 들었으니 다시 보낸다. 거짓이면 그 로그인이 끝났다. 서버에 닿지 못했거나 그 칸에 다른 로그인이 들어왔으면
   * `NetworkError` 를 던진다: 아무것도 정해지지 않았다. 읽는 규칙은 코어의 것이다(`rotateAfterUnauthorized`).
   */
  revive(): Promise<boolean>;
  /** 그사이 코어가 돌려 둔 새 토큰을 든다. 그 로그인이 그 칸에 더는 없으면 거짓이고 아무것도 바꾸지 않는다. */
  refresh(): boolean;
  /** 이 로그인이 끝났다고 알린다. 그 칸에 이미 다른 로그인이 들어와 있으면 그 사람의 것은 건드리지 않는다. */
  expire(): void;
}

/** 지금 보고 있지 않은 계정의 요청도 제 이름으로 나간다. */
function stampOf(account: AccountPort): SessionStamp {
  const now = sessionStamp();
  if (account === now.account) return now;
  const member = account.getPersistedSession()?.member;
  return {
    ...now,
    member: member ? `${member.workspaceId}:${member.id}`.toLowerCase() : null,
    memberKind: member?.kind === 'human' || member?.kind === 'agent' ? member.kind : null,
    account,
  };
}

export function bindSend(account: AccountPort = currentAccount()): BoundSend {
  const sentAs = stampOf(account);
  const {base, pin} = bindingOfAccount(account);
  let token = account.getAccessToken();
  const replaced = () => (account === currentAccount() ? anotherSessionStored(sentAs) : !accountStillHolds(sentAs));
  return {
    url: path => credentialUrl({token, base, pin}, path),
    headers: (): Record<string, string> => (token === null ? {} : {Authorization: `Bearer ${token}`}),
    async revive() {
      if (account.getRefreshToken() === null || !(await rotateAfterUnauthorized(sentAs))) return false;
      token = account.getAccessToken();
      return true;
    },
    refresh() {
      if (replaced()) return false;
      token = account.getAccessToken();
      return true;
    },
    expire() {
      if (!replaced()) account.markAuthExpired();
    },
  };
}

/**
 * 코어의 JSON 함수에 넘겨, 여러 걸음짜리 일의 모든 걸음을 시작한 계정의 것으로 묶는다. 일을 시작하는 그 자리에서 한 번 만든다: 기다린 뒤에 만들면 그때 보고 있는
 * 계정의 것이 된다. 답과 실패의 모양은 코어와 같다.
 */
export function boundRequest(send: BoundSend = bindSend()): JsonRequest {
  return async <T>(path: string, init: RequestInit = {}) => {
    const once = () =>
      fetchWithDeadline(send.url(path), {...init, headers: new Headers({'Content-Type': 'application/json', ...send.headers()})});
    let answer = await once();
    if (answer.status === 401) {
      // 새 토큰으로도 401 이면 이 요청이 거절된 것이지 로그인이 끝난 것이 아니다(ADR-0227 D7).
      if (await send.revive()) answer = await once();
      else send.expire();
    }
    if (!answer.ok) throw apiErrorOf(answer);
    return responseRecord(answer.json<unknown>()) as T;
  };
}
