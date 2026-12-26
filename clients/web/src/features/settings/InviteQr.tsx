import { QrCode } from "@/design/ui/qr-code";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/**
 * 초대 QR과 그 아래 두 줄(ADR-0243 D10). 내용은 붙이는 글에 선 주소와 글자까지 같다. 옛 앱의 스캐너는 이 주소를 모르므로 앱이 아니라
 * 카메라로 찍으라고 말한다. 글은 QR의 폭 안에서 접힌다.
 */
export function InviteQr({ link }: { link: string }) {
  const formatMessage = useFormatMessage();
  return (
    <div className="flex w-min flex-col items-center gap-1 text-center" data-testid="invite-qr-block">
      <QrCode payload={link} label={formatMessage("settings.invite.qrLabel")} testId="invite-qr" />
      <p className="mt-1 break-keep text-balance text-label text-ink">{formatMessage("settings.invite.scanHint")}</p>
      <p className="break-keep text-balance text-meta text-ink-muted">{formatMessage("settings.invite.qrOpen")}</p>
    </div>
  );
}
