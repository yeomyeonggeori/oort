import {parseOpenLink, type OpenLink} from '@momo/core/features/auth/deepLink';
import {useSyncExternalStore} from 'react';
import {Linking} from 'react-native';

// =============================================================================
// 웹에서 보던 대화를 여는 링크 (`oort://open?ws=…&channel=…`, #8092).
//
// `joinLink.ts` 와 같은 나눔이다: 파서는 코어의 것이고, 여기는 주소가 앱에 닿는 두 길(앱을 켠 링크 · 켜져 있을 때 온 링크)과 누가
// 가져갈 때까지 들고 있는 한 칸뿐이다. 어디로 가는지는 셸이 정한다(`useOpenLinkRouting`). 로그인 전에 온 링크는 로그인한 뒤에 쓴다:
// 든 것은 id 둘뿐이고, 그 대화를 볼 수 있는지는 그때 로그인한 사람의 목록이 답한다.
// =============================================================================

export interface OpenArrival {
  readonly token: number;
  /** 닿은 때. 이보다 먼저 읽은 목록에 없는 대화는 한 번 더 묻는다. */
  readonly at: number;
  readonly link: OpenLink;
}

let pending: OpenArrival | null = null;
let nextToken = 1;
/** 앱을 켠 링크는 앱이 사는 동안 계속 같은 답으로 온다. 한 번만 읽는다. */
let launchRead = false;
const listeners = new Set<() => void>();

function put(next: OpenArrival | null): void {
  pending = next;
  for (const listener of [...listeners]) listener();
}

function offer(url: string | null): boolean {
  const link = url ? parseOpenLink(url) : null;
  if (link === null) return false;
  put({token: nextToken++, at: Date.now(), link});
  return true;
}

export function installOpenLinkInbox(): () => void {
  // 켠 링크를 읽는 사이에 온 링크가 더 새것이다.
  let newer = false;
  const subscription = Linking.addEventListener('url', ({url}) => {
    if (offer(url)) newer = true;
  });
  if (!launchRead) {
    launchRead = true;
    Linking.getInitialURL()
      .then(url => {
        if (!newer) offer(url);
      })
      .catch(() => {
        // 링크로 켜지 않은 것이 보통이다.
      });
  }
  return () => subscription.remove();
}

export function takeOpenArrival(token: number): void {
  if (pending?.token === token) put(null);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const read = () => pending;

export const useOpenArrival = (): OpenArrival | null => useSyncExternalStore(subscribe, read, read);

/** 시험마다 처음부터. */
export function resetOpenLinkInboxForTest(): void {
  pending = null;
  launchRead = false;
  listeners.clear();
}
