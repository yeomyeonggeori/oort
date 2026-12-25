import { useRef, useState, type KeyboardEvent } from "react";
import { useOptionalSession } from "@/app/session";
import { RadioTile } from "@/design/ui/radio-tile";
import { APP_ICON_LOOK, APP_ICON_NAMES } from "@/features/appIcon/appIconLook";
import { AppIconMakeTile } from "@/features/appIcon/AppIconMakeTile";
import { useAppIcons, wearAppIcon } from "@/features/appIcon/appIconStore";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsSection } from "../shell/SettingsSection";
import { APPEARANCE_SECTION_ID, APPEARANCE_SECTION_TITLE_KEY } from "./appearanceSections";
import "./appIconCard.css";

// 카드 「앱 아이콘」(#8158, ADR-0240 D5). 맥 앱에서만 선다(여부는 `AppearanceSection`이 정한다).
//
// 누르면 바로 바뀌고 저장 단추가 없다. 고른 것은 맥 셸이 이 맥에 저장하고, 앱이 켜져 있는 동안만 독에 입힌다. 그래서 고른 표시도
// 웹 저장소가 아니라 셸의 답을 따른다(`appIconStore`). 앱에 든 여섯 다음에 이 맥에서 만든 것이 만든 차례로 서고, 끝이 「만들기」다.
// 만든 것의 목록은 조금 늦게 온다. 끝이 어디인지 안 뒤에 「만들기」를 세워서, 누르려는 사이에 자리를 옮기지 않는다.

export function AppIconCard() {
  const t = useFormatMessage();
  const session = useOptionalSession();
  const { worn, made, listed } = useAppIcons();
  const [failed, setFailed] = useState(false);
  const radios = useRef<Record<string, HTMLInputElement | null>>({});
  const icons = [
    ...APP_ICON_NAMES.map((id) => ({ id: id as string, src: APP_ICON_LOOK[id]!.tile, label: t(APP_ICON_LOOK[id]!.label) })),
    ...made.map(({ id, picture }, index) => ({ id, src: picture, label: t("settings.appIcon.made", { number: index + 1 }) })),
  ];

  async function pick(next: string) {
    setFailed(false);
    if ((await wearAppIcon(next)) === "refused") setFailed(true);
  }

  // 끝에서 처음으로 도는 것까지 엔진마다 같도록 방향키를 직접 옮긴다(`ButtonShapeCard`와 같다).
  function onKeyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (!forward && event.key !== "ArrowLeft" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = icons[(index + (forward ? 1 : icons.length - 1)) % icons.length]!.id;
    void pick(next);
    radios.current[next]?.focus();
  }

  const title = t(APPEARANCE_SECTION_TITLE_KEY.appIcon);
  return (
    <SettingsSection id={APPEARANCE_SECTION_ID.appIcon} title={title} testId="app-icon-card">
      <div className="settings-row" data-stack="" data-testid="app-icon-row">
        <div role="radiogroup" aria-label={title} className="app-icon-options">
          {icons.map(({ id, src, label }, index) => (
            <RadioTile
              key={id}
              name="appearance-app-icon"
              value={id}
              checked={worn === id}
              onSelect={() => void pick(id)}
              onKeyDown={(event) => onKeyDown(index, event)}
              inputRef={(el) => {
                radios.current[id] = el;
              }}
              inputTestId={`app-icon-radio-${id}`}
              className="app-icon-option"
            >
              <img src={src} alt="" draggable={false} className="app-icon-tile" />
              <span className="app-icon-name">{label}</span>
            </RadioTile>
          ))}
          {session === null ? null : <AppIconMakeTile placed={listed} />}
        </div>
        {failed ? (
          <p role="alert" data-testid="app-icon-failed" className="break-keep text-meta text-danger">
            {t("settings.appIcon.failed")}
          </p>
        ) : null}
      </div>
    </SettingsSection>
  );
}
