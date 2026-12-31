import { useState } from "react";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Button } from "@/design/ui/button";

/**
 * Copy with inline confirmation. Toast stacks are banned, so the button itself
 * reports the result and resets after two seconds.
 */
export function CopyButton({
  value,
  label,
  subject,
  testId,
  size = "sm",
  className,
  variant = "outline",
  words,
  failedTestId,
}: {
  value: string;
  label?: string;
  /**
   * What the copied value belongs to. One list renders one copy button per row,
   * and three buttons all named "호스트 ID 복사" are three identical stops in the
   * tab order. The visible label stays short; the accessible name carries the
   * row.
   *
   * It has to be something that is actually unique per row: a display name is
   * not, because the work host registry writes a NEW row on every pairing and
   * the live workspace holds three rows called "지후 iMac, 집 작업실". Callers
   * pass the discriminator with the name (see `workHostIdTail`).
   */
  subject?: string;
  testId?: string;
  /** Settings rows stay `sm` (28px toolbar). Form-level copy (S2 issued card) uses default = `h-control`. */
  size?: "sm" | "default";
  /**
   * 한 자리만을 위한 여백·터치 크기 조정. 지금 유일한 소비자는 타임라인의
   * 1회 링크(`ApprovalActions.LinkOnce`)이고, 거기서 `tap-target` 을 단다
   * (design-review #2540 R1 M6): `sm` 은 28px 에서 멈추는데 그 버튼은 그 순간
   * 사람이 **반드시** 눌러야 하는 하나다. `size="default"` 로 올리지 않는
   * 이유는 그러면 데스크탑에서도 카드 안에 폼 크기 버튼이 서기 때문이다 —
   * `tap-target` 은 600px 미만에서만 자란다(`tokens.css`).
   */
  className?: string;
  /** 한 화면의 주 행동일 때만 `default`(잉크 채움)로 올린다. 나머지 복사는 outline이다. */
  variant?: "outline" | "default";
  /**
   * 지금 언어의 낱말(#6082 r1 H4). 주면 보이는 글 · 접근 이름이 이 값이고(`label` · `subject`의 한국어 조합 대신), 클립보드가
   * 막히면 단추 뒤에 `failed` 한 줄(`role="alert"`)을 세운다. 안 주면 예전 그대로다.
   */
  words?: { label: string; copiedLabel: string; name: string; copiedName: string; failed: string };
  /** `words`의 실패 한 줄의 testid. */
  failedTestId?: string;
}) {
  const formatMessage = useFormatMessage();
  const { copied, copy } = useClipboardCopy(value);
  const [failed, setFailed] = useState(false);

  // The visible text carries the result, so the accessible name has to move
  // with it: a fixed aria-label would leave a screen reader on "복사" after the
  // copy already happened.
  const resolvedLabel = label ?? formatMessage("settings.fieldsD.copy");
  const text = words
    ? copied
      ? words.copiedLabel
      : words.label
    : copied
      ? formatMessage("settings.fieldsD.copiedWithLabel", { label: resolvedLabel })
      : resolvedLabel;
  const name = words ? (copied ? words.copiedName : words.name) : subject ? `${subject} ${text}` : undefined;

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size}
        onClick={() => {
          setFailed(false);
          void copy().then((ok) => setFailed(!ok));
        }}
        aria-label={name}
        data-testid={testId}
        className={className}
      >
        {text}
      </Button>
      {words && failed && (
        <p role="alert" className="text-meta text-danger" data-testid={failedTestId}>
          {words.failed}
        </p>
      )}
    </>
  );
}
