import type { InviteCardPreview as Card } from "@momo/core/features/settings/inviteCard";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 서버가 카드에 거는 그림 그대로(`join_page/pictures/card*.jpg`). `card.jpg`는 `index.html`의 사이트 카드도 쓴다. */
const PICTURES = { ko: "/cards/card-ko.jpg", en: "/cards/card-en.jpg", any: "/cards/card.jpg" } as const;

/**
 * 링크를 받은 사람의 메신저가 그릴 카드(ADR-0243 D13). 내 이름 · 날짜 · 사람 수가 나가는 것을 보내기 전에 안다. 메신저의 카드라서 이 앱이
 * 어두워도 밝다.
 */
export function InviteCardPreview({ card, host }: { card: Card; host: string }) {
  const formatMessage = useFormatMessage();
  return (
    <figure
      aria-label={formatMessage("settings.invite.previewLabel")}
      className="min-w-pane-sm max-w-invite-card flex-1 overflow-hidden rounded-lg card-edge bg-surface text-ink shadow-sm scheme-light"
      data-testid="invite-card-preview"
      data-picture={card.picture}
    >
      <img src={PICTURES[card.picture]} alt="" width={1200} height={630} className="block h-auto w-full" />
      <figcaption className="flex min-w-0 flex-col break-keep px-4 py-3">
        <span className="break-words text-body font-semibold">{card.title}</span>
        <span className="break-words text-meta text-ink-muted">{card.description}</span>
        <span className="mt-1 truncate text-meta text-ink-muted">{host}</span>
      </figcaption>
    </figure>
  );
}
