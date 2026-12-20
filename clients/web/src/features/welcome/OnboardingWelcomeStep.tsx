import type { PlainMessageKey } from "@momo/core/i18n";
import type { ObjetName } from "@momo/core/design/objets";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { KomettoFace } from "@/features/onboarding/guide/KomettoFace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 환영 장(O1, #6816). 창 머리 줄 · 로고 없이 큰 그림 · 제목 · 한 줄 설명 · 이번에 할 일 세 줄.
// 세 줄은 안내일 뿐 단추가 아니다(눌리지 않고 초점도 받지 않는다).
// 큰 그림은 코메토다(ADR-0193 2026-12-10 증보 D22: 코메토는 환영 장에 선다). 자리 크기는
// 끝 장의 오브제 자리와 같아서 장을 넘겨도 제목의 자리가 같다.
// =============================================================================

const WELCOME_PEEK: readonly { objet: ObjetName; labelKey: PlainMessageKey }[] = [
  { objet: "palette", labelKey: "onboarding.flow.welcomeLook" },
  { objet: "puzzle", labelKey: "onboarding.flow.welcomeAccess" },
  { objet: "terminal-window", labelKey: "onboarding.flow.welcomeAgent" },
];

export function OnboardingWelcomeStep({ headingId }: { headingId: string }) {
  const formatMessage = useFormatMessage();
  return (
    <section className="onboarding-flow-step" data-testid="onboarding-welcome" aria-labelledby={headingId}>
      <div className="onboarding-flow-art" data-testid="onboarding-flow-art">
        <KomettoFace expression="idle" size="hero" />
      </div>
      <h1 id={headingId} tabIndex={-1} className="onboarding-flow-title focus-visible:focus-ring">
        {formatMessage("onboarding.flow.welcomeTitle")}
      </h1>
      <p className="onboarding-flow-sub">{formatMessage("onboarding.flow.welcomeDetail")}</p>
      <ul className="onboarding-flow-peek" data-testid="onboarding-welcome-peek">
        {WELCOME_PEEK.map((item) => (
          <li key={item.labelKey} className="onboarding-flow-peek-item">
            <ObjetSlot name={item.objet} size="small" />
            <span>{formatMessage(item.labelKey)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
