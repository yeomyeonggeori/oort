import { useState } from "react";
import { ArrowUpRight, Server } from "lucide-react";
import { scheduleTime } from "@momo/core/features/aiConsent/actions";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { Switch } from "@/design/ui/switch";
import { useConsent } from "@/features/aiConsent/useConsent";
import { isDesktop, openExternalUrl } from "@/lib/tauri";
import { AiLogo } from "./aiAccountsParts";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";

export function ConsentSection({offline}: {offline: boolean}) {
  const consent = useConsent();
  const [when, setWhen] = useState("");
  const [withdrawn, setWithdrawn] = useState(false);
  if (!consent?.view || !consent.data) return null;
  const {data, view, actions, device, locale, busy, pending, save, setPending, setError, server, refreshDevice} = consent;
  const {summary, rows, unavailable, schedule, links} = view.settings;
  const locked = busy || offline;
  const whenMs = Date.parse(when);
  function changeDevice(next: boolean) {
    try {
      device.write(next);
      setError(undefined);
      setWithdrawn(!next);
      refreshDevice();
    } catch {
      setError(locale.formatMessage("teamAi.consent.failed"));
    }
  }
  const external = rows.filter(row => row.key !== "local");
  const local = rows.find(row => row.key === "local");
  return (
    <div className="flex min-w-0 flex-col gap-4 wrap-anywhere">
      {(view.settings.device || external.length > 0 || unavailable.length > 0) && (
        <SettingsSection description={summary}>
          {view.settings.device && <SettingsRow keep label={view.settings.device.label}>
            <Switch aria-label={view.settings.device.label} checked={view.settings.device.checked} onCheckedChange={changeDevice} />
          </SettingsRow>}
          {external.map(({key, label, agents, warning, removed, toggle}) => (
            <SettingsRow keep key={key} label={label}
              leading={<AiLogo tool={key === "company:anthropic" ? "claude" : key === "company:xai" ? "grok" : undefined} mark={Array.from(label)[0]} />}
              description={[agents.join(", "), warning, removed].filter(Boolean).join(" · ")}>
              {toggle && data.mode !== "missing" && (
                <Switch aria-label={label} checked={toggle.checked} disabled={locked || toggle.disabled}
                  onCheckedChange={allowed => {
                    setWithdrawn(!allowed);
                    void save(() => actions.toggle(data, {key, allowed}, setPending));
                  }} />
              )}
            </SettingsRow>
          ))}
          {unavailable.map(({text, hint}, index) => <SettingsRow key={index} label={text} description={hint} />)}
        </SettingsSection>
      )}
      {consent.error ? <p role="alert" className="px-4 text-meta text-danger">{consent.error}</p>
        : withdrawn && <p role="status" className="px-4 text-meta text-ink-muted">{view.settings.withdraw}</p>}
      {local && <SettingsSection><SettingsRow label={local.label} description={local.agents.join(", ")}
        leading={<AiLogo mark={<Server aria-hidden className="size-4" />} />} /></SettingsSection>}
      {schedule && <SettingsSection>
        <SettingsRow label={schedule.label}
          description={<span data-numeric="">{[view.effective, schedule.answered].filter(Boolean).join(" · ")}</span>} stack>
          <Input type="datetime-local" aria-label={schedule.label} value={when} disabled={locked}
            onChange={event => setWhen(event.target.value)} />
          <Button type="button" size="sm" busy={busy && !pending}
            disabled={offline || !scheduleTime(data, whenMs, Date.now())}
            onClick={() => void save(() => actions.schedule(data, whenMs, Date.now()))}>{schedule.label}</Button>
        </SettingsRow>
      </SettingsSection>}
      <SettingsSection>
        {Object.entries(links).map(([path, label]) => {
          const href = new URL("/" + path, server).href;
          return <a key={path} className="press-instant-fill flex items-center justify-between gap-2 rounded-md p-card text-body text-ink hover:bg-surface-hover focus-visible:focus-ring"
            href={href} target="_blank" rel="noopener noreferrer" onClick={event => {
              if (isDesktop()) { event.preventDefault(); void openExternalUrl(href); }
            }}>{label}<ArrowUpRight className="size-4 text-ink-muted" aria-hidden /></a>;
        })}
      </SettingsSection>
    </div>
  );
}
