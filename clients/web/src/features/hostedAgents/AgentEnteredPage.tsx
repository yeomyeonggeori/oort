import { useRef, type ReactNode, type Ref } from "react";
import { MessageSquare } from "lucide-react";
import { useInRouterContext, type NavigateFunction } from "react-router-dom";
import { agentInviteJosa } from "@momo/core/features/hostedAgents/agentInvite";
import { memberFor } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@/design/ui/dialog";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useOffline } from "@/features/common/useOffline";
import { channelPath } from "@/features/inbox/anchor";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentPhotoFailed, type AgentPhoto } from "./agentPhoto";
import { AgentProductChoice, useMayChooseProduct } from "./AgentProductChoice";
import { RouterNavigateCapture } from "./InviteScopeRow";
import { useOpenAgentDm } from "./useOpenAgentDm";

// =============================================================================
// 「○○가 들어왔어요」 (#8092). owner가 들어와 있는 닷츠를 안 들어온 줄 알았다. 그래서 얼굴 · 그 한마디 · 「인사하기」만 선다: 누르면 1:1이 열리고
// 왼쪽 목록에 선다. 무엇인지 모르는 에이전트면 그 자리에서 고른다.
// =============================================================================

/** 얼굴과 그 한마디. `title`은 자리마다 다른 제목 부품이다(창의 제목 · 마법사 안의 소제목). */
export function AgentArrival({ agentMemberId, fallbackName, title, detail, photo, children }: {
  agentMemberId: string;
  /** 명부가 새 멤버를 알기 전까지 부를 이름. */
  fallbackName: string;
  title: (text: string) => ReactNode;
  /** 누가 부를 수 있는지 · 언제 들어왔는지. */
  detail?: ReactNode;
  photo?: AgentPhoto;
  /** 이 에이전트에 더 물을 것(그록봇의 웹훅). */
  children?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { directory } = useDirectory(workspaceId);
  const member = memberFor(directory, agentMemberId);
  const name = member?.displayName || fallbackName;
  const choosable = useMayChooseProduct(member);
  // 고른 뒤에도 그 자리에 남는다: 잘못 골랐으면 바로 고친다.
  const asked = useRef(false);
  if (member !== null && choosable && member.product === undefined) asked.current = true;
  return (
    <>
      <div className="flex min-w-0 flex-col items-center gap-3 text-center" data-testid="agent-arrival">
        <MemberAvatar member={member} size="xl" className="size-objet-medium" />
        {title(formatMessage("hostedAgents.invite.enteredTitle", { name, josa: agentInviteJosa(name) }))}
        {detail}
        {photo && <AgentPhotoFailed photo={photo} />}
      </div>
      {member !== null && choosable && asked.current && <AgentProductChoice agent={member} />}
      {children}
    </>
  );
}

/** 「인사하기」. 1:1이 열리고 왼쪽 목록에 선다. */
export function GreetButton({ agentMemberId, onClose, buttonRef }: {
  agentMemberId: string;
  onClose: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  const dm = useOpenAgentDm(agentMemberId, (channelId) => {
    onClose();
    navRef.current?.(channelPath(channelId));
  });
  return (
    <>
      {inRouter && <RouterNavigateCapture navRef={navRef} />}
      {dm.failed && (
        <p role="alert" className="min-w-0 flex-1 break-keep text-meta text-danger" data-testid="agent-greet-failed">
          {formatMessage("hostedAgents.invite.openDmFailed")}
        </p>
      )}
      <Button
        ref={buttonRef}
        type="button"
        busy={dm.opening}
        aria-disabled={offline || undefined}
        className={cn(offline && "opacity-50")}
        onClick={() => {
          if (!offline) void dm.open();
        }}
        data-testid="agent-greet"
      >
        {!dm.opening && <MessageSquare aria-hidden="true" className="size-4" />}
        {formatMessage("hostedAgents.dots.greet")}
      </Button>
    </>
  );
}

export function AgentEnteredPage({ agentMemberId, fallbackName, titleRef, onClose, detail, photo, greetRef, children }: {
  agentMemberId: string;
  fallbackName: string;
  titleRef?: Ref<HTMLHeadingElement>;
  onClose: () => void;
  detail?: ReactNode;
  photo?: AgentPhoto;
  greetRef?: Ref<HTMLButtonElement>;
  children?: ReactNode;
}) {
  return (
    <>
      <DialogHeader showClose onClose={onClose} className="justify-end" />
      <DialogBody>
        <AgentArrival
          agentMemberId={agentMemberId}
          fallbackName={fallbackName}
          photo={photo}
          detail={detail}
          title={(text) => (
            <DialogTitle ref={titleRef} tabIndex={-1} className="break-keep text-balance text-display font-bold focus-visible:focus-ring">
              {text}
            </DialogTitle>
          )}
        >
          {children}
        </AgentArrival>
      </DialogBody>
      <DialogFooter>
        <GreetButton agentMemberId={agentMemberId} onClose={onClose} buttonRef={greetRef} />
      </DialogFooter>
    </>
  );
}
