import { createContext } from "react";

// A logout remount is not a new boot. Another tab signing in must not
// restart automatic session restoration on this tab's login screen.
export const SignedOutContext = createContext(false);

// The ledger is shared across tabs. Only this tab's lifecycle knows whether
// the mounted tree is actually showing a signed-in session.
export const SessionVisibilityContext = createContext<((signedIn: boolean) => void) | null>(null);
