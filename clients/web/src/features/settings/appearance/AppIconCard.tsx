import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { CUSTOMIZE_MAP } from "@momo/core/design/customizeMap";
import type { MessageKey } from "@momo/core/i18n";
import clear from "@/assets/brand/app-icons/app-icon-clear.png?no-inline";
import dark from "@/assets/brand/app-icons/app-icon-dark.png?no-inline";
import light from "@/assets/brand/app-icons/app-icon-light.png?no-inline";
import night from "@/assets/brand/app-icons/app-icon-night.png?no-inline";
import ring from "@/assets/brand/app-icons/app-icon-ring.png?no-inline";
import ring2 from "@/assets/brand/app-icons/app-icon-ring2.png?no-inline";
import { RadioTile } from "@/design/ui/radio-tile";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { readAppIcon, setAppIcon, type AppIconName } from "@/lib/tauri";
import { SettingsSection } from "../shell/SettingsSection";
import { APPEARANCE_SECTION_ID, APPEARANCE_SECTION_TITLE_KEY } from "./appearanceSections";
import "./appIconCard.css";

// 카드 「앱 아이콘」(#8158, ADR-0240 D5). 맥 앱에서만 선다(여부는 `AppearanceSection`이 정한다).
//
// 누르면 바로 바뀌고 저장 단추가 없다. 고른 것은 맥 셸이 이 맥에 저장하고, 앱이 켜져 있는 동안만 독에 입힌다. 그래서 고른 표시도
// 웹 저장소가 아니라 셸의 답을 따른다. 그림은 `scripts/desktop/render_app_icons.sh`가 만든다.

const ICONS = CUSTOMIZE_MAP.appIcon.shape.options;

const LOOK = {
  night: { src: night, label: "settings.appIcon.night" },
  light: { src: light, label: "settings.appIcon.light" },
  dark: { src: dark, label: "settings.appIcon.dark" },
  ring: { src: ring, label: "settings.appIcon.ring" },
  ring2: { src: ring2, label: "settings.appIcon.ring2" },
  clear: { src: clear, label: "settings.appIcon.clear" },
} as const satisfies Record<AppIconName, { src: string; label: MessageKey }>;

export function AppIconCard() {
  const t = useFormatMessage();
  // `null`: 셸의 답이 아직 없다. 그동안은 아무것도 고른 것으로 보이지 않는다.
  const [icon, setIcon] = useState<AppIconName | null>(null);
  const [failed, setFailed] = useState(false);
  const picks = useRef(0);
  const radios = useRef<Partial<Record<AppIconName, HTMLInputElement | null>>>({});

  useEffect(() => {
    void readAppIcon().then((now) => {
      if (picks.current === 0) setIcon(now);
    });
  }, []);

  async function pick(next: AppIconName) {
    const mine = ++picks.current;
    setIcon(next);
    setFailed(false);
    if (await setAppIcon(next)) return;
    const now = await readAppIcon();
    // 그새 다른 것을 골랐으면 그쪽이 화면을 맡는다.
    if (mine !== picks.current) return;
    setIcon(now);
    setFailed(true);
  }

  // 끝에서 처음으로 도는 것까지 엔진마다 같도록 방향키를 직접 옮긴다(`ButtonShapeCard`와 같다).
  function onKeyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (!forward && event.key !== "ArrowLeft" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = ICONS[(index + (forward ? 1 : ICONS.length - 1)) % ICONS.length]!;
    void pick(next);
    radios.current[next]?.focus();
  }

  const title = t(APPEARANCE_SECTION_TITLE_KEY.appIcon);
  return (
    <SettingsSection id={APPEARANCE_SECTION_ID.appIcon} title={title} testId="app-icon-card">
      <div className="settings-row" data-stack="" data-testid="app-icon-row">
        <div role="radiogroup" aria-label={title} className="app-icon-options">
          {ICONS.map((name, index) => (
            <RadioTile
              key={name}
              name="appearance-app-icon"
              value={name}
              checked={icon === name}
              onSelect={() => void pick(name)}
              onKeyDown={(event) => onKeyDown(index, event)}
              inputRef={(el) => {
                radios.current[name] = el;
              }}
              inputTestId={`app-icon-radio-${name}`}
              className="app-icon-option"
            >
              <img src={LOOK[name].src} alt="" draggable={false} className="app-icon-tile" />
              <span className="app-icon-name">{t(LOOK[name].label)}</span>
            </RadioTile>
          ))}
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
