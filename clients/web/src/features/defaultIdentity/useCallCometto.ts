import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  canCallDefaultIdentity,
  probeDefaultIdentitySeat,
  seatDefaultIdentity,
  seatRefusal,
  type SeatOutcome,
} from "@momo/core/features/workspace/defaultIdentitySeat";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useSession } from "@/app/session";
import { channelsQueryKey, rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// 코메토 부르기의 상태 하나 (#8182). AI 화면의 확인할 일 · ⌘K의 줄 · 멤버 추가, 세 자리가 이 훅을 각자 그린다.
//
// `null`이면 줄이 서지 않는다: 멤버 · 게스트, 이미 있는 곳, 이 길을 모르는 서버. `undefined`는 아직 모른다.
// 부른 뒤에는 명부에 코메토가 실려 부를 까닭이 없어지지만, 결과와 다음 걸음을 읽을 때까지 줄은 남는다.
// =============================================================================

type Phase =
  | { readonly kind: "offer" }
  | { readonly kind: "calling"; readonly was: Phase }
  | { readonly kind: "ask"; readonly lineKey: PlainMessageKey }
  | { readonly kind: "refused"; readonly lineKey: PlainMessageKey; readonly retry: boolean }
  | { readonly kind: "done"; readonly outcome: SeatOutcome; readonly name: string; readonly keyMissing: boolean };

export interface CallCometto {
  readonly kind: Phase["kind"];
  /** 지금 할 말. */
  readonly line: string;
  readonly detail: string | null;
  /** 단추의 글. 할 일이 없으면 `null`이다. */
  readonly action: string | null;
  /** 부르거나, 다시 부르거나, AI를 붙이러 간다. */
  readonly act: () => void;
  /** 읽었다. 줄을 걷는다. */
  readonly dismiss: () => void;
}

const PROBE_STALE_MS = 5 * 60_000;
const OFFER: Phase = { kind: "offer" };

const DONE_KEY = {
  seated: "directory.callCometto.seated",
  returned: "directory.callCometto.returned",
  already_seated: "directory.callCometto.already",
} as const;

export function useCallCometto({
  active = true,
  onAttach,
}: {
  /** 이 자리가 보이는가. 닫히면 처음으로 돌아간다. */
  active?: boolean;
  /** 「AI 붙이기」: 팀 AI 키를 넣는 곳으로 간다. */
  onAttach: () => void;
}): CallCometto | null | undefined {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const { directory } = useDirectory(workspaceId);
  const wanted = canCallDefaultIdentity(directory.members, session.member.id);
  const probeKey = ["default-identity-probe", workspaceId.toLowerCase()];
  const probe = useGuardedCachedQuery({
    queryKey: probeKey,
    queryFn: ({ signal }) => probeDefaultIdentitySeat(workspaceId, signal),
    enabled: active && wanted,
    retry: false,
    staleTime: PROBE_STALE_MS,
  });
  const [phase, setPhase] = useState<Phase>(OFFER);
  useEffect(() => {
    if (!active) setPhase(OFFER);
  }, [active]);
  const dismiss = useCallback(() => setPhase(OFFER), []);

  const call = async (confirm: boolean) => {
    if (phase.kind === "calling") return;
    setPhase({ kind: "calling", was: phase });
    try {
      const seat = await seatDefaultIdentity(workspaceId, confirm);
      setPhase({ kind: "done", outcome: seat.outcome, name: seat.displayName, keyMissing: seat.keyMissing });
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
      void client.invalidateQueries({ queryKey: channelsQueryKey(workspaceId) });
      // `teamAiSettingKey`의 앞자리. 설정 화면의 모듈을 여기서 가져오면 첫 묶음과 늦게 받는 묶음이 서로를 불러 앱이 뜨지 않는다.
      void client.invalidateQueries({ queryKey: ["settings", "team-ai"] });
    } catch (error) {
      const refusal = seatRefusal(error);
      if (refusal.kind === "absent") {
        client.setQueryData(probeKey, false);
        setPhase(OFFER);
      } else setPhase(refusal);
    }
  };

  if (phase.kind !== "done" && phase.kind !== "calling") {
    if (!active || !wanted || probe.isError) return null;
    if (probe.isPending) return undefined;
    if (probe.data !== true) return null;
  }
  const shown = phase.kind === "calling" ? phase.was : phase;
  const calling = phase.kind === "calling";
  const base = { kind: phase.kind, detail: null, dismiss };
  if (shown.kind === "done") {
    return {
      ...base,
      line:
        shown.outcome === "adopted"
          ? formatMessage("directory.callCometto.adopted", { name: shown.name })
          : formatMessage(DONE_KEY[shown.outcome]),
      detail: shown.keyMissing ? formatMessage("directory.callCometto.attachDetail") : null,
      action: shown.keyMissing ? formatMessage("directory.callCometto.attach") : null,
      act: shown.keyMissing ? onAttach : dismiss,
    };
  }
  const again = shown.kind === "ask";
  const label = formatMessage(
    calling ? "directory.callCometto.calling" : shown.kind === "offer" ? "directory.callCometto.call" : "directory.callCometto.again"
  );
  return {
    ...base,
    line: formatMessage(shown.kind === "offer" || shown.kind === "calling" ? "directory.callCometto.missing" : shown.lineKey),
    action: shown.kind === "refused" && !shown.retry ? null : label,
    act: () => void call(again),
  };
}
