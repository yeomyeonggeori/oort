import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import {
  PERSONAL_AGENT_KEYS,
  PERSONAL_HARNESS_WIRE,
  normalizePersonalAlias,
  personalAgentErrorKey,
  personalAliasValid,
  type PersonalAgentSummary,
} from "@momo/core/features/ai/harnessCard";
import {
  LOCAL_AGENT_STAGE_KEYS,
  isPersonalAgentServerBlockedError,
  localAgentAliasDialogTitle,
} from "@momo/core/features/onboarding/localAgentStage";
import { defaultAgentHandle } from "@momo/core/features/onboarding/subscriptionRegister";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import {
  PersonalAgentError,
  type PersonalAgentPort,
} from "@/features/aiHub/tools/personalAgentPort";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: onboarding (개인 에이전트 별칭 등록 창, #6616 · ADR-0228 로2) for
// internal team users on Tauri desktop, density 5/10, motion 1/10.
//
// 도구를 찾기만 해서는 서버에 멤버를 만들지 않는다. 이 창에서 사용자가 별칭을 확인해
// 제출할 때만 `POST /v1/workspaces/{ws}/personal-agents`를 1회 부른다.

export interface PersonalAgentAliasDialogProps {
  /** 이 화면에서 부르는 도구 이름. */
  toolName: string;
  harness: LocalHarnessId | null;
  memberHandle: string;
  port: PersonalAgentPort;
  offline: boolean;
  onClose: () => void;
  onConnected: (agent: PersonalAgentSummary) => void;
  onServerBlocked: () => void;
  onForbidden: () => void;
}

export function PersonalAgentAliasDialog({
  toolName,
  harness,
  memberHandle,
  port,
  offline,
  onClose,
  onConnected,
  onServerBlocked,
  onForbidden,
}: PersonalAgentAliasDialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={harness !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      {harness !== null && (
        <AliasDialogBody
          key={harness}
          toolName={toolName}
          harness={harness}
          memberHandle={memberHandle}
          port={port}
          offline={offline}
          busy={busy}
          onBusyChange={setBusy}
          onClose={onClose}
          onConnected={onConnected}
          onServerBlocked={onServerBlocked}
          onForbidden={onForbidden}
        />
      )}
    </Dialog>
  );
}

function AliasDialogBody({
  toolName,
  harness,
  memberHandle,
  port,
  offline,
  busy,
  onBusyChange,
  onClose,
  onConnected,
  onServerBlocked,
  onForbidden,
}: {
  toolName: string;
  harness: LocalHarnessId;
  memberHandle: string;
  port: PersonalAgentPort;
  offline: boolean;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onConnected: (agent: PersonalAgentSummary) => void;
  onServerBlocked: () => void;
  onForbidden: () => void;
}) {
  const formatMessage = useFormatMessage();
  const defaultHandle = useMemo(
    () => defaultAgentHandle(harness, memberHandle),
    [harness, memberHandle]
  );
  const [alias, setAlias] = useState(defaultHandle);
  const [errorKey, setErrorKey] = useState<PlainMessageKey | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const fieldId = useId();
  const hintId = `${fieldId}-hint`;
  const errorId = `${fieldId}-error`;
  const titleMsg = localAgentAliasDialogTitle(toolName);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const submit = async () => {
    if (busy || offline) return;
    const normalized = normalizePersonalAlias(alias);
    if (!personalAliasValid(normalized)) {
      setErrorKey(PERSONAL_AGENT_KEYS.aliasInvalid);
      inputRef.current?.focus();
      return;
    }
    onBusyChange(true);
    setErrorKey(null);
    try {
      const created = await port.enable(PERSONAL_HARNESS_WIRE[harness], normalized);
      onConnected(created);
      onClose();
    } catch (caught) {
      const status = caught instanceof PersonalAgentError ? caught.status : 0;
      const code = caught instanceof PersonalAgentError ? caught.code : null;
      if (status === 403 && !isPersonalAgentServerBlockedError(status, code)) {
        onForbidden();
        onClose();
        return;
      }
      if (isPersonalAgentServerBlockedError(status, code)) {
        onServerBlocked();
        onClose();
        return;
      }
      if (code === "personal_agent_exists") {
        const listed = await port.list();
        const existing =
          listed.state === "ok"
            ? listed.agents.find(
                (agent) => agent.harness === PERSONAL_HARNESS_WIRE[harness] && agent.enabled
              )
            : undefined;
        if (existing) {
          onConnected(existing);
          onClose();
          return;
        }
      }
      const key = personalAgentErrorKey(code);
      setErrorKey(key === "myTools.personal.errAliasTaken" ? LOCAL_AGENT_STAGE_KEYS.aliasDialogTaken : key);
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <DialogContent
      data-testid="local-agent-alias-dialog"
      data-harness={harness}
      onEscapeKeyDown={(event) => {
        if (busy) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (busy) event.preventDefault();
      }}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        inputRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
      }}
    >
      <DialogHeader>
        <DialogTitle data-testid="local-agent-alias-title">
          {formatMessage(titleMsg.key, titleMsg.values)}
        </DialogTitle>
        <DialogDescription>
          {formatMessage(LOCAL_AGENT_STAGE_KEYS.aliasDialogDetail)}
        </DialogDescription>
      </DialogHeader>

      <DialogBody>
        <form
          id={formId}
          className="flex min-w-0 flex-col gap-4"
          data-testid="local-agent-alias-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={fieldId} className="text-meta text-ink-muted">
              {formatMessage(LOCAL_AGENT_STAGE_KEYS.aliasDialogLabel)}
            </label>
            <div className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="text-body text-ink-muted">
                @
              </span>
              <Input
                ref={inputRef}
                id={fieldId}
                value={alias}
                placeholder={defaultHandle}
                onChange={(event) => {
                  setAlias(event.target.value);
                  setErrorKey(null);
                }}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={errorKey !== null ? true : undefined}
                aria-describedby={errorKey ? `${hintId} ${errorId}` : hintId}
                className="min-w-0 flex-1 font-mono"
                data-testid="local-agent-alias-input"
              />
            </div>
            <p id={hintId} className="break-keep text-meta text-ink-muted">
              {formatMessage(PERSONAL_AGENT_KEYS.aliasHint)}
            </p>
            {errorKey && (
              <p
                id={errorId}
                role="alert"
                className="break-keep text-meta text-danger"
                data-testid="local-agent-alias-error"
              >
                {formatMessage(errorKey)}
              </p>
            )}
          </div>
        </form>
      </DialogBody>

      <DialogFooter
        cancelLabel={formatMessage(PERSONAL_AGENT_KEYS.cancel)}
        cancelDisabled={busy}
        cancelTestId="local-agent-alias-cancel"
        onCancel={onClose}
        primaryLabel={formatMessage(
          busy ? LOCAL_AGENT_STAGE_KEYS.aliasConnecting : LOCAL_AGENT_STAGE_KEYS.aliasConfirm
        )}
        primaryType="submit"
        primaryForm={formId}
        primaryBusy={busy}
        primaryDisabled={offline || alias.trim() === ""}
        primaryTestId="local-agent-alias-confirm"
      />
    </DialogContent>
  );
}
