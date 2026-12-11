import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Monitor, Smartphone } from "lucide-react";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import type { MessageService } from "@momo/core/i18n/types";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import {
  isCannotRevokeCurrent,
  isPhonePlatform,
  linkedDevicePlatformLabel,
  revokeLinkedDevice,
  type LinkedDevice,
} from "@momo/core/features/auth/linkedDevices";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { cn } from "@/design/lib/cn";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { ConfirmButton } from "./SettingsFields";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";
import {
  LINKED_DEVICES_QUERY_KEY,
  linkedDevicesQuery,
} from "./linkedDevicesQuery";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { BlockedReason, type BlockedFrame } from "@/features/common/BlockedReason";

// Reading this as: settings for internal team users on web+Tauri,
// density 6/10, motion 2/10.

const CURRENT_REASON_KEY = "settings.linkedDevices.currentReason" satisfies PlainMessageKey;
const SERVER_CURRENT_REASON_KEY = "settings.linkedDevices.serverCurrentReason" satisfies PlainMessageKey;
const OFFLINE_REASON: BlockedFrame = "unlinkDevice";
const GONE_NOTICE_KEY = "settings.linkedDevices.gone" satisfies PlainMessageKey;
const REVOKE_QUESTION_KEY = "settings.linkedDevices.revokeQuestion" satisfies PlainMessageKey;

// 403은 읽기 실패가 아니라 이 계정에 닫힌 상태라 그 안내를 그대로 말하고, 그 밖의 실패는 원인을 말하는 한 줄이다(#5242).
const LIST_FORBIDDEN_KEY = "settings.linkedDevices.forbidden" satisfies PlainMessageKey;

function isListForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

function revokeFailureCopy(formatMessage: MessageService["formatMessage"], error: unknown): string {
  if (error instanceof NetworkError) return networkErrorMessage(formatMessage, error);
  if (isCannotRevokeCurrent(error)) return formatMessage(SERVER_CURRENT_REASON_KEY);
  if (error instanceof ApiError && error.status === 404) return formatMessage(GONE_NOTICE_KEY);
  return formatMessage("settings.linkedDevices.revokeFailed");
}

function linkedAtCopy(locale: LocaleService, linkedAt: number): string {
  const date = locale.formatDate(linkedAt, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return locale.formatMessage("settings.linkedDevices.linkedAt", { date });
}

function disconnectTriggerSelector(id: string): string {
  return `[data-testid="linked-device-row-${id}"] [data-testid="linked-device-disconnect"]`;
}

/**
 * Runs before a device is unlinked and returns one sentence to show after it
 * (or null). The desktop's R2 root uses it to sign and deliver a revocation
 * letter for the phone's instruction key (ADR-0146 D-7, #3025). It never
 * blocks the unlink: a failure comes back as a sentence.
 */
export type BeforeUnlink = (device: LinkedDevice) => Promise<string | null>;

export function LinkedDevicesList({
  offline,
  beforeUnlink,
}: {
  offline: boolean;
  beforeUnlink?: BeforeUnlink;
}) {
  const client = useQueryClient();
  const formatMessage = useFormatMessage();
  const list = useQuery(linkedDevicesQuery());
  const currentReasonId = useId();
  const offlineReasonId = useId();
  const [rowError, setRowError] = useState<string | null>(null);
  const [goneNotice, setGoneNotice] = useState<string | null>(null);
  const [removed, setRemoved] = useState("");
  const [unlinkNote, setUnlinkNote] = useState<string | null>(null);
  const unlinking = useRef<LinkedDevice | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const landing = useRef<string | null>(null);

  const rows = list.data ?? [];

  useEffect(() => {
    const target = landing.current;
    if (target === null) return;
    landing.current = null;
    if (target === "") {
      document
        .querySelector<HTMLElement>('[data-testid="device-link-create"]')
        ?.focus({ preventScroll: true });
      return;
    }
    listRef.current
      ?.querySelector<HTMLElement>(disconnectTriggerSelector(target))
      ?.focus({ preventScroll: true });
  }, [list.data]);

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      // onMutate runs first and has already dropped the row from the cache.
      const device = unlinking.current?.id === id ? unlinking.current : undefined;
      const note = device && beforeUnlink ? await beforeUnlink(device) : null;
      await revokeLinkedDevice(id);
      return note;
    },
    onSuccess: (note) => setUnlinkNote(note),
    onMutate: async (id) => {
      setRowError(null);
      setGoneNotice(null);
      setUnlinkNote(null);
      await client.cancelQueries({ queryKey: LINKED_DEVICES_QUERY_KEY });
      const previous = client.getQueryData<LinkedDevice[]>(
        LINKED_DEVICES_QUERY_KEY
      );
      const current = previous ?? [];
      const gone = current.findIndex((row) => row.id === id);
      const neighbour = current[gone + 1] ?? current[gone - 1];
      landing.current = neighbour?.id ?? "";
      unlinking.current = current[gone] ?? null;
      const label = current[gone]?.label;
      setRemoved(label ? formatMessage("settings.linkedDevices.removed", { name: label }) : "");
      client.setQueryData<LinkedDevice[]>(
        LINKED_DEVICES_QUERY_KEY,
        (next) => (next ?? []).filter((row) => row.id !== id)
      );
      return { previous };
    },
    onError: (error, _id, ctx) => {
      landing.current = null;
      setRemoved("");
      if (error instanceof ApiError && error.status === 404) {
        setGoneNotice(formatMessage(GONE_NOTICE_KEY));
        return;
      }
      if (ctx?.previous) {
        client.setQueryData(LINKED_DEVICES_QUERY_KEY, ctx.previous);
      }
      setRowError(revokeFailureCopy(formatMessage, error));
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: LINKED_DEVICES_QUERY_KEY });
    },
  });

  const hasCurrent = rows.some((row) => row.current);
  const revokingId = revoke.isPending ? (revoke.variables ?? null) : null;
  const busy = revoke.isPending;

  const hasNotes =
    (list.isSuccess && rows.length > 0 && (hasCurrent || offline)) ||
    Boolean(unlinkNote) ||
    Boolean(goneNotice) ||
    Boolean(rowError);

  return (
    <SettingsSection
      title={formatMessage("settings.linkedDevices.title")}
      description={formatMessage("settings.linkedDevices.description")}
      testId="linked-devices-card"
    >
      {list.isPending && (
        <CardBody>
          <div role="status" data-testid="linked-devices-loading">
            <span className="sr-only">{formatMessage("settings.linkedDevices.loading")}</span>
            <Skeleton ready={false} rows={2} className="p-0" />
          </div>
        </CardBody>
      )}

      {list.isError && (
        <CardBody>
          {isListForbidden(list.error) ? (
            <InlineBanner
              message={formatMessage(LIST_FORBIDDEN_KEY)}
              actionLabel={formatMessage("common.action.retry")}
              onAction={() => void list.refetch()}
              className="px-0"
              separator={false}
              testId="linked-devices-error"
            />
          ) : (
            <LoadFailureNote
              titleKey={CONNECTION_KEYS.loadLinkedDevicesTitle}
              cause={loadCauseOf(list.error)}
              onRetry={() => void list.refetch()}
              className="px-0"
              separator={false}
              testId="linked-devices-error"
            />
          )}
        </CardBody>
      )}

      {list.isSuccess && rows.length === 0 && (
        <CardBody>
          <p
            className="break-keep text-body text-ink-muted"
            data-testid="linked-devices-empty"
          >
            {formatMessage("settings.linkedDevices.empty")}
          </p>
        </CardBody>
      )}

      {/* 행이 카드 폭을 다 쓰고 행 사이만 선 하나다(카드 안에 상자를 한 겹 더 두르지 않는다). */}
      {list.isSuccess && rows.length > 0 && (
        <ul
          ref={listRef}
          className="flex flex-col divide-y divide-line"
          data-testid="linked-devices-list"
        >
          {rows.map((device) => (
            <LinkedDeviceRow
              key={device.id}
              device={device}
              offline={offline}
              busy={busy}
              revoking={revokingId === device.id}
              currentReasonId={currentReasonId}
              offlineReasonId={offlineReasonId}
              onRevoke={() => revoke.mutate(device.id)}
            />
          ))}
        </ul>
      )}

      {hasNotes && (
        <CardBody>
          {list.isSuccess && rows.length > 0 && hasCurrent && (
            <p
              id={currentReasonId}
              className="break-keep text-meta text-ink-muted"
              data-testid="linked-devices-current-reason"
            >
              {formatMessage(CURRENT_REASON_KEY)}
            </p>
          )}
          {list.isSuccess && rows.length > 0 && offline && (
            <p
              id={offlineReasonId}
              className="break-keep text-meta text-ink-muted"
              data-testid="linked-devices-offline"
            >
              <BlockedReason frame={OFFLINE_REASON} />
            </p>
          )}
          {unlinkNote && (
            <p
              className="break-keep text-meta text-ink-muted"
              role="status"
              data-testid="linked-devices-unlink-note"
            >
              {unlinkNote}
            </p>
          )}
          {goneNotice && (
            <p
              className="break-keep text-meta text-ink-muted"
              role="status"
              data-testid="linked-devices-gone"
            >
              {goneNotice}
            </p>
          )}
          {rowError && (
            <p
              className="break-keep text-meta text-danger"
              role="alert"
              data-testid="linked-devices-revoke-error"
            >
              {rowError}
            </p>
          )}
        </CardBody>
      )}

      <p
        className="sr-only"
        role="status"
        data-testid="linked-devices-removed"
      >
        {removed}
      </p>
    </SettingsSection>
  );
}

function LinkedDeviceRow({
  device,
  offline,
  busy,
  revoking,
  currentReasonId,
  offlineReasonId,
  onRevoke,
}: {
  device: LinkedDevice;
  offline: boolean;
  busy: boolean;
  revoking: boolean;
  currentReasonId: string;
  offlineReasonId: string;
  onRevoke: () => void;
}) {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const [asking, setAsking] = useState(false);
  const Icon = isPhonePlatform(device.platform) ? Smartphone : Monitor;
  const locked = device.current || offline || (busy && !revoking);
  const describedBy = device.current
    ? currentReasonId
    : offline
      ? offlineReasonId
      : undefined;
  const platformLabel = linkedDevicePlatformLabel(formatMessage, device.platform);

  return (
    <li
      className={cn(
        "flex min-w-0 gap-3 px-4 py-3",
        asking ? "flex-col items-stretch" : "items-start justify-between"
      )}
      data-testid={`linked-device-row-${device.id}`}
      data-current={device.current ? "true" : undefined}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon
          className="mt-px size-4 shrink-0 text-ink-muted"
          aria-hidden="true"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-px">
          <p className="min-w-0 break-keep text-body text-ink">
            {device.label}
          </p>
          <p className="break-keep text-meta text-ink-muted">
            {device.current ? (
              <>
                <span data-testid="linked-device-current">{formatMessage("settings.linkedDevices.current")}</span>
                {", "}
              </>
            ) : null}
            {platformLabel}, {linkedAtCopy(locale, device.linkedAt)}
          </p>
        </div>
      </div>
      <div className={asking ? "min-w-0" : "shrink-0"}>
        <ConfirmButton
          label={formatMessage("settings.linkedDevices.disconnect")}
          subject={device.label}
          question={formatMessage(REVOKE_QUESTION_KEY)}
          confirmLabel={formatMessage("settings.linkedDevices.disconnectConfirm")}
          busy={revoking}
          busyLabel={formatMessage("settings.linkedDevices.disconnecting")}
          disabled={locked}
          describedBy={describedBy}
          onAskingChange={setAsking}
          onConfirm={onRevoke}
          testId="linked-device-disconnect"
        />
      </div>
    </li>
  );
}
