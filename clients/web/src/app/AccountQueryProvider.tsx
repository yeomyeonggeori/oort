import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { subscribeSession } from "@/lib/session";
import { currentAccountKey, queryClientFor } from "./queryClient";
import { purgeGuardedQueries } from "@momo/core/lib/guardedQueryScopes";
import { SignedOutContext } from "./signedOutContext";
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
  const [mount, setMount] = useState(() => ({
    slot, generation, client: queryClientFor(slot, generation), id: 0, signedOut: false,
  }));
  const changed = mount.slot !== slot || mount.generation !== generation;
  // Applying login publishes the ledger before the form finishes its work.
  const filling = mount.slot === slot && mount.generation === "-";
  useLayoutEffect(() => {
    if (!changed) return;
    // Switching caches can clear live readers. Do that outside render.
    setMount({
      slot, generation, client: queryClientFor(slot, generation),
      id: filling ? mount.id : mount.id + 1,
      signedOut: mount.slot === slot && generation === "-",
    });
  }, [changed, filling, generation, mount.id, mount.slot, slot]);
  useLayoutEffect(() => () => purgeGuardedQueries(mount.client), [mount.client, mount.id]);

  if (changed && !filling) return null;
  return (
    <QueryClientProvider client={mount.client}>
      <SignedOutContext.Provider key={mount.id} value={mount.signedOut}>
        {children}
      </SignedOutContext.Provider>
    </QueryClientProvider>
  );
}
