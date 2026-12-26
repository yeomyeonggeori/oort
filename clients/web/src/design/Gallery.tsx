import {
  cloneElement,
  forwardRef,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  Bold,
  Bot,
  CalendarClock,
  ChevronRight,
  Clock,
  Code,
  EllipsisVertical,
  Eye,
  Globe,
  Hash,
  Headphones,
  Italic,
  KeyRound,
  Link,
  Lock,
  MessageSquare,
  Minus,
  Moon,
  Pencil,
  Power,
  Search,
  Send,
  Sun,
  SunMoon,
  Terminal,
  User,
  Users,
} from "lucide-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cn } from "@/design/lib/cn";
import { setTheme, useSystemScheme, useThemeChoice } from "@/design/theme";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { IconButton } from "@/design/ui/icon-button";
import { Calendar, TimePicker } from "@/design/ui/calendar";
import {
  SCHEDULED_MAX_LEAD_MS,
  SCHEDULED_MIN_LEAD_MS,
} from "@momo/core/features/scheduled/types";
import { parseCalendarDayKey } from "@momo/core/lib/calendar";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip } from "@/design/ui/status-chip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/design/ui/context-menu";
// 하위 메뉴 견본(#5777)의 낱말은 채널 메뉴가 쓰는 이름 그대로다(새 문구를 만들지 않는다).
import { CHANNEL_COPY_GROUP_KEY } from "@momo/core/features/channels/model";
import {
  SECTION_MOVE_GROUP_KEY,
  SECTION_MOVE_TO_BASE_KEY,
} from "@momo/core/features/sidebar/sidebarSections";
import { COPY_LINK_ACTION_KEY } from "@momo/core/features/timeline/copyLabels";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFacts,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  DialogTitle,
  DialogTrigger,
} from "@/design/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/design/ui/secret-input";
import { ListGroup, ListRow, ListRowSkeleton, StaticListRow } from "@/design/ui/list-row";
import {
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from "@/design/ui/popover";
import { ListboxSelect, ListboxTrigger } from "@/design/ui/listbox-select";
import { ConfirmDialog, ConfirmStage } from "@/design/ui/confirm-dialog";
import { useMessages } from "@/i18n/useMessages";
import { Select } from "@/design/ui/select";
import { Tooltip } from "@/design/ui/tooltip";
import { BUTTON_SHAPES, type ButtonShape } from "@/design/buttonShape";
import { QrCode } from "@/design/ui/qr-code";
import { RadioTile } from "@/design/ui/radio-tile";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { Slider } from "@/design/ui/slider";
import { Switch } from "@/design/ui/switch";
import { UnderlineTabs, type UnderlineTabItem } from "@/design/ui/underline-tabs";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { CHIP_CLASS } from "@/features/common/chip";
import { LoadFailed } from "@/features/common/LoadFailed";
import { NeedsReply } from "@/features/common/NeedsReply";
import { AgentNameLinks } from "@/features/aiHub/AgentNameLinks";
import { SetupStep } from "@/features/aiHub/SetupStep";
import { StateWord } from "@/design/ui/state-word";
import { Fold } from "@/features/hostedAgents/Fold";
import {
  CHANNEL_HEADER_GROUP_CLASS,
  channelHeaderControlClass,
} from "@/features/chat/channelHeaderControl";
import { ComposerFormatButton } from "@/features/chat/ComposerFormatButton";
import {
  COMPOSER_FORMAT_BAR_CLASS,
  COMPOSER_FORMAT_DIVIDER_CLASS,
  formatItemClass,
} from "@/features/chat/ComposerFormatTray";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { SidebarRow } from "@/features/sidebar/SidebarRow";
import {
  SettingsToggleRow,
  SETTINGS_COLLAPSIBLE_CARD_CLASS,
  SETTINGS_COLLAPSIBLE_SUMMARY_CLASS,
} from "@/features/settings/SettingsFields";
import { DraftRow } from "@/features/drafts/DraftsRoute";
import type { DraftViewItem } from "@/features/drafts/model";
import { Avatar, MessageRow } from "@/features/timeline/MessageRow";
import { PendingRow } from "@/features/timeline/PendingRow";
import { ReactionChips } from "@/features/timeline/ReactionChips";
import {
  UnreadPill,
  jumpLatestAriaLabel,
  jumpLatestLabel,
  jumpUnreadAriaLabel,
  jumpUnreadLabel,
} from "@/features/timeline/UnreadPill";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { roleKeyLabel } from "@momo/core/features/directory/model";
import type { Message, RosterMember } from "@momo/core/lib/api";
import type { ReactionChip } from "@momo/core/features/timeline/reactions";
import { OnboardingGuideGallery } from "@/features/onboarding/guide/OnboardingGuideGallery";
// 업무 부품의 견본(#8146)은 이 파일에 있다: WorkStateMark · Picker · PickerList · GroupHead · ProgressBar.
import { WorkPartsGallery } from "@/features/workItems/fixtures/WorkPartsGallery";
// v0.1.52의 부품: 대화의 유리 머리 · 입력칸 · 접히는 제안 카드, 인박스에 온 업무와 들어온 에이전트의 줄, 화면 위 띠(#8126).
import { TalkAndInboxGallery } from "@/features/inbox/fixtures/TalkAndInboxGallery";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import "./gallery-preview.css";

// Reading this as: design gallery (diagnostic surface) for internal team users
// on web+Tauri, density 6/10, motion 2/10.

/** 한국어·영문·숫자·이모지 혼합. 80은 상한이지 목표가 아니다. */
export const GALLERY_TEXT_FIXTURE =
  "릴리스 노트 v0.1.4: 배포 12회 중 3회가 롤백됐다. seq 4082 로그를 같이 보고 오늘 안에 확정하자 🔥";

const INTERACTION_STATES = [
  "rest",
  "hover",
  "active",
  "focus",
  "disabled",
  "busy",
] as const;
type InteractionState = (typeof INTERACTION_STATES)[number];

const BUTTON_STATES = INTERACTION_STATES;
const FIELD_STATES = ["rest", "focus", "disabled"] as const;
const SIDEBAR_STATES = ["rest", "hover", "focus"] as const;
const CHIP_STATES = ["rest", "hover", "focus", "disabled"] as const;

/**
 * 단추 종류 넷(DS-05 #6074, components.md 「단추」 절). outline 은 secondary 의 옛 이름이라
 * 따로 두지 않는다. 낱말은 제품 사전의 쌍(쉼 · 진행 중)을 빌린다 — 갤러리가 글을 새로 박지 않는다.
 */
const BUTTON_KINDS = [
  {
    variant: "default",
    title: "주 행동 · 잉크 채움",
    label: "common.action.save",
    busyLabel: "common.state.saving",
  },
  {
    variant: "secondary",
    title: "보조 · surface-muted 채움",
    label: "common.action.reload",
    busyLabel: "common.state.loading",
  },
  {
    variant: "ghost",
    title: "조용한 행동 · 채움 없음",
    label: "common.action.checkAgain",
    busyLabel: "common.state.checking",
  },
  {
    variant: "destructive",
    title: "파괴 · danger-fill 채움",
    label: "workspace.leave.confirm",
    busyLabel: "workspace.leave.busy",
  },
] as const;

/** 아이콘 단추 크기 넷과 한 변(px) (DS-12 #6080, components.md 「아이콘 단추」 절). */
const ICON_BUTTON_SIZES = [
  { size: "xs", px: 26 },
  { size: "sm", px: 28 },
  { size: "md", px: 32 },
  { size: "default", px: 34 },
] as const;

/** 단추 크기 넷과 브라우저에서 재는 높이(px). 원형 `icon` 은 너비도 같다. */
const BUTTON_ROW_GROUNDS = ["bg-surface", "bg-surface-muted", "bg-sheet"] as const;
const BUTTON_SIZES = [
  { size: "sm", px: 32 },
  { size: "default", px: 38 },
  { size: "lg", px: 40 },
  { size: "icon", px: 34 },
] as const;

const MOTION_VOCABULARY = [
  "press",
  "press-instant-fill",
  "scrim-press",
  "plugin-marketplace-row",
  "channel-head",
  "head-name-button",
  "row-wash",
  "underline-tab-hint",
  "motion-instant",
  "motion-fast",
  "motion-standard",
  "motion-arrival",
  "motion-enter",
  "motion-exit",
  "motion-enter-zoom",
  "motion-exit-zoom",
  "motion-modal-enter",
  "motion-modal-exit",
  "motion-modal-enter-zoom",
  "motion-modal-exit-zoom",
  "motion-reaction-pop",
  "motion-reaction-arrive",
  "motion-reaction-leave",
  "motion-count-up-in",
  "motion-count-up-out",
  "motion-count-down-in",
  "motion-count-down-out",
  "motion-reaction-emoji-bump",
  "motion-reaction-emoji-raise",
  "motion-reaction-emoji-press",
  "motion-reaction-emoji-out",
  "motion-big-emoji-pop",
  "shadow-sm",
  "shadow-lg",
] as const;

const MOTION_EXIT = new Set([
  "motion-exit",
  "motion-exit-zoom",
  "motion-modal-exit",
  "motion-modal-exit-zoom",
  "motion-reaction-leave",
  "motion-count-up-out",
  "motion-count-down-out",
  "motion-reaction-emoji-out",
]);

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-0000000005d1";
const CHANNEL_ID = "00000000-0000-7000-8000-000000000201";

const galleryQuery = new QueryClient({
  defaultOptions: {
    queries: { retry: false, enabled: false },
    mutations: { retry: false },
  },
});

function previewOf(
  state: InteractionState
): "hover" | "active" | "focus" | undefined {
  if (state === "hover" || state === "active" || state === "focus") return state;
  return undefined;
}

/** 공용 단추의 상태: 「진행 중」은 aria-busy 덧찍기가 아니라 부품의 `busy` 상태다. */
function buttonStateProps(state: InteractionState) {
  return {
    "data-gallery-preview": previewOf(state),
    disabled: state === "disabled" ? true : undefined,
    busy: state === "busy",
  };
}

/** 단추 종류 4 × 상태 6 = 24칸, 그 아래 크기 넷 (DS-05 #6074). */
function ButtonSpecGallery() {
  const t = useFormatMessage();
  return (
    <div data-testid="button-kind-state-grid">
      {BUTTON_KINDS.map(({ variant, title, label, busyLabel }) => (
        <StateRow key={variant} title={`Button ${variant}: ${title}`} states={BUTTON_STATES}>
          {(state) => (
            <div className="flex" data-button-cell={`${variant}|${state}`}>
              <Button type="button" variant={variant} {...buttonStateProps(state)}>
                {t(state === "busy" ? busyLabel : label)}
              </Button>
            </div>
          )}
        </StateRow>
      ))}
      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">Button size</h2>
        <div className="flex flex-wrap items-start gap-4">
          {BUTTON_SIZES.map(({ size, px }) => (
            <figure key={size} className="flex flex-col items-start gap-2" data-button-size={size}>
              <figcaption className="text-meta text-ink-muted">{`${size} · ${px}`}</figcaption>
              <Export name="Button">
                {size === "icon" ? (
                  <Button type="button" size="icon" aria-label={t("common.action.save")}>
                    <ArrowUp aria-hidden="true" />
                  </Button>
                ) : (
                  <Button type="button" size={size}>
                    {t("common.action.save")}
                  </Button>
                )}
              </Export>
            </figure>
          ))}
        </div>
      </section>
      <section className="flex flex-col gap-3 border-b border-line py-6">
        {BUTTON_ROW_GROUNDS.map((ground) => (
          <div key={ground} className={cn("rounded-lg p-4", ground)}>
            <Export name="ButtonRow">
              <ButtonRow>
                <Button size="sm">{t("common.action.save")}</Button>
                <Button size="sm" variant="secondary">{t("common.action.retry")}</Button>
                <Button size="sm" variant="ghost">{t("common.action.cancel")}</Button>
              </ButtonRow>
            </Export>
          </div>
        ))}
      </section>
    </div>
  );
}

/** 아이콘 단추 크기 4 × 상태 6 = 24칸 + 종류 4 · 열린 툴팁 (DS-12 #6080). */
function IconButtonSpecGallery() {
  const t = useFormatMessage();
  return (
    <div data-testid="icon-button-size-state-grid">
      <div className="pt-6">
        <h2 className="text-title font-medium text-ink">IconButton: 크기 × 상태</h2>
      </div>
      {ICON_BUTTON_SIZES.map(({ size, px }) => (
        <StateRow key={size} title={`${size} · ${px}`} states={BUTTON_STATES}>
          {(state) => (
            <div className="flex items-center gap-2" data-icon-button-cell={`${size}|${state}`}>
              <Export name="IconButton">
                <IconButton
                  size={size}
                  variant="ghost"
                  label={t(state === "busy" ? "common.state.checking" : "common.action.checkAgain")}
                  {...buttonStateProps(state)}
                >
                  <Search aria-hidden="true" />
                </IconButton>
              </Export>
              <IconButton
                size={size}
                variant="default"
                label={t(state === "busy" ? "common.state.sending" : "common.action.save")}
                {...buttonStateProps(state)}
              >
                <ArrowUp aria-hidden="true" />
              </IconButton>
            </div>
          )}
        </StateRow>
      ))}
      <section className="flex flex-col gap-3 border-b border-line py-6" data-testid="icon-button-variants">
        <h2 className="text-title font-medium text-ink">IconButton: 종류 · 툴팁</h2>
        <div className="flex flex-wrap items-start gap-4 pb-8">
          {BUTTON_KINDS.map(({ variant, label }) => (
            <figure key={variant} className="flex flex-col items-start gap-2" data-icon-button-variant={variant}>
              <figcaption className="text-meta text-ink-muted">{variant}</figcaption>
              <IconButton
                variant={variant}
                size="default"
                label={t(label)}
                tooltipSide="bottom"
                tooltipDefaultOpen={variant === "ghost"}
              >
                {variant === "default" ? <ArrowUp aria-hidden="true" /> : <Search aria-hidden="true" />}
              </IconButton>
            </figure>
          ))}
        </div>
      </section>
    </div>
  );
}

function controlProps(state: InteractionState) {
  return {
    "data-gallery-preview": previewOf(state),
    disabled: state === "disabled" ? true : undefined,
    "aria-busy": state === "busy" ? true : undefined,
  };
}

const preventAutoFocus = (event: { preventDefault: () => void }) => {
  event.preventDefault();
};

const Export = forwardRef<
  HTMLDivElement,
  { name: string; children: ReactNode }
>(function Export({ name, children }, ref) {
  return (
    <div ref={ref} data-gallery-export={name}>
      {children}
    </div>
  );
});

function StateRow({
  title,
  states,
  note,
  children,
}: {
  title: string;
  states: readonly InteractionState[];
  note?: string;
  children: (state: InteractionState) => ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3 border-b border-line py-6">
      <h2 className="text-title font-medium text-ink">{title}</h2>
      {note ? <p className="text-meta text-ink-muted">{note}</p> : null}
      <div className="flex flex-wrap gap-4">
        {states.map((state) => (
          <figure key={state} className="flex min-w-pane-sm flex-col gap-2">
            <figcaption className="text-meta text-ink-muted">{state}</figcaption>
            {children(state)}
          </figure>
        ))}
      </div>
    </section>
  );
}

function StampPreview({
  preview,
  selector,
  children,
}: {
  preview?: "hover" | "active" | "focus";
  selector: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current?.querySelector(selector);
    if (preview && node instanceof HTMLElement) {
      node.setAttribute("data-gallery-preview", preview);
    }
  });
  return <div ref={ref}>{children}</div>;
}

function OverlayCell({
  portalExport,
  className,
  children,
}: {
  portalExport?: string;
  className?: string;
  children: (host: HTMLElement) => ReactNode;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  return (
    <div
      ref={setHost}
      data-gallery-stage=""
      {...(portalExport ? { "data-gallery-export": portalExport } : {})}
      className={cn("relative border border-line bg-surface p-4", className)}
    >
      {host ? children(host) : null}
    </div>
  );
}

/**
 * 확인 창 견본 (#5780). 문구는 사전(`directory.role.*`)에서 읽는다 — 멤버 프로필의 역할 확인과 같은 낱말이다.
 * `ConfirmStage` 는 떠 있는 표면 안의 단계라 견본도 표면 판 안에 세우고, 사람이 부르지 않았으니 초점을 옮기지 않는다.
 * `ConfirmDialog` 는 처음 뜨는 창이라 단추가 연다.
 */
// 견본 머리는 export 이름 그대로다(다른 견본의 머리와 같은 규칙) — 화면 문구가 아니라 부품 이름이다.
const CONFIRM_EXPORTS = ["ConfirmStage", "ConfirmDialog"] as const;

function ConfirmSpecimens() {
  const t = useMessages().formatMessage;
  const [open, setOpen] = useState(false);
  const copy = {
    title: t("directory.role.confirmTitle", { name: galleryMember().displayName }),
    confirmLabel: t("directory.role.confirmAction"),
    busyLabel: t("directory.role.confirmBusy"),
    cancelLabel: t("directory.role.cancel"),
  };
  return (
    <section className="flex flex-col gap-3 border-b border-line py-6">
      <h2 className="text-title font-medium text-ink">{CONFIRM_EXPORTS.join(" · ")}</h2>
      <div className="flex flex-wrap items-start gap-4">
        <Export name="ConfirmStage">
          <div className="w-pane rounded-2xl border border-line bg-surface-raised">
            <ConfirmStage
              {...copy}
              autoFocus={false}
              tone="destructive"
              warning={t("directory.role.confirmOwnerWarning", {
                name: galleryMember().displayName,
                owner: roleKeyLabel("owner", undefined, t),
              })}
              onConfirm={() => undefined}
              onCancel={() => undefined}
            />
          </div>
        </Export>
        <Export name="ConfirmDialog">
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
            {copy.confirmLabel}
          </Button>
          <ConfirmDialog {...copy} open={open} onOpenChange={setOpen} onConfirm={() => setOpen(false)} />
        </Export>
      </div>
    </section>
  );
}

function galleryMember(): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    channelCount: 1,
    channelIds: [CHANNEL_ID],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

/**
 * 목록 줄 견본의 사람들(#5782). 가상 인물만: 김도현(나, 소유자) · 이서연(관리자) · 에이전트 hermes(김도현이 관리).
 * 아바타는 공용 `Avatar` 의 이니셜이다(사진·접속 점은 제품 화면의 몫).
 */
const LIST_SAMPLE = {
  me: { id: "00000000-0000-7000-8000-0000000005e1", name: "김도현", handle: "dohyeon", role: "소유자" },
  peer: { id: "00000000-0000-7000-8000-0000000005e2", name: "이서연", handle: "seoyeon", role: "관리자" },
  agent: { id: "00000000-0000-7000-8000-0000000005e3", name: "hermes", handle: "hermes" },
} as const;

function listSampleMember(
  sample: { id: string; name: string; handle: string },
  kind: RosterMember["kind"]
): RosterMember {
  return {
    ...galleryMember(),
    id: sample.id,
    kind,
    displayName: sample.name,
    handle: sample.handle,
  };
}

/** 목록 줄 · 묶음 머리글 · 스켈레톤 (#5782). 같은 줄의 rest·hover·focus, 그리고 스켈레톤이 같은 높이로 선다. */
function ListGallery() {
  const t = useFormatMessage();
  const me = listSampleMember(LIST_SAMPLE.me, "human");
  const peer = listSampleMember(LIST_SAMPLE.peer, "human");
  const agent = listSampleMember(LIST_SAMPLE.agent, "agent");
  const roleChip = cn(CHIP_CLASS, "bg-muted-soft text-ink-muted");
  const personRow = (
    member: RosterMember,
    role: string,
    self: boolean,
    preview?: "hover" | "focus"
  ) => (
    <ListRow
      key={`${member.id}-${preview ?? "rest"}`}
      data-gallery-preview={preview}
      data-gallery-export={preview ? undefined : "ListRow"}
      leading={<Avatar member={member} />}
      title={
        <>
          <span className="min-w-0 truncate font-semibold text-ink">{member.displayName}</span>
          {self ? (
            <span className="shrink-0 text-meta text-ink-muted">{t("memberList.row.self")}</span>
          ) : null}
        </>
      }
      subtitle={`@${member.handle} · ${member.handle}@example.com`}
      trailing={<span className={roleChip}>{role}</span>}
    />
  );
  return (
    <section
      data-testid="gallery-list-row"
      className="flex flex-col gap-3 border-b border-line py-6"
    >
      <h2 className="text-title font-medium text-ink">ListGroup · ListRow · ListRowSkeleton</h2>
      <p className="text-meta text-ink-muted">
        묶음 머리글 + 카드 하나 + 두 층 줄(제목 / 보조 한 줄) + 끝 칸. 둘째 줄은 hover, 셋째 줄은 focus 미리보기다.
        오른쪽 묶음은 같은 줄의 스켈레톤이고 높이가 같다(README 「목록 줄」).
      </p>
      <div className="flex flex-wrap items-start gap-6">
        <Export name="ListGroup">
          <div className="flex w-pane-lg max-w-full flex-col gap-6">
            <ListGroup label={t("memberList.group.people")} count={2}>
              {personRow(me, LIST_SAMPLE.me.role, true)}
              {personRow(peer, LIST_SAMPLE.peer.role, false, "hover")}
              {personRow(peer, LIST_SAMPLE.peer.role, false, "focus")}
            </ListGroup>
            <ListGroup label={t("memberList.group.agents")} count={1}>
              <ListRow
                leading={<Avatar member={agent} />}
                title={
                  <span className="min-w-0 truncate font-semibold text-agent">
                    {agent.displayName}
                  </span>
                }
                subtitle={`@${agent.handle} · ${t("memberList.row.ownedBy", { name: LIST_SAMPLE.me.name })}`}
              />
            </ListGroup>
          </div>
        </Export>
        <Export name="ListRowSkeleton">
          <div className="flex w-pane-sm flex-col gap-6">
            <ListGroup label={t("memberList.group.people")}>
              <ListRowSkeleton />
              <ListRowSkeleton />
            </ListGroup>
            <Export name="StaticListRow">
              <ListGroup label={t("memberList.group.people")} count={1} surface="sheet">
                <StaticListRow
                  leading={<Avatar member={peer} />}
                  title={
                    <span className="min-w-0 truncate font-semibold text-ink">
                      {peer.displayName}
                    </span>
                  }
                  subtitle={`@${peer.handle}`}
                  trailing={
                    <Button type="button" size="sm" variant="secondary">
                      {t("channels.memberAdd.addAction")}
                    </Button>
                  }
                />
              </ListGroup>
            </Export>
          </div>
        </Export>
      </div>
    </section>
  );
}

function gallerySession(): SessionContextValue {
  const member = galleryMember();
  return {
    session: {
      accessToken: "gallery",
      refreshToken: "gallery",
      member: {
        id: member.id,
        workspaceId: member.workspaceId,
        kind: member.kind,
        displayName: member.displayName,
        handle: member.handle,
      },
      realtimeWebSocketUrl: "wss://gallery.invalid/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function galleryMessage(): Message {
  return {
    id: "00000000-0000-7000-8000-000000000401",
    channelId: CHANNEL_ID,
    seq: 4082,
    hlcTs: 1_800_000_000_000,
    hlcCount: 0,
    authorMemberId: MEMBER_ID,
    type: "text",
    body: GALLERY_TEXT_FIXTURE,
    state: "sent",
    createdAtMs: 1_800_000_000_000,
  };
}

function galleryPending() {
  return {
    clientMsgId: "gallery-pending-1",
    channelId: CHANNEL_ID,
    authorMemberId: MEMBER_ID,
    body: GALLERY_TEXT_FIXTURE,
    createdAtMs: 1_800_000_000_000,
    sinceSeq: 4081,
    status: "sending" as const,
  };
}

function galleryDraft(): DraftViewItem {
  return {
    workspaceId: WS,
    channelId: CHANNEL_ID,
    text: GALLERY_TEXT_FIXTURE,
    atMs: 1_800_000_000_000,
    preview: GALLERY_TEXT_FIXTURE,
    destination: {
      text: "릴리스 노트",
      handle: null,
      kind: "public",
      isAgent: false,
    },
  };
}

function SchemeToggle() {
  const choice = useThemeChoice();
  const system = useSystemScheme();
  const resolved = choice === "system" ? system : choice;
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        variant={resolved === "light" ? "default" : "outline"}
        size="sm"
        aria-pressed={resolved === "light"}
        onClick={() => setTheme("light")}
      >
        라이트로 보기
      </Button>
      <Button
        type="button"
        variant={resolved === "dark" ? "default" : "outline"}
        size="sm"
        aria-pressed={resolved === "dark"}
        onClick={() => setTheme("dark")}
      >
        다크로 보기
      </Button>
    </div>
  );
}

function OverlayExamples() {
  const t = useFormatMessage();
  return (
    <section className="flex flex-col gap-4 border-b border-line py-6">
      <h2 className="text-title font-medium text-ink">떠 있는 표면</h2>
      <p className="text-body text-ink-muted">
        패널은 elevation-float (shadow-lg). 아래 네 칸은 실제로 열린 Dialog,
        DropdownMenu, Popover, ContextMenu 다. 판은 칸 안에 붙는다.
      </p>
      <div className="flex flex-col gap-6">
        <div className="flex w-max max-w-full flex-col gap-2">
          <p className="text-meta text-ink-muted">Dialog</p>
          <p className="text-meta text-ink-muted">
            스크림은 갤러리 대역이다. 모달을 끄면 프리미티브는 스크림을 그리지
            않는다.
          </p>
          <Export name="Dialog">
            <Dialog open modal={false}>
              <DialogTrigger asChild>
                <Button
                  data-gallery-export="DialogTrigger"
                  type="button"
                  variant="outline"
                  size="sm"
                >
                  대화상자 열기
                </Button>
              </DialogTrigger>
              <OverlayCell
                portalExport="DialogPortal"
                className="mt-2 w-max max-w-full p-8"
              >
                {(host) => (
                  <>
                    <div
                      data-gallery-export="DialogOverlay"
                      data-gallery-replica="DialogOverlay"
                      className="absolute inset-0 bg-scrim scrim-blur layer-overlay-scrim"
                    />
                    <DialogContent
                      container={host}
                      className="relative left-auto top-auto w-pane-md max-w-full translate-x-0 gap-4 p-4"
                      data-gallery-export="DialogContent"
                      onOpenAutoFocus={preventAutoFocus}
                    >
                    <DialogTitle data-gallery-export="DialogTitle">
                      채널을 지울까요
                    </DialogTitle>
                    <DialogDescription data-gallery-export="DialogDescription">
                      {GALLERY_TEXT_FIXTURE}
                    </DialogDescription>
                    <div className="flex justify-end">
                      <DialogClose asChild>
                        <Button
                          data-gallery-export="DialogClose"
                          type="button"
                          variant="outline"
                          size="sm"
                        >
                          닫기
                        </Button>
                      </DialogClose>
                    </div>
                    </DialogContent>
                  </>
                )}
              </OverlayCell>
            </Dialog>
          </Export>
        </div>

        <div className="flex w-max max-w-full flex-col gap-2">
          <p className="text-meta text-ink-muted">DropdownMenu</p>
          <Export name="DropdownMenu">
            <DropdownMenu open modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  data-gallery-export="DropdownMenuTrigger"
                  type="button"
                  variant="outline"
                  size="sm"
                >
                  메뉴 열기
                </Button>
              </DropdownMenuTrigger>
              <OverlayCell className="mt-2 w-max max-w-full">
                {(host) => (
                  <DropdownMenuContent
                    container={host}
                    align="start"
                    data-gallery-export="DropdownMenuContent"
                    onOpenAutoFocus={preventAutoFocus}
                  >
                    <DropdownMenuLabel data-gallery-export="DropdownMenuLabel">
                      채널 동작
                    </DropdownMenuLabel>
                    <DropdownMenuGroup data-gallery-export="DropdownMenuGroup">
                      <DropdownMenuItem data-gallery-export="DropdownMenuItem">
                        이름 바꾸기
                      </DropdownMenuItem>
                      <DropdownMenuSeparator data-gallery-export="DropdownMenuSeparator" />
                    </DropdownMenuGroup>
                    <DropdownMenuRadioGroup
                      data-gallery-export="DropdownMenuRadioGroup"
                      value="unread"
                    >
                      <DropdownMenuRadioItem
                        data-gallery-export="DropdownMenuRadioItem"
                        value="unread"
                      >
                        안 읽은 것만
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    <DropdownMenuCheckboxItem
                      data-gallery-export="DropdownMenuCheckboxItem"
                      checked={false}
                    >
                      켜고 끄기
                    </DropdownMenuCheckboxItem>
                    {/* 하위 메뉴(#5777): 고를 수 없는 줄이 없는 묶음에만(README 「메뉴」). */}
                    <Export name="DropdownMenuSub">
                      <DropdownMenuSub open>
                        <DropdownMenuSubTrigger data-gallery-export="DropdownMenuSubTrigger">
                          {t(CHANNEL_COPY_GROUP_KEY)}
                        </DropdownMenuSubTrigger>
                        <OverlayCell className="mt-2 w-max max-w-full">
                          {(subHost) => (
                            <DropdownMenuSubContent
                              container={subHost}
                              data-gallery-export="DropdownMenuSubContent"
                            >
                              <DropdownMenuItem>{t(COPY_LINK_ACTION_KEY)}</DropdownMenuItem>
                            </DropdownMenuSubContent>
                          )}
                        </OverlayCell>
                      </DropdownMenuSub>
                    </Export>
                  </DropdownMenuContent>
                )}
              </OverlayCell>
            </DropdownMenu>
          </Export>
        </div>

        <div className="flex w-max max-w-full flex-col gap-2">
          <p className="text-meta text-ink-muted">Popover</p>
          <Export name="Popover">
            <Popover open modal={false}>
              <PopoverAnchor asChild>
                <span data-gallery-export="PopoverAnchor">
                  <PopoverTrigger asChild>
                    <Button
                      data-gallery-export="PopoverTrigger"
                      type="button"
                      variant="outline"
                      size="sm"
                    >
                      패널 열기
                    </Button>
                  </PopoverTrigger>
                </span>
              </PopoverAnchor>
              <OverlayCell
                portalExport="PopoverPortal"
                className="mt-2 w-max max-w-full"
              >
                {(host) => (
                  <PopoverContent
                    container={host}
                    align="start"
                    data-gallery-export="PopoverContent"
                    onOpenAutoFocus={preventAutoFocus}
                  >
                    <p className="text-body">{GALLERY_TEXT_FIXTURE}</p>
                    <PopoverClose asChild>
                      <Button
                        data-gallery-export="PopoverClose"
                        type="button"
                        variant="outline"
                        size="sm"
                      >
                        닫기
                      </Button>
                    </PopoverClose>
                  </PopoverContent>
                )}
              </OverlayCell>
            </Popover>
          </Export>
        </div>

        <div className="flex w-max max-w-full flex-col gap-2 pb-8">
          <p className="text-meta text-ink-muted">Tooltip</p>
          <Export name="Tooltip">
            <Tooltip label="답글 달기" side="bottom" defaultOpen>
              <Button type="button" variant="outline" size="sm">
                가리키면 이름이 떠요
              </Button>
            </Tooltip>
          </Export>
        </div>

        {/* 대화 머리 컨트롤 (#4591 · #6680): 돋보기 · 멤버 수 · 허들이 한 그릇(연한 선 `--line`, 둥근 묶음)에 서고,
            ⋮는 그릇 밖 오른쪽에 선다. 공용 툴팁은 아래 방향. 가운데 단추의 툴팁만 열어 두고, 맨 오른쪽 ⋮는
            툴팁 오른쪽 끝을 맞춘다. */}
        <div className="flex w-max max-w-full flex-col gap-2 pb-8">
          <p className="text-meta text-ink-muted">대화 머리 컨트롤 + Tooltip</p>
          <div
            className="flex items-center gap-1"
            data-gallery-specimen="channel-header-controls"
          >
            <div className={CHANNEL_HEADER_GROUP_CLASS}>
              <Tooltip label="이 채널에서 검색" side="bottom">
                <button
                  type="button"
                  aria-label="이 채널에서 검색"
                  className={channelHeaderControlClass({ grouped: true })}
                >
                  <Search aria-hidden="true" className="size-4" />
                </button>
              </Tooltip>
              <Tooltip label="채널 멤버 12명" side="bottom" defaultOpen>
                <button
                  type="button"
                  aria-label="채널 멤버 12명"
                  className={channelHeaderControlClass({ wide: true, grouped: true })}
                >
                  <Users aria-hidden="true" className="size-4" />
                  <span data-numeric>12</span>
                </button>
              </Tooltip>
              <Tooltip label="허들 시작" side="bottom">
                <button
                  type="button"
                  aria-label="허들 시작"
                  className={channelHeaderControlClass({ grouped: true })}
                >
                  <Headphones aria-hidden="true" className="size-4" />
                </button>
              </Tooltip>
            </div>
            <Tooltip label="design-lab 채널 메뉴" side="bottom" align="end">
              <button
                type="button"
                aria-label="design-lab 채널 메뉴"
                className={channelHeaderControlClass()}
              >
                <EllipsisVertical aria-hidden="true" className="size-4" />
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="flex w-max max-w-full flex-col gap-2">
          <p className="text-meta text-ink-muted">ContextMenu</p>
          <Export name="ContextMenu">
            <ContextMenuSpecimen />
          </Export>
        </div>
      </div>
    </section>
  );
}

function ContextMenuSpecimen() {
  const t = useFormatMessage();
  return (
    <ContextMenu open modal={false}>
      <ContextMenuTrigger asChild>
        <Button
          data-gallery-export="ContextMenuTrigger"
          type="button"
          variant="outline"
          size="sm"
        >
          우클릭 메뉴
        </Button>
      </ContextMenuTrigger>
      <OverlayCell className="mt-2 w-max max-w-full">
        {(host) => (
          <ContextMenuContent
            container={host}
            data-gallery-export="ContextMenuContent"
            onOpenAutoFocus={preventAutoFocus}
          >
            <ContextMenuLabel data-gallery-export="ContextMenuLabel">
              메시지
            </ContextMenuLabel>
            <ContextMenuGroup data-gallery-export="ContextMenuGroup">
              <ContextMenuItem data-gallery-export="ContextMenuItem">
                답글
              </ContextMenuItem>
            </ContextMenuGroup>
            <ContextMenuSeparator data-gallery-export="ContextMenuSeparator" />
            <ContextMenuRadioGroup
              data-gallery-export="ContextMenuRadioGroup"
              value="keep"
            >
              <ContextMenuRadioItem
                data-gallery-export="ContextMenuRadioItem"
                value="keep"
              >
                유지
              </ContextMenuRadioItem>
            </ContextMenuRadioGroup>
            {/* 하위 메뉴(#5777): 고를 수 없는 줄이 없는 묶음에만(README 「메뉴」). */}
            <Export name="ContextMenuSub">
              <ContextMenuSub open>
                <ContextMenuSubTrigger data-gallery-export="ContextMenuSubTrigger">
                  {t(SECTION_MOVE_GROUP_KEY)}
                </ContextMenuSubTrigger>
                <OverlayCell className="mt-2 w-max max-w-full">
                  {(subHost) => (
                    <ContextMenuSubContent
                      container={subHost}
                      data-gallery-export="ContextMenuSubContent"
                    >
                      <ContextMenuItem>{t(SECTION_MOVE_TO_BASE_KEY)}</ContextMenuItem>
                    </ContextMenuSubContent>
                  )}
                </OverlayCell>
              </ContextMenuSub>
            </Export>
          </ContextMenuContent>
        )}
      </OverlayCell>
    </ContextMenu>
  );
}

const GALLERY_CALENDAR_NOW_MS = Date.UTC(2026, 9, 22, 5, 30, 0);

function CalendarGallery() {
  const t = useFormatMessage();
  const [date, setDate] = useState("2026-10-23");
  const [time, setTime] = useState("09:00");
  const minAtMs = GALLERY_CALENDAR_NOW_MS + SCHEDULED_MIN_LEAD_MS;
  const maxAtMs = GALLERY_CALENDAR_NOW_MS + SCHEDULED_MAX_LEAD_MS;
  const day = parseCalendarDayKey(date);

  return (
    <section
      data-testid="calendar-gallery"
      className="flex flex-col gap-3 border-b border-line py-6"
    >
      <h2 className="text-title font-medium text-ink">
        {t("common.calendar.galleryHeading")}
      </h2>
      <p className="text-meta text-ink-muted">
        {t("common.calendar.galleryNote")}
      </p>
      <div className="flex flex-col gap-6">
        <figure className="flex flex-col gap-2">
          <figcaption className="text-meta text-ink-muted">
            {t("common.calendar.galleryNormal")}
          </figcaption>
          <div className="flex max-w-pane-calendar flex-col gap-4 rounded-2xl border border-line bg-surface-raised p-6 sm:flex-row sm:items-start">
            <Export name="Calendar">
              <Calendar
                value={date}
                onValueChange={setDate}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={GALLERY_CALENDAR_NOW_MS}
                gridLabel={t("common.calendar.dateLabel")}
                prevMonthLabel={t("common.calendar.prevMonth")}
                nextMonthLabel={t("common.calendar.nextMonth")}
                testIdPrefix="gallery-calendar"
              />
            </Export>
            <Export name="TimePicker">
              <TimePicker
                value={time}
                onValueChange={setTime}
                day={day}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={GALLERY_CALENDAR_NOW_MS}
                label={t("common.calendar.timeLabel")}
                listLabel={t("common.calendar.timeList")}
                inputTestId="gallery-time-input"
                listTestId="gallery-time-list"
                className="min-w-0 flex-1"
              />
            </Export>
          </div>
        </figure>

        <div className="flex flex-wrap gap-6">
          <figure className="flex flex-col gap-2">
            <figcaption className="text-meta text-ink-muted">
              {t("common.calendar.galleryError")}
            </figcaption>
            <div className="flex max-w-pane-calendar flex-col gap-4 rounded-2xl border border-line bg-surface-raised p-6 sm:flex-row sm:items-start">
              <Calendar
                value="2026-10-22"
                onValueChange={() => undefined}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={GALLERY_CALENDAR_NOW_MS}
                invalid
                gridLabel={t("common.calendar.dateLabel")}
                prevMonthLabel={t("common.calendar.prevMonth")}
                nextMonthLabel={t("common.calendar.nextMonth")}
                testIdPrefix="gallery-calendar-error"
              />
              <TimePicker
                value="14:30"
                onValueChange={() => undefined}
                day={parseCalendarDayKey("2026-10-22")}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={GALLERY_CALENDAR_NOW_MS}
                invalid
                label={t("common.calendar.timeLabel")}
                listLabel={t("common.calendar.timeList")}
                className="min-w-0 flex-1"
              />
            </div>
          </figure>

          <figure className="flex flex-col gap-2">
            <figcaption className="text-meta text-ink-muted">
              {t("common.calendar.galleryDisabled")}
            </figcaption>
            <div className="flex max-w-pane-calendar flex-col gap-4 rounded-2xl border border-line bg-surface-raised p-6 sm:flex-row sm:items-start">
              <Calendar
                value="2026-10-23"
                onValueChange={() => undefined}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={GALLERY_CALENDAR_NOW_MS}
                disabled
                gridLabel={t("common.calendar.dateLabel")}
                prevMonthLabel={t("common.calendar.prevMonth")}
                nextMonthLabel={t("common.calendar.nextMonth")}
                testIdPrefix="gallery-calendar-disabled"
              />
              <TimePicker
                value="09:00"
                onValueChange={() => undefined}
                day={parseCalendarDayKey("2026-10-23")}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={GALLERY_CALENDAR_NOW_MS}
                disabled
                label={t("common.calendar.timeLabel")}
                listLabel={t("common.calendar.timeList")}
                className="min-w-0 flex-1"
              />
            </div>
          </figure>
        </div>
      </div>
    </section>
  );
}

function FloatingSurfaceGallery() {
  const t = useFormatMessage();
  return (
    <section
      data-testid="floating-surface-gallery"
      className="flex flex-col gap-4 border-b border-line py-6"
    >
      <h2 className="text-title font-medium text-ink">
        {t("common.floatingGallery.title")}
      </h2>
      <p className="text-meta text-ink-muted">
        {t("common.floatingGallery.summary")}
      </p>

      <div className="flex flex-col gap-3">
        <p className="text-meta text-ink-muted">
          {t("common.floatingGallery.pillsLabel")}
        </p>
        <div className="canvas-gradient flex flex-wrap items-center gap-4 rounded-xl p-6">
          <UnreadPill
            direction="down"
            testId="gallery-jump-latest"
            count={0}
            label={jumpLatestLabel(t, 0)}
            accessibleLabel={jumpLatestAriaLabel(t, 0)}
            onClick={() => undefined}
          />
          <UnreadPill
            direction="down"
            testId="gallery-jump-latest-count"
            count={3}
            label={jumpLatestLabel(t, 3)}
            accessibleLabel={jumpLatestAriaLabel(t, 3)}
            onClick={() => undefined}
          />
          <UnreadPill
            direction="up"
            testId="gallery-jump-unread"
            count={5}
            label={jumpUnreadLabel(t, 5)}
            accessibleLabel={jumpUnreadAriaLabel(t, 5)}
            onClick={() => undefined}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-6">
        <div className="flex flex-col gap-2">
          <p className="text-meta text-ink-muted">
            {t("common.floatingGallery.formatBarLabel")}
          </p>
          <div className="canvas-gradient flex items-center rounded-xl px-6 pb-6 pt-8">
            <div
              role="toolbar"
              aria-label={t("chat.format.selectionToolbar")}
              data-testid="gallery-format-bar"
              className={cn("mt-2", COMPOSER_FORMAT_BAR_CLASS)}
            >
              <Tooltip label={t("chat.format.bold")} shortcut={["⌘", "B"]} side="top" defaultOpen>
                <button
                  type="button"
                  aria-label={t("chat.format.bold")}
                  aria-pressed="true"
                  className={formatItemClass(true, false)}
                >
                  <Bold className="size-4" aria-hidden="true" />
                </button>
              </Tooltip>
              <Tooltip label={t("chat.format.italic")} shortcut={["⌘", "I"]} side="top">
                <button
                  type="button"
                  aria-label={t("chat.format.italic")}
                  aria-pressed="false"
                  className={formatItemClass(false, false)}
                >
                  <Italic className="size-4" aria-hidden="true" />
                </button>
              </Tooltip>
              <Tooltip label={t("chat.format.inlineCode")} side="top">
                <button
                  type="button"
                  aria-label={t("chat.format.inlineCode")}
                  aria-pressed="false"
                  className={formatItemClass(false, false)}
                >
                  <Code className="size-4" aria-hidden="true" />
                </button>
              </Tooltip>
              <div
                className={COMPOSER_FORMAT_DIVIDER_CLASS}
                data-format-divider=""
                aria-hidden="true"
              />
              <Tooltip label={t("chat.format.link")} side="top">
                <button
                  type="button"
                  aria-label={t("chat.format.link")}
                  aria-pressed="false"
                  className={formatItemClass(false, false)}
                >
                  <Link className="size-4" aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <p className="text-meta text-ink-muted">
            {t("common.floatingGallery.formatTriggerLabel")}
          </p>
          <div className="flex items-center rounded-xl border border-line bg-surface p-4">
            <ComposerFormatButton
              available
              open={false}
              hasText
              onPress={() => undefined}
              testId="gallery-format-trigger"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function ListboxSelectGallery() {
  const t = useFormatMessage();
  const [model, setModel] = useState("claude-sonnet-5-5");
  const [role, setRole] = useState("member");
  const modelChoices = useMemo(
    () => [
      {
        value: "claude-sonnet-5-5",
        label: t("common.listboxGallery.modelOne"),
        group: t("common.listboxGallery.groupOne"),
      },
      {
        value: "claude-opus-5",
        label: t("common.listboxGallery.modelTwo"),
        group: t("common.listboxGallery.groupOne"),
      },
      {
        value: "gpt-5.5",
        label: t("common.listboxGallery.modelThree"),
        group: t("common.listboxGallery.groupTwo"),
      },
      {
        value: "gpt-5.4-codex",
        label: t("common.listboxGallery.modelFour"),
        group: t("common.listboxGallery.groupTwo"),
      },
    ],
    [t]
  );
  const roleChoices = useMemo(
    () => [
      { value: "member", label: t("common.listboxGallery.inlineOptionOne") },
      { value: "admin", label: t("common.listboxGallery.inlineOptionTwo") },
    ],
    [t]
  );
  return (
    <section
      data-testid="listbox-select-gallery"
      className="flex flex-col gap-4 border-b border-line py-6"
    >
      <h2 className="text-title font-medium text-ink">
        {t("common.listboxGallery.heading")}
      </h2>
      <p className="text-meta text-ink-muted">
        {t("common.listboxGallery.note")}
      </p>
      <div className="flex flex-wrap items-start gap-6">
        <figure className="flex w-pane-sm flex-col gap-2">
          <figcaption className="text-meta text-ink-muted">
            {t("common.listboxGallery.groupedLabel")}
          </figcaption>
          <ListboxSelect
            aria-label={t("common.listboxGallery.groupedLabel")}
            data-testid="gallery-listbox-grouped"
            value={model}
            placeholder={t("common.listboxGallery.placeholder")}
            options={modelChoices}
            onValueChange={setModel}
          />
        </figure>
        <figure className="flex min-w-pane-sm flex-col gap-2">
          <figcaption className="text-meta text-ink-muted">
            {t("common.listboxGallery.inlineLabel")}
          </figcaption>
          <div>
            <ListboxSelect
              variant="inline"
              aria-label={t("common.listboxGallery.inlineLabel")}
              data-testid="gallery-listbox-inline"
              value={role}
              placeholder={t("common.listboxGallery.placeholder")}
              options={roleChoices}
              onValueChange={setRole}
            />
          </div>
        </figure>
        <figure className="flex w-pane-sm flex-col gap-2">
          <figcaption className="text-meta text-ink-muted">
            {t("common.listboxGallery.readOnlyLabel")}
          </figcaption>
          <ListboxSelect
            readOnly
            aria-label={t("common.listboxGallery.readOnlyLabel")}
            data-testid="gallery-listbox-readonly"
            value={model}
            placeholder={t("common.listboxGallery.placeholder")}
            options={modelChoices}
            onValueChange={() => undefined}
          />
        </figure>
        <figure className="flex w-pane-sm flex-col gap-2">
          <figcaption className="text-meta text-ink-muted">
            {t("common.listboxGallery.readOnlyMutedLabel")}
          </figcaption>
          <ListboxSelect
            readOnly
            aria-label={t("common.listboxGallery.readOnlyMutedLabel")}
            data-testid="gallery-listbox-readonly-muted"
            value=""
            placeholder={t("common.listboxGallery.readOnlyMutedText")}
            options={[]}
            onValueChange={() => undefined}
            className="h-control text-meta"
          />
        </figure>
      </div>
    </section>
  );
}

function GalleryBody() {
  const formatMessage = useFormatMessage();
  const directory = useMemo(() => makeDirectory([galleryMember()]), []);
  const message = useMemo(() => galleryMessage(), []);
  const chips: ReactionChip[] = useMemo(
    () => [
      {
        emoji: "👍",
        count: 3,
        mine: true,
        memberIds: [MEMBER_ID],
      },
    ],
    []
  );

  return (
    <div
      data-testid="design-gallery"
      data-gallery-root=""
      // `relative`: 이 상자가 스크롤을 소유하면 절대 배치 자손(`sr-only` 라디오 등)의 포함 블록도 이 상자여야 한다.
      // 아니면 그것들이 문서의 스크롤 영역으로 새어 나와(offsetParent=body) 문서가 4649px로 스크롤된다
      // (capture:design `assertGalleryScrollOwnership`, #5048). 디자인 모드 전용 하네스 페이지다.
      className="relative h-full min-h-0 overflow-y-auto bg-pane p-6 text-ink"
    >
      <header className="flex flex-col gap-4 border-b border-line pb-6">
        <h1 className="text-display font-medium">디자인 갤러리</h1>
        <p className="max-w-pane-lg text-body text-ink-muted">
          {GALLERY_TEXT_FIXTURE}
        </p>
        <SchemeToggle />
      </header>

      <section
        data-testid="press-triplet-root"
        className="flex flex-col gap-4 border-b border-line py-6"
      >
        <h2 className="text-title font-medium text-ink">눌림 3짝</h2>
        <p className="text-meta text-ink-muted">
          캡처 레인이 갤러리 프리미티브와 제품 행의 정지, 가리킴, 눌림을 찍는다.
          미리보기 속성이 아니라 포인터 상태다.
        </p>
        <div className="flex flex-wrap items-start gap-4">
          <figure
            data-testid="press-triplet-button-default"
            className="inline-flex bg-surface p-6"
          >
            <Button type="button" variant="default">
              변경 저장
            </Button>
          </figure>
          <figure
            data-testid="press-triplet-button-secondary"
            className="inline-flex bg-surface p-6"
          >
            <Button type="button" variant="secondary">
              취소
            </Button>
          </figure>
          <figure
            data-testid="press-triplet-button-ghost"
            className="inline-flex bg-surface p-6"
          >
            <Button type="button" variant="ghost">
              닫기
            </Button>
          </figure>
          <figure
            data-testid="press-triplet-button-destructive"
            className="inline-flex bg-surface p-6"
          >
            <Button type="button" variant="destructive">
              지우기
            </Button>
          </figure>
          <figure
            data-testid="press-triplet-row"
            className="min-w-action bg-surface p-6"
          >
            <ul>
              <SidebarRow
                to="/c/gallery-press-triplet"
                icon={<Hash className="size-4" />}
                label="릴리스 노트"
                testId="press-triplet-row-link"
                wrapLink={(link) =>
                  cloneElement(link, {
                    onClick: (event: { preventDefault: () => void }) => {
                      event.preventDefault();
                    },
                  })
                }
              />
            </ul>
          </figure>
          <figure
            data-testid="press-triplet-chip"
            className="inline-flex bg-surface p-6"
          >
            <ReactionChips
              chips={[
                {
                  emoji: "👍",
                  count: 2,
                  mine: false,
                  memberIds: [MEMBER_ID],
                },
              ]}
              directory={directory}
              myMemberId={MEMBER_ID}
              onToggle={() => undefined}
            />
          </figure>
          <figure
            data-testid="press-triplet-message-row"
            className="w-full bg-surface"
          >
            <MessageRow
              message={message}
              startsGroup
              directory={directory}
            />
          </figure>
          <figure
            data-testid="press-triplet-pending-row"
            className="w-full bg-surface"
          >
            <PendingRow
              pending={galleryPending()}
              startsGroup
              directory={directory}
            />
          </figure>
          <figure
            data-testid="press-triplet-settings-row"
            className="w-full bg-surface"
          >
            <SettingsToggleRow
              testId="press-triplet-settings-toggle"
              name="알림"
              description="멘션이 오면 알려 준다."
              checked={false}
              onToggle={() => undefined}
            />
          </figure>
          <figure
            data-testid="press-triplet-settings-row-checked"
            className="w-full bg-surface"
          >
            <SettingsToggleRow
              testId="press-triplet-settings-toggle-checked"
              name="방해 금지"
              description="정해 둔 시간에는 알림을 끊는다."
              checked={true}
              onToggle={() => undefined}
            />
          </figure>
          <figure
            data-testid="press-triplet-drafts-li"
            className="w-full bg-surface"
          >
            <ul>
              <DraftRow
                item={galleryDraft()}
                nowMs={1_800_000_000_000}
                onDelete={() => undefined}
                onCloseAutoFocus={() => undefined}
                onClick={(event) => event.preventDefault()}
              />
            </ul>
          </figure>
          <figure
            data-testid="press-triplet-summary-card"
            className="w-full bg-surface p-6"
          >
            <details className={SETTINGS_COLLAPSIBLE_CARD_CLASS}>
              <summary className={SETTINGS_COLLAPSIBLE_SUMMARY_CLASS}>
                기간별로 자세히 보기
              </summary>
            </details>
          </figure>
        </div>
      </section>

      <ButtonSpecGallery />

      <OnboardingGuideGallery />
      <WorkPartsGallery />

      <section
        data-testid="ds2-primitives"
        className="flex flex-col gap-3 border-b border-line py-6"
      >
        <h2 className="text-title font-medium text-ink">새벽하늘 프리미티브 (DS2-1)</h2>
        <p className="text-meta text-ink-muted">
          채움 알약·원형 아이콘 버튼·카드(rest)·유리. 위 스킴 토글로 라이트·다크를 본다.
        </p>
      </section>

      <IconButtonSpecGallery />

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">신호와 주 행동</h2>
        <p className="text-meta text-ink-muted">
          안 읽음 수는 신호, 나를 부른 수는 잉크(시안 `.a-badge.at`), 멘션 글자는 신호 글자.
        </p>
        <div className="flex flex-wrap items-center gap-4">
          <span className="rounded-full bg-signal px-1 text-timestamp font-bold text-on-signal">5</span>
          <span className="rounded-full bg-primary px-1 text-timestamp font-bold text-on-primary">@2</span>
          <span className="rounded-sm bg-signal-soft px-1 font-semibold text-signal-text">@김인턴</span>
          <span className="rounded-sm bg-signal px-1 font-semibold text-on-signal">@한지후</span>
        </div>
      </section>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">Glass: 유리 재료</h2>
        <p className="text-meta text-ink-muted">
          바닥 그라데이션 위의 유리 그릇(시안 `.a-search`). 투명도 줄이기·고대비·미지원은 불투명.
          실제 대비는 캡처 위에서만 잰다(runtime-unverified).
        </p>
        <div className="canvas-gradient rounded-xl p-6">
          <div className="glass flex h-field max-w-pane items-center gap-2 rounded-lg px-3 text-body text-ink-muted shadow-sm">
            <Search className="size-4 shrink-0" aria-hidden="true" />
            검색과 이동
          </div>
        </div>
      </section>

      <StateRow
        title="Input"
        states={FIELD_STATES}
        note="hover·active·busy 시각 상태가 없다."
      >
        {(state) => (
          <Export name="Input">
            <Input
              defaultValue={GALLERY_TEXT_FIXTURE}
              aria-label="갤러리 입력"
              {...controlProps(state)}
            />
          </Export>
        )}
      </StateRow>

      <StateRow title={formatMessage("settings.teamKey.apiKeyLabel")} states={FIELD_STATES}>
        {(state) => (
          <Export name="SecretInput">
            <SecretInput
              defaultValue={GALLERY_TEXT_FIXTURE}
              aria-label={formatMessage("settings.teamKey.apiKeyLabel")}
              {...controlProps(state)}
            />
          </Export>
        )}
      </StateRow>

      <StateRow
        title="Select"
        states={FIELD_STATES}
        note="hover·active·busy 시각 상태가 없다."
      >
        {(state) => (
          <Export name="Select">
            <Select aria-label="갤러리 선택" {...controlProps(state)} defaultValue="hermes">
              <option value="hermes">hermes-agent</option>
              <option value="mini">hermes-agent-mini</option>
            </Select>
          </Export>
        )}
      </StateRow>

      <StateRow
        title="ListboxSelect"
        states={FIELD_STATES}
        note="앱이 목록을 그리는 선택 칸. 열린 목록은 Popover 판이다."
      >
        {(state) => {
          const listLabel = "갤러리 목록 선택";
          const primaryLabel = "hermes-agent";
          return (
            <div className="flex w-full min-w-0 flex-col gap-2">
              <Export name="ListboxSelect">
                <ListboxSelect
                  aria-label={listLabel}
                  {...controlProps(state)}
                  value="hermes"
                  placeholder="고르세요"
                  onValueChange={() => undefined}
                  options={[
                    { value: "hermes", label: primaryLabel },
                    { value: "mini", label: "hermes-agent-mini", hint: "더 가벼워요" },
                  ]}
                />
              </Export>
              <Export name="ListboxTrigger">
                <ListboxTrigger
                  aria-label={listLabel}
                  {...controlProps(state)}
                  open={false}
                  hasValue
                  displayText={primaryLabel}
                />
              </Export>
            </div>
          );
        }}
      </StateRow>

      <ListboxSelectGallery />

      <ConfirmSpecimens />

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">Card</h2>
        <p className="text-meta text-ink-muted">
          hover·active·focus·disabled·busy 시각 상태가 없다.
        </p>
        <Export name="Card">
          <Card>
            <Export name="CardHeader">
              <CardHeader>
                <Export name="CardTitle">
                  <CardTitle>작업 세션</CardTitle>
                </Export>
                <Export name="CardDescription">
                  <CardDescription>{GALLERY_TEXT_FIXTURE}</CardDescription>
                </Export>
              </CardHeader>
            </Export>
            <Export name="CardContent">
              <CardContent>
                <p className="text-body">seq 4082</p>
              </CardContent>
            </Export>
          </Card>
        </Export>
      </section>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">SegmentedControl</h2>
        <p className="text-meta text-ink-muted">
          네이티브 라디오 그룹. 고른 칸이 면으로 올라온다. busy 없음.
        </p>
        <Export name="SegmentedControl">
          <div className="flex flex-wrap items-center gap-4">
            <SegmentedControl
              legend="색상 모드"
              value="system"
              onValueChange={() => undefined}
              options={[
                { value: "system", label: "시스템", Icon: SunMoon },
                { value: "light", label: "라이트", Icon: Sun },
                { value: "dark", label: "다크", Icon: Moon },
              ]}
            />
            <SegmentedControl
              legend="대화 밀도"
              value="comfortable"
              disabled
              onValueChange={() => undefined}
              options={[
                { value: "compact", label: "촘촘하게" },
                { value: "comfortable", label: "편하게" },
                { value: "spacious", label: "여유롭게" },
              ]}
            />
          </div>
        </Export>
      </section>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">
          {formatMessage("settings.buttonShape.title")}
        </h2>
        <Export name="RadioTile">
          <fieldset className="m-0 flex flex-wrap gap-3 border-0 p-0">
            <legend className="sr-only">{formatMessage("settings.buttonShape.groupLegend")}</legend>
            {BUTTON_SHAPES.map((option: ButtonShape, index) => (
              <RadioTile
                key={option}
                name="gallery-radio-tile"
                value={option}
                checked={index === 0}
                onSelect={() => undefined}
                className="inline-flex items-center justify-center rounded-lg bg-surface-muted px-3 py-2 text-meta font-semibold text-ink"
              >
                <span>
                  {formatMessage(
                    option === "pill"
                      ? "settings.buttonShape.pill"
                      : option === "rounded"
                        ? "settings.buttonShape.rounded"
                        : "settings.buttonShape.square"
                  )}
                </span>
              </RadioTile>
            ))}
          </fieldset>
        </Export>
      </section>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">Switch</h2>
        <p className="text-meta text-ink-muted">
          켬은 잉크, 끔은 line-strong. busy 시각 상태 없음.
        </p>
        <Export name="Switch">
          <div className="flex flex-wrap items-center gap-4">
            <Switch checked={false} onCheckedChange={() => undefined} aria-label="끔" />
            <Switch checked onCheckedChange={() => undefined} aria-label="켬" />
            <Switch checked disabled onCheckedChange={() => undefined} aria-label="잠긴 켬" />
          </div>
        </Export>
      </section>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">Slider</h2>
        <p className="text-meta text-ink-muted">
          채움은 잉크, 빈 트랙은 line-strong. 방향키 1, PageUp·PageDown 10, Home·End은 끝.
        </p>
        <Export name="Slider">
          <div className="flex flex-col gap-4">
            <Slider
              value={80}
              min={70}
              max={95}
              onValueChange={() => undefined}
              valueText={(value) => `${value}% 불투명`}
              aria-label="범위 안의 값"
            />
            <Slider
              value={95}
              min={95}
              max={95}
              onValueChange={() => undefined}
              aria-label="범위가 한 점이라 잠긴 값"
            />
          </div>
        </Export>
      </section>

      <StateRow
        title="SidebarRow"
        states={SIDEBAR_STATES}
        note="disabled·busy 없음. unread 배지는 busy가 아니다."
      >
        {(state) => (
          <ul>
            <SidebarRow
              to="/c/gallery"
              icon={<Hash className="size-4" />}
              label="릴리스 노트"
              dataAttrs={{
                ...(previewOf(state) ? { "data-gallery-preview": previewOf(state)! } : {}),
              }}
            />
          </ul>
        )}
      </StateRow>

      <ListGallery />

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">MessageRow</h2>
        <StampPreview preview="hover" selector="[data-testid=timeline-message]">
          <MessageRow message={message} startsGroup directory={directory} />
        </StampPreview>
      </section>

      <StateRow title="ReactionChips" states={CHIP_STATES}>
        {(state) => (
          <StampPreview
            preview={previewOf(state)}
            selector='[data-testid="reaction-chip"]'
          >
            <ReactionChips
              chips={chips}
              directory={directory}
              myMemberId={MEMBER_ID}
              onToggle={() => undefined}
              onOpenPicker={state === "focus" ? undefined : () => undefined}
              disabled={state === "disabled"}
            />
          </StampPreview>
        )}
      </StateRow>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">칩 그릇</h2>
        <div className="flex flex-wrap gap-2">
          <span className={cn(CHIP_CLASS, "bg-muted-soft text-ink-muted")}>원장</span>
          <span className={cn(CHIP_CLASS, "bg-ok-soft text-ok")}>통과</span>
          <span className={cn(CHIP_CLASS, "bg-warn-soft text-warn")}>주의</span>
          <span className={cn(CHIP_CLASS, "bg-danger-soft text-danger")}>실패</span>
          <span className={cn(CHIP_CLASS, "bg-signal-soft text-signal-text")}>{formatMessage("timeline.ask.needsReply")}</span>
        </div>
      </section>

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">States</h2>
        <InlineBanner
          tone="error"
          message="seq 4082 로그를 읽지 못했습니다. 다시 시도하세요."
          actionLabel="다시 시도"
          onAction={() => undefined}
        />
        <InlineBanner
          tone="neutral"
          message="연결이 끊겼습니다. 캐시된 내용은 그대로 둡니다."
        />
        <Skeleton ready={false} rows={3} />
        <EmptyInvite
          headline="아직 메시지가 없습니다"
          detail={GALLERY_TEXT_FIXTURE}
          actions={
            <Button type="button" variant="default">
              첫 메시지 쓰기
            </Button>
          }
        />
      </section>

      <OverlayExamples />
      <DialogComponentsGallery />

      <section className="flex flex-col gap-3 border-b border-line py-6">
        <h2 className="text-title font-medium text-ink">press · motion · elevation</h2>
        <p className="text-meta text-ink-muted">
          이 캡처는 prefers-reduced-motion: reduce다. ADR-0179 D9가 사다리 4단을
          끄므로 아래 칸은 정지 상태다.
        </p>
        <div className="flex flex-wrap gap-4">
          {MOTION_VOCABULARY.map((name) =>
            name === "press" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <Button type="button" variant="secondary" data-gallery-preview="active">
                  눌림
                </Button>
              </figure>
            ) : name === "press-instant-fill" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <button
                  type="button"
                  data-testid="press-instant-fill-swatch"
                  className="rounded-sm border border-line-strong px-3 py-2 text-meta text-ink hover:bg-surface-hover press-instant-fill"
                >
                  {name}
                </button>
              </figure>
            ) : name === "scrim-press" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <button
                  type="button"
                  className="rounded-sm border border-line-strong px-3 py-2 text-meta text-ink scrim-press"
                >
                  {name}
                </button>
              </figure>
            ) : name === "row-wash" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <button
                  type="button"
                  className="row-wash px-4 py-3 text-left text-meta text-ink focus-visible:focus-ring"
                >
                  {name}
                </button>
              </figure>
            ) : name === "plugin-marketplace-row" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <button
                  type="button"
                  className="plugin-marketplace-row row-wash px-3 py-2 text-left text-meta text-ink"
                >
                  {name}
                </button>
              </figure>
            ) : name === "channel-head" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <div className="channel-head">
                  <Button type="button" variant="ghost" className="head-control">
                    {name}
                  </Button>
                </div>
              </figure>
            ) : name === "head-name-button" ? (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <div className="channel-head">
                  <div className="channel-head-main flex items-center">
                    <button
                      type="button"
                      className="head-name-button min-w-0 truncate rounded-sm text-ink press focus-visible:focus-ring"
                    >
                      {name}
                    </button>
                  </div>
                </div>
              </figure>
            ) : (
              <figure key={name} className="flex min-w-action-sm flex-col gap-2">
                <figcaption className="text-meta text-ink-muted">{name}</figcaption>
                <div
                  className={cn(
                    "rounded-md border border-line bg-surface-raised p-4 text-meta",
                    !MOTION_EXIT.has(name) && name
                  )}
                >
                  {name}
                </div>
              </figure>
            )
          )}
        </div>
      </section>

      <UnderlineTabsGallery />
      <AdminComponentsGallery />
      <NewPartsGallery />
      <TalkAndInboxGallery />
      <CalendarGallery />

      <FloatingSurfaceGallery />

      <section className="flex flex-col gap-3 py-6">
        <h2 className="text-title font-medium text-ink">NOTES</h2>
        <ul className="flex max-w-pane-lg list-disc flex-col gap-1 pl-6 text-body text-ink-muted">
          <li>Card, Input, Select는 hover·active·busy 시각 상태가 없다.</li>
          <li>SidebarRow는 disabled·busy가 없다. unread 배지는 busy가 아니다.</li>
          <li>
            DialogPortal·PopoverPortal은 목적지 칸이다. 포털 자체는 상자가 없다.
          </li>
          <li>
            스크림은 갤러리 대역이다. 모달을 끄면 프리미티브는 스크림을 그리지
            않는다.
          </li>
        </ul>
      </section>
    </div>
  );
}

export function Gallery() {
  const session = useMemo(() => gallerySession(), []);
  return (
    <QueryClientProvider client={galleryQuery}>
      <SessionProvider value={session}>
        <OpenMemberProfileContext.Provider value={() => undefined}>
          <GalleryBody />
        </OpenMemberProfileContext.Provider>
      </SessionProvider>
    </QueryClientProvider>
  );
}

type GalleryTabId = "overview" | "agents" | "models" | "external" | "memory" | "personal";

function UnderlineTabsGallery() {
  const formatMessage = useFormatMessage();
  const [selectedId, setSelectedId] = useState<GalleryTabId>("overview");

  const baseItems: readonly UnderlineTabItem<GalleryTabId>[] = [
    { id: "overview", to: "#gallery-tab-overview", label: formatMessage("common.galleryTabs.tabOverview") },
    { id: "agents", to: "#gallery-tab-agents", label: formatMessage("common.galleryTabs.tabAgents") },
    { id: "models", to: "#gallery-tab-models", label: formatMessage("common.galleryTabs.tabModels") },
    { id: "external", to: "#gallery-tab-external", label: formatMessage("common.galleryTabs.tabExternal") },
    { id: "memory", to: "#gallery-tab-memory", label: formatMessage("common.galleryTabs.tabMemory") },
  ];
  const attentionItems: readonly UnderlineTabItem<GalleryTabId>[] = baseItems.map((item) =>
    item.id === "models" ? { ...item, attention: true } : item
  );
  const trailingItem: UnderlineTabItem<GalleryTabId> = {
    id: "personal",
    to: "#gallery-tab-personal",
    label: formatMessage("common.galleryTabs.tabPersonal"),
    Icon: User,
  };
  const navLabel = formatMessage("common.galleryTabs.navLabel");

  const handleSelect = (id: GalleryTabId, event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    setSelectedId(id);
  };
  const preventNav = (_id: GalleryTabId, event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
  };

  return (
    <section
      className="flex flex-col gap-4 border-b border-line py-6"
      data-testid="underline-tabs-gallery"
    >
      <h2 className="text-title font-medium text-ink">
        {formatMessage("common.galleryTabs.heading")}
      </h2>

      <Export name="UnderlineTabs">
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <span className="text-meta text-ink-muted">
              {formatMessage("common.galleryTabs.selected")}
            </span>
            <UnderlineTabs
              label={navLabel}
              items={baseItems}
              trailing={trailingItem}
              activeId={selectedId}
              onSelect={handleSelect}
              testId="gallery-underline-tabs-selected"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-meta text-ink-muted">
              {formatMessage("common.galleryTabs.hovered")}
            </span>
            <StampPreview preview="hover" selector='[data-underline-tab="agents"]'>
              <UnderlineTabs
                label={navLabel}
                items={baseItems}
                trailing={trailingItem}
                activeId="overview"
                onSelect={preventNav}
                testId="gallery-underline-tabs-hovered"
              />
            </StampPreview>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-meta text-ink-muted">
              {formatMessage("common.galleryTabs.attention")}
            </span>
            <UnderlineTabs
              label={navLabel}
              items={attentionItems}
              trailing={trailingItem}
              activeId="overview"
              onSelect={preventNav}
              testId="gallery-underline-tabs-attention"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-meta text-ink-muted">
              {formatMessage("common.galleryTabs.trailing")}
            </span>
            <UnderlineTabs
              label={navLabel}
              items={baseItems}
              trailing={trailingItem}
              activeId="personal"
              onSelect={preventNav}
              testId="gallery-underline-tabs-trailing"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-meta text-ink-muted">
              {formatMessage("common.galleryTabs.narrow580")}
            </span>
            <div className="gallery-tab-frame-580 border border-line bg-surface">
              <UnderlineTabs
                label={navLabel}
                items={attentionItems}
                trailing={trailingItem}
                activeId="overview"
                onSelect={preventNav}
                testId="gallery-underline-tabs-580"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-meta text-ink-muted">
              {formatMessage("common.galleryTabs.narrow320")}
            </span>
            <div className="gallery-tab-frame-320 border border-line bg-surface">
              <UnderlineTabs
                label={navLabel}
                items={attentionItems}
                trailing={trailingItem}
                activeId="overview"
                onSelect={preventNav}
                testId="gallery-underline-tabs-320"
              />
            </div>
          </div>
        </div>
      </Export>
    </section>
  );
}

function AdminComponentsGallery() {
  const formatMessage = useFormatMessage();

  return (
    <section
      className="flex flex-col gap-4 border-b border-line py-6"
      data-testid="admin-components-gallery"
    >
      <h2 className="text-title font-medium text-ink">
        {formatMessage("common.galleryAdmin.heading")}
      </h2>

      <div className="flex flex-col gap-4 rounded-xl bg-ground p-admin-body">
        <div className="flex flex-col gap-2">
          <span className="text-meta text-ink-muted">
            {formatMessage("common.galleryAdmin.cardHeadLabel")}
          </span>
          <Export name="CardHead">
            <div className="grid gap-4 md:grid-cols-2">
              <Card className="flex flex-col gap-admin-card-gap p-card">
                <CardHead
                  icon={<Bot aria-hidden="true" />}
                  title={formatMessage("common.galleryAdmin.cardHeadSampleTitle")}
                  count={formatMessage("common.galleryAdmin.cardHeadCount")}
                  trailing={
                    <Button type="button" size="sm" variant="ghost">
                      {formatMessage("common.galleryAdmin.cardHeadAction")}
                      <ChevronRight aria-hidden="true" />
                    </Button>
                  }
                  testId="gallery-card-head-button"
                />
              </Card>
              <Card className="flex flex-col gap-admin-card-gap p-card">
                <CardHead
                  icon={<KeyRound aria-hidden="true" />}
                  title={formatMessage("common.galleryTabs.tabModels")}
                  trailing={<PermissionIndicator scope="operator" />}
                  testId="gallery-card-head-permission"
                />
              </Card>
            </div>
          </Export>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-meta text-ink-muted">
            {formatMessage("common.galleryAdmin.statusChipLabel")}
          </span>
          <Export name="StatusChip">
            <Card className="flex flex-wrap items-center gap-2 p-card" data-testid="gallery-status-chips">
              <StatusChip tone="ok" testId="gallery-status-chip-ok">
                {formatMessage("common.galleryAdmin.toneOk")}
              </StatusChip>
              <StatusChip tone="warn" testId="gallery-status-chip-warn">
                {formatMessage("common.galleryAdmin.toneWarn")}
              </StatusChip>
              <StatusChip tone="neutral" testId="gallery-status-chip-neutral">
                {formatMessage("common.galleryAdmin.toneNeutral")}
              </StatusChip>
              <StatusChip tone="agent" testId="gallery-status-chip-agent">
                {formatMessage("common.galleryAdmin.toneAgent")}
              </StatusChip>
              <StatusChip tone="danger" testId="gallery-status-chip-danger">
                {formatMessage("common.galleryAdmin.toneDanger")}
              </StatusChip>
            </Card>
          </Export>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-meta text-ink-muted">
            {formatMessage("common.galleryAdmin.noticeBandLabel")}
          </span>
          <Card className="flex flex-col gap-admin-card-gap p-card" data-testid="gallery-notice-bands">
            <InlineBanner
              variant="band"
              tone="warn"
              message={formatMessage("common.galleryAdmin.noticeWarnMessage")}
              detail={formatMessage("common.galleryAdmin.noticeWarnDetail")}
              actionLabel={formatMessage("common.galleryAdmin.noticeWarnAction")}
              onAction={() => undefined}
              testId="gallery-notice-band-warn"
            />
            <InlineBanner
              variant="band"
              tone="neutral"
              message={formatMessage("common.galleryAdmin.noticeNeutralMessage")}
              detail={formatMessage("common.galleryAdmin.noticeNeutralDetail")}
              actionLabel={formatMessage("common.galleryAdmin.noticeNeutralAction")}
              onAction={() => undefined}
              testId="gallery-notice-band-neutral"
            />
          </Card>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-meta text-ink-muted">
            {formatMessage("common.galleryAdmin.permissionLabel")}
          </span>
          <Export name="PermissionIndicator">
            <Card className="flex flex-wrap items-center gap-4 p-card" data-testid="gallery-permissions">
              <PermissionIndicator scope="operator" testId="gallery-permission-operator" />
              <PermissionIndicator scope="workspaceAdmin" testId="gallery-permission-workspace-admin" />
            </Card>
          </Export>
        </div>
      </div>
    </section>
  );
}

/** v0.1.49에 들어온 부품과 막대의 뜻 (#8126, 장부는 components.md 「판마다 들어온 부품과 값」). 낱말은 제품 사전 그대로다. */
function NewPartsGallery() {
  const t = useFormatMessage();
  const agentsHeadingId = "gallery-new-parts-agents";
  const agents = [listSampleMember(LIST_SAMPLE.agent, "agent")];

  return (
    <section className="flex flex-col gap-4 border-b border-line py-6" data-testid="new-parts-gallery">
      <h2 className="text-title font-medium text-ink">
        {t("common.galleryAdmin.newPartsHeading")}
      </h2>
      <div className="grid gap-4 rounded-xl bg-ground p-admin-body md:grid-cols-2">
        <Card className="flex flex-col gap-3 p-card">
          <div className="flex flex-wrap items-center gap-3">
            <NeedsReply testId="gallery-needs-reply" />
            <Export name="StateWord">
              <div className="flex flex-wrap items-center gap-3">
                <StateWord tone="ok">{t("common.galleryAdmin.toneOk")}</StateWord>
                <StateWord tone="warn">{t("common.galleryAdmin.toneWarn")}</StateWord>
                <StateWord tone="bad">{t("common.galleryAdmin.toneDanger")}</StateWord>
                <StateWord tone="mute">{t("common.galleryAdmin.toneNeutral")}</StateWord>
              </div>
            </Export>
          </div>
          <div className="flex flex-col gap-2" data-testid="gallery-progress-bars">
            <progress className="progress-bar" data-tone="ink" value={90} max={100} aria-hidden="true" />
            <progress className="progress-bar" data-tone="neutral" value={72} max={100} aria-hidden="true" />
            <progress className="progress-bar" data-tone="ok" value={54} max={100} aria-hidden="true" />
            <progress className="progress-bar" data-tone="warn" value={36} max={100} aria-hidden="true" />
            <progress className="progress-bar" data-tone="danger" value={18} max={100} aria-hidden="true" />
          </div>
        </Card>
        <Card className="flex flex-col gap-3 p-card">
          <ol className="flex flex-col gap-3" aria-label={t("aiHub.hermes.stepsLabel")}>
            <SetupStep
              index={1}
              done
              title={t("aiHub.hermes.stepLogin")}
              doneLabel={t("aiHub.hermes.stepDone")}
              testId="gallery-setup-step-done"
            />
            <SetupStep
              index={2}
              done={false}
              state="now"
              title={t("aiHub.hermes.stepModel")}
              doneLabel={t("aiHub.hermes.stepDone")}
              testId="gallery-setup-step-now"
            />
            <SetupStep
              index={3}
              done={false}
              state="later"
              title={t("aiHub.hermes.stepTalk")}
              doneLabel={t("aiHub.hermes.stepDone")}
              testId="gallery-setup-step-later"
            />
          </ol>
        </Card>
        <Card className="flex flex-col gap-3 p-card">
          <h3 id={agentsHeadingId} className="text-body font-semibold text-ink">
            {t("aiHub.hero.answeringTitle")}
          </h3>
          <AgentNameLinks agents={agents} labelledBy={agentsHeadingId} testId="gallery-agent-name-links" />
          <Fold summary={t("hostedAgents.wizard.valueOnly")} testId="gallery-fold">
            <p className="text-meta text-ink-muted">{t("hostedAgents.wizard.secretNote")}</p>
          </Fold>
        </Card>
        <Card className="p-card">
          <LoadFailed
            message={t("app.load.failed")}
            retryLabel={t("app.load.retry")}
            onRetry={() => undefined}
          />
        </Card>
        <Card className="p-card">
          <Export name="QrCode">
            <QrCode payload="oort" label={t("settings.invite.qrLabel")} testId="gallery-qr-code" />
          </Export>
        </Card>
      </div>
    </section>
  );
}

/**
 * 창 부품 견본 (#7486, 모달 재디자인 M2 · M4).
 * 보기(닫기 X · 왼쪽 위험 입구) · 입력(취소 초점 · X 0개) · 짧은 확인(여백 24 · 위험 확정) ·
 * 긴 몸(스크롤 가장자리 선) 네 장면을 공용 부품 여섯 개로 그린다.
 */
function DialogComponentsGallery() {
  const t = useFormatMessage();
  return (
    <section
      className="flex flex-col gap-4 border-b border-line py-6"
      data-testid="dialog-components-gallery"
    >
      <h2 className="text-title font-medium text-ink">
        {t("common.dialogGallery.heading")}
      </h2>
      <div className="grid gap-6 md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2" data-testid="gallery-dialog-view">
          <span className="text-meta text-ink-muted">
            {t("common.dialogGallery.viewLabel")}
          </span>
          <Dialog open modal={false}>
            <OverlayCell className="w-full p-4">
              {(host) => (
                <>
                  <div
                    data-gallery-replica="DialogOverlay"
                    className="absolute inset-0 bg-scrim scrim-blur layer-overlay-scrim"
                  />
                  <DialogContent
                    container={host}
                    className="relative left-auto top-auto mx-auto translate-x-0"
                    onOpenAutoFocus={preventAutoFocus}
                  >
                    <DialogHeader
                      data-gallery-export="DialogHeader"
                      icon={<Terminal aria-hidden="true" />}
                      title={t("common.dialogGallery.viewTitle")}
                      chip={<StatusChip tone="neutral">{t("auth.devAccessKind.card")}</StatusChip>}
                      description={t("common.dialogGallery.viewDescription")}
                      showClose
                    />
                    <DialogBody data-gallery-export="DialogBody">
                      <DialogFacts
                        data-gallery-export="DialogFacts"
                        items={[
                          {
                            icon: <Terminal aria-hidden="true" />,
                            label: t("settings.devAccess.fieldTool"),
                            value: t("common.dialogGallery.factToolClaude"),
                          },
                          {
                            icon: <Hash aria-hidden="true" />,
                            label: t("workItems.field.channel"),
                            value: t("common.dialogGallery.factAllChannels"),
                          },
                          {
                            icon: <Clock aria-hidden="true" />,
                            label: t("settings.devAccess.factLastUsed"),
                            value: t("common.dialogGallery.factHoursAgo"),
                          },
                          {
                            icon: <CalendarClock aria-hidden="true" />,
                            label: t("settings.devAccess.fieldExpiry"),
                            value: t("auth.devAccessExpiry.daysAway", { days: 27 }),
                          },
                        ]}
                      />
                      <DialogGroup
                        data-gallery-export="DialogGroup"
                        title={t("teamAi.helper.rolesHeading")}
                        summary={t("common.dialogScope.summary", { available: 3, blocked: 1 })}
                        after={
                          <div className="flex min-w-0 flex-col gap-1 px-1 text-meta">
                            <p className="flex min-w-0 items-start gap-1 text-warn">
                              <Lock aria-hidden="true" className="mt-1 size-3 shrink-0" />
                              <span className="min-w-0 break-keep">
                                {t("common.dialogGallery.blockedReason")}
                              </span>
                            </p>
                            <p className="flex min-w-0 items-start gap-1 text-ink-muted">
                              <Minus aria-hidden="true" className="mt-1 size-3 shrink-0" />
                              <span className="min-w-0 break-keep">
                                {t("common.dialogScope.unselected", {
                                  items: t("common.dialogGallery.unselectedSample"),
                                })}
                              </span>
                            </p>
                          </div>
                        }
                      >
                        <div className="flex min-w-0 flex-col gap-2 p-3">
                          <span className="flex items-center gap-1 text-meta font-semibold text-ink-muted">
                            <Eye aria-hidden="true" className="size-3 text-icon" />
                            {t("timeline.workRecord.kindRead")}
                          </span>
                          <div className="flex min-w-0 flex-wrap gap-2">
                            <span className="inline-flex min-h-control-sm items-center gap-1 rounded-md bg-muted-soft px-2 text-label font-medium text-ink">
                              <MessageSquare aria-hidden="true" className="size-4 shrink-0 text-icon" />
                              {t("common.dialogScope.readChannels")}
                            </span>
                            <span className="inline-flex min-h-control-sm items-center gap-1 rounded-md bg-muted-soft px-2 text-label font-medium text-ink">
                              <Search aria-hidden="true" className="size-4 shrink-0 text-icon" />
                              {t("sidebar.tab.search")}
                            </span>
                          </div>
                        </div>
                        <div className="flex min-w-0 flex-col gap-2 p-3">
                          <span className="flex items-center gap-1 text-meta font-semibold text-ink-muted">
                            <Pencil aria-hidden="true" className="size-3 text-icon" />
                            {t("common.dialogGroup.write")}
                          </span>
                          <div className="flex min-w-0 flex-wrap gap-2">
                            <span className="inline-flex min-h-control-sm items-center gap-1 rounded-md bg-muted-soft px-2 text-label font-medium text-ink">
                              <Send aria-hidden="true" className="size-4 shrink-0 text-icon" />
                              {t("chat.composer.send")}
                            </span>
                            <span className="inline-flex min-h-control-sm items-center gap-1 rounded-md bg-warn-soft px-2 text-label font-medium text-warn">
                              <Lock aria-hidden="true" className="size-4 shrink-0 text-warn" />
                              {t("common.dialogScope.react")}
                            </span>
                          </div>
                        </div>
                      </DialogGroup>
                    </DialogBody>
                    <DialogFooter
                      data-gallery-export="DialogFooter"
                      dangerEntry={{
                        label: t("common.dialogGallery.viewDeleteAction"),
                        onClick: () => undefined,
                      }}
                    />
                  </DialogContent>
                </>
              )}
            </OverlayCell>
          </Dialog>
        </div>

        <div className="flex min-w-0 flex-col gap-2" data-testid="gallery-dialog-input">
          <span className="text-meta text-ink-muted">
            {t("common.dialogGallery.inputLabel")}
          </span>
          <Dialog open modal={false}>
            <OverlayCell className="w-full p-4">
              {(host) => (
                <>
                  <div
                    data-gallery-replica="DialogOverlay"
                    className="absolute inset-0 bg-scrim scrim-blur layer-overlay-scrim"
                  />
                  <DialogContent
                    container={host}
                    className="relative left-auto top-auto mx-auto translate-x-0"
                    onOpenAutoFocus={preventAutoFocus}
                  >
                    <DialogHeader
                      icon={<Hash aria-hidden="true" />}
                      title={t("channels.create.title")}
                      description={t("channels.create.description")}
                    />
                    <DialogBody>
                      <div className="flex min-w-0 flex-col gap-1">
                        <label
                          htmlFor="gallery-dialog-channel-name"
                          className="text-meta font-medium text-ink-muted"
                        >
                          {t("channels.create.nameLabel")}
                        </label>
                        <Input
                          id="gallery-dialog-channel-name"
                          readOnly
                          value={t("channels.nameRule.placeholder")}
                        />
                      </div>
                      <DialogGroup title={t("channels.create.visibilityLabel")}>
                        <div className="flex items-center justify-between gap-2 px-3 py-2 text-label text-ink">
                          <span>{t("channels.create.public")}</span>
                        </div>
                        <div className="flex items-center justify-between gap-2 px-3 py-2 text-label text-ink-muted">
                          <span>{t("channels.create.private")}</span>
                        </div>
                      </DialogGroup>
                    </DialogBody>
                    <DialogFooter
                      cancelLabel={t("common.action.cancel")}
                      onCancel={() => undefined}
                      primaryLabel={t("channels.create.title")}
                      onPrimary={() => undefined}
                    />
                  </DialogContent>
                </>
              )}
            </OverlayCell>
          </Dialog>
        </div>

        <div className="flex min-w-0 flex-col gap-2" data-testid="gallery-dialog-confirm">
          <span className="text-meta text-ink-muted">
            {t("common.dialogGallery.confirmLabel")}
          </span>
          <Dialog open modal={false}>
            <OverlayCell className="w-full p-4">
              {(host) => (
                <>
                  <div
                    data-gallery-replica="DialogOverlay"
                    className="absolute inset-0 bg-scrim scrim-blur layer-overlay-scrim"
                  />
                  <DialogContent
                    container={host}
                    role="alertdialog"
                    className="relative left-auto top-auto mx-auto translate-x-0"
                    onOpenAutoFocus={preventAutoFocus}
                  >
                    <DialogHeader
                      icon={<User aria-hidden="true" />}
                      title={t("directory.lifecycle.removeTitle", {
                        name: galleryMember().displayName,
                      })}
                      description={t("directory.lifecycle.removeLeaves")}
                    />
                    <DialogFooter
                      cancelLabel={t("directory.lifecycle.cancel")}
                      onCancel={() => undefined}
                      primaryLabel={t("directory.lifecycle.removeAction")}
                      primaryTone="destructive"
                      onPrimary={() => undefined}
                    />
                  </DialogContent>
                </>
              )}
            </OverlayCell>
          </Dialog>
        </div>

        <div className="flex min-w-0 flex-col gap-2" data-testid="gallery-dialog-scroll">
          <span className="text-meta text-ink-muted">
            {t("common.dialogGallery.scrollLabel")}
          </span>
          <Dialog open modal={false}>
            <OverlayCell className="w-full p-4">
              {(host) => (
                <>
                  <div
                    data-gallery-replica="DialogOverlay"
                    className="absolute inset-0 bg-scrim scrim-blur layer-overlay-scrim"
                  />
                  <DialogContent
                    container={host}
                    className="gallery-dialog-scroll-panel relative left-auto top-auto mx-auto translate-x-0"
                    onOpenAutoFocus={preventAutoFocus}
                  >
                    <DialogHeader
                      icon={<Bot aria-hidden="true" />}
                      iconTone="agent"
                      title={t("common.dialogGallery.scrollTitle")}
                      description={t("common.dialogGallery.scrollDescription")}
                    />
                    <DialogBody>
                      <DialogFacts
                        items={[
                          {
                            icon: <User aria-hidden="true" />,
                            label: t("memoryGrantsAdmin.field.owner"),
                            value: t("memoryGrantsAdmin.value.noOwner"),
                            muted: true,
                            chip: (
                              <StatusChip tone="warn">{t("memoryGrants.kind.pending")}</StatusChip>
                            ),
                          },
                          {
                            icon: <Globe aria-hidden="true" />,
                            label: t("memoryGrantsAdmin.field.destination"),
                            value: t("memoryGrants.place.externalConnection"),
                          },
                          {
                            icon: <KeyRound aria-hidden="true" />,
                            label: t("memoryGrantsAdmin.field.model"),
                            value: t("memoryGrants.license.externalRuntime"),
                          },
                          {
                            icon: <Users aria-hidden="true" />,
                            label: t("memoryGrantsAdmin.field.callableBy"),
                            value: t("memoryGrants.callable.teammates"),
                          },
                        ]}
                      />
                      <DialogGroup title={t("common.dialogGroup.whenEnabled")}>
                        <DialogNote data-gallery-export="DialogNote" kind="send">
                          <span>{t("common.dialogGroup.sends")}</span>
                          <div className="flex min-w-0 flex-wrap gap-2">
                            <span className="inline-flex min-h-control-sm items-center rounded-md bg-muted-soft px-2 text-label font-medium text-ink">
                              {t("common.dialogScope.memoryItems")}
                            </span>
                            <span className="inline-flex min-h-control-sm items-center rounded-md bg-muted-soft px-2 text-label font-medium text-ink">
                              {t("timeline.card.summary")}
                            </span>
                            <span className="inline-flex min-h-control-sm items-center rounded-md bg-muted-soft px-2 text-label font-medium text-ink">
                              {t("common.dialogScope.memoryEvidence")}
                            </span>
                          </div>
                        </DialogNote>
                        <DialogNote kind="unknown">
                          {t("memoryGrantsAdmin.confirm.outsideUnconfirmed")}
                        </DialogNote>
                        <DialogNote kind="wait">
                          {t("memoryGrantsAdmin.confirm.outsideOperatorOff")}
                        </DialogNote>
                        <DialogNote kind="scope">
                          {t("memoryGrantsAdmin.confirm.outsideOwnerOnly")}
                        </DialogNote>
                        <DialogNote kind="scope">
                          {t("common.dialogGallery.longBodyHint")}
                        </DialogNote>
                      </DialogGroup>
                    </DialogBody>
                    <DialogFooter
                      footnote={t("memoryGrantsAdmin.confirm.offFooter")}
                      footnoteIcon={<Power aria-hidden="true" />}
                      cancelLabel={t("common.action.cancel")}
                      onCancel={() => undefined}
                      primaryLabel={t("memoryGrantsAdmin.confirm.submit")}
                      onPrimary={() => undefined}
                    />
                  </DialogContent>
                </>
              )}
            </OverlayCell>
          </Dialog>
        </div>
      </div>
    </section>
  );
}
