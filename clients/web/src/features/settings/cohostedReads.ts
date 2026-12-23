import { useEffect, useRef, useState } from "react";
import { fetchCohostedStatus, type CohostedRead } from "@momo/core/features/settings/cohostedAgent";

// =============================================================================
// 같은 서버 Hermes 읽기의 공통 규칙 (#8182).
//
// Hermes가 바쁘면 답이 늦거나 오지 않는다. 그 실패를 **값**으로 캐시에 넣으면 앞서 받은 답을 덮어 이미 보이던 로그인 단추가
// 사라진다. 그래서 답을 못 받은 읽기는 던진다: react-query가 앞의 답을 그대로 들고, 실패는 곁에서 따로 말한다.
// =============================================================================

/** 못 읽었다. `unreachable`은 아무도 답하지 않은 것, `unknown`은 답했지만 읽을 수 없는 것. */
export class HermesReadFailed extends Error {
  constructor(
    readonly kind: "unknown" | "unreachable",
    readonly code: string | null = null
  ) {
    super("hermes read failed");
    this.name = "HermesReadFailed";
  }
}

/** 처음 실패한 뒤 저절로 두 번 더 읽는다. 그다음은 사람이 「다시 불러오기」를 누른다. */
const AUTO_RELOADS = 2;
const AUTO_RELOAD_MS = 3_000;

/** 마지막으로 답을 받은 때의 실패 수. react-query의 실패 수는 답을 받아도 0으로 돌아가지 않는다. */
const settled = new WeakMap<object, { readonly answers: number; readonly failures: number }>();

export function autoReload(query: {
  state: { status: string; errorUpdateCount: number; dataUpdateCount: number };
}): number | false {
  const { status, errorUpdateCount, dataUpdateCount } = query.state;
  const failing = status === "error";
  let mark = settled.get(query);
  if (mark?.answers !== dataUpdateCount) {
    mark = { answers: dataUpdateCount, failures: errorUpdateCount - (failing ? 1 : 0) };
    settled.set(query, mark);
  }
  const streak = errorUpdateCount - (mark?.failures ?? 0);
  return failing && streak <= AUTO_RELOADS ? AUTO_RELOAD_MS * streak : false;
}

export async function readCohostedStatus(workspaceId: string): Promise<CohostedRead> {
  const read = await fetchCohostedStatus(workspaceId);
  if (read.kind === "unknown" || read.kind === "unreachable") throw new HermesReadFailed(read.kind);
  return read;
}

/** 이 질문은 다섯 화면이 나눠 쓴다. 한 곳이라도 실패를 값으로 넣으면 다른 화면의 답이 지워지므로 옵션을 하나로 둔다. */
export function cohostedStatusQuery(workspaceId: string) {
  return {
    queryKey: ["cohosted-agent", workspaceId],
    queryFn: () => readCohostedStatus(workspaceId),
    retry: false,
    refetchInterval: autoReload,
  } as const;
}

/**
 * 아직 한 번도 못 받은 읽기의 마지막 실패. 저절로 다시 읽는 동안에도 남는다(react-query는 다시 읽기 시작하면 오류를 비운다):
 * 까닭과 할 일이 다시 읽을 때마다 깜빡이지 않는다. 받은 답이 있으면 `null`이다.
 */
export function useUnread(query: { data: unknown; error: Error | null }): Error | null {
  const last = useRef<Error | null>(null);
  if (query.data !== undefined) last.current = null;
  else if (query.error !== null) last.current = query.error;
  return last.current;
}

/** 이만큼 기다렸는데 답이 없으면 늦는 것이다. 요청의 기한(15초)을 다 채울 때까지 할 일을 숨기지 않는다. */
export const SLOW_READ_MS = 3_000;

/** `waiting`이 이만큼 이어졌는가. 답이 오면 바로 거짓이다. */
export function useSlow(waiting: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), SLOW_READ_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  return waiting && slow;
}
