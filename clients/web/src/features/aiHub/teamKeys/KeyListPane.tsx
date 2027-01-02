import { useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { SlidersHorizontal } from "lucide-react";
import { KEYS_CARD_ANCHOR, KEY_ROW_ANCHOR, MODEL_CARD_ANCHOR } from "@momo/core/features/inbox/keyAttention";
import { fetchProviderLink, type ProviderLink } from "@momo/core/features/settings/api";
import type { AiDefaultsTeamKey } from "@momo/core/features/settings/aiDefaults";
import type { ProviderKeys } from "@momo/core/features/settings/providerKeys";
import { TEAM_AI_QUERY_KEYS } from "@momo/core/features/settings/teamAiStageModel";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { AiDefaultsTable } from "@/features/settings/AiDefaultsTable";
import { AiOfflineBanner } from "@/features/settings/aiAccountsParts";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { KeyListCard } from "./KeyListCard";
import { keyUsers, ModelsCard, useModelRows } from "./ModelsCard";
import type { ProviderKeysHandle } from "./useProviderKeys";

/**
 * 「모델과 키」 탭의 새 화면 (#8099, 시안 A 「한 목록」): 키 목록 → 모델 → 내 기기의 몫. 키 목록을 모르는 옛 서버와 운영자가 아닌 사람은
 * 앞의 화면을 그대로 본다(`AiTeamKeysPane`).
 */
export function KeyListPane({ handle, offline, workspaceId, browserTab, summaryResting, children }: {
  handle: ProviderKeysHandle;
  offline: boolean;
  workspaceId: string;
  browserTab: boolean;
  summaryResting: boolean;
  /** 그 아래의 카드들. 앞의 화면과 같다. */
  children: (link: ProviderLink | undefined) => ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const { hash } = useLocation();
  const list = handle.query.data;
  const directory = useDirectory(workspaceId);
  const link = useGuardedCachedQuery({ queryKey: TEAM_AI_QUERY_KEYS.providerLink, queryFn: fetchProviderLink, retry: false });
  const rows = useModelRows(workspaceId, directory.data, list !== undefined);

  // 인박스의 카드가 가리킨 줄로 간다. 그사이 키가 바뀌어 그 줄이 없으면 카드의 제목으로 간다.
  const landed = useRef("");
  const loaded = list !== undefined && !rows.defaults.isPending;
  useEffect(() => {
    const anchor = hash.slice(1);
    if (!loaded || landed.current === hash || ![KEYS_CARD_ANCHOR, MODEL_CARD_ANCHOR].includes(anchor) && !anchor.startsWith(KEY_ROW_ANCHOR)) return;
    landed.current = hash;
    const row = anchor.startsWith(KEY_ROW_ANCHOR) ? document.getElementById(anchor) : null;
    const target = row ?? document.getElementById(anchor.startsWith(KEY_ROW_ANCHOR) ? KEYS_CARD_ANCHOR : anchor);
    if (!target) return;
    if (!row) target.setAttribute("tabindex", "-1");
    (row ?? target.closest("[data-ui-card]") ?? target).scrollIntoView?.({ block: row ? "center" : "start" });
    target.focus({ preventScroll: true });
  }, [hash, loaded]);

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="ai-team-keys" data-keys="list">
      {offline && <AiOfflineBanner />}
      <KeyListCard handle={handle} offline={offline} usedBy={(key) => (list ? keyUsers(formatMessage, list, rows, key) : [])} />
      {list && list.keys.length > 0 && <ModelsCard workspaceId={workspaceId} list={list} rows={rows} offline={offline} summaryResting={summaryResting} />}
      {list && (
        <Card role="group" aria-labelledby="ai-team-defaults-title" className="flex min-w-0 flex-col gap-admin-card-gap p-card" data-testid="ai-defaults">
          <CardHead icon={<SlidersHorizontal aria-hidden="true" />} title={formatMessage("aiHub.modelsKeys.tableTitle")} titleId="ai-team-defaults-title" />
          <AiDefaultsTable variant="hub" mineOnly teamKey={teamKeyFacts(list)} operator browserTab={browserTab} />
        </Card>
      )}
      {/* 어느 화면인지 알기 전에는 세우지 않는다: 옛 서버면 앞의 화면으로 갈아타면서 같은 것을 두 번 묻는다. */}
      {!handle.query.isPending && children(link.data)}
    </div>
  );
}

/** 「나만」 줄이 읽는 팀 키의 사실. */
function teamKeyFacts(list: ProviderKeys): AiDefaultsTeamKey {
  const key = list.keys.find((one) => one.inUse) ?? list.keys[0];
  return key
    ? { status: "present", name: key.endpointLabel, failed: key.status === "rejected" || key.status === "no_credit", modelCount: null }
    : { status: "absent" };
}
