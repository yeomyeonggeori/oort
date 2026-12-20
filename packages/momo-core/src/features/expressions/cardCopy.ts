import type { PlainMessageKey } from "../../i18n/keys";
import type { ExpressionFailureCode } from "./types";

/** ADR-0218 §7 G3.8 generation and assembly codes. The server mirror stays in expression-failure-copy.json. */
const EXPRESSION_FAILURE_KEYS = {
  generation_failed: "expressions.failure.generationFailed",
  assembly_source_invalid: "expressions.failure.assemblySourceInvalid",
  assembly_source_too_large: "expressions.failure.assemblySourceTooLarge",
  assembly_output_too_large: "expressions.failure.assemblyOutputTooLarge",
  assembly_timeout: "expressions.failure.assemblyTimeout",
  assembly_busy: "expressions.failure.assemblyBusy",
} as const satisfies Record<ExpressionFailureCode, PlainMessageKey>;

/** A code from the wire is a key only when this client knows its failure sentence. */
export function expressionFailureKey(code: unknown): PlainMessageKey | null {
  return typeof code === "string" && Object.hasOwn(EXPRESSION_FAILURE_KEYS, code)
    ? EXPRESSION_FAILURE_KEYS[code as keyof typeof EXPRESSION_FAILURE_KEYS]
    : null;
}
