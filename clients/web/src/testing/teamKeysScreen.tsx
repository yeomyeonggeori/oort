import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { AiTeamKeysPane } from "@/features/aiHub/AiTeamKeysPane";
import { KEYS_ME, KEYS_WS } from "./teamKeysServer";

const session: SessionContextValue = {
  session: {
    accessToken: "a",
    refreshToken: "r",
    member: { id: KEYS_ME, workspaceId: KEYS_WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "ws://oort.test",
  },
  workspaceId: KEYS_WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

/** 키 화면 하나를 제품과 같은 공급자로 감싼다. 시험에서만 쓴다. */
export function KeysScreen({ client, locale, offline = false, at = "/ai/team-keys" }: { client: QueryClient; locale: AppLocale; offline?: boolean; at?: string }): ReactElement {
  return (
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <MemoryRouter initialEntries={[at]}>
            <AiTeamKeysPane offline={offline} workspaceId={KEYS_WS} memberId={KEYS_ME} />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}
