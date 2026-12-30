import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import {
  ArrowDownToLine,
  Bell,
  Bot,
  Calendar,
  Check,
  ChevronRight,
  Flag,
  Folder,
  GitBranch,
  Globe,
  Hash,
  Headphones,
  Image,
  Inbox,
  KeyRound,
  Languages,
  ListChecks,
  Loader2,
  Lock,
  MessageSquare,
  Mic,
  Monitor,
  Palette,
  Paperclip,
  Pencil,
  Plug,
  QrCode,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Smartphone,
  Smile,
  Sparkles,
  SquareTerminal,
  UserPlus,
  Users,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  RELEASE_NOTES_SETTINGS_PAGE,
  type ReleaseNote,
} from "@momo/core/features/releaseNotes/model";
import { RELEASE_NOTES } from "@momo/core/features/releaseNotes/notes";
import { applyKeyboardModality } from "@/design/focusModality";
import { Button } from "@/design/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/design/ui/popover";
import { APP_ICON_LOOK } from "@/features/appIcon/appIconLook";
import { useAppIcons } from "@/features/appIcon/appIconStore";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useAppLocale } from "@/i18n/localeContext";
import {
  cardChanges,
  type CardChange,
  type CardChangeIcon,
  cardStopLine,
  pillGlyph,
  pillTooltip,
  pillWord,
  pillWorthShowing,
  RAIL_CARD_GAP,
  railCardBottomPadding,
  progressPercent,
  type UpdateState,
} from "./model";
import {
  checkForUpdate,
  installUpdate,
  noteUpdateCardClosed,
  relaunchIntoUpdate,
  updateCardDismissed,
  useRestartCut,
  useUpdateState,
} from "./store";
import { Tooltip } from "@/design/ui/tooltip";
import type { LocaleService } from "@momo/core/i18n";

// =============================================================================
// 「업데이트」 단추 + 진행 카드 (owner 결재 2026-10-16, Cursor 방식 · 자리와 모양은 #8126 물음 ③ C, owner 2026-12-26).
//
// 새 버전이 있는 동안만 프로필 **바로 위**에 서는 단추 하나다. 점·배너·X는 없다: 업데이트가
// 있으면 단추가 있고, 없으면 없다. 펼친 사이드바에서는 「찾거나 시키기」 칸과 같은 폭의 한 줄(`placement="row"`),
// 접힘(⌘B)에서는 레일의 내 얼굴 위 44 × 36에 그림 하나(`placement="rail"`)다. 어느 쪽도 내 이름과 얼굴의 자리를 쓰지 않는다.
// 받는 동안에는 단추의 면이 왼쪽부터 받은 만큼 차오르고 퍼센트가 선다. 둘은 동시에 마운트되지 않는다. 브라우저 탭에서는
// 업데이트 상태가 생기지 않아(`startUpdateWatch` 는 데스크탑 전용) 아무것도 그리지 않는다.
//
// 누르면: 새 버전이면 받기를 시작하고, 어떤 상태든 단추 위쪽에 카드가 열린다. 카드는 하나다(확정 시안 A 「창 하나로」, #8126):
// 머리(앱 아이콘 · 새 버전 · 한 줄)와 바뀐 점은 받는 중부터 다시 시작까지 그대로 서 있고, 아래 두 단추의 글과 색만 바뀐다. 오른쪽 단추가
// 「받는 중 42%」로 차오르다가 다 받으면 같은 자리에서 「다시 시작」이 된다. 앱이 스스로 다시 시작하지 않는다(#8115, owner 2026-12-22).
// 이 맥에서 로컬 작업이 돌면 머리의 한 줄이 지금 누를 때 무엇이 멈추는지로 바뀐다(#5661, 판정은 코어 `localWork.ts`). 실패하면 이유와
// 「다시 확인」. 「나중에」 뒤에는 단추만 남고, 누르면 같은 카드가 열린다.
//
// 설명은 공용 툴팁이 눈에, 단추의 이름(「업데이트. <설명>」)이 낭독에 말한다. 카드가 열리면 툴팁은 물러난다.
// 차오르는 면은 `<progress>` 의 value/max 속성이라 인라인 스타일이 필요 없다.
// =============================================================================

function cardTitle(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string {
  switch (state.kind) {
    case "available":
    case "installing":
    case "installed":
      return formatMessage("settings.updates.cardTitleAvailable", { version: state.update.version });
    case "failed":
      return formatMessage("settings.updates.cardTitleFailed");
    case "checking":
      return formatMessage("settings.updates.cardTitleChecking");
    case "current":
      return formatMessage("settings.updates.cardTitleCurrent");
    default:
      return formatMessage("settings.updates.label");
  }
}

function cardSubline(
  state: UpdateState,
  formatMessage: LocaleService["formatMessage"]
): string | null {
  switch (state.kind) {
    case "available":
    case "installing":
    case "installed":
      return formatMessage("settings.updates.cardDraftStays");
    case "failed":
      return formatMessage(state.messageKey);
    default:
      return null;
  }
}

/** 받는 중에서 다시 시작으로 넘어가도 머리의 글이 그대로라, 눈으로 단추를 보지 않는 사람에게는 이 줄이 말한다. 퍼센트마다 읽지 않게 수는 뺀다. */
function cardSpoken(state: UpdateState, formatMessage: LocaleService["formatMessage"]): string | null {
  if (state.kind === "installing") return formatMessage("settings.updates.tooltipInstallingUnknown");
  if (state.kind === "installed") return formatMessage("settings.updates.tooltipInstalled");
  return null;
}

/** 레일 카드의 아래 여백을 지금 화면에서 잰다(순수 판정은 `model.ts` `railCardBottomPadding`). */
function readRailCardBottomPadding(pill: HTMLElement | null): number {
  if (typeof window === "undefined" || pill === null) return RAIL_CARD_GAP;
  const composers = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-shell]"), (el) => el.getBoundingClientRect());
  return railCardBottomPadding(pill.getBoundingClientRect().right, window.innerHeight, composers);
}

/** 카드 머리의 그림: 이 맥에서 고른 앱 아이콘(#8158). 아직 모르거나 맥이 아니면 처음 아이콘이다. 카드가 설 때만 셸에 묻는다. */
function CardAppIcon() {
  const { worn, made } = useAppIcons();
  const chosen = worn === null ? null : APP_ICON_LOOK[worn]?.tile ?? made.find(({ id }) => id === worn)?.picture;
  return <img src={chosen ?? APP_ICON_LOOK.night!.tile} alt="" draggable={false} className="update-app" data-testid="update-card-app-icon" />;
}

/** 피드가 고른 그림(`CARD_CHANGE_ICONS`)과 그 부품. 이름이 하나라도 빠지면 타입이 막는다. */
const CHANGE_ICON: Record<CardChangeIcon, LucideIcon> = {
  bell: Bell,
  bot: Bot,
  calendar: Calendar,
  flag: Flag,
  folder: Folder,
  "git-branch": GitBranch,
  globe: Globe,
  hash: Hash,
  headphones: Headphones,
  image: Image,
  inbox: Inbox,
  "key-round": KeyRound,
  languages: Languages,
  "list-checks": ListChecks,
  lock: Lock,
  "message-square": MessageSquare,
  mic: Mic,
  monitor: Monitor,
  palette: Palette,
  paperclip: Paperclip,
  pencil: Pencil,
  plug: Plug,
  "qr-code": QrCode,
  search: Search,
  settings: Settings,
  "shield-check": ShieldCheck,
  smartphone: Smartphone,
  smile: Smile,
  "square-terminal": SquareTerminal,
  "user-plus": UserPlus,
  users: Users,
  zap: Zap,
};

/** 단추의 그림. 크기를 모르는 받는 중에는 차오를 면도 퍼센트도 없어 도는 표시가 상태를 말한다. */
function PillIcon({ state }: { state: UpdateState }) {
  const glyph = pillGlyph(state);
  if (glyph === "progress") return <Loader2 aria-hidden="true" className="spinner-busy" data-pill-glyph={glyph} />;
  if (glyph === "restart") return <RefreshCw aria-hidden="true" data-pill-glyph={glyph} />;
  return <ArrowDownToLine aria-hidden="true" data-pill-glyph={glyph} />;
}

/** 방금까지 기다리던 단추가 「다시 시작」으로 바뀐 뒤, 이만큼 안의 누름은 앞 단추를 누른 것으로 치고 버린다(밀리초). */
const RESTART_SETTLE = 400;

/**
 * 단추의 글. 상태마다 글이 바뀌어도 폭과 높이가 그대로이게, 같은 단추에 설 다른 긴 글을 보이지 않게 함께 세운다(`tokens.css` `update-fit`).
 */
function Fit({ text, longest }: { text: string; longest: string }) {
  return (
    <span className="update-fit" data-longest={longest}>
      <span data-numeric>{text}</span>
    </span>
  );
}

/**
 * 카드의 바뀐 점(#6083): 그림 한 칸과 한 줄 제목, 그 아래 「전체 보기」. 그림은 피드가 고른 것이고, 없으면 새로 생긴 것은 반짝임, 고친 것은 체크다.
 * 세 줄을 넘지 않고, 줄이 없으면 이 묶음 자체를 그리지 않는다(부르는 쪽). 자리가 모자라면 목록만 밀린다.
 */
function CardChanges({
  items,
  onSeeAll,
  formatMessage,
}: {
  items: readonly CardChange[];
  onSeeAll: (() => void) | null;
  formatMessage: LocaleService["formatMessage"];
}) {
  return (
    <>
      <ul className="update-news" data-testid="update-card-changes">
        {items.map((item) => {
          const Icon = item.icon !== null ? CHANGE_ICON[item.icon] : item.kind === "fix" ? Check : Sparkles;
          return (
            <li key={item.id} data-change-kind={item.kind}>
              <Icon aria-hidden="true" />
              <span className="break-keep">{item.text}</span>
            </li>
          );
        })}
      </ul>
      {onSeeAll && (
        <Button size="sm" variant="ghost" className="update-all text-ink-muted hover:bg-transparent hover:text-ink" onClick={onSeeAll} data-testid="update-card-see-all">
          {formatMessage("settings.updates.cardSeeAll")}
          <ChevronRight aria-hidden="true" />
        </Button>
      )}
    </>
  );
}

/** 「전체 보기」는 카드를 닫고 설정의 업데이트 소식으로 간다(경로는 객체로: 한 줄 문자열은 직접 문구 장부가 문장으로 센다). */
function RoutedCardChanges({
  close,
  ...rest
}: { close: () => void } & Omit<Parameters<typeof CardChanges>[0], "onSeeAll">) {
  const navigate = useNavigate();
  const onSeeAll = () => {
    close();
    navigate({ pathname: "/settings", search: `?section=${RELEASE_NOTES_SETTINGS_PAGE}` });
  };
  return <CardChanges {...rest} onSeeAll={onSeeAll} />;
}

/**
 * 카드 안에서 Tab은 카드가 직접 옮긴다(#5708): 틀(초점은 여기서 시작) → 첫 단추 → … → 마지막 단추 → 첫 단추, Shift+Tab은 거꾸로(틀에서는
 * 마지막 단추). 기다리는 단추(「받는 중」)에는 서지 않는다: 초점이 머무는 사이에 그 자리가 「다시 시작」으로 바뀐다(#8126). WebKit 기본 설정은 Tab이 단추에 서지 않아(맥 「키보드 탐색」 꺼짐) 브라우저 순서에 맡기면 초점이 `body`로 나가 카드가 닫힌다.
 */
function moveCardFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab" || event.ctrlKey || event.metaKey) return;
  const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled, [aria-disabled="true"])'));
  if (stops.length === 0) return;
  event.preventDefault();
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const step = event.shiftKey ? -1 : 1;
  const next = at === -1 ? (event.shiftKey ? stops.length - 1 : 0) : (at + step + stops.length) % stops.length;
  // Radix 초점 범위(`FocusScope`, 끝에서 도는 규칙)도 같은 키를 읽고 끝 단추에서 스스로 옮긴다. 같은 자리로 가지만 우리가 먼저 옮기면
  // 그 뒤 범위가 옮긴 자리를 끝으로 읽고 한 번 더 옮겨 버린다 — 그 처리가 끝난 뒤에 옮긴다.
  queueMicrotask(() => stops[next]?.focus());
}

export function UpdateButton({
  placement = "row",
  notes = RELEASE_NOTES,
}: {
  placement?: "row" | "rail";
  /** 카드의 바뀐 점이 읽는 소식(앱에 묶인 소식 파일). 시험 · 캡처가 바꿔 넣는다. */
  notes?: readonly ReleaseNote[];
}) {
  const state = useUpdateState();
  const formatMessage = useFormatMessage();
  const messageLocale = useAppLocale()?.service.messageLocale ?? "en-US";
  const inRouter = useInRouterContext();
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  // 다시 시작할지 묻는 카드가 열려 있는 동안만 이 맥의 작업을 읽는다.
  const cut = useRestartCut(open && state.kind === "installed");
  // 사람이 누르지 않았는데 열린 카드인가(#5661 H2). 그 카드는 초점을 가져가지 않는다: 받기가 끝나는
  // 순간 입력창에서 글을 쓰던 사람의 다음 Space·Enter가 카드 단추(「지금 다시 시작」)를 누르게 된다. 알약을 눌러 연 카드만 초점이 들어간다.
  const autoOpened = useRef(false);
  // 저절로 열린 카드가 뜰 때 초점이 있던 곳(쓰던 입력창). 「나중에」를 누르면 그리로 돌아간다.
  const focusBefore = useRef<HTMLElement | null>(null);
  // 카드 바깥을 눌러(또는 초점을 바깥으로 옮겨) 닫았나(수리 2회차 H1). 그렇게 닫힌 카드는 초점을 알약으로 되돌리지 않는다: 사람은
  // 누른 곳(입력창)으로 갔고, 알약에 남은 초점은 다음 Enter·Space 두 번을 묻지 않는 「지금 다시 시작」으로 바꾼다. Esc로 닫을 때만 연 곳으로.
  const closedFromOutside = useRef(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const goRef = useRef<HTMLButtonElement>(null);
  // 열린 카드에서 「받는 중」이 「다시 시작」으로 바뀐 때(#8126).
  const readyAt = useRef(0);
  const cutId = useId();
  const textId = useId();
  const actionsId = useId();
  const rail = placement === "rail";
  // 접힌 레일의 카드는 입력창 독 위에 선다. 초안이 자라 독이 커지면 그 자리에서 다시 잰다(수리 3회차 M2 — 다음 그리기를 기다리지 않음).
  const [, remeasure] = useState(0);
  useEffect(() => {
    if (!rail || !open || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => remeasure((n) => n + 1));
    for (const dock of document.querySelectorAll("[data-composer-shell]")) observer.observe(dock);
    return () => observer.disconnect();
  }, [rail, open]);
  // 설치가 끝나면 카드를 열어 다시 시작할지 묻는다. 어디서 시작했든(설정 화면 포함) 펼침·접힘 가운데 마운트된 쪽이 연다.
  // 사람이 닫은 뒤에는 새로 마운트된 알약(목록 열 접기·펴기, 설정 화면)이 다시 열지 않는다(수리 2회차).
  useEffect(() => {
    if (state.kind === "installed" && !openRef.current && !updateCardDismissed()) {
      autoOpened.current = true;
      setOpen(true);
    }
  }, [state.kind]);

  // 같은 단추가 그 자리에서 「다시 시작」이 된다(#8126). 받는 중에 누르던 손과 초점이 그대로 다시 시작이 되지 않게, 그 단추에 있던 초점은 카드 틀로
  // 옮기고(다시 시작 단추는 첫 초점을 받지 않는다, #5661 H1) 바뀐 때를 적어 둔다.
  useLayoutEffect(() => {
    if (state.kind !== "installed" || !openRef.current) return;
    readyAt.current = Date.now();
    if (goRef.current !== null && document.activeElement === goRef.current) cardRef.current?.focus({ preventScroll: true });
  }, [state.kind]);

  const stopLine = state.kind === "installed" && cut !== null ? cardStopLine(cut, formatMessage) : null;
  const subline = stopLine ?? cardSubline(state, formatMessage);
  const spoken = cardSpoken(state, formatMessage);

  // 카드가 열려 있는 동안은 상태가 확인 중·최신·확인 실패로 바뀌어도 단추를 유지한다.
  // 「다시 확인」을 누른 사람이 결과를 보기 전에 줄이 사라지면 아무 일도 없었던 것처럼 읽힌다.
  if (!pillWorthShowing(state) && !open) return null;

  const tooltip = pillTooltip(state, formatMessage);
  const label = tooltip
    ? formatMessage("settings.updates.labelWithDescription", { description: tooltip })
    : formatMessage("settings.updates.label");
  const percent =
    state.kind === "installing" ? progressPercent(state.downloaded, state.total) : null;
  const amount = percent === null ? null : formatMessage("settings.updates.pillPercent", { percent });
  const changes = cardChanges(notes, state, messageLocale, formatMessage);

  const onPill = (event: MouseEvent<HTMLButtonElement>) => {
    autoOpened.current = false;
    // 키보드(Enter·Space)로 눌렀으면 표지를 올려 틀의 초점 고리가 서게 한다(#5708): Enter·Space는 표지를 올리지 않아 `pointer`인 채면 링이 걷힌다.
    // 마우스로 누르면 `detail`이 1 이상이라 표지가 그대로(`pointer`) 링이 뜨지 않는다.
    if (event.detail === 0) applyKeyboardModality(document);
    setOpen(true);
    if (state.kind === "available") void installUpdate();
  };
  // 닫는 길은 넷(「나중에」 · 「전체 보기」 · Esc · 바깥 누름)이고 뜻은 하나다: 다시 마운트돼도 저절로 열지 않는다(수리 2회차).
  const onClose = () => {
    setOpen(false);
    noteUpdateCardClosed();
  };

  const installed = state.kind === "installed";
  const [close, later] = [formatMessage("common.action.close"), formatMessage("settings.updates.later")];
  // 오른쪽 단추 하나가 모든 상태를 산다. 누를 것이 없는 동안(`press: null`)은 기다리는 단추다.
  const go = (() => {
    switch (state.kind) {
      case "available":
        return { id: "update-card-install", text: formatMessage("settings.updates.downloadNow"), press: () => void installUpdate() };
      case "installing":
        return {
          id: "update-card-wait",
          text: percent === null ? formatMessage("settings.updates.progressUnknown") : formatMessage("settings.updates.cardDownloading", { percent }),
          press: null,
        };
      case "installed":
        return { id: "update-card-now", text: formatMessage("settings.updates.restartLabel"), press: () => void relaunchIntoUpdate() };
      case "failed":
      case "checking":
      case "current":
        return { id: "update-card-recheck", text: formatMessage("common.action.checkAgain"), press: () => void checkForUpdate() };
      default:
        return null;
    }
  })();
  const onGo = () => {
    if (installed && Date.now() - readyAt.current < RESTART_SETTLE) return;
    go?.press?.();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) noteUpdateCardClosed();
      }}
      modal={false}
    >
      <PopoverAnchor virtualRef={buttonRef} />
      <Tooltip
        label={open ? undefined : (tooltip ?? undefined)}
        side={rail ? "right" : "top"}
        maxWidth="reason"
        className={rail ? undefined : "mt-2 flex"}
      >
        <button
          ref={buttonRef}
          type="button"
          onClick={onPill}
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="update-pill"
          data-placement={placement}
          data-update-state={state.kind}
          className="update-entry band-surface hover:bg-surface press-instant-fill focus-visible:focus-ring"
        >
          {percent !== null && state.kind === "installing" && state.total !== null && (
            <progress className="update-fill" value={state.downloaded} max={state.total} aria-hidden="true" />
          )}
          {/* 접은 칸에는 하나만 선다: 그림, 받는 중이면 퍼센트. */}
          {(!rail || amount === null) && <PillIcon state={state} />}
          {!rail && <span data-testid="update-pill-word">{pillWord(state, formatMessage)}</span>}
          {amount !== null && (
            <span className="update-amount" data-numeric data-testid="update-pill-amount">
              {amount}
            </span>
          )}
        </button>
      </Tooltip>
      <PopoverContent
        side={rail ? "right" : "top"}
        align={rail ? "end" : "start"}
        sideOffset={rail ? 10 : 16}
        opener={buttonRef.current}
        // 다시 시작을 실행하는 단추는 어떤 길로 열려도 첫 초점을 받지 않는다(수리 3회차 H1): 알약으로 연 카드는 카드 틀에 초점을 두고
        // (단추는 Tab으로 가야 닿는다), 저절로 연 카드는 초점을 옮기지 않는다. 닫힐 때도 초점이 카드 밖 어딘가(입력창)에 있으면 알약으로
        // 끌어오지 않는다. 틀에 초점이 오면 낭독은 카드 이름 · 제목 · 부제 · 단추 이름을 읽는다(`aria-describedby`).
        onOpenAutoFocus={(event) => {
          closedFromOutside.current = false;
          focusBefore.current = autoOpened.current && document.activeElement instanceof HTMLElement ? document.activeElement : null;
          event.preventDefault();
          if (!autoOpened.current && event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
        }}
        onInteractOutside={() => {
          closedFromOutside.current = true;
        }}
        onCloseAutoFocus={(event) => {
          const back = focusBefore.current;
          if (
            closedFromOutside.current ||
            (autoOpened.current && document.activeElement && document.activeElement !== document.body)
          )
            event.preventDefault();
          else if (back !== null && back !== document.body && back.isConnected) {
            event.preventDefault();
            back.focus();
          }
        }}
        // 접힌 레일: 카드는 입력창 위쪽 끝보다 위에 선다(H2). 붙은 알약에서 떨어져도 끝까지 밀어 올린다.
        {...(rail ? { collisionPadding: { top: RAIL_CARD_GAP, bottom: readRailCardBottomPadding(buttonRef.current) }, sticky: "always" as const } : {})}

        onKeyDown={moveCardFocus}
        aria-label={formatMessage("settings.updates.appLabel")}
        aria-describedby={installed ? `${textId} ${actionsId}` : textId}
        ref={cardRef}
        data-testid="update-card"
        data-placement={placement}
        data-update-state={state.kind}
        className="update-card p-4 focus-visible:focus-ring"
      >
        <div className="update-head">
          <CardAppIcon />
          <div id={textId} className="min-w-0 flex-1" aria-live="polite">
            <p className="update-title break-keep text-ink" data-numeric data-testid="update-card-title">
              {cardTitle(state, formatMessage)}
            </p>
            {subline && (
              <p id={cutId} className="update-sub break-keep" data-warn={stopLine === null ? undefined : ""} data-testid="update-card-subline">
                {stopLine !== null && <SquareTerminal aria-hidden="true" />}
                {subline}
              </p>
            )}
            {spoken && <p className="sr-only">{spoken}</p>}
          </div>
        </div>

        {changes.length > 0 &&
          (inRouter ? (
            <RoutedCardChanges items={changes} close={onClose} formatMessage={formatMessage} />
          ) : (
            <CardChanges items={changes} onSeeAll={null} formatMessage={formatMessage} />
          ))}

        <div id={actionsId} className="update-acts">
          <Button size="sm" variant="secondary" onClick={onClose} data-testid="update-card-later">
            <Fit text={installed ? later : close} longest={installed ? close : later} />
          </Button>
          {go && (
            <Button
              ref={goRef}
              size="sm"
              className="update-go"
              busy={state.kind === "checking"}
              onClick={onGo}
              {...(go.press === null ? { "aria-disabled": true, "data-wait": "" } : {})}
              // 무엇이 멈추는지(머리의 한 줄)를 단추와 함께 읽힌다.
              aria-describedby={stopLine === null ? undefined : cutId}
              data-testid={go.id}
            >
              {(state.kind === "installing" || installed) && (
                // value 를 빼면 네이티브 불확정(indeterminate) 막대다: 길이를 모르는데 채워진 척하는 막대는 거짓이다. 다 받은 뒤에는 옅어지며 물러난다.
                <progress
                  className="update-fill"
                  {...(installed ? { value: 1, max: 1 } : percent !== null && state.total !== null ? { value: state.downloaded, max: state.total } : {})}
                  aria-hidden="true"
                  data-testid="update-card-progress"
                />
              )}
              <Fit text={go.text} longest={state.kind === "installing" || installed ? formatMessage("settings.updates.cardDownloading", { percent: 100 }) : go.text} />
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
