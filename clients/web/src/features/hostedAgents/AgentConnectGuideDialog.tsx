import { Plug } from "lucide-react";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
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
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentBrandTile } from "./AgentBrandTile";

// =============================================================================
// 「에이전트 연결하기」 제품 안내 창 (시안 I5-5, #7506).
//
// 초대 목록에는 바로 추가/요청 가능한 연결만 두고, 아직 연결하지 않은 제품은 이 창으로
// 분리한다(owner I-3 가). 「지금 연결할 수 있어요」와 「시험하고 있어요」 두 묶음으로
// 나누고, 시험 중인 제품(뮤즈 · 닷츠 · 피클)에는 단추를 두지 않는다(I5-Q3 가).
//
// 두 줄은 화면을 옮기지 않는다(#8037). 고른 종류만 부르는 쪽(`AddChannelMemberProvider`)에 넘기고, 그쪽이 같은 자리에
// 연결 창을 연다. 연결을 만들 수 있는 사람은 소유자 · 관리자뿐이라, 그 밖의 사람에게는 까닭을 말하고 잠근다.
// =============================================================================

const AVAILABLE_GUIDE_ROWS = [
  {
    presetId: "grok",
    badge: "grokbot",
    logoTestId: "guide-logo-grok",
    nameKey: "hostedAgents.quickAdd.guideGrokName",
    detailKey: "hostedAgents.quickAdd.guideGrokDetail",
  },
  {
    presetId: "generic",
    badge: null,
    logoTestId: "guide-logo-generic",
    nameKey: "hostedAgents.quickAdd.guideGenericName",
    detailKey: "hostedAgents.quickAdd.guideGenericDetail",
  },
] as const;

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
  canConnect,
  onConnect,
  opener,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 연결을 만들 수 있는 사람인가(소유자 · 관리자). */
  canConnect: boolean;
  onConnect: (presetId: HostedPresetId) => void;
  opener?: DialogFocusTarget | null;
}) {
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
            <section className="flex flex-col gap-2" data-testid="agent-guide-available">
              <h3 className="text-label font-semibold text-ink-muted">
                {formatMessage("hostedAgents.quickAdd.guideAvailableGroup")}
              </h3>
              <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
                {AVAILABLE_GUIDE_ROWS.map((row) => (
                  <div key={row.presetId} className="flex flex-wrap items-center gap-3 p-3">
                    <AgentBrandTile
                      verifiedBrandBadge={row.badge}
                      size="sm"
                      testId={row.logoTestId}
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        id={`guide-name-${row.presetId}`}
                        className="font-semibold text-ink"
                      >
                        {formatMessage(row.nameKey)}
                      </p>
                      <p className="break-keep text-meta text-ink-muted">
                        {formatMessage(row.detailKey)}
                      </p>
                    </div>
                    <Button
                      id={`guide-connect-${row.presetId}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      // 묶음 바탕(`bg-sheet`) 위에서는 보조 채움이 묻힌다: 시트 위 문법으로 선다.
                      className={cn(
                        "shrink-0 bg-surface shadow-sm hover:bg-surface-hover",
                        !canConnect && "opacity-50"
                      )}
                      aria-labelledby={`guide-connect-${row.presetId} guide-name-${row.presetId}`}
                      aria-describedby={canConnect ? undefined : "guide-admin-only"}
                      aria-disabled={!canConnect || undefined}
                      onClick={() => {
                        if (canConnect) onConnect(row.presetId);
                      }}
                      data-testid={`guide-connect-${row.presetId}`}
                    >
                      {formatMessage("hostedAgents.quickAdd.guideConnectAction")}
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
