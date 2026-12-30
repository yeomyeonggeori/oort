import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useInRouterContext, type NavigateFunction } from "react-router-dom";
import { Bot, Check, CircleAlert, Clock, Copy, Hash, Loader2, Lock, MessageSquare, UserCheck, UserRound } from "lucide-react";
import {
  agentInvitesQueryKey,
  cancelAgentInvite,
  createAgentInvite,
  getAgentInvite,
  listAgentInvites,
  personalExternalRegistrationQueryKey,
  renewAgentInvite,
} from "@momo/core/features/hostedAgents/api";
import {
  agentInviteAddress,
  agentInviteChannelLabel,
  agentInviteChannelReasonKey,
  agentInviteEndedLineKey,
  agentInviteEnteredNext,
  agentInviteFailureKey,
  agentInviteHandleJosa,
  agentInviteJosa,
  agentInviteKindName,
  agentInviteMinutesLeft,
  agentInviteOwnerBadge,
  agentInvitePasteText,
  agentInvitePhase,
  agentInviteSeed,
  agentInviteStillMoving,
  canRenewAgentInvite,
  isAgentInviteSwitchedOff,
  isFullAccessInviteRefused,
  isMyAssistantInviteRefused,
  isPersonalAgentInvite,
  isPersonalInviteRefused,
  knownAgentInviteBlock,
  lostAgentInvite,
  nextAgentInviteDraft,
  reinvitedAgentDraft,
  renamedAgentInviteDraft,
  type AgentInvite,
  type AgentInviteClassification,
  type AgentInviteDraft,
  type AgentInviteKind,
  type AgentInviteWithCodeResult,
} from "@momo/core/features/hostedAgents/agentInvite";
import { upsertChannel } from "@momo/core/features/directory/model";
import { canViewTeamQuickAdd, resolveVerifiedBrandBadge, type VerifiedAgentBrandBadge } from "@momo/core/features/hostedAgents/quickAdd";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { openDirectMessage, uuidEq, type Channel } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button, type ButtonProps } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { useInlineConfirm } from "@/design/ui/inlineConfirm";
import { Input } from "@/design/ui/input";
import { Switch } from "@/design/ui/switch";
import { everyWhileVisible } from "@/features/common/everyWhileVisible";
import { useOffline } from "@/features/common/useOffline";
import { memberFor, rosterQueryKey, useChannels, useDirectory, workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentBrandTile } from "./AgentBrandTile";
import { useLocaleService } from "@/i18n/useLocaleService";
import { copyWhenReady } from "@/lib/copyWhenReady";
import { absoluteApiBase } from "@/lib/serverBase";
import { channelPath } from "@/features/inbox/anchor";
import { hostedListQueryKey } from "./hostedCredentialScope";
import {
  InviteScopeRow,
  RouterNavigateCapture,
  useInviteScopeChoice,
  useSendableProduct,
  WORKSPACE_REGISTRATION_SETTINGS_PATH,
} from "./InviteScopeRow";
import { useOwnHostedSeatRequests } from "./seatRequests";
import { useEvictHostedAgent } from "./useEvictHostedAgent";
import { useAnswerInviteReuse } from "./useInviteNotices";

// =============================================================================
// 에이전트 초대 한 장 (시안 W2 · W3 가 · W5, ADR-0162 증보 18 AO-3, #8153).
//
// - 창을 연 것만으로는 아무것도 만들지 않는다. 「초대 복사」가 승인이자 만들기이자 복사다.
// - 코드는 이 창의 상태에만 있다: 쿼리 · mutation 캐시, 저장소, 사전 형식기에 넘기지 않고 화면에는 가려서 보인다.
//   창을 닫으면 사라지고 「새 초대 복사」가 대신한다.
// - 들어왔는지는 5초마다 서버에 묻는다. 창을 닫아도 초대는 그대로다.
// =============================================================================

export type AgentInviteLaunch =
  /** `again`은 끊긴 뒤 다시 데려오는 그 에이전트다. 이름을 이어 쓰고 핸들만 다음 번호다. */
  | { mode: "new"; kind: AgentInviteKind; channel: AgentInviteChannel; again?: { displayName: string; handle: string } }
  | { mode: "open"; invite: AgentInvite; channel: AgentInviteChannel };

export interface AgentInviteChannel {
  id: string;
  name: string;
}

const POLL_MS = 5_000;
const TICK_MS = 10_000;
const CODE_MASK = "●●●●●●●●";
const HANDLE_ATTEMPTS = 6;
const NAME_MAX = 100;

/** 초대가 줄 수 있는 권한 둘(시안 「누를 때」, ADR-0162 증보 20). 메뉴의 차례다. */
const ACCESS = [
  { value: "full", name: "hostedAgents.invite.accessFull", reads: "hostedAgents.invite.accessFullReads" },
  { value: "base", name: "hostedAgents.invite.accessBase", reads: "hostedAgents.invite.accessBaseReads" },
] as const satisfies readonly { value: string; name: PlainMessageKey; reads: PlainMessageKey }[];
type Access = (typeof ACCESS)[number]["value"];

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function AgentInviteDialog({
  launch,
  opener,
  onClose,
  onFallback,
}: {
  launch: AgentInviteLaunch | null;
  opener?: DialogFocusTarget | null;
  onClose: () => void;
  /** 초대로 들일 수 없을 때 지금의 연결 창으로 간다. */
  onFallback: (kind: AgentInviteKind) => void;
}) {
  const busyRef = useRef(false);
  /** 창이 답을 묻고 있다. 제목만으로는 물음이 전해지지 않아 본문을 창의 설명으로 잇는다. 그 밖의 장면은 제목이 곧 할 말이다. */
  const [asking, setAsking] = useState(false);
  return (
    <Dialog
      open={launch !== null}
      onOpenChange={(next) => {
        // 만드는 중에 닫으면 받은 코드가 아무도 안 보는 곳에서 사라진다.
        if (!next && !busyRef.current) onClose();
      }}
    >
      {launch !== null && (
        <DialogContent
          opener={opener ?? null}
          {...(asking ? {} : { "aria-describedby": undefined })}
          // 이름은 이미 채워져 있다. 입력 칸을 골라 두지 않고 안전한 쪽(취소 · 닫기)에서 시작한다.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>("[data-dialog-cancel]")?.focus({ preventScroll: true });
          }}
          data-testid="agent-invite-dialog"
        >
          <AgentInvitePanel launch={launch} busyRef={busyRef} onAsking={setAsking} onClose={onClose} onFallback={onFallback} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function AgentInvitePanel({
  launch,
  busyRef,
  onAsking,
  onClose,
  onFallback,
}: {
  launch: AgentInviteLaunch;
  busyRef: { current: boolean };
  onAsking: (asking: boolean) => void;
  onClose: () => void;
  onFallback: (kind: AgentInviteKind) => void;
}) {
  const { session, workspaceId } = useSession();
  const viewerId = session.member.id;
  const formatMessage = useFormatMessage();
  const { formatTime } = useLocaleService();
  const client = useQueryClient();
  const offline = useOffline();
  const { directory } = useDirectory(workspaceId);
  const viewer = memberFor(directory, viewerId);
  /** 비서의 처음 이름은 데려오는 사람의 것이다(「이서연의 뮤즈」, #8092). */
  const owner = viewer ?? session.member;
  const { groups, data: channelList } = useChannels(workspaceId);

  const [channel, setChannel] = useState<AgentInviteChannel>(launch.channel);
  /** 늘 기본에서 시작한다. 전 권한은 이 장에서 사람이 고른 것만이다. */
  const [access, setAccess] = useState<Access>("base");
  /** 「누가 부르나요」: 늘 팀 모두에서 시작한다. 능력 칸이 있고 사람이 고른 때만 `"personal"`이다. */
  const [scope, setScope] = useState<AgentInviteClassification>("team");
  /** 이 사람이 제 비서를 데려온다(증보 22 WK6). 어느 길로 연 창이든 꺼진 채로 시작하고, 이 장에서 켠 것만이다. */
  const [mine, setMine] = useState(false);
  const [kind, setKind] = useState<AgentInviteKind>(launch.mode === "new" ? launch.kind : "generic");
  const [reinviteProduct, setReinviteProduct] = useState<VerifiedAgentBrandBadge>();
  /** 채워 준 이름과 핸들. 이름을 고쳤다 되돌리거나 이름에 쓸 글자가 없으면 이리로 돌아온다. */
  const again = launch.mode === "new" ? launch.again : undefined;
  const [seed, setSeed] = useState<AgentInviteDraft>(() =>
    again === undefined
      ? agentInviteSeed(launch.mode === "new" ? launch.kind : "generic", formatMessage, directory.members, owner)
      : reinvitedAgentDraft(again, directory.members)
  );
  const [draft, setDraft] = useState<AgentInviteDraft | null>(launch.mode === "new" ? seed : null);
  const [live, setLive] = useState<{ invite: AgentInvite; code: string | null } | null>(
    launch.mode === "open" ? { invite: launch.invite, code: null } : null
  );
  const [issuedName, setIssuedName] = useState("");
  /** 내보내고 다시 초대하는 에이전트의 이름. 새 장의 제목이 그 이름을 이어 부른다. */
  const [reinvited, setReinvited] = useState<string | null>(again?.displayName ?? null);
  const [issuing, setIssuing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [openingDm, setOpeningDm] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const { confirmed: copiedAgain, confirm: confirmCopied } = useInlineConfirm();
  const [errorKey, setErrorKey] = useState<PlainMessageKey | null>(null);
  const [blockedKey, setBlockedKey] = useState<PlainMessageKey | null>(null);
  const { busy: evicting, evict } = useEvictHostedAgent();
  const answerReuse = useAnswerInviteReuse();
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  const busy = issuing || cancelling || evicting || openingDm;
  useLayoutEffect(() => {
    busyRef.current = busy;
    return () => {
      busyRef.current = false;
    };
  }, [busy, busyRef]);

  // ---- 지금 상태 ----
  const invitesKey = agentInvitesQueryKey(workspaceId, channel.id);
  const invite = live?.invite ?? null;
  const now = useNow(live !== null);
  const phase = invite === null ? null : agentInvitePhase(invite, now);
  // 창이 보이는 동안 되묻고, 붙여 넣고 돌아온 창은 바로 묻는다. 끝난 초대는 더 묻지 않고, 늦게 온 앞의 답이 끝난 상태를 되돌리지 않는다.
  const waitingId = invite !== null && !offline && agentInviteStillMoving(invite, now) ? invite.id : null;
  useEffect(() => {
    if (waitingId === null) return;
    let current = true;
    const read = async () => {
      const answer = await getAgentInvite(workspaceId, waitingId);
      if (!current || answer.kind !== "ok") return;
      setLive((held) => (held && uuidEq(held.invite.id, waitingId) ? { ...held, invite: answer.invite } : held));
    };
    const onBack = () => {
      if (document.visibilityState === "visible") void read();
    };
    const stop = everyWhileVisible(() => void read(), POLL_MS);
    document.addEventListener("visibilitychange", onBack);
    return () => {
      current = false;
      stop();
      document.removeEventListener("visibilitychange", onBack);
    };
  }, [waitingId, workspaceId]);
  // 쓰였거나 끝난 코드는 들고 있지 않는다.
  const code = phase === "waiting" ? (live?.code ?? null) : null;
  useEffect(() => {
    if (phase !== null && phase !== "waiting") setLive((held) => (held?.code ? { ...held, code: null } : held));
  }, [phase]);
  useEffect(() => {
    if (invite?.status === undefined) return;
    void client.invalidateQueries({ queryKey: ["hosted-agents", "agent-invites", workspaceId] });
    void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    // 만든 순간부터 연결이 있다. 「개인 비서」와 이 채널의 줄이 그것을 모르면 같은 뮤즈를 하나 더 데려오라고 한다(#8092).
    void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
    if (isPersonalAgentInvite(invite)) {
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
    }
  }, [client, invite?.classification, invite?.id, invite?.status, workspaceId]);

  // 들어오기 전에 두 번 쓰인 초대는 이미 닫혔다. 물을 것이 없으니 그 말을 본 것이 답이다.
  const closedByReuse = invite?.status === "closed" && invite.closedReason === "reused_before_entry" ? invite.id : null;
  useEffect(() => {
    if (closedByReuse !== null) answerReuse({ inviteId: closedByReuse });
  }, [answerReuse, closedByReuse]);

  const agent = memberFor(directory, invite?.agentMemberId);
  const product = resolveVerifiedBrandBadge(kind === "grok" ? "grokbot" : kind) ?? reinviteProduct;
  const sentProduct = useSendableProduct(product);
  const face = product ?? agent?.product;
  const headerIcon = face ? <AgentBrandTile verifiedBrandBadge={face} /> : <Bot aria-hidden="true" />;
  const kindName = agentInviteKindName(formatMessage, kind);
  const name = agent?.displayName || issuedName || draft?.displayName.trim() || kindName;

  // 서버가 말한 까닭이 먼저이고, 화면이 이미 아는 까닭(공개 목록 · 게스트)은 누르기 전에 선다.
  const channelRow = groups.channels.find((row) => uuidEq(row.id, channel.id));
  const known = knownAgentInviteBlock(channelRow, directory.members);
  // 채널 목록에는 내가 들어 있는 채널만 온다. 다 읽었는데 없으면 밖에 있거나(채널 밖 소유자의 「내보내고 새로 초대」) 보관된 채널이다.
  const notMine = channelList !== undefined && channelList.every((row) => !uuidEq(row.id, channel.id));
  const seatedThere = viewer?.channelIds.some((id) => uuidEq(id, channel.id)) === true;
  const blocked =
    blockedKey ??
    (known !== null
      ? agentInviteChannelReasonKey(known)
      : notMine
        ? seatedThere ? "hostedAgents.invite.channelNotEligible" : "hostedAgents.invite.notInChannel"
        : null);

  // 권한은 관리자만 고른다. 그 밖에는 고르기가 없고, 지금처럼 기본이 무엇을 읽는지만 말한다.
  const chosen = canViewTeamQuickAdd(viewer?.role) ? ACCESS.find((one) => one.value === access) : undefined;
  const fullAccess = chosen?.value === "full";
  const isMyAssistant = chosen !== undefined && mine;
  const scopeChoice = useInviteScopeChoice(chosen !== undefined && draft !== null);
  const activeScope: AgentInviteClassification = scopeChoice.visible && scopeChoice.personalEnabled && scope === "personal" ? "personal" : "team";
  const seatRequests = useOwnHostedSeatRequests(
    phase === "entered" && invite !== null && isPersonalAgentInvite(invite) ? invite.connectionId : null
  );

  // ---- 만들기 · 새로 복사 ----
  // 앞서 알던 초대. 답을 잃은 뒤 새로 생긴 것이 내 것인지는 이것으로만 가른다.
  const knownRef = useRef<ReadonlySet<string> | null>(null);
  const unsureRef = useRef(false);

  const pasteText = (made: AgentInvite, secret: string): string | null => {
    const address = agentInviteAddress(absoluteApiBase(), made.id);
    return address === null
      ? null
      : agentInvitePasteText(formatMessage("hostedAgents.invite.paste", { channel: agentInviteChannelLabel(channel.name) }), address, secret);
  };

  /** 답을 잃은 만들기가 남긴 초대가 있으면 그것을 새로 복사한다. 없으면 `null`. */
  const recoverLost = async (): Promise<AgentInviteWithCodeResult | null> => {
    if (knownRef.current === null) return null;
    const listed = await listAgentInvites(workspaceId, channel.id);
    if (listed.kind !== "ok") return { kind: "failed" };
    const lost = lostAgentInvite(listed.invites, knownRef.current, viewerId, channel.id, fullAccess, isMyAssistant, activeScope);
    unsureRef.current = false;
    // 다른 창에서 만든 초대일 수도 있다. 자동 복구는 만들 때 저장한 제품을 그대로 둔다.
    return lost === null ? null : renewAgentInvite(workspaceId, lost.id);
  };

  const create = async (first: AgentInviteDraft): Promise<AgentInviteWithCodeResult> => {
    if (unsureRef.current) {
      const recovered = await recoverLost();
      if (recovered !== null) return recovered;
    } else {
      const listed = client.getQueryData<readonly AgentInvite[]>(invitesKey);
      knownRef.current = listed === undefined ? null : new Set(listed.map((row) => row.id));
    }
    let next = first;
    for (let attempt = 0; attempt < HANDLE_ATTEMPTS; attempt += 1) {
      const request = sentProduct ? { ...next, product: sentProduct } : next;
      const answer =
        activeScope === "personal"
          ? await createAgentInvite(workspaceId, channel.id, request, fullAccess, isMyAssistant, "personal")
          : await createAgentInvite(workspaceId, channel.id, request, fullAccess, isMyAssistant);
      if (answer.kind === "refused" && answer.code === "agent_handle_taken") {
        next = nextAgentInviteDraft(next);
        continue;
      }
      if (answer.kind === "failed") {
        unsureRef.current = true;
        return (await recoverLost()) ?? answer;
      }
      if (answer.kind === "ok") setIssuedName(next.displayName);
      return answer;
    }
    return { kind: "failed" };
  };

  /** 누른 순간 클립보드를 걸고, 답이 오면 그 글이 복사된다. 두 번 눌러도 한 번이다. */
  const issue = (request: () => Promise<AgentInviteWithCodeResult>, refused: (answer: AgentInviteWithCodeResult) => void) => {
    if (busyRef.current || offline) return;
    busyRef.current = true;
    setIssuing(true);
    setErrorKey(null);
    setCopyFailed(false);
    const answering = request();
    const copying = copyWhenReady(
      answering.then((answer) => {
        const text = answer.kind === "ok" ? pasteText(answer.invite, answer.code) : null;
        if (text === null) throw new Error("nothing to copy");
        return text;
      })
    );
    void answering
      .then(async (answer) => {
        if (answer.kind !== "ok") {
          refused(answer);
          return;
        }
        const copied = await copying;
        setDraft(null);
        setLive({ invite: answer.invite, code: answer.code });
        setCopyFailed(!copied);
      })
      .catch(() => setErrorKey("hostedAgents.invite.failed"))
      .finally(() => setIssuing(false));
  };

  const onCreate = () => {
    if (draft === null || blocked !== null || draft.displayName.trim() === "") return;
    issue(
      () => create({ ...draft, displayName: draft.displayName.trim() }),
      (answer) => {
        if (answer.kind === "ok") return;
        if (isAgentInviteSwitchedOff(answer)) {
          void client.invalidateQueries({ queryKey: workspaceIdentityKey(workspaceId) });
          onFallback(kind);
          return;
        }
        if (answer.kind === "refused" && answer.code === "channel_not_eligible") {
          setBlockedKey(agentInviteChannelReasonKey(answer.reason));
          return;
        }
        // 「나만」이 거절되면 400이라도 칸을 빼고 다시 보내지 않는다(팀으로 만들어진다).
        if (activeScope === "personal" && isPersonalInviteRefused(answer)) {
          if (answer.kind === "refused" && answer.code === "personal_external_connections_disabled") {
            void client.invalidateQueries({ queryKey: personalExternalRegistrationQueryKey(workspaceId, viewerId) });
            setErrorKey("hostedAgents.invite.scopePersonalDisabled");
          } else {
            setErrorKey("hostedAgents.invite.scopePersonalUnsupported");
          }
          return;
        }
        if (isMyAssistant && isMyAssistantInviteRefused(answer)) {
          setMine(false);
          setErrorKey("hostedAgents.invite.mineUnsupported");
          return;
        }
        if (fullAccess && isFullAccessInviteRefused(answer)) {
          setAccess("base");
          setErrorKey("hostedAgents.invite.accessFullUnsupported");
          return;
        }
        setErrorKey(agentInviteFailureKey(answer));
      }
    );
  };

  const settle = (next: AgentInvite) => setLive({ invite: next, code: null });
  const reread = async (target: AgentInvite) => {
    const answer = await getAgentInvite(workspaceId, target.id);
    if (answer.kind === "ok") settle(answer.invite);
  };

  const onRenew = () => {
    if (invite === null) return;
    issue(
      () => renewAgentInvite(workspaceId, invite.id, sentProduct),
      (answer) => {
        if (answer.kind === "ok") return;
        setErrorKey(isAgentInviteSwitchedOff(answer) ? "hostedAgents.invite.closedDisabled" : agentInviteFailureKey(answer));
        // 그 사이 들어왔거나, 답을 잃어 앞의 초대가 이미 닫혔을 수 있다.
        void reread(invite);
        void client.invalidateQueries({ queryKey: ["hosted-agents", "agent-invites", workspaceId] });
      }
    );
  };

  const onCancelInvite = async () => {
    if (invite === null || busyRef.current) return;
    busyRef.current = true;
    setCancelling(true);
    setErrorKey(null);
    const answer = await cancelAgentInvite(workspaceId, invite.id);
    setCancelling(false);
    if (answer.kind === "ok") {
      settle(answer.invite);
    } else {
      setErrorKey("hostedAgents.invite.cancelFailed");
      await reread(invite);
    }
  };

  const onCopyAgain = () => {
    const text = invite !== null && code !== null ? pasteText(invite, code) : null;
    if (text === null) return;
    void copyWhenReady(Promise.resolve(text)).then((done) => {
      setCopyFailed(!done);
      if (done) confirmCopied();
    });
  };

  /** 해제가 끝난 뒤에만 새 초대 한 장을 연다. 만드는 것은 여전히 「초대 복사」다. 내보낸 에이전트의 이름을 쓰고 핸들은 다음 번호다. */
  const onReinvite = async () => {
    if (invite === null || busyRef.current) return;
    setErrorKey(null);
    if (!(await evict(invite.connectionId))) {
      setErrorKey("hostedAgents.invite.evictFailed");
      return;
    }
    answerReuse({ inviteId: invite.id });
    const next =
      agent === null ? agentInviteSeed("generic", formatMessage, directory.members, owner) : reinvitedAgentDraft(agent, directory.members);
    setKind("generic");
    setReinviteProduct(face);
    setAccess("base");
    setScope("team");
    setMine(false);
    setReinvited(agent?.displayName ?? null);
    setSeed(next);
    setDraft(next);
    setLive(null);
    setCopyFailed(false);
  };

  // ---- 초점: 누른 단추가 사라지면 새 장면의 마지막 단추로 잇는다 ----
  const view = draft !== null ? "draft" : phase === "waiting" && code === null ? "waiting-closed" : (phase ?? "draft");
  const lastButton = useRef<HTMLButtonElement>(null);
  const shownView = useRef(view);
  useLayoutEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    lastButton.current?.focus({ preventScroll: true });
  }, [view]);
  useLayoutEffect(() => {
    onAsking(view === "reused");
    return () => onAsking(false);
  }, [onAsking, view]);

  const error = errorKey !== null && (
    <p className="break-keep text-meta text-danger" role="alert" data-testid="agent-invite-error">
      {formatMessage(errorKey)}
    </p>
  );
  const closeButton = (variant: "default" | "secondary", label: PlainMessageKey = "common.action.close") => (
    <ActionButton
      ref={variant === "default" ? lastButton : undefined}
      variant={variant}
      locked={busy}
      onClick={onClose}
      data-dialog-cancel=""
      data-testid="agent-invite-close"
    >
      {formatMessage(label)}
    </ActionButton>
  );

  const openWorkspaceRegistrationSettings = () => {
    onClose();
    navRef.current?.(WORKSPACE_REGISTRATION_SETTINGS_PATH);
  };

  const onOpenDm = async () => {
    if (invite === null || busyRef.current || offline) return;
    busyRef.current = true;
    setOpeningDm(true);
    setErrorKey(null);
    try {
      const opened = await openDirectMessage(workspaceId, invite.agentMemberId);
      client.setQueryData<Channel[]>(["channels", workspaceId], (current) =>
        current ? upsertChannel(current, opened.channel) : [opened.channel]
      );
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
      onClose();
      navRef.current?.(channelPath(opened.channel.id));
    } catch {
      setErrorKey("hostedAgents.invite.openDmFailed");
    } finally {
      busyRef.current = false;
      setOpeningDm(false);
    }
  };

  const routerCapture = inRouter ? <RouterNavigateCapture navRef={navRef} /> : null;

  if (draft !== null) {
    const nameEmpty = draft.displayName.trim() === "";
    const choices = groups.channels.filter(
      (row) => row.kind === "public" && row.browseListed !== false && viewer?.channelIds.some((id) => uuidEq(id, row.id))
    );
    return (
      <>
        {routerCapture}
        <DialogHeader icon={headerIcon} iconTone="agent" title={formatMessage("hostedAgents.invite.title", { name: reinvited ?? kindName })} />
        <DialogBody>
          <div className="flex flex-col gap-1">
            <label htmlFor="agent-invite-name" className="text-label text-ink-muted">
              {formatMessage("hostedAgents.invite.nameLabel")}
            </label>
            <Input
              id="agent-invite-name"
              value={draft.displayName}
              maxLength={NAME_MAX}
              autoComplete="off"
              aria-describedby="agent-invite-handle"
              onChange={(event) => {
                setErrorKey(null);
                setDraft(renamedAgentInviteDraft(seed, event.target.value, directory.members));
              }}
              data-testid="agent-invite-name"
            />
            <p id="agent-invite-handle" className="text-meta text-ink-muted">
              {formatMessage("hostedAgents.invite.callHint", { handle: draft.handle, josa: agentInviteHandleJosa(draft.handle) })}
            </p>
          </div>
          <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
            <Fact
              icon={
                notMine ? (
                  // 이름을 모르는 채널이다. `#`을 붙이면 「채널」이 이름처럼 보인다.
                  <CircleAlert aria-hidden="true" className="size-4" />
                ) : channelRow?.kind === "private" ? (
                  <Lock aria-hidden="true" className="size-4" />
                ) : (
                  <Hash aria-hidden="true" className="size-4" />
                )
              }
              title={channel.name}
              testId="agent-invite-channel"
              trailing={
                choices.some((row) => !uuidEq(row.id, channel.id)) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="tap-target"
                        aria-label={formatMessage("hostedAgents.invite.channelChangeAria")}
                        data-testid="agent-invite-channel-change"
                      >
                        {formatMessage("hostedAgents.invite.channelChange")}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="max-h-menu-available overflow-y-auto">
                      <DropdownMenuRadioGroup
                        value={channel.id.toLowerCase()}
                        onValueChange={(id) => {
                          const next = choices.find((row) => uuidEq(row.id, id));
                          if (!next || busyRef.current) return;
                          setChannel({ id: next.id, name: next.name ?? "" });
                          setBlockedKey(null);
                          setErrorKey(null);
                          unsureRef.current = false;
                        }}
                      >
                        {choices.map((row) => (
                          <DropdownMenuRadioItem key={row.id} value={row.id.toLowerCase()} data-testid="agent-invite-channel-choice">
                            <Hash aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                            <span className="min-w-0 flex-1 truncate">{row.name}</span>
                            {uuidEq(row.id, channel.id) && <Check aria-hidden="true" className="size-4 shrink-0" />}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )
              }
            />
            <Fact
              icon={<UserCheck aria-hidden="true" className="size-4" />}
              title={formatMessage(chosen?.name ?? "hostedAgents.invite.reads")}
              detail={formatMessage(chosen?.reads ?? "hostedAgents.invite.readsNot")}
              testId="agent-invite-reads"
              trailing={
                chosen && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="tap-target"
                        aria-label={formatMessage("hostedAgents.invite.accessChangeAria")}
                        data-testid="agent-invite-access-change"
                      >
                        {formatMessage("hostedAgents.invite.channelChange")}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="max-w-menu-available">
                      <DropdownMenuRadioGroup
                        value={chosen.value}
                        onValueChange={(next) => {
                          if (busyRef.current) return;
                          setAccess(next as Access);
                          setErrorKey(null);
                        }}
                      >
                        {ACCESS.map((one) => (
                          <DropdownMenuRadioItem key={one.value} value={one.value} layout="stack" data-testid={`agent-invite-access-${one.value}`}>
                            <span className="flex w-full items-center gap-3">
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span>{formatMessage(one.name)}</span>
                                <span className="text-meta text-ink-muted">{formatMessage(one.reads)}</span>
                              </span>
                              {one === chosen && <Check aria-hidden="true" className="size-4 shrink-0" />}
                            </span>
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )
              }
            />
            {chosen && scopeChoice.visible && (
              <InviteScopeRow
                scope={activeScope}
                onChange={(next) => {
                  setScope(next);
                  setErrorKey(null);
                }}
                choice={scopeChoice}
                busy={busy}
                onOpenSettings={inRouter ? openWorkspaceRegistrationSettings : null}
              />
            )}
            {chosen && (
              <Fact
                icon={<UserRound aria-hidden="true" className="size-4" />}
                title={formatMessage("hostedAgents.invite.mine")}
                testId="agent-invite-mine"
                trailing={
                  <Switch
                    checked={mine}
                    onCheckedChange={(next) => {
                      if (busyRef.current) return;
                      setMine(next);
                      setErrorKey(null);
                    }}
                    aria-label={formatMessage("hostedAgents.invite.mine")}
                    testId="agent-invite-mine-switch"
                  />
                }
              />
            )}
          </div>
          {blocked !== null && (
            <div className="flex flex-wrap items-center gap-2" role="alert" data-testid="agent-invite-blocked">
              <p id="agent-invite-blocked" className="min-w-0 flex-1 break-keep text-meta text-danger">
                {formatMessage(blocked)}
              </p>
              <Button type="button" size="sm" variant="secondary" onClick={() => onFallback(kind)} data-testid="agent-invite-other-way">
                {formatMessage("hostedAgents.invite.otherWay")}
              </Button>
            </div>
          )}
          {offline && (
            <p className="break-keep text-meta text-warn" role="status">
              {formatMessage("hostedAgents.invite.offline")}
            </p>
          )}
          {error}
        </DialogBody>
        <DialogFooter leading={<FootNote>{formatMessage("hostedAgents.invite.once")}</FootNote>}>
          {closeButton("secondary", "common.action.cancel")}
          <ActionButton
            ref={lastButton}
            busy={issuing}
            locked={offline || nameEmpty || blocked !== null}
            aria-describedby={blocked !== null ? "agent-invite-blocked" : undefined}
            onClick={onCreate}
            data-testid="agent-invite-copy"
          >
            {!issuing && <Copy aria-hidden="true" className="size-4" />}
            {formatMessage("hostedAgents.invite.copy")}
          </ActionButton>
        </DialogFooter>
      </>
    );
  }

  if (invite === null || phase === null) return null;
  const mayRenew = canRenewAgentInvite(invite, viewerId);
  const renewButton = mayRenew && (
    <ActionButton ref={lastButton} busy={issuing} locked={offline || cancelling} onClick={onRenew} data-testid="agent-invite-renew">
      {!issuing && <Copy aria-hidden="true" className="size-4" />}
      {formatMessage("hostedAgents.invite.newCopy")}
    </ActionButton>
  );
  /** 전 권한 초대는 만든 뒤의 창도 무엇을 여는지 말한다. 창의 고르기가 아니라 초대에 적힌 권한이다: 「새 초대 복사」가 그것을 이어받는다. */
  const fullAccessLine = invite.fullAccess && (
    <p className="flex items-center gap-2 text-body text-ink-muted" data-testid="agent-invite-full-access">
      <UserCheck aria-hidden="true" className="size-4 shrink-0" />
      <span className="min-w-0 break-keep">
        {formatMessage("hostedAgents.invite.accessFull")} · {formatMessage("hostedAgents.invite.accessFullReads")}
      </span>
    </p>
  );
  const agentCard = (detail: string | undefined, testId: string) => (
    <div className="overflow-hidden rounded-lg bg-sheet">
      <Fact
        icon={<AgentBrandTile verifiedBrandBadge={face} />}
        title={name}
        detail={detail}
        testId={testId}
      />
    </div>
  );
  const personalBadge = agentInviteOwnerBadge(
    invite,
    directory,
    viewerId,
    formatMessage("hostedAgents.invite.scopePersonal")
  );
  const enteredTimeLine =
    agent && invite.enteredAtMs !== undefined
      ? formatMessage("hostedAgents.invite.enteredAt", { handle: agent.handle, time: formatTime(invite.enteredAtMs) })
      : null;
  const enteredDetail = [personalBadge, enteredTimeLine].filter(Boolean).join(" · ") || undefined;
  const enteredCard = agentCard(enteredDetail, "agent-invite-entered");

  if (phase === "waiting" || phase === "joining") {
    const address = code === null ? null : agentInviteAddress(absoluteApiBase(), invite.id);
    return (
      <>
        <DialogHeader
          icon={headerIcon}
          iconTone="agent"
          title={formatMessage(address === null ? "hostedAgents.invite.title" : "hostedAgents.invite.pasteTitle", { name })}
        />
        <DialogBody>
          {address !== null && (
            <div className="flex flex-col gap-2 rounded-lg bg-sheet p-4" data-testid="agent-invite-preview">
              <p className="break-keep text-body text-ink [overflow-wrap:anywhere]">
                {formatMessage("hostedAgents.invite.paste", { channel: agentInviteChannelLabel(channel.name) })}
              </p>
              <p className="break-all font-mono text-meta text-ink-muted">
                {address}#{CODE_MASK}
              </p>
            </div>
          )}
          {fullAccessLine}
          <p className="flex items-center gap-2 text-body text-ink-muted" role="status" data-testid="agent-invite-status">
            <Loader2 aria-hidden="true" className="spinner-busy size-4 shrink-0" />
            {phase === "joining"
              ? formatMessage("hostedAgents.invite.joining")
              : formatMessage("hostedAgents.invite.waiting", { minutes: String(agentInviteMinutesLeft(invite, now)) })}
          </p>
          {copyFailed && code !== null && (
            <p className="break-keep text-meta text-danger" role="alert" data-testid="agent-invite-copy-failed">
              {formatMessage("hostedAgents.invite.copyFailed")}
            </p>
          )}
          {error}
        </DialogBody>
        {code !== null ? (
          <DialogFooter leading={<FootNote>{formatMessage("hostedAgents.invite.closeNote")}</FootNote>}>
            <Button type="button" variant="secondary" onClick={onCopyAgain} data-testid="agent-invite-copy-again">
              {copiedAgain ? <Check aria-hidden="true" className="size-4" /> : <Copy aria-hidden="true" className="size-4" />}
              {formatMessage(copiedAgain ? "hostedAgents.invite.copied" : "hostedAgents.invite.copyAgain")}
            </Button>
            {closeButton("default")}
          </DialogFooter>
        ) : (
          <DialogFooter
            leading={
              <ActionButton
                variant="ghost"
                className="text-danger"
                busy={cancelling}
                locked={offline || issuing}
                onClick={() => void onCancelInvite()}
                data-testid="agent-invite-cancel"
              >
                {formatMessage("hostedAgents.invite.cancel")}
              </ActionButton>
            }
          >
            {closeButton(phase === "waiting" && mayRenew ? "secondary" : "default")}
            {phase === "waiting" && renewButton}
          </DialogFooter>
        )}
      </>
    );
  }

  if (phase === "entered") {
    const seatRows = seatRequests.data?.kind === "ok" ? seatRequests.data.requests : null;
    const enteredNext = agentInviteEnteredNext(invite, seatRows);
    const pendingChannelName =
      enteredNext.kind === "openDm" && enteredNext.pendingSeatChannelId !== null
        ? groups.channels.find((row) => uuidEq(row.id, enteredNext.pendingSeatChannelId!))?.name ?? channel.name
        : null;
    return (
      <>
        {routerCapture}
        <DialogHeader
          icon={<Check aria-hidden="true" />}
          title={formatMessage("hostedAgents.invite.enteredTitle", { name, josa: agentInviteJosa(name) })}
        />
        <DialogBody>
          {enteredCard}
          {pendingChannelName !== null && (
            <p className="flex items-center gap-2 text-body text-ink-muted" data-testid="agent-invite-seat-pending">
              <Clock aria-hidden="true" className="size-4 shrink-0" />
              <span className="min-w-0 break-keep">
                {formatMessage("hostedAgents.invite.seatPendingChannel", { channel: pendingChannelName })}
              </span>
            </p>
          )}
          {fullAccessLine}
          {error}
        </DialogBody>
        <DialogFooter>
          {enteredNext.kind === "openDm" ? (
            <>
              {closeButton("secondary")}
              <ActionButton
                ref={lastButton}
                busy={openingDm}
                locked={offline}
                onClick={() => void onOpenDm()}
                data-testid="agent-invite-open-dm"
              >
                {!openingDm && <MessageSquare aria-hidden="true" className="size-4" />}
                {formatMessage("hostedAgents.invite.openDm")}
              </ActionButton>
            </>
          ) : (
            closeButton("default")
          )}
        </DialogFooter>
      </>
    );
  }

  if (phase === "reused") {
    return (
      <>
        <DialogHeader icon={<CircleAlert aria-hidden="true" />} title={formatMessage("hostedAgents.invite.reusedTitle")} />
        <DialogBody>
          <DialogDescription className="break-keep text-body text-ink">
            {formatMessage("hostedAgents.invite.reusedBody", { name, josa: agentInviteJosa(name) })}
          </DialogDescription>
          {enteredCard}
          {fullAccessLine}
          {error}
        </DialogBody>
        <DialogFooter>
          <ActionButton
            variant="secondary"
            busy={evicting}
            locked={offline}
            onClick={() => void onReinvite()}
            data-testid="agent-invite-evict-and-invite"
          >
            {formatMessage("hostedAgents.invite.evictAndInvite")}
          </ActionButton>
          <ActionButton
            ref={lastButton}
            locked={evicting}
            onClick={() => {
              answerReuse({ inviteId: invite.id });
              onClose();
            }}
            data-dialog-cancel=""
            data-testid="agent-invite-correct"
          >
            {formatMessage("hostedAgents.invite.correct")}
          </ActionButton>
        </DialogFooter>
      </>
    );
  }

  const endedTitle: PlainMessageKey =
    phase === "expired"
      ? "hostedAgents.invite.expiredTitle"
      : phase === "cancelled"
        ? "hostedAgents.invite.cancelledTitle"
        : "hostedAgents.invite.closedTitle";
  return (
    <>
      <DialogHeader icon={<Clock aria-hidden="true" />} title={formatMessage(endedTitle)} />
      <DialogBody>
        <p className="break-keep text-body text-ink" data-testid="agent-invite-ended" data-phase={phase}>
          {formatMessage(agentInviteEndedLineKey(invite, phase))}
        </p>
        {/* 띠가 연 창이다. 초대가 여럿이면 어느 것이 닫혔는지 제목만으로는 모른다. */}
        {invite.closedReason === "reused_before_entry" &&
          agentCard(channelRow === undefined ? undefined : `#${channelRow.name ?? channel.name}`, "agent-invite-closed-of")}
        {mayRenew && fullAccessLine}
        {error}
      </DialogBody>
      <DialogFooter>
        {closeButton(mayRenew ? "secondary" : "default")}
        {renewButton}
      </DialogFooter>
    </>
  );
}

/** 잠겨도 초점은 받는 단추. 까닭은 곁의 문장이 말한다(이 폴더의 규칙, #1542). */
const ActionButton = forwardRef<HTMLButtonElement, ButtonProps & { locked?: boolean }>(
  function ActionButton({ locked = false, className, onClick, ...props }, ref) {
    return (
      <Button
        ref={ref}
        type="button"
        aria-disabled={locked || undefined}
        className={cn(className, locked && "opacity-50 hover:opacity-50")}
        onClick={(event) => {
          if (!locked) onClick?.(event);
        }}
        {...props}
      />
    );
  }
);

/** 단추와 같은 줄의 왼쪽 한 문장(시안 W2 · W3). */
function FootNote({ children }: { children: ReactNode }) {
  return <p className="min-w-0 break-keep text-meta text-ink-muted">{children}</p>;
}

function Fact({
  icon,
  title,
  detail,
  trailing,
  testId,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  trailing?: ReactNode;
  testId: string;
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3" data-testid={testId}>
      <span className="shrink-0 text-ink-muted">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="break-keep text-body text-ink [overflow-wrap:anywhere]">{title}</p>
        {detail !== undefined && <p className="break-keep text-meta text-ink-muted">{detail}</p>}
      </div>
      {trailing}
    </div>
  );
}
