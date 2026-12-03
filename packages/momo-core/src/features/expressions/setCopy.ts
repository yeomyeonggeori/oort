import type { PlainMessageKey } from "../../i18n/keys";
import type { ExpressionSetGrayCode, ExpressionSetSkipReason } from "./set";

// ADR-0218 §12 L7: a refused scene is closed. Its reason never suggests another attempt.
const GRAY_KEYS = {
  refused: "expressions.set.grayRefused",
  failed: "expressions.set.grayFailed",
  not_made: "expressions.set.grayNotMade",
  base_missing: "expressions.set.grayBaseMissing",
} as const satisfies Record<ExpressionSetGrayCode, PlainMessageKey>;

/** The line under a grey slot. Unknown codes use the generic failure reason. */
export function expressionSetGrayKey(code: string): PlainMessageKey {
  return Object.hasOwn(GRAY_KEYS, code) ? GRAY_KEYS[code as ExpressionSetGrayCode] : GRAY_KEYS.failed;
}

/** The line after a slot was left out of a registration. */
export function expressionSetSkipKey(reason: ExpressionSetSkipReason): PlainMessageKey {
  return reason === "quota" ? "expressions.set.skipQuota" : "expressions.set.skipNameTaken";
}
