import type { LocaleService } from "../../i18n/context";
import type { Message } from "../../lib/api";
import { directionParticle, takesFinalForm } from "../../lib/koreanParticle";
import { record, str } from "../../lib/wire";
import { modelLabel } from "../settings/cohostedModels";
import { isAgentAuthored, type AuthorKind } from "./serverResultAuthor";

// =============================================================================
// 다른 모델이나 다른 회사가 답한 글의 한 줄 (#8099, ADR-0135 증보 KR6). `props.model_swap`은 서버가 적은 사실이고, 웹과 폰이 이 한 문장을
// 같이 말한다.
//
// - 모르는 `reason`이 와도 줄은 선다: 바뀐 것을 말없이 넘기지 않는다.
// - 모델이 같고 회사만 바뀌었으면 회사로 말한다. 「Opus 대신 Opus」라고 하지 않는다.
// - 키의 사정(거절 · 크레딧)은 말하지 않는다. 팀원이 보는 글이다.
// =============================================================================

const MAX = 80;
// eslint-disable-next-line no-control-regex -- 제어 문자와 방향 덮어쓰기를 지운다.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const text = (source: unknown, key: string): string | null =>
  str(source, key)?.replace(UNSAFE, " ").trim().slice(0, MAX) || null;

/** 「Claude Opus 5.6」은 「Opus 5.6」으로, 「Anthropic (Claude)」는 「Anthropic」으로 짧게. */
const shortModel = (label: string) => label.replace(/^Claude (?=\S)/, "");
const shortCompany = (label: string) => label.replace(/\s*\([^)]*\)\s*$/, "") || label;

/** 숫자로 끝나는 이름(「5.6」)은 숫자를 읽은 소리로 고른다: 육 · 칠은 받침이 있고 이 · 오는 없다. */
function final(name: string): "final" | "other" {
  const digit = /(\d)\D?$/.exec(name)?.[1];
  const closed = digit === undefined ? takesFinalForm(name) : "013678".includes(digit);
  return closed ? "final" : "other";
}

export function modelSwapText(
  formatMessage: LocaleService["formatMessage"],
  message: Pick<Message, "props" | "state">,
  authorKind: AuthorKind
): string | null {
  const swap = record(message.props?.["model_swap"]);
  if (swap === null || message.state === "deleted" || !isAgentAuthored(authorKind)) return null;
  const name = (side: "asked" | "answered") => {
    const id = text(swap, side);
    const label = text(swap, `${side}_label`) ?? (id && modelLabel(id));
    return label && shortModel(label);
  };
  const answered = name("answered");
  if (answered === null) return null;
  const asked = name("asked");
  const answeredJosa = final(answered);
  if (asked === null || asked === answered) {
    const company = text(swap, "answered_company");
    if (asked !== null && company === null) return formatMessage("timeline.modelSwap.elsewhere");
    if (company === null || company === text(swap, "asked_company")) return formatMessage("timeline.modelSwap.answered", { answered, answeredJosa });
    const to = shortCompany(company);
    return formatMessage("timeline.modelSwap.company", { company: to, josa: to === "Anthropic" || directionParticle(to).length > 1 ? "euro" : "other" });
  }
  const reason = text(swap, "reason");
  return formatMessage("timeline.modelSwap.instead", {
    why: reason === "model_busy" ? "busy" : reason === "model_gone" ? "gone" : "other",
    asked,
    askedJosa: final(asked),
    answered,
    answeredJosa,
  });
}
