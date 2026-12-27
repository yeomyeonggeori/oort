import { useEffect, useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { listDevCredentialCalls, type DevCredentialCall } from "@momo/core/features/auth/devAccess";
import { uuidEq } from "@momo/core/lib/api";
import { DEV_ACCESS_QUERY_KEY, devCredentialsQuery, devCredentialsQueryPrefix } from "@/features/settings/devAccessQuery";
import type { AttachedList } from "@/lib/tauriRepoAttach";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { readAttachMarks, writeAttachMarks, type AttachMark } from "../projectMemory";

// 붙인 연결이 서버에 살아 있나, 도구가 정말 썼나 (#8080, ADR-0190 D3-m). 셸을 부르지 않고 서버만 읽는다. 한 번 본 것은 기억한다: 호출 기록은 20줄뿐이다.

const EVERY_MS = 60_000;
const callsKey = (workspaceId: string, id: string) => [...DEV_ACCESS_QUERY_KEY, "attached-calls", workspaceId, id.toLowerCase()] as const;
const callsQuery = (workspaceId: string, id: string) => ({
  queryKey: callsKey(workspaceId, id),
  queryFn: () => listDevCredentialCalls(workspaceId, id),
  retry: false,
  refetchInterval: EVERY_MS,
  refetchOnWindowFocus: true,
});

/** `oort`가 붙을 때 스스로 묻는 「나는 누구」는 도구가 쓴 것이 아니다. */
export const isUse = ({ name, result }: Pick<DevCredentialCall, "name" | "result">): boolean => result === "success" && !/^GET \S*\/dev-access\/self$/.test(name);

export interface AttachUse {
  /** 모르면 `undefined`: 아직 못 읽었거나, 읽은 것이 붙이기보다 앞이다. */
  onServer: (connectionId: string, attachedAtMs: number) => boolean | undefined;
  used: (connectionId: string) => boolean;
  /** 이 연결로 바뀌기 전의 번호. */
  before: (connectionId: string) => readonly string[];
  /** 방금 붙였다. 옛 번호를 잇고, 서버를 다시 읽는다. */
  replaced: (connectionId: string, old: readonly string[]) => void;
}

/** `asked`는 이 화면이 그리는 줄의 연결, `holding`은 그 가운데 지금 업무를 쥔 것이다. */
export function useAttachUse(workspaceId: string, list: AttachedList, asked: readonly string[], holding: readonly string[]): AttachUse {
  const client = useQueryClient();
  const [marks, setMarks] = useState(readAttachMarks);
  const now = useRef(marks);
  const keep = (next: Record<string, AttachMark>) => {
    if (JSON.stringify(next) === JSON.stringify(now.current)) return;
    now.current = next;
    writeAttachMarks(next);
    setMarks(next);
  };
  const markOf = (id: string): AttachMark => marks[id.toLowerCase()] ?? {};
  const credentials = useGuardedCachedQuery({ ...devCredentialsQuery(workspaceId, "mine"), keepPrevious: true, refetchInterval: EVERY_MS, refetchOnWindowFocus: true, enabled: asked.length > 0 });
  const unproven = asked.filter((id) => markOf(id).used !== true);
  const calls = useQueries({ queries: unproven.map((id) => callsQuery(workspaceId, id)) });

  const called = unproven.filter((_, at) => calls[at]?.data?.some(isUse));
  const lastUsed = new Map((credentials.data ?? []).map((one) => [one.id.toLowerCase(), one.lastUsedAtMs ?? one.createdAtMs]));
  const seen = JSON.stringify([called, holding, asked.map((id) => lastUsed.get(id.toLowerCase()) ?? null), list.readable, list.rows.map((row) => row.connectionId)]);
  useEffect(() => {
    const next = { ...now.current };
    // 붙은 것이 아닌 번호는 잊는다. 목록을 못 읽었으면 아무것도 잊지 않는다.
    if (list.readable) for (const id of Object.keys(next)) if (!list.rows.some((row) => uuidEq(row.connectionId, id))) delete next[id];
    for (const raw of asked) {
      const id = raw.toLowerCase();
      const at = lastUsed.get(id);
      const mark = { ...next[id] };
      if (at !== undefined) mark.since ??= at;
      if (called.includes(raw) || holding.includes(raw) || (at !== undefined && mark.since !== undefined && at > mark.since)) mark.used = true;
      if (Object.keys(mark).length > 0) next[id] = mark;
    }
    keep(next);
    // 읽은 것이 바뀐 때만 본다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seen]);

  return {
    onServer: (id, attachedAtMs) => (credentials.data === undefined || credentials.dataUpdatedAt <= attachedAtMs ? undefined : lastUsed.has(id.toLowerCase())),
    used: (id) => markOf(id).used === true,
    before: (id) => markOf(id).before ?? [],
    replaced: (id, old) => {
      const before = [...new Set([...old, ...old.flatMap((one) => now.current[one.toLowerCase()]?.before ?? [])])];
      if (before.length > 0) keep({ ...now.current, [id.toLowerCase()]: { ...now.current[id.toLowerCase()], before } });
      void client.invalidateQueries({ queryKey: devCredentialsQueryPrefix(workspaceId) });
    },
  };
}
