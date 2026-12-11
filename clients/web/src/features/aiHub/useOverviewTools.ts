import { useQuery } from "@tanstack/react-query";
import { readProbeFixture } from "@/features/settings/aiMyAccountsModel";
import { IS_TAURI } from "@/lib/env";
import { detectLocalHarnesses } from "@/lib/tauri";
import type { AccountsInput } from "./aiHubOverviewModel";

/**
 * AI 개요가 읽는 이 기기의 내 도구 감지(개요의 「내 도구」 카드와 맨 위 「챙길 것」 카드가 함께 쓴다).
 *
 * 한 쿼리 키라 두 카드가 같이 서도 셸의 상태 명령은 한 번만 돈다. `gcTime: 0`이라 개요를 떠나면 결과를
 * 버리고, 다시 들어올 때마다 새로 묻는다(다시 로그인한 뒤 돌아오면 줄이 걷힌다). 브라우저는 `web`이고
 * 셸을 부르지 않는다. design 캡처 빌드의 감지 견본(`readProbeFixture`)이 있으면 셸 대신 그 값을 쓴다.
 * 오프라인이어도 감지는 돈다(`networkMode: "always"`).
 */
export function useOverviewToolsInput(): AccountsInput {
  const probeFixture = readProbeFixture();
  const probes = useQuery({
    queryKey: ["ai-hub", "overview-local-harness-probes"],
    queryFn: () => detectLocalHarnesses(),
    enabled: IS_TAURI && probeFixture === null,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // 서버가 아니라 이 기기의 셸에 묻는 읽기다: 네트워크가 끊겨도 멈추지 않는다.
    networkMode: "always",
  });
  if (!IS_TAURI && probeFixture === null) return { kind: "web" };
  return { kind: "desktop", probes: probeFixture ?? probes.data ?? null };
}
