import { Check } from "lucide-react";
import { keyPlatformOf, type KeyPlatform } from "@momo/core/features/workbench/keymap";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { Keycaps } from "@/app/ShortcutHelpDialog";
import { keycapLabel } from "@/features/settings/TerminalSection";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { onboardingDoneShortcutRows } from "./onboardingDoneShortcuts";

// =============================================================================
// 끝 장(O5, #6816). 큰 그림(오브제 「flag」, 그림이 없으면 같은 크기의 빈 자리) · 제목 ·
// 알아 두면 좋은 단축키(키 글자는 단축키 정본에서, 맥 앱에만 있는 줄은 브라우저에서 빠짐) ·
// 이 흐름에서 에이전트를 연결했으면 「연결됨 · @이름」 칩.
// =============================================================================

function detectPlatform(): KeyPlatform {
  if (typeof navigator === "undefined") return "other";
  return keyPlatformOf(navigator.platform || navigator.userAgent);
}

export function OnboardingDoneStep({
  headingId,
  desktop,
  connectedHandle,
  platform = detectPlatform(),
}: {
  headingId: string;
  desktop: boolean;
  connectedHandle: string | null;
  platform?: KeyPlatform;
}) {
  const formatMessage = useFormatMessage();
  const rows = onboardingDoneShortcutRows(desktop);
  return (
    <section className="onboarding-flow-step" data-testid="onboarding-done" aria-labelledby={headingId}>
      <div className="onboarding-flow-art" data-testid="onboarding-flow-art">
        <ObjetSlot name="flag" size="large" />
      </div>
      <h1 id={headingId} tabIndex={-1} className="onboarding-flow-title focus-visible:focus-ring">
        {formatMessage("onboarding.flow.doneTitle")}
      </h1>
      <p className="onboarding-flow-sub">{formatMessage("onboarding.flow.doneDetail")}</p>
      <dl className="onboarding-flow-keys" data-testid="onboarding-done-shortcuts">
        {rows.map((row) => (
          <div key={row.id} className="onboarding-flow-key-row" data-shortcut={row.id}>
            <dt>{formatMessage(row.labelKey)}</dt>
            <dd className="onboarding-flow-key-caps">
              <Keycaps keycaps={row.keycaps} format={(cap) => keycapLabel(platform, cap)} />
            </dd>
          </div>
        ))}
      </dl>
      {connectedHandle !== null && connectedHandle !== "" && (
        <span className="onboarding-flow-chip" data-testid="onboarding-done-connected">
          <Check aria-hidden="true" />
          {formatMessage("onboarding.flow.connectedChip", { handle: connectedHandle })}
        </span>
      )}
    </section>
  );
}
