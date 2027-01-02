import { WordDraftContext, type WordDrafts } from '../moderation/wordDrafts';
import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { nonSecretStore, NON_SECRET_KEYS } from '../../storage/kv';
import { useQueryClient } from '@tanstack/react-query';
import { consentApi, type ConsentRead, type Decision } from '@momo/core/features/aiConsent/api';
import { consentActions, deviceChoice, type Change } from '@momo/core/features/aiConsent/actions';
import { consentModel } from '@momo/core/features/aiConsent/model';
import { isCurrentSession, sessionStamp } from '@momo/core/lib/sessionStamp';
import { useLocaleService } from '../../i18n/useLocaleService';
import { absoluteApiBase } from '../../storage/serverBase';
import { useGuardedCachedQuery } from '../../query/useGuardedCachedQuery';
import type { MembershipRole } from '@momo/core/lib/api';

interface Viewer {
  workspaceId: string;
  id: string;
  role?: MembershipRole;
  openSettings: () => void;
}

function choices(): Record<string, string> {
  try {
    const raw = JSON.parse(nonSecretStore().getString(NON_SECRET_KEYS.aiConsent) ?? '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch {
    /* A lost preference never grants permission. */
  }
  return {};
}

const store = {
  getItem: (key: string) => choices()[key],
  setItem(key: string, value: string) {
    nonSecretStore().set(NON_SECRET_KEYS.aiConsent, JSON.stringify({ ...choices(), [key]: value }));
  },
};

function useConsentState({ workspaceId, id, role, openSettings }: Viewer) {
  const locale = useLocaleService();
  const client = useQueryClient();
  const [stamp] = useState(sessionStamp);
  const [server] = useState(() => (absoluteApiBase() ? new URL(absoluteApiBase()).origin : ''));
  const api = useMemo(() => consentApi(workspaceId), [workspaceId]);
  const query = api.query(id);
  const q = useGuardedCachedQuery(query);
  const actions = useMemo(() => consentActions(api, locale, () => isCurrentSession(stamp)), [api, locale, stamp]);
  const device = useMemo(() => deviceChoice(store, server, workspaceId, id), [server, workspaceId, id]);
  const [, setDeviceVersion] = useState(0);
  const refreshDevice = () => setDeviceVersion(version => version + 1);
  const [pending, setPending] = useState<Decision>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [receipts, setReceipts] = useState(new Map<string, string>());
  const data = q.data;
  const view =
    data && data.mode !== 'off'
      ? consentModel(data, locale, { server, role, pending, deviceAllowed: data.mode === 'missing' && device.read() })
      : undefined;
  function replace(next: ConsentRead) {
    if (actions.isCurrent()) client.setQueryData(query.queryKey, next);
  }
  function apply(change: Change) {
    if (!actions.isCurrent() || change.kind === 'expired') return;
    if ('data' in change) replace(change.data);
    if (change.kind === 'denied') q.deny(change.error, change.status);
    if (change.kind === 'failed') void q.refetch();
    setError('message' in change ? change.message : undefined);
  }
  const writing = useRef(false);
  async function save(write: () => Promise<Change>) {
    if (writing.current || !data) return;
    writing.current = true;
    setBusy(true);
    setError(undefined);
    try {
      apply(await write());
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }
  function receipt(messageId: string, text: string) {
    if (actions.isCurrent()) setReceipts(previous => new Map(previous).set(messageId, text));
  }
  return {
    id,
    workspaceId,
    openSettings,
    api,
    data,
    view,
    server,
    actions,
    device,
    locale,
    q,
    replace,
    apply,
    save,
    refreshDevice,
    pending,
    setPending,
    busy,
    error,
    setError,
    receipt,
    receipts,
  };
}

export type ConsentState = ReturnType<typeof useConsentState>;

const ConsentContext = createContext<ConsentState | null>(null);
export const useConsent = () => useContext(ConsentContext);

export function ConsentProvider({ children, ...viewer }: Viewer & { children: ReactNode }) {
  const state = useConsentState(viewer);
  const [drafts] = useState<WordDrafts>(() => new Map());
  return (
    <ConsentContext.Provider value={state}>
      <WordDraftContext.Provider value={drafts}>{children}</WordDraftContext.Provider>
    </ConsentContext.Provider>
  );
}
