import { useState } from "react";
import { ExternalLink } from "lucide-react";
import type { FilterTabsSpec } from "@momo/core/features/common/filterTabs";
import {
  codingToolsDocUrl,
  DEV_GUIDE_TOOLS,
  devGuideForTool,
  type DevGuideTool,
} from "@momo/core/features/auth/devAccessGuide";
import {
  DEV_COMMANDS_UNAVAILABLE_KEY,
  devToolLabelKey,
  OORT_CLI_VERIFIED,
} from "@momo/core/features/auth/devAccessModel";
import { FilterTabs } from "@/features/common/FilterTabs";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { absoluteApiBase } from "@/lib/serverBase";
import {
  CopyButton,
  SETTINGS_COLLAPSIBLE_CARD_CLASS,
  SETTINGS_COLLAPSIBLE_SUMMARY_CLASS,
} from "./SettingsFields";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";

// Reading this as: settings for internal team users on web+Tauri,
// density 6/10, motion 2/10.

// =============================================================================
// 항상 보이는 코딩 도구별 연결 안내 카드 (#7457, ADR-0216 D26~D27 · Q24 · Q35~37).
//
// - 탭 4개: Claude Code · Codex CLI · Grok Build · Antigravity.
//   직접 명령(`cli`)은 이 카드에 두지 않고, 만든 직후 창(`DevAccessReveal`)에만 1개 둔다.
// - 확인된 명령과 프롬프트는 코어 공용 표(`devAccessGuide`)와 안내 문서(`coding-tools.md`)가
//   같은 글자를 쓴다. 이 컴포넌트는 토큰·비밀번호·연결 값을 일절 받지 않는다.
// - 확인 안 된 방식은 탭을 남기고 「아직 확인하지 못했어요」와 문서 링크로 안내한다.
//   추정 명령과 플러그인 설치 단추는 0개다.
// - 배포 전(`cliVerified === false`)에는 `oort mcp` 안내가 0개이고, 배포 후에는 검증된 도구에서
//   `oort mcp`가 첫 순서로 선다. 환경 변수 방식은 `<details>`로 접어 두고 백업·보안 주의를 보인다.
// =============================================================================

const GUIDE_TABS_BASE: Omit<FilterTabsSpec<DevGuideTool>, "label" | "labelFor"> = {
  values: DEV_GUIDE_TOOLS,
  tabId: (tool) => `dev-guide-tab-${tool}`,
  panelId: (tool) => `dev-guide-panel-${tool}`,
  testId: (tool) => `dev-guide-tab-${tool}`,
};

export function DevAccessGuideCard({
  cliVerified = OORT_CLI_VERIFIED,
}: {
  /** 배포 후 상태 검증을 위한 선택적 주입. 기본값은 코어의 `OORT_CLI_VERIFIED`. */
  cliVerified?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const localeService = useLocaleService();
  const [tool, setTool] = useState<DevGuideTool>(DEV_GUIDE_TOOLS[0]);

  const tabs: FilterTabsSpec<DevGuideTool> = {
    ...GUIDE_TABS_BASE,
    label: formatMessage("settings.devAccess.guideTabsLabel"),
    labelFor: (value) => formatMessage(devToolLabelKey(value)),
  };

  const guide = devGuideForTool(tool, absoluteApiBase(), { cliVerified });
  const docUrl = codingToolsDocUrl(localeService.context.messageLocale);

  return (
    <SettingsSection
      title={formatMessage("settings.devAccess.guideTitle")}
      description={formatMessage("settings.devAccess.guideDescription")}
      testId="dev-access-guide"
    >
      <CardBody>
        <div className="flex min-w-0 flex-col gap-4">
          <FilterTabs spec={tabs} value={tool} onChange={setTool} />

        <div
          role="tabpanel"
          id={tabs.panelId(tool)}
          aria-labelledby={tabs.tabId(tool)}
          className="flex min-w-0 flex-col gap-4"
          data-testid="dev-guide-panel"
          data-tool={tool}
        >
          {guide.status === "invalid_origin" && (
            <p
              className="break-keep text-body text-ink-muted"
              data-testid="dev-guide-unavailable"
            >
              {formatMessage(DEV_COMMANDS_UNAVAILABLE_KEY)}
            </p>
          )}

          {guide.status === "unverified" && (
            <div
              className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-surface-hover p-3"
              data-testid="dev-guide-unverified"
            >
              <p className="break-keep text-body font-medium text-ink">
                {formatMessage("auth.devAccessGuide.unverifiedTitle")}
              </p>
              <p className="break-keep text-body text-ink-muted">
                {formatMessage(guide.reasonKey)}
              </p>
              <a
                href={docUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="press inline-flex w-fit items-center gap-1.5 rounded-sm break-keep text-body font-medium text-signal-text underline underline-offset-4 hover:text-ink focus-visible:focus-ring"
                data-testid="dev-guide-docs-link"
              >
                <span>{formatMessage("auth.devAccessGuide.openDocs")}</span>
                <ExternalLink className="h-4 w-4 shrink-0" aria-hidden="true" />
              </a>
            </div>
          )}

          {guide.status === "verified" && (
            <>
              {guide.cliGuide !== null && (
                <div
                  className="flex min-w-0 flex-col gap-3"
                  data-testid="dev-guide-cli-method"
                >
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="break-keep text-body font-medium text-ink">
                      {formatMessage("auth.devAccessGuide.cliSectionTitle")}
                    </p>
                    <p className="break-keep text-body text-ink-muted">
                      {formatMessage("auth.devAccessGuide.cliSectionDescription")}
                    </p>
                    <p className="break-keep text-meta text-ink-muted">
                      {formatMessage("auth.devAccessGuide.cliListHint", {
                        listCommand: guide.cliGuide.listCommand,
                      })}
                    </p>
                  </div>

                  {guide.cliGuide.warningKey !== undefined && (
                    <p
                      role="note"
                      className="break-keep rounded-md border border-line bg-surface-hover p-3 text-meta text-ink"
                      data-testid="dev-guide-cli-warning"
                    >
                      {formatMessage(guide.cliGuide.warningKey)}
                    </p>
                  )}

                  <GuideCodeBlock
                    label={formatMessage("auth.devAccessGuide.cliLoginLabel")}
                    text={guide.cliGuide.loginCommand}
                    testId="dev-guide-cli-login"
                  />
                  <GuideCodeBlock
                    label={formatMessage("auth.devAccessGuide.cliAddLabel")}
                    text={guide.cliGuide.addCommand}
                    testId="dev-guide-cli-add"
                  />
                  <GuideCodeBlock
                    label={formatMessage("auth.devAccessGuide.promptLabel")}
                    text={formatMessage(
                      guide.cliGuide.prompt.key,
                      guide.cliGuide.prompt.values as never
                    )}
                    testId="dev-guide-cli-prompt"
                  />
                </div>
              )}

              {guide.envGuide !== null && (
                <div
                  className="flex min-w-0 flex-col gap-2"
                  data-testid="dev-guide-env-section"
                >
                  <div
                    role="note"
                    className="flex min-w-0 flex-col gap-1.5 rounded-md border border-line bg-surface-hover p-3 text-meta text-ink"
                    data-testid="dev-guide-backup-warning"
                  >
                    {guide.envGuide.warningKeys.map((key) => (
                      <p key={key} className="break-keep">
                        {formatMessage(key)}
                      </p>
                    ))}
                  </div>

                  <details
                    key={tool}
                    className={SETTINGS_COLLAPSIBLE_CARD_CLASS}
                    data-testid="dev-guide-env-details"
                  >
                    <summary
                      className={SETTINGS_COLLAPSIBLE_SUMMARY_CLASS}
                      data-testid="dev-guide-env-summary"
                    >
                      {formatMessage("auth.devAccessGuide.envSummary")}
                    </summary>
                    <div
                      className="flex min-w-0 flex-col gap-3 border-t border-line p-3"
                      data-testid="dev-guide-env-body"
                    >
                      <GuideCodeBlock
                        label={formatMessage("auth.devAccessGuide.envTokenLabel")}
                        text={guide.envGuide.tokenEnvCommand}
                        testId="dev-guide-env-token"
                      />
                      <GuideCodeBlock
                        label={formatMessage("auth.devAccessGuide.envAddLabel")}
                        text={guide.envGuide.addCommand}
                        testId="dev-guide-env-add"
                      />
                      <GuideCodeBlock
                        label={formatMessage("auth.devAccessGuide.envConfigLabel", {
                          path: guide.envGuide.configPath,
                        })}
                        text={guide.envGuide.configContent}
                        testId="dev-guide-env-config"
                      />
                      <GuideCodeBlock
                        label={formatMessage("auth.devAccessGuide.promptLabel")}
                        text={formatMessage(
                          guide.envGuide.prompt.key,
                          guide.envGuide.prompt.values as never
                        )}
                        testId="dev-guide-env-prompt"
                      />
                    </div>
                  </details>
                </div>
              )}

              <a
                href={docUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="press inline-flex w-fit items-center gap-1.5 rounded-sm break-keep text-meta font-medium text-signal-text underline underline-offset-4 hover:text-ink focus-visible:focus-ring"
                data-testid="dev-guide-docs-link"
              >
                <span>{formatMessage("auth.devAccessGuide.openDocs")}</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </a>
            </>
          )}
        </div>
        </div>
      </CardBody>
    </SettingsSection>
  );
}

function GuideCodeBlock({
  label,
  text,
  testId,
}: {
  label: string;
  text: string;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid={testId}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 break-keep text-meta text-ink-muted">{label}</p>
        <CopyButton
          value={text}
          label={formatMessage("settings.devAccess.copy")}
          subject={label}
          className="shrink-0"
        />
      </div>
      <pre
        tabIndex={0}
        className="max-h-pane overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-hover p-3 font-mono text-code text-ink focus-visible:focus-ring"
      >
        {text}
      </pre>
    </div>
  );
}
