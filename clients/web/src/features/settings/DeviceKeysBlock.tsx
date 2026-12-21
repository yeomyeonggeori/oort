import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Monitor, Server, Smartphone } from "lucide-react";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import {
  DEVICE_KEY_REFUSAL,
  deviceKeyErrorKey,
  deviceKeyServerKey,
  fetchSigningContext,
  listDeviceKeys,
  phoneKeys,
  rebindDeviceKey,
  registerRootDeviceKey,
  rootRowFor,
  submitEndorsement,
  submitRevocation,
  unapprovablePhoneKeys,
  type DeviceKey,
} from "@momo/core/features/auth/deviceKeys";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { Button } from "@/design/ui/button";
import { SecretInput } from "@/design/ui/secret-input";
import { InlineBanner, Skeleton } from "@/features/common/States";
import {
  desktopDeviceKey,
  type DesktopDeviceKeyStatus,
  type DesktopHostDelivery,
  type DesktopHostPin,
} from "@/lib/tauri";
import { signingDeviceState } from "@momo/core/features/auth/callReadiness";
import {
  autoRebindTried,
  DEVICE_KEY_LOCAL_QUERY_KEY,
  DEVICE_KEYS_POLL_MS,
  DEVICE_KEYS_QUERY_KEY,
  deviceKeyFingerprint,
  PHONE_NAME_ORIGIN_KEYS,
  PHONE_NAME_UNVERIFIED_KEY,
  phoneNameOrigin,
  registeredAtCopy,
  REVOKED_NOTICE_KEYS,
} from "./deviceKeysShared";
import { linkedDevicesQuery } from "./linkedDevicesQuery";
import { ConfirmButton, Field, StatusChip } from "./SettingsFields";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { BlockedReason, useBlockedReason } from "@/features/common/BlockedReason";

// Reading this as: settings for internal team users on web+Tauri,
// density 6/10, motion 2/10.

// =============================================================================
// 지시 서명 (ADR-0146 개정 2026-09-28 R2-E5, #3025). Desktop shell only.
//
// This Mac is the root of trust (D-6): its Secure Enclave key is registered
// with the server (password re-entered, E2), bound in the shell and pinned on
// this Mac's workd. From here the person approves a phone as an instruction
// device (device_endorse.v1) and ends that approval (device_revoke.v1, handed
// to workd over the local socket as well as to the server, D-7).
//
// Every signature is built, shown (native dialog) and signed by the shell. This
// file only chooses which statement to ask for and posts the letters.
//
// #3103 (ADR-0146 D-7 증보 #3097): a refresh reuse or an expiry ends this
// Mac's sign-in without revoking its key. The row stays `root` but signs
// nothing (`lineageLive: false`) until the key moves itself onto the current
// sign-in (`device_rebind.v1`, no password). The panel says so (「다시 연결
// 필요」), tries once on its own — Touch ID still asks — and, if that fails,
// says why and leaves the button.
// =============================================================================

const LOCAL_KEY = DEVICE_KEY_LOCAL_QUERY_KEY;

/** How often the half state is read again (#3129). workd polls every ~2 s. */
const HALF_STATE_POLL_MS = 5_000;

/** The device label this Mac registers its key under: a value stored on the server, not screen copy. */
const MAC_DEVICE_NAME = "Mac";

type FormatMessage = LocaleService["formatMessage"];

/** A sentence a mutation leaves on screen, formatted where it renders (a language switch updates it). */
type Notice =
  | { key: PlainMessageKey; values?: undefined }
  | { key: "settings.deviceKeys.endorsed"; values: { name: string } };

function serverError(formatMessage: FormatMessage, error: unknown, fallback: string): string {
  if (error instanceof NetworkError) return networkErrorMessage(formatMessage, error);
  if (error instanceof ApiError) {
    const key = deviceKeyServerKey(error.code);
    return key === null ? fallback : formatMessage(key);
  }
  return formatMessage(deviceKeyErrorKey(error));
}

function useFingerprint(publicKey: string | undefined): string | null {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!publicKey) {
      setValue(null);
      return;
    }
    deviceKeyFingerprint(publicKey).then(
      (fp) => live && setValue(fp),
      () => live && setValue(null)
    );
    return () => {
      live = false;
    };
  }, [publicKey]);
  return value;
}

export function DeviceKeysBlock({
  workspaceId,
  memberId,
  offline,
}: {
  workspaceId: string;
  memberId: string;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const local = useQuery({
    queryKey: LOCAL_KEY(workspaceId),
    queryFn: async () => {
      const status = await desktopDeviceKey.status(workspaceId);
      if (!status) throw "unsupported_platform";
      return status;
    },
    retry: false,
    // The half state turns 「켜짐」 on its own a poll after the root is pinned
    // (#3117): read it again while it lasts rather than show a stale state.
    refetchInterval: (query) =>
      query.state.data?.host?.signatureEnforcement === "server_only" ? HALF_STATE_POLL_MS : false,
  });
  const server = useQuery({
    queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId),
    queryFn: () => listDeviceKeys(workspaceId),
    retry: false,
    // #3577: a phone's row appears after the link is redeemed; keep looking
    // while the panel is open (paused when the window is hidden), and again
    // when the window comes back to the front.
    refetchInterval: DEVICE_KEYS_POLL_MS,
    refetchOnWindowFocus: true,
  });

  return (
    <SettingsSection
      title={formatMessage("settings.deviceKeys.title")}
      description={formatMessage("settings.deviceKeys.description")}
      testId="device-keys-card"
    >
      {(local.isPending || server.isPending || local.isError || server.isError) && (
      <CardBody>
      {(local.isPending || server.isPending) && (
        <div role="status" data-testid="device-keys-loading">
          <span className="sr-only">{formatMessage("settings.deviceKeys.loading")}</span>
          <Skeleton ready={false} rows={2} className="p-0" />
        </div>
      )}
      {local.isError && (
        <InlineBanner
          message={formatMessage("settings.deviceKeys.localError")}
          actionLabel={formatMessage("common.action.checkAgain")}
          onAction={() => void local.refetch()}
          className="px-0"
          separator={false}
          testId="device-keys-local-error"
        />
      )}
      {server.isError && (
        <LoadFailureNote
          titleKey={CONNECTION_KEYS.loadDeviceKeysTitle}
          cause={loadCauseOf(server.error)}
          onRetry={() => void server.refetch()}
          className="px-0"
          separator={false}
          testId="device-keys-server-error"
        />
      )}
      </CardBody>
      )}
      {local.isSuccess && server.isSuccess && (
        <DeviceKeysBody
          workspaceId={workspaceId}
          memberId={memberId}
          offline={offline}
          local={local.data}
          keys={server.data}
        />
      )}
    </SettingsSection>
  );
}

function DeviceKeysBody({
  workspaceId,
  memberId,
  offline,
  local,
  keys,
}: {
  workspaceId: string;
  memberId: string;
  offline: boolean;
  local: DesktopDeviceKeyStatus;
  keys: DeviceKey[];
}) {
  const formatMessage = useFormatMessage();
  const found = local.publicKey ? rootRowFor(keys, local.publicKey) : undefined;
  const rootRow = found?.row;
  // A root row on an ended sign-in signs nothing: never 「뿌리」 (#3103). The same
  // judgment the composer's 「부를 준비」 reads (#6739), so the two never disagree.
  const signing = signingDeviceState(local, keys);
  const mute = signing === "rebind";
  const bound = signing === "bound";
  const phones = phoneKeys(keys);
  // #3129: waiting phones no root may approve (#3119) are shown, not hidden,
  // with why — the phone says 「QR 연결 필요」 and the person looks for it here.
  const unapprovable = unapprovablePhoneKeys(keys).sort((a, b) => b.createdAtMs - a.createdAtMs);
  const lockedReasonId = useId();
  // 막은 원인(기기 오프라인 · 서버에 닿지 못함)을 말한다(#5260).
  const offlineText = useBlockedReason("approveOrDisconnect");
  const lockedReason = offline
    ? offlineText
    : bound
      ? null
      : mute
        ? formatMessage("settings.deviceKeys.lockedRelink")
        : local.support === "ready" || local.support === "absent"
          ? formatMessage("settings.deviceKeys.lockedRegister")
          : formatMessage("settings.deviceKeys.lockedUnsupported");

  return (
    <div
      className="flex min-w-0 flex-col divide-y divide-line"
      data-testid="device-keys"
      data-device-key-support={local.support}
      data-device-key-bound={bound ? "true" : "false"}
    >
      {/* 카드의 행들: 이 맥, 작업 호스트 서명 검증, 폰 목록이 각자 한 행이고 행 사이는 선 하나다. */}
      <div className="px-4 py-3">
        <ThisMacRoot
          workspaceId={workspaceId}
          memberId={memberId}
          offline={offline}
          local={local}
          rootRow={rootRow}
          mute={mute}
          bound={bound}
        />
      </div>
      <div className="px-4 py-3">
        <HostSignatureRow
          workspaceId={workspaceId}
          host={local.host}
          bound={bound}
          pinned={
            bound &&
            local.host?.pinnedRootKeyId != null &&
            local.root !== null &&
            local.host.pinnedRootKeyId.toLowerCase() === local.root.keyId.toLowerCase()
          }
        />
      </div>
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
        <h4 className="text-meta font-semibold text-ink">{formatMessage("settings.deviceKeys.phonesHeading")}</h4>
        {phones.length === 0 && unapprovable.length === 0 ? (
          <p className="break-keep text-body text-ink-muted" data-testid="device-keys-no-phone">
            {formatMessage("settings.deviceKeys.noPhone")}
          </p>
        ) : (
          <ul
            className="flex flex-col divide-y divide-line"
            data-testid="device-keys-phones"
          >
            {phones.map((key) => (
              <PhoneKeyRow
                key={key.id}
                workspaceId={workspaceId}
                phone={key}
                locked={lockedReason !== null}
                lockedReasonId={lockedReasonId}
              />
            ))}
            {unapprovable.map((key) => (
              <UnapprovablePhoneRow key={key.id} phone={key} />
            ))}
          </ul>
        )}
        {lockedReason && phones.length > 0 && (
          <p
            id={lockedReasonId}
            className="break-keep text-meta text-ink-muted"
            data-testid="device-keys-locked"
          >
            {lockedReason}
          </p>
        )}
      </div>
    </div>
  );
}

// ---- this Mac -----------------------------------------------------------------

function unsupportedCopy(formatMessage: FormatMessage, local: DesktopDeviceKeyStatus): string | null {
  switch (local.support) {
    case "unsigned_build":
    case "entitlement_missing":
    case "unsupported":
    case "error":
      return formatMessage(deviceKeyErrorKey(local.detail ?? `device_key_${local.support}`));
    default:
      return null;
  }
}

function pinCopy(
  local: DesktopDeviceKeyStatus
): { tone: "ok" | "muted" | "warn"; text: PlainMessageKey } | null {
  const host = local.host;
  if (!host || !local.root) return null;
  if (!host.running) {
    return {
      tone: "muted",
      text: "settings.deviceKeys.pinHostOff",
    };
  }
  if (!host.matches) return null;
  if (host.pinnedRootKeyId === null) {
    return { tone: "muted", text: "settings.deviceKeys.pinNotYet" };
  }
  if (host.pinnedRootKeyId.toLowerCase() === local.root.keyId.toLowerCase()) {
    return { tone: "ok", text: "settings.deviceKeys.pinOk" };
  }
  return {
    tone: "warn",
    text: "settings.deviceKeys.pinOther",
  };
}

/**
 * Move this Mac's root row onto the current sign-in (#3103): the shell signs
 * the key's own `device_rebind.v1` letter (native dialog, Touch ID), this page
 * posts it, and a moved row that is not `current` is a failure
 * (`rebindDeviceKey`). The key id does not change, so the shell's binding and
 * workd's pin stay; only a Mac with no binding for this row binds it after.
 */
async function rebindRoot(input: {
  workspaceId: string;
  memberId: string;
  row: DeviceKey;
  local: DesktopDeviceKeyStatus;
}): Promise<DesktopHostDelivery | null> {
  const { workspaceId, memberId, row, local } = input;
  // Any attempt, the button's or the register path's, counts as the one
  // automatic attempt for this row: never two prompts for one move.
  autoRebindTried.add(row.id);
  const context = await fetchSigningContext(workspaceId);
  if (!context.sessionId) throw "device_key_no_session";
  const letter = await desktopDeviceKey.signRebind({
    workspaceId,
    memberId,
    keyId: row.id,
    sessionId: context.sessionId,
  });
  const moved = await rebindDeviceKey(workspaceId, {
    publicKey: letter.publicKey,
    platform: "macos",
    label: row.label.trim() || MAC_DEVICE_NAME,
    rebind: { signedAtMs: letter.signedAtMs, signature: letter.signature },
  });
  if (local.root?.keyId === moved.id) return null;
  const bound = await desktopDeviceKey.bindRoot({
    workspaceId,
    memberId,
    keyId: moved.id,
    publicKey: letter.publicKey,
  });
  return bound.host;
}

function ThisMacRoot({
  workspaceId,
  memberId,
  offline,
  local,
  rootRow,
  mute,
  bound,
}: {
  workspaceId: string;
  memberId: string;
  offline: boolean;
  local: DesktopDeviceKeyStatus;
  rootRow: DeviceKey | undefined;
  mute: boolean;
  bound: boolean;
}) {
  const client = useQueryClient();
  const formatMessage = useFormatMessage();
  const passwordId = useId();
  const reasonId = useId();
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeText = notice ? formatMessage(notice.key, notice.values as never) : null;
  const fingerprint = local.fingerprint;
  const rootStartRef = useRef<HTMLButtonElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) passwordRef.current?.focus({ preventScroll: true });
    else if (wasAsking.current) rootStartRef.current?.focus({ preventScroll: true });
    wasAsking.current = asking;
  }, [asking]);

  const settle = () => {
    void client.invalidateQueries({ queryKey: LOCAL_KEY(workspaceId) });
    void client.invalidateQueries({ queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId) });
  };

  const register = useMutation({
    mutationFn: async (): Promise<Notice> => {
      setNotice(null);
      const created = local.publicKey ? local : await desktopDeviceKey.create();
      const publicKey = created.publicKey;
      if (!publicKey) throw created.detail ?? "device_key_absent";
      const moveIfMute = async (keys: DeviceKey[]) => {
        const found = rootRowFor(keys, publicKey);
        if (!found || found.lineageLive) return null;
        const host = await rebindRoot({ workspaceId, memberId, row: found.row, local: created });
        return relinkNotice(host);
      };
      const keys = await listDeviceKeys(workspaceId);
      const moved = await moveIfMute(keys);
      if (moved) return moved;
      let row = rootRowFor(keys, publicKey)?.row;
      if (!row) {
        try {
          row = await registerRootDeviceKey(workspaceId, {
            publicKey,
            label: MAC_DEVICE_NAME,
            currentPassword: password,
          });
        } catch (error) {
          // The list was stale: the key is ours on an ended sign-in (#3103).
          if (error instanceof ApiError && error.code === DEVICE_KEY_REFUSAL.rebindRequired) {
            const again = await moveIfMute(await listDeviceKeys(workspaceId));
            if (again) return again;
          }
          throw error;
        }
      }
      const result = await desktopDeviceKey.bindRoot({
        workspaceId,
        memberId,
        keyId: row.id,
        publicKey,
      });
      return bindNotice(result.host);
    },
    onSuccess: (text) => {
      setAsking(false);
      setPassword("");
      setNotice(text);
    },
    onSettled: settle,
  });

  const relink = useMutation({
    mutationFn: async () => {
      setNotice(null);
      if (!rootRow) throw "device_key_absent";
      return relinkNotice(await rebindRoot({ workspaceId, memberId, row: rootRow, local }));
    },
    onSuccess: (text) => setNotice(text),
    onSettled: settle,
  });
  const relinkMutate = relink.mutate;
  const autoId = mute && rootRow && !offline ? rootRow.id : null;
  useEffect(() => {
    if (autoId === null || autoRebindTried.has(autoId)) return;
    autoRebindTried.add(autoId);
    relinkMutate();
  }, [autoId, relinkMutate]);

  const blocked = unsupportedCopy(formatMessage, local);
  if (blocked) {
    return (
      <RootRow
        title={formatMessage("settings.deviceKeys.thisMac")}
        chip={<StatusChip tone="muted">{formatMessage("settings.deviceKeys.chipUnsupported")}</StatusChip>}
        detail={blocked}
        testId="device-key-root-unsupported"
      />
    );
  }

  if (mute && rootRow) {
    const relinkError = relink.isError
      ? serverError(formatMessage, relink.error, formatMessage("settings.deviceKeys.relinkFailed"))
      : null;
    return (
      <div className="flex min-w-0 flex-col gap-3" data-testid="device-key-root-relink">
        <RootRow
          title={formatMessage("settings.deviceKeys.thisMac")}
          chip={
            <StatusChip tone={relink.isPending ? "muted" : "warn"}>
              {relink.isPending
                ? formatMessage("settings.deviceKeys.chipRelinking")
                : formatMessage("settings.deviceKeys.chipRelinkNeeded")}
            </StatusChip>
          }
          fingerprint={fingerprint}
          detail={
            relink.isPending
              ? null
              : formatMessage("settings.deviceKeys.relinkDetail")
          }
          detailTone="warn"
          notice={
            relink.isPending
              ? formatMessage("settings.deviceKeys.relinkProgress")
              : null
          }
        />
        {!relink.isPending && (
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage("settings.deviceKeys.relinkExplain")}
          </p>
        )}
        {relinkError && (
          <p
            className="break-keep text-meta text-danger"
            role="alert"
            data-testid="device-key-relink-error"
          >
            {relinkError}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            aria-disabled={offline || relink.isPending || undefined}
            aria-describedby={offline ? reasonId : undefined}
            aria-busy={relink.isPending || undefined}
            className={offline || relink.isPending ? "opacity-50" : undefined}
            onClick={() => {
              if (offline || relink.isPending) return;
              relink.mutate();
            }}
            data-testid="device-key-relink"
          >
            {formatMessage("settings.deviceKeys.relinkAction")}
          </Button>
        </div>
        {offline && (
          <span id={reasonId} className="text-meta text-ink-muted">
            <BlockedReason frame="relinkKey" />
          </span>
        )}
      </div>
    );
  }

  if (bound) {
    const pin = pinCopy(local);
    return (
      <RootRow
        title={formatMessage("settings.deviceKeys.thisMac")}
        chip={<StatusChip tone="ok">{formatMessage("settings.deviceKeys.chipSigning")}</StatusChip>}
        fingerprint={fingerprint}
        detail={pin ? formatMessage(pin.text) : null}
        detailTone={pin?.tone === "warn" ? "warn" : "muted"}
        notice={noticeText}
        testId="device-key-root-bound"
      />
    );
  }

  // A server row for this key already exists (a bind that was declined, or a
  // reload between the two steps): binding needs no password again.
  const needsPassword = rootRow === undefined;
  const canSubmit = !offline && (!needsPassword || password.length > 0);
  const errorText = register.isError
    ? serverError(formatMessage, register.error, formatMessage("settings.deviceKeys.registerFailed"))
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="device-key-root-unbound">
      <RootRow
        title={formatMessage("settings.deviceKeys.thisMac")}
        chip={<StatusChip tone="muted">{formatMessage("settings.deviceKeys.chipUnregistered")}</StatusChip>}
        fingerprint={fingerprint}
        detail={
          local.root && !rootRow
            ? formatMessage("settings.deviceKeys.registrationLost")
            : formatMessage("settings.deviceKeys.registerNeeded")
        }
        notice={noticeText}
      />
      {asking && needsPassword ? (
        <form
          className="flex min-w-0 flex-col gap-2"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setAsking(false);
              setPassword("");
              register.reset();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit || register.isPending) return;
            register.mutate();
          }}
          data-testid="device-key-root-form"
        >
          <Field
            label={formatMessage("settings.deviceKeys.passwordLabel")}
            htmlFor={passwordId}
            hint={formatMessage("settings.deviceKeys.passwordHint")}
            error={errorText}
          >
            <SecretInput
              ref={passwordRef}
              id={passwordId}
              revealable={false}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              data-testid="device-key-root-password"
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              aria-disabled={!canSubmit || undefined}
              aria-describedby={offline ? reasonId : undefined}
              aria-busy={register.isPending || undefined}
              className={canSubmit ? undefined : "opacity-50"}
              data-testid="device-key-root-submit"
            >
              {register.isPending
                ? formatMessage("settings.deviceKeys.registering")
                : formatMessage("settings.deviceKeys.registerSubmit")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setAsking(false);
                setPassword("");
                register.reset();
              }}
            >
              {formatMessage("common.action.cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-2">
          {!needsPassword && errorText && (
            <p className="text-meta text-danger" role="alert">
              {errorText}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              ref={rootStartRef}
              size="sm"
              aria-disabled={offline || undefined}
              aria-describedby={offline ? reasonId : undefined}
              aria-busy={register.isPending || undefined}
              className={offline ? "opacity-50" : undefined}
              onClick={() => {
                if (offline || register.isPending) return;
                if (needsPassword) setAsking(true);
                else register.mutate();
              }}
              data-testid="device-key-root-start"
            >
              {needsPassword
                ? formatMessage("settings.deviceKeys.registerStart")
                : formatMessage("settings.deviceKeys.connectStart")}
            </Button>
          </div>
        </div>
      )}
      {offline && (
        <span id={reasonId} className="text-meta text-ink-muted">
          <BlockedReason frame="register" />
        </span>
      )}
    </div>
  );
}

function relinkNotice(host: DesktopHostDelivery | null): Notice {
  switch (host?.state) {
    case undefined:
    case "delivered":
      return { key: "settings.deviceKeys.relinkDone" };
    case "notRunning":
      return { key: "settings.deviceKeys.relinkDoneHostOff" };
    case "otherHost":
      return { key: "settings.deviceKeys.relinkDoneOtherHost" };
    case "refused":
      return { key: "settings.deviceKeys.relinkDoneRefused" };
  }
}

function bindNotice(host: DesktopHostDelivery): Notice {
  switch (host.state) {
    case "delivered":
      return { key: "settings.deviceKeys.bindDelivered" };
    case "notRunning":
      return { key: "settings.deviceKeys.bindHostOff" };
    case "otherHost":
      return { key: "settings.deviceKeys.bindOtherHost" };
    case "refused":
      return { key: "settings.deviceKeys.bindRefused" };
  }
}

function RootRow({
  title,
  chip,
  fingerprint,
  detail,
  detailTone = "muted",
  notice,
  testId,
}: {
  title: string;
  chip: React.ReactNode;
  fingerprint?: string | null;
  detail?: string | null;
  detailTone?: "muted" | "warn";
  notice?: string | null;
  testId?: string;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2" data-testid={testId}>
      <Monitor className="mt-px size-4 shrink-0 text-ink-muted" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-body text-ink">
          <span className="break-keep">{title}</span>
          {chip}
        </p>
        {fingerprint && <Fingerprint value={fingerprint} />}
        {detail && (
          <p
            className={
              detailTone === "warn"
                ? "break-keep text-meta text-warn"
                : "break-keep text-meta text-ink-muted"
            }
          >
            {detail}
          </p>
        )}
        {notice && (
          <p className="break-keep text-meta text-ink-muted" role="status">
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}

function Fingerprint({ value }: { value: string }) {
  const formatMessage = useFormatMessage();
  return (
    <p className="text-meta text-ink-muted">
      {formatMessage("settings.deviceKeys.fingerprintLabel")}{" "}
      <span
        className="whitespace-nowrap font-mono text-ink"
        data-numeric=""
        data-testid="device-key-fingerprint"
      >
        {value}
      </span>
    </p>
  );
}

// ---- a phone ------------------------------------------------------------------

function PhoneKeyRow({
  workspaceId,
  phone,
  locked,
  lockedReasonId,
}: {
  workspaceId: string;
  phone: DeviceKey;
  locked: boolean;
  lockedReasonId: string;
}) {
  const client = useQueryClient();
  const locale = useLocaleService();
  const formatMessage = useFormatMessage();
  const fingerprint = useFingerprint(phone.publicKey);
  const [asking, setAsking] = useState(false);
  const [revokeAsking, setRevokeAsking] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const label = phone.label.trim() || formatMessage("settings.deviceKeys.unnamedPhone");
  // #3145: read only while the approve panel is open (the list is the settings
  // page's own cache; a failed read says "could not compare", never a guess).
  const linked = useQuery({ ...linkedDevicesQuery(), enabled: asking });
  const nameOrigin = phoneNameOrigin(phone, linked.data);
  const noFingerprintId = useId();
  const startRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const noticeRef = useRef<HTMLParagraphElement | null>(null);
  // After an approval the trigger is gone (the row turns 지시 기기): focus the
  // outcome sentence instead of dropping it on <body> (design-review R2 M1).
  const landOnNotice = useRef(false);
  // Focus follows the two-step flow (ConfirmButton's rule): into the panel
  // when it opens, back to the trigger when it closes.
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) panelRef.current?.focus({ preventScroll: true });
    else if (wasAsking.current && !landOnNotice.current) {
      startRef.current?.focus({ preventScroll: true });
    }
    wasAsking.current = asking;
  }, [asking]);
  useEffect(() => {
    if (notice && landOnNotice.current) {
      landOnNotice.current = false;
      noticeRef.current?.focus({ preventScroll: true });
    }
  }, [notice]);
  const refresh = () =>
    void client.invalidateQueries({ queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId) });

  const endorse = useMutation({
    mutationFn: async () => {
      setNotice(null);
      const letter = await desktopDeviceKey.signEndorse({
        workspaceId,
        targetKeyId: phone.id,
        targetAlg: "p256",
        targetPublicKey: phone.publicKey,
        label: phone.label,
      });
      return submitEndorsement(workspaceId, phone.id, {
        rootKeyId: letter.rootKeyId,
        signature: letter.signature,
      });
    },
    onSuccess: () => {
      landOnNotice.current = true;
      setAsking(false);
      setNotice({ key: "settings.deviceKeys.endorsed", values: { name: label } });
    },
    onSettled: refresh,
  });

  // The letter, once signed, is kept until the server has it: a failed post
  // is retried with the same letter, never by signing again, and the note
  // says honestly that the host here already knows (security review M5).
  const [letter, setLetter] = useState<{
    rootKeyId: string;
    revokedAtMs: number;
    signature: string;
    host: DesktopHostDelivery;
  } | null>(null);
  const revoke = useMutation({
    mutationFn: async () => {
      setNotice(null);
      const signed =
        letter ??
        (await desktopDeviceKey.signRevoke({
          workspaceId,
          targetKeyId: phone.id,
          targetLabel: phone.label,
        }));
      setLetter(signed);
      await submitRevocation(workspaceId, phone.id, {
        rootKeyId: signed.rootKeyId,
        revokedAtMs: signed.revokedAtMs,
        signature: signed.signature,
      });
      return signed.host;
    },
    onSuccess: (host) => {
      setLetter(null);
      setNotice({ key: REVOKED_NOTICE_KEYS[host.state] });
    },
    onSettled: refresh,
  });

  const endorsed = phone.state === "endorsed";
  // #3119/#3129: approved before 「QR 연결로만」 — it keeps working, and says so.
  const linkNote = endorsed ? approvedLinkNote(phone) : null;
  const close = () => {
    setAsking(false);
    endorse.reset();
  };
  const error = endorse.isError
    ? serverError(formatMessage, endorse.error, formatMessage("settings.deviceKeys.endorseFailed"))
    : revoke.isError
      ? letter
        ? formatMessage(
            letter.host.state === "delivered"
              ? "settings.deviceKeys.revokeHostToldServerNot"
              : "settings.deviceKeys.revokeSignedServerNot",
            { reason: serverError(formatMessage, revoke.error, formatMessage("settings.deviceKeys.resend")) }
          )
        : serverError(formatMessage, revoke.error, formatMessage("settings.deviceKeys.revokeFailed"))
      : null;
  const noticeText = notice ? formatMessage(notice.key, notice.values as never) : null;

  const identity = (
    <div className="flex min-w-0 flex-1 items-start gap-2">
      <Smartphone className="mt-px size-4 shrink-0 text-ink-muted" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-body text-ink">
          <span className="min-w-0 break-keep">{label}</span>
          {endorsed ? (
            <StatusChip tone="ok">{formatMessage("settings.deviceKeys.chipEndorsed")}</StatusChip>
          ) : (
            <StatusChip tone="warn">{formatMessage("settings.deviceKeys.chipWaiting")}</StatusChip>
          )}
          {linkNote && <StatusChip tone="warn">{formatMessage(linkNote.chip)}</StatusChip>}
        </p>
        {/* The approve panel shows it large; one fingerprint on screen at a time. */}
        {fingerprint && !asking && <Fingerprint value={fingerprint} />}
        {linkNote && (
          <p className="break-keep text-meta text-ink-muted" data-testid="device-key-phone-link-note">
            {formatMessage(linkNote.detail)}
          </p>
        )}
      </div>
    </div>
  );

  const canApprove = !locked && fingerprint !== null;

  return (
    <li
      className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0"
      data-testid={`device-key-phone-${phone.id}`}
      data-device-key-state={phone.state}
    >
      {/* Same grammar as 연결된 기기 rows: identity left, the one action right;
          the row stacks while a confirmation is open. */}
      <div
        className={
          asking || revokeAsking
            ? "flex min-w-0 flex-col items-stretch gap-2"
            : "flex min-w-0 items-start justify-between gap-3"
        }
      >
        {identity}
        {!endorsed && !asking && (
          <div className="shrink-0">
            <Button
              ref={startRef}
              size="sm"
              variant="secondary"
              aria-disabled={locked || undefined}
              aria-describedby={locked ? lockedReasonId : undefined}
              className={locked ? "opacity-50" : undefined}
              onClick={() => {
                if (locked) return;
                setAsking(true);
              }}
              data-testid="device-key-endorse-start"
            >
              {formatMessage("settings.deviceKeys.endorseStart")}
            </Button>
          </div>
        )}
        {endorsed && (
          <div className={revokeAsking ? "min-w-0" : "shrink-0"}>
            <ConfirmButton
              label={formatMessage("settings.deviceKeys.revokeLabel")}
              subject={label}
              question={formatMessage("settings.deviceKeys.revokeQuestion")}
              confirmLabel={formatMessage("settings.deviceKeys.revokeConfirm")}
              busy={revoke.isPending}
              busyLabel={formatMessage("settings.deviceKeys.revoking")}
              disabled={locked}
              describedBy={locked ? lockedReasonId : undefined}
              onAskingChange={setRevokeAsking}
              onConfirm={() => revoke.mutate()}
              testId="device-key-revoke"
            />
          </div>
        )}
      </div>

      {!endorsed && asking && (
        <div
          ref={panelRef}
          tabIndex={-1}
          className="flex min-w-0 flex-col gap-2 rounded-md bg-surface-muted p-3 focus-visible:focus-ring"
          role="group"
          aria-label={formatMessage("settings.deviceKeys.endorsePanelAria", { name: label })}
          data-testid="device-key-endorse-confirm"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              close();
            }
          }}
        >
          <p className="break-keep text-body text-ink">
            {formatMessage("settings.deviceKeys.endorseLead")}
          </p>
          {fingerprint ? (
            <p
              className="whitespace-nowrap font-mono text-title text-ink"
              data-numeric=""
              data-testid="device-key-endorse-fingerprint"
            >
              {fingerprint}
            </p>
          ) : (
            <p className="break-keep text-meta text-ink-muted" id={noFingerprintId}>
              {formatMessage("settings.deviceKeys.noFingerprint")}
            </p>
          )}
          <div className="flex min-w-0 flex-col gap-px" data-testid="device-key-endorse-origin">
            <p className="break-keep text-meta text-ink" data-testid="device-key-endorse-registered">
              <span className="text-ink-muted">{formatMessage("settings.deviceKeys.registeredAtLabel")}</span>{" "}
              {registeredAtCopy(locale, phone.createdAtMs, Date.now())}
            </p>
            <p
              className="break-keep break-words text-meta text-ink"
              data-testid="device-key-endorse-name"
              data-name-origin={nameOrigin}
            >
              <span className="text-ink-muted">{formatMessage("settings.deviceKeys.nameLabel")}</span> {label}
            </p>
            {nameOrigin === "notInLinks" ? (
              // #3154 M2: 이름이 연결 목록에 없다는 것은 다른 폰일 수 있다는 신호다 —
              // 회색 보조 글씨 속에 묻히지 않게 위험 바탕·굵은 글씨로 세운다.
              <p
                className="mt-1 break-keep rounded-sm border border-danger/40 bg-danger-soft px-2 py-1.5 text-meta font-medium text-danger"
                data-testid="device-key-endorse-name-warning"
                role="note"
              >
                {formatMessage(PHONE_NAME_ORIGIN_KEYS[nameOrigin])}
              </p>
            ) : (
              <p className="break-keep text-meta text-ink-muted">
                {formatMessage(PHONE_NAME_ORIGIN_KEYS[nameOrigin])}
              </p>
            )}
            <p className="break-keep text-meta text-ink-muted">{formatMessage(PHONE_NAME_UNVERIFIED_KEY)}</p>
          </div>
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage("settings.deviceKeys.endorseTouchId")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              aria-busy={endorse.isPending || undefined}
              aria-disabled={!canApprove || undefined}
              aria-describedby={
                locked ? lockedReasonId : fingerprint === null ? noFingerprintId : undefined
              }
              className={canApprove ? undefined : "opacity-50"}
              onClick={() => {
                if (!canApprove || endorse.isPending) return;
                endorse.mutate();
              }}
              data-testid="device-key-endorse-submit"
            >
              {endorse.isPending
                ? formatMessage("settings.deviceKeys.endorsing")
                : formatMessage("settings.deviceKeys.endorseStart")}
            </Button>
            <Button size="sm" variant="ghost" onClick={close}>
              {formatMessage("common.action.cancel")}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p className="break-keep text-meta text-danger" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p
          ref={noticeRef}
          tabIndex={-1}
          className="break-keep text-meta text-ink-muted focus-visible:focus-ring"
          role="status"
          data-testid="device-key-phone-notice"
        >
          {noticeText}
        </p>
      )}
    </li>
  );
}

// ---- phones the server will not let a root approve (#3129) -------------------

// Each detail below ends with the phone's own 「QR 연결 필요」 steps (`clients/mobile/.../deviceKey/copy.ts`
// QR_LINK_STEPS), in the same order: the QR is scanned only before sign-in.

/**
 * An approved phone from before 「QR 연결로만」 (ADR-0146 D-6 증보, #3119): it
 * keeps working; the Mac marks it and recommends a QR re-link. `undefined`
 * (an older server) says nothing.
 */
function approvedLinkNote(phone: DeviceKey): { chip: PlainMessageKey; detail: PlainMessageKey } | null {
  if (phone.linkedSession === false) {
    return { chip: "settings.deviceKeys.chipNotQr", detail: "settings.deviceKeys.notQrDetail" };
  }
  if (phone.linkedFromMac === false) {
    return { chip: "settings.deviceKeys.chipNotMacQr", detail: "settings.deviceKeys.notMacQrDetail" };
  }
  return null;
}

/** Why a waiting phone cannot be approved, in the phone's own words. */
function unapprovableCopy(phone: DeviceKey): { detail: PlainMessageKey } {
  return phone.linkedSession === false
    ? { detail: "settings.deviceKeys.unapprovableNotQr" }
    : { detail: "settings.deviceKeys.unapprovableNotMacQr" };
}

function UnapprovablePhoneRow({ phone }: { phone: DeviceKey }) {
  const formatMessage = useFormatMessage();
  const fingerprint = useFingerprint(phone.publicKey);
  const label = phone.label.trim() || formatMessage("settings.deviceKeys.unnamedPhone");
  const copy = unapprovableCopy(phone);
  return (
    <li
      className="flex min-w-0 items-start gap-2 py-3 first:pt-0 last:pb-0"
      data-testid={`device-key-unapprovable-${phone.id}`}
      data-device-key-state={phone.state}
    >
      <Smartphone className="mt-px size-4 shrink-0 text-ink-muted" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-body text-ink">
          <span className="min-w-0 break-keep">{label}</span>
          <StatusChip tone="warn">{formatMessage("settings.deviceKeys.chipQrNeeded")}</StatusChip>
        </p>
        {fingerprint && <Fingerprint value={fingerprint} />}
        <p className="break-keep text-meta text-ink-muted">{formatMessage(copy.detail)}</p>
      </div>
    </li>
  );
}

// ---- this Mac's work host: does it check signatures? (#3129) ------------------

type Enforcement = NonNullable<DesktopHostPin["signatureEnforcement"]>;

/**
 * What the host's signature check is, in the page's words (#3117 status,
 * #3129 surface). `server_only` is the half state: the server requires
 * signatures and this host does not check them yet, because no root is pinned
 * — the way out is this Mac's root, which the row points at.
 */
function hostSignatureCopy(input: {
  host: DesktopHostPin;
  bound: boolean;
  pinned: boolean;
}): {
  enforcement: Enforcement;
  chip: PlainMessageKey;
  tone: "ok" | "warn" | "muted";
  detail: PlainMessageKey;
  /** The latch can be lowered here: workd latched it on the server's word
   *  (or could not read it), and the server no longer asks. */
  canReset: boolean;
  /** Why it cannot, when it is on and the person may wonder. */
  resetBlocked: PlainMessageKey | null;
} | null {
  const { host, bound, pinned } = input;
  const enforcement = host.signatureEnforcement;
  if (!host.running || enforcement === undefined) return null;
  if (!(host.workspaceMatches ?? host.matches)) return null;
  switch (enforcement) {
    case "enforced": {
      const by = host.signaturesRequiredBy ?? null;
      const serverAsks = host.serverRequiresSignatures === true;
      return {
        enforcement,
        chip: "settings.deviceKeys.hostOn",
        tone: "ok",
        detail:
          by === "config"
            ? "settings.deviceKeys.hostOnConfig"
            : by === "unreadable"
              ? "settings.deviceKeys.hostOnUnreadable"
              : serverAsks
                ? "settings.deviceKeys.hostOnServer"
                : "settings.deviceKeys.hostOnLatched",
        canReset: by !== "config" && !serverAsks,
        resetBlocked:
          by === "config"
            ? null
            : serverAsks
              ? "settings.deviceKeys.hostResetBlocked"
              : null,
      };
    }
    case "server_only":
      return {
        enforcement,
        chip: "settings.deviceKeys.hostServerOnly",
        tone: "warn",
        detail: !bound
          ? "settings.deviceKeys.hostServerOnlyUnbound"
          : pinned
            ? "settings.deviceKeys.hostServerOnlyPinned"
            : "settings.deviceKeys.hostServerOnlyUnpinned",
        canReset: false,
        resetBlocked: null,
      };
    case "off":
      return {
        enforcement,
        chip: "settings.deviceKeys.hostOff",
        tone: "muted",
        detail: "settings.deviceKeys.hostOffDetail",
        canReset: false,
        resetBlocked: null,
      };
  }
}

function HostSignatureRow({
  workspaceId,
  host,
  bound,
  pinned,
}: {
  workspaceId: string;
  host: DesktopHostPin | null;
  bound: boolean;
  pinned: boolean;
}) {
  const client = useQueryClient();
  const formatMessage = useFormatMessage();
  const hintId = useId();
  const [notice, setNotice] = useState<PlainMessageKey | null>(null);
  const reset = useMutation({
    mutationFn: async () => {
      setNotice(null);
      return desktopDeviceKey.resetSignatureRequirement(workspaceId);
    },
    onSuccess: ({ required }) =>
      setNotice(
        required ? "settings.deviceKeys.resetKeptOn" : "settings.deviceKeys.resetDone"
      ),
    onSettled: () => void client.invalidateQueries({ queryKey: LOCAL_KEY(workspaceId) }),
  });
  if (!host) return null;
  const copy = hostSignatureCopy({ host, bound, pinned });
  if (!copy) return null;
  // The shell rejects with a bare code string (Tauri), typed here as unknown.
  const failure: unknown = reset.error;
  // Choosing 취소 in the dialog is the person's answer, not a failure.
  const declined = reset.isError && failure === "device_key_declined";
  const error = reset.isError && !declined ? formatMessage(deviceKeyErrorKey(failure)) : null;
  // A local socket call: no server needed, so being offline does not block it.
  const disabled = reset.isPending;
  return (
    <div
      className="flex min-w-0 items-start gap-2"
      data-testid="device-key-host-signatures"
      data-signature-enforcement={copy.enforcement}
    >
      <Server className="mt-px size-4 shrink-0 text-ink-muted" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-body text-ink">
          <span className="break-keep">{formatMessage("settings.deviceKeys.hostSignatureTitle")}</span>
          <StatusChip tone={copy.tone}>{formatMessage(copy.chip)}</StatusChip>
        </p>
        <p
          className={
            copy.tone === "warn"
              ? "break-keep text-meta text-warn"
              : "break-keep text-meta text-ink-muted"
          }
          data-testid="device-key-host-signatures-detail"
        >
          {formatMessage(copy.detail)}
        </p>
        {copy.resetBlocked && (
          <p className="break-keep text-meta text-ink-muted">{formatMessage(copy.resetBlocked)}</p>
        )}
        {copy.canReset && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="sm"
              variant="secondary"
              aria-disabled={disabled || undefined}
              aria-busy={reset.isPending || undefined}
              aria-describedby={hintId}
              className={disabled ? "opacity-50" : undefined}
              onClick={() => {
                if (disabled) return;
                reset.mutate();
              }}
              data-testid="device-key-host-signatures-reset"
            >
              {reset.isPending ? formatMessage("common.state.checking") : formatMessage("settings.deviceKeys.resetAction")}
            </Button>
            <span id={hintId} className="break-keep text-meta text-ink-muted">
              {formatMessage("settings.deviceKeys.resetHint")}
            </span>
          </div>
        )}
        {error && (
          <p className="break-keep text-meta text-danger" role="alert">
            {error}
          </p>
        )}
        {(notice || declined) && (
          <p className="break-keep text-meta text-ink-muted" role="status">
            {declined
              ? formatMessage("settings.deviceKeys.resetDeclined")
              : notice
                ? formatMessage(notice)
                : null}
          </p>
        )}
      </div>
    </div>
  );
}
