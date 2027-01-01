import { createContext, useContext } from "react";
import type { ConsentState } from "./ConsentProvider";

export const ConsentContext = createContext<ConsentState | null>(null);
export const useConsent = () => useContext(ConsentContext);
