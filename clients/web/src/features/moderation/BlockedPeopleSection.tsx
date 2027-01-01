import type { MemberBlock } from "@momo/core/features/moderation/blocks";
import { fetchMyBlocks, myBlocksKey } from "@momo/core/features/moderation/blocks";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { Skeleton } from "@/features/common/States";
import { SettingsRow } from "@/features/settings/shell/SettingsRow";
import { SettingsSection } from "@/features/settings/shell/SettingsSection";
import { Avatar } from "@/features/timeline/MessageRow";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { useBlock } from "./useBlock";

// 설정 › 차단한 사람 (ADR-0241 D6). 누구인지와 「차단 풀기」뿐이다. 떠난 사람도 줄로 남아 풀 수 있다: 다시 들어오면 차단은 그대로이기 때문이다.

export function BlockedPeopleSection() {
  const { workspaceId, session } = useSession();
  const t = useFormatMessage();
  const query = useGuardedCachedQuery({
    queryKey: myBlocksKey(workspaceId, session.member.id),
    queryFn: () => fetchMyBlocks(workspaceId),
    keepPrevious: true,
  });
  return (
    <SettingsSection testId="blocked-people">
      {query.data === undefined ? (
        query.isError ? (
          <LoadFailureNote titleKey={CONNECTION_KEYS.loadBlocksTitle} cause={loadCauseOf(query.error)} onRetry={() => void query.refetch()} separator={false} testId="blocked-people-failed" />
        ) : (
          <Skeleton ready={false} rows={3} className="p-4" />
        )
      ) : !query.data?.length ? (
        <SettingsRow plain label={t("moderation.block.empty")} testId="blocked-people-empty" />
      ) : (
        query.data.map((block) => <BlockedRow key={block.memberId} block={block} />)
      )}
    </SettingsSection>
  );
}

function BlockedRow({ block }: { block: MemberBlock }) {
  const t = useFormatMessage();
  const { workspaceId } = useSession();
  const { directory, isPending } = useDirectory(workspaceId);
  const { unblock, busy, error } = useBlock(block.memberId);
  const member = memberFor(directory, block.memberId);
  // 명부를 받는 중에는 떠났다고 하지 않는다.
  const name = member?.displayName ?? (isPending ? "" : t("moderation.block.left"));
  return (
    // 이름과 짧은 단추 하나라 좁아도 한 줄이다. 폰과 같다. 긴 이름은 단추를 밀지 않고 접힌다.
    <SettingsRow
      keep
      leading={<Avatar member={member} className="shrink-0" faceSize={32} />}
      label={<span className="[overflow-wrap:anywhere]">{name}</span>}
      description={error === null ? undefined : <span role="alert" className="text-danger">{error}</span>}
      testId="blocked-person"
    >
      <Button type="button" size="sm" variant="secondary" className="tap-target shrink-0" busy={busy} onClick={unblock} data-testid="blocked-person-undo">
        {t(busy ? "moderation.block.undoBusy" : "moderation.block.undo")}
      </Button>
    </SettingsRow>
  );
}
