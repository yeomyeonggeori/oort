import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AnimatePresence, usePresence, useReducedMotion } from "motion/react";
import type { RosterMember } from "@momo/core/lib/api";
import { JUST_COMPOSED_WINDOW_MS } from "@momo/core/features/chat/composerKeys";
import { askTarget } from "@momo/core/features/quickAsk/model";
import { useSession } from "@/app/session";
import { OPEN_NEW_DM_SHORTCUT, OPEN_QUICK_SWITCHER_SHORTCUT, OPEN_SETTINGS_SHORTCUT } from "@/app/keyboardShortcuts";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useCreateChannelOpen } from "@/features/channels/useCreateChannel";
import { useAddChannelMemberOpen } from "@/features/channels/useAddChannelMember";
import { useChannelBrowseOpen } from "@/features/channels/useChannelBrowse";
import { useAgentProfileOpen } from "@/features/routing/useAgentProfile";
import { useAddWorkspaceOpen } from "@/features/workspace/useAddWorkspace";
import { useNewDmOpen, useOpenNewDm } from "@/features/directory/useNewDm";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { useChosenAskAgent } from "@/features/quickAsk/askAgentStore";
import { Avatar } from "@/features/timeline/MessageRow";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { Dialog, DialogOverlay, DialogPortal } from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { MODAL_CONTENT_MOTION } from "@/design/motion";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { PaletteDraft } from "./QuickSwitcherPalette";
import { quickSwitcherPart } from "./quickSwitcherPart";

// =============================================================================
// ⌘K 「찾거나 시키기」의 문 (#8125). 셸에 늘 있는 것은 이것뿐이다: 여닫는 단축키, 다이얼로그의 틀, 캐럿이 돌아갈 곳, 그리고 속을
// 받는 동안의 입력칸. 목록 · 명령 · 시키기는 `QuickSwitcherPalette.tsx`가 들고 처음 필요할 때 받는다(#8029 예산).
//
// 속이 늦게 와도 친 글자를 잃지 않는다: 문이 같은 자리에 같은 입력칸을 먼저 세우고, 속이 오면 글자와 캐럿을 넘긴다. 한글을
// 조합하는 중이면 조합이 끝난 뒤에 넘긴다(입력칸을 바꾸면 조합 중인 글자가 사라진다).
// =============================================================================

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

/** 속을 받는 동안의 입력칸. 모양과 자리는 속의 입력칸과 같다. ↵는 아직 아무것도 고르거나 보내지 않는다. */
function WaitingInput({
  label,
  agent,
  draftRef,
  onComposing,
  failed,
}: {
  label: string;
  agent: RosterMember | null;
  draftRef: MutableRefObject<PaletteDraft>;
  onComposing: (composing: boolean) => void;
  failed: { busy: boolean } | null;
}) {
  const formatMessage = useFormatMessage();
  const [text, setText] = useState(draftRef.current.text);
  const note = (input: HTMLInputElement) => {
    draftRef.current = {
      text: input.value,
      selection: [input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length],
    };
  };
  return (
    <>
      <div className="flex items-center gap-3 border-b border-line px-4" data-testid="quick-switcher-waiting">
        {agent !== null && (
          <span className="shrink-0">
            <Avatar member={agent} />
          </span>
        )}
        <Input
          type="text"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label={label}
          aria-busy={failed === null || failed.busy}
          placeholder={label}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            note(event.target);
          }}
          onSelect={(event) => note(event.currentTarget)}
          onCompositionStart={() => onComposing(true)}
          onCompositionEnd={(event) => {
            note(event.currentTarget);
            onComposing(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          data-testid="quick-switcher-input"
          // 속의 입력칸과 같은 모양: 그릇은 칸 자체라 테두리와 링을 걷는다.
          className="h-auto min-w-0 flex-1 rounded-none border-0 px-0 py-4 text-title focus-visible:outline-none"
        />
      </div>
      {failed === null ? (
        <Skeleton ready={false} rows={5} className="p-4" />
      ) : (
        <InlineBanner
          message={formatMessage("app.load.failed")}
          actionLabel={formatMessage("app.load.retry")}
          onAction={() => void quickSwitcherPart.retry()}
          testId="quick-switcher-load-failed"
        />
      )}
    </>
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
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const location = useLocation();
  const { directory, isPending: rosterPending } = useDirectory(workspaceId);
  const [chosenAgent] = useChosenAskAgent(workspaceId, session.member.id);
  const target = askTarget(directory.members, session.member.id, chosenAgent);
  const label = formatMessage(
    target.kind === "none" && !rosterPending ? "sidebar.action.searchAndNavigate" : "quickAsk.box.label"
  );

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

  // ---- 속 ---------------------------------------------------------------------
  const part = useSyncExternalStore(quickSwitcherPart.subscribe, quickSwitcherPart.getState, quickSwitcherPart.getState);
  useEffect(() => {
    if (open) quickSwitcherPart.need();
  }, [open]);
  const draftRef = useRef<PaletteDraft>({ text: "", selection: null });
  // 열 때마다 속은 새로 선다. 물러나는 도중에 다시 열어도 앞의 답이 남지 않게 차례를 센다.
  const visitRef = useRef(0);
  const wasOpenRef = useRef(false);
  if (open && !wasOpenRef.current) visitRef.current += 1;
  wasOpenRef.current = open;
  // 조합이 끝난 바로 뒤에는 넘기지 않는다: WebKit은 그 직후 한글을 확정한 Enter를 한 번 더 보내고, 그 Enter가 새 입력칸에
  // 닿으면 고른 줄을 실행한다.
  const [composing, setComposing] = useState(false);
  const settleRef = useRef(0);
  const onComposing = (now: boolean) => {
    window.clearTimeout(settleRef.current);
    if (now) setComposing(true);
    else settleRef.current = window.setTimeout(() => setComposing(false), JUST_COMPOSED_WINDOW_MS);
  };
  useEffect(() => {
    if (open) return;
    window.clearTimeout(settleRef.current);
    setComposing(false);
  }, [open]);

  return (
    <AnimatePresence>
      {open ? (
        <PaletteLayer label={label} onOpenChange={onOpenChange}>
          {part.Part !== null && !composing ? (
            <part.Part
              key={visitRef.current}
              onOpenChange={onOpenChange}
              label={label}
              restoreRef={restoreRef}
              draftRef={draftRef}
              actionsResponse={actionsResponse}
              sidebarList={sidebarList}
            />
          ) : (
            <WaitingInput
              label={label}
              agent={target.kind === "ready" ? target.agent : null}
              draftRef={draftRef}
              onComposing={onComposing}
              failed={part.status === "failed" ? { busy: part.busy } : null}
            />
          )}
        </PaletteLayer>
      ) : null}
    </AnimatePresence>
  );
}
