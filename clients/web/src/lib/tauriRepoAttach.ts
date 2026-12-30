// Attaching a repository on this Mac (#8080, ADR-0190 D3-l to D3-q): the web half of `src-tauri/src/repo_attach/`. A part of the
// shell bridge (`tauri.ts`) that is loaded with the screens that need it. Its words are pinned on both sides to
// `src-tauri/tests/fixtures/repo_attach.json`.
//
// No request here can name a program, an argument, a variable or an address: the shell refuses what it does not know.

import type { DevTool } from "@momo/core/features/auth/devAccess";
import { invoke, isMacDesktop } from "./tauri";

/** The tools the app attaches. A row of another tool may stand in the list: a person can attach one in a terminal. */
export const ATTACH_TOOLS = ["claude_code", "codex"] as const satisfies readonly DevTool[];
export type AttachTool = (typeof ATTACH_TOOLS)[number];

/** Why nothing was made or run. */
export const ATTACH_BLOCKS = [
  "no_tool", "move_app", "reopen_app", "no_claude", "server",
  "folder_is_home", "folder_outside_home", "folder_name", "folder_undated", "folder_unusable",
  "list_unreadable", "other_project", "other_account", "old_entry", "notes_unwritable",
] as const;
export type AttachBlock = (typeof ATTACH_BLOCKS)[number];

/** Where a tool has to be opened to use the connection. */
export const ATTACH_REACHES = ["repository", "below", "plain", "worktree"] as const;
export type AttachReach = (typeof ATTACH_REACHES)[number];

export const ATTACH_OUTCOMES = [
  "attached", "tool_failed", "not_attached", "detached", "not_detached", "needs_value", "blocked", "busy", "unknown",
] as const;
export type AttachOutcome = (typeof ATTACH_OUTCOMES)[number];

export const ATTACH_STEPS = ["attach", "add", "detach", "remove"] as const;
export interface AttachStep {
  step: (typeof ATTACH_STEPS)[number];
  state: "running" | "done" | "failed";
  /** The command as it runs, with only the programs' paths cut down to their names. */
  line: string;
}

/** One attached folder. Every account's on this Mac: the screen shows the ones of the person who is signed in. */
export interface AttachedRow {
  folder: string;
  tool: DevTool;
  server: string;
  workspaceId: string;
  memberId: string;
  projectId: string;
  connectionId: string;
  attachedAtMs: number;
  state: "on" | "ended" | "changed" | "missing";
}

export type PreparedAttach =
  | { outcome: "ready"; prepared: string; reach: AttachReach; rows: AttachedRow[] }
  | { outcome: "blocked"; reason: AttachBlock };

/** Failed, with its value still in the shell: 「다시」 needs no password. */
export interface WaitingAttach {
  prepared: string;
  tool: AttachTool;
  folder: string;
  projectId: string;
  workspaceId: string;
  memberId: string;
  connectionId: string;
}

/** A connection to end with the session of the person it belongs to. */
export interface AttachLeftover {
  workspaceId: string;
  memberId: string;
  connectionId: string;
}

/** Whether a tool has the entry that starts this app's `oort`. */
export type AttachEntry = "none" | "here" | "elsewhere";

export interface AttachedList {
  /** Where this app's `oort` is, for the lines a person puts into Codex. */
  oort: string | null;
  /** Why this app cannot attach at all. `no_tool`: this build carries no `oort`. */
  blocked: AttachBlock | null;
  /** False: what is attached is not known, which is not the same as nothing. */
  readable: boolean;
  rows: AttachedRow[];
  changing: string[];
  claude: AttachEntry;
  codex: AttachEntry;
  waiting: WaitingAttach[];
  leftovers: AttachLeftover[];
}

export interface AttachAnswer {
  outcome: AttachOutcome;
  reason?: AttachBlock;
  /** The exit code of the command it ended at. */
  exit?: number;
  /** `tool_failed`: what the person can type, because Claude Code may have an `oort` of its own. */
  byHand?: string;
  list?: AttachedList;
}

/** `null`: not the macOS app, or it did not answer. What it said is not logged: a refusal may quote what it refused. */
async function ask<T>(command: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isMacDesktop()) return null;
  try {
    return await invoke<T>(command, args);
  } catch {
    console.warn(`[momo] ${command} failed`);
    return null;
  }
}

export const listAttached = () => ask<AttachedList>("repo_attach_list");

export const prepareAttach = (request: { tool: AttachTool; folder: string; projectId: string }) =>
  ask<PreparedAttach>("repo_attach_prepare", { request });

/** The value goes over once, and the shell keeps it in memory only. */
export const holdAttachValue = async (request: { prepared: string; connectionId: string; workspaceId: string; memberId: string; value: string }) =>
  (await ask<boolean>("repo_attach_hold", { request })) === true;

/** 「붙이기」 and 「다시」. */
export async function runAttach(prepared: string, onStep: (step: AttachStep) => void): Promise<AttachAnswer | null> {
  if (!isMacDesktop()) return null;
  const { Channel } = await import("@tauri-apps/api/core");
  const steps = new Channel<AttachStep>();
  steps.onmessage = onStep;
  return ask<AttachAnswer>("repo_attach_run", { request: { prepared }, onStep: steps });
}

/** 「떼기」. */
export const detachRow = (connectionId: string) => ask<AttachAnswer>("repo_attach_detach", { request: { connectionId } });

/** The pane was closed: what runs is ended, and the value stays for 「다시」. */
export const stopAttach = () => ask<null>("repo_attach_stop");

/** The lines for Codex were copied and their window closed. */
export const codexLinesPlaced = () => ask<boolean>("repo_attach_codex_placed");

export const listAttachLeftovers = async () => (await ask<AttachLeftover[]>("repo_attach_leftovers")) ?? [];

/** This one is over on the server. */
export const attachLeftoverEnded = (connectionId: string) => ask<boolean>("repo_attach_ended", { request: { connectionId } });
