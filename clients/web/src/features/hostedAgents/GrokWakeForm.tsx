import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { registerHostedDoorbell } from "@momo/core/features/hostedAgents/api";
import {
  doorbellFailureMessage,
  doorbellSecretIssue,
  doorbellUrlIssue,
  firstRingCopy,
  parseHostedDoorbellResponse,
  type HostedDoorbellFirstRing,
  type HostedDoorbellRegistration,
} from "@momo/core/features/hostedAgents/doorbell";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/design/ui/secret-input";
import { useOffline } from "@/features/common/useOffline";
import { Field } from "@/features/settings/SettingsFields";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { HOSTED_DOORBELL_MUTATION_SCOPE, purgeHostedDoorbellMutations } from "./doorbellScope";
import { hostedWorkspaceQuery } from "./hostedCredentialScope";
import { invalidateHostedConnection } from "./hostedDisconnectScope";

// =============================================================================
// 그록봇의 웹훅 주소와 키 (#8092). 들어온 그 자리에서 받고, 저장하면 서버가 바로 한 번 울려 그 결과를 말한다. 시험 단추는 없다: 첫 울림과 다시
// 깨우기가 한도 하나를 나눠 써서, 바로 누르면 「너무 이르다」만 돌아온다.
//
// 키는 이 칸에만 산다. 저장하면 비우고 끝자리만 보이며, 실패하면 친 것을 그대로 둔다. 요청 변수 · 캐시 · 기록에는 남지 않는다.
// =============================================================================

/** 이 서버에서 초인종을 쓸 수 있는가. 모르면(옛 서버) 묻지 않는다. */
export function useDoorbellEnabled(enabled = true): boolean | undefined {
  const { workspaceId } = useSession();
  return useGuardedCachedQuery({ ...hostedWorkspaceQuery(workspaceId), enabled }).data?.doorbellEnabled;
}

const RING_TONE = { ok: "text-ok", warn: "text-warn", neutral: "text-ink-muted" } as const;

/** 첫 울림의 결과 한 줄. */
export function FirstRingLine({ ring }: { ring: HostedDoorbellFirstRing }) {
  const formatMessage = useFormatMessage();
  const { key, tone } = firstRingCopy(ring);
  return (
    <p role="status" className={cn("break-keep text-body", RING_TONE[tone])} data-testid="doorbell-first-ring" data-result={ring.result}>
      {formatMessage(key)}
    </p>
  );
}

/** 저장하고 울리는 동안. 길면 12초다. */
export function RingingLine() {
  const formatMessage = useFormatMessage();
  return (
    <p role="status" className="flex items-center gap-2 text-body text-ink-muted" data-testid="doorbell-ringing">
      <Loader2 aria-hidden="true" className="spinner-busy size-4 shrink-0" />
      {formatMessage("hostedAgents.grok.ringing")}
    </p>
  );
}

export function GrokWakeForm({ connectionId }: { connectionId: string }) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const offline = useOffline();
  const urlId = useId();
  const keyId = useId();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [saved, setSaved] = useState<HostedDoorbellRegistration | null>(null);
  const secretRef = useRef("");
  secretRef.current = secret;
  useEffect(() => () => {
    secretRef.current = "";
    purgeHostedDoorbellMutations(client);
  }, [client]);

  const register = useMutation({
    ...HOSTED_DOORBELL_MUTATION_SCOPE,
    mutationFn: async () =>
      parseHostedDoorbellResponse(
        await registerHostedDoorbell(workspaceId, connectionId, { url: url.trim(), secret: secretRef.current })
      ),
    onSuccess: (registered) => {
      setSecret("");
      secretRef.current = "";
      setAttempted(false);
      setSaved(registered);
      invalidateHostedConnection(client, workspaceId, connectionId);
      purgeHostedDoorbellMutations(client);
    },
  });
  const ringing = register.isPending;

  if (saved !== null && !ringing) {
    const wrong = saved.ring?.result === "failed";
    return (
      <div className="flex min-w-0 flex-col gap-2 rounded-lg bg-sheet p-4" data-testid="grok-wake-saved">
        {saved.ring !== undefined && <FirstRingLine ring={saved.ring} />}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 break-all font-mono text-meta text-ink-muted" data-testid="grok-wake-key">
            {saved.url} · {saved.secretMasked}
          </p>
          {wrong && (
            <Button type="button" variant="secondary" size="sm" className="tap-target" onClick={() => setSaved(null)} data-testid="grok-wake-again">
              {formatMessage("hostedAgents.grok.again")}
            </Button>
          )}
        </div>
      </div>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ringing || offline) return;
    setAttempted(true);
    if (doorbellUrlIssue(url) !== null || doorbellSecretIssue(secretRef.current) !== null) return;
    register.mutate();
  };
  return (
    <form noValidate onSubmit={submit} className="flex min-w-0 flex-col gap-3 rounded-lg bg-sheet p-4" data-testid="grok-wake">
      <div className="flex min-w-0 flex-col">
        <h3 className="break-keep text-body font-semibold text-ink">{formatMessage("hostedAgents.grok.wakeTitle")}</h3>
        <p className="break-keep text-meta text-ink-muted">{formatMessage("hostedAgents.grok.wakeLead")}</p>
      </div>
      <Field
        label={formatMessage("hostedAgents.grok.urlLabel")}
        htmlFor={urlId}
        error={attempted ? doorbellUrlIssue(url, formatMessage) : null}
      >
        <Input
          id={urlId}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={url}
          readOnly={ringing}
          onChange={(event) => setUrl(event.target.value)}
          data-testid="grok-wake-url"
        />
      </Field>
      <Field
        label={formatMessage("hostedAgents.grok.keyLabel")}
        htmlFor={keyId}
        error={attempted ? doorbellSecretIssue(secret, formatMessage) : null}
      >
        <SecretInput
          id={keyId}
          name="grok-webhook-key"
          revealable={false}
          autoComplete="off"
          spellCheck={false}
          value={secret}
          readOnly={ringing}
          onChange={(event) => setSecret(event.target.value)}
          data-testid="grok-wake-secret"
        />
      </Field>
      {register.isError && (
        <p role="alert" className="break-keep text-meta text-danger" data-testid="grok-wake-failed">
          {doorbellFailureMessage(formatMessage, "register", register.error)}
        </p>
      )}
      <div className="flex min-h-control flex-wrap items-center justify-between gap-2">
        {ringing ? <RingingLine /> : <span />}
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          busy={ringing}
          aria-disabled={offline || undefined}
          className={cn("tap-target", offline && "opacity-50")}
          data-testid="grok-wake-save"
        >
          {formatMessage("common.action.save")}
        </Button>
      </div>
    </form>
  );
}
