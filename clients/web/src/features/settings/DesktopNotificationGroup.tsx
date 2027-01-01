import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { MessageArgs, MessageKey, MessageService } from "@momo/core/i18n";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { isDesktop, openNotificationSettings } from "@/lib/tauri";
import { readBrowserPermission } from "@/features/notifications/browserNotify";
import { CHIP_CLASS } from "@/features/common/chip";
import { InlineBanner, Skeleton } from "@/features/common/States";
import {
  readDesktopNotificationPermission,
  requestDesktopNotificationPermission,
  type DesktopNotificationPermissionView,
} from "@/features/notifications/permission";
import {
  setDesktopNotificationKind,
  useDesktopNotificationKinds,
  type DesktopNotifyKind,
} from "@/features/notifications/preference";
import { Switch } from "@/design/ui/switch";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";

// Design Read: settings for internal team users on web+Tauri, density 6/10,
// motion 2/10.
//
// Permission copy follows buzz's group (Desktop / request / blocked /
// unsupported) with Korean house sentences. Sound pickers are out of scope.
// denied is OS notification permission inside the Tauri shell, never a browser
// Notification API prompt (`permission.ts`).

/** 로컬 칸·기한 확인은 데스크탑 앱만 신호를 갖는다. 브라우저 탭에서는 스위치가 아니라 안내다. */
const DESKTOP_ONLY_KINDS: ReadonlySet<string> = new Set(["pane-waiting", "work-mine-done", "reminder"]);

export type NotificationSurface = "desktop" | "browser";

/** 독 배지 열의 모습: 수에 들어가는 종류, 세지 않는 종류, 사람이 켜는 종류(DM). */
type DockCell = "counted" | "never" | "dm";
/** 폰 푸시 열은 정보뿐이다(폰 설정은 #3342). */
type PhoneCell = "phone" | "desktop-only" | "soon";

/** 값이 없는 문구의 사전 키(이 표는 값을 끼우지 않는다). */
type PlainMessageKey = {
  [K in MessageKey]: MessageArgs[K] extends Record<string, never> ? K : never;
}[MessageKey];

export interface DesktopNotificationKindRow {
  /** 이 기기에 저장되는 스위치. 없으면 OS 알림 열도 「곧 열려요」. */
  id: DesktopNotifyKind | null;
  copyKeys: { name: PlainMessageKey; summary: PlainMessageKey };
  /** 생략하면 독 배지는 세지 않는다(`dockCellText` 의 마지막 줄). */
  dock?: DockCell;
  /** 생략하면 「곧 열려요」: 폰의 종류별 스위치는 서버 저장소(알림 설정 v2, #4494)가 생겨야 열린다. */
  phone?: PhoneCell;
}

function rowText(
  row: DesktopNotificationKindRow,
  formatMessage: MessageService["formatMessage"]
): { name: string; description: string } {
  return {
    name: formatMessage(row.copyKeys.name),
    description: formatMessage(row.copyKeys.summary),
  };
}

function phoneCellText(
  row: DesktopNotificationKindRow,
  formatMessage: MessageService["formatMessage"]
): string {
  const cell = row.phone ?? "phone";
  if (cell === "desktop-only") {
    return formatMessage("settings.desktopNotif.desktopOnly");
  }
  return formatMessage("settings.desktopNotif.phoneSoon");
}

// 종류 × 채널 표(#3339 시안 8번). 기본값은 preference.ts가 갖는다.
export const DESKTOP_NOTIFICATION_KIND_ROWS: ReadonlyArray<DesktopNotificationKindRow> = [
  {
    id: "approval",
    copyKeys: {
      name: "settings.desktopNotif.approvalName",
      summary: "settings.desktopNotif.approvalDesc",
    },
    dock: "counted",
    phone: "phone",
  },
  {
    id: "pane-waiting",
    copyKeys: {
      name: "settings.desktopNotif.paneWaitingName",
      summary: "settings.desktopNotif.paneWaitingDesc",
    },
    dock: "counted",
    phone: "desktop-only",
  },
  {
    id: "mention",
    copyKeys: {
      name: "settings.desktopNotif.mentionName",
      summary: "settings.desktopNotif.mentionDesc",
    },
    dock: "counted",
    phone: "phone",
  },
  // 따라가는 스레드의 새 답글(#4890). 폰 푸시는 서버가 이미 보내지만 폰에서 끄는 스위치는 서버 저장소(알림 설정 v2, #4494)가
  // 생겨야 해서 이 칸은 「곧 열려요」다. 독 배지·메뉴 막대 표시는 센다(#5660 — 서버 #5667의 읽음 투영 값).
  {
    id: "thread-reply",
    copyKeys: {
      name: "settings.notifications.threadReplyName",
      summary: "settings.notifications.threadReplyDescription",
    },
    dock: "counted",
  },
  {
    id: "work-mine-done",
    copyKeys: {
      name: "settings.desktopNotif.workMineDoneName",
      summary: "settings.desktopNotif.workMineDoneDesc",
    },
    dock: "never",
    phone: "phone",
  },
  {
    id: null,
    copyKeys: {
      name: "settings.desktopNotif.teamWorkDoneName",
      summary: "settings.desktopNotif.teamWorkDoneDesc",
    },
    dock: "never",
    phone: "soon",
  },
  {
    id: "dm",
    copyKeys: {
      name: "settings.desktopNotif.dmName",
      summary: "settings.desktopNotif.dmDesc",
    },
    dock: "dm",
    phone: "phone",
  },
  {
    id: "reminder",
    copyKeys: {
      name: "settings.desktopNotif.reminderName",
      summary: "settings.desktopNotif.reminderDesc",
    },
    dock: "never",
    phone: "soon",
  },
];

export function DesktopNotificationPermissionPanel({
  permission,
  requesting,
  onRequest,
  unsupportedReasonId,
  surface = "desktop",
  onOpenSettings,
}: {
  surface?: NotificationSurface;
  permission: DesktopNotificationPermissionView | "loading";
  requesting: boolean;
  onRequest: () => void;
  /** Shared lock reason for the kind toggles when this surface cannot notify. */
  unsupportedReasonId?: string;
  /**
   * 데스크탑 앱에서 OS가 막았을 때(`denied`) 「시스템 설정 열기」(#2684). macOS는 한 번 정한 앱에 다시 묻지 않아서
   * 「알림 켜기」 단추가 아무것도 못 한다 — 길은 시스템 설정뿐이다. 브라우저 탭에는 없다(주소창의 사이트 설정이 길이다).
   */
  onOpenSettings?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const grantedRef = useRef<HTMLDivElement>(null);
  const prevPermission = useRef(permission);

  useEffect(() => {
    const prev = prevPermission.current;
    prevPermission.current = permission;
    // The enable button unmounts on grant. Native disabled/unmount drops focus
    // to <body> (SaveButton / ConfirmButton docstring): land on the 켜짐 vessel
    // instead, and let role="status" name the new state.
    if (permission === "granted" && prev === "default") {
      grantedRef.current?.focus({ preventScroll: true });
    }
  }, [permission]);

  if (permission === "loading") {
    return (
      <CardBody>
        <div data-testid="desktop-notifications-permission" data-state="loading">
          <Skeleton ready={false} rows={1} className="p-0" />
        </div>
      </CardBody>
    );
  }

  if (permission === "denied") {
    const openSettings = surface === "desktop" ? onOpenSettings : undefined;
    return (
      <div data-testid="desktop-notifications-permission" data-state="denied">
        <InlineBanner
          separator={false}
          message={
            surface === "browser"
              ? formatMessage("settings.desktopNotif.browserDeniedMessage")
              : formatMessage("settings.desktopNotif.desktopDeniedMessage")
          }
          actionLabel={
            openSettings ? formatMessage("settings.notifications.openSystemSettings") : undefined
          }
          onAction={openSettings}
          testId="desktop-notifications-denied"
        />
      </div>
    );
  }

  if (permission === "unsupported") {
    return (
      <CardBody>
        <div data-testid="desktop-notifications-permission" data-state="unsupported">
          <p
            id={unsupportedReasonId}
            className="break-keep text-meta text-ink-muted"
            data-testid="desktop-notifications-unsupported"
          >
            {surface === "browser"
              ? formatMessage("settings.desktopNotif.browserUnsupportedMessage")
              : formatMessage("settings.desktopNotif.desktopUnsupportedMessage")}
          </p>
        </div>
      </CardBody>
    );
  }

  const enableLabel = requesting
    ? formatMessage("settings.desktopNotif.requestingLabel")
    : formatMessage("settings.desktopNotif.enableLabel");

  return (
    <div data-testid="desktop-notifications-permission" data-state={permission}>
      {permission === "granted" ? (
        <SettingsRow
          label={formatMessage("settings.desktopNotif.permissionLabel")}
          description={
            surface === "browser"
              ? formatMessage("settings.desktopNotif.browserGrantedDetail")
              : formatMessage("settings.desktopNotif.desktopGrantedDetail")
          }
          keep
        >
          <div
            ref={grantedRef}
            tabIndex={-1}
            role="status"
            className="rounded-sm focus-visible:focus-ring"
            data-testid="desktop-notifications-granted"
          >
            <span
              className={cn(CHIP_CLASS, "bg-ok-soft text-ok")}
              data-testid="desktop-notifications-granted-chip"
            >
              {formatMessage("settings.desktopNotif.grantedLabel")}
            </span>
          </div>
        </SettingsRow>
      ) : (
        <SettingsRow
          label={formatMessage("settings.desktopNotif.permissionLabel")}
          description={
            surface === "browser"
              ? formatMessage("settings.desktopNotif.browserDefaultDetail")
              : formatMessage("settings.desktopNotif.desktopDefaultDetail")
          }
        >
          {/* InviteSection.tsx:287: 행 안 고유폭 버튼. flex-col stretch 는
              전폭 amber 바가 된다 (taste §8). */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => {
                if (requesting) return;
                onRequest();
              }}
              aria-busy={requesting || undefined}
              data-testid="desktop-notifications-enable"
            >
              {enableLabel}
            </Button>
          </div>
        </SettingsRow>
      )}
    </div>
  );
}

export function DesktopNotificationGroup({
  phoneTest,
}: {
  /** 「폰 알림 확인」 줄(#4342). 이 기기의 권한 바로 아래에 선다. */
  phoneTest?: ReactNode;
} = {}) {
  const desktop = isDesktop();
  const surface: NotificationSurface = desktop ? "desktop" : "browser";
  // 브라우저는 읽기가 동기라 첫 그림부터 실제 상태다(권한 요청과는 별개).
  const [permission, setPermission] = useState<
    DesktopNotificationPermissionView | "loading"
  >(() => (desktop ? "loading" : readBrowserPermission()));
  const [requesting, setRequesting] = useState(false);
  const requestingRef = useRef(false);
  const kinds = useDesktopNotificationKinds();
  const formatMessage = useFormatMessage();
  const unsupportedReasonId = useId();
  const dockOffReasonId = useId();
  const dockLabelId = useId();
  const dockDescId = useId();
  const dockDmLabelId = useId();
  const dockDmDescId = useId();
  const kindsLocked = permission === "unsupported";
  const browser = surface === "browser";

  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      if (requestingRef.current) return;
      const next = await readDesktopNotificationPermission();
      if (!cancelled) setPermission(next);
    }
    void refresh();
    function onFocus() {
      void refresh();
    }
    function onVisibility() {
      if (document.visibilityState === "visible") void refresh();
    }
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  async function onRequest() {
    if (requestingRef.current) return;
    requestingRef.current = true;
    setRequesting(true);
    try {
      const next = await requestDesktopNotificationPermission();
      setPermission(next);
    } finally {
      requestingRef.current = false;
      setRequesting(false);
    }
  }

  const lockedDescribedBy = kindsLocked ? unsupportedReasonId : undefined;
  const dockCellText = (row: DesktopNotificationKindRow): string => {
    if (!kinds.dockBadge) return formatMessage("settings.desktopNotif.dockOff");
    if (row.dock === "counted") return formatMessage("settings.desktopNotif.dockCounted");
    if (row.dock === "dm") {
      return kinds.dockDms
        ? formatMessage("settings.desktopNotif.dockCounted")
        : formatMessage("settings.desktopNotif.dockNotCounted");
    }
    return formatMessage("settings.desktopNotif.dockNotCounted");
  };
  // 좁은 카드에서 접힌 열의 내용을 이름 아래 한 줄로 말한다.
  const extraLine = (row: DesktopNotificationKindRow): string =>
    browser
      ? formatMessage("settings.desktopNotif.extraLineBrowser", {
          phone: phoneCellText(row, formatMessage),
        })
      : formatMessage("settings.desktopNotif.extraLineDesktop", {
          dock: dockCellText(row),
          phone: phoneCellText(row, formatMessage),
        });

  return (
    <>
      <SettingsSection
        title={formatMessage("settings.desktopNotif.deviceSectionTitle")}
        description={
          browser
            ? formatMessage("settings.desktopNotif.deviceSectionDescBrowser")
            : formatMessage("settings.desktopNotif.deviceSectionDescDesktop")
        }
        testId="device-notifications-section"
      >
        <div data-testid="desktop-notifications-permission-host">
          <DesktopNotificationPermissionPanel
            permission={permission}
            requesting={requesting}
            onRequest={() => void onRequest()}
            unsupportedReasonId={unsupportedReasonId}
            surface={surface}
            onOpenSettings={desktop ? () => void openNotificationSettings() : undefined}
          />
        </div>
        {phoneTest}
      </SettingsSection>

      <SettingsSection
        title={formatMessage("settings.desktopNotif.kindsSectionTitle")}
        description={
          browser
            ? formatMessage("settings.desktopNotif.kindsSectionDescBrowser")
            : formatMessage("settings.desktopNotif.kindsSectionDescDesktop")
        }
      >
        <div
          className="min-w-0 overflow-x-auto focus-visible:focus-ring"
          data-testid="desktop-notification-kinds"
          role="region"
          aria-label={formatMessage("settings.desktopNotif.kindsTableRegionLabel")}
          tabIndex={0}
        >
          <table className="w-full border-collapse text-left">
            <caption className="sr-only">
              {browser
                ? formatMessage("settings.desktopNotif.kindsTableCaptionBrowser")
                : formatMessage("settings.desktopNotif.kindsTableCaptionDesktop")}
            </caption>
            <thead>
              <tr className="border-b border-line text-meta text-ink-muted">
                <th scope="col" className="min-w-pane-sm px-4 py-3 font-normal">
                  {formatMessage("settings.desktopNotif.colKind")}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-3 text-center font-normal">
                  {formatMessage("settings.desktopNotif.colOsNotif")}
                </th>
                {!browser && (
                  <th scope="col" className="kinds-extra-col whitespace-nowrap px-4 py-3 text-center font-normal">
                    {formatMessage("settings.desktopNotif.colDockBadge")}
                  </th>
                )}
                <th scope="col" className="kinds-extra-col whitespace-nowrap px-4 py-3 text-center font-normal">
                  {formatMessage("settings.desktopNotif.colPhonePush")}
                </th>
              </tr>
            </thead>
            <tbody>
              {DESKTOP_NOTIFICATION_KIND_ROWS.map((row) => {
                const rowKey = row.id ?? "team-work-done";
                const text = rowText(row, formatMessage);
                return (
                  <tr key={rowKey} className="border-b border-line last:border-b-0">
                    <th scope="row" className="min-w-0 px-4 py-3 align-top font-normal">
                      <span className="block text-body font-semibold text-ink">{text.name}</span>
                      <span className="block break-keep text-meta text-ink-muted">
                        {text.description}
                      </span>
                      <span className="kinds-extra-line block break-keep pt-1 text-meta text-ink-muted">
                        {extraLine(row)}
                      </span>
                    </th>
                    <td className="whitespace-nowrap px-4 py-3 text-center align-top">
                      {row.id === null ? (
                        <span className="text-meta text-ink-muted">
                          {formatMessage("settings.desktopNotif.notConnected")}
                        </span>
                      ) : browser && DESKTOP_ONLY_KINDS.has(row.id) ? (
                        <span className="text-meta text-ink-muted">
                          {formatMessage("settings.desktopNotif.desktopOnly")}
                        </span>
                      ) : (
                        <Switch
                          aria-label={formatMessage("settings.desktopNotif.osNotifSwitchAria", {
                            name: text.name,
                          })}
                          checked={kinds[row.id]}
                          disabled={kindsLocked}
                          describedBy={lockedDescribedBy}
                          onCheckedChange={(next) =>
                            setDesktopNotificationKind(row.id as DesktopNotifyKind, next)
                          }
                          testId={`desktop-notification-kind-${row.id}`}
                        />
                      )}
                    </td>
                    {!browser && (
                      <td className="kinds-extra-col whitespace-nowrap px-4 py-3 text-center align-top text-meta text-ink-muted">
                        {dockCellText(row)}
                      </td>
                    )}
                    <td className="kinds-extra-col whitespace-nowrap px-4 py-3 text-center align-top text-meta text-ink-muted">
                      {phoneCellText(row, formatMessage)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </SettingsSection>

      {!browser && (
        <SettingsSection title={formatMessage("settings.desktopNotif.colDockBadge")}>
          <SettingsRow
            label={formatMessage("settings.desktopNotif.colDockBadge")}
            description={formatMessage("settings.desktopNotif.dockBadgeDesc")}
            labelId={dockLabelId}
            descriptionId={dockDescId}
            keep
          >
            <Switch
              testId="desktop-notification-dock-badge"
              checked={kinds.dockBadge}
              disabled={kindsLocked}
              labelledBy={dockLabelId}
              describedBy={kindsLocked ? `${dockDescId} ${unsupportedReasonId}` : dockDescId}
              onCheckedChange={(enabled) => setDesktopNotificationKind("dockBadge", enabled)}
            />
          </SettingsRow>
          <SettingsRow
            label={formatMessage("settings.desktopNotif.dockDmLabel")}
            description={formatMessage("settings.desktopNotif.dockDmDesc")}
            labelId={dockDmLabelId}
            descriptionId={dockDmDescId}
            keep
          >
            <Switch
              testId="desktop-notification-dock-dm"
              checked={kinds.dockDms}
              disabled={kindsLocked || !kinds.dockBadge}
              labelledBy={dockDmLabelId}
              describedBy={
                kindsLocked
                  ? `${dockDmDescId} ${unsupportedReasonId}`
                  : !kinds.dockBadge
                    ? `${dockDmDescId} ${dockOffReasonId}`
                    : dockDmDescId
              }
              onCheckedChange={(next) => setDesktopNotificationKind("dockDms", next)}
            />
          </SettingsRow>
          {!kinds.dockBadge && (
            <CardBody>
              <p id={dockOffReasonId} className="break-keep text-meta text-ink-muted">
                {formatMessage("settings.desktopNotif.dockOffReason")}
              </p>
            </CardBody>
          )}
        </SettingsSection>
      )}
    </>
  );
}
