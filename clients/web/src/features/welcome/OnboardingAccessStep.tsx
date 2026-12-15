import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink, RefreshCw } from "lucide-react";
import {
  LOCAL_TOOL_NAME,
  type LocalToolId,
  type LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  CODING_TOOL_TOKEN_ENV_VAR,
  codingToolsCardState,
  ONBOARDING_CODING_TOOL_LIST,
  type OnboardingCodingToolSpec,
} from "@momo/core/features/onboarding/codingTools";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { Button } from "@/design/ui/button";
import { ToolMarkTile } from "@/features/aiHub/tools/toolCardParts";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { openExternalUrl, probeLocalTools } from "@/lib/tauri";

// =============================================================================
// 연동과 권한 장(O3, #7438, ADR-0193 증보 2026-12-10 D20 · D21 · D22 · D28).
//
// - 큰 그림 자리: 오브제 「puzzle」 96×96 정사각(그림 유무로 높이 · 단추 자리 0px 불변).
// - 「코딩 도구에 oort 연결」 카드(1단계):
//   · 찾기: 「이 맥의 도구 보기」(`probeLocalTools` → `detect_local_harnesses`) 한 길만 쓴다.
//     이 장에서 코딩 도구 명령을 실행하는 호출은 0번이다.
//   · 도구 넷: `ONBOARDING_CODING_TOOL_LIST`(Claude Code · Codex CLI · Grok Build · Antigravity).
//     이름은 `LOCAL_TOOL_NAME`, 표식은 `ToolMarkTile`(36×36 고정 — 로고 부품 교체 시 0px 불변).
//   · 상태 넷: 찾는 중(줄마다 「확인 중」) / 못 읽음(「확인하지 못했어요」 + 다시 찾기) /
//     넷 다 없음(안내 한 줄 + 「설치 안내」 넷) / 됨.
//   · 브라우저: 「맥 앱에서 할 수 있어요」 한 줄로 줄고 셸 호출 0번.
//   · 깔린 줄: 안내하는 도구는 「명령 복사」 · 「프롬프트 복사」, 미확인 도구는 「아직 안내하지 않아요」.
//   · 안 깔린 줄: 「설치 안내」 하나 → 브라우저에서 공식 안내를 열고 한 줄로 알린다.
// =============================================================================

export interface OnboardingAccessFixture {
  readonly scanning: boolean;
  readonly failed: boolean;
  readonly probes: readonly LocalToolProbe[] | null;
}

type CopyKind = "command" | "prompt";

interface AccessNotice {
  readonly text: string;
  readonly tone: "ok" | "error";
  readonly seq: number;
}

async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function OnboardingAccessStep({
  headingId,
  desktop,
  fixture = null,
  artSlot,
}: {
  headingId: string;
  desktop: boolean;
  /** 브라우저 실측 · 캡처용 고정 상태. 주어지면 셸을 부르지 않는다. */
  fixture?: OnboardingAccessFixture | null;
  /** 그림 자리 실측용 교체 슬롯. 기본은 `<ObjetSlot name="puzzle" size="large" />`. */
  artSlot?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const [scanning, setScanning] = useState<boolean>(
    fixture ? fixture.scanning : desktop
  );
  const [failed, setFailed] = useState<boolean>(fixture ? fixture.failed : false);
  const [probes, setProbes] = useState<readonly LocalToolProbe[] | null>(
    fixture ? fixture.probes : null
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<AccessNotice | null>(null);

  const aliveRef = useRef(true);
  const scanSeqRef = useRef(0);
  const noticeSeqRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const announce = useCallback((text: string, tone: "ok" | "error") => {
    noticeSeqRef.current += 1;
    setNotice({ text, tone, seq: noticeSeqRef.current });
  }, []);

  const runScan = useCallback(() => {
    if (!desktop || fixture !== null) return;
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setFailed(false);
    void (async () => {
      const result = await probeLocalTools();
      if (!aliveRef.current || scanSeqRef.current !== seq) return;
      if (result.ok) {
        setProbes(result.probes);
        setFailed(false);
      } else {
        setProbes(null);
        setFailed(true);
      }
      setScanning(false);
    })();
  }, [desktop, fixture]);

  useEffect(() => {
    if (!desktop || fixture !== null) return;
    runScan();
  }, [desktop, fixture, runScan]);

  const cardState = codingToolsCardState({ desktop, scanning, failed, probes });

  const probeById = (id: LocalToolId): LocalToolProbe | null =>
    probes?.find((item) => item.id === id) ?? null;

  const handleInstallGuide = useCallback(
    async (spec: OnboardingCodingToolSpec) => {
      const tool = LOCAL_TOOL_NAME[spec.id];
      const opened = await openExternalUrl(spec.guideUrl);
      if (!aliveRef.current) return;
      if (opened) {
        announce(formatMessage("onboarding.access.guideOpened", { tool }), "ok");
      } else {
        announce(formatMessage("onboarding.access.guideOpenFailed"), "error");
      }
    },
    [announce, formatMessage]
  );

  const handleCopy = useCallback(
    async (spec: OnboardingCodingToolSpec, kind: CopyKind) => {
      if (spec.copy === null) return;
      const tool = LOCAL_TOOL_NAME[spec.id];
      const text =
        kind === "command"
          ? formatMessage(spec.copy.commandKey)
          : formatMessage(spec.copy.promptKey, { envVar: CODING_TOOL_TOKEN_ENV_VAR });
      const ok = await writeClipboard(text);
      if (!aliveRef.current) return;
      if (ok) {
        const tag = `${spec.id}:${kind}`;
        setCopiedKey(tag);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          if (aliveRef.current) setCopiedKey((prev) => (prev === tag ? null : prev));
        }, 2000);
        announce(
          formatMessage(
            kind === "command"
              ? "onboarding.access.copiedCommand"
              : "onboarding.access.copiedPrompt",
            { tool }
          ),
          "ok"
        );
      } else {
        announce(formatMessage("onboarding.access.copyFailed"), "error");
      }
    },
    [announce, formatMessage]
  );

  return (
    <section
      className="onboarding-flow-step onboarding-access-step"
      data-testid="onboarding-access"
      aria-labelledby={headingId}
    >
      <div className="onboarding-flow-art" data-testid="onboarding-flow-art">
        {artSlot ?? <ObjetSlot name="puzzle" size="large" />}
      </div>
      <h1 id={headingId} tabIndex={-1} className="onboarding-flow-title focus-visible:focus-ring">
        {formatMessage("onboarding.access.title")}
      </h1>
      <p className="onboarding-flow-sub">{formatMessage("onboarding.access.detail")}</p>

      <div
        className="onboarding-access-card"
        data-testid="onboarding-access-tools-card"
        data-state={cardState}
      >
        <div className="onboarding-access-card-head">
          <div className="onboarding-access-card-titles">
            <h2 className="onboarding-access-card-title">
              {formatMessage("onboarding.access.toolsHeading")}
            </h2>
            {cardState !== "browser" && (
              <p className="onboarding-access-card-sub">
                {formatMessage("onboarding.access.toolsDetail")}
              </p>
            )}
          </div>
          {cardState !== "browser" && cardState !== "error" && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="tap-target shrink-0"
              busy={scanning}
              onClick={runScan}
              data-testid="onboarding-access-rescan"
            >
              {!scanning && <RefreshCw className="size-3 shrink-0" aria-hidden="true" />}
              {formatMessage(
                scanning ? "onboarding.access.rescanning" : "onboarding.access.rescan"
              )}
            </Button>
          )}
        </div>

        {cardState === "browser" ? (
          <p className="onboarding-access-note" data-testid="onboarding-access-browser-only">
            {formatMessage("onboarding.access.browserOnly")}
          </p>
        ) : cardState === "error" ? (
          <div className="onboarding-access-error" role="alert" data-testid="onboarding-access-error">
            <p className="onboarding-access-note">
              {formatMessage("onboarding.access.errorMessage")}
            </p>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="tap-target shrink-0"
              onClick={runScan}
              data-testid="onboarding-access-retry"
            >
              <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
              {formatMessage("onboarding.access.rescan")}
            </Button>
          </div>
        ) : (
          <>
            {cardState === "empty" && (
              <p className="onboarding-access-note" data-testid="onboarding-access-empty-note">
                {formatMessage("onboarding.access.emptyMessage")}
              </p>
            )}
            {cardState === "ready" && (
              <p className="onboarding-access-prep" data-testid="onboarding-access-copy-prep">
                {formatMessage("onboarding.access.copyPrep")}
              </p>
            )}
            <ul className="onboarding-access-list" data-testid="onboarding-access-tool-list">
              {ONBOARDING_CODING_TOOL_LIST.map((spec) => {
                const toolName = LOCAL_TOOL_NAME[spec.id];
                const probe = probeById(spec.id);
                const installed = !scanning && probe?.installed === true;
                const statusKey = scanning
                  ? "onboarding.access.statusChecking"
                  : installed
                    ? "onboarding.access.statusInstalled"
                    : "onboarding.access.statusNotInstalled";
                const rowState = scanning
                  ? "checking"
                  : installed
                    ? "installed"
                    : "not-installed";
                const commandCopied = copiedKey === `${spec.id}:command`;
                const promptCopied = copiedKey === `${spec.id}:prompt`;

                return (
                  <li
                    key={spec.id}
                    className="onboarding-access-row"
                    data-testid={`onboarding-access-row-${spec.id}`}
                    data-tool={spec.id}
                    data-tool-state={rowState}
                  >
                    <div className="onboarding-access-row-main">
                      <ToolMarkTile mark={formatMessage(spec.markKey)} />
                      <div className="onboarding-access-row-text">
                        <span className="onboarding-access-row-name">{toolName}</span>
                        <span
                          className="onboarding-access-row-status"
                          data-testid={`onboarding-access-status-${spec.id}`}
                          data-status={rowState}
                        >
                          {formatMessage(statusKey)}
                        </span>
                      </div>
                    </div>

                    {!scanning && (
                      <div className="onboarding-access-row-actions">
                        {!installed ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            className="tap-target"
                            onClick={() => void handleInstallGuide(spec)}
                            data-testid={`onboarding-access-guide-${spec.id}`}
                            data-guide-url={spec.guideUrl}
                          >
                            {formatMessage("onboarding.access.installGuide")}
                            <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                          </Button>
                        ) : spec.copy !== null ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="tap-target"
                              onClick={() => void handleCopy(spec, "command")}
                              data-testid={`onboarding-access-copy-command-${spec.id}`}
                            >
                              {commandCopied ? (
                                <Check className="size-3 shrink-0" aria-hidden="true" />
                              ) : (
                                <Copy className="size-3 shrink-0" aria-hidden="true" />
                              )}
                              {formatMessage("onboarding.access.copyCommand")}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="tap-target"
                              onClick={() => void handleCopy(spec, "prompt")}
                              data-testid={`onboarding-access-copy-prompt-${spec.id}`}
                            >
                              {promptCopied ? (
                                <Check className="size-3 shrink-0" aria-hidden="true" />
                              ) : (
                                <Copy className="size-3 shrink-0" aria-hidden="true" />
                              )}
                              {formatMessage("onboarding.access.copyPrompt")}
                            </Button>
                          </>
                        ) : (
                          <span
                            className="onboarding-access-not-guided"
                            data-testid={`onboarding-access-not-guided-${spec.id}`}
                          >
                            {formatMessage("onboarding.access.notGuidedYet")}
                          </span>
                        )}
                      </div>
                    )}
                    {installed && spec.warningKey !== null && (
                      <p
                        className="onboarding-access-row-warning"
                        data-testid={`onboarding-access-warning-${spec.id}`}
                      >
                        {formatMessage(spec.warningKey)}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {/* 읽어 주는 영역은 내용이 생기기 전에 이미 있어야 화면 낭독이 읽는다. */}
        <p
          className="onboarding-access-notice"
          role="status"
          aria-live="polite"
          data-testid="onboarding-access-notice"
          data-tone={notice?.tone}
        >
          {/* 같은 글이어도 seq가 바뀌면 노드가 새로 만들어져 화면 낭독이 다시 읽는다. */}
          {notice ? <span key={notice.seq}>{notice.text}</span> : null}
        </p>
      </div>
    </section>
  );
}
