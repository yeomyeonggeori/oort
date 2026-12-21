import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Bot, Loader2 } from "lucide-react";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { StatusChip as UiStatusChip } from "@/design/ui/status-chip";
import { Input } from "@/design/ui/input";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import {
  Field,
  KeyValueRows,
  StatusChip,
  CopyButton,
} from "@/features/settings/SettingsFields";
import {
  channelLabel,
  memberFor,
  memberNameParts,
  rosterQueryKey,
  useChannels,
  useDirectory,
} from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { uuidEq } from "@momo/core/lib/api";
import { normalizedId } from "@momo/core/features/agents/hubModel";
import {
  agentDisplayNameIssue,
  agentDisplayNameIssueMessage,
  agentHandleIssue,
  agentHandleIssueMessage,
  normalizeAgentHandle,
} from "@/features/agentHub/createModel";
import {
  confirmHostedConnection,
  createHostedConnection,
  regenerateHostedPairing,
} from "@momo/core/features/hostedAgents/api";
import {
  boundedLabel,
  connectionFacts,
  hostedFailureMessage,
  hostedStatusDetail,
  hostedStatusLabel,
  hostedStatusTone,
  isHostedOperatorDenied,
  isHostedTerminal,
  parseActivationIssuance,
  parsePairingIssuance,
  HOSTED_AGENT_MISSING_NAME,
  HOSTED_AUTH_MODE,
  type HostedAgentConnection,
  type RevealedActiveCredential,
  type RevealedPairingChallenge,
} from "@momo/core/features/hostedAgents/model";
import {
  buildConnectPrompt,
  buildSwapPrompt,
} from "@momo/core/features/hostedAgents/connectPrompt";
import {
  awaitingProof,
  compactStepNumber,
  confirmStateGate,
  HOSTED_COMPACT_STEPS,
  hostedLiveMessage,
  hostedStepPurpose,
  hostedSwapRows,
  hostedSwapStall,
  hostedStepSpec,
  hostedWizardStep,
  hostedDetectCauses,
  hostedDetectCountdown,
  hostedPairingDeadline,
  HOSTED_CLOSED_NOTICE,
  HOSTED_COUNTDOWN_TITLE,
  HOSTED_DETECT_CAUSES_NOTE,
  HOSTED_DETECT_CAUSES_TITLE,
  type HostedPairingDeadline,
  HOSTED_PREVIEW_HEADLINE,
  HOSTED_PREVIEW_NOTE,
  HOSTED_PREVIEW_STEPS,
  HOSTED_SWAP_DONE_NOTE,
  HOSTED_SWAP_TITLE,
  HOSTED_WIZARD_LEAD,
  HOSTED_WIZARD_STEPS,
  HOSTED_WIZARD_TITLE,
  pairingExpiry,
  regenerateGate,
  testMentionGate,
  testMentionSentence,
  type HostedWizardStep,
} from "@momo/core/features/hostedAgents/wizard";
import {
  approvalConsequence,
  APPROVAL_CHANGE_NOTE,
  APPROVAL_SECURITY_NOTE,
  approvableChannelIds,
  approvalChannelInputs,
  approvalChannelsRefusedKey,
  buildConfirmApproval,
  channelApprovalChoices,
  DEFAULT_HOSTED_SCOPES,
  HOSTED_SCOPE_CHOICES,
  normalizeScopes,
  type ApprovalChannelInput,
} from "@momo/core/features/hostedAgents/approval";
import {
  ACTIVE_REVEAL_HEADLINE,
  ACTIVE_REVEAL_PROOF_NOTE,
  ACTIVE_REVEAL_WARNING,
  agentPortEndpoint,
  hostedPreset,
  hostedRoutineLabel,
  GROK_PAIRING_PURPOSE,
  GROK_PROMPT_DONE_LABEL,
  GROK_PROMPT_HEADLINE,
  GROK_SWAP_DONE_LABEL,
  GROK_SWAP_HINT,
  GROK_PROMPT_HINT,
  GROK_PROMPT_PURPOSE,
  GROK_PAIRING_REVEAL_HEADLINE,
  HOSTED_AUTH_MODE_CHOICES,
  HOSTED_PRESETS,
  HOSTED_ROUTINE_TEMPLATE,
  PAIRING_NATURAL_LANGUAGE_HANDOFF,
  PAIRING_REVEAL_HEADLINE,
  PAIRING_REVEAL_SCOPE_NOTE,
  PAIRING_REVEAL_WARNING,
  UNRESOLVABLE_ENDPOINT_NOTICE,
  type HostedPresetId,
} from "@momo/core/features/hostedAgents/presets";
import {
  serverSaysAbsent,
  serverSurface,
} from "@momo/core/features/capabilities/serverSurfaces";
import { absoluteApiBase } from "@/lib/serverBase";
import { agentPortReplaceCredential } from "@/lib/tauri";
import { ChoiceList, type ChoiceListItem } from "./ChoiceList";
import { DoorbellSection } from "./DoorbellSection";
import {
  hostedConnectionQuery,
  hostedConnectionQueryKey,
  hostedListQuery,
  hostedListQueryKey,
  hostedWorkspaceQuery,
  purgeHostedCredentials,
  HOSTED_CREDENTIAL_MUTATION_SCOPE,
} from "./hostedCredentialScope";
import { OneTimeSecretCard } from "./OneTimeSecretCard";
import {
  decideAutoAdvance,
  initialAutoAdvanceArmed,
  type HostedWizardLaunch,
} from "./hostedWizardLaunch";
import { BlockedReason } from "@/features/common/BlockedReason";

// =============================================================================
// "Bring your hosted agent" pairing wizard (ADR-0162, goal HAP-UX1 / #1360).
//
// 다섯 단계이고, 그중 둘은 **이 화면이 일으키지 않는 사건**을 기다린다: 감지는
// 상대 에이전트가 다이얼인해야 일어나고, 활성은 그 에이전트가 새 자격증명으로
// 증명해야 일어난다. 그래서 진행도는 서버 상태에서 도출되고
// (`@momo/core/features/hostedAgents/wizard`), 이 파일이 들고 있는 지역 상태는
// 코어가 알 수 없는 것들뿐이다: 지금 화면에 떠 있는 비밀값, 폼 초안, 아직 저장되지
// 않은 승인 선택.
//
// ## 비밀값 둘, 규율 하나
//
// 연결 값과 active 자격증명은 서로 다른 비밀이다(ADR-0162 D6). 둘 다 컴포넌트
// 상태에서만 살고, 쿼리 캐시·localStorage·URL·로그 어디에도 가지 않으며,
// 다음 넷 중 어느 것이 일어나도 메모리 사본이 버려진다:
//
//   1. 사람이 「저장했습니다」를 누른다
//   2. 다이얼로그가 닫힌다(언마운트 정리)
//   3. 값이 만료되거나 재발급된다
//   4. **서버 상태가 그 값을 소비했다고 말한다** — 감지되는 순간 연결 값은 죽은
//      문자열이므로, 화면에 남겨 두면 아직 쓸 수 있는 값처럼 보인다
//
// Esc 와 바깥 클릭은 값이 떠 있는 동안 막는다. 이 표면은 Radix 다이얼로그 안이라
// `useEscapeGuard` 가 아니라 `onEscapeKeyDown` 이 그 자리다: 층 스택은 열린
// 다이얼로그가 있으면 아예 넘기지 않으므로(design/ui/escapeLayer.ts), 여기서 층을
// 잡으면 아무 일도 하지 않는 층이 하나 늘 뿐이다.
//
// ## 왜 목록을 먼저 보는가
//
// 이 흐름은 사람이 화면을 떠난 사이에 진행된다(provider 설정을 하러 간다). 그래서
// 다시 열었을 때 처음부터 시작하라고 하면 그 사람은 두 번째 전용 에이전트를
// 만든다. 진행 중인 연결이 있으면 먼저 그것을 보여주고, 서버 상태가 자리를
// 복원한다.
// =============================================================================

type WizardScreen = "picker" | HostedWizardStep;

interface Draft {
  displayName: string;
  handle: string;
}

const EMPTY_DRAFT: Draft = { displayName: "", handle: "" };

export function HostedAgentWizard({
  open,
  onOpenChange,
  opener,
  launch = null,
  entry = "hub",
  doorbellAvailable = false,
  onPairingSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener?: DialogFocusTarget | null;
  /** 원클릭 시드. 없으면 기존 목록/1단계 진입. 단계 기계는 바꾸지 않는다. */
  launch?: HostedWizardLaunch | null;
  /**
   * 설정 목록이 이미 바깥에 있으면 피커를 건너뛰고 새 발급으로 연다.
   * 허브는 기존처럼 진행 중인 연결을 먼저 보여 준다.
   */
  entry?: "hub" | "settings";
  /**
   * 서버가 초인종 사용 가능(`MOMO_DOORBELL_ENABLED=true`)을 확인해 준 경우에만 `true` (#7989).
   * 기본값 `false`에서는 6단계 등록 양식을 가리고 안내와 건너뛰기만 남긴다.
   */
  doorbellAvailable?: boolean;
  /** 연결 값을 저장한 뒤. 호출부가 감지 폴링을 이어받을 때 쓴다. */
  onPairingSaved?: (connectionId: string) => void;
}) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <HostedWizardBody
        onClose={() => onOpenChange(false)}
        opener={opener ?? null}
        launch={launch}
        entry={entry}
        doorbellAvailable={doorbellAvailable}
        onPairingSaved={onPairingSaved}
      />
    </Dialog>
  );
}

function HostedWizardBody({
  onClose,
  opener,
  launch,
  entry,
  doorbellAvailable,
  onPairingSaved,
}: {
  onClose: () => void;
  opener: DialogFocusTarget | null;
  launch: HostedWizardLaunch | null;
  entry: "hub" | "settings";
  doorbellAvailable: boolean;
  onPairingSaved?: (connectionId: string) => void;
}) {
  const { workspaceId, session } = useSession();
  const client = useQueryClient();
  const offline = useOffline();
  const rosterQuery = useDirectory(workspaceId);
  const { directory, isPending: rosterPending } = rosterQuery;
  // 명부 읽기가 실패했고 받아 둔 명부가 없다(#5966): 줄은 잠긴 채 「확인하지 못함」을 말하고 다시 읽는 단추가 선다.
  const rosterUnread = rosterQuery.isError && rosterQuery.data === undefined;
  const { groups } = useChannels(workspaceId);
  const formatMessage = useFormatMessage();

  const autoAdvanceArmedRef = useRef(initialAutoAdvanceArmed(launch, offline));
  const [autoAdvancePending, setAutoAdvancePending] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(
    launch?.connectionId ?? null
  );
  const [startingNew, setStartingNew] = useState(
    (launch != null && launch.connectionId === undefined) ||
      (entry === "settings" && launch?.connectionId === undefined)
  );
  const [draft, setDraft] = useState<Draft>(
    launch
      ? { displayName: launch.displayName, handle: launch.handle }
      : EMPTY_DRAFT
  );
  const [presetId, setPresetId] = useState<HostedPresetId>(
    launch?.presetId ?? "generic"
  );
  const [pairing, setPairing] = useState<RevealedPairingChallenge | null>(null);
  const [issued, setIssued] = useState<RevealedActiveCredential | null>(null);
  // 앱이 저장소의 값을 직접 바꿨다(D16): 화면에 자격증명을 내지 않는다.
  const [appManaged, setAppManaged] = useState(false);
  const [channelSelection, setChannelSelection] = useState<string[]>([]);
  const [scopeSelection, setScopeSelection] = useState<string[]>([
    ...DEFAULT_HOSTED_SCOPES,
  ]);
  const [failure, setFailure] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // 이 탭이 받은 발급 응답의 만료 시각(#3522). 비밀이 아니라 시각이므로 값 카드를 닫은
  // 뒤에도 3단계 시계가 쓴다. 연결 id를 함께 들어 다른 연결의 시각을 이어받지 않는다.
  const [issuedExpiry, setIssuedExpiry] = useState<{
    id: string;
    expiresAtMs: number;
  } | null>(null);

  const list = useQuery(hostedListQuery(workspaceId));
  const workspace = useQuery(hostedWorkspaceQuery(workspaceId));
  const connectionId = selectedId ?? "";
  const detail = useQuery({
    ...hostedConnectionQuery(
      workspaceId,
      connectionId,
      // 오프라인에서는 되물어야 할 상대에게 닿지 못한다. **어느 구간에서 되묻는가**
      // 는 이 자리가 정하지 않는다: 그 답은 방금 받은 서버 상태에 달려 있으므로
      // 쿼리 자신이 자기 데이터를 보고 판단한다(hostedCredentialScope.ts).
      !offline
    ),
    enabled: selectedId !== null,
  });

  const connection: HostedAgentConnection | null =
    detail.data ?? issued?.connection ?? pairing?.connection ?? null;
  const [doorbellStepOpen, setDoorbellStepOpen] = useState(false);
  const [doorbellBusy, setDoorbellBusy] = useState(false);
  const step = hostedWizardStep(connection, pairing !== null, doorbellStepOpen);
  const screen: WizardScreen = resolveScreen({
    step,
    selectedId,
    startingNew,
    listPending: list.isPending,
    listFailed: list.isError,
    resumable: resumableConnections(list.data ?? []),
  });

  // 고른 연결의 상태를 아직 한 번도 읽지 못한 두 자리. 화면이 그 사이를 1단계로
  // 메우면 사람은 자기가 이어서 진행하려던 연결이 사라졌다고 읽는다.
  const detailLoading = selectedId !== null && connection === null && detail.isPending;
  const detailError =
    selectedId !== null && connection === null && detail.isError
      ? detail.error
      : null;

  const agent = connection ? memberFor(directory, connection.agentMemberId) : null;
  // Empty directory names are missing, not "present and blank". `??` kept ""
  // and dropped the 1단계 draft (E2E-A A6: 「승인하면 는」).
  const agentLabel = (agent?.displayName ?? "").trim() || draft.displayName.trim();
  const agentHandle = agent?.handle ?? normalizeAgentHandle(draft.handle);
  const endpoint = agentPortEndpoint(absoluteApiBase());

  // 비밀값이 떠 있으면 이 다이얼로그는 닫히지 않는다. 서버가 원문을 보관하지
  // 않으므로 Esc 한 번이 다시 만들 수 없는 값을 확인 없이 없앤다.
  const holdingSecret = pairing !== null || issued !== null;

  // 5단계에서 증명을 기다리는 동안에도 시계를 돌린다: 멈춤 안내(#3521)가 시간으로 선다.
  const waitingForProof = awaitingProof(connection);
  // 교체 체크리스트 표시. 서버가 알 수 없는 사람의 말이라 지역 상태이고, 연결을
  // 바꾸면 처음으로 돌아간다(다른 연결의 표시를 이어받지 않는다).
  const [swapTicks, setSwapTicks] = useState({ replace: false, run: false });
  useEffect(() => {
    setSwapTicks({ replace: false, run: false });
    setDoorbellStepOpen(false);
    setDoorbellBusy(false);
  }, [selectedId]);
  const stall = appManaged ? null : hostedSwapStall(connection, nowMs, swapTicks.replace);

  // 3단계의 만료 카운트다운(#3522). 이 탭이 발급을 받았으면 서버가 적은 시각을,
  // 아니면 기록에서 계산한 근사를 쓴다(`hostedPairingDeadline`).
  const deadline: HostedPairingDeadline | null = hostedPairingDeadline(
    connection,
    connection !== null && issuedExpiry?.id === connection.id.toLowerCase()
      ? issuedExpiry.expiresAtMs
      : null
  );
  const countingDown = deadline !== null && pairing === null;

  // 30초에 한 번 시계를 돌린다. 만료 표시가 그리는 것은 분이므로(`pairingExpiry`)
  // 초 단위로 뛰는 숫자는 읽는 사람을 재촉할 뿐이지만, 간격을 표시 단위와 같은
  // 60초로 두면 그 둘의 위상이 어긋나 라벨이 최대 1분까지 묵는다. 절반 간격이 그
  // 지연을 30초로 줄이는 동안 화면에 보이는 숫자는 여전히 분 단위로만 바뀐다.
  useEffect(() => {
    if (pairing === null && !waitingForProof && !countingDown) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    // 백그라운드 탭은 타이머가 멈춘다. 돌아온 순간 낡은 남은 시간을 보이지 않게 한다.
    const refresh = () => {
      if (document.visibilityState === "visible") setNowMs(Date.now());
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [pairing, waitingForProof, countingDown]);

  // 서버가 "그 값은 이미 소비됐다"고 말하면 메모리 사본도 버린다. 감지된 뒤의
  // 연결 값은 죽은 문자열이고, 화면에 남겨 두면 아직 쓸 수 있는 것처럼 보인다.
  const serverStatus = connection?.status;
  useEffect(() => {
    if (pairing === null) return;
    setIssuedExpiry({
      id: pairing.connection.id.toLowerCase(),
      expiresAtMs: pairing.pairingExpiresAtMs,
    });
  }, [pairing]);
  useEffect(() => {
    if (serverStatus !== undefined && serverStatus !== "pairing_pending") {
      setPairing(null);
    }
  }, [serverStatus]);

  // 언마운트에서 캐시에 남은 원문을 비운다. 「저장했습니다」를 누르지 않고 떠나는
  // 경로가 정확히 이것이고, 그 경로에만 보장이 없다.
  useEffect(() => () => void purgeHostedCredentials(client), [client]);

  function forgetSecrets() {
    setPairing(null);
    setIssued(null);
    setAppManaged(false);
    purgeHostedCredentials(client);
  }

  function pickConnection(id: string) {
    forgetSecrets();
    setFailure(null);
    setSelectedId(normalizedId(id));
    setStartingNew(false);
  }

  const create = useMutation({
    ...HOSTED_CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async () => {
      const wire = await createHostedConnection(workspaceId, {
        displayName: draft.displayName.trim(),
        handle: normalizeAgentHandle(draft.handle),
        authMode: HOSTED_AUTH_MODE,
      });
      return parsePairingIssuance(wire);
    },
    onSuccess: (issuance) => {
      setFailure(null);
      setDraft(EMPTY_DRAFT);
      setSelectedId(normalizedId(issuance.connection.id));
      setStartingNew(false);
      setPairing(issuance);
      setNowMs(Date.now());
      // 비밀값 없는 커넥션만 캐시에 심는다(타입이 비밀값을 담지 못한다).
      client.setQueryData(
        hostedConnectionQueryKey(workspaceId, normalizedId(issuance.connection.id)),
        issuance.connection
      );
      void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
    },
    onError: (error) => setFailure(hostedFailureMessage(formatMessage, "create", error)),
    onSettled: () => setAutoAdvancePending(false),
  });

  const regenerate = useMutation({
    ...HOSTED_CREDENTIAL_MUTATION_SCOPE,
    // 한 번에 한 값만 화면에 둔다: 새 값을 받으러 가는 순간 앞선 카드는 곧
    // 대체될 값을 저장하라고 말하는 판이 된다.
    onMutate: () => forgetSecrets(),
    mutationFn: async () => {
      if (selectedId === null) throw new Error("no connection");
      const wire = await regenerateHostedPairing(workspaceId, selectedId);
      return parsePairingIssuance(wire, { connectionId: selectedId });
    },
    onSuccess: (issuance) => {
      setFailure(null);
      setPairing(issuance);
      setNowMs(Date.now());
      client.setQueryData(
        hostedConnectionQueryKey(workspaceId, normalizedId(issuance.connection.id)),
        issuance.connection
      );
      void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
    },
    onError: (error) => setFailure(hostedFailureMessage(formatMessage, "regenerate", error)),
    onSettled: () => setAutoAdvancePending(false),
  });

  // 원클릭은 위저드 단계를 건너뛰지 않는다. identity 프리필 뒤 기존 create/
  // regenerate 를 한 번 밟아 pairing 카드가 뜨게 할 뿐이다. 열림 시점에
  // 온라인이어야 소비하고, 유예되면 무장 해제해 푸터 버튼이 이어받는다.
  useEffect(() => {
    const decision = decideAutoAdvance({
      armed: autoAdvanceArmedRef.current,
      offline,
      autoAdvance: launch?.autoAdvance,
      draftReady: draftReady(draft),
      draftMatchesSeed:
        launch != null &&
        draft.displayName === launch.displayName &&
        draft.handle === launch.handle,
      hasConnectionId: selectedId !== null,
    });
    if (decision === "wait") return;
    autoAdvanceArmedRef.current = false;
    if (decision === "disarm") return;
    setAutoAdvancePending(true);
    if (decision === "fire-create") {
      setTouched(true);
      create.mutate();
      return;
    }
    regenerate.mutate();
  }, [launch, offline, draft, selectedId, create, regenerate]);

  // 서버가 받는 채널(ADR-0224 D13)은 「둘러보기에 보이는 공개 채널」이거나 「이 에이전트가 이미 든 채널」이다.
  // 에이전트의 멤버십은 명부의 `channelIds` 에서 읽고(관리자가 들지 않은 채널도 실린다), 명부에 없으면 모른다.
  const agentChannelIds = agent?.channelIds ?? null;
  const channelInputs = useMemo<ApprovalChannelInput[]>(
    () =>
      approvalChannelInputs(
        [...groups.channels, ...groups.dms],
        (channel) => {
          const name = channelLabel(formatMessage, channel, directory, session.member.id);
          return channel.kind === "dm" ? name : `#${name}`;
        },
        agentChannelIds,
        rosterUnread
      ),
    [formatMessage, groups.channels, groups.dms, directory, session.member.id, agentChannelIds, rosterUnread]
  );

  const confirm = useMutation({
    ...HOSTED_CREDENTIAL_MUTATION_SCOPE,
    mutationFn: async () => {
      if (connection === null || selectedId === null) throw new Error("no connection");
      const approval = buildConfirmApproval(
        connection,
        channelInputs,
        channelSelection,
        scopeSelection
      );
      const wire = await confirmHostedConnection(workspaceId, selectedId, approval);
      const activation = parseActivationIssuance(wire, { connectionId: selectedId });
      // ADR-0193 D16 (#3389): 앱이 이 맥에서 이 에이전트를 직접 연결해 뒀다면 active
      // 자격은 앱 저장소의 값만 바꾼다. CLI 명령은 다시 부르지 않고, 화면에도 값을
      // 한 번 더 내지 않는다.
      const swapped = await agentPortReplaceCredential({
        agentId: activation.connection.agentMemberId.toLowerCase(),
        credential: activation.credential,
      });
      return { activation, swapped };
    },
    onSuccess: ({ activation, swapped }) => {
      setFailure(null);
      setPairing(null);
      setAppManaged(swapped);
      setIssued(swapped ? null : activation);
      client.setQueryData(
        hostedConnectionQueryKey(workspaceId, normalizedId(activation.connection.id)),
        activation.connection
      );
      void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
    },
    onError: (error) => {
      const refused = approvalChannelsRefusedKey(error);
      if (refused === null) {
        setFailure(hostedFailureMessage(formatMessage, "confirm", error));
        return;
      }
      // 그 사이 채널의 표시나 에이전트의 멤버십이 바뀌었다: 문장으로 말하고 두 목록을 다시 읽는다.
      setFailure(formatMessage(refused));
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    },
  });

  const wizardBusy = create.isPending || regenerate.isPending || confirm.isPending;
  const busy = wizardBusy || doorbellBusy;
  // 자동 시도가 발사한 뮤테이션에만 스켈레톤을 묶는다. 실패 뒤 수동 재시도는
  // 푸터 버튼 안 스피너로 남기고 identity 초점을 유지한다.
  const advancingToPairing = autoAdvancePending && pairing === null;
  const preset = hostedPreset(presetId);
  const spec = hostedStepSpec(step);
  const live = advancingToPairing
    ? "연결 값을 발급하는 중이에요."
    : screen === "picker"
      ? "진행 중인 연결 목록이에요. 이어서 진행하거나 새 연결을 만드세요."
      : detailLoading
        ? "연결 상태를 불러오는 중이에요."
        : presetId === "grok" && step === "pairing"
          ? "1단계. 연결 프롬프트가 만들어졌어요. 복사해 그록봇에게 붙여 넣으세요."
          : step === "doorbell"
            ? formatMessage("settings.doorbell.wizardStepPurpose")
            : hostedLiveMessage(step, connection);

  return (
    <DialogContent
      opener={opener}
      onEscapeKeyDown={(event) => {
        // 다시 만들 수 없는 값 앞에서 Esc 의 올바른 뜻은 무반응이다.
        if (holdingSecret || busy) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (holdingSecret || busy) event.preventDefault();
      }}
      data-testid="hosted-agent-wizard"
    >
      <DialogHeader
        icon={<Bot aria-hidden="true" />}
        iconTone="agent"
        title={HOSTED_WIZARD_TITLE}
        chip={
          agentLabel && screen !== "picker" && screen !== "identity" ? (
            <UiStatusChip
              tone="agent"
              className="max-w-full whitespace-normal break-keep [overflow-wrap:anywhere]"
              testId="hosted-wizard-agent-chip"
            >
              {boundedLabel(agentLabel)}
            </UiStatusChip>
          ) : undefined
        }
        description={HOSTED_WIZARD_LEAD}
      >
        {screen !== "picker" && screen !== "closed" && (
          <StepRail
            current={preset.id === "grok" ? compactStepNumber(step) : spec.number}
            compact={preset.id === "grok"}
          />
        )}
        {/* 상태 전이는 소리로도 알린다. 비밀값은 절대 담기지 않는다. */}
        <p role="status" aria-live="polite" className="sr-only">
          {live}
        </p>
      </DialogHeader>

      <DialogBody>
        {offline && (
          <InlineBanner
            tone="neutral"
            separator={false}
            className="rounded-lg"
            message={<BlockedReason frame="keepViewIssueLater" />}
            testId="hosted-wizard-offline"
          />
        )}
        {failure && (
          <InlineBanner
            separator={false}
            className="rounded-lg"
            message={failure}
            actionLabel="닫기"
            onAction={() => setFailure(null)}
            testId="hosted-wizard-failure"
          />
        )}

        <div className="flex min-w-0 flex-col gap-6">
        {(advancingToPairing || detailLoading) && (
          <div
            data-testid={advancingToPairing ? "hosted-wizard-auto-advance" : undefined}
          >
            <Skeleton ready={false} rows={4} className="p-0" />
          </div>
        )}
        {detailError !== null && (
          <InlineBanner
            separator={false}
            message={hostedFailureMessage(formatMessage, "get", detailError)}
            actionLabel="다시 시도"
            onAction={() => void detail.refetch()}
            testId="hosted-wizard-detail-error"
          />
        )}

        {!advancingToPairing && !detailLoading && detailError === null && screen === "picker" && (
          <PickerScreen
            connections={resumableConnections(list.data ?? [])}
            pending={list.isPending}
            error={list.isError ? list.error : null}
            onRetry={() => void list.refetch()}
            onPick={pickConnection}
            onStartNew={() => {
              forgetSecrets();
              setFailure(null);
              setStartingNew(true);
            }}
            nameFor={(id) =>
              memberNameParts(directory, id, HOSTED_AGENT_MISSING_NAME).name
            }
          />
        )}

        {!advancingToPairing && !detailLoading && detailError === null && screen === "identity" && (
          <IdentityStep
            draft={draft}
            setDraft={setDraft}
            touched={touched}
            presetId={presetId}
            setPresetId={setPresetId}
            disabled={offline || busy}
          />
        )}

        {!advancingToPairing && screen === "pairing" && pairing !== null && (
          <PairingStep
            preset={preset}
            endpoint={endpoint}
            routineLabel={hostedRoutineLabel(
              workspace.data?.name ?? "oort",
              agentLabel,
              pairing.connection.agentMemberId
            )}
            pairing={pairing}
            nowMs={nowMs}
            onDone={() => {
              const id = selectedId;
              setPairing(null);
              purgeHostedCredentials(client);
              if (id !== null) onPairingSaved?.(id);
            }}
          />
        )}

        {!advancingToPairing && screen === "detecting" && connection !== null && (
          <DetectingStep
            connection={connection}
            agentLabel={agentLabel}
            agentHandle={agentHandle}
            checking={detail.isFetching}
            onRecheck={() => void detail.refetch()}
            deadline={deadline}
            nowMs={nowMs}
            verifiedPreset={preset.verified}
          />
        )}

        {!advancingToPairing && screen === "expired" && connection !== null && (
          <ExpiredStep connection={connection} />
        )}

        {screen === "approval" && connection !== null && (
          <ApprovalStep
            connection={connection}
            agentLabel={agentLabel}
            agentHandle={agentHandle}
            channels={channelInputs}
            channelsReady={!rosterPending}
            rosterUnread={rosterUnread}
            onRetryRoster={() => void rosterQuery.refetch()}
            channelSelection={channelSelection}
            setChannelSelection={setChannelSelection}
            scopeSelection={scopeSelection}
            setScopeSelection={setScopeSelection}
            disabled={offline || busy}
          />
        )}

        {screen === "activation" && connection !== null && (
          <ActivationStep
            connection={connection}
            agentLabel={agentLabel}
            agentHandle={agentHandle}
            issued={issued}
            ticks={swapTicks}
            onTicks={setSwapTicks}
            stall={issued === null ? stall : null}
            appManaged={appManaged}
            checking={detail.isFetching}
            channelName={approvedChannelName(connection, channelInputs)}
            onRecheck={() => void detail.refetch()}
            onOpenDoorbell={() => setDoorbellStepOpen(true)}
            swapPrompt={
              preset.id === "grok" && endpoint !== null
                ? {
                    endpoint,
                    routineLabel: hostedRoutineLabel(
                      workspace.data?.name ?? "oort",
                      agentLabel,
                      connection.agentMemberId
                    ),
                  }
                : null
            }
            onDone={() => {
              // 그록봇: 「붙여 넣었어요」는 값을 바꿨다는 사람의 말이다. 교체 표시를
              // 따로 한 번 더 누르게 하지 않는다. 실행 표시는 사람의 몫으로 남는다.
              if (preset.id === "grok") {
                setSwapTicks((current) => ({ ...current, replace: true }));
              }
              setIssued(null);
              purgeHostedCredentials(client);
            }}
          />
        )}

        {screen === "doorbell" && connection !== null && (
          <div
            className="flex min-w-0 flex-col gap-4"
            data-testid="hosted-wizard-doorbell-step"
          >
            <StepHeading
              step="doorbell"
              connection={connection}
              purpose={formatMessage("settings.doorbell.wizardStepPurpose")}
            />
            <DoorbellSection
              workspaceId={workspaceId}
              connectionId={connection.id}
              connection={connection}
              loading={detail.isPending}
              offline={offline}
              writesLocked={wizardBusy}
              doorbellAvailable={doorbellAvailable}
              onBusyChange={setDoorbellBusy}
              onRecheck={() => void detail.refetch()}
              rechecking={detail.isFetching}
            />
          </div>
        )}

        {screen === "closed" && (
          <InlineBanner
            tone="neutral"
            separator={false}
            message={HOSTED_CLOSED_NOTICE}
            testId="hosted-wizard-closed"
          />
        )}
        </div>
      </DialogBody>

      <DialogFooter>
        <WizardActions
          screen={screen}
          connection={connection}
          stalled={stall !== null && issued === null}
          // 몸통이 아직 아무 화면도 아닌 두 구간 (design-review M3-a). 고른
          // 연결의 상태를 못 읽는 동안 `resolveScreen` 은 1단계를 답하고
          // (연결이 `null` 이므로 `hostedWizardStep` 이 "identity" 다), 몸통은
          // 그것을 스켈레톤/오류 배너로 덮는데 푸터만 덮이지 않아
          // 「연결 만들기」가 스켈레톤 아래에 섰다. 이미 있는 연결을
          // 이어서 열었을 뿐인데 새로 만들라고 권하는 것은 명부에 쌍둥이
          // 전용 에이전트를 남기라는 말이고, 그것이 PickerScreen 이 애초에
          // 존재하는 이유다.
          unsettled={detailLoading || detailError !== null || advancingToPairing}
          holdingSecret={holdingSecret}
          offline={offline}
          busy={busy}
          creating={create.isPending}
          regenerating={regenerate.isPending}
          confirming={confirm.isPending}
          draftReady={draftReady(draft)}
          onCreate={() => {
            setTouched(true);
            if (!draftReady(draft) || offline || busy) return;
            create.mutate();
          }}
          onRegenerate={() => {
            if (offline || busy) return;
            regenerate.mutate();
          }}
          onConfirm={() => {
            if (offline || busy) return;
            confirm.mutate();
          }}
          onClose={onClose}
        />
      </DialogFooter>
    </DialogContent>
  );
}

// ---- 화면 고르기 -----------------------------------------------------------

/** 이 마법사가 이어서 진행할 수 있는 연결들. 해제 계열은 UX2 의 것이다. */
function resumableConnections(
  connections: readonly HostedAgentConnection[]
): HostedAgentConnection[] {
  return connections.filter((row) => !isHostedTerminal(row.status));
}

function resolveScreen(input: {
  step: HostedWizardStep;
  selectedId: string | null;
  startingNew: boolean;
  listPending: boolean;
  listFailed: boolean;
  resumable: readonly HostedAgentConnection[];
}): WizardScreen {
  if (input.selectedId !== null) return input.step;
  if (input.startingNew) return "identity";
  // 목록이 오기 전에는 목록 화면에 머문다. 한 프레임 1단계를 보여 줬다가 거두면
  // 사람은 자기가 이미 만든 연결이 사라졌다고 읽는다.
  if (input.listPending) return "picker";
  // 실패도 목록 화면에 머문다. 앞 판은 여기서 1단계로 떨어졌고, 그래서 **읽지
  // 못한 목록**이 "연결이 하나도 없음"처럼 보였다(캡처 레인이 잡았다). 이미 연결이
  // 있는데 못 읽은 사람에게 새로 만들라고 권하는 것은 쌍둥이 전용 에이전트를
  // 만들라는 말이고, 목록 오류 배너도 그 자리에서만 설 수 있다.
  if (input.listFailed) return "picker";
  return input.resumable.length > 0 ? "picker" : "identity";
}

function draftReady(draft: Draft): boolean {
  return (
    agentDisplayNameIssue(draft.displayName) === null &&
    agentHandleIssue(draft.handle) === null
  );
}

function approvedChannelName(
  connection: HostedAgentConnection,
  channels: readonly ApprovalChannelInput[]
): string | null {
  const first = connection.approvedChannelIds[0];
  if (first === undefined) return null;
  return channels.find((channel) => uuidEq(channel.id, first))?.label ?? null;
}

// ---- 진행 표시 --------------------------------------------------------------

/**
 * 다섯 단계와 지금 자리.
 *
 * 탭이 아니라 목록이다: 사람이 눌러서 이동할 수 있는 자리가 아니고, 다음 단계는
 * 이 화면이 아니라 서버가 연다. 순서가 있는 목록이므로 `ol` 이다.
 */
function StepRail({ current, compact = false }: { current: number; compact?: boolean }) {
  const formatMessage = useFormatMessage();
  // 그록봇은 프롬프트 한 덩어리로 전하므로 기존 셋 + 초인종(선택) 넷이다(#3773 · #7467).
  const steps: readonly { id: string; number: number; title: string }[] = compact
    ? HOSTED_COMPACT_STEPS.map((item) => ({
        id: `compact-${item.number}`,
        number: item.number,
        title: item.covers.includes("doorbell")
          ? formatMessage("settings.doorbell.wizardStepCompactTitle")
          : item.title,
      }))
    : HOSTED_WIZARD_STEPS.map((item) => ({
        id: item.id,
        number: item.number,
        title:
          item.id === "doorbell"
            ? formatMessage("settings.doorbell.wizardStepTitle")
            : item.title,
      }));
  return (
    <nav aria-label="연결 단계" className="pt-2" data-step-count={steps.length}>
      <ol className="flex flex-wrap gap-2">
        {steps.map((step) => {
          const state =
            step.number === current
              ? "current"
              : step.number < current
                ? "done"
                : "todo";
          return (
            <li key={step.id} className="shrink-0">
              <span
                aria-current={state === "current" ? "step" : undefined}
                // 세 상태를 가르는 것은 **바탕**이지 글자의 불투명도가 아니다
                // (design-review H1). 아직 오지 않은 단계는 `opacity-50` 으로
                // 흐렸고, 그것이 --ink-muted 를 --surface-raised 위에서 라이트
                // 2.1:1 / 다크 2.5:1 로 합성했다 — 이 진행 표시는 컨트롤이 아니라
                // **읽으라고 세운 문장**이라 WCAG 의 비활성 컨트롤 면제가 닿지
                // 않는 자리이고, 그래서 이 클라이언트가 스스로 지키는 AA 아래로
                // 내려간 유일한 글자가 하필 "앞으로 무엇을 하게 되는가"였다.
                //
                // PluginSection 의 결정 버튼이 같은 자리에서 이미 답을 냈다
                // (MOMO-642 R1 H-1): 흐리게 하는 대신 **강조를 거둔다**. 여기서
                // 거둘 강조는 바탕이므로, 지나온 단계는 조용한 중립 바탕에
                // 앉히고 아직 오지 않은 단계는 바탕 없이 세운다. 글자는 세
                // 상태 모두 토큰 그대로라 합성이 일어나지 않고, 세 쌍
                // (--ink x --accent-soft · --ink-muted x --surface-hover ·
                // --ink-muted x --surface-raised) 전부 tokens.contrast 가 이미
                // 재고 있다 — 합성된 불투명도는 어떤 테스트도 볼 수 없지만 이
                // 셋은 회귀하면 잡힌다.
                className={cn(
                  "flex items-center gap-1 rounded-sm px-2 py-px text-timestamp",
                  state === "current" && "bg-accent-soft text-ink",
                  state === "done" && "bg-surface-hover text-ink-muted",
                  state === "todo" && "text-ink-muted"
                )}
                data-testid="hosted-step-chip"
                data-step-state={state}
              >
                <span data-numeric>{step.number}</span>
                <span>{step.title}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function StepHeading({
  step,
  connection = null,
  purpose,
}: {
  step: HostedWizardStep;
  /**
   * 5단계에서만 읽는다. 그 단계는 자기 자리에 머문 채 끝나므로, 활성이 된 뒤에도
   * 「provider 설정의 값을 바꿔야 한다」가 그대로 서 있으면 이미 끝난 교체를 앞으로
   * 할 일처럼 지시하게 된다.
   */
  connection?: HostedAgentConnection | null;
  /** 있으면 단계 기계의 일반 purpose 대신 쓴다. Grok pairing 이 그 자리다. */
  purpose?: string;
}) {
  const formatMessage = useFormatMessage();
  const spec = hostedStepSpec(step);
  const title =
    step === "doorbell"
      ? formatMessage("settings.doorbell.wizardStepTitle")
      : spec.title;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="break-keep text-body font-semibold text-ink">{title}</h3>
      <p className="break-keep text-meta text-ink-muted">
        {purpose ?? hostedStepPurpose(step, connection)}
      </p>
    </div>
  );
}

// ---- 0. 이어서 진행 ---------------------------------------------------------

function PickerScreen({
  connections,
  pending,
  error,
  onRetry,
  onPick,
  onStartNew,
  nameFor,
}: {
  connections: readonly HostedAgentConnection[];
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  onPick: (id: string) => void;
  onStartNew: () => void;
  nameFor: (agentMemberId: string) => string;
}) {
  const formatMessage = useFormatMessage();
  if (pending) {
    return (
      <div role="status">
        <span className="sr-only">진행 중인 연결을 불러오는 중이에요.</span>
        <Skeleton ready={false} rows={3} className="p-0" />
      </div>
    );
  }
  if (error) {
    if (isHostedOperatorDenied(error)) {
      return (
        <EmptyInvite
          className="px-0"
          headline="호스티드 봇 초대는 소유자나 관리자만 다뤄요."
          detail="이 워크스페이스의 관리자에게 연결을 요청하세요."
          testId="hosted-wizard-denied"
        />
      );
    }
    // 표가 앞서 갔거나 서버가 뒤처졌을 때(goal B12 의 이중 방어 (b)). 없는 기능을
    // 장애로 그리면 사람은 자기 네트워크를 의심하며 다시 시도를 반복한다.
    if (serverSaysAbsent(error)) {
      const surface = serverSurface("hostedAgentPairing");
      return (
        <EmptyInvite
          className="px-0"
          headline={surface.absentReason}
          detail={surface.fallback}
          testId="hosted-wizard-absent"
        />
      );
    }
    return (
      <InlineBanner
        separator={false}
        message={hostedFailureMessage(formatMessage, "list", error)}
        actionLabel="다시 시도"
        onAction={onRetry}
        testId="hosted-wizard-list-error"
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div>
        <h3 className="text-body font-semibold text-ink">진행 중인 연결</h3>
        <p className="break-keep text-meta text-ink-muted">
          이어서 진행하면 중단한 자리에서 다시 시작해요. 상태는 서버가 기억해요.
        </p>
      </div>
      <ul className="flex flex-col overflow-hidden rounded-md border border-line">
        {connections.map((row) => (
          <li key={row.id} className="border-b border-line last:border-b-0">
            <button
              type="button"
              onClick={() => onPick(row.id)}
              className="flex w-full min-w-0 flex-col items-start gap-1 p-2 text-left hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring"
              data-testid="hosted-wizard-resume"
              data-connection-id={normalizedId(row.id)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate text-body text-ink">
                  {boundedLabel(nameFor(row.agentMemberId))}
                </span>
                <StatusChip tone={chipTone(row)}>
                  {hostedStatusLabel(row.status)}
                </StatusChip>
              </span>
              <span className="break-keep text-meta text-ink-muted">
                {hostedStatusDetail(row)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {/* 두 번째 연결은 두 번째 전용 에이전트를 만든다는 뜻이다(ADR-0162 D6:
          한 연결 = 한 전용 멤버). 그 사실을 버튼 옆에 적어 두지 않으면 이어서
          진행할 자리를 못 찾은 사람이 여기를 누르고 명부에 쌍둥이를 남긴다. */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={onStartNew}
          data-testid="hosted-wizard-start-new"
        >
          다른 에이전트 새로 연결
        </Button>
        <span className="break-keep text-meta text-ink-muted">
          새 연결은 전용 에이전트를 하나 더 만들어요.
        </span>
      </div>
    </div>
  );
}

function chipTone(connection: HostedAgentConnection) {
  const tone = hostedStatusTone(connection.status);
  return tone === "neutral" ? ("muted" as const) : tone;
}

// ---- 1. 이름 ----------------------------------------------------------------

/** 시작 전 미리 안내(#3521): 값을 두 번 옮긴다는 사실을 1단계에서 먼저 말한다. */
function TwoValuesPreview() {
  return (
    <DialogGroup
      title={HOSTED_PREVIEW_HEADLINE}
      divided={false}
      wellClassName="flex flex-col gap-2 p-3"
      data-testid="hosted-preview"
    >
      <ol className="flex min-w-0 flex-col gap-2">
        {HOSTED_PREVIEW_STEPS.map((item) => (
          <li key={item.id} className="flex min-w-0 flex-col gap-px">
            <span className="break-keep text-body text-ink">
              {item.order}: {item.label}
            </span>
            <span className="break-keep text-meta text-ink-muted">{item.detail}</span>
          </li>
        ))}
      </ol>
      <p className="break-keep text-meta text-ink-muted">{HOSTED_PREVIEW_NOTE}</p>
    </DialogGroup>
  );
}

function IdentityStep({
  draft,
  setDraft,
  touched,
  presetId,
  setPresetId,
  disabled,
}: {
  draft: Draft;
  setDraft: (next: Draft) => void;
  touched: boolean;
  presetId: HostedPresetId;
  setPresetId: (next: HostedPresetId) => void;
  disabled: boolean;
}) {
  const nameIssue = agentDisplayNameIssue(draft.displayName);
  const handleIssue = agentHandleIssue(draft.handle);
  const presetItems: ChoiceListItem[] = HOSTED_PRESETS.map((preset) => ({
    id: preset.id,
    label: preset.verified ? preset.label : `${preset.label} (확인되지 않음)`,
    detail: preset.verified
      ? preset.detail
      : `${preset.detail} ${preset.unverifiedNote ?? ""}`.trim(),
  }));
  const authItems: ChoiceListItem[] = HOSTED_AUTH_MODE_CHOICES.map((choice) => ({
    id: choice.id,
    label: choice.label,
    detail: choice.detail,
    ...(choice.disabled ? { disabled: true } : {}),
  }));

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StepHeading step="identity" />
      <TwoValuesPreview />
      <div className="flex min-w-0 flex-col gap-3">
        <Field
          label="표시 이름"
          htmlFor="hosted-display-name"
          hint="사람들이 목록과 대화에서 보는 이름이에요."
          error={touched && nameIssue ? agentDisplayNameIssueMessage(nameIssue) : null}
        >
          <Input
            id="hosted-display-name"
            value={draft.displayName}
            disabled={disabled}
            onChange={(event) =>
              setDraft({ ...draft, displayName: event.target.value })
            }
            placeholder="Grok 리서치"
            data-testid="hosted-display-name"
          />
        </Field>
        <Field
          label="핸들"
          htmlFor="hosted-handle"
          hint="채널에서 이 이름으로 불러요. 영문 소문자, 숫자, 하이픈, 밑줄."
          error={touched && handleIssue ? agentHandleIssueMessage(handleIssue) : null}
        >
          <Input
            id="hosted-handle"
            value={draft.handle}
            disabled={disabled}
            onChange={(event) => setDraft({ ...draft, handle: event.target.value })}
            placeholder="grok-research"
            data-testid="hosted-handle"
          />
        </Field>
      </div>
      <ChoiceList
        name="hosted-preset"
        legend="어떤 에이전트를 붙이나요"
        hint="preset은 설정 순서와 문구만 바꿔요. 만들어지는 연결은 같아요."
        multiple={false}
        items={presetItems}
        selected={[presetId]}
        onChange={(next) => setPresetId((next[0] ?? "generic") as HostedPresetId)}
        disabled={disabled}
        testId="hosted-preset"
      />
      <ChoiceList
        name="hosted-auth-mode"
        legend="인증 방식"
        multiple={false}
        items={authItems}
        selected={[HOSTED_AUTH_MODE]}
        onChange={() => undefined}
        disabled={disabled}
        testId="hosted-auth-mode"
      />
    </div>
  );
}

// ---- 2. 연결 값 -------------------------------------------------------------

function PairingStep({
  preset,
  endpoint,
  routineLabel,
  pairing,
  nowMs,
  onDone,
}: {
  preset: ReturnType<typeof hostedPreset>;
  endpoint: string | null;
  routineLabel: string;
  pairing: RevealedPairingChallenge;
  nowMs: number;
  onDone: () => void;
}) {
  const formatMessage = useFormatMessage();
  const grok = preset.id === "grok";
  const expiry = pairingExpiry(pairing.pairingExpiresAtMs, nowMs);
  const rows = [
    {
      key: "Agent Port 주소",
      value: endpoint ?? UNRESOLVABLE_ENDPOINT_NOTICE,
      token: endpoint !== null,
    },
  ];
  if (grok) {
    rows.push({ key: "routine 이름", value: routineLabel, token: false });
    rows.push({ key: "routine 지시", value: HOSTED_ROUTINE_TEMPLATE, token: false });
  }
  // 그록봇: 주소·routine·연결 값을 한 덩어리로 복사한다(#3773). 주소를 못 만들면
  // 덩어리도 없고, 아래 직접 붙여 넣는 길이 사유를 말한다.
  const promptInput =
    grok && endpoint !== null
      ? {
          endpoint,
          pairingCredential: pairing.pairingCredential,
          routineLabel,
        }
      : null;
  const prompt = promptInput
    ? {
        value: buildConnectPrompt(promptInput, { reveal: true, formatMessage }),
        preview: buildConnectPrompt(promptInput, { reveal: false, formatMessage }),
        label: "연결 프롬프트 복사",
        subject: "그록봇에게 전할 연결 프롬프트",
        hint: GROK_PROMPT_HINT,
        testId: "hosted-prompt-copy",
      }
    : undefined;
  const manual = (
    <div className="flex min-w-0 flex-col gap-4">
      <SetupSteps preset={preset} />
      {endpoint && (
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton
            value={endpoint}
            label="주소 복사"
            subject="Agent Port 주소"
            testId="hosted-copy-endpoint"
          />
          {grok && (
            <CopyButton
              value={routineLabel}
              label="routine 이름 복사"
              subject="routine 이름"
              testId="hosted-copy-routine"
            />
          )}
        </div>
      )}
    </div>
  );
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StepHeading
        step="pairing"
        purpose={grok ? (prompt ? GROK_PROMPT_PURPOSE : GROK_PAIRING_PURPOSE) : undefined}
      />
      {prompt ? (
        <>
          {!preset.verified && preset.unverifiedNote && (
            <p className="break-keep text-meta text-warn" data-testid="hosted-preset-unverified">
              {preset.unverifiedNote}
            </p>
          )}
        </>
      ) : (
        manual
      )}
      <OneTimeSecretCard
        headline={
          prompt
            ? GROK_PROMPT_HEADLINE
            : grok
              ? GROK_PAIRING_REVEAL_HEADLINE
              : PAIRING_REVEAL_HEADLINE
        }
        warning={PAIRING_REVEAL_WARNING}
        notes={
          prompt
            ? [PAIRING_REVEAL_SCOPE_NOTE]
            : grok
              ? [PAIRING_NATURAL_LANGUAGE_HANDOFF, PAIRING_REVEAL_SCOPE_NOTE]
              : [PAIRING_REVEAL_SCOPE_NOTE]
        }
        rows={prompt ? undefined : rows}
        secretLabel="연결 값"
        secret={pairing.pairingCredential}
        copyLabel="연결 값 복사"
        expiryLabel={expiry.label}
        onDone={onDone}
        doneLabel={prompt ? GROK_PROMPT_DONE_LABEL : undefined}
        prompt={prompt}
        testId="hosted-pairing-card"
      />
      {prompt && (
        <details className="flex min-w-0 flex-col gap-3" data-testid="hosted-manual-steps">
          <summary className="flex min-h-11 cursor-pointer items-center rounded-sm text-meta font-medium text-ink focus-visible:focus-ring active:bg-surface-pressed">
            직접 붙여 넣는 순서 보기
          </summary>
          <div className="mt-2 flex min-w-0 flex-col gap-3">
            {manual}
            <KeyValueRows
              rows={rows.map((row) => ({
                key: row.key,
                value: row.value,
                numeric: row.token,
                prose: !row.token,
              }))}
            />
          </div>
        </details>
      )}
    </div>
  );
}

function SetupSteps({ preset }: { preset: ReturnType<typeof hostedPreset> }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="text-meta font-medium text-ink">{preset.label} 설정 순서</h4>
      {!preset.verified && preset.unverifiedNote && (
        <p className="break-keep text-meta text-warn" data-testid="hosted-preset-unverified">
          {preset.unverifiedNote}
        </p>
      )}
      <ol className="flex list-outside list-decimal flex-col gap-1 ps-4">
        {preset.steps.map((line) => (
          <li key={line} className="break-keep text-body text-ink-muted">
            {line}
          </li>
        ))}
      </ol>
      {preset.leavesBehind && (
        <p className="break-keep text-meta text-ink-muted">{preset.leavesBehind}</p>
      )}
    </div>
  );
}

// ---- 3. 감지 대기 -----------------------------------------------------------

function DetectingStep({
  connection,
  agentLabel,
  agentHandle,
  checking,
  onRecheck,
  deadline,
  nowMs,
  verifiedPreset,
}: {
  connection: HostedAgentConnection;
  agentLabel: string;
  agentHandle: string;
  checking: boolean;
  onRecheck: () => void;
  deadline: HostedPairingDeadline | null;
  nowMs: number;
  verifiedPreset: boolean;
}) {
  const countdown = deadline ? hostedDetectCountdown(deadline, nowMs) : null;
  const causes = hostedDetectCauses(verifiedPreset);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StepHeading step="detecting" />
      <EmptyInvite
        className="px-0"
        headline={
          countdown?.expired
            ? "연결 값이 만료됐어요."
            : "아직 다이얼인이 오지 않았어요."
        }
        detail={
          countdown?.expired
            ? "시간이 지나 이 값은 통하지 않을 가능성이 높아요. 방금 실행했다면 지금 확인을 누르고, 아니면 아래 연결 값 다시 발급으로 새 값을 받으세요."
            : "AI 회사 설정에 값을 넣고 커넥터나 routine을 한 번 실행하면 이 화면이 바뀌어요. 이 창을 열어 둔 채로 다녀와도 돼요."
        }
        actions={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-busy={checking || undefined}
            onClick={onRecheck}
            data-testid="hosted-recheck"
          >
            {checking && <Loader2 aria-hidden="true" className="spinner-busy" />}
            {checking ? "확인 중" : "지금 확인"}
          </Button>
        }
        testId="hosted-detecting-empty"
      />
      {countdown !== null && (
        <div
          className="flex min-w-0 flex-col gap-1"
          data-testid="hosted-detect-countdown"
        >
          <h4 className="text-meta font-medium text-ink">{HOSTED_COUNTDOWN_TITLE}</h4>
          <p
            className={cn(
              "break-keep text-body font-medium",
              countdown.expired || countdown.urgent ? "text-warn" : "text-ink"
            )}
            data-testid="hosted-detect-countdown-label"
          >
            {countdown.label}
          </p>
          <p role="status" className="break-keep text-body text-ink-muted">
            {countdown.guidance}
          </p>
          {countdown.basisNote !== "" && (
            <p className="break-keep text-meta text-ink-muted">{countdown.basisNote}</p>
          )}
        </div>
      )}
      <details
        open={countdown?.urgent || undefined}
        className="flex min-w-0 flex-col gap-2"
        data-testid="hosted-detect-causes"
      >
        <summary className="flex min-h-11 cursor-pointer items-center rounded-sm text-meta font-medium text-ink focus-visible:focus-ring active:bg-surface-pressed">
          {HOSTED_DETECT_CAUSES_TITLE}
        </summary>
        <p className="mt-2 break-keep text-meta text-ink-muted">{HOSTED_DETECT_CAUSES_NOTE}</p>
        <ol className="mt-2 flex list-outside list-decimal flex-col gap-2 ps-4">
          {causes.map((cause) => (
            <li key={cause.id} className="break-keep text-body text-ink">
              {cause.label}
              <span className="block text-meta text-ink-muted">{cause.detail}</span>
            </li>
          ))}
        </ol>
      </details>
      <KeyValueRows
        rows={connectionFacts(connection, agentLabel, agentHandle).map((fact) => ({
          key: fact.key,
          value: fact.value,
          numeric: fact.token,
          prose: !fact.token,
        }))}
      />
    </div>
  );
}

// ---- 만료 -------------------------------------------------------------------

function ExpiredStep({ connection }: { connection: HostedAgentConnection }) {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StepHeading step="expired" />
      <InlineBanner
        separator={false}
        message={hostedStatusDetail(connection)}
        testId="hosted-expired"
      />
      <p className="break-keep text-body text-ink-muted">
        이미 넣어 둔 값은 더 이상 통하지 않아요. 새 값을 발급하면 AI 회사 설정의
        값을 그것으로 바꿔야 해요.
      </p>
    </div>
  );
}

// ---- 4. 사람 확인 -----------------------------------------------------------

function ApprovalStep({
  connection,
  agentLabel,
  agentHandle,
  channels,
  channelsReady,
  rosterUnread,
  onRetryRoster,
  channelSelection,
  setChannelSelection,
  scopeSelection,
  setScopeSelection,
  disabled,
}: {
  connection: HostedAgentConnection;
  agentLabel: string;
  agentHandle: string;
  channels: readonly ApprovalChannelInput[];
  /** 명부가 한 번 정해졌다 — 그 전에는 에이전트의 멤버십을 몰라 줄이 풀렸다 잠겼다 한다. */
  channelsReady: boolean;
  /** 명부 읽기가 실패했고 받아 둔 명부가 없다(#5966). 목록 위에 그 사실과 「다시 시도」가 선다. */
  rosterUnread: boolean;
  onRetryRoster: () => void;
  channelSelection: string[];
  setChannelSelection: (next: string[]) => void;
  scopeSelection: string[];
  setScopeSelection: (next: string[]) => void;
  disabled: boolean;
}) {
  const formatMessage = useFormatMessage();
  const channelItems: ChoiceListItem[] = channelApprovalChoices(channels).map(
    (choice) => ({
      id: choice.id,
      label: choice.label,
      detail: choice.detailKey ? formatMessage(choice.detailKey) : choice.detail,
      ...(choice.disabled ? { disabled: true } : {}),
    })
  );
  // 다시 읽은 목록에서 잠긴 줄이 된 채널은 고른 채로 남지 않는다(체크된 채 못 푸는 줄이 되지 않게).
  const selectedChannels = approvableChannelIds(channels, channelSelection);
  const scopeItems: ChoiceListItem[] = HOSTED_SCOPE_CHOICES.map((choice) => ({
    id: choice.id,
    label: choice.label,
    detail: choice.required
      ? `${choice.detail} ${choice.requiredReason ?? ""}`.trim()
      : choice.detail,
    ...(choice.required ? { locked: true } : {}),
  }));
  const scopes = normalizeScopes(scopeSelection);
  const approvedCount = channelApprovalChoices(channels).filter(
    (choice) => !choice.disabled && channelSelection.includes(choice.id)
  ).length;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StepHeading step="approval" />
      <KeyValueRows
        rows={connectionFacts(connection, agentLabel, agentHandle).map((fact) => ({
          key: fact.key,
          value: fact.value,
          numeric: fact.token,
          prose: !fact.token,
        }))}
      />
      <p className="break-keep text-body text-ink" data-testid="hosted-security-note">
        {APPROVAL_SECURITY_NOTE}
      </p>
      {!channelsReady ? (
        <div data-testid="hosted-channels-loading">
          <Skeleton ready={false} rows={3} className="p-0" />
        </div>
      ) : channelItems.length === 0 ? (
        <EmptyInvite
          className="px-0"
          headline="승인할 채널이 없어요."
          detail="채널을 먼저 만들고 다시 열면 그 채널을 승인할 수 있어요."
          testId="hosted-approval-no-channels"
        />
      ) : (
        <>
        {rosterUnread && (
        <InlineBanner
          tone="neutral"
          message={formatMessage("timeline.approval.rosterUnread")}
          actionLabel={formatMessage("common.action.retry")}
          onAction={onRetryRoster}
          testId="hosted-channels-roster-unread"
        />
        )}
        <ChoiceList
          name="hosted-channels"
          legend="닿을 채널"
          hint="고른 채널에서만 이 에이전트가 부름을 받아요."
          multiple
          items={channelItems}
          selected={selectedChannels}
          onChange={setChannelSelection}
          disabled={disabled}
          testId="hosted-channels"
        />
        </>
      )}
      <ChoiceList
        name="hosted-scopes"
        legend="열어 줄 권한"
        multiple
        items={scopeItems}
        selected={scopes}
        onChange={setScopeSelection}
        disabled={disabled}
        testId="hosted-scopes"
      />
      <DialogGroup divided={false}>
        <DialogNote kind="scope">
          <p className="break-keep text-body text-ink" data-testid="hosted-consequence">
            {approvalConsequence(agentLabel, approvedCount, scopes)}
          </p>
          <p className="break-keep text-meta text-ink-muted">{APPROVAL_CHANGE_NOTE}</p>
        </DialogNote>
      </DialogGroup>
    </div>
  );
}

// ---- 5. 자격증명 교체과 활성 -------------------------------------------------

/** 교체 체크리스트(#3521). 두 줄은 사람이 표시하고, 마지막 줄은 서버가 채운다. */
function SwapChecklist({
  connection,
  ticks,
  onTicks,
}: {
  connection: HostedAgentConnection;
  ticks: { replace: boolean; run: boolean };
  onTicks: (next: { replace: boolean; run: boolean }) => void;
}) {
  const rows = hostedSwapRows(connection, ticks);
  const active = connection.status === "active";
  const items: ChoiceListItem[] = rows.map((row) => ({
    id: row.id,
    label: row.label,
    detail: "",
    // 활성이면 전부 끝난 줄로 잠근다. 서버가 채우는 줄은 활성 전까지 눌러 볼 수 없다.
    ...(active ? { locked: true } : row.manual ? {} : { disabled: true }),
  }));
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="hosted-swap-checklist">
      <ChoiceList
        name="hosted-swap"
        legend={active ? `${HOSTED_SWAP_TITLE}: ${HOSTED_SWAP_DONE_NOTE}` : HOSTED_SWAP_TITLE}
        multiple
        items={items}
        selected={rows.filter((row) => row.done && row.manual).map((row) => row.id)}
        onChange={(next) =>
          onTicks({ replace: next.includes("replace"), run: next.includes("run") })
        }
        disabled={false}
        testId="hosted-swap-list"
      />
    </div>
  );
}

function ActivationStep({
  connection,
  agentLabel,
  agentHandle,
  issued,
  ticks,
  onTicks,
  stall,
  appManaged,
  checking,
  channelName,
  onRecheck,
  onOpenDoorbell,
  swapPrompt,
  onDone,
}: {
  swapPrompt: { endpoint: string; routineLabel: string } | null;
  ticks: { replace: boolean; run: boolean };
  onTicks: (next: { replace: boolean; run: boolean }) => void;
  stall: { cause: string; action: string } | null;
  appManaged: boolean;
  connection: HostedAgentConnection;
  agentLabel: string;
  agentHandle: string;
  issued: RevealedActiveCredential | null;
  checking: boolean;
  channelName: string | null;
  onRecheck: () => void;
  onOpenDoorbell: () => void;
  onDone: () => void;
}) {
  const formatMessage = useFormatMessage();
  const waiting = awaitingProof(connection);
  const mention = testMentionGate(connection);
  const firstChannel = connection.approvedChannelIds[0];

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StepHeading step="activation" connection={connection} />
      {!appManaged && issued === null && (
        <SwapChecklist connection={connection} ticks={ticks} onTicks={onTicks} />
      )}
      {stall !== null && issued === null && (
        <div
          role="status"
          className="flex min-w-0 flex-col gap-1 rounded-md border border-line-strong p-3"
          data-testid="hosted-swap-stall"
        >
          <p className="break-keep text-body font-medium text-ink">{stall.cause}</p>
          <p className="break-keep text-meta text-ink-muted">{stall.action}</p>
        </div>
      )}
      {issued !== null ? (
        <>
        <OneTimeSecretCard
          headline={ACTIVE_REVEAL_HEADLINE}
          warning={ACTIVE_REVEAL_WARNING}
          notes={[ACTIVE_REVEAL_PROOF_NOTE]}
          secretLabel="Agent Port 자격증명"
          secret={issued.credential}
          copyLabel="자격증명 복사"
          onDone={onDone}
          doneLabel={swapPrompt ? GROK_SWAP_DONE_LABEL : undefined}
          prompt={
            swapPrompt
              ? {
                  value: buildSwapPrompt({
                    endpoint: swapPrompt.endpoint,
                    activeCredential: issued.credential,
                    routineLabel: swapPrompt.routineLabel,
                  }),
                  preview: buildSwapPrompt(
                    {
                      endpoint: swapPrompt.endpoint,
                      activeCredential: issued.credential,
                      routineLabel: swapPrompt.routineLabel,
                    },
                    { reveal: false }
                  ),
                  label: "교체 프롬프트 복사",
                  subject: "그록봇에게 전할 교체 프롬프트",
                  hint: GROK_SWAP_HINT,
                  testId: "hosted-swap-prompt-copy",
                }
              : undefined
          }
          testId="hosted-active-card"
        />
        {!appManaged && (
          <SwapChecklist connection={connection} ticks={ticks} onTicks={onTicks} />
        )}
        </>
      ) : waiting ? (
        <EmptyInvite
          className="px-0"
          headline="새 자격증명으로 첫 요청이 오기를 기다리는 중이에요."
          detail={
            stall !== null
              ? "위 안내를 따른 뒤 지금 확인을 눌러 보세요."
              : appManaged
              ? "이 맥의 연결 값은 앱이 바꿔 뒀어요. Claude Code를 한 번 열어 첫 요청이 성공하면 활성이 돼요."
              : "AI 회사 설정의 값을 새 자격증명으로 바꾸고 커넥터나 routine을 한 번 실행하세요. 그 요청이 성공해야 활성이 돼요."
          }
          actions={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-busy={checking || undefined}
              onClick={onRecheck}
              data-testid="hosted-recheck"
            >
              {checking && <Loader2 aria-hidden="true" className="spinner-busy" />}
              {checking ? "확인 중" : "지금 확인"}
            </Button>
          }
          testId="hosted-awaiting-proof"
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <p className="break-keep text-body text-ink" data-testid="hosted-active-note">
            {hostedStatusDetail(connection)}
          </p>
          {mention.allowed && firstChannel ? (
            <div className="flex min-w-0 flex-col gap-2">
              <p className="break-keep text-body text-ink-muted">
                {testMentionSentence(channelName ?? "승인한 채널", agentHandle)}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="sm" asChild>
                  <Link
                    to={`/c/${normalizedId(firstChannel)}?firstMention=${normalizedId(connection.agentMemberId)}`}
                    data-testid="hosted-test-mention"
                  >
                    채널 열고 테스트 멘션
                  </Link>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={onOpenDoorbell}
                  data-testid="hosted-wizard-open-doorbell"
                >
                  {formatMessage("settings.doorbell.wizardOpenButton")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-2">
              <p className="break-keep text-body text-ink-muted" data-testid="hosted-mention-blocked">
                {mention.blockedCopy}
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="self-start"
                onClick={onOpenDoorbell}
                data-testid="hosted-wizard-open-doorbell"
              >
                {formatMessage("settings.doorbell.wizardOpenButton")}
              </Button>
            </div>
          )}
        </div>
      )}
      <KeyValueRows
        rows={connectionFacts(connection, agentLabel, agentHandle).map((fact) => ({
          key: fact.key,
          value: fact.value,
          numeric: fact.token,
          prose: !fact.token,
        }))}
      />
    </div>
  );
}

// ---- 푸터 -------------------------------------------------------------------

function WizardActions({
  screen,
  connection,
  stalled,
  unsettled,
  holdingSecret,
  offline,
  busy,
  creating,
  regenerating,
  confirming,
  draftReady: ready,
  onCreate,
  onRegenerate,
  onConfirm,
  onClose,
}: {
  screen: WizardScreen;
  connection: HostedAgentConnection | null;
  /** 5단계가 멈췄다(#3521). 연결 값을 다시 발급하는 길을 함께 세운다. */
  stalled: boolean;
  /** 몸통이 스켈레톤이거나 오류 배너다. 이 푸터는 그 위에 결정을 세우지 않는다. */
  unsettled: boolean;
  holdingSecret: boolean;
  offline: boolean;
  busy: boolean;
  creating: boolean;
  regenerating: boolean;
  confirming: boolean;
  draftReady: boolean;
  onCreate: () => void;
  onRegenerate: () => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const formatMessage = useFormatMessage();
  // 값이 떠 있는 동안 나가는 길은 그 카드의 「저장했습니다」 하나다. 닫기 버튼을
  // 함께 세우면 다시 만들 수 없는 값 옆에 그것을 버리는 버튼을 놓는 셈이다.
  if (holdingSecret) {
    return (
      <p className="text-meta text-ink-muted" data-testid="hosted-hold-note">
        값을 옮긴 뒤 카드의 마지막 버튼을 눌러 이어가요.
      </p>
    );
  }

  // 몸통이 정착하기 전에는 나가는 길만 세운다 (design-review M3-a). 단계 액션은
  // 전부 "지금 어느 단계인가"에 매여 있는데, 그 답이 아직 없기 때문이다.
  if (unsettled) {
    return <CloseAction busy={busy} onClose={onClose} />;
  }

  const regen = regenerateGate(connection);
  const confirmState = confirmStateGate(connection);

  if (screen === "doorbell") {
    const hasDoorbell =
      connection?.doorbellUrl !== undefined &&
      connection?.doorbellSecretMasked !== undefined;
    return (
      <Button
        type="button"
        variant={hasDoorbell ? "default" : "secondary"}
        size="sm"
        aria-disabled={busy || undefined}
        className={cn(busy && "opacity-50")}
        onClick={() => {
          if (busy) return;
          onClose();
        }}
        data-testid={hasDoorbell ? "hosted-close" : "hosted-doorbell-skip"}
      >
        {hasDoorbell
          ? formatMessage("settings.doorbell.wizardDoneButton")
          : formatMessage("settings.doorbell.wizardSkipButton")}
      </Button>
    );
  }

  return (
    <>
      {(screen === "detecting" || screen === "expired" || stalled) &&
        (regen.allowed ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-disabled={offline || busy || undefined}
            aria-busy={regenerating || undefined}
            className={cn((offline || busy) && "opacity-50")}
            onClick={onRegenerate}
            data-testid="hosted-regenerate"
          >
            {regenerating && <Loader2 aria-hidden="true" className="spinner-busy" />}
            {regenerating ? "발급 중" : "연결 값 다시 발급"}
          </Button>
        ) : (
          // 사유는 호버 뒤가 아니라 글로 선다. 잠긴 컨트롤 옆에 tooltip 만 다는
          // 것은 키보드와 스크린리더에게 아무 말도 하지 않는 것과 같다.
          <p
            className="break-keep text-meta text-ink-muted"
            data-testid="hosted-regenerate-blocked"
          >
            {regen.blockedCopy}
          </p>
        ))}
      <CloseAction busy={busy} onClose={onClose} />
      {screen === "identity" && (
        <Button
          type="button"
          size="sm"
          aria-disabled={offline || busy || !ready || undefined}
          aria-busy={creating || undefined}
          className={cn((offline || busy || !ready) && "opacity-50")}
          onClick={onCreate}
          data-testid="hosted-create"
        >
          {creating && <Loader2 aria-hidden="true" className="spinner-busy" />}
          {creating ? "만드는 중" : "연결 만들기"}
        </Button>
      )}
      {screen === "approval" && (
        <Button
          type="button"
          size="sm"
          aria-disabled={offline || busy || !confirmState.allowed || undefined}
          aria-busy={confirming || undefined}
          className={cn(
            (offline || busy || !confirmState.allowed) && "opacity-50"
          )}
          onClick={onConfirm}
          data-testid="hosted-confirm"
        >
          {confirming && <Loader2 aria-hidden="true" className="spinner-busy" />}
          {confirming ? "승인 저장 중" : "이 범위로 승인"}
        </Button>
      )}
    </>
  );
}

/**
 * 나가는 길. **값을 만드는 요청이 떠 있는 동안은 잠긴다** (design-review M3-b).
 *
 * Esc 와 바깥 클릭은 `busy` 동안 이미 막혀 있었는데(`onEscapeKeyDown`), 같은 순간
 * 이 버튼만 살아 있었다. 그 틈은 이 표면에서 가장 비싼 종류다: create 가 날아가는
 * 중에 닫으면 다이얼로그가 언마운트되고, 한 박자 뒤에 도착하는 연결 값은 언마운트
 * 정리(`purgeHostedCredentials`)가 아무도 보지 못한 채 버린다. 서버는 원문을
 * 보관하지 않으므로 그 값은 되찾을 수 없고, 사람에게 남는 것은 화면에 한 번도
 * 뜨지 않은 `pairing_pending` 연결 하나다.
 *
 * 그래서 세 출구(Esc · 바깥 클릭 · 이 버튼)가 같은 조건을 본다. 잠긴 이유는 바로
 * 옆 주 버튼이 스피너와 「만드는 중」으로 이미 말하고 있으므로 문장을 더하지
 * 않는다. 여기서 `opacity-50` 은 H1 이 지적한 자리와 다르다: 이것은 읽으라고 세운
 * 문장이 아니라 지금 누를 수 없는 **컨트롤**이고, 이 푸터의 다른 세 컨트롤이 이미
 * 같은 표시를 쓴다.
 */
function CloseAction({ busy, onClose }: { busy: boolean; onClose: () => void }) {
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      aria-disabled={busy || undefined}
      className={cn(busy && "opacity-50")}
      onClick={() => {
        if (busy) return;
        onClose();
      }}
      data-testid="hosted-close"
    >
      닫기
    </Button>
  );
}
