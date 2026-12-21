import { useId, useState } from "react";
import { ExternalLink } from "lucide-react";
import {
  LOCAL_TOOL_NAME,
  type InstallOnlyToolId,
  type LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  INSTALL_ONLY_STATUS_KEYS,
  INSTALL_ONLY_TOOL_SPECS,
  MY_TOOLS_INSTALL_ONLY_COMMON_KEYS,
  installOnlyToolTone,
  installOnlyToolView,
  toolVersionDisplay,
} from "@momo/core/features/ai/localTools";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { StatusChip } from "@/design/ui/status-chip";
import { ToolMarkTile } from "./toolCardParts";
import { AI_PILL_CHIP_TONE, aiPillChipIcon } from "./toolCardTone";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { openExternalUrl } from "@/lib/tauri";

// Reading this as: AI hub › 내 도구 (install-only tool card) for internal team users
// on web+Tauri, density 6/10, motion 1/10. Reports PATH presence only — zero login
// commands, zero login buttons, zero personal-agent creation (ADR-0228 D1 · 로1).

export interface InstallOnlyToolCardProps {
  tool: InstallOnlyToolId;
  desktop: boolean;
  probe: LocalToolProbe | null;
  scanning: boolean;
}

export function InstallOnlyToolCard({
  tool,
  desktop,
  probe,
  scanning,
}: InstallOnlyToolCardProps) {
  const formatMessage = useFormatMessage();
  const titleId = useId();
  const [openFailed, setOpenFailed] = useState(false);

  const spec = INSTALL_ONLY_TOOL_SPECS[tool];
  const name = LOCAL_TOOL_NAME[tool];
  const mark = formatMessage(spec.markKey);
  const view = desktop ? installOnlyToolView(probe, scanning) : null;
  const version = toolVersionDisplay(undefined);

  const handleOpenGuide = async () => {
    setOpenFailed(false);
    const opened = await openExternalUrl(spec.guideUrl);
    if (!opened) setOpenFailed(true);
  };

  return (
    <Card
      className="flex min-w-0 flex-1 flex-col gap-admin-card-gap p-card"
      data-testid={`tool-card-${tool}`}
      data-install={view ?? "remote"}
      role="group"
      aria-labelledby={titleId}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-full items-center gap-3 sm:basis-0">
          <ToolMarkTile tool={tool} mark={mark} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span id={titleId} className="break-keep text-body font-semibold text-ink">
                {name}
              </span>
              {version !== "" && (
                <span className="text-meta text-ink-muted" data-testid={`tool-card-${tool}-version`}>
                  {version}
                </span>
              )}
            </span>
          </div>
        </div>
        {view !== null && (
          <div className="ms-auto flex shrink-0 flex-wrap items-center gap-2">
            <span data-testid={`tool-card-${tool}-install-pill`} data-view={view}>
              <StatusChip
                tone={AI_PILL_CHIP_TONE[installOnlyToolTone(view)]}
                data-tone={installOnlyToolTone(view)}
                icon={aiPillChipIcon(installOnlyToolTone(view))}
              >
                {formatMessage(INSTALL_ONLY_STATUS_KEYS[view])}
              </StatusChip>
            </span>
          </div>
        )}
      </div>

      <p className="break-keep text-meta text-ink-muted" data-testid={`tool-card-${tool}-detail`}>
        {desktop
          ? formatMessage(spec.detailKey)
          : formatMessage(MY_TOOLS_INSTALL_ONLY_COMMON_KEYS.webNote)}
      </p>

      {openFailed && (
        <p className="break-keep text-meta text-danger" role="alert" data-testid={`tool-card-${tool}-open-failed`}>
          {formatMessage(MY_TOOLS_INSTALL_ONLY_COMMON_KEYS.openFailed)}
        </p>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid={`tool-card-${tool}-actions`}>
        {desktop ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="tap-target"
            onClick={() => void handleOpenGuide()}
            data-testid={`tool-card-${tool}-guide`}
            data-guide-url={spec.guideUrl}
          >
            {formatMessage(spec.guideLabelKey)}
            <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
          </Button>
        ) : (
          <Button asChild size="sm" variant="secondary" className="tap-target">
            <a
              href={spec.guideUrl}
              target="_blank"
              rel="noreferrer"
              data-testid={`tool-card-${tool}-guide`}
              data-guide-url={spec.guideUrl}
            >
              {formatMessage(spec.guideLabelKey)}
              <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
            </a>
          </Button>
        )}
      </div>
    </Card>
  );
}
