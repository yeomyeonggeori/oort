import { useEffect, useId, useMemo, useState } from "react";
import { joinNotice, watchJoinPreview, type JoinChoice } from "@momo/core/features/aiConsent/join";
import { Button } from "@/design/ui/button";
import { Switch } from "@/design/ui/switch";
import { useLocaleService } from "@/i18n/useLocaleService";

export function useJoinConsent(base: string, code: string, disabled: boolean) {
  const id = useId();
  const locale = useLocaleService();
  const invite = useMemo(() => ({ base, code }), [base, code]);
  const [preview, setPreview] = useState<{ invite: typeof invite; choice: JoinChoice }>();
  useEffect(() => watchJoinPreview(invite.base, invite.code, choice => setPreview({ invite, choice })), [invite]);

  // Invalidate the previous answer during render, even if both invites have the same companies.
  if (!preview || preview.invite !== invite) return { panel: null, aiConsents: undefined };
  const { choice } = preview;
  const { title, before, companies, after, labels, aiConsents } = joinNotice(locale, choice);
  const update = (patch: Partial<Pick<JoinChoice, "allowed" | "expanded">>) =>
    setPreview({ invite, choice: { ...choice, ...patch } });
  const panel = (
    <div className="flex min-h-onboarding-control items-center gap-3 break-keep wrap-anywhere" data-testid="consent-join">
      <div className="min-w-0 flex-1">
        <label id={id + "title"} htmlFor={id} className="block text-label font-medium text-ink">{title}</label>
        <div id={id + "line"} className="text-meta text-ink-muted">
          {before}
          <Button type="button" variant="ghost" size="sm" aria-expanded={choice.expanded} disabled={disabled}
            className="touch-target inline h-auto min-w-0 whitespace-normal align-baseline -mx-marker rounded-sm px-marker text-meta font-normal underline underline-offset-4"
            onClick={() => update({ expanded: !choice.expanded })}>{companies}</Button>
          {after}
          {choice.expanded && <p className="text-ink">{labels}</p>}
        </div>
      </div>
      <Switch id={id} labelledBy={id + "title"} describedBy={id + "line"} checked={choice.allowed} disabled={disabled}
        onCheckedChange={allowed => update({ allowed })} />
    </div>
  );
  return { panel, aiConsents };
}
