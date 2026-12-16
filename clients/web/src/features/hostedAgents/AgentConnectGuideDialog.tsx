import { Info, Plug } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { MembershipRole } from "@momo/core/lib/api";
import { externalAgentEntry } from "@momo/core/features/hostedAgents/entry";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentBrandTile } from "./AgentBrandTile";
import { useOpenExternalAgentDoor } from "./ExternalAgentDoor";

// =============================================================================
// 「에이전트 연결하기」 제품 안내 창 (시안 I5-5, #7506).
//
// 초대 목록에는 바로 추가/요청 가능한 연결만 두고, 아직 연결하지 않은 제품은 이 창으로
// 분리한다(owner I-3 가). 「지금 연결할 수 있어요」와 「시험하고 있어요」 두 묶음으로
// 나누고, 시험 중인 제품(뮤즈 · 닷츠 · 피클)에는 단추를 두지 않는다(I5-Q3 가).
// =============================================================================

const TESTING_GUIDE_ROWS = [
  {
    badge: "muse" as const,
    testId: "guide-testing-muse",
    logoTestId: "guide-logo-muse",
    nameKey: "hostedAgents.quickAdd.guideMuseName",
    detailKey: "hostedAgents.quickAdd.guideMuseDetail",
  },
  {
    badge: "dots" as const,
    testId: "guide-testing-dots",
    logoTestId: "guide-logo-dots",
    nameKey: "hostedAgents.quickAdd.guideDotsName",
    detailKey: "hostedAgents.quickAdd.guideDotsDetail",
  },
  {
    badge: "pickle" as const,
    testId: "guide-testing-pickle",
    logoTestId: "guide-logo-pickle",
    nameKey: "hostedAgents.quickAdd.guidePickleName",
    detailKey: "hostedAgents.quickAdd.guidePickleDetail",
  },
] as const;

export function AgentConnectGuideDialog({
  open,
  onOpenChange,
  channelId,
  viewerRole,
  opener,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channelId: string;
  viewerRole: MembershipRole | undefined;
  opener?: DialogFocusTarget | null;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const openExternalDoor = useOpenExternalAgentDoor();

  const openGrokSettings = () => {
    onOpenChange(false);
    navigate("/settings?section=agents");
  };

  const openGenericGuide = () => {
    const entry = externalAgentEntry({
      role: viewerRole,
      registrationEnabled: true,
      device: "desktop",
      start: { source: "channel", channelId },
    });
    onOpenChange(false);
    if (entry.kind === "open" && openExternalDoor) {
      openExternalDoor({ entry, opener: opener ?? null });
      return;
    }
    navigate("/settings?section=agents");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent opener={opener} data-testid="agent-connect-guide-dialog">
          <div className="flex items-start gap-3 border-b border-line p-6">
            <span
              className="grid size-control-lg shrink-0 place-items-center rounded-md bg-surface-muted text-ink-muted"
              aria-hidden="true"
            >
              <Plug className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle className="break-keep">
                {formatMessage("hostedAgents.quickAdd.guideDialogTitle")}
              </DialogTitle>
              <DialogDescription className="mt-1 break-keep">
                {formatMessage("hostedAgents.quickAdd.guideDialogDescription")}
              </DialogDescription>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
            <section className="flex flex-col gap-2" data-testid="agent-guide-available">
              <h3 className="text-label font-semibold text-ink-muted">
                {formatMessage("hostedAgents.quickAdd.guideAvailableGroup")}
              </h3>
              <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
                <div className="flex flex-wrap items-center gap-3 p-3">
                  <AgentBrandTile verifiedBrandBadge="grokbot" size="sm" testId="guide-logo-grok" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-ink">
                      {formatMessage("hostedAgents.quickAdd.guideGrokName")}
                    </p>
                    <p className="break-keep text-meta text-ink-muted">
                      {formatMessage("hostedAgents.quickAdd.guideGrokDetail")}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={openGrokSettings}
                    data-testid="guide-connect-grok"
                  >
                    {formatMessage("hostedAgents.quickAdd.guideConnectAction")}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-3 p-3">
                  <AgentBrandTile verifiedBrandBadge={null} size="sm" testId="guide-logo-generic" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-ink">
                      {formatMessage("hostedAgents.quickAdd.guideGenericName")}
                    </p>
                    <p className="break-keep text-meta text-ink-muted">
                      {formatMessage("hostedAgents.quickAdd.guideGenericDetail")}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={openGenericGuide}
                    data-testid="guide-connect-generic"
                  >
                    {formatMessage("hostedAgents.quickAdd.guideConnectAction")}
                  </Button>
                </div>
              </div>
            </section>

            <section className="flex flex-col gap-2" data-testid="agent-guide-testing">
              <h3 className="text-label font-semibold text-ink-muted">
                {formatMessage("hostedAgents.quickAdd.guideTestingGroup")}
              </h3>
              <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
                {TESTING_GUIDE_ROWS.map((row) => (
                  <div
                    key={row.testId}
                    className="flex items-start gap-3 p-3"
                    data-testid={row.testId}
                  >
                    <AgentBrandTile
                      verifiedBrandBadge={row.badge}
                      size="sm"
                      testId={row.logoTestId}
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

            <p className="flex items-start gap-2 text-meta text-ink-muted">
              <Info className="mt-1 size-4 shrink-0" aria-hidden="true" />
              <span className="break-keep">
                {formatMessage("hostedAgents.quickAdd.guideLogoNotice")}
              </span>
            </p>
          </div>

          <div className="flex items-center justify-end border-t border-line px-6 py-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onOpenChange(false)}
              data-testid="agent-connect-guide-close"
            >
              {formatMessage("common.action.close")}
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
