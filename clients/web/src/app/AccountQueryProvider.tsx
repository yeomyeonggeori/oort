import { Fragment, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { subscribeSession } from "@/lib/session";
import { currentAccountKey, queryClientFor } from "./queryClient";
import "./accountData";

/**
 * The query cache of this tab's current account (ADR-0227 D4 · D5, #6176).
 * Switching accounts swaps the cache and mounts the tree below afresh, so no
 * observer of the previous account's cache survives into the next one. With one
 * sign-in the slot never changes: the same cache, the same tree, as before.
 */
export function AccountQueryProvider({ children }: { children: ReactNode }) {
  const key = useSyncExternalStore(subscribeSession, currentAccountKey, currentAccountKey);
  const [slotText, generation] = key.split(":") as [string, string];
  const slot = Number(slotText);
  const client = useMemo(() => queryClientFor(slot, generation), [slot, generation]);
  return (
    <QueryClientProvider client={client}>
      <Fragment key={slot}>{children}</Fragment>
    </QueryClientProvider>
  );
}
