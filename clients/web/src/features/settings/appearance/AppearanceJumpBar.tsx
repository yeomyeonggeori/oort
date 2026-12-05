import { useRef, type KeyboardEvent } from "react";
import type { AppearanceCardId } from "@momo/core/design/customizeMap";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { AppearanceJumpItem } from "./appearanceSections";

// 설정 › 모양 맨 위의 건너뛰기 줄(#6371, 시안 4 C2).
//
// 색상 카드가 길어 아래 묶음(배경 · 글꼴 · 대화 표시 · 내 테마)이 보이지 않던 것을 한 번에 건너간다.
// 설정 본문 판(`--sheet`) 위에 서므로 비활성 알약은 시트 문법(`variant="ghost"` + `bg-surface shadow-sm`)을 써서
// 바닥과 1.01로 묻히지 않게 하고, 활성 알약은 `variant="default"`(잉크 채움)로 시안 4 C2와 맞춘다.
// 방향키(←→↑↓)와 Home/End는 목록 안에서만 순환해 처음·마지막 항목에서 초점이 밖으로 새지 않고,
// Tab/Shift+Tab은 자연스럽게 바깥 흐름으로 이어진다. Enter/Space는 네이티브 버튼 클릭으로 대상 묶음에 도착한다.

export function AppearanceJumpBar({
  items,
  active,
  onJump,
}: {
  items: readonly AppearanceJumpItem[];
  active: AppearanceCardId;
  onJump: (id: AppearanceCardId) => void;
}) {
  const t = useFormatMessage();
  const buttonRefs = useRef<Partial<Record<AppearanceCardId, HTMLButtonElement | null>>>({});

  if (items.length === 0) return null;

  function onKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = event.key === "ArrowRight" || event.key === "ArrowDown";
    const prev = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const home = event.key === "Home";
    const end = event.key === "End";
    if (!next && !prev && !home && !end) return;

    const focused = items.findIndex((item) => buttonRefs.current[item.id] === document.activeElement);
    if (focused < 0) return;

    event.preventDefault();
    const targetIndex = home
      ? 0
      : end
        ? items.length - 1
        : next
          ? (focused + 1) % items.length
          : (focused - 1 + items.length) % items.length;
    buttonRefs.current[items[targetIndex].id]?.focus();
  }

  return (
    <nav
      aria-label={t("settings.appearance.jumpNavLabel")}
      data-testid="appearance-jump-bar"
      className="min-w-0"
    >
      <ul className="m-0 flex min-w-0 list-none flex-wrap gap-2 p-0" onKeyDown={onKeyDown}>
        {items.map((item) => {
          const isActive = item.id === active;
          return (
            <li key={item.id} className="min-w-0">
              <Button
                ref={(el) => {
                  buttonRefs.current[item.id] = el;
                }}
                type="button"
                variant={isActive ? "default" : "ghost"}
                size="sm"
                aria-current={isActive ? "location" : undefined}
                data-testid={`appearance-jump-${item.id}`}
                onClick={() => onJump(item.id)}
                className={cn(
                  "max-w-full font-medium",
                  !isActive && "bg-surface shadow-sm hover:bg-surface-hover"
                )}
              >
                {t(item.labelKey)}
              </Button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
