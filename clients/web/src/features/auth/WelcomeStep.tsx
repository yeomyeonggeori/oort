import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { FormEvent, ReactNode, Ref } from "react";
import { ArrowRight } from "lucide-react";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { IS_TAURI } from "@/lib/env";
import { openExternalUrl } from "@/lib/tauri";
import {
  ONBOARDING_ACTION_CLASS,
  ONBOARDING_FIELD_CLASS,
} from "@/features/onboarding/guide/OnboardingFrame";
import type { formatConnectGuide } from "./connectGuide";
import {
  OnboardingDivider,
  OnboardingFieldBlock,
  ServerRow,
} from "./connectParts";
import { serverLabel } from "./entryInput";
import type { DiscoveredServer } from "./discovery";
import { EntryGuide } from "./scene/EntryScene";

// Reading this as: the first screen of oort on web+Tauri, density 3/10, motion 3/10.

/** 셀프호스트 첫날 문서의 「비밀번호 클레임」 절(#2808 Acceptance). */
export const SELF_HOST_CLAIM_DOC_URL =
  "https://github.com/yeomyeonggeori/oort/blob/main/docs/SELF_HOST_FIRST_DAY.ko.md#%EB%B9%84%EB%B0%80%EB%B2%88%ED%98%B8-%ED%81%B4%EB%A0%88%EC%9E%84";

/**
 * D0 첫 화면 (ADR-0193 D7, #8155 「나」). 보이는 것은 제목 · 칸 하나 · 단추 하나다. 나머지는 있을 때만 선다: 같은
 * 네트워크에서 찾은 서버, 최근에 들어간 서버, ⋯에서 부른 「처음 설치했어요」 안내. 찾지 못했다는 말도 하지 않는다.
 * 장면(코메토 · 큰 oort 글자)은 틀(`EntryScene`)이 그린다.
 */
export function WelcomeStep({
  guide,
  entry,
  onEntryChange,
  entryError,
  onSubmit,
  entryRef,
  discovery,
  recent,
  onPickServer,
  sameOriginHint,
  selfHostOpen,
  selfHostRef,
  notices,
}: {
  guide: ReturnType<typeof formatConnectGuide>;
  entry: string;
  onEntryChange: (value: string) => void;
  entryError: string | null;
  onSubmit: () => void;
  entryRef?: Ref<HTMLInputElement>;
  discovery: { servers: DiscoveredServer[]; available: boolean; searching: boolean };
  recent: readonly string[];
  onPickServer: (base: string, source: "discovered" | "recent") => void;
  /** 브라우저에서 이 페이지를 낸 서버로 갈 수 있을 때, 빈 칸의 뜻. */
  sameOriginHint: boolean;
  /** ⋯ 「처음 설치했어요」를 골랐다. */
  selfHostOpen: boolean;
  selfHostRef?: Ref<HTMLParagraphElement>;
  notices?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const linkSlot = "\uFFFC";
  const [claimHelpBeforeLink, claimHelpAfterLink] = formatMessage(
    "auth.entry.claimDocsHint", { link: linkSlot }
  ).split(linkSlot);
  const discoveredBases = new Set(discovery.servers.map((server) => server.base));
  const recentOnly = recent.filter((base) => !discoveredBases.has(base));
  const hint = sameOriginHint
    ? formatMessage("auth.entry.sameOriginHint")
    : formatMessage("auth.entry.addressHint");

  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit();
  }

  return (
    <div className="flex w-full flex-col gap-4" data-testid="onboarding-welcome" data-onboarding-screen="welcome">
      <EntryGuide expression={guide.expression} line={guide.line} detail={guide.detail} />
      {notices}
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <OnboardingFieldBlock
          id="connect-entry"
          label={formatMessage("auth.entry.addressLabel")}
          hint={hint}
          hintId="connect-entry-hint"
          error={entryError}
          errorId="connect-entry-error"
          errorTestId="connect-entry-error"
          quiet
        >
          <Input
            id="connect-entry"
            ref={entryRef}
            className={ONBOARDING_FIELD_CLASS}
            type="text"
            inputMode="url"
            autoComplete="url"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={formatMessage("auth.entry.addressPlaceholder")}
            value={entry}
            onChange={(event) => onEntryChange(event.target.value)}
            aria-invalid={entryError !== null || undefined}
            aria-describedby={entryError ? "connect-entry-error" : "connect-entry-hint"}
            data-testid="connect-entry"
          />
        </OnboardingFieldBlock>
        <div className="entry-actions">
          <Button
            type="submit"
            className={ONBOARDING_ACTION_CLASS}
            data-testid="connect-entry-submit"
          >
            {formatMessage("auth.navigation.continue")}
            <ArrowRight aria-hidden="true" />
          </Button>
          {/* 「QR로 로그인」 자리(#8156). 서버가 서면 여기에 조용한 단추(variant="ghost") 하나를 더한다. */}
        </div>
      </form>

      {discovery.available && discovery.servers.length > 0 && (
        <section aria-labelledby="discovered-servers-title" className="flex flex-col gap-3" data-testid="connect-discovery">
          <OnboardingDivider id="discovered-servers-title">
            {formatMessage("auth.entry.discoveredServers")}
          </OnboardingDivider>
          <ul className="flex flex-col gap-2">
            {discovery.servers.map((server) => (
              <ServerRow
                key={server.base}
                name={server.displayHost}
                base={server.base}
                live
                onGo={() => onPickServer(server.base, "discovered")}
                testId="connect-discovery-item"
              />
            ))}
          </ul>
        </section>
      )}

      {recentOnly.length > 0 && (
        <section aria-labelledby="recent-servers-title" className="flex flex-col gap-3" data-testid="connect-recent-servers">
          <OnboardingDivider id="recent-servers-title">{formatMessage("auth.entry.recentServers")}</OnboardingDivider>
          <ul className="flex flex-col gap-2">
            {recentOnly.map((base) => (
              <ServerRow
                key={base}
                name={serverLabel(base)}
                base={base}
                detail={base}
                live={false}
                onGo={() => onPickServer(base, "recent")}
                testId="connect-recent-server"
              />
            ))}
          </ul>
        </section>
      )}

      {selfHostOpen && (
        <p
          ref={selfHostRef}
          tabIndex={-1}
          className="break-keep rounded-sm text-body text-ink-muted focus-visible:focus-ring"
          data-testid="connect-self-host"
        >
          {claimHelpBeforeLink}
          <a
            href={SELF_HOST_CLAIM_DOC_URL}
            target="_blank"
            rel="noreferrer"
            className="press rounded-sm text-ink underline underline-offset-4 focus-visible:focus-ring"
            data-testid="connect-self-host-doc"
            onClick={(event) => {
              // Tauri 창에서 target=_blank는 아무것도 열지 않는다(lib/tauri.ts).
              if (!IS_TAURI) return;
              event.preventDefault();
              void openExternalUrl(SELF_HOST_CLAIM_DOC_URL);
            }}
          >
            {formatMessage("auth.entry.claimDocsLink")}
          </a>
          {claimHelpAfterLink}
        </p>
      )}
    </div>
  );
}
