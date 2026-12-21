import { forwardRef, type ReactNode } from "react";
import { useFormatMessage } from "../../../i18n/useFormatMessage";
import { settingsScopeLabel, type SettingsScope } from "../settingsNav";
import { ScopeChip } from "./ScopeChip";
import { TryOnHeadSlot } from "../appearance/TryOnHeadSlot";

// 페이지 머리 (#3578). 보이는 `h1` 하나가 그 페이지의 제목이다(옛 sr-only 「설정」 h1과
// 섹션마다의 h2를 이것 하나로 모은다). 제목은 표면당 하나뿐인 `text-display`다.
// 진입 포커스의 마지막 폴백이므로 `tabIndex={-1}`을 받는다.
//
// 설명(`description`)은 선택이다. S1은 옛 섹션 본문이 자기 설명 줄을 그대로 들고 있어서
// 비워 두고, S2~S5가 본문을 카드로 다시 짜면서 설명을 이 자리로 옮긴다.

export const SettingsPageHeader = forwardRef<
  HTMLHeadingElement,
  {
    title: string;
    description?: ReactNode;
    scope?: SettingsScope;
    /** `false` 면 범위를 눈에는 그리지 않고 낭독으로만 말한다(프로필, #4109). 생략하면 칩이 보인다. */
    scopeVisible?: boolean;
    /** 바깥 라우트 머리가 이미 입어 보기 칸을 두는 경우(`MemorySettingsRoute`) `false`로 중복을 막는다. */
    includeTryOnSlot?: boolean;
  }
>(function SettingsPageHeader(
  { title, description, scope, scopeVisible = true, includeTryOnSlot = true },
  ref
) {
  const formatMessage = useFormatMessage();
  // aria-live: 목록에서 다른 페이지를 고르면 포커스는 목록에 남으므로, 바뀐 제목을
  // 보조기술이 읽게 한다(처음 그릴 때는 읽지 않는다).
  return (
    <header
      className="flex min-w-0 flex-col gap-1"
      aria-live="polite"
      data-testid="settings-page-header"
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h1
          ref={ref}
          tabIndex={-1}
          className="min-w-0 break-keep text-display font-bold text-ink focus-visible:focus-ring"
        >
          {title}
        </h1>
        {includeTryOnSlot ? <TryOnHeadSlot /> : null}
      </div>
      {description ? (
        <p className="break-keep text-body text-ink-muted">{description}</p>
      ) : null}
      {scope && scopeVisible ? (
        <div className="flex flex-wrap gap-2 pt-2">
          <ScopeChip scope={scope} />
        </div>
      ) : null}
      {scope && !scopeVisible ? (
        <span className="sr-only" data-testid="settings-scope-sr" data-scope={scope}>
          {settingsScopeLabel(scope, { formatMessage })}
        </span>
      ) : null}
    </header>
  );
});
