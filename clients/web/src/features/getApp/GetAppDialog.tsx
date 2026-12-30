import { useEffect, useId, useRef, useState } from "react";
import { Download, Folder } from "lucide-react";
import { AI_HUB_DESKTOP_APP } from "@momo/core/features/ai/aiHubModel";
import { useIsMobileShell } from "@/app/shellNav";
import appIcon from "@/assets/brand/app-icons/app-icon-night-256.png?no-inline";
import { Button } from "@/design/ui/button";
import { POINTER_MODALITY_SELECTOR } from "@/design/focusModality";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "@/design/ui/dialog";
import { QrCode } from "@/design/ui/qr-code";
import { CopyTextButton } from "@/features/recovery/CopyTextButton";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MAC_APP_PAGE, macAppUrl } from "./addresses";
import { closeGetApp, getAppAddress, getAppOpener } from "./getAppStore";
import "./getApp.css";

// =============================================================================
// 「앱 받기」 창 (#8092, owner 2026-12-27 확정 시안 A 「가운데 창」).
//
// 컴퓨터는 맥 앱을 받고, 받기를 누르면 같은 창이 옮기고 여는 두 걸음이 된다. 폰은 아직 스토어에 없어서 받는 법을 글로 말한다. 앱은 여기서
// 로그인을 넘겨받지 않는다: 여는 단추는 앱을 앞으로 부르기만 한다.
// =============================================================================

/** 가로로 눕힌 폰은 폭이 넓어서 브라우저의 이름도 본다. */
const PHONE = /iPhone|iPod|Android.+Mobile/;

function AppIcon({ className }: { className: string }) {
  return <img src={appIcon} alt="" draggable={false} className={className} />;
}

/** 이미 있는 앱을 앞으로 부른다. 「내 도구」의 「oort 앱 열기」와 같은 길이다. */
function OpenApp({ label, quiet }: { label: string; quiet?: "ghost" | "secondary" }) {
  return (
    <Button
      asChild
      size={quiet === "ghost" ? "sm" : "lg"}
      variant={quiet ?? "default"}
      className={quiet === "ghost" ? "mt-marker" : "get-app-main"}
    >
      <a href={AI_HUB_DESKTOP_APP.openUrl} data-testid="get-app-open">
        {label}
      </a>
    </Button>
  );
}

/** 받은 뒤의 두 걸음. */
function Steps() {
  const formatMessage = useFormatMessage();
  const numeral = (step: number) => (
    <b aria-hidden="true" data-numeric className="get-app-numeral bg-primary text-meta font-bold text-on-primary">
      {step}
    </b>
  );
  return (
    <>
      <ol className="get-app-steps text-label font-medium text-ink" data-testid="get-app-steps">
        <li>
          {numeral(1)}
          <span>{formatMessage("getApp.computer.stepMove")}</span>
          <div aria-hidden="true" className="get-app-haul bg-surface-muted text-meta text-ink-muted">
            <span>
              <AppIcon className="get-app-hauled" />
              {formatMessage("getApp.computer.icon")}
            </span>
            <i />
            <span>
              <Folder className="get-app-folder text-icon" />
              {formatMessage("getApp.computer.applications")}
            </span>
          </div>
        </li>
        <li>
          {numeral(2)}
          <span>{formatMessage("getApp.computer.stepOpen")}</span>
        </li>
      </ol>
      <OpenApp label={formatMessage("getApp.computer.open")} />
    </>
  );
}

function OnComputer() {
  const formatMessage = useFormatMessage();
  const [got, setGot] = useState(false);
  const [url, setUrl] = useState(MAC_APP_PAGE);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // 누르기 전에 정해 둔다: 누른 뒤에 물으면 브라우저가 새 탭을 막는다.
  useEffect(() => {
    let live = true;
    void macAppUrl().then((next) => live && setUrl(next));
    return () => {
      live = false;
    };
  }, []);
  // 누른 단추가 없어졌으므로 바뀐 창의 머리에서 다시 읽는다.
  useEffect(() => {
    if (got) titleRef.current?.focus();
  }, [got]);
  return (
    <>
      {got ? null : <AppIcon className="get-app-icon" />}
      <DialogTitle ref={titleRef} tabIndex={-1} className="get-app-title text-display font-bold focus-visible:focus-ring">
        {formatMessage("getApp.window.computer")}
      </DialogTitle>
      {got ? (
        <Steps />
      ) : (
        <>
          <Button asChild size="lg" className="get-app-main">
            <a href={url} target="_blank" rel="noopener noreferrer" onClick={() => setGot(true)} data-testid="get-app-mac">
              <Download aria-hidden="true" />
              {formatMessage("getApp.computer.download")}
            </a>
          </Button>
          <OpenApp label={formatMessage("getApp.window.have")} quiet="ghost" />
          <hr />
          <div className="get-app-scan">
            <QrCode payload={getAppAddress()} label={formatMessage("getApp.qr.label")} testId="get-app-qr" />
            <p className="get-app-note break-keep text-ink-muted">
              <b className="block text-body font-semibold text-ink">{formatMessage("getApp.qr.phone")}</b>
              {formatMessage("getApp.qr.hint")}
            </p>
          </div>
        </>
      )}
    </>
  );
}

function OnPhone({ howId }: { howId: string }) {
  const formatMessage = useFormatMessage();
  const [mac, setMac] = useState(false);
  const macRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (mac) macRef.current?.focus();
  }, [mac]);
  return (
    <>
      <AppIcon className="get-app-icon" />
      <DialogTitle className="get-app-title text-display font-bold">{formatMessage("getApp.window.phone")}</DialogTitle>
      <div id={howId} className="get-app-how break-keep text-ink" data-testid="get-app-how">
        <p className="text-body">{formatMessage("getApp.phone.invite")}</p>
        <p className="get-app-note mt-1 text-ink-muted">{formatMessage("getApp.phone.inviteHow")}</p>
      </div>
      <OpenApp label={formatMessage("getApp.window.have")} quiet="secondary" />
      {mac ? (
        <div className="get-app-on-mac text-label text-ink-muted">
          <p ref={macRef} tabIndex={-1} className="focus-visible:focus-ring">
            {formatMessage("getApp.phone.openOnMac")}
          </p>
          <CopyTextButton
            value={getAppAddress()}
            label={formatMessage("getApp.phone.copy")}
            copiedLabel={formatMessage("getApp.phone.copied")}
            failedLabel={formatMessage("getApp.phone.copyFailed")}
            className="tap-target"
            testId="get-app-copy"
          />
        </div>
      ) : (
        <Button type="button" variant="ghost" className="mt-marker text-body" onClick={() => setMac(true)} data-testid="get-app-on-mac">
          {formatMessage("getApp.phone.onMac")}
        </Button>
      )}
    </>
  );
}

export function GetAppDialog({ open }: { open: boolean }) {
  const narrow = useIsMobileShell();
  const phone = narrow || PHONE.test(navigator.userAgent);
  const howId = useId();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeGetApp()}>
      {/* 닫히면 속이 내려가므로, 다시 열면 처음부터다. */}
      <DialogContent
        opener={getAppOpener()}
        aria-describedby={phone ? howId : undefined}
        className="get-app-window top-1/2 -translate-y-1/2 overflow-hidden"
        data-testid="get-app-window"
        data-on={phone ? "phone" : "computer"}
        onOpenAutoFocus={(event) => {
          // 글쇠로 열면 부품대로 닫기 단추에서 시작한다. 마우스나 손가락으로 열었을 때도 거기 두면 「닫기」 이름표가 저절로 떠서 창에 둔다.
          if (!document.documentElement.matches(POINTER_MODALITY_SELECTOR)) return;
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        <DialogHeader showClose className="get-app-close" />
        <DialogBody className="pt-0">
          <div className="get-app">{phone ? <OnPhone howId={howId} /> : <OnComputer />}</div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
