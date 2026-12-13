import { useRef, useState, type ReactElement } from "react";
import { Copy, DoorOpen, LogIn, LogOut, SlidersHorizontal } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/design/ui/context-menu";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 레일 타일의 메뉴 (ADR-0227 D7 · 시안 5 K1 ~ K3 · #7173).
//
// 낱말 셋을 섞지 않는다(D7): 「{name}에서 로그아웃」은 이 기기에서 그 계정만 빼고 묻지 않고 바로 하며,
// 「워크스페이스 나가기」는 멤버십을 끝내므로 확인 창을 거친다. 「다시 로그인 필요」 타일에는 토큰이 없어
// 주소 · 설정 · 나가기가 설 수 없다 — 「다시 로그인」과 「{name}에서 로그아웃」 둘만 선다.
//
// 그릇은 사이드바 행 메뉴와 같은 `design/ui/context-menu`다. 부르는 길: 오른쪽 누르기 · 길게 누르기(Radix
// 트리거가 터치 길게 누르기를 연다) · 메뉴 키 / Shift+F10(아래 `summonTileMenu`가 타일 위에 `contextmenu`를
// 합성한다, `workspaceTileActions.ts`). 트리거는 `asChild`로 타일 자신이라 감싸는 상자가 늘지 않는다(자리 이동 0px). 판은 포털이고
// Radix의 충돌 처리(`collisionPadding`)가 좁은 창 안에 둔다.
// =============================================================================

/** 메뉴를 받는 쪽(셸). 지금 타일이 아닌 칸에는 설정 · 나가기가 오지 않는다(`current`). */
export interface WorkspaceTileMenuActions {
  copyAddress(slot: number): Promise<boolean>;
  openSettings(slot: number): void;
  signOut(slot: number): void;
  leave(slot: number, name: string): void;
  reauth(slot: number, name: string): void;
}

export function WorkspaceTileMenu({
  children,
  slot,
  name,
  current,
  reauth,
  actions,
  onAnnounce,
  focusTile,
}: {
  /** 타일 자신(단추 또는 하나뿐인 타일의 span). */
  children: ReactElement;
  slot: number;
  /** 상태 꼬리 없는 워크스페이스 이름. */
  name: string;
  current: boolean;
  reauth: boolean;
  /** 없으면 메뉴 없이 타일만 그린다. */
  actions?: WorkspaceTileMenuActions;
  onAnnounce: (text: string) => void;
  /** 메뉴가 닫힌 뒤 초점이 갈 자리(타일, 사라졌으면 이웃). */
  focusTile?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(false);
  // 다른 화면 · 확인 창으로 넘기는 항목(설정 · 나가기 · 다시 로그인)은 초점을 그쪽에 맡긴다. 그 밖의 닫힘(Esc · 복사 ·
  // 로그아웃)은 타일로, 타일이 사라졌으면 이웃 타일로 돌아간다.
  const handedOff = useRef(false);
  useEscapeLayer(open, () => setOpen(false));
  if (!actions) return children;
  const handOff = (run: () => void) => () => {
    handedOff.current = true;
    run();
  };

  return (
    <ContextMenu
      open={open}
      onOpenChange={(next) => {
        if (next) handedOff.current = false;
        setOpen(next);
      }}
      modal={false}
    >
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent
        aria-label={formatMessage("workspace.rail.menuLabel", { name })}
        data-testid={`workspace-tile-menu-${slot}`}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!handedOff.current) focusTile?.();
        }}
      >
        {reauth ? (
          <ContextMenuItem
            data-testid="workspace-tile-menu-reauth"
            onSelect={handOff(() => actions.reauth(slot, name))}
          >
            <LogIn className="size-4" aria-hidden="true" />
            {formatMessage("workspace.switch.reauthAction")}
          </ContextMenuItem>
        ) : (
          <>
            <ContextMenuItem
              data-testid="workspace-tile-menu-copy"
              onSelect={() => {
                void actions.copyAddress(slot).then((ok) =>
                  onAnnounce(
                    ok
                      ? formatMessage("workspace.rail.addressCopied", { name })
                      : formatMessage("workspace.serverAddress.copyFailed")
                  )
                );
              }}
            >
              <Copy className="size-4" aria-hidden="true" />
              {formatMessage("workspace.serverAddress.copyName")}
            </ContextMenuItem>
            {current && (
              <ContextMenuItem
                data-testid="workspace-tile-menu-settings"
                onSelect={handOff(() => actions.openSettings(slot))}
              >
                <SlidersHorizontal className="size-4" aria-hidden="true" />
                {formatMessage("workspace.menu.settings")}
              </ContextMenuItem>
            )}
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem
          data-testid="workspace-tile-menu-sign-out"
          onSelect={() => actions.signOut(slot)}
        >
          <LogOut className="size-4" aria-hidden="true" />
          {formatMessage("workspace.rail.signOutOf", { name })}
        </ContextMenuItem>
        {!reauth && current && (
          <ContextMenuItem
            tone="danger"
            data-testid="workspace-tile-menu-leave"
            onSelect={handOff(() => actions.leave(slot, name))}
          >
            <DoorOpen className="size-4" aria-hidden="true" />
            {formatMessage("workspace.menu.leave")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
