import { Plug } from "lucide-react";
import type { AssistantKind } from "@momo/core/features/hostedAgents/externalPresets";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { ASSISTANT_NOT_IN, myAssistant } from "@momo/core/features/hostedAgents/myAssistant";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
import type { VerifiedAgentBrandBadge } from "@momo/core/features/hostedAgents/quickAdd";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { AgentBrandTile } from "./AgentBrandTile";
import { hostedListQuery, hostedOauthAvailableQuery, hostedWorkspaceQuery } from "./hostedCredentialScope";

// =============================================================================
// 「에이전트 연결하기」 제품 안내 창 (시안 I5-5, #7506).
//
// 초대 목록에는 바로 추가/요청 가능한 연결만 두고, 아직 연결하지 않은 제품은 이 창으로
// 분리한다(owner I-3 가). 「지금 연결할 수 있어요」와 「시험하고 있어요」 두 묶음으로
// 나누고, 시험 중인 제품에는 단추를 두지 않는다(I5-Q3 가). 뮤즈는 서버가 초대를 받을 때, 닷츠는 로그인으로 붙는 문이
// 열렸을 때 되는 쪽에 선다(#8092). 이미 들어와 있는 내 것은 어느 쪽에도 서지 않는다. 피클은 아직 시험 중이다.
//
// 초대를 받는 서버에서 이 창은 초대할 수 없는 채널(비공개 · 게스트)의 「다른 방법으로 연결」로만 온다. 그래서 뮤즈도 초대로 돌려보내지 않고
// 다른 줄과 같은 연결 창으로 간다.
//
// 두 줄은 화면을 옮기지 않는다(#8037). 고른 종류만 부르는 쪽(`AddChannelMemberProvider`)에 넘기고, 그쪽이 같은 자리에
// 연결 창을 연다. 연결을 만들 수 있는 사람은 소유자 · 관리자뿐이라, 그 밖의 사람에게는 까닭을 말하고 잠근다.
// =============================================================================

interface AvailableRow {
  id: "muse" | "dots" | HostedPresetId;
  badge: VerifiedAgentBrandBadge | null;
  nameKey: PlainMessageKey;
  detailKey: PlainMessageKey;
  actionKey: PlainMessageKey;
  go: () => void;
}

const TESTING_GUIDE_ROWS = [
  { id: "muse", nameKey: "hostedAgents.quickAdd.guideMuseName", detailKey: "hostedAgents.quickAdd.guideMuseDetail" },
  { id: "dots", nameKey: "hostedAgents.quickAdd.guideDotsName", detailKey: "hostedAgents.quickAdd.guideDotsDetail" },
  { id: "pickle", nameKey: "hostedAgents.quickAdd.guidePickleName", detailKey: "hostedAgents.quickAdd.guidePickleDetail" },
] as const;

type Actions = {
  /** `kind`는 처음 이름을 정한다(「○○의 뮤즈」). 없으면 고른 연결의 종류다. */
  onConnect: (presetId: HostedPresetId, kind?: AssistantKind) => void;
  /** 닷츠의 주소 연결 창. */
  onBringDots: (bring: { resume: HostedAgentConnection | null; again: boolean }) => void;
};

/** 지금 되는 줄과, 뮤즈 · 닷츠의 문이 열렸는지. 창이 서 있는 동안에만 읽는다. */
function useGuideRows(canConnect: boolean, { onConnect, onBringDots }: Actions) {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const { directory } = useDirectory(workspaceId);
  const museOpen = useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.agentInvitesEnabled === true;
  const connections = useGuardedCachedQuery({ ...hostedListQuery(workspaceId), enabled: canConnect }).data ?? null;
  const dotsOpen = useGuardedCachedQuery({ ...hostedOauthAvailableQuery(workspaceId), enabled: canConnect }).data === true;
  const mine = (id: "muse" | "dots") =>
    myAssistant(id, { members: directory.members, connections, viewerId: session.member.id, formatMessage, nowMs: Date.now() });

  const rows: AvailableRow[] = [];
  const connect = { actionKey: "hostedAgents.quickAdd.guideConnectAction" } as const;
  const muse = mine("muse");
  if (museOpen && muse !== "unknown" && muse?.stage !== "in") {
    rows.push({
      id: "muse", badge: "muse", nameKey: "hostedAgents.quickAdd.guideMuseName", detailKey: "hostedAgents.quickAdd.guideGrokDetail",
      ...connect, go: () => onConnect("generic", "muse"),
    });
  }
  const dots = mine("dots");
  if (dotsOpen && dots !== "unknown" && dots?.stage !== "in") {
    const said = dots === null ? null : ASSISTANT_NOT_IN[dots.stage];
    const waiting = dots?.stage === "waiting";
    rows.push({
      id: "dots", badge: "dots", nameKey: "hostedAgents.quickAdd.guideDotsName", detailKey: said?.says ?? "hostedAgents.dots.reads",
      actionKey: said?.label ?? connect.actionKey,
      go: () => onBringDots({ resume: waiting ? dots.connection : null, again: dots !== null && !waiting }),
    });
  }
  rows.push(
    {
      id: "grok", badge: "grokbot", nameKey: "hostedAgents.quickAdd.guideGrokName", detailKey: "hostedAgents.quickAdd.guideGrokDetail",
      ...connect, go: () => onConnect("grok"),
    },
    {
      id: "generic", badge: null, nameKey: "hostedAgents.quickAdd.guideGenericName", detailKey: "hostedAgents.quickAdd.guideGenericDetail",
      ...connect, go: () => onConnect("generic"),
    }
  );
  const opened = { muse: museOpen, dots: dotsOpen, pickle: false };
  return { rows, testing: TESTING_GUIDE_ROWS.filter((row) => !opened[row.id]) };
}

export function AgentConnectGuideDialog({
  open,
  onOpenChange,
  canConnect,
  opener,
  ...actions
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 연결을 만들 수 있는 사람인가(소유자 · 관리자). */
  canConnect: boolean;
  opener?: DialogFocusTarget | null;
} & Actions) {
  const formatMessage = useFormatMessage();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent opener={opener} data-testid="agent-connect-guide-dialog">
          <DialogHeader
            icon={<Plug aria-hidden="true" />}
            title={formatMessage("hostedAgents.quickAdd.guideDialogTitle")}
          >
            <DialogDescription className="break-keep">
              {formatMessage("hostedAgents.quickAdd.guideDialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <DialogBody scrollClassName="flex flex-col gap-4">
            <GuideGroups canConnect={canConnect} {...actions} />
          </DialogBody>

          <DialogFooter
            cancelLabel={formatMessage("common.action.close")}
            onCancel={() => onOpenChange(false)}
            cancelTestId="agent-connect-guide-close"
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

/** 두 묶음. 창이 서 있는 동안에만 마운트해서, 닫힌 창이 아무것도 묻지 않게 한다. */
function GuideGroups({ canConnect, ...actions }: { canConnect: boolean } & Actions) {
  const formatMessage = useFormatMessage();
  const { rows, testing } = useGuideRows(canConnect, actions);
  return (
    <>
      <section className="flex flex-col gap-2" data-testid="agent-guide-available">
        <h3 className="text-label font-semibold text-ink-muted">
          {formatMessage("hostedAgents.quickAdd.guideAvailableGroup")}
        </h3>
        <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
          {rows.map((row) => (
            <div key={row.id} className="flex flex-wrap items-center gap-3 p-3">
              <AgentBrandTile
                verifiedBrandBadge={row.badge}
                size="sm"
                testId={`guide-logo-${row.id}`}
              />
              <div className="min-w-0 flex-1">
                <p
                  id={`guide-name-${row.id}`}
                  className="font-semibold text-ink"
                >
                  {formatMessage(row.nameKey)}
                </p>
                <p className="break-keep text-meta text-ink-muted">
                  {formatMessage(row.detailKey)}
                </p>
              </div>
              <Button
                id={`guide-connect-${row.id}`}
                type="button"
                size="sm"
                variant="secondary"
                // 묶음 바탕(`bg-sheet`) 위에서는 보조 채움이 묻힌다: 시트 위 문법으로 선다.
                className={cn(
                  "shrink-0",
                  !canConnect && "opacity-50"
                )}
                aria-labelledby={`guide-connect-${row.id} guide-name-${row.id}`}
                aria-describedby={canConnect ? undefined : "guide-admin-only"}
                aria-disabled={!canConnect || undefined}
                onClick={() => {
                  if (canConnect) row.go();
                }}
                data-testid={`guide-connect-${row.id}`}
              >
                {formatMessage(row.actionKey)}
              </Button>
            </div>
          ))}
        </div>
        {!canConnect && (
          <p
            id="guide-admin-only"
            className="break-keep text-meta text-ink-muted"
            data-testid="guide-admin-only"
          >
            {formatMessage("hostedAgents.quickAdd.guideAdminOnly")}
          </p>
        )}
      </section>

      <section className="flex flex-col gap-2" data-testid="agent-guide-testing">
        <h3 className="text-label font-semibold text-ink-muted">
          {formatMessage("hostedAgents.quickAdd.guideTestingGroup")}
        </h3>
        <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
          {testing.map((row) => (
            <div
              key={row.id}
              className="flex items-start gap-3 p-3"
              data-testid={`guide-testing-${row.id}`}
            >
              <AgentBrandTile
                verifiedBrandBadge={row.id}
                size="sm"
                testId={`guide-logo-${row.id}`}
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-ink">{formatMessage(row.nameKey)}</p>
                <p className="break-keep text-meta text-ink-muted">
                  {formatMessage(row.detailKey)}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
