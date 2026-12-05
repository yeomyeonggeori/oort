import { useCallback, useMemo, useRef, useState, type FocusEvent } from "react";
import type { AppearanceCardId } from "@momo/core/design/customizeMap";
import { FontFamilyRows } from "./FontFamilyRows";
import { AppearanceJumpBar } from "./appearance/AppearanceJumpBar";
import { APPEARANCE_JUMP_ITEMS, APPEARANCE_SECTION_ID } from "./appearance/appearanceSections";
import { BackdropCard } from "./appearance/BackdropCard";
import { DisplayPrefs } from "./appearance/DisplayPrefs";
import { MyThemesCard } from "./appearance/MyThemesCard";
import { SIDEBAR_COLOR_ROW_OPEN } from "./appearance/SidebarColorRow";
import { ThisSettingCard } from "./appearance/ThisSettingCard";
import { ThemeCard } from "./appearance/ThemeCard";
import { WALLPAPER_ROW_OPEN } from "./appearance/WallpaperRow";
import { SettingsSection } from "./shell/SettingsSection";

// =============================================================================
// 설정 > 모양 (#3578 S3a; AP-1a #4186에서 합성 전용으로 줄였고, #6371에서 맨 위 건너뛰기 줄을 붙였다).
//
// 이 파일은 카드를 **쌓고** 맨 위 건너뛰기 줄에서 대상 묶음으로 스크롤·초점을 연결한다. 병렬로 가는 이슈들이
// 서로 다른 파일만 만지도록(청사진 §5.7.1) 카드와 행을 모듈로 나눴다: `appearance/ThemeCard`(색상)·
// `DisplayPrefs`(대화 표시)는 지금 있는 내용을 그대로 들고, 그 안의 행 슬롯과 `BackdropCard`·`MyThemesCard`는
// 소유 이슈가 열기 전까지 아무것도 그리지 않는다.
//
// 글꼴(#3774)은 시스템 서체가 기본이고 설치된 글꼴 이름을 적는 방식이다(FontFamilyRows).
// 카드 순서는 이 세팅 → 색상 → (배경) → 글꼴 → 대화 표시 → (내 테마)다.
// =============================================================================

export function AppearanceSection() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const backdropOpen = WALLPAPER_ROW_OPEN || SIDEBAR_COLOR_ROW_OPEN;
  const items = useMemo(
    () => APPEARANCE_JUMP_ITEMS.filter((item) => (item.id === "backdrop" ? backdropOpen : true)),
    [backdropOpen]
  );
  const [active, setActive] = useState<AppearanceCardId>(() => items[0]?.id ?? "color");

  const jumpTo = useCallback((id: AppearanceCardId) => {
    setActive(id);
    const root = containerRef.current;
    if (!root) return;
    const section = root.querySelector<HTMLElement>(`section[id="${APPEARANCE_SECTION_ID[id]}"]`);
    if (!section) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    section.scrollIntoView?.({
      block: "start",
      behavior: reducedMotion ? "auto" : "smooth",
    });
    const heading = section.querySelector<HTMLElement>(":scope > div h2[tabindex]");
    (heading ?? section).focus({ preventScroll: true });
  }, []);

  const handleFocusCapture = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const section = target.closest<HTMLElement>("section[id]");
      if (!section || !containerRef.current?.contains(section)) return;
      const matched = items.find((item) => item.sectionId === section.id);
      if (matched) setActive(matched.id);
    },
    [items]
  );

  return (
    <div ref={containerRef} onFocusCapture={handleFocusCapture} className="flex min-w-0 flex-col gap-8">
      <AppearanceJumpBar items={items} active={active} onJump={jumpTo} />
      <ThisSettingCard />
      <ThemeCard />
      <BackdropCard />
      <SettingsSection
        id={APPEARANCE_SECTION_ID.font}
        title="글꼴"
        description="이 기기에 설치된 글꼴 이름을 적으면 앱이 그 글꼴로 보여요. 앱은 글꼴을 내려받지 않고, 이름이 이 기기에 없으면 시스템 서체로 보여요."
      >
        <FontFamilyRows />
      </SettingsSection>
      <DisplayPrefs />
      <MyThemesCard />
    </div>
  );
}
