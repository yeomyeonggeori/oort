import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { ComettoFace } from "@/features/onboarding/guide/ComettoFace";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { cn } from "@/design/lib/cn";
import { lazyScreen } from "@/features/common/lazyScreen";
import { Skeleton } from "@/features/common/States";
import {
  collapsePhoneLinkCard,
  dismissPhoneLinkCard,
  readPhoneLinkCard,
  subscribePhoneLinkCard,
} from "./phoneLinkCardStore";
import { PHONE_LINK_CARD_KEYS, PHONE_LINK_SETTINGS_HREF } from "./phoneLinkCard";

// Reading this as: first-conversation channel band for internal team users on
// web+Tauri, density 6/10, motion 1/10.

// =============================================================================
// 「폰에서도」 채널 카드 (#2818, ADR-0193 D7).
//
// 예전 전체 화면 단계(`PhoneLinkFirstRun`)를 첫 대화 채널의 컴포저 바로 위 띠로
// 내렸다. 자리는 타임라인 아래라 오프너를 가리지 않는다. 시안은 온보딩 2.0 D5
// `.kband`(코메토 52 · 띠 반경 14 · 안쪽 8/14/8/8 · 틈 12 · 버튼 34)다.
//
// 지속 카드(ADR-0182 ③): 사용자가 치울 때까지 남는다. 시간으로 사라지지 않는다.
// 문장 칸은 role="status"다: 대기 → 열림 → 연결됨의 문장 바뀜이 읽힌다. 처음
// 나타날 때의 낭독은 스크린리더마다 다르다(삽입된 라이브 영역은 흔히 조용하다).
// =============================================================================

// 연결 카드와 QR 그리기는 이 카드가 설 때 따로 받는다(#4253): 채널을 여는 모든 사람이 기다릴 것이 아니다. 단추를 누를 때는 이미 와 있다.
const DeviceLinkCard = lazyScreen(() => import("@/features/settings/DeviceLinkCard").then((m) => m.DeviceLinkCard), {
  waiting: <Skeleton ready={false} rows={3} className="w-full" />,
});

type Face = "idle" | "sleepy" | "happy";

// 코메토는 킥오프 띠(#2817)와 같은 `ComettoFace`다: 한 자리에서 같은 그림이
// 표정만 바꾼다(ADR-0193 D11). 바깥 상자가 `data-expression`을 남겨 시험과
// 캡처가 상태를 잰다. 그림은 장식이고 상태는 옆 문장이 말한다.
function BandCometto({ face, small = false }: { face: Face; small?: boolean }) {
  return (
    <span
      className="flex shrink-0"
      data-testid="phone-link-card-cometto"
      data-expression={face}
      aria-hidden="true"
    >
      <ComettoFace expression={face} size={small ? "band-small" : "band"} />
    </span>
  );
}

const bandActionClass = "h-band-action px-3 text-body font-semibold";

/**
 * 카드의 겉모양(#6840). `band`는 예전 컴포저 위 코메토 띠(지금은 쓰는 곳 없이 남은 기본값), `card`는 첫 대화의
 * 「시작 카드」 묶음 안의 모양이다: 코메토 대신 폰 오브제(ADR-0193 D22 — 코메토는 환영 장 · 킥오프 띠에만),
 * 다른 시작 카드와 같은 테두리 카드. 동작 · 문장 · 초점 · 저장소는 두 모양이 같다.
 */
export type PhoneLinkCardLook = "band" | "card";

function CardArt({ look, face, small = false }: { look: PhoneLinkCardLook; face: Face; small?: boolean }) {
  if (look === "card") return <ObjetSlot name="phone" size="small" />;
  return <BandCometto face={face} small={small} />;
}

export function PhoneLinkChannelCard({
  workspaceId,
  onDismissed,
  offline = false,
  look = "band",
}: {
  workspaceId: string;
  /** 겉모양. 시작 카드 묶음 안에서는 `card`. */
  look?: PhoneLinkCardLook;
  /** 연결이 끊기면 기기 연결 카드가 발급 대신 오프라인 사유를 말한다. */
  offline?: boolean;
  /** 마지막 [닫기] 뒤 포커스를 돌려줄 자리(컴포저). */
  onDismissed?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const stored = useSyncExternalStore(
    subscribePhoneLinkCard,
    () => readPhoneLinkCard(workspaceId),
    () => readPhoneLinkCard(workspaceId)
  );
  const [open, setOpen] = useState(false);
  const [linked, setLinked] = useState(false);
  const settingsLinkRef = useRef<HTMLAnchorElement | null>(null);
  // [나중에]를 누른 버튼이 사라지므로, 포커스를 접힌 줄의 「설정 › 기기」로 옮긴다.
  const focusSettingsRef = useRef(false);
  // [QR 만들기]·연결 성공도 누른 컨트롤을 치운다. 포커스가 body로 떨어지지 않게
  // 다음 자리를 정한다: 열리면 QR 영역, 연결되면 [닫기](design-review H2).
  const sectionRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const focusNextRef = useRef<"body" | "close" | null>(null);
  useEffect(() => {
    if (focusSettingsRef.current && settingsLinkRef.current) {
      focusSettingsRef.current = false;
      settingsLinkRef.current.focus();
    }
    const next = focusNextRef.current;
    const target = next === "body" ? bodyRef.current : next === "close" ? closeRef.current : null;
    if (target) {
      focusNextRef.current = null;
      target.focus();
    }
  });

  const standing = stored === "pending";
  useEffect(() => {
    if (standing) void DeviceLinkCard.preload();
  }, [standing]);

  // 연결 성공은 저장소에 곧바로 dismissed로 쓴다(다시 서지 않는다). 이번 화면
  // 에서는 기쁨 띠가 [닫기]를 누를 때까지 남는다(③ 무기한, 사용자 해제).
  if (!linked && stored !== "pending" && stored !== "collapsed") return null;

  const later = () => {
    setOpen(false);
    focusSettingsRef.current = true;
    collapsePhoneLinkCard(workspaceId);
  };

  const close = () => {
    setLinked(false);
    dismissPhoneLinkCard(workspaceId);
    onDismissed?.();
  };

  if (!linked && stored === "collapsed") {
    const linkSlot = "\uFFFC";
    const [beforeLink, afterLink] = formatMessage(
      "connect.phoneLinkCard.collapsed", { link: linkSlot }
    ).split(linkSlot);
    return (
      <div
        className={cn(
          "flex items-center gap-3 rounded-lg py-1 pl-2 pr-1",
          look === "card" ? "border border-dashed border-line" : "cometto-band"
        )}
        data-testid="phone-link-card-collapsed"
        data-look={look}
      >
        <CardArt look={look} face="sleepy" small />
        <p role="status" className="min-w-0 flex-1 break-keep text-body text-ink-muted">
          {beforeLink}
          <Link
            ref={settingsLinkRef}
            to={PHONE_LINK_SETTINGS_HREF}
            className="touch-target press rounded-sm text-ink underline underline-offset-2 hover:text-ink-muted focus-visible:focus-ring"
            data-testid="phone-link-card-settings"
          >
            {formatMessage(PHONE_LINK_CARD_KEYS.settingsLink)}
          </Link>
          {afterLink}
        </p>
        <Button
          type="button"
          variant="ghost"
          className={cn(bandActionClass, "text-ink-muted")}
          onClick={close}
          data-testid="phone-link-card-close"
        >
          {formatMessage(PHONE_LINK_CARD_KEYS.close)}
        </Button>
      </div>
    );
  }

  const face: Face = linked ? "happy" : "idle";
  const title = linked
    ? PHONE_LINK_CARD_KEYS.linkedTitle
    : open
      ? PHONE_LINK_CARD_KEYS.openTitle
      : PHONE_LINK_CARD_KEYS.title;
  // 열린 동안에는 재진입 안내를 빼고 QR 카드의 문장에 자리를 준다(design-review M6).
  const detail = linked
    ? PHONE_LINK_CARD_KEYS.linkedDetail
    : open
      ? null
      : PHONE_LINK_CARD_KEYS.detail;

  return (
    <section
      ref={sectionRef}
      className={cn(
        "flex flex-col gap-3 rounded-lg py-2 pl-2",
        look === "card" ? "border border-line bg-surface pr-2" : "cometto-band bg-surface-muted pr-card"
      )}
      aria-label={formatMessage("connect.phoneLinkCard.label")}
      data-testid="phone-link-card"
      data-state={linked ? "linked" : open ? "open" : "idle"}
      data-look={look}
    >
      <div className="flex flex-wrap items-center gap-3">
        <CardArt look={look} face={face} />
        <div role="status" className="min-w-0 flex-1 break-keep">
          <p className="text-body font-semibold text-ink">{formatMessage(title)}</p>
          {detail && <p className="text-meta text-ink-muted">{formatMessage(detail)}</p>}
        </div>
        <ButtonRow className="cometto-band-actions shrink-0">
          {linked ? (
            <Button
              ref={closeRef}
              type="button"
              variant="ghost"
              className={cn(bandActionClass, "text-ink-muted")}
              onClick={close}
              data-testid="phone-link-card-close"
            >
              {formatMessage(PHONE_LINK_CARD_KEYS.close)}
            </Button>
          ) : (
            <>
              {!open && (
                <Button
                  type="button"
                  className={bandActionClass}
                  onClick={() => {
                    focusNextRef.current = "body";
                    setOpen(true);
                  }}
                  data-testid="phone-link-card-create"
                >
                  {formatMessage(PHONE_LINK_CARD_KEYS.create)}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                className={cn(bandActionClass, "text-ink-muted")}
                onClick={later}
                data-testid="phone-link-card-later"
              >
                {formatMessage(PHONE_LINK_CARD_KEYS.later)}
              </Button>
            </>
          )}
        </ButtonRow>
      </div>
      {open && !linked && (
        <div
          ref={bodyRef}
          tabIndex={-1}
          className="cometto-band-body flex min-w-0 flex-col items-start rounded-lg focus-visible:focus-ring"
          data-testid="phone-link-card-body"
        >
          <DeviceLinkCard
            autoCreate
            embedded
            offline={offline}
            onLinked={() => {
              // 연결 성공은 폴링이 부를 수도 있다(사람이 누르지 않은 순간). 포커스가
              // 이 카드 안에 있었을 때만 [닫기]로 옮긴다. 컴포저에서 쓰던 입력을
              // 빼앗지 않는다(design-review R2 H2-R). 밖이면 role="status" 문장이
              // 연결됨을 말한다. 판정은 QR 영역이 사라지기 전, 여기서 한다.
              const active = document.activeElement;
              focusNextRef.current =
                active instanceof Node && sectionRef.current?.contains(active)
                  ? "close"
                  : null;
              setLinked(true);
              setOpen(false);
              dismissPhoneLinkCard(workspaceId);
            }}
          />
        </div>
      )}
    </section>
  );
}
