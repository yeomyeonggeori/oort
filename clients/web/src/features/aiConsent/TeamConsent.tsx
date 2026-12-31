import { useState } from "react";
import type { consentModel } from "@momo/core/features/aiConsent/model";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { Switch } from "@/design/ui/switch";
import { ComettoPicture } from "@/design/brand/ComettoPicture";
import { useConsent } from "./useConsent";

export type JoinPrompt = NonNullable<ReturnType<typeof consentModel>["join"]>;

// E1 cannot accept an answer before sign-in. Only mount with a preview and a join writer.
export function JoinConsent({prompt, disabled, onChoice}: {
  prompt: JoinPrompt; disabled: boolean; onChoice: (recipients: JoinPrompt["recipients"], allowed: boolean) => void;
}) {
  const [checked, setChecked] = useState(prompt.checked);
  return <Card className="flex items-center justify-between gap-3 p-card wrap-anywhere">
    <div>
      <p className="text-body font-semibold">{prompt.title}</p>
      <p className="text-meta text-ink-muted">{prompt.line} {prompt.router}</p>
    </div>
    <Switch aria-label={prompt.title} checked={checked} disabled={disabled} onCheckedChange={next => {
      setChecked(next);
      onChoice(prompt.recipients, next);
    }} />
  </Card>;
}

export function ConsentTask({offline}: {offline: boolean}) {
  const consent = useConsent();
  const prompt = consent?.view?.inbox;
  const data = consent?.data;
  if (!consent || !prompt || !data || data.mode === "missing") return null;
  const answer = (allowed: boolean) => void consent.save(() => consent.actions.inbox(data, allowed));
  return <Card className="m-3 flex flex-col gap-3 p-4 wrap-anywhere">
    <div className="flex items-center gap-3">
      <ComettoPicture px={40} className="size-control-lg shrink-0 rounded-agent-face" />
      <div>
        <h2 className="text-body font-semibold">{prompt.title}</h2>
        <p className="text-meta text-ink-muted">{prompt.line} {prompt.router}</p>
        {prompt.effective && <p className="text-meta text-ink-muted" data-numeric="">{prompt.effective}</p>}
      </div>
    </div>
    {consent.error && <p role="alert" className="text-meta text-danger">{consent.error}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" size="sm" variant="secondary" disabled={offline || consent.busy} onClick={() => answer(false)}>{prompt.decline}</Button>
      <Button type="button" size="sm" disabled={offline || consent.busy} onClick={() => answer(true)}>{prompt.allow}</Button>
    </div>
  </Card>;
}
