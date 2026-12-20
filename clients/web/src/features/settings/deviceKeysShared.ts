import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import type { DesktopHostDelivery } from "@/lib/tauri";

/** This Mac's device key as the desktop shell says it (`device_key_status`). The 지시 서명 card and the composer's call line share it (#6739). */
export const DEVICE_KEY_LOCAL_QUERY_KEY = (workspaceId: string) =>
  ["settings", "device-key-local", workspaceId] as const;

/** This Mac's work host as the desktop shell says it (`work_host_status`). The 이 맥 card and the composer's call line share it (#6739). */
export const THIS_MAC_QUERY_KEY = ["settings", "this-mac-host"] as const;

/** The server's device key list for a workspace (settings prefix: reset with it). */
export const DEVICE_KEYS_QUERY_KEY = (workspaceId: string) =>
  ["settings", "device-keys", workspaceId] as const;

/**
 * How often the open 지시 서명 panel re-reads the server's key list (#3577).
 * A phone registers its key a moment AFTER its QR link is redeemed (key
 * generation, then `POST device-keys`), so the Mac's one refetch at link time
 * (`DevicesSection.onLinked`) runs before the row exists and the 30 s staleTime
 * then froze an empty list: 「승인 전」 on the phone, 「승인할 폰이 없습니다」 here.
 */
export const DEVICE_KEYS_POLL_MS = 5_000;

/**
 * What the local workd did with a revocation letter (D-7), said after the revocation itself. One whole
 * sentence per state and per screen, so no language has to glue two sentences together.
 */
export const REVOKED_NOTICE_KEYS = {
  delivered: "settings.deviceKeys.revokedDelivered",
  notRunning: "settings.deviceKeys.revokedHostOff",
  otherHost: "settings.deviceKeys.revokedOtherHost",
  refused: "settings.deviceKeys.revokedRefused",
} as const satisfies Record<DesktopHostDelivery["state"], PlainMessageKey>;

/** The same, when unlinking a device also ended that phone's instruction approval (설정 › 기기). */
export const PHONE_REVOKED_TOO_KEYS = {
  delivered: "settings.devices.phoneRevokedDelivered",
  notRunning: "settings.devices.phoneRevokedHostOff",
  otherHost: "settings.devices.phoneRevokedOtherHost",
  refused: "settings.devices.phoneRevokedRefused",
} as const satisfies Record<DesktopHostDelivery["state"], PlainMessageKey>;

// ---- what the approve panel says about a waiting phone (#3145) -----------------
//
// The list row's name is whatever the registering sign-in sent — the QR redeem
// name, unchecked by the server — and a key registered by someone holding a
// stolen refresh token carries a name they chose (ADR-0146 증보 2026-09-29
// 「남는 위험: 먼저 등록하는 쪽이 자리를 잡는다」). So the panel shows WHEN it was
// registered and WHERE the name comes from, next to the fingerprint the person
// compares. Both are aids: the fingerprint is what is trusted.

/** 「9월 29일 오후 2:03 (12분 전)」, in the viewer's language and zone. */
export function registeredAtCopy(locale: LocaleService, createdAtMs: number, nowMs: number): string {
  const ago = Math.max(0, nowMs - createdAtMs);
  const minutes = Math.floor(ago / 60_000);
  const relative =
    minutes < 1
      ? locale.formatMessage("settings.deviceKeys.justNow")
      : minutes < 60
        ? locale.formatMessage("settings.deviceKeys.minutesAgo", { count: minutes })
        : minutes < 60 * 24
          ? locale.formatMessage("settings.deviceKeys.hoursAgo", { count: Math.floor(minutes / 60) })
          : locale.formatMessage("settings.deviceKeys.daysAgo", { count: Math.floor(minutes / (60 * 24)) });
  const date = locale.formatDate(createdAtMs, {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return locale.formatMessage("settings.deviceKeys.registeredAt", { date, relative });
}

export type PhoneNameOrigin = "matchesLink" | "notInLinks" | "unknown";

/**
 * Whether a waiting phone's name is one the linked-device list also carries
 * (the QR redeem records the same name: `DeviceLinkDevice.name`). `undefined`
 * list = not loaded: say nothing more than that the name is the phone's own.
 */
export function phoneNameOrigin(
  key: { label: string },
  linked: readonly { label: string; platform: string }[] | undefined
): PhoneNameOrigin {
  if (linked === undefined) return "unknown";
  const same = linked.some((device) => {
    const platform = device.platform.trim().toLowerCase();
    return (platform === "ios" || platform === "iphone") && device.label === key.label;
  });
  return same ? "matchesLink" : "notInLinks";
}

export const PHONE_NAME_ORIGIN_KEYS = {
  matchesLink: "settings.deviceKeys.nameMatchesLink",
  notInLinks: "settings.deviceKeys.nameNotInLinks",
  unknown: "settings.deviceKeys.nameUnknown",
} as const satisfies Record<PhoneNameOrigin, PlainMessageKey>;

/** Always said: the name is not something the Mac or the server verified. */
export const PHONE_NAME_UNVERIFIED_KEY = "settings.deviceKeys.nameUnverified" satisfies PlainMessageKey;

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * The fingerprint a person compares between the phone and this Mac: SHA-256
 * over the 33 compressed key bytes, the first 10 bytes as upper-case hex in five
 * groups of four. The desktop shell's native dialog computes the same value
 * (`device_key/payload.rs` `fingerprint`, shared case `5BAF F89D E7DE 5C1D 7B61`).
 *
 * Lives in the web client, not in core: the phone's export-compliance tripwire
 * (`clients/mobile/__tests__/projectShape.test.ts`) keeps WebCrypto out of every
 * tree the app ships, core included.
 */
export async function deviceKeyFingerprint(publicKeyB64: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", decodeBase64(publicKeyB64))
  );
  const hex = Array.from(digest.slice(0, 10), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return hex.match(/.{4}/g)!.join(" ");
}

/** Root rows this app already tried to move on its own (#3103): one Touch ID
 *  prompt per row per app run, never a loop of them (a declined prompt
 *  refetches the list, which would otherwise ask again). Later attempts are
 *  the button. */
export const autoRebindTried = new Set<string>();

/** Test seam: forget the automatic attempts. */
export function resetAutoRebindForTests(): void {
  autoRebindTried.clear();
}
