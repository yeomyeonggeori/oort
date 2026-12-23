import { useCallback, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { useSession } from "@/app/session";
import { useShellNav } from "@/app/shellNav";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { useOffline } from "@/features/common/useOffline";
import { SettingsPageHeader } from "@/features/settings/shell/SettingsPageHeader";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MemorySettingsSection } from "./MemorySettingsSection";
import {
  leaveMemorySettings,
  markLeftMemorySettings,
  memorySettingsBackCopy,
  memorySettingsCanGoBack,
  readMemorySettingsOrigin,
} from "./memorySettingsNavigation";

// =============================================================================
// 기억 설정 하위 화면 (`/memory/settings`, QA 시안 12-09 Q6 ②, #6679).
//
// 기억 화면(`/memory`)의 하위 화면으로 두어 머리 왼쪽의 「← 기억」(설정에서
// 들어온 경우에는 「← 설정」, 그 밖의 진입은 온 곳으로)으로 한 칸 뒤로 나온다.
// =============================================================================

export function MemorySettingsRoute() {
  const { workspaceId } = useSession();
  const { isMobile } = useShellNav();
  const offline = useOffline();
  const navigate = useNavigate();
  const location = useLocation();
  const formatMessage = useFormatMessage();
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  const origin = readMemorySettingsOrigin(location.state);
  const canGoBack = memorySettingsCanGoBack(location.state);
  const backCopy = memorySettingsBackCopy(origin, canGoBack);
  const backLabel = formatMessage(backCopy.labelKey);
  const backAriaLabel = formatMessage(backCopy.ariaLabelKey);

  // 뒤로 단추 클릭뿐 아니라 브라우저 · 앱의 뒤로 가기(`popstate`)로 빠져나갈 때도
  // 기억 화면의 「설정」 단추(또는 설정 목차의 기억 줄)로 초점이 돌아가도록 언마운트 시 남긴다.
  const returnTargetRef = useRef<"memory" | "settings">(
    origin === "settings" ? "settings" : "memory",
  );
  returnTargetRef.current = origin === "settings" ? "settings" : "memory";

  useLayoutEffect(() => {
    return () => {
      markLeftMemorySettings(returnTargetRef.current);
    };
  }, []);

  const handleBack = useCallback(() => {
    leaveMemorySettings(navigate, location.state);
  }, [navigate, location.state]);

  return (
    <div
      className="flex min-w-0 flex-1 flex-col"
      data-testid="memory-settings-route"
    >
      <header className="border-b border-line bg-pane px-4 py-2">
        <div className="flex w-full items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <SidebarDrawerToggle />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn(
                "tap-target gap-1 text-ink-muted hover:text-ink",
                !isMobile && "-ms-3",
              )}
              onClick={handleBack}
              aria-label={backAriaLabel}
              data-testid="memory-settings-back"
              data-origin={origin}
            >
              <ArrowLeft aria-hidden="true" />
              <span>{backLabel}</span>
            </Button>
          </div>
          <TryOnHeadSlot />
        </div>
      </header>

      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto bg-ground",
          isMobile ? "px-4 py-6" : "px-6 py-8",
        )}
        data-testid="memory-settings-body"
      >
        <div className="settings-page">
          <SettingsPageHeader
            ref={headingRef}
            title={formatMessage("settings.memory.title")}
            includeTryOnSlot={false}
          />
          <MemorySettingsSection
            workspaceId={workspaceId}
            offline={offline}
            autoFocusFirstControl
            fallbackFocusRef={headingRef}
          />
        </div>
      </div>
    </div>
  );
}
