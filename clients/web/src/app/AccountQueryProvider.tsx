import { Fragment, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { subscribeSession } from "@/lib/session";
import { currentAccountKey, queryClientFor } from "./queryClient";
import { purgeGuardedQueries } from "@momo/core/lib/guardedQueryScopes";
import "./accountData";

/**
 * The query cache of this tab's current account (ADR-0227 D4 · D5, #6176).
 * Switching accounts swaps the cache and mounts the tree below afresh, so no
 * observer of the previous account's cache survives into the next one. Reusing
 * the same slot for a new generation also drops local component state.
 */
export function AccountQueryProvider({ children }: { children: ReactNode }) {
  const key = useSyncExternalStore(subscribeSession, currentAccountKey, currentAccountKey);
  const [slotText, generation] = key.split(":") as [string, string];
  const slot = Number(slotText);
  const client = useMemo(() => queryClientFor(slot, generation), [slot, generation]);
  useLayoutEffect(() => () => purgeGuardedQueries(client), [client, key]);
  return (
    <QueryClientProvider client={client}>
      <Fragment key={key}>{children}</Fragment>
    </QueryClientProvider>
  );
}
