import type { ReactNode, RefObject } from "react";
import { Check, CircleAlert, Copy, Loader2 } from "lucide-react";
import { agentInviteHandleJosa } from "@momo/core/features/hostedAgents/agentInvite";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  DialogTitle,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { AgentBrandFace } from "@/features/common/AgentBrandFace";
import { BlockedReason } from "@/features/common/BlockedReason";
import { InlineBanner } from "@/features/common/States";
import { Field } from "@/features/settings/SettingsFields";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentPhotoFailed, AgentPhotoPickError, AgentPhotoSlot, type AgentPhoto } from "./agentPhoto";

// =============================================================================
// 닷츠를 데려오는 한 장 (#8092). 이름은 채워져 있고 주소는 서버의 것이라 만들기 전에도 안다. 그래서 주 단추 하나가 주소를 복사하고, 연결을 만들고,
// ChatGPT를 연다. 누른 뒤에는 같은 자리에서 그 주소를 어디에 넣는지만 말하며 기다리고, 상대가 들어오면 스스로 넘어간다.
//
// 창을 연 것만으로는 아무것도 만들지 않는다.
// =============================================================================

const NAME_MAX = 100;

export function DotsInvitePage({
  made,
  again,
  title,
  titleRef,
  draft,
  onName,
  nameError,
  photo,
  scopeRow,
  endpoint,
  copied,
  copyFailed,
  onCopy,
  minutesLeft,
  failure,
  onRetry,
  offline,
  busy,
  opens,
  onStart,
  onOpenApp,
  onClose,
}: {
  /** 연결을 만들었다. 이제 상대가 들어오기를 기다린다. */
  made: boolean;
  /** 끊겼거나 시간이 지나 다시 잇는다: 주소는 상대가 이미 들고 있을 수 있다. */
  again: boolean;
  title: string;
  titleRef: RefObject<HTMLHeadingElement>;
  draft: { displayName: string; handle: string };
  onName: (name: string) => void;
  nameError: string | null;
  photo: AgentPhoto;
  scopeRow: ReactNode;
  endpoint: string | null;
  copied: boolean;
  copyFailed: boolean;
  onCopy: () => void;
  /** 몇 분 안에 들어와야 하는가. 만든 뒤에만 있다. */
  minutesLeft: number | null;
  failure: string | null;
  onRetry: (() => void) | undefined;
  offline: boolean;
  busy: boolean;
  /** 이 기기에서 ChatGPT를 열 수 있다. */
  opens: boolean;
  onStart: () => void;
  onOpenApp: () => void;
  onClose: () => void;
}) {
  const formatMessage = useFormatMessage();
  const face = (
    <span aria-hidden="true" className="grid size-full place-items-center overflow-hidden">
      <AgentBrandFace brand="dots" fallback={null} />
    </span>
  );
  const locked = offline || endpoint === null;
  return (
    <>
      <DialogHeader showClose onClose={onClose}>
        <DialogTitle ref={titleRef} tabIndex={-1} className={cn("break-keep text-display font-bold focus-visible:focus-ring", !made && "text-balance")}>
          {title}
        </DialogTitle>
        {made ? (
          <DialogDescription>
            {formatMessage(again ? "hostedAgents.dots.pasteAgainLead" : "hostedAgents.dots.pasteLead")}
          </DialogDescription>
        ) : null}
      </DialogHeader>
      <DialogBody>
        {offline && (
          <InlineBanner variant="band" tone="neutral" message={<BlockedReason frame="keepViewIssueLater" />} testId="oauth-connect-offline" />
        )}
        {failure !== null && (
          <InlineBanner
            variant="band"
            message={failure}
            actionLabel={onRetry ? formatMessage("common.action.retry") : undefined}
            onAction={onRetry}
            testId="oauth-create-failed"
          />
        )}
        {!made && (
          <>
            <div className="flex min-w-0 items-center gap-4">
              {photo.offered ? (
                // 그림의 모자가 동그라미에 잘리지 않게 조금 들이고, 어두운 화면에서 네모가 드러나지 않게 그림의 흰 바탕으로 채운다.
                <AgentPhotoSlot photo={photo} name={draft.displayName} disabled={busy} face={<span className="size-full bg-agent-brand-plate p-2">{face}</span>} />
              ) : (
                <span className="size-objet-medium shrink-0 overflow-hidden rounded-agent-face bg-surface" data-testid="dots-face">
                  {face}
                </span>
              )}
              <div className="min-w-0 flex-1">
                <Field
                  label={formatMessage("hostedAgents.invite.nameLabel")}
                  htmlFor="oauth-display-name"
                  hint={formatMessage("hostedAgents.invite.callHint", { handle: draft.handle, josa: agentInviteHandleJosa(draft.handle) })}
                  error={nameError}
                >
                  <Input
                    id="oauth-display-name"
                    value={draft.displayName}
                    maxLength={NAME_MAX}
                    autoComplete="off"
                    disabled={offline}
                    onChange={(event) => onName(event.target.value)}
                    data-testid="oauth-display-name"
                  />
                </Field>
              </div>
            </div>
            <AgentPhotoPickError photo={photo} />
            {scopeRow}
          </>
        )}
        {endpoint === null ? (
          <InlineBanner variant="band" tone="neutral" message={formatMessage("hostedAgents.oauthAddress.serverUnknown")} testId="oauth-address-unknown" />
        ) : (
          <DialogGroup divided={false} wellClassName="flex min-w-0 flex-wrap items-center gap-3 p-3">
            <span className="min-w-0 flex-1 break-all font-mono text-body" data-testid="oauth-address">{endpoint}</span>
            {made && (
              <Button type="button" variant="secondary" size="sm" className="ml-auto tap-target" onClick={onCopy} data-testid="oauth-copy">
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {formatMessage(copied ? "hostedAgents.oauthAddress.copied" : "hostedAgents.oauthAddress.copy")}
              </Button>
            )}
          </DialogGroup>
        )}
        {made && copyFailed && (
          <div role="status">
            <DialogNote kind="unknown" icon={<CircleAlert aria-hidden="true" className="size-4" />} data-testid="oauth-copy-failed">
              {formatMessage("hostedAgents.oauthAddress.copyFailed")}
            </DialogNote>
          </div>
        )}
        {minutesLeft !== null && (
          <p className="flex items-center gap-2 text-body text-ink-muted" data-testid="oauth-due">
            <Loader2 aria-hidden="true" className="spinner-busy size-4 shrink-0" />
            {formatMessage("hostedAgents.invite.waiting", { minutes: String(minutesLeft) })}
          </p>
        )}
        <AgentPhotoFailed photo={photo} />
      </DialogBody>
      <DialogFooter
        leading={
          made ? (
            <span className="min-w-0 break-keep text-meta text-ink-muted" data-testid="oauth-dots-close-note">
              {formatMessage("hostedAgents.invite.closeNote")}
            </span>
          ) : undefined
        }
      >
        {!made ? (
          <Button
            type="button"
            busy={busy}
            aria-disabled={locked || undefined}
            className={cn(locked && "opacity-50")}
            onClick={() => {
              if (!locked) onStart();
            }}
            data-testid="oauth-submit"
          >
            {formatMessage(opens ? "hostedAgents.dots.copyAndOpen" : "hostedAgents.oauthAddress.copy")}
          </Button>
        ) : opens && endpoint !== null ? (
          // 앱이 바로 안 열렸으면 여기서 다시 연다.
          <Button type="button" onClick={onOpenApp} data-testid="oauth-open-chatgpt">
            {formatMessage("hostedAgents.dots.openChatgpt")}
          </Button>
        ) : (
          <Button type="button" variant="secondary" onClick={onClose} data-testid="oauth-close">
            {formatMessage("common.action.close")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
