import { useCallback, useState, type ReactNode } from "react";
import { MemberProfileDialog } from "./LazyMemberProfileDialog";
import { OpenMemberProfileContext, type OpenMemberProfile } from "./memberProfileContext";
import { openerNeighbors, type MemberProfileTarget } from "./memberProfileTarget";

export function MemberProfileProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<MemberProfileTarget | null>(null);
  const open = useCallback<OpenMemberProfile>(
    (memberId, opener = null) => setTarget({ memberId, opener, neighbors: openerNeighbors(opener) }),
    []
  );
  const close = useCallback(() => setTarget(null), []);

  return (
    <OpenMemberProfileContext.Provider value={open}>
      {children}
      <MemberProfileDialog target={target} close={close} />
    </OpenMemberProfileContext.Provider>
  );
}
