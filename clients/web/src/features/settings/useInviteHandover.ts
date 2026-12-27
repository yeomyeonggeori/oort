import { useState } from "react";
import { resolveServerBaseUrl } from "@momo/core/features/settings/api";
import { inviteShare, type InviteShare, type IssuedInvite } from "@momo/core/features/settings/inviteShare";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 건넬 글과 그 글을 복사한 결과. 단추가 카드 안에 서도 창의 바닥 줄에 서도 결과는 한 벌이다. */
export interface InviteHandover {
  share: InviteShare;
  copied: boolean;
  /** 클립보드가 막혔다. 글을 그대로 세워 손으로 옮기게 한다. */
  failed: boolean;
  copy: () => void;
}

export function useInviteHandover(issued: IssuedInvite, workspaceName: string): InviteHandover {
  const formatMessage = useFormatMessage();
  const share = inviteShare({ workspaceName, appBaseUrl: resolveServerBaseUrl(), issued }, formatMessage);
  const { copied, copy } = useClipboardCopy(share.text);
  const [failed, setFailed] = useState(false);
  return {
    share,
    copied,
    failed,
    copy: () => {
      setFailed(false);
      void copy().then((ok) => setFailed(!ok));
    },
  };
}
