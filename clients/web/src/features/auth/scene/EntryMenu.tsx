import { useRef } from "react";
import { Ellipsis } from "lucide-react";
import { RuntimeBadge } from "@/app/RuntimeBadge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/**
 * 머리 줄 끝의 ⋯ (#8155). 처음 설치한 사람의 길과 판 번호는 늘 보일 글이 아니라 찾을 때만 보이면 된다. 접속이 안 될 때
 * 「어느 판이에요?」에 답할 자리이므로 로그인 걸음에서도 열 수 있다(`RuntimeBadge`).
 */
export function EntryMenu({
  onFirstInstall,
  onFirstInstallShown,
  disabled,
}: {
  onFirstInstall: () => void;
  /** 메뉴가 닫힌 뒤. 초점을 ⋯로 돌려놓는 대신 새로 선 안내로 옮긴다. */
  onFirstInstallShown: () => void;
  disabled?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const picked = useRef(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          label={formatMessage("auth.entry.more")}
          tooltip={false}
          disabled={disabled}
          // 머리 줄은 창을 끄는 자리다. 눌림이 창 끌기로 새지 않게 멈춘다(언어 칩 · 뒤로와 같다).
          onPointerDown={(event) => event.stopPropagation()}
          data-testid="connect-more"
        >
          <Ellipsis aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        data-testid="connect-more-menu"
        onCloseAutoFocus={(event) => {
          if (!picked.current) return;
          picked.current = false;
          event.preventDefault();
          onFirstInstallShown();
        }}
      >
        <DropdownMenuItem
          onSelect={() => {
            picked.current = true;
            onFirstInstall();
          }}
          data-testid="connect-self-host-toggle">
          {formatMessage("auth.entry.firstInstall")}
        </DropdownMenuItem>
        <DropdownMenuLabel>
          <RuntimeBadge />
        </DropdownMenuLabel>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
