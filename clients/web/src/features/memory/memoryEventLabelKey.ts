// #7174: the web half of core's `memoryEventLabel` (browser.ts) — the same branches, answering a
// dictionary key instead of a Korean sentence. `memoryCopyKo.test.ts` keeps the two in step.

const PLAIN_EVENTS = new Set(["created", "confirmed", "edited", "merged", "superseded", "retired", "served", "withheld"]);

/**
 * The dictionary key of a ledger event's name: core's `memoryEventLabel`, one key per answer. The same
 * `action` means different things by `detail`; an unknown combination folds into one plain sentence.
 */
export function memoryEventLabelKey(action: string, detail?: Record<string, unknown>) {
  const text = (key: string) => (typeof detail?.[key] === "string" ? detail[key] : undefined);
  if (action === "merged" && text("absorbed") !== undefined) return "memory.event.absorbed" as const;
  if (action === "superseded" && text("reason") === "contradiction") return "memory.event.contradicted" as const;
  if (action === "retired") {
    const reason = text("reason");
    if (reason === "decayed") return "memory.event.decayed" as const;
    if (reason === "source_deleted") return "memory.event.sourceDeleted" as const;
    if (reason === "source_edited") return "memory.event.sourceEdited" as const;
  }
  if (action === "reverted") {
    const what = text("what");
    if (what === "merged") return "memory.event.revertedMerge" as const;
    if (what === "superseded") return "memory.event.revertedClose" as const;
    if (what === "decayed") return "memory.event.revertedDecay" as const;
    return "memory.event.reverted" as const;
  }
  if (PLAIN_EVENTS.has(action)) {
    return `memory.event.${action as "created" | "confirmed" | "edited" | "merged" | "superseded" | "retired" | "served" | "withheld"}` as const;
  }
  return "memory.event.other" as const;
}
