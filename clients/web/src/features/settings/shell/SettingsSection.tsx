import { useId, type ReactNode } from "react";
import { Card } from "@/design/ui/card";
import { cn } from "@/design/lib/cn";

// 설정 섹션 (#3578): (제목 + 선택 설명 + 선택 우측 액션) 아래 **카드 하나**. 카드 안은
// `SettingsRow`들이고 행 사이는 선 하나(`settings-card`)다. 제목은 sentence-case 평문이지
// 대문자 라벨이 아니고(SKILL §8) 카드 속 글자보다 작거나 흐리지 않다(#8108). 카드는 `design/ui/Card`(반경 20, 면, rest 그림자)다.

export function SettingsSection({
  title,
  description,
  action,
  children,
  className,
  testId,
  id,
}: {
  title?: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
  id?: string;
}) {
  const headingId = useId();
  const hasHeader = Boolean(title || description || action);
  const focusSection = Boolean(id && !title);
  return (
    <section
      id={id}
      tabIndex={focusSection ? -1 : undefined}
      aria-labelledby={title ? headingId : undefined}
      data-testid={testId}
      className={cn(
        "flex min-w-0 flex-col gap-2",
        id && "scroll-mt-4",
        focusSection && "rounded-2xl focus-visible:focus-ring",
        className
      )}
    >
      {hasHeader ? (
        // 글 칸이 이름 바닥(144)보다 좁아지면 오른쪽의 것이 아래 줄로 내려온다(#8126). 줄이지 않으면 영어 제목이 폭 360에서 글자마다 접힌다.
        <div className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2 px-4">
          <div className={cn("flex flex-1 flex-col gap-px", action ? "min-w-name-floor" : "min-w-0")}>
            {title ? (
              <h2
                id={headingId}
                tabIndex={id ? -1 : undefined}
                className={cn(
                  "break-keep text-body font-semibold text-ink",
                  id && "-mx-1 max-w-full self-start rounded-sm px-1 focus-visible:focus-ring"
                )}
              >
                {title}
              </h2>
            ) : null}
            {description ? (
              <p className="break-keep text-meta text-ink-muted">{description}</p>
            ) : null}
          </div>
          {action ? <div className="max-w-full shrink-0">{action}</div> : null}
        </div>
      ) : null}
      <Card className="settings-card">{children}</Card>
    </section>
  );
}
