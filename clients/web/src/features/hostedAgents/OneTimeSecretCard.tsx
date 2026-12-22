import { useEffect, useRef } from "react";
import { Button } from "@/design/ui/button";
import { CopyButton, KeyValueRows } from "@/features/settings/SettingsFields";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Fold } from "./Fold";

// =============================================================================
// 한 번만 보이는 값 한 장 (ADR-0162 D6, goal HAP-UX1 / #1360).
//
// 이 흐름에는 그런 값이 **둘** 있다. 연결 값(pairing)과 active 자격증명은 서로
// 다른 비밀이고 서로 다른 순간에 뜨지만, 화면에서 지켜야 하는 것은 같다. 그래서
// 카드는 하나이고 문구만 갈린다 — 두 장을 따로 만들면 다음 배치가 한 장에만
// 규율을 더한다.
//
// 웹훅 발급 카드(features/settings/WebhookSection.tsx)에서 그대로 가져온 것들과,
// 각각이 막는 것:
//
//   - `role="group"` + `aria-label`, `role="status"` 가 **아니다.** status 는
//      암묵적 live region 이라 카드가 뜨는 순간 비밀값 전체가 자동으로 낭독된다
//      (웹훅 리뷰 M2). 값이 도착했다는 사실을 알리는 데 값을 읽을 필요는 없다.
//   - `tabIndex={-1}` + 등장 시 포커스 이동. 이 카드는 폴드 아래에 렌더될 수 있고,
//      그 순간이 값을 볼 수 있는 유일한 순간이다.
//   - 나가는 길은 이름으로 하나뿐이다: 「붙여 넣었어요」. 다이얼로그의 Esc·바깥
//      클릭은 호출부가 막는다(HostedAgentWizard: Radix 는 층 스택에 들어오지
//      않으므로 `useEscapeGuard` 가 아니라 `onEscapeKeyDown` 이 그 자리다).
//
// 비밀값은 `KeyValueRows` 의 일반 목록에 섞이지 않고 자기 이름표를 단 블록을
// 갖는다. "행을 하나 더 추가"하는 습관만으로 비밀값이 일반 목록에 들어가는 것을
// 막는 것이 그 분리의 전부다.
// =============================================================================

/**
 * 붙여 넣을 글 한 덩어리 (#3773 → #8037 모든 종류). 이 카드의 주 행동은 비밀값 복사가 아니라 이 글의
 * 복사이고, 비밀값만 옮기는 길은 접힌 보조다. `preview` 는 비밀을 가린 본이다: 화면에는 가린 본만
 * 서고 클립보드에는 `value`(비밀 포함)가 간다.
 */
export interface SecretPromptCopy {
  value: string;
  preview: string;
  testId: string;
}

export function OneTimeSecretCard({
  prompt,
  address,
  secretLabel,
  secret,
  expiryLabel,
  onDone,
  testId,
}: {
  /** 없으면(서버 주소를 못 만들면) 값만 그대로 보인다. */
  prompt: SecretPromptCopy | null;
  /** 상대에 넣을 주소, 또는 주소를 왜 못 만드는지. */
  address: { value: string; token: boolean };
  secretLabel: string;
  secret: string;
  /** 남은 시간 한 마디. 없으면 그 줄이 서지 않는다. */
  expiryLabel?: string;
  onDone: () => void;
  testId?: string;
}) {
  const formatMessage = useFormatMessage();
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "nearest" });
  }, []);
  const headline = prompt ? formatMessage("hostedAgents.wizard.promptTitle") : secretLabel;
  const copyWords = (name: string) => ({
    label: formatMessage("hostedAgents.wizard.copy"),
    copiedLabel: formatMessage("hostedAgents.wizard.copied"),
    name: formatMessage("hostedAgents.wizard.copyNamed", { label: name }),
    copiedName: formatMessage("hostedAgents.wizard.copied"),
    failed: formatMessage("hostedAgents.wizard.copyFailed"),
  });
  const values = (
    <div className="flex min-w-0 flex-col gap-3">
      <KeyValueRows
        rows={[
          {
            key: formatMessage("hostedAgents.wizard.addressLabel"),
            value: address.value,
            numeric: address.token,
            prose: !address.token,
          },
          // 비밀값은 자기 이름표를 단 줄에 선다.
          { key: secretLabel, value: secret, numeric: true },
        ]}
      />
      <CopyButton
        value={secret}
        words={copyWords(secretLabel)}
        testId="hosted-secret-copy"
        className="self-start"
      />
    </div>
  );

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      role="group"
      aria-label={headline}
      className="flex min-w-0 flex-col gap-3 rounded-md border border-ok bg-surface-raised p-4 focus-visible:focus-ring"
      data-testid={testId}
    >
      <p className="break-keep text-body font-medium text-ink">{headline}</p>
      {prompt ? (
        <pre
          className="max-h-pane-sm min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-hover p-3 font-mono text-meta text-ink"
          aria-label={formatMessage("hostedAgents.wizard.previewLabel")}
          // 스크롤되는 상자라 키보드로도 닿아야 읽는다.
          tabIndex={0}
          data-testid="hosted-prompt-preview"
        >
          {prompt.preview}
        </pre>
      ) : (
        values
      )}
      <p className="break-keep text-meta text-ink-muted">
        {formatMessage(prompt ? "hostedAgents.wizard.promptNote" : "hostedAgents.wizard.secretNote")}
      </p>
      {expiryLabel && (
        <p className="text-meta text-ink-muted" data-numeric data-testid="hosted-secret-expiry">
          {expiryLabel}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {prompt && (
          <CopyButton
            value={prompt.value}
            words={copyWords(headline)}
            variant="default"
            testId={prompt.testId}
          />
        )}
        <Button
          type="button"
          size="sm"
          variant={prompt ? "outline" : "default"}
          onClick={onDone}
          data-testid="hosted-secret-done"
        >
          {formatMessage("hostedAgents.oauthAddress.pasted")}
        </Button>
      </div>

      {/* 글로 전할 수 없는 상대를 위한 보조. 접혀 있다. */}
      {prompt && (
        <Fold summary={formatMessage("hostedAgents.wizard.valueOnly")} testId="hosted-secret-manual">
          {values}
        </Fold>
      )}
    </div>
  );
}
