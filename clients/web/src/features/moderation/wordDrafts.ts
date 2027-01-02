import { createContext } from "react";

// Session-owned, in memory only. Editing a sent message must never replace the regular draft.
export type WordDrafts = Map<string, { text: string; words?: readonly string[] }>;
export const WordDraftContext = createContext<WordDrafts | null>(null);
