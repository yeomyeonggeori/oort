import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { canEditAgentIdentity } from "@momo/core/features/agents/hubModel";
import type { VerifiedAgentBrandBadge } from "@momo/core/features/hostedAgents/brand";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { LocaleService } from "@momo/core/i18n";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { setAgentProduct, uuidEq, type RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { RadioTile } from "@/design/ui/radio-tile";
import { rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { AgentBrandTile } from "./AgentBrandTile";
import { hostedWorkspaceQuery } from "./hostedCredentialScope";

// =============================================================================
// 어떤 에이전트인지 고르기 (#8092, ADR-0193 D28). 서버는 로그인으로 들어온 것이 닷츠인지 보통의 ChatGPT인지 가를 수 없어서 사람이 고른다. 들어온
// 직후의 창과 에이전트 설정의 프로필이 이 부품 하나를 쓴다. 고르면 답을 기다리지 않고 얼굴이 바뀌고, 안 되면 되돌린다.
//
// 이름 · 핸들로 미리 골라 두지 않는다. 서버가 이 길을 모르면 자리도 없다.
// =============================================================================

/** 초대 목록과 같은 차례다: 부르면 깨어나는 비서가 먼저다. */
const ORDER = ["dots", "grokbot", "hermes", "pickle", "muse"] as const satisfies readonly VerifiedAgentBrandBadge[];
const NAME_KEY: Record<Exclude<VerifiedAgentBrandBadge, "hermes">, PlainMessageKey> = {
  dots: "hostedAgents.quickAdd.guideDotsName",
  grokbot: "hostedAgents.quickAdd.guideGrokName",
  pickle: "hostedAgents.quickAdd.guidePickleName",
  muse: "hostedAgents.quickAdd.guideMuseName",
};
const OTHER = "other";

const productName = (formatMessage: LocaleService["formatMessage"], id: VerifiedAgentBrandBadge) =>
  id === "hermes" ? "Hermes" : formatMessage(NAME_KEY[id]);

/** 이 사람이 이 에이전트가 무엇인지 고를 수 있는가. 바깥 연결로 들어온 에이전트만이다(그 밖은 서버가 거절한다). */
export function useMayChooseProduct(agent: RosterMember | null): boolean {
  const { workspaceId, session } = useSession();
  const workspace = useGuardedCachedQuery({ ...hostedWorkspaceQuery(workspaceId), enabled: agent !== null }).data;
  const { directory } = useDirectory(workspaceId);
  if (agent === null || agent.executionPlace !== "external_connection") return false;
  if (workspace?.agentProductEditable !== true || !workspace.hostedAgentProducts?.length) return false;
  const viewer = { id: session.member.id, kind: session.member.kind, role: memberFor(directory, session.member.id)?.role };
  return canEditAgentIdentity(viewer, agent);
}

export function AgentProductChoice({ agent, offline = false }: { agent: RosterMember; offline?: boolean }) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const name = useId();
  const known = useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.hostedAgentProducts ?? [];
  const key = rosterQueryKey(workspaceId);
  const put = (product: VerifiedAgentBrandBadge | null) =>
    client.setQueryData<RosterMember[]>(key, (rows) =>
      rows?.map((row) => {
        if (!uuidEq(row.id, agent.id)) return row;
        const { product: _before, ...rest } = row;
        return product === null ? rest : { ...rest, product };
      })
    );
  const choose = useMutation({
    mutationFn: (product: VerifiedAgentBrandBadge | null) => setAgentProduct(workspaceId, agent.id, product),
    onMutate: async (product) => {
      await client.cancelQueries({ queryKey: key });
      put(product);
      return { before: agent.product ?? null };
    },
    onError: (_error, _product, held) => put(held?.before ?? null),
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
  const options = [...ORDER.filter((id) => known.includes(id)), OTHER] as const;
  const picked = agent.product ?? OTHER;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" data-testid="agent-product">
      <legend className="mb-2 text-label text-ink-muted">{formatMessage("hostedAgents.product.title")}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((id) => (
          <RadioTile
            key={id}
            name={name}
            value={id}
            checked={picked === id}
            disabled={offline || choose.isPending}
            onSelect={() => choose.mutate(id === OTHER ? null : id)}
            inputTestId={`agent-product-${id}`}
            className="tap-target flex min-w-0 items-center gap-2 rounded-lg border border-line py-1 pl-1 pr-3 hover:bg-surface-hover has-focus-visible:focus-ring data-selected:border-ink"
          >
            <AgentBrandTile verifiedBrandBadge={id === OTHER ? null : id} size="sm" />
            <span className="break-keep text-label text-ink">
              {id === OTHER ? formatMessage("hostedAgents.product.other") : productName(formatMessage, id)}
            </span>
          </RadioTile>
        ))}
      </div>
      {choose.isError && (
        <p role="alert" className="break-keep text-meta text-danger" data-testid="agent-product-failed">
          {formatMessage("hostedAgents.product.failed")}
        </p>
      )}
    </fieldset>
  );
}

/** 에이전트 설정의 프로필에 서는 한 줄. 비어 있어도 조용히 묻기만 하고, 누르면 그 자리에서 고르기가 펼쳐진다. */
export function AgentProductRow({ agent, offline }: { agent: RosterMember; offline: boolean }) {
  const formatMessage = useFormatMessage();
  const mayChoose = useMayChooseProduct(agent);
  const [open, setOpen] = useState(false);
  if (!mayChoose) return null;
  if (open) return <AgentProductChoice agent={agent} offline={offline} />;
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-meta text-ink-muted" data-testid="agent-product-row">
      {agent.product === undefined ? formatMessage("hostedAgents.product.title") : productName(formatMessage, agent.product)}
      <Button type="button" variant="ghost" size="sm" className="tap-target px-2 text-ink" onClick={() => setOpen(true)} data-testid="agent-product-open">
        {formatMessage(agent.product === undefined ? "hostedAgents.product.pick" : "hostedAgents.invite.channelChange")}
      </Button>
    </p>
  );
}
