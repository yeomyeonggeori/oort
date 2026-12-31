import { Link } from "react-router-dom";
import type { Message } from "@momo/core/lib/api";
import { replyNotes } from "@momo/core/features/aiConsent/model";
import { useConsent } from "./useConsent";

export function ConsentNote({message, isAgent}: {message: Message; isAgent: boolean}) {
  const consent = useConsent();
  if (!consent?.view || consent.view.mode === "off" || consent.view.mode === "missing") return null;
  if (isAgent) {
    const count = message.props?.aiConsentOmittedCount;
    const note = replyNotes(consent.locale, typeof count === "number" ? count : undefined, message.props?.firstLocalReply === true);
    return note && <p className="text-meta text-ink-muted" data-numeric="">{note.lines.join(" ")}</p>;
  }
  const receipt = consent.id === message.authorMemberId && consent.receipts.get(message.id);
  return receipt ? (
    <Link to="/settings?section=aiConsent" className="press-instant-fill self-end rounded-sm text-meta text-ink-muted hover:underline focus-visible:focus-ring">
      {receipt}
    </Link>
  ) : null;
}
