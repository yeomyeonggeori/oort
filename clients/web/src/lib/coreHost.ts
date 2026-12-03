import { installCoreHost } from "@momo/core/runtime/host";
import { absoluteApiBase, apiBase } from "./serverBase";
import {
  accountBase,
  accountOrigin,
  applyLogin,
  currentAccount,
  applyRotation,
  clearSession,
  exclusiveRotation,
  getAccessToken,
  getPersistedSession,
  getRefreshToken,
  markAuthExpired,
  refreshThroughHost,
  revokeThroughHost,
} from "./session";
import { isDesktop } from "./tauri";

// =============================================================================
// The web client's implementation of the core host port (ADR-0137 D3).
//
// `@momo/core` holds the domain logic and none of the platform. This file is the
// one place that hands it the two platform-backed answers it needs — which
// server this device talks to, and where the session tokens live — by pointing
// the port at the modules that already owned them (`serverBase.ts`,
// `session.ts`). Nothing here is new behaviour: it is the same functions the
// same callers were reaching for directly before the extraction.
//
// It is installed as a module side effect and imported FIRST in `main.tsx`, so
// there is no window in which core code could ask for a base and get the inert
// default. `coreHostInstalled()` exists so a test can assert that, and
// `coreHost.test.ts` does.
// =============================================================================

installCoreHost({
  apiBase,
  absoluteApiBase,
  buildMode: () => import.meta.env.MODE,
  session: {
    getAccessToken,
    getRefreshToken,
    getPersistedSession,
    applyLogin,
    applyRotation,
    markAuthExpired,
    clearSession,
    exclusiveRotation,
    // The origin the current account slot's token is pinned to (ADR-0227 I-1),
    // and that account as its own port, so a 401 is finished as the account
    // that sent the request (I-2).
    accountOrigin,
    accountBase,
    currentAccount,
    // The desktop shell carries the refresh and its proof (#3106). A browser
    // installs neither: its refreshes, and its sign-ins (no bind refresh),
    // stay exactly what they were.
    ...(isDesktop() ? { refreshThroughHost, revokeThroughHost } : {}),
  },
});
