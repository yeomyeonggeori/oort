import { CircleAlert, Clock } from "lucide-react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { SCHEDULED_COPY, type PlaceWord } from "@momo/core/features/scheduled/copy";
import {
  bannerRef,
  scheduledBanner,
  type ScheduledPlace as ScheduledBannerPlace,
} from "@momo/core/features/scheduled/model";
import { cn } from "@/design/lib/cn";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { scheduledListPath } from "./scheduledPaths";
import { useScheduled } from "./useScheduled";

// =============================================================================
// 입력창 위의 예약 배너 (UI 명세 1.6, ADR-0208 D8, 시안 7 D8 #6586). 토스트가 금지된 자리에서
// 「다시 찾는 길」은 시간으로 사라지지 않는 지속 띠다(ADR-0182 ③).
//
//   (a) 대기   「이 채널에 예약된 메시지 2개」          neutral · `role="status"` · 시계 아이콘 · `--surface-muted`
//   (b) 스레드 「이 스레드에 예약된 메시지 1개」        스레드 패널은 그 스레드(`rootId`)의 것만 센다
//   (c) 실패   「예약한 메시지 1개를 보내지 못했어요」  위험 어조 · `role="alert"` · 느낌표 아이콘 · `--danger-soft`
//
// 자리와 꼴(시안 7 D8): 카드와 같은 가로 패딩 그릇(채널은 `<form>`, 스레드는 `.p-3`) 안에 서서 왼쪽·오른쪽 끝이
// 카드와 같은 세로줄(차이 0px)이고, 카드 위 8px(`mb-2`), 높이 36(`min-h-composer-banner`), 모서리 14(`rounded-lg`).
// 공용 `InlineBanner`의 기본 모양은 건드리지 않고 이 호출부의 클래스만 덮어쓴다.
//
// 라우터가 없는 호스트(입력창을 라우터 밖에서 그리는 시험)에서는 「보기」 단추를 세우지 않는다: 갈 곳이 없다.
// =============================================================================

/** 입력창 위 띠의 공통 기하(높이 36 · 모서리 14 · 안쪽 12×4 · 세로 가운데). */
export const SCHEDULED_BANNER_BASE_CLASS =
  "min-h-composer-banner items-center gap-2 rounded-lg px-3 py-1 text-meta";

/** 대기 띠 면: 불투명 `--surface-muted`. */
export const SCHEDULED_BANNER_PENDING_CLASS = "bg-surface-muted text-ink";

/** 실패 띠 면: 옅은 위험 면 `--danger-soft`. */
export const SCHEDULED_BANNER_FAILED_CLASS = "bg-danger-soft text-danger";

/**
 * 띠 위 「보기」 단추(높이 28, `Button size="sm"` 알약): `--surface-muted` / `--danger-soft` 위에서 묻히지 않도록
 * 카드 면(`--surface`) 알약으로 띄운다(밝게는 종이 면 + 쉼 그림자 · 어둡게는 카드 면 + 안쪽 1px 하이라이트 `shadow-sm`).
 */
export const SCHEDULED_BANNER_ACTION_CLASS =
  "bg-surface text-ink hover:bg-surface-hover shadow-sm";

interface BannerProps {
  place: ScheduledBannerPlace;
  word: PlaceWord;
  testId: string;
  /** 폭 320 스레드 판처럼 좁은 자리에서는 짧은 문구 키로 일곱 언어 모두 한 줄·높이 36을 지킨다(#6598). */
  narrow?: boolean;
  /** 호스트가 정하는 바깥 여백. 카드 바로 위 8px(`mb-2`)을 호출부가 넘긴다. */
  className?: string;
}

function BannerBody({
  place,
  word,
  testId,
  narrow = false,
  className,
  onOpen,
}: BannerProps & { onOpen?: () => void }) {
  const formatMessage = useFormatMessage();
  const { rows, surface } = useScheduled();
  if (surface === "absent") return null;
  const banner = scheduledBanner(rows, place);
  if (banner === null) return null;
  const failed = banner.tone === "failed";
  const bannerText = bannerRef(banner, word, narrow ? { narrow: true } : undefined);
  return (
    <InlineBanner
      tone={failed ? "error" : "neutral"}
      icon={
        failed ? (
          <CircleAlert className="size-4" />
        ) : (
          <Clock className="size-4 text-ink-muted" />
        )
      }
      // 좁은 칸(320px 스레드 패널)에서 한 줄이 넘으면 두 줄이 비슷한 길이로 접힌다(`text-balance`, `PauseBanner`와 같은
      // 처방): 안 그러면 「1개」나 「못했어요」가 홀로 다음 줄에 남는다(design-review #4215 M3).
      message={<span className="block text-balance">{formatMessage(bannerText.key, bannerText.values as never)}</span>}
      {...(onOpen === undefined
        ? {}
        : {
            actionLabel: formatMessage(SCHEDULED_COPY.banner.action),
            onAction: onOpen,
            actionClassName: SCHEDULED_BANNER_ACTION_CLASS,
          })}
      separator={false}
      className={cn(
        SCHEDULED_BANNER_BASE_CLASS,
        failed ? SCHEDULED_BANNER_FAILED_CLASS : SCHEDULED_BANNER_PENDING_CLASS,
        className
      )}
      testId={testId}
    />
  );
}

function RoutedBanner(props: BannerProps) {
  const navigate = useNavigate();
  return <BannerBody {...props} onOpen={() => navigate(scheduledListPath(props.place))} />;
}

/** 입력창 바로 위 배너. `place`는 채널 화면이면 `{channelId}`, 스레드 패널이면 `{channelId, rootId}`. */
export function ScheduledBanner(props: BannerProps) {
  const inRouter = useInRouterContext();
  return inRouter ? <RoutedBanner {...props} /> : <BannerBody {...props} />;
}
