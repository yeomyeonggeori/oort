import { Bell } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { getAgentPortEvents, turnOnAgentPortEvents } from "@momo/core/features/hostedAgents/api";
import type { OauthConsentPreview } from "@momo/core/features/hostedAgents/oauthConsent";
import type { MembershipRole } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

const eventsSwitchQuery = (workspaceId: string) => ({
  queryKey: ["hosted-agents", "events-switch", workspaceId] as const,
  queryFn: () => getAgentPortEvents(workspaceId),
  retry: false,
  staleTime: 0,
});

/**
 * 승인 화면의 신호 한 줄(ADR-0162 증보 23, #8092). 신호가 꺼진 공간에 들어온 비서는 불러도 깨어나지 않는다.
 *
 *   승인하면 켜진다        그 사실을 말한다
 *   관리자가 켜야 한다      그 한 줄. 지금 보는 사람은 켤 수 없어 단추가 없다
 *   관리자가 일부러 꺼 뒀다  승인해도 다시 켜지지 않는다. 서버의 미리보기는 이것과 「신호를 안 쓰는 서버」를 가르지 않아서, 관리자에게만 스위치를 읽어
 *                          꺼져 있으면 그 자리에서 켜게 한다. 못 읽었으면 말하지 않는다
 */
export function ConsentSignals({ data, workspaceId, role, disabled }: {
  data: OauthConsentPreview;
  workspaceId: string;
  role: MembershipRole | undefined;
  disabled: boolean;
}) {
  const formatMessage = useFormatMessage();
  // 칸이 없는 옛 서버에는 묻지 않는다.
  const unsaid = data.turnsOnSignals === false && data.signalsNeedAdmin === false;
  const admin = role === "owner" || role === "admin";
  const held = useGuardedCachedQuery({ ...eventsSwitchQuery(workspaceId), enabled: unsaid && admin });
  const turnOn = useMutation({ mutationFn: () => turnOnAgentPortEvents(workspaceId) });

  if (data.turnsOnSignals === true) {
    return (
      <p className="flex items-start gap-2 text-left text-ink" data-testid="oauth-consent-signals">
        <Bell className="size-4 shrink-0" aria-hidden="true" />
        {formatMessage("hostedAgents.dots.consentSignals", { others: data.signalsReachOthers ?? 0 })}
      </p>
    );
  }
  if (data.signalsNeedAdmin === true) {
    return (
      <p className="flex items-start gap-2 text-left text-ink" data-testid="oauth-consent-signals-admin">
        <Bell className="size-4 shrink-0" aria-hidden="true" />
        {formatMessage("hostedAgents.dots.signalsNeedAdmin")}
      </p>
    );
  }
  const on = turnOn.data?.enabled === true;
  if (!on && !(held.data?.installEnabled === true && !held.data.enabled)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-left text-ink" data-testid="oauth-consent-signals-off">
      <Bell className="size-4 shrink-0" aria-hidden="true" />
      <p role="status" className="min-w-0 flex-1 break-keep">
        {formatMessage(on ? "hostedAgents.dots.signalsOn" : turnOn.isError ? "hostedAgents.dots.signalsFailed" : "hostedAgents.dots.signalsOff")}
      </p>
      {!on && (
        <Button type="button" variant="secondary" size="sm" className="tap-target" busy={turnOn.isPending} aria-disabled={disabled || undefined}
          onClick={() => {
            if (!disabled) turnOn.mutate();
          }} data-testid="oauth-consent-signals-on">
          {formatMessage("hostedAgents.dots.signalsTurnOn")}
        </Button>
      )}
    </div>
  );
}
