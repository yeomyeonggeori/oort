import { createContext } from "react";

// A logout remount is not a new boot. Another tab signing in must not
// restart automatic session restoration on this tab's login screen.
export const SignedOutContext = createContext(false);
