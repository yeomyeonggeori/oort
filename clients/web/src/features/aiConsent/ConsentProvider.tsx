import { WordDraftContext, type WordDrafts } from "../moderation/wordDrafts";
import { useMemo, useState, type ReactNode } from "react";
import { ConsentContext } from "./useConsent";
import { useQueryClient } from "@tanstack/react-query";
import { consentApi, type ConsentRead, type Decision } from "@momo/core/features/aiConsent/api";
import { consentActions, deviceChoice, type Change } from "@momo/core/features/aiConsent/actions";
import { consentModel } from "@momo/core/features/aiConsent/model";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import { useLocaleService } from "@/i18n/useLocaleService";
import { absoluteApiBase } from "@/lib/serverBase";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";

interface Viewer { workspaceId: string; id: string }

function useConsentState({workspaceId, id}: Viewer) {
  const locale = useLocaleService();
  const client = useQueryClient();
  const [stamp] = useState(sessionStamp);
  const [server] = useState(() => new URL(absoluteApiBase()).origin);
  const api = useMemo(() => consentApi(workspaceId), [workspaceId]);
  const query = api.query(id);
  const q = useGuardedCachedQuery(query);
  const actions = useMemo(() => consentActions(api, locale, () => isCurrentSession(stamp)), [api, locale, stamp]);
  const device = useMemo(() => deviceChoice({
    getItem(key) { try { return localStorage.getItem(key); } catch { return null; } },
    setItem(key, value) { localStorage.setItem(key, value); },
  }, server, workspaceId, id), [server, workspaceId, id]);
  const [, setDeviceVersion] = useState(0);
  const refreshDevice = () => setDeviceVersion(version => version + 1);
  const [pending, setPending] = useState<Decision>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [receipts, setReceipts] = useState(new Map<string, string>());
  const data = q.data;
  const { directory } = useDirectory(workspaceId, data?.mode === "asking");
  const role = memberFor(directory, id)?.role;
  const view = data && data.mode !== "off" ? consentModel(data, locale, {
    server, role, pending, deviceAllowed: data.mode === "missing" && device.read(),
  }) : undefined;
  function replace(next: ConsentRead) {
    if (actions.isCurrent()) client.setQueryData(query.queryKey, next);
  }
  function apply(change: Change) {
    if (!actions.isCurrent() || change.kind === "expired") return;
    if ("data" in change) replace(change.data);
    if (change.kind === "denied") q.deny(change.error, change.status);
    if (change.kind === "failed") void q.refetch();
    setError("message" in change ? change.message : undefined);
  }
  async function save(write: () => Promise<Change>) {
    if (busy || !data) return;
    setBusy(true);
    setError(undefined);
    try { apply(await write()); } finally { setBusy(false); }
  }
  function receipt(messageId: string, text: string) {
    if (actions.isCurrent()) setReceipts(previous => new Map(previous).set(messageId, text));
  }
  return { id, api, data, view, server, actions, device, locale, q, replace, apply, save,
    refreshDevice, pending, setPending, busy, error, setError, receipt, receipts };
}

export type ConsentState = ReturnType<typeof useConsentState>;

export function ConsentProvider({viewer, children}: {viewer: Viewer; children: ReactNode}) {
  const state = useConsentState(viewer);
  const [drafts] = useState<WordDrafts>(() => new Map());
  return (
    <ConsentContext.Provider value={state}>
      <WordDraftContext.Provider value={drafts}>{children}</WordDraftContext.Provider>
    </ConsentContext.Provider>
  );
}
