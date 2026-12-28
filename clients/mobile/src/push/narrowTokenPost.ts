import {fetchWithDeadline, type HttpResponse} from '@momo/core/lib/http';
import {apiBase, coreSession} from '@momo/core/runtime/host';

/**
 * 좁은 토큰(`pushFetchToken.ts` · `pushActionToken.ts`)을 받으러 가는 POST 하나. 보낼 로그인이 없거나 아무도 답하지 않았으면 `null` 이다. 누구의 이름으로
 * 가는지는 부르는 쪽이 고른다: 토큰은 그 사람의 것으로 온다(`pushOwner.ts`).
 */
export type NarrowTokenPost = (path: string) => Promise<HttpResponse | null>;

/** 지금 보고 있는 계정의 이름으로. 서버와 토큰을 한 번에 읽는다. */
export const postAsCurrent: NarrowTokenPost = async path => {
  const access = coreSession().getAccessToken();
  if (!access) return null;
  try {
    return await fetchWithDeadline(`${apiBase()}${path}`, {
      method: 'POST',
      headers: new Headers({Authorization: `Bearer ${access}`}),
    });
  } catch {
    return null;
  }
};
