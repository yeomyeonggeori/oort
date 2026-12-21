import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import type { MessageService } from "@momo/core/i18n/types";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { encodeQr, qrModulePath } from "@momo/core/lib/qr";
import {
  confirmDeviceLinkSas,
  DEVICE_LINK_POLL_INTERVAL_MS,
  getDeviceLink,
  issueDeviceLink,
  type DeviceLinkDevice,
  type DeviceLinkIssue,
} from "@momo/core/features/auth/deviceLink";
import { Button } from "@/design/ui/button";
import { InlineBanner } from "@/features/common/States";
import { CopyButton } from "./SettingsFields";
import { currentAccountKey } from "@/app/queryClient";
import { getCurrentSlot } from "@/lib/session";
import { readDeviceLinkLive, writeDeviceLinkLive } from "./deviceLinkLive";
import { BlockedReason } from "@/features/common/BlockedReason";

// Reading this as: settings / first-run for internal team users on web+Tauri,
// density 6/10, motion 2/10.

type Phase = "idle" | "pending" | "awaitingConfirm" | "connected" | "expired";

const COUNTDOWN_TICK_MS = 1_000;
const ANNOUNCE_SECONDS = 30;
const POLL_BACKOFF_CAP_MS = 16_000;
const OFFLINE_REASON_ID = "device-link-offline-reason";

function failureCopy(formatMessage: MessageService["formatMessage"], error: unknown): string {
  if (error instanceof NetworkError) return networkErrorMessage(formatMessage, error);
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return formatMessage("settings.deviceLink.confirmNotUsed");
    }
    if (error.status === 400) {
      return formatMessage("settings.deviceLink.confirmRejected");
    }
    if (error.status === 403) {
      return formatMessage("settings.deviceLink.humanOnly");
    }
    if (error.status === 429) {
      return formatMessage("settings.deviceLink.tooMany");
    }
  }
  return formatMessage("settings.deviceLink.createFailed");
}

function announceBand(remaining: number): number {
  if (remaining <= 0) return 0;
  return Math.ceil(remaining / ANNOUNCE_SECONDS) * ANNOUNCE_SECONDS;
}

function toIssued(live: {
  id: string;
  expiresAt: number;
  deepLink?: string;
  sas?: string;
}): DeviceLinkIssue {
  return {
    id: live.id,
    token: "",
    expiresAt: live.expiresAt,
    deepLink: live.deepLink ?? "",
    ...(live.sas ? { sas: live.sas } : {}),
  };
}

function persistLiveWithoutVoucher(
  slot: number,
  extra?: {
    sas?: string;
    confirmed?: boolean;
  }
): void {
  const live = readDeviceLinkLive(slot);
  if (!live) return;
  writeDeviceLinkLive(
    {
      id: live.id,
      expiresAt: live.expiresAt,
      ...(extra?.sas ?? live.sas ? { sas: extra?.sas ?? live.sas } : {}),
      ...(extra?.confirmed || live.confirmed ? { confirmed: true } : {}),
    },
    slot
  );
}

// icon-system-exception(ADR-0172): this SVG is a data matrix of the deep link,
// not a function glyph. Lucide `QrCode` is a 16px icon and cannot encode a payload.
function DeviceLinkQr({ payload }: { payload: string }) {
  const formatMessage = useFormatMessage();
  const encoded = useMemo(() => encodeQr(payload), [payload]);
  const path = useMemo(() => qrModulePath(encoded.modules), [encoded]);
  return (
    <svg
      role="img"
      aria-label={formatMessage("settings.deviceLink.qrAria")}
      viewBox={`0 0 ${path.viewBox} ${path.viewBox}`}
      className="qr-well shrink-0"
      data-qr-modules={String(path.viewBox)}
      data-testid="device-link-qr"
      shapeRendering="crispEdges"
    >
      <path d={path.d} fill="currentColor" />
    </svg>
  );
}

function filledCreate(phase: Phase): boolean {
  return phase === "idle" || phase === "expired";
}

export function DeviceLinkCard({
  offline = false,
  onLinked,
  autoCreate = false,
  embedded = false,
}: {
  offline?: boolean;
  /** Settings list re-fetches GET /v1/auth/devices. The list is the persistent card. */
  onLinked?: () => void;
  /**
   * 첫 대화 채널 카드(#2818)의 [QR 만들기]가 이 카드를 연다. 거기서 한 번 더
   * 「QR 만들기」를 누르게 하지 않으려고 마운트 때 한 번 발급한다. 살아 있는
   * 연결(`readDeviceLinkLive`)이 있으면 발급하지 않고 복원을 따른다. 발급·확인·
   * TTL 호출은 그대로다(ADR-0180 계약 불변).
   */
  autoCreate?: boolean;
  /** 채널 카드 안: 머리 「폰 연결」은 카드 문장이 이미 말하므로 뺀다. */
  embedded?: boolean;
}) {
  const [accountSlot] = useState(getCurrentSlot);
  const formatMessage = useFormatMessage();
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  const [phase, setPhase] = useState<Phase>("idle");
  const [issued, setIssued] = useState<DeviceLinkIssue | null>(null);
  const [device, setDevice] = useState<DeviceLinkDevice | undefined>(undefined);
  const [remaining, setRemaining] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const liveIdRef = useRef<string | null>(null);
  const onLinkedRef = useRef(onLinked);
  onLinkedRef.current = onLinked;
  // StrictMode가 effect를 두 번 부르는 개발 빌드에서도 발급은 한 번이다.
  const autoCreatedRef = useRef(false);
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;

  function markLinked(nextDevice?: DeviceLinkDevice, slot: number = accountSlot): void {
    writeDeviceLinkLive(null, slot);
    if (nextDevice) setDevice(nextDevice);
    setConfirmed(true);
    setPhase("connected");
    onLinkedRef.current?.();
  }

  useEffect(() => {
    const slot = accountSlot;
    const live = readDeviceLinkLive(slot);
    if (!live) return;
    let cancelled = false;
    liveIdRef.current = live.id;
    void getDeviceLink(live.id)
      .then((status) => {
        if (cancelled || liveIdRef.current !== live.id) return;
        setIssued(toIssued(live));
        if (status.status === "consumed") {
          setDevice(status.device);
          if (live.sas && !live.confirmed) {
            persistLiveWithoutVoucher(slot, {
              ...(live.sas ? { sas: live.sas } : {}),
            });
            setConfirmed(false);
            setPhase("awaitingConfirm");
          } else {
            // Confirmed (or no SAS) belongs on GET /v1/auth/devices. Clearing
            // live and staying idle is what makes reload read the list, not
            // a component-local connected card (ADR-0182 D3).
            writeDeviceLinkLive(null, slot);
            onLinkedRef.current?.();
          }
        } else if (status.status === "expired" || Date.now() >= live.expiresAt) {
          writeDeviceLinkLive(null, slot);
          setPhase("expired");
        } else {
          setConfirmed(false);
          setPhase("pending");
          setRemaining(
            Math.max(0, Math.ceil((live.expiresAt - Date.now()) / 1_000))
          );
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (Date.now() >= live.expiresAt) {
          writeDeviceLinkLive(null, slot);
          setPhase("expired");
        } else if (embeddedRef.current) {
          // 채널 카드 안에는 자기 「QR 만들기」가 없다. 복원이 실패한 채 idle로
          // 두면 「만들고 있습니다」가 끝없이 거짓이 된다. 사유를 말하고 다시
          // 만들기를 세운다(#2818 design-review R3 M3-1).
          setBanner(failureCopy(formatMessageRef.current, error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accountSlot]);

  useEffect(() => {
    if (!autoCreate || autoCreatedRef.current) return;
    // 오프라인이면 발급을 미룬다(카드는 오프라인 사유를 말한다). 다시 연결되면
    // 이 effect가 다시 돌아 한 번 발급한다.
    if (offline) return;
    autoCreatedRef.current = true;
    if (readDeviceLinkLive(accountSlot)) return;
    void create();
    // create는 매 렌더 새 함수라 의존에 넣으면 다시 발급한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline, accountSlot]);

  useEffect(() => {
    if (phase !== "pending" || !issued) return;
    const slot = accountSlot;
    const id = issued.id;
    liveIdRef.current = id;
    let cancelled = false;
    let delay = DEVICE_LINK_POLL_INTERVAL_MS;
    let failures = 0;
    let timer = 0;
    const poll = async () => {
      if (cancelled || liveIdRef.current !== id) return;
      try {
        const status = await getDeviceLink(id);
        if (cancelled || liveIdRef.current !== id) return;
        failures = 0;
        delay = DEVICE_LINK_POLL_INTERVAL_MS;
        if (status.status === "consumed") {
          setDevice(status.device);
          if (issued.sas && !confirmed) {
            persistLiveWithoutVoucher(slot, {
              ...(issued.sas ? { sas: issued.sas } : {}),
            });
            setPhase("awaitingConfirm");
          } else {
            markLinked(status.device, slot);
          }
          return;
        }
        if (status.status === "expired") {
          writeDeviceLinkLive(null, slot);
          setPhase("expired");
          return;
        }
      } catch (error) {
        if (cancelled || liveIdRef.current !== id) return;
        failures += 1;
        const copy = failureCopy(formatMessageRef.current, error);
        setBanner((prev) => (prev === copy ? prev : copy));
        if (Date.now() >= issued.expiresAt) {
          writeDeviceLinkLive(null, slot);
          setPhase("expired");
          return;
        }
        delay = Math.min(
          DEVICE_LINK_POLL_INTERVAL_MS * 2 ** failures,
          POLL_BACKOFF_CAP_MS
        );
      }
      timer = window.setTimeout(() => {
        void poll();
      }, delay);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, issued, confirmed, accountSlot]);

  useEffect(() => {
    if (phase !== "pending" || !issued) return;
    const slot = accountSlot;
    const tick = () => {
      const left = Math.max(0, Math.ceil((issued.expiresAt - Date.now()) / 1_000));
      setRemaining(left);
      if (left <= 0) {
        writeDeviceLinkLive(null, slot);
        setPhase("expired");
      }
    };
    tick();
    const timer = window.setInterval(tick, COUNTDOWN_TICK_MS);
    return () => window.clearInterval(timer);
  }, [phase, issued, accountSlot]);

  const liveBand = phase === "pending" ? announceBand(remaining) : null;

  async function create(): Promise<void> {
    if (offline || busy) return;
    const startedAccountKey = currentAccountKey();
    const startedSlot = getCurrentSlot();
    setBanner(null);
    setBusy(true);
    try {
      const next = await issueDeviceLink();
      if (currentAccountKey() !== startedAccountKey) return;
      liveIdRef.current = next.id;
      writeDeviceLinkLive(
        {
          id: next.id,
          expiresAt: next.expiresAt,
          deepLink: next.deepLink,
          ...(next.sas ? { sas: next.sas } : {}),
        },
        startedSlot
      );
      setIssued(next);
      setDevice(undefined);
      setConfirmed(false);
      setPhase("pending");
      setRemaining(
        Math.max(0, Math.ceil((next.expiresAt - Date.now()) / 1_000))
      );
    } catch (error) {
      if (currentAccountKey() !== startedAccountKey) return;
      setBanner(failureCopy(formatMessage, error));
    } finally {
      if (currentAccountKey() === startedAccountKey) setBusy(false);
    }
  }

  async function confirm(): Promise<void> {
    if (!issued || confirmBusy) return;
    const startedAccountKey = currentAccountKey();
    const startedSlot = getCurrentSlot();
    setBanner(null);
    setConfirmBusy(true);
    try {
      await confirmDeviceLinkSas(issued.id);
      if (currentAccountKey() !== startedAccountKey) {
        writeDeviceLinkLive(null, startedSlot);
        return;
      }
      markLinked(device, startedSlot);
    } catch (error) {
      if (currentAccountKey() !== startedAccountKey) return;
      setBanner(failureCopy(formatMessage, error));
    } finally {
      if (currentAccountKey() === startedAccountKey) setConfirmBusy(false);
    }
  }

  const showQr = phase === "pending" && issued;
  const showSas =
    Boolean(issued?.sas) && !confirmed && phase === "awaitingConfirm";
  const createLabel = busy
    ? formatMessage("settings.deviceLink.creating")
    : phase === "expired"
      ? formatMessage("settings.deviceLink.recreate")
      : formatMessage("settings.deviceLink.create");
  const body =
    phase === "connected"
      ? device
        ? formatMessage("settings.deviceLink.connectedNamed", { name: device.name })
        : formatMessage("common.state.connected")
      : phase === "awaitingConfirm"
        ? device
          ? formatMessage("settings.deviceLink.usedByNamed", { name: device.name })
          : formatMessage("settings.deviceLink.used")
        : phase === "expired"
          ? formatMessage("settings.deviceLink.expired")
          : phase === "pending"
            ? formatMessage("settings.deviceLink.pending")
            : embedded && !banner
              ? // 띠의 [QR 만들기]가 이미 발급을 걸었다. 여기서 버튼을 약속하지 않는다.
                offline
                ? formatMessage("settings.deviceLink.embeddedOffline")
                : formatMessage("settings.deviceLink.embeddedCreating")
              : formatMessage("settings.deviceLink.idle");

  return (
    <div
      className={
        // 설정 > 기기에서는 이미 「폰 연결」 카드 안이다(#3578): 상자를 한 겹 더 두르지 않는다.
        // 채널 카드 안(`embedded`)은 자기 상자가 이 상자다.
        embedded
          ? "flex min-w-0 flex-col items-start gap-3 rounded-md border border-line bg-surface-raised p-4 shadow-sm"
          : "flex min-w-0 flex-col items-start gap-3 p-4"
      }
      data-testid="device-link-card"
    >
      <p
        className="break-keep text-body text-ink-muted"
        data-testid={
          phase === "connected"
            ? "device-link-connected"
            : phase === "expired"
              ? "device-link-expired"
              : phase === "awaitingConfirm"
                ? "device-link-awaiting-confirm"
                : phase === "pending"
                  ? "device-link-pending"
                  : undefined
        }
      >
        {body}
      </p>

      {offline && (
        <InlineBanner
          tone="neutral"
          message={<BlockedReason frame="createQrLater" />}
          messageId={OFFLINE_REASON_ID}
          testId="device-link-offline"
          separator={false}
        />
      )}
      {banner && (
        <InlineBanner
          tone="error"
          message={banner}
          testId="device-link-banner"
          separator={false}
        />
      )}

      {showQr && issued && (
        <div className="flex min-w-0 flex-col items-start gap-3">
          <DeviceLinkQr payload={issued.deepLink} />
          <p
            className="font-mono text-body text-ink"
            data-numeric
            data-testid="device-link-countdown"
            aria-hidden="true"
          >
            {formatMessage("settings.deviceLink.remaining", { seconds: remaining })}
          </p>
          <p
            className="sr-only"
            aria-live="polite"
            data-testid="device-link-countdown-live"
          >
            {liveBand ? formatMessage("settings.deviceLink.remaining", { seconds: liveBand }) : ""}
          </p>
          <div className="self-start">
            <CopyButton
              value={issued.deepLink}
              words={{
                label: formatMessage("settings.copy.label"),
                copiedLabel: formatMessage("settings.copy.copied"),
                name: formatMessage("settings.deviceLink.copyName"),
                copiedName: formatMessage("settings.deviceLink.copiedName"),
                failed: formatMessage("settings.copy.failed"),
              }}
              testId="device-link-copy"
            />
          </div>
        </div>
      )}

      {showSas && issued?.sas && (
        <div className="flex min-w-0 flex-col items-start gap-2">
          <div
            role="group"
            className="flex items-center gap-2"
            data-testid="device-link-sas"
            aria-label={formatMessage("settings.deviceLink.sasAria", { sas: issued.sas })}
          >
            {issued.sas.split("").map((digit, index) => (
              <span
                key={`${issued.id}-${index}`}
                data-numeric
                className="font-mono text-display font-semibold text-ink"
              >
                {digit}
              </span>
            ))}
          </div>
          <Button
            type="button"
            size="default"
            className="self-start"
            onClick={() => void confirm()}
            aria-busy={confirmBusy || undefined}
            data-testid="device-link-confirm-sas"
          >
            {confirmBusy ? formatMessage("common.state.checking") : formatMessage("settings.deviceLink.confirmSas")}
          </Button>
        </div>
      )}

      {/* 채널 카드 안: 띠의 [QR 만들기]가 이미 발급을 걸었다. 첫 발급이 도는 동안
          (phase가 아직 idle) 두 번째 버튼을 띄우지 않는다. 만료와 발급 실패
          (banner)에서만 다시 만들기가 선다. */}
      {(!embedded || phase === "expired" || (phase === "idle" && !busy && banner !== null)) && (
        <Button
          type="button"
          size="default"
          variant={filledCreate(phase) ? "default" : "outline"}
          className={offline ? "self-start opacity-50" : "self-start"}
          onClick={() => void create()}
          aria-busy={busy || undefined}
          aria-disabled={offline || undefined}
          aria-describedby={offline ? OFFLINE_REASON_ID : undefined}
          data-testid="device-link-create"
        >
          {createLabel}
        </Button>
      )}
    </div>
  );
}
