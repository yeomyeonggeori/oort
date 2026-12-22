import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { Command } from "cmdk";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AnimatePresence, usePresence, useReducedMotion } from "motion/react";
import {
  Activity,
  Bot,
  FileText,
  Hash,
  Inbox,
  KeyRound,
  Lock,
  MessageSquare,
  MessageSquareText,
  ListChecks,
  Milestone,
  Headphones,
  PanelLeft,
  Plug,
  Sparkles,
  Plus,
  Search,
  Settings,
  SquareTerminal,
  User,
  UserPlus,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useSession } from "@/app/session";
import {
  channelLabelParts,
  dmPeer,
  memberFor,
  useChannels,
  useDirectory,
} from "@/features/workspace/useWorkspace";
import { switcherPeople } from "@momo/core/features/directory/model";
import { useOpenDm } from "@/features/directory/useOpenDm";
import { useChannelNameLocale } from "@/i18n/useChannelNameLocale";
import { compareChannelNames } from "@momo/core/features/channels/nameCollation";
import { canCreateChannelNow } from "@momo/core/features/channels/model";
import {
  useCreateChannelOpen,
  useOpenCreateChannel,
} from "@/features/channels/useCreateChannel";
import { useAddChannelMemberOpen } from "@/features/channels/useAddChannelMember";
import {
  useChannelBrowseOpen,
  useOpenChannelBrowse,
} from "@/features/channels/useChannelBrowse";
import { browseChannels, canBrowseChannelsNow } from "@momo/core/features/channels/browse";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  useAgentProfileOpen,
  useOpenAgentProfile,
} from "@/features/routing/useAgentProfile";
import { useAddWorkspaceOpen } from "@/features/workspace/useAddWorkspace";
import { useNewDmOpen, useOpenNewDm } from "@/features/directory/useNewDm";
import { useDraftsPanel } from "@/features/drafts/useDraftsPanel";
import { InlineBanner } from "@/features/common/States";
import {
  TRANSIENT_STATUS_HOLD_MS,
  useTransientStatus,
} from "@/features/common/useTransientStatus";
import { useSurfaceProvidedPredicate } from "@/features/capabilities/useSurfaceProvided";
import {
  isSurfaceProvided,
  serverSurface,
} from "@momo/core/features/capabilities/serverSurfaces";
import {
  channelIdInPath,
  isSearchable,
  searchEntryLabel,
  searchRoutePath,
} from "@momo/core/features/search/searchModel";
import {
  OPEN_NEW_DM_SHORTCUT,
  OPEN_QUICK_SWITCHER_SHORTCUT,
  OPEN_SETTINGS_SHORTCUT,
  REGISTERED_SHORTCUTS,
  type KeyboardShortcut,
} from "@/app/keyboardShortcuts";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";
import { Keycaps } from "@/app/ShortcutHelpDialog";
import { useShortcutBindingsVersion } from "@/app/shortcutBindings";
import { useHuddleToggle } from "@/features/huddles/useHuddleToggle";
import {
  commandSearchTerms,
  visibleCommands,
  type Command as PaletteCommand,
  type CommandContext,
  type CommandIcon,
} from "@momo/core/features/commands/registry";
import {
  rankCommands,
  recordCommandUse,
  type CommandUsage,
} from "@momo/core/features/commands/usage";
import { readCommandUsage, writeCommandUsage } from "@/app/commandUsageStore";
import {
  ACTION_DESTINATION_META,
  actionDestination,
  fetchActionsCatalog,
  parseActionsCatalog,
} from "@momo/core/features/commands/serverActions";
import { isReachableHref } from "@/features/timeline/ActionResultCard";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { hasLocalCardHost, openLocalCardIn } from "@/features/chat/localCards";
import { Dialog, DialogOverlay, DialogPortal } from "@/design/ui/dialog";
import { MODAL_CONTENT_MOTION } from "@/design/motion";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { isDesktop } from "@/lib/tauri";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import {
  askStarters,
  askTarget,
  canSeatAskAgent,
  looksLikeAsk,
  type AskStarter,
  type AskStarterId,
} from "@momo/core/features/quickAsk/model";
import { AskAgentPicker } from "@/features/quickAsk/AskAgentPicker";
import { useChosenAskAgent } from "@/features/quickAsk/askAgentStore";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import { useQuickAsk } from "@/features/quickAsk/useQuickAsk";
import { CallComettoItem } from "@/features/defaultIdentity/CallComettoItem";
import { useCallCometto } from "@/features/defaultIdentity/useCallCometto";
import { Avatar } from "@/features/timeline/MessageRow";
import { useComposingEnterGuard } from "@/features/auth/scene/composingEnter";
import { AI_HUB_NAV } from "@/features/sidebar/workspaceNav";
import { QuickAskConversation } from "@/features/quickAsk/LazyQuickAskConversation";
import { MessageHitsGroup } from "./QuickSwitcherMessages";
import { paletteFilter } from "./paletteFilter";
import { itemClass } from "./paletteItemClass";

// =============================================================================
// ⌘K quick switcher (R-1 §공통계약, ADR-0133 stack: cmdk). Channels, DMs, people
// and the global surfaces in one list. Arrow keys move, Enter opens, Esc closes:
// cmdk owns that grammar, so no custom key handling beyond the ⌘K toggle.
//
// 사람 (parity G-3/G-4) is a section of the SAME palette rather than a second
// picker: "누구와 이야기할까"는 "어디로 갈까"의 한 갈래다. Choosing a person goes
// through the same useOpenDm path a directory row uses, so an existing
// conversation is reused instead of a second one being created.
//
// 「찾거나 시키기」 (#8125). 같은 칸에서 이름을 치면 가고 문장을 치면 메인 에이전트가 한다. 시키면 목록 자리에 그 답이 서고
// 입력칸은 이어서 쓰는 칸이 된다. 보내는 곳은 메인 에이전트와의 1:1이고, 확인이 필요한 일은 그 대화의 카드 그대로다.
// 말로 시키기(#8098)는 입력칸 끝의 자리로 들어온다.
// =============================================================================

// cmdk renders the group label into a [cmdk-group-heading] element it owns, so
// it is styled from the list rather than by a className we could pass. Same
// weight as the sidebar section header (SidebarSection): a section label is a
// section label wherever it appears.
const groupHeadingClass =
  "[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1 " +
  "[&_[cmdk-group-heading]]:text-meta [&_[cmdk-group-heading]]:font-medium " +
  "[&_[cmdk-group-heading]]:text-ink-muted";

/**
 * 메시지 검색이라는 목적지의 이름 (이슈 #1146 N4).
 *
 * 이 팔레트가 「멤버 ↔ 디렉터리」에서 세운 규칙 그대로다 — 한 목적지는 이름이
 * 하나이고, 그 이름은 **도착하는 표면이 쓰는 말**이다. 다른 점은 이번엔 그 말을
 * 여기 적지 않고 코어의 표면 판정표에서 든다는 것뿐이다: 이 항목·사이드바 줄·
 * 라우트의 제목이 각자 적으면 셋이 갈라지고, 실제로 사이드바가 갈라져 있었다.
 */
const SEARCH_SURFACE_NAME = serverSurface("messageSearch").label;

// =============================================================================
// 「명령」 그룹 (ADR-0186 D1).
//
// 「이동」·「만들기」·「에이전트 설정」 세 머리글이 하나로 합쳐졌다. 세 갈래는
// 레지스트리의 `group`으로 남아 있고(에이전트 카탈로그가 읽는다), **화면에서는**
// 한 목록이다: 사람이 ⌘K에서 찾는 것은 「이 낱말이 어느 갈래인가」가 아니라
// 「그 일을 하는 줄」이고, 갈래가 셋이면 가장 자주 쓰는 줄이 언제나 두 번째
// 머리글 아래 세 번째 자리에 있다. 합친 목록은 **랭킹**을 가질 수 있다 —
// 최근 쓴 것이 위로 온다(`rankCommands`).
//
// 항목은 하나도 여기서 지어지지 않는다. 경로·이름·별칭·아이콘 이름·testId가
// 전부 레지스트리에 있고 이 파일은 그것을 그린다. 「팔레트에 줄을 하나 더
// 붙이는 일」은 이제 이 파일을 열지 않는다.
// =============================================================================

const COMMAND_ICONS: Record<CommandIcon, LucideIcon> = {
  inbox: Inbox,
  drafts: FileText,
  activity: Activity,
  members: Users,
  settings: Settings,
  credentials: KeyRound,
  work: ListChecks,
  "work-console": SquareTerminal,
  workstreams: Milestone,
  "create-channel": Plus,
  agent: Bot,
  // 시안 ①의 `i-plug`. AI 계정 카드와 컴포저 `/연결` 줄이 같은 글리프를 든다.
  "ai-connect": Plug,
  "ai-hub": Sparkles,
  sidebar: PanelLeft,
  huddle: Headphones,
};

const STARTER_ICONS: Record<AskStarterId, LucideIcon> = {
  channel: Hash,
  summary: MessageSquareText,
  find: Search,
  invite: UserPlus,
  agent: Bot,
};

/** 명령 id → 그 명령과 같은 일을 하는 단축키. 없으면 키캡을 그리지 않는다. */
const SHORTCUT_BY_COMMAND_ID = new Map<string, KeyboardShortcut>(
  REGISTERED_SHORTCUTS.filter(
    (shortcut) => shortcut.paletteCommandId !== undefined
  ).map((shortcut) => [shortcut.paletteCommandId as string, shortcut])
);

/**
 * 상태줄이 문장을 쥐고 있는 시간 (ADR-0182 D5 ② = 3s). 숫자는 한 번만 적는다: 컴포저의 예약 확정 줄이
 * 같은 시간을 쥐므로 타이머와 함께 `useTransientStatus`로 올라갔고, 이 이름은 팔레트 쪽의 같은 값이다.
 */
export const PALETTE_STATUS_HOLD_MS = TRANSIENT_STATUS_HOLD_MS;

/**
 * 팔레트 하단 상태줄 (ADR-0182 ②).
 *
 * 토스트가 금지된 자리의 대안 문법이다. 명령 표면에서 실행된 결과는 **그 표면
 * 하단 고정 자리**에 `role=status`로 서고 3s 뒤 사라진다 — 위치가 고정이라
 * 낭독과 시선이 갈라지지 않는다.
 *
 * ## 닫을 때 지우지 않는 것은 의도다
 *
 * 열 때 지운다. 닫을 때는 지우지 않는다. 지금 레지스트리의 명령은 전부 실행과
 * 동시에 표면을 닫으므로(`closesSurface`), 닫히는 순간 문장을 지우면 낭독될
 * 기회 자체가 사라진다. 문장은 팔레트가 물러나는 동안 살아 있다가 그 노드와
 * 함께 사라진다 — 같은 ADR의 「표면이 닫히면 함께 소거」가 바로 이것이다.
 *
 * **3s 동안 눈에 보이는** 줄은 표면을 열어 둔 채 끝나는 명령(`kind: "client"`,
 * 외양 변경)의 것이고, 그런 명령은 AX-5(#2511)가 처음 들여온다. 그래서 이
 * 티켓의 캡처 장면에는 상태줄이 없다 — 없는 장면을 찍으려면 팔레트를 억지로
 * 열어 두어야 하고, 그것은 하네스에만 있는 화면이다.
 */
export function usePaletteStatus(open: boolean): {
  status: string | null;
  announce: (text: string | null) => void;
} {
  const { status, announce, clear } = useTransientStatus();

  // 열 때 지운다. 닫을 때는 지우지 않는다(위 설명).
  useEffect(() => {
    if (!open) return;
    clear();
  }, [open, clear]);

  return { status, announce };
}

/**
 * 상태줄의 자리.
 *
 * 문장이 없어도 **노드는 남는다**: 라이브 리전은 내용이 바뀌기 전부터 문서에
 * 있어야 낭독된다. 비었을 때는 테두리도 여백도 없어 높이가 0이라, 빈 띠가
 * 팔레트 바닥에 늘 그려지는 일은 없다.
 */
function PaletteStatus({ status }: { status: string | null }) {
  return (
    <div
      role="status"
      data-testid="quick-switcher-status"
      className={cn(
        "text-meta text-ink-muted",
        status !== null && "motion-fast-enter border-t border-line px-4 py-2"
      )}
    >
      {status}
    </div>
  );
}

function CommandRow({
  command,
  onRun,
}: {
  command: PaletteCommand;
  onRun: (command: PaletteCommand) => void;
}) {
  const formatMessage = useFormatMessage();
  const Icon = COMMAND_ICONS[command.icon];
  // 재지정된 키를 힌트가 다시 읽게 한다 (#3281).
  useShortcutBindingsVersion();
  const shortcut = SHORTCUT_BY_COMMAND_ID.get(command.id);
  const label = command.titleKey ? formatMessage(command.titleKey) : command.title;
  const baseTerms = commandSearchTerms(command);
  const searchTerms =
    command.titleKey && !baseTerms.includes(label) ? [label, ...baseTerms] : baseTerms;
  return (
    <Command.Item
      role="option"
      className={itemClass}
      // 줄의 정체는 id다. 검색 재료는 `keywords`(이름·작은 글씨·별칭)뿐이다 —
      // id까지 재료로 실으면 「ai」가 `nav.inbox`의 a…i에도 걸린다(#4111).
      value={command.id}
      keywords={searchTerms}
      data-testid={command.testId}
      data-command-id={command.id}
      data-member-id={command.memberId}
      onSelect={() => onRun(command)}
    >
      {/* Agent identity is the --agent token on the glyph and nothing else:
       * same row, same type as every other command (design-taste-web §9). */}
      <Icon
        className={cn(
          "size-4",
          command.icon === "agent" ? "text-agent" : "opacity-70"
        )}
        aria-hidden="true"
      />
      {label}
      {command.meta !== undefined && (
        <span className="text-meta text-ink-muted">{command.meta}</span>
      )}
      {/* 키캡은 단축키 정본의 `keycaps` 그대로다. 도움말과 같은 상자를 쓴다
          (`Keycaps`): 두 자리가 각자 적으면 같은 키가 두 모양으로 늙는다.

          `inline` 이 바꾸는 것은 그 상자의 세로 여백 하나뿐이다(#2524 R1 H-1).
          도움말의 여백 그대로면 상자가 `text-body` 줄상자보다 커져 **키캡이 달린
          줄만** 4px 높았다(34 vs 30) — 랭킹으로 그 줄이 위로 오면 목록이 위에서부터
          들쭉날쭉해진다. 행 높이는 글자가 정하고 키캡은 거기 얹힌다. 캡처 장면
          3c-2 가 모든 명령 줄의 높이가 하나임을 잰다. */}
      {shortcut && (
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <Keycaps keycaps={shortcut.keycaps} variant="inline" />
        </span>
      )}
    </Command.Item>
  );
}

function PaletteLayer({
  label,
  onOpenChange,
  children,
}: {
  label: string;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const [isPresent, safeToRemove] = usePresence();
  const reduceMotion = useReducedMotion();
  const overlayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isPresent) return;
    // Decide from the hook before reading overlayRef. Deleting this
    // branch reddens jsdom; Chromium still detaches via the duration-0
    // setTimeout fallback (R6 B-1 / R7). Mark the taken path on the
    // overlay; duration is not a discriminator.
    if (reduceMotion) {
      // data-exit-path: written only inside the exit window, removed
      // with the node, read by panelMotion.test.ts.
      overlayRef.current?.setAttribute("data-exit-path", "reduce");
      safeToRemove();
      return;
    }
    const node = overlayRef.current;
    if (!node) {
      safeToRemove();
      return;
    }
    node.setAttribute("data-exit-path", "timeout");
    const raw = getComputedStyle(node).animationDuration;
    const parsed = Number.parseFloat(raw);
    const duration =
      Number.isFinite(parsed) && parsed > 0
        ? raw.includes("ms")
          ? parsed
          : parsed * 1000
        : 0;
    const onEnd = (event: AnimationEvent) => {
      if (event.target !== node) return;
      safeToRemove();
    };
    node.addEventListener("animationend", onEnd);
    const fallback = window.setTimeout(() => safeToRemove(), duration);
    return () => {
      node.removeEventListener("animationend", onEnd);
      window.clearTimeout(fallback);
    };
  }, [isPresent, reduceMotion, safeToRemove]);

  return (
    <Dialog
      open={isPresent}
      onOpenChange={onOpenChange}
    >
      {/* DialogContent inherits portal forceMount. Without it Radix Presence
          removes the content itself and the jsdom "still mounted at 20 ms"
          assertion passes regardless of the effect. forceMount keeps the
          guard meaningful (the palette's exit is owned by our effect, not
          by Radix), not the branch reachable. */}
      <DialogPortal forceMount>
        <DialogOverlay
          ref={overlayRef}
          data-testid="quick-switcher-overlay"
        />
        <DialogPrimitive.Content
          aria-label={label}
          data-testid="quick-switcher"
          className={cn(
            "layer-overlay-surface fixed left-1/2 quick-ask-width top-8 -translate-x-1/2 overflow-hidden rounded-2xl border border-line bg-surface-raised text-ink shadow-lg",
            MODAL_CONTENT_MOTION
          )}
          onCloseAutoFocus={(event) => {
            // restoreRef in QuickSwitcher is the owner (#1997 H-2). Swallow
            // Radix's default so it does not race that effect. Do not restore
            // here: a second path made the red proof green.
            event.preventDefault();
          }}
          data-overlay-layer="surface"
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}

export function QuickSwitcher({
  open,
  onOpenChange,
  actionsResponse,
  sidebarList,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * `GET /v1/workspaces/{ws}/actions`의 응답 본문 (ADR-0186 부록 E).
   *
   * AX-2 가 이 자리를 비워 두었고 AX-4(#2510)가 **요청을 붙였다**: 아무것도
   * 넘기지 않으면 팔레트가 열릴 때 스스로 한 번 묻는다(아래 `actionsQuery`).
   * 그래서 지금 이 prop 은 **시험이 서버 대신 답하는 자리**다 — 넘기면 그것이
   * 이기고, 요청은 나가지 않는다.
   *
   * 어느 쪽이든 판정은 하나다: 파서가 `null`이면 「워크스페이스 행동」 그룹은
   * 통째로 없다. 확신 없는 행동 줄은 세우지 않는다(fail-closed).
   */
  actionsResponse?: unknown;
  /**
   * 접을 탐색 패널(목록 열)이 있는 셸이 넣는 능력(#3299). 넣으면 「탐색 패널 접기/열기」
   * 명령이 서고, 안 넣으면(접을 열이 없는 설정 전면·폰 서랍 폭) 줄 자체가 없다.
   * `onToggle`은 **바뀐 뒤의 접힘**을 돌려준다.
   */
  sidebarList?: { collapsed: boolean; onToggle: () => boolean };
}) {
  const { session, workspaceId } = useSession();
  const sidebarCollapsed = sidebarList?.collapsed;
  const { action: huddleAction, run: runHuddle } = useHuddleToggle();
  const navigate = useNavigate();
  const location = useLocation();
  const { showNav: showDrafts } = useDraftsPanel();
  const { groups } = useChannels(workspaceId);
  // 빠른 이동의 채널 줄은 클라이언트가 차례를 정한다(같은 점수끼리 이 차례): 화면 언어·숫자는 값으로 (ADR-0225 D12).
  const channelLocale = useChannelNameLocale();
  const channelRows = useMemo(
    () =>
      channelLocale === undefined
        ? groups.channels
        : [...groups.channels].sort((a, b) =>
            compareChannelNames(channelLocale)(a.name ?? "", b.name ?? "")
          ),
    [groups.channels, channelLocale]
  );
  const directoryQuery = useDirectory(workspaceId);
  const { directory } = directoryQuery;
  const dm = useOpenDm();
  const { clearError } = dm;

  // 채널 만들기 has a seat in the palette because ⌘K is the house grammar for
  // "every action has a keyboard path" (SKILL §6) and this action only had Tab.
  // Same permission rule as the sidebar +, from the same function, so the
  // palette never offers what the server would answer with 403, and the same
  // silence while the roster is still in flight (R2 M5).
  const openCreateChannel = useOpenCreateChannel();
  const canCreate = canCreateChannelNow(
    !directoryQuery.isPending,
    memberFor(directory, session.member.id)?.role
  );
  // 채널 둘러보기(ADR-0224 화면 ②, #5842): 사이드바 + 와 같은 판정으로 정식 멤버에게만 줄이 선다(게스트 없음, D8).
  const formatMessage = useFormatMessage();
  const openChannelBrowse = useOpenChannelBrowse();
  const canBrowse =
    openChannelBrowse !== null &&
    canBrowseChannelsNow(!directoryQuery.isPending, memberFor(directory, session.member.id)?.role);

  // 폼 다이얼로그가 떠 있는 동안 전역 단축키는 물러선다 (R2 M4).
  // 세 훅을 각각 부른 뒤 합친다: ||를 그대로 쓰면 단축 평가 때문에 뒤 훅이
  // 어떤 렌더에서는 호출되지 않는다.
  const createChannelOpen = useCreateChannelOpen();
  const addMemberOpen = useAddChannelMemberOpen();
  const agentProfileOpen = useAgentProfileOpen();
  const addWorkspaceOpen = useAddWorkspaceOpen();
  const newDmOpen = useNewDmOpen();
  const openNewDm = useOpenNewDm();
  const channelBrowseOpen = useChannelBrowseOpen();
  const formDialogOpen =
    createChannelOpen ||
    channelBrowseOpen ||
    addMemberOpen ||
    agentProfileOpen ||
    addWorkspaceOpen ||
    newDmOpen;

  // 에이전트 라우팅도 팔레트에 자리가 있다 (R1 M7). 같은 규칙이 채널 만들기를
  // 여기에 앉혔고(SKILL §6 "모든 액션에 키보드 경로"), 이 액션은 그것보다 더
  // 절실하다: 타임라인의 이름은 이제 이름일 뿐이므로 마우스 없이 이 다이얼로그에
  // 닿는 길은 디렉터리로 이동한 뒤 행을 타고 들어가는 것뿐이었다.
  const openAgentProfile = useOpenAgentProfile();
  const agents = useMemo(
    () =>
      directory.members.filter(
        (member) => member.kind === "agent" && member.status === "active"
      ),
    [directory.members]
  );

  // Everyone already reachable as a DM row. Those rows are the conversation,
  // so the 사람 section below lists the people you have not talked to yet.
  const peersWithDm = useMemo(
    () =>
      groups.dms
        .map((channel) => dmPeer(channel, directory, session.member.id)?.id)
        .filter((id): id is string => id !== undefined),
    [groups.dms, directory, session.member.id]
  );

  // Who a DM can be opened with, decided by the directory's own rule rather
  // than by a second filter that would drift from it (model.switcherPeople).
  const people = useMemo(
    () => switcherPeople(directory.members, session.member.id, peersWithDm),
    [directory.members, session.member.id, peersWithDm]
  );

  // 지금 서 있는 채널 — 「이 채널에서 검색」이 뜻하는 그 채널 (#1931).
  //
  // 주소로 판정한다. 팔레트는 채널 표면의 자식이 아니라 셸의 형제이므로 열려
  // 있는 채널을 prop으로 받을 길이 없고, 주소는 그 사실의 정본이다. 목록에서
  // 못 찾은 id는 **버린다**: 이름을 모르는 채널을 「이 채널에서 검색」이라고
  // 부를 수는 있어도, 그 줄은 사람이 어디로 가는지 모르는 채로 누르는 줄이 된다.
  const currentChannel = useMemo(() => {
    const channelId = channelIdInPath(location.pathname);
    if (channelId === null) return null;
    return (
      [...groups.channels, ...groups.dms].find(
        (channel) => channel.id.toLowerCase() === channelId.toLowerCase()
      ) ?? null
    );
  }, [location.pathname, groups.channels, groups.dms]);
  const currentChannelId = currentChannel?.id ?? null;

  // A failed DM belongs to the attempt that failed, not to the palette. The
  // palette outlives its openings — cmdk unmounts the dialog contents but this
  // component stays — so nothing else would ever clear the banner, and a ⌘K
  // opened to jump to a channel would start with an error already given up on.
  useEffect(() => {
    if (!open) clearError();
  }, [open, clearError]);

  // 닫으면 캐럿이 원래 있던 곳으로 돌아간다. cmdk의 Command.Dialog는 Radix
  // Content에 onCloseAutoFocus를 넘길 통로가 없고, Radix 기본 복귀는 존재하지
  // 않는 DialogTrigger를 향하므로 팔레트를 닫은 사람은 문서 처음부터 다시 Tab을
  // 시작해야 했다. 여는 순간의 activeElement를 렌더 중에 잡아둔다: 이 시점은
  // cmdk의 포커스 스코프가 아직 아무것도 옮기기 전이다.
  const restoreRef = useRef<HTMLElement | null>(null);
  if (open && restoreRef.current === null && typeof document !== "undefined") {
    const active = document.activeElement;
    restoreRef.current = active instanceof HTMLElement ? active : null;
  }
  useEffect(() => {
    if (open) return;
    const target = restoreRef.current;
    restoreRef.current = null;
    if (target?.isConnected) target.focus();
  }, [open]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // 모달 폼이 떠 있으면 이 셋 중 어느 것도 발화하지 않는다. 팔레트는 폼
      // 위에 겹쳐 뜨면서 캐럿을 가져갔고, 거기서 채널을 고르면 폼을 열어둔 채
      // 다른 채널로 이동했다. ⌘⇧K와 ⌘,도 같은 이유로 같은 사고를 낸다.
      // 폼을 닫는 키는 Esc 하나면 충분하다 (R2 M4). 한 번만 보이는 값이 떠 있는 동안도
      // 같다(`globalShortcutHold`): 팔레트에서 고른 이동이 값을 쥔 화면을 말없이 떠나게 한다.
      if (formDialogOpen || globalShortcutsHeld()) return;
      // ⌘⇧K = 새 다이렉트 메시지 (R-1 §1 키보드 경로). #3662부터 멤버 목록으로 보내지 않고
      // 사이드바 DM 머리의 +와 같은 「새 다이렉트 메시지」 모달을 연다(받는 사람 검색 칸에
      // 캐럿이 선다). Checked BEFORE ⌘K, because the shifted key still reports as "k" and
      // would otherwise toggle the palette.
      if (OPEN_NEW_DM_SHORTCUT.matches(event)) {
        event.preventDefault();
        onOpenChange(false);
        openNewDm(
          restoreRef.current ??
            (document.activeElement instanceof HTMLElement ? document.activeElement : null)
        );
        return;
      }
      if (OPEN_QUICK_SWITCHER_SHORTCUT.matches(event)) {
        event.preventDefault();
        onOpenChange(!open);
      }
      // ⌘, opens settings (R-1 §1 keyboard path). Already on /settings it
      // must not push another history entry: 「앱으로 돌아가기」 is navigate(-1),
      // so a stacked /settings would eat the first click (#1867 H-1).
      if (OPEN_SETTINGS_SHORTCUT.matches(event)) {
        event.preventDefault();
        const already = location.pathname === "/settings";
        if (open) {
          rememberSettingsOpener(restoreRef.current);
          onOpenChange(false);
        } else if (!already) {
          rememberSettingsOpener();
        }
        if (already) return;
        navigate("/settings");
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange, navigate, formDialogOpen, location.pathname, openNewDm]);

  // ---- 시키기 (#8125) --------------------------------------------------------
  const quickAsk = useQuickAsk();
  const callCometto = useCallCometto({ active: open, onAttach: () => go(aiHubSection("teamKeys").path) });
  const { session: asking, reset: resetAsk } = quickAsk;
  const conversing = asking !== null;
  const [chosenAgent, chooseAgent] = useChosenAskAgent(workspaceId, session.member.id);
  const selfRole = memberFor(directory, session.member.id)?.role;
  const target = useMemo(
    () => askTarget(directory.members, session.member.id, chosenAgent),
    [directory.members, session.member.id, chosenAgent]
  );
  const starters = askStarters(target, selfRole, !directoryQuery.isPending);
  const [starter, setStarter] = useState<AskStarter | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const enterGuard = useComposingEnterGuard();
  // 열 때마다 처음부터다. 시킨 일은 대화에 남고 답도 거기로 온다.
  useLayoutEffect(() => {
    if (!open) return;
    resetAsk();
    setStarter(null);
  }, [open, resetAsk]);
  // 카드나 답 안의 링크가 다른 화면을 열면 칸은 물러난다: 연 화면이 칸 뒤에 가려 있지 않게.
  const place = location.pathname + location.search;
  const askedAtRef = useRef(place);
  useEffect(() => {
    if (!conversing) askedAtRef.current = place;
    else if (askedAtRef.current !== place) onOpenChange(false);
  }, [conversing, place, onOpenChange]);
  // cmdk는 입력칸을 늘 「펼친 목록」으로 말한다. 답을 보는 동안에는 목록이 없다.
  useLayoutEffect(() => {
    if (open) inputRef.current?.setAttribute("aria-expanded", conversing ? "false" : "true");
  }, [open, conversing]);

  const searchProvided = isSurfaceProvided("messageSearch");
  // #2780: 작업 콘솔 줄은 온라인 호스트가 있을 때만 선다(정적 표가 아니다).
  const surfaceProvided = useSurfaceProvidedPredicate();
  // 팔레트에 친 말. 메시지 검색으로 넘길 때 그대로 들고 간다.
  // 같은 말로 메시지도 찾는다(#6676): 멈춘 뒤에만, 두 글자부터, 읽을 수 있는 대화만(서버 판정).
  const messageSearch = useMessageSearch("", null, "workspace", open && searchProvided && !conversing);
  const { raw: typed, setRaw: setTyped } = messageSearch;

  // 「참여하지 않은 공개 채널」 묶음의 재료(ADR-0224 화면 ②): 서버 둘러보기 목록 한 쪽(켜진 채널만). 이름을 치기 시작한
  // 열기에서 한 번 읽고, 걸러내기는 다른 줄과 같이 cmdk 가 한다. 읽는 중 · 실패 · 빈 입력에는 묶음이 없다 — 이 팔레트는
  // 받아 둔 목록을 동기로 거르는 자리라 기다림과 실패를 보일 곳이 없다(메시지 검색이 자기 표면으로 가는 것과 같은 까닭).
  // 고르면 참여하지 않고 둘러보기 창을 그 이름으로 연다: 참여는 그 창의 줄이 진행 · 실패를 말하는 쓰기다.
  const browseQuery = useQuery({
    queryKey: ["channel-browse-palette", workspaceId],
    queryFn: () => browseChannels(workspaceId, { limit: 200 }),
    enabled: open && canBrowse && typed.trim() !== "",
    staleTime: 0,
    retry: false,
  });
  const notJoinedPublic = useMemo(() => {
    const mine = new Set(groups.channels.map((channel) => channel.id.toLowerCase()));
    return (browseQuery.data?.channels ?? []).filter(
      (row) => !row.isMember && !mine.has(row.id.toLowerCase())
    );
  }, [browseQuery.data, groups.channels]);

  /** 팔레트를 닫고 한 프레임 뒤에 둘러보기 창을 연다(폼을 여는 것과 같은 까닭). 닫을 때 캐럿은 팔레트를 연 자리로. */
  function openBrowseFromPalette(query?: string) {
    const opener = restoreRef.current;
    onOpenChange(false);
    requestAnimationFrame(() => openChannelBrowse?.({ opener, query }));
  }

  /**
   * 설정으로 갈 때의 규율 — 닫는 일은 하지 않는다.
   *
   * ⌘, 와 같은 규칙이다. 이미 /settings 위라면 히스토리를 하나 더 쌓지 않고
   * (「앱으로 돌아가기」가 navigate(-1)이라 쌓인 항목이 첫 클릭을 먹는다,
   * #1867 H-1), 갈 때는 돌아올 자리를 기억해 둔다.
   */
  function navigateFromPalette(path: string) {
    const toSettings = path === "/settings" || path.startsWith("/settings?");
    if (toSettings && location.pathname === "/settings") return;
    if (toSettings) rememberSettingsOpener(restoreRef.current);
    navigate(path);
  }

  function go(path: string) {
    const toSettings = path === "/settings" || path.startsWith("/settings?");
    if (toSettings && location.pathname === "/settings") {
      onOpenChange(false);
      return;
    }
    if (toSettings) rememberSettingsOpener(restoreRef.current);
    onOpenChange(false);
    navigate(path);
  }

  // ---- 명령 (ADR-0186 D1) ---------------------------------------------------

  const { status, announce } = usePaletteStatus(open);

  // 랭킹 기록은 **팔레트를 열 때** 읽는다. 다른 탭에서 쓴 명령도 다음에 열 때
  // 반영되고, 열려 있는 동안에는 목록이 발밑에서 재정렬되지 않는다.
  const [usage, setUsage] = useState<CommandUsage>(readCommandUsage);
  useEffect(() => {
    if (open) setUsage(readCommandUsage());
  }, [open]);

  const commandAgents = useMemo(
    () =>
      agents.map((agent) => ({
        id: agent.id,
        displayName: agent.displayName,
        handle: agent.handle,
      })),
    [agents]
  );

  const commands = useMemo(
    () =>
      rankCommands(
        visibleCommands({
          showDrafts,
          canCreateChannel: canCreate,
          isSurfaceProvided: surfaceProvided,
          agents: commandAgents,
          // 카드 자리는 지금 서 있는 채널의 것이다(#2943). 채널 밖이면 없다.
          canOpenLocalCard: () => hasLocalCardHost(currentChannelId),
          sidebarList:
            sidebarCollapsed === undefined ? undefined : { collapsed: sidebarCollapsed },
          // 허들 단축키와 같은 판단(#2766): 머리의 단추가 서 있는 때만 줄이 선다.
          huddle: huddleAction === null ? undefined : { action: huddleAction },
        }),
        usage
      ),
    [
      showDrafts,
      canCreate,
      commandAgents,
      usage,
      surfaceProvided,
      currentChannelId,
      sidebarCollapsed,
      huddleAction,
    ]
  );

  const commandContext: CommandContext = {
    navigate: navigateFromPalette,
    // 폼은 한 프레임 뒤에 연다. 같은 커밋에서 팔레트가 닫히고 폼이 열리면 두
    // 포커스 스코프가 겹쳐, 폼이 "무엇이 나를 열었나"로 사라지는 중인 팔레트
    // 입력을 잡는다. 팔레트가 먼저 캐럿을 제자리에 돌려놓은 다음 열려야 닫을
    // 때도 그 자리로 돌아간다.
    openCreateChannel: () => requestAnimationFrame(() => openCreateChannel()),
    openAgentProfile: (memberId) =>
      requestAnimationFrame(() => openAgentProfile(memberId)),
    // 로컬 카드는 **지금 보고 있는 채널**에 붙는다(#2943, brief §3.1). 채널 밖이거나
    // 그 채널에 카드 자리가 없으면 false이고, 명령이 AI로 폴백한다 —
    // 그 이동도 위의 `navigateFromPalette` 규율(복귀 지점 기억)을 그대로 지난다.
    openLocalCard: (card, args) => openLocalCardIn(currentChannelId, card, args),
    session: { memberId: session.member.id },
    workspaceId,
    // #2854: 데스크탑의 작업 콘솔은 `/work?view=console`이다.
    desktop: isDesktop(),
    // 접기는 한 프레임 뒤에 한다(위 폼들과 같은 이유): 팔레트가 캐럿을 먼저 돌려놓아야
    // 셸이 「목록 열 안의 캐럿」을 단추로 옮겨 <body>로 떨어지지 않는다.
    // 통화는 마이크 허용 창을 띄울 수 있어 팔레트가 캐럿을 돌려놓은 뒤 한 프레임 늦게 시작한다(위 폼들과 같은 이유).
    toggleHuddle:
      huddleAction === null ? undefined : () => requestAnimationFrame(runHuddle),
    toggleSidebarList:
      sidebarList === undefined
        ? undefined
        : () => {
            const next = !sidebarList.collapsed;
            requestAnimationFrame(() => sidebarList.onToggle());
            return next;
          },
  };

  // 「명령」 그룹. 자리는 친 말이 정한다(아래 `commandsFirst`).
  const commandGroup =
    commands.length > 0 ? (
      
          <Command.Group heading="명령">
            {commands.map((command) => (
              <CommandRow
                key={command.id}
                command={command}
                onRun={runCommand}
              />
            ))}
          </Command.Group>
    ) : null;

  /**
   * 「명령」을 검색 두 줄 앞에 세우는가 (#2943 design-review R1 H-2 · R2 H-1).
   *
   * 좁게 판정한다. 대상은 **`client` 명령**(지금은 `ai.connect`)뿐이고, 재료는
   * 사람이 보는 이름(제목)과 슬래시 이름·별칭뿐이다. id·uuid·meta·keywords는
   * 보지 않는다 — 앞 판은 `commandSearchValue`를 부분 문자열로 재서 `gen`(id의
   * `agent.routing`)·`0`(uuid)·`채널`이 ↵를 명령으로 가로챘다. 친 낱말마다
   * 이름 낱말의 **앞머리**여야 하고, 두 글자 미만의 질의는 세우지 않는다.
   * 그 밖의 모든 말에서 ↵는 예전처럼 메시지 검색이다(R1 B-2).
   */
  const commandsFirst = useMemo(() => {
    const query = typed.trim().toLowerCase();
    if (query.length < 2) return false;
    const words = query.split(/\s+/);
    return commands.some((command) => {
      if (command.kind !== "client") return false;
      const names = [
        ...command.title.toLowerCase().split(/\s+/),
        ...(command.slash
          ? [command.slash.name, ...command.slash.aliases].map((name) => name.toLowerCase())
          : []),
      ];
      return words.every((word) => names.some((name) => name.startsWith(word)));
    });
  }, [typed, commands]);

  /**
   * 채널 · 사람의 **이름**을 치고 있는가. 그러면 그 줄이 맨 앞이고 ↵는 거기로 간다(「이름은 가고 문장은 시킨다」).
   * 앞머리로만 견준다. 핸들 · id · 한 글자는 보지 않는다: 그 밖의 말에서 ↵는 예전처럼 메시지 검색이다.
   */
  const namesFirst = useMemo(() => {
    const query = typed.trim().toLowerCase();
    if (query.length < 2) return false;
    const names = [
      ...groups.channels.map((channel) => channel.name ?? ""),
      ...groups.dms.map((channel) => channelLabelParts(formatMessage, channel, directory, session.member.id).text),
      ...people.filter((row) => row.selectable).map((row) => row.member.displayName),
    ];
    return names.some((name) => name.toLowerCase().startsWith(query));
  }, [formatMessage, typed, groups.channels, groups.dms, people, directory, session.member.id]);

  const sentence = looksLikeAsk(typed);
  const askFirst = target.kind === "ready" && (starter !== null || sentence);

  async function submitAsk() {
    const text = typed;
    const agent = asking?.agent ?? (target.kind === "ready" ? target.agent : null);
    if (agent === null || text.trim() === "") return;
    setTyped("");
    const sent = await quickAsk.ask(agent, text);
    // 보내지 못했으면 쓴 말을 돌려놓는다. 그 사이 새로 쓴 말이 있으면 덮지 않는다.
    if (!sent && (inputRef.current === null || inputRef.current.value === "")) setTyped(text);
    if (sent) setStarter(null);
  }

  function onInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    // 한글을 확정하는 Enter와 누르고 있는 Enter는 아무것도 보내거나 고르지 않는다.
    enterGuard.onKeyDown(event);
    if (event.defaultPrevented) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    // 답을 보는 중에는 ↵가 이어서 시키기다. 목록에서는 ⌘↵가 언제나 시키기이고, 그냥 ↵는 고른 줄이다.
    if (conversing || ((event.metaKey || event.ctrlKey) && target.kind === "ready" && typed.trim() !== "")) {
      event.preventDefault();
      void submitAsk();
    }
  }

  const label = formatMessage(
    target.kind === "none" && !directoryQuery.isPending ? "sidebar.action.searchAndNavigate" : "quickAsk.box.label"
  );
  const faceAgent = asking?.agent ?? (target.kind === "ready" ? target.agent : null);

  // 「시키기」: 빈 칸에서는 권하는 일, 무언가 치면 그 말을 시키는 한 줄. 이름으로 거르는 줄이 아니라 늘 선다.
  const restingKey =
    target.kind !== "resting"
      ? null
      : target.reason === "asleep"
        ? canSeatAskAgent(selfRole) ? "quickAsk.rest.asleepAdmin" as const : "quickAsk.rest.asleepMember" as const
        : canSeatAskAgent(selfRole) ? "quickAsk.rest.pausedAdmin" as const : "quickAsk.rest.pausedMember" as const;
  // 부른 결과와 다음 걸음은 읽을 때까지 그 자리에 남는다(#8182). 무언가 치면 물러난다.
  const calledHere = callCometto?.kind === "done" && typed.trim() === "";
  const askGroup =
    callCometto && (calledHere || (target.kind === "none" && !directoryQuery.isPending && (typed.trim() === "" || sentence))) ? (
      <Command.Group key="seat" forceMount>
        <CallComettoItem call={callCometto} className={itemClass} />
      </Command.Group>
    ) : target.kind === "ready" ? (
      typed.trim() === "" ? (
        starters.length > 0 && (
          <Command.Group key="starters" heading={formatMessage("quickAsk.door.ask")} forceMount>
            {starters.map((item) => {
              const Icon = STARTER_ICONS[item.id];
              return (
                <Command.Item
                  role="option"
                  key={item.id}
                  className={itemClass}
                  value={`quick-ask-${item.id}`}
                  data-testid="switcher-ask-starter"
                  data-starter={item.id}
                  forceMount
                  onSelect={() => {
                    setStarter(item);
                    inputRef.current?.focus();
                  }}
                >
                  <Icon className="size-4 opacity-70" aria-hidden="true" />
                  {formatMessage(item.labelKey)}
                </Command.Item>
              );
            })}
          </Command.Group>
        )
      ) : (
        <Command.Group key="ask" forceMount>
          <Command.Item
            role="option"
            className={cn(itemClass, "font-semibold")}
            value="quick-ask"
            data-testid="switcher-ask"
            forceMount
            onSelect={() => void submitAsk()}
          >
            <Avatar member={target.agent} className="size-6" faceSize={24} />
            <span className="min-w-0 truncate">{formatMessage("quickAsk.ask.row", { name: target.agent.displayName })}</span>
            <span className="wide-only ml-auto flex shrink-0 items-center gap-1">
              <Keycaps keycaps={askFirst ? ["↵"] : ["⌘", "↵"]} variant="inline" />
            </span>
          </Command.Item>
        </Command.Group>
      )
    ) : directoryQuery.isPending || (typed.trim() !== "" && !sentence) ? null : target.kind === "resting" && restingKey !== null ? (
      <Command.Group key="rest" forceMount>
        <Command.Item
          role="option"
          className={itemClass}
          value="quick-ask-rest"
          data-testid="switcher-ask-resting"
          data-reason={target.reason}
          forceMount
          {...(canSeatAskAgent(selfRole)
            ? { onSelect: () => go(target.reason === "asleep" ? "/ai/accounts" : AI_HUB_NAV.to) }
            : { disabled: true })}
        >
          <Avatar member={target.agent} className="size-6" faceSize={24} />
          {formatMessage(restingKey, { name: target.agent.displayName })}
        </Command.Item>
      </Command.Group>
    ) : canSeatAskAgent(selfRole) && callCometto === null ? (
      // 시킬 상대가 없고 코메토도 부를 수 없는 공간(부르는 길을 모르는 서버, #8164).
      <Command.Group key="seat" forceMount>
        <Command.Item
          role="option"
          className={itemClass}
          value="quick-ask-seat"
          data-testid="switcher-ask-seat"
          forceMount
          onSelect={() => go(AI_HUB_NAV.to)}
        >
          <Bot className="size-4 opacity-70" aria-hidden="true" />
          {formatMessage("quickAsk.rest.noneAdmin")}
        </Command.Item>
      </Command.Group>
    ) : null;

  function runCommand(command: PaletteCommand) {
    const result = command.run(commandContext);
    setUsage((previous) => {
      const next = recordCommandUse(previous, command.id);
      writeCommandUsage(next);
      return next;
    });
    announce(result.statusKey ? formatMessage(result.statusKey) : result.status);
    if (result.closesSurface) onOpenChange(false);
  }

  // ---- 서버 행동 카탈로그 (ADR-0186 부록 E) ---------------------------------
  //
  // **팔레트가 열릴 때 한 번만** 묻는다. 세션 캐시는 이 앱의 QueryClient 이고
  // (`staleTime: Infinity`), 그래서 ⌘K 를 스무 번 열어도 요청은 한 번이다. 실패는
  // 재시도하지 않는다(`retry: false`): 이 목록은 사람이 요청한 화면이 아니라
  // 곁들여 서는 줄이라, 없으면 없는 대로 조용한 것이 옳다(코어 `fetchActionsCatalog`
  // 머리말).
  //
  // 캐시 키에 워크스페이스가 들어 있으므로 워크스페이스를 바꾸면 자연히 다시
  // 묻는다 — 모듈 스코프에 표를 들고 있었다면 이전 워크스페이스의 행동 목록이
  // 다음 워크스페이스의 팔레트에 서 있었을 것이다.
  const actionsQuery = useQuery({
    queryKey: ["workspace-actions", workspaceId],
    queryFn: () => fetchActionsCatalog(workspaceId),
    enabled: open && actionsResponse === undefined,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });

  const workspaceActions = useMemo(
    () =>
      actionsResponse !== undefined
        ? parseActionsCatalog(actionsResponse)
        : actionsQuery.data ?? null,
    [actionsResponse, actionsQuery.data]
  );

  // 이름으로 찾는 묶음 넷(채널 · 참여하지 않은 채널 · 다이렉트 메시지 · 사람). 자리는 친 말이 정한다(위 `namesFirst`).
  const nameGroups = (
    <>
      <Command.Group heading="채널">
        {canBrowse && (
          <Command.Item role="option"
            className={itemClass}
            value={formatMessage("channels.browse.title")}
            keywords={[formatMessage("channels.browse.title"), "browse channels"]}
            data-testid="switcher-browse-channels"
            onSelect={() => openBrowseFromPalette()}
          >
            <Search className="size-4 opacity-70" />
            {formatMessage("channels.browse.title")}
          </Command.Item>
        )}
        {channelRows.map((channel) => (
          <Command.Item role="option"
            key={channel.id}
            value={`${channel.name ?? ""} ${channel.id}`}
            className={itemClass}
            onSelect={() => go(`/c/${channel.id}`)}
          >
            {channel.kind === "private" ? (
              <Lock className="size-4 opacity-70" />
            ) : (
              <Hash className="size-4 opacity-70" />
            )}
            {channel.name ?? "이름 없는 채널"}
          </Command.Item>
        ))}
      </Command.Group>

      {canBrowse && typed.trim() !== "" && notJoinedPublic.length > 0 && (
        <Command.Group heading={formatMessage("channels.browse.paletteGroup")}>
          {notJoinedPublic.map((row) => (
            <Command.Item role="option"
              key={row.id}
              value={`${row.name} ${row.topic ?? ""} ${row.id}`}
              className={itemClass}
              data-testid="switcher-browse-channel"
              data-channel-id={row.id}
              onSelect={() => go(`/c/${row.id}`)}
            >
              <Hash className="size-4 opacity-70" />
              <span className="min-w-0 truncate">{row.name}</span>
              <span className="ml-auto shrink-0 text-meta text-ink-muted">
                {formatMessage("channels.browse.memberCount", { count: row.memberCount })}
              </span>
            </Command.Item>
          ))}
        </Command.Group>
      )}

      {groups.dms.length > 0 && (
        <Command.Group heading="다이렉트 메시지">
          {groups.dms.map((channel) => {
            // Same rule as the sidebar and the directory: the name decides
            // the row only when the workspace has one member by that name.
            // Here it never has, so the handle rides along and the agent 김인턴
            // and the human 김인턴 stop being two identical lines.
            const label = channelLabelParts(
              formatMessage,
              channel,
              directory,
              session.member.id
            );
            return (
              <Command.Item role="option"
                key={channel.id}
                value={`${label.text} ${label.handle ?? ""} ${channel.id}`}
                className={itemClass}
                data-testid="switcher-dm"
                data-channel-id={channel.id}
                onSelect={() => go(`/c/${channel.id}`)}
              >
                <MessageSquare className="size-4 opacity-70" />
                <span className={label.isAgent ? "text-agent" : undefined}>
                  {label.text}
                </span>
                {label.handle && (
                  <span className="text-meta text-ink-muted">
                    {label.handle}
                  </span>
                )}
              </Command.Item>
            );
          })}
        </Command.Group>
      )}

      {people.length > 0 && (
        <Command.Group heading="사람">
          {people.map(({ member, selectable, reasonKey }) => (
            <Command.Item role="option"
              key={member.id}
              value={`${member.displayName} ${member.handle} ${member.id}`}
              className={itemClass}
              data-testid="switcher-person"
              data-member-id={member.id}
              data-member-kind={member.kind}
              // cmdk skips a disabled item for arrow keys, Enter and click,
              // while keeping it in the filtered list: the name is still
              // findable, it just is not an action.
              disabled={!selectable}
              onSelect={() => {
                void dm.openDm(member).then((opened) => {
                  if (opened) onOpenChange(false);
                });
              }}
            >
              {/* Agent identity is the --agent token on the glyph and nothing
               * else: same row, same type as a human (design-taste-web §9). */}
              {member.kind === "agent" ? (
                <Bot className="size-4 text-agent" />
              ) : (
                <User className="size-4 opacity-70" />
              )}
              {member.displayName}
              <span className="text-meta text-ink-muted">
                @{member.handle}
              </span>
              {/* Same word the directory row uses, same token, so the two
               * surfaces do not invent two vocabularies for one status. */}
              {reasonKey && <span className="text-meta text-warn">{formatMessage(reasonKey)}</span>}
              {dm.pendingMemberId === member.id && (
                <span className="text-meta text-ink-muted">여는 중</span>
              )}
            </Command.Item>
          ))}
        </Command.Group>
      )}
    </>
  );

  // 채널 만들기 다이얼로그와 같은 앵커(left-1/2 top-8)에 번갈아
  // 뜨는 오버레이라, 스크림도 라운드도 폭도 하나여야 한다. rounded-lg = 다이얼로그가
  // 토큰 역할표의 답이고(references/tokens.md §4), bg-scrim은 다크에서 배경을
  // 오히려 밝히던 bg-ink/20을 대신하며, 폭(확정 시안 600, #8125)은 스톡 스케일의 이름 없는 숫자가
  // 아니라 이름을 가진 오버레이 측정선이다(R2 M7).
  return (
    <AnimatePresence>
      {open ? (
    <PaletteLayer label={label} onOpenChange={onOpenChange}>
      <Command label={label} filter={paletteFilter}>
      {/* 입력은 팔레트 안에 또 하나의 진한 상자를 그리지 않는다 (#1753 H-1).
          팔레트는 모달이고 입력이 유일한 포커스 대상이라, 열려 있는 동안 링은
          상시 점등이 되어 정보가 0이다 — 링 없이 hairline 구분선만 남긴다.
          placeholder가 입력 목적을 계속 눈에 보이게 한다. */}
      <div
        className="flex items-center gap-3 border-b border-line px-4"
        data-testid="quick-switcher-input-vessel"
      >
        {faceAgent !== null && (
          <AskAgentPicker
            agent={faceAgent}
            // 답을 보는 동안에는 상대를 바꾸지 않는다: 이어서 쓰는 말은 그 대화로 간다.
            options={target.kind === "ready" && !conversing ? target.options : []}
            onChoose={chooseAgent}
            onClosed={() => inputRef.current?.focus()}
          />
        )}
        <Command.Input
          ref={inputRef}
          value={typed}
          onValueChange={setTyped}
          onKeyDown={onInputKeyDown}
          onCompositionStart={enterGuard.onCompositionStart}
          onCompositionEnd={enterGuard.onCompositionEnd}
          placeholder={
            starter !== null
              ? formatMessage(starter.exampleKey)
              : conversing
                ? formatMessage("quickAsk.box.followUp")
                : target.kind === "none"
                  ? "채널, 사람, 설정으로 이동"
                  : formatMessage("quickAsk.box.label")
          }
          data-testid="quick-switcher-input"
          className="min-w-0 flex-1 bg-transparent py-4 text-title outline-none placeholder:text-ink-muted focus-visible:outline-none"
        />
      </div>

      {/* A DM that failed to open keeps the palette up: the message belongs next
       * to the name that was picked, not behind a dialog that closed itself. */}
      {dm.error && (
        <InlineBanner message={dm.error.message} testId="switcher-dm-error" />
      )}
      {quickAsk.error !== null && <InlineBanner message={quickAsk.error} testId="switcher-ask-error" />}

      {!conversing && <Command.List
        className={`quick-ask-scroll overflow-y-auto p-2 ${groupHeadingClass}`}
      >
        {/* 이 팔레트는 **이름**만 거른다(채널·사람·설정). 그래서 빈 상태에서
            "다른 이름으로 검색하세요"로 끝내면, 사이드바에 검색이 둘 있는데
            둘 중 어느 것도 메시지 본문을 찾아 주지 않는 것처럼 읽힌다. 여기가
            두 검색이 만나는 자연스러운 접합점이라, 막다른 길 대신 넘길 곳을
            말한다 (goal B12 R1). */}
        {!askFirst && <Command.Empty className="px-3 py-3 text-body text-ink-muted">
          {/* 이 문장은 **다른 줄을 이름으로 가리킨다.** 그 이름을 여기 손으로
              적으면 가리키는 쪽과 가리켜지는 쪽이 갈라지고, 안내는 화면에 없는
              곳을 가리키게 된다 (이슈 #1146 N4 — 1차의 사이드바가 「검색」이라
              적고 있는 동안 이 문장은 「메시지 검색」을 가리키고 있었다). */}
          {searchProvided
            ? `이름이 일치하는 채널이나 사람이 없어요. 메시지 본문은 아래 ${SEARCH_SURFACE_NAME}에서 찾을 수 있어요.`
            : "일치하는 채널이나 사람이 없어요. 다른 이름으로 검색하세요."}
        </Command.Empty>}

        {/* 메시지 검색은 팔레트 안에서 실행되지 않고 자기 표면으로 데려간다
            (goal B12 H5). 이 리스트는 이미 받아 둔 목록을 cmdk가 동기로 걸러
            내는 자리라, 서버에 묻고 기다리는 검색을 여기 끼워 넣으면 로딩·
            오류·빈 결과가 갈 곳이 없다. 편승은 진입점까지다.

            **자기 그룹으로 나와 앉은 이유** (R1 B-2, base 결함): cmdk는 이름이
            아무것도 안 맞으면 그 그룹에 `hidden`을 걸고, `forceMount`된 항목은
            DOM에 남지만 상자가 0×0이 된다. 「이동」 안에 있던 동안 이 줄은
            **키보드는 닿는데 눈은 못 보는 컨트롤**이었고(Enter는 동작했다),
            바로 위 `Command.Empty`의 문장은 화면에 없는 곳을 가리켰다. 항목의
            `forceMount`만으로는 고쳐지지 않는다 — 그룹도 함께 살아남아야 한다.
            (cmdk의 `Item`은 `props.forceMount ?? groupContext.forceMount`라
            그룹의 값을 물려받는다. 그래서 실제로 일하는 것은 아래 그룹의
            `forceMount`이고, 항목에 쓴 것은 이 줄이 언젠가 그룹 밖으로
            옮겨져도 혼자 살아남게 하는 보험이다.)

            그리고 그 생존이 여기서는 예외가 아니라 규칙이다: 이 두 줄은 정확히
            **이름으로 못 찾았을 때 쓰라고 있는** 줄들이라, 걸러져 사라지면
            필요한 바로 그 순간에 없다. 아래 「명령」의 줄들은 반대로 이름이
            안 맞으면 사라지는 것이 맞으므로 그 그룹에 남는다.

            그룹 머리글이 표면 이름을 **한 번** 말하고(#1146 N4), 두 줄은 각자
            범위만 말한다. `Command.Empty`가 「아래 {SEARCH_SURFACE_NAME}에서
            찾을 수 있습니다」라고 가리키는 그 이름이 이 머리글이다. */}
        {/* 친 말이 명령 이름과 맞으면 「명령」이 검색 두 줄보다 **앞**에 선다
            (#2943 design-review H-2, 시안 ① ⌘K: 「ai 연결」 ↵ = 카드 열기).
            검색 두 줄은 그대로 forceMount로 아래에 남는다 — 이름이 아무것도
            안 맞을 때 쓰라고 있는 줄이라는 R1 B-2 규율은 바뀌지 않는다. */}
        {(askFirst || typed.trim() === "") && askGroup}
        {commandsFirst && commandGroup}
        {namesFirst && nameGroups}
        {searchProvided && (
          <Command.Group heading={SEARCH_SURFACE_NAME} forceMount>
            <Command.Item role="option"
              className={itemClass}
              value={`${SEARCH_SURFACE_NAME} 전체에서 검색 찾기 search messages everywhere`}
              data-testid="switcher-message-search"
              forceMount
              onSelect={() => go(searchRoutePath(typed))}
            >
              <Search className="size-4 opacity-70" />
              {/* 두 줄이 같은 동사를 쓴다(R1 N-1). 같은 그룹에 나란히 선 두
                  줄이 같은 행동을 「검색」과 「찾기」로 갈라 부르던 자리다.
                  범위 이름은 표면의 칩과 **같은 한 줄**에서 온다
                  (`searchScopeLabel`) — 진입점이 「이 채널에서」라 하고 도착한
                  칩이 다른 말을 하면 사람은 매번 대조해야 한다. */}
              {searchEntryLabel(formatMessage, "workspace", null, typed)}
            </Command.Item>
            {/* 채널 안에서 ⌘K를 열었다면 「이 채널에서」로 곧장 갈 수 있다
                (BT-3 / #1931). 이 줄이 검색 범위의 **유일한 진입 배선**이다:
                범위 자체는 표면의 칩이 쥐고 있고, 여기서 하는 일은 도착할 때의
                범위를 주소에 실어 보내는 것뿐이다.

                형제 줄과 **같은 규율**로 산다(R1 B-1). 1차 판본은 이 줄에만
                `forceMount`를 주지 않았고, 그래서 사람이 **찾으려는 말**을 치는
                순간 떨어져 나갔다 — 질의가 컨트롤 자기 이름과 겹칠 때만 사는
                줄이었다. 「질의를 들고 채널 범위로 인계」가 이 줄의 용도인데
                질의가 있으면 없어졌으니, 의도와 렌더가 서로 반대였다. */}
            {currentChannel !== null && (
              <Command.Item role="option"
                className={itemClass}
                value={`${SEARCH_SURFACE_NAME} 이 채널에서 검색 찾기 search in this channel`}
                data-testid="switcher-message-search-channel"
                forceMount
                onSelect={() => go(searchRoutePath(typed, currentChannel.id))}
              >
                <Search className="size-4 opacity-70" />
                {searchEntryLabel(
                  formatMessage,
                  "channel",
                  {
                    channelId: currentChannel.id,
                    label: currentChannel.name ?? null,
                    isDirect: currentChannel.kind === "dm",
                    peer: null,
                  },
                  typed
                )}
              </Command.Item>
            )}
          </Command.Group>
        )}

        {/* 「명령」 — 레지스트리가 그리는 한 그룹 (ADR-0186 D1).

            머리글 셋(이동·만들기·에이전트 설정)이 하나로 합쳐졌다. 갈래는
            레지스트리의 `group`으로 남아 에이전트 카탈로그가 읽고, 화면에서는
            **랭킹이 있는 한 목록**이 된다: 최근 쓴 명령이 위로 온다. 머리글이
            셋이면 가장 자주 쓰는 줄은 언제나 둘째 머리글 아래 셋째 자리다.

            forceMount는 여기 없다. 위의 검색 두 줄과 달리 이 줄들은 **이름으로
            찾는** 줄이라, 이름이 안 맞으면 사라지는 것이 맞다. */}
        {!askFirst && typed.trim() !== "" && askGroup}
        {!commandsFirst && commandGroup}

        {/* 워크스페이스 행동 (ADR-0186 부록 E · D3 risk=approval).

            서버 `actions` 카탈로그가 그리는 자리다. 위의 명령과 달리 이 줄들은
            **워크스페이스를 바꾼다**(초대·웹훅·채널·역할) — 그래서 같은 그룹에
            섞지 않는다: 누르면 승인 카드가 뜨는 줄과 그냥 이동하는 줄은 사람이
            구분할 수 있어야 한다.

            **이 티켓이 세우는 것은 경계뿐이다.** 카탈로그가 `null`(= 아직
            모른다)이면 그룹 자체가 없다 — 반쯤 아는 목록을 그리면 팔레트가
            없는 능력을 약속한다(fail-closed). 그리고 지금은 요청을 보내지
            않으므로 제품에서 이 그룹은 언제나 없다.

            줄이 그려져도 **여기서 행동이 일어나지는 않는다**: 워크스페이스 행동은
            제안 → 승인 → 실행이고(D2), 제안하는 쪽은 에이전트다(사람은 채널에서
            멘션으로 부른다). 그래서 v1 에서 Enter 가 하는 일은 **그 일을 직접 할
            수 있는 설정 표면으로 가는 것**이고, 목적지는 코어의 표가 답한다
            (`actionDestination`).

            목적지를 모르거나 이 서버에 실행기가 없으면 줄은 눌리지 않는다.
            사람 섹션의 선택 불가 이름과 같은 규율이다 — 이름은 찾히고, Enter는
            답하지 않으며, 왜인지가 같은 줄에 적혀 있다. */}
        {workspaceActions !== null && workspaceActions.length > 0 && (
          <Command.Group heading="워크스페이스 행동">
            {workspaceActions.map((action) => {
              // 목적지를 **알고** 그리로 갈 수 있어야 줄이 열린다 (R2 M-R2-1).
              // 코어의 표는 행동 id 를 주소로 옮기고, 그 주소에 도착할 수
              // 있는지는 웹만 안다(데스크톱 전용 섹션·서버 표면 의존). 결과
              // 카드가 문을 세울 때 묻는 것과 **같은 함수**다.
              const mapped = action.executable
                ? actionDestination(action.id)
                : null;
              const destination =
                mapped !== null && isReachableHref(mapped) ? mapped : null;
              return (
                <Command.Item
                  role="option"
                  key={action.id}
                  className={itemClass}
                  value={`${action.title} ${action.summary} ${action.id}`}
                  data-testid="switcher-workspace-action"
                  data-action-id={action.id}
                  {...(destination === null
                    ? { disabled: true }
                    : { onSelect: () => go(destination) })}
                >
                  {/* ## 글리프가 Enter 의 뜻을 따라온다 (R1 M5 · R2 N-R2-1)
                      
                      AX-2 에서 이 줄은 눌리지 않았고, `Bot` + `--agent` 는
                      「에이전트가 제안할 수 있는 것」이라는 표지로 읽혔다.
                      AX-4 가 Enter 에 **사람의 이동**을 붙였으므로 그 표지는
                      이제 거짓이다. §9 는 `--agent` 를 에이전트 정체성
                      (아바타·배지)에만 허락한다 — 사람이 자기 손으로 가는 줄에
                      에이전트 잉크를 칠하면 그 토큰의 뜻이 닳는다.
                      
                      중립 글리프는 **목적지의** 것이다: 이 줄이 데려가는 곳은
                      설정 표면이고, 팔레트의 「설정」 명령이 이미 같은 글리프를
                      쓴다(`COMMAND_ICONS.settings`). 그래서 목적지가 없는 줄은
                      그 글리프를 들 수 없다 — 열리지 않는 줄에 문 그림을
                      붙이는 것이라, 사이드바의 잠긴 채널과 같은 `Lock` 을
                      든다(이 파일이 이미 쓰는 글리프, 새 아이콘 0). */}
                  {destination === null ? (
                    <Lock className="size-4 opacity-70" aria-hidden="true" />
                  ) : (
                    <Settings className="size-4 opacity-70" aria-hidden="true" />
                  )}
                  {action.title}
                  {destination === null ? (
                    <span className="text-meta text-warn">
                      {action.unavailableReason ?? "지금은 열 수 없음"}
                    </span>
                  ) : (
                    <span className="text-meta text-ink-muted">
                      {ACTION_DESTINATION_META}
                    </span>
                  )}
                </Command.Item>
              );
            })}
          </Command.Group>
        )}

        {!namesFirst && nameGroups}

        {searchProvided && isSearchable(typed) && (
          <MessageHitsGroup
            search={messageSearch}
            places={[...groups.channels, ...groups.dms]}
            directory={directory}
            selfMemberId={session.member.id}
            onOpen={go}
          />
        )}
      </Command.List>}

      {/* 상태줄은 목록 **밖**, 팔레트 바닥에 고정이다 (ADR-0182 ②). 목록 안이면
          스크롤과 함께 움직이고 필터에 걸려 사라진다 — 고정 자리라는 것이 이
          문법의 전부다. */}
      <PaletteStatus status={status} />
    </Command>
      {/* 답은 `Command` **밖**이다: 카드의 단추 · 링크에서 누른 Enter와 화살표를 팔레트가 가로채지 않는다. */}
      {asking !== null && (
        <QuickAskConversation ask={asking} directory={directory} onNewest={quickAsk.noteNewest} />
      )}
      {faceAgent !== null && (
        <footer className="flex justify-end border-t border-line px-2 py-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="tap-target text-ink-muted"
            data-testid="quick-ask-open-chat"
            onClick={() => {
              const channelId = asking?.channelId ?? null;
              if (channelId !== null) go(`/c/${channelId}`);
              else void dm.openDm(faceAgent).then((opened) => opened && onOpenChange(false));
            }}
          >
            {formatMessage("quickAsk.chat.open", { name: faceAgent.displayName })}
          </Button>
        </footer>
      )}
    </PaletteLayer>
      ) : null}
    </AnimatePresence>
  );
}
