// =============================================================================
// Desktop shell bridge (ADR-0133 P2, MOMO-603).
//
// The SAME bundle runs in a browser tab and inside the Tauri shell, so every
// native capability has to be optional at runtime, not at build time. This file
// is the only place in `clients/web` that knows that: everywhere else calls a
// plain async function and gets a browser-shaped answer (nothing found, no
// permission, no keychain) when there is no shell underneath.
//
// The Rust half lives in `clients/desktop/src-tauri/src/{deeplink,discovery,
// notification,notification_click,tray,keychain,session_refresh,updater,detect,harness_status,opener,
// pdf_viewer,downloads,pty,git_read,work_host,device_key,app_runs}.rs` and the
// command/event contract is documented in `clients/desktop/README.md`. Keep
// the three in sync — a renamed command fails at runtime, not at compile time.
//
// `@tauri-apps/api` is imported DYNAMICALLY on purpose. Vite splits it into its
// own chunk that a browser tab never requests, so the desktop bridge costs the
// web build nothing but a few bytes of guard code.
// =============================================================================

import { IS_TAURI } from "./env";
import { ACCOUNT_SLOTS, FIRST_SLOT, type AccountLedger } from "@momo/core/lib/accountSet";
import { keyPlatformOf } from "@momo/core/features/workbench/keymap";
import {
  CLICKABLE_OUTCOME,
  readClickableOutcome,
  type ClickableOutcome,
  type NotificationClick,
} from "@momo/core/features/notifications/bannerClick";
import type { HostedAgentProbe as HostedAgentProbeWire } from "@momo/core/features/hostedAgents/detect";
import type {
  LocalHarnessProbe,
  LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import type {
  LocalWorkHostStatus,
  LocalWorkHostToolsSynced,
  WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import type {
  HarnessProfileRef,
  ProfileRemoveOutcome,
} from "@momo/core/features/settings/harnessProfiles";
import type {
  GitReadCommand,
  GitReadResult,
} from "@momo/core/features/workbench/gitRead";
import type { AppRunLine } from "@momo/core/features/appRuns/model";

/** True when the native commands below can actually do something. */
export function isDesktop(): boolean {
  return IS_TAURI;
}

/** Event names emitted by the shell. Mirrors the Rust `*_EVENT` constants. */
export const DESKTOP_EVENT = {
  /** One accepted `momo://join` link. */
  deepLink: "momo:deep-link",
  /** The full current set of discovered servers. */
  discovery: "momo:discovery",
  /** Bytes downloaded so far while an update installs. */
  updateProgress: "momo:update-progress",
  /** One banner the shell reports clicks for was clicked (#5059). macOS only. */
  notificationClick: "momo:notification-click",
  /** A menu-bar menu entry that needs the page was picked (#5193). macOS only. */
  trayAction: "momo:tray-action",
} as const;

// ---- module plumbing --------------------------------------------------------

type CoreModule = typeof import("@tauri-apps/api/core");
type EventModule = typeof import("@tauri-apps/api/event");
type WindowModule = typeof import("@tauri-apps/api/window");

let corePromise: Promise<CoreModule> | null = null;
let eventPromise: Promise<EventModule> | null = null;
let windowPromise: Promise<WindowModule> | null = null;

function core(): Promise<CoreModule> {
  corePromise ??= import("@tauri-apps/api/core");
  return corePromise;
}

function events(): Promise<EventModule> {
  eventPromise ??= import("@tauri-apps/api/event");
  return eventPromise;
}

function windowApi(): Promise<WindowModule> {
  windowPromise ??= import("@tauri-apps/api/window");
  return windowPromise;
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: call } = await core();
  return call<T>(command, args);
}

/** Installation-wide language, in the shell's existing app-data directory (ADR-0213 §5). */
export function readLocalePreference(): Promise<unknown> {
  return invoke("locale_preference_read");
}

export function writeLocalePreference(preference: import("@momo/core/i18n").LocalePreference): Promise<void> {
  return invoke("locale_preference_write", { preference });
}

export function setLocaleMenu(labels: ReturnType<typeof import("@/i18n/desktopMenu").desktopMenuLabels>): Promise<void> {
  return invoke("locale_menu_set", { labels });
}

/** No-op unsubscribe, so callers can treat browser and desktop identically. */
const noop = () => {};

/**
 * Subscribe to a shell event. Resolves to the unsubscribe function; in a browser
 * it resolves immediately to a no-op, so `useEffect` cleanup stays uniform.
 */
async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!IS_TAURI) return noop;
  const { listen: subscribe } = await events();
  const unlisten = await subscribe<T>(event, ({ payload }) => handler(payload));
  return unlisten;
}

// ---- OS appearance (light/dark) ---------------------------------------------

/**
 * Listen for the OS switching between light and dark, as the native window reports it
 * (`tauri://theme-changed`, AP-1a #4186).
 *
 * WKWebView can update the dark-scheme media query's `matches` without dispatching its
 * `change` event until the page reloads, so the web store (`design/theme.ts`) listens to both
 * sources and takes whichever speaks last. In a browser tab this resolves at once to a no-op
 * and `@tauri-apps/api/window` is never requested.
 *
 * No Rust command is involved: the event comes from the window itself, so there is no
 * entry in `build.rs` `APP_COMMANDS` and no extra grant (`core:default` carries
 * `core:event:allow-listen`). `runtime-unverified` on a real WKWebView (#4186).
 */
export async function onSystemThemeChanged(
  handler: (scheme: "light" | "dark") => void
): Promise<() => void> {
  if (!IS_TAURI) return noop;
  const { getCurrentWindow } = await windowApi();
  return getCurrentWindow().onThemeChanged(({ payload }) => {
    handler(payload === "dark" ? "dark" : "light");
  });
}

// ---- native fullscreen (#4591) -----------------------------------------------

/**
 * Follow the window's native fullscreen state: `handler(true|false)` runs once with the current state and
 * again whenever the window is resized (entering or leaving fullscreen resizes it), so a person who presses the
 * green button or `Ctrl+Cmd+F` is followed without the page polling. Resize events that arrive while a read is
 * in flight are folded into one more read, so dragging a window edge does not queue a stream of IPC calls. Resolves to the unsubscribe function; in a
 * browser tab it resolves at once to a no-op and `@tauri-apps/api/window` is never requested.
 *
 * Why the page cares: in macOS fullscreen the traffic lights leave the window, so the inset the top row keeps for
 * them (`--titlebar-inset`, 80px) turns into dead space. The root stamp that folds it is
 * `lib/desktopFullscreen.ts`.
 *
 * No Rust command is involved: `is_fullscreen` is in `core:window:default` and the resize event is a `listen`
 * (`core:event:allow-listen`), both inside `core:default` which the main window holds. The page can read the
 * state but not set it (`set_fullscreen` is not granted); `shell_contract.rs` pins both halves. A read that fails
 * keeps the last state rather than guessing.
 */
export async function watchWindowFullscreen(
  handler: (fullscreen: boolean) => void
): Promise<() => void> {
  if (!IS_TAURI) return noop;
  const { getCurrentWindow } = await windowApi();
  const current = getCurrentWindow();
  let disposed = false;
  let reading = false;
  let dirty = false;
  // 창 가장자리를 끌 때 크기 변화는 초당 수십 번 온다. 읽는 동안 온 것은 한 번으로 합쳐 끝난 뒤 한 번만 다시 읽는다.
  const read = async () => {
    if (reading) {
      dirty = true;
      return;
    }
    reading = true;
    try {
      do {
        dirty = false;
        const fullscreen = await current.isFullscreen();
        if (!disposed) handler(fullscreen);
      } while (dirty && !disposed);
    } catch {
      /* 읽을 수 없으면 마지막 상태를 유지한다 */
    } finally {
      reading = false;
    }
  };
  await read();
  const unlisten = await current.onResized(() => {
    void read();
  });
  return () => {
    disposed = true;
    unlisten();
  };
}

// ---- window glass (AP-3 #4190) ------------------------------------------------

/**
 * True on the macOS desktop shell: the only place `window_vibrancy_set` does anything (the Rust command
 * answers `Ok(())` and does nothing elsewhere, so the page has to know for itself, or it would tell a
 * person their glass is on when nothing happened). The browser's `navigator.platform` is what the other
 * desktop-only rows read (`AppTitlebar`).
 */
export function isMacDesktop(): boolean {
  if (!IS_TAURI || typeof navigator === "undefined") return false;
  return keyPlatformOf(navigator.platform || navigator.userAgent) === "mac";
}

/**
 * Turn the window's blur-behind layer on or off (ADR-0189 증보 3 D6). Resolves `true` when the shell did it.
 * `false` is a normal answer: not the macOS shell, or the shell refused (the person is told in the settings
 * row, never by a throw). On the enable path the Rust side installs the blur first and only then makes the
 * webview canvas see-through, so the page may stamp `data-glass` once this resolves `true`, and has to take
 * `data-glass` off BEFORE calling it with `false`.
 */
export async function setWindowVibrancy(enabled: boolean): Promise<boolean> {
  if (!isMacDesktop()) return false;
  try {
    await invoke<void>("window_vibrancy_set", { enabled, material: "sidebar" });
    return true;
  } catch (error) {
    console.warn("[momo] window vibrancy failed", error);
    return false;
  }
}

/**
 * Point the app's native appearance at the scheme the page shows, or give it back to the system. The
 * `Sidebar` material blurs light or dark by the window's appearance, not by the page. Note the side effect:
 * it also moves the page's own dark-mode media query, so the caller pins it only while glass is on and the
 * scheme is pinned. `true` = applied; `false` = browser, or the shell refused.
 */
export async function setAppTheme(scheme: "light" | "dark" | "system"): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    await invoke<void>("app_theme_set", { scheme });
    return true;
  } catch (error) {
    console.warn("[momo] app theme failed", error);
    return false;
  }
}

// ---- the app icon on this Mac (#8158, ADR-0240 D5) ---------------------------

import type { CUSTOMIZE_MAP } from "@momo/core/design/customizeMap";

/** The icons the shell carries, by name (`src/app_icon.rs`). */
export type AppIconName = (typeof CUSTOMIZE_MAP)["appIcon"]["shape"]["options"][number];

/** The icon the app wears now. `null`: not the macOS shell, or it did not answer. */
export async function readAppIcon(): Promise<AppIconName | null> {
  if (!isMacDesktop()) return null;
  try {
    return await invoke<AppIconName>("app_icon_read");
  } catch (error) {
    console.warn("[momo] app icon read failed", error);
    return null;
  }
}

/** Wear `icon` now and remember it on this Mac. `false`: the shell refused, and the icon is what it was. */
export async function setAppIcon(icon: AppIconName): Promise<boolean> {
  if (!isMacDesktop()) return false;
  try {
    await invoke<AppIconName>("app_icon_set", { icon });
    return true;
  } catch (error) {
    console.warn("[momo] app icon change failed", error);
    return false;
  }
}

// ---- installed font families (#6603, #6703) ----------------------------------

import type { FontLanguageGroup } from "@momo/core/design/fontGroups";

export interface DesktopInstalledFont {
  name: string;
  localizedName?: string;
  languages: FontLanguageGroup[];
}

export type DesktopInstalledFontsResult =
  | { status: "ok"; families: string[]; fonts: DesktopInstalledFont[] }
  | { status: "unsupported" }
  | { status: "error" };

/**
 * Read installed font family names and supported CJK language markers on this
 * Mac (`installed_fonts_list`, #6603, #6703). Takes zero arguments and returns
 * sanitized family names, optional localized names, and closed language tags
 * only (no file paths, no URLs, no bytes). Off macOS desktop this resolves
 * immediately to `{ status: "unsupported" }` without requesting
 * `@tauri-apps/api/core`.
 */
export async function listDesktopInstalledFonts(): Promise<DesktopInstalledFontsResult> {
  if (!isMacDesktop()) return { status: "unsupported" };
  try {
    const raw = await invoke<unknown>("installed_fonts_list");
    if (!Array.isArray(raw)) return { status: "error" };
    const [{ normalizeFontName }, { normalizeFontKey, normalizeFontLanguageTags }] =
      await Promise.all([
        import("@momo/core/design/fontName"),
        import("@momo/core/design/fontGroups"),
      ]);
    const byKey = new Map<string, DesktopInstalledFont>();
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as { name?: unknown; localizedName?: unknown; languages?: unknown };
      if (!Array.isArray(record.languages)) continue;
      const name = normalizeFontName(record.name);
      if (name === undefined || name.startsWith(".")) continue;
      const key = normalizeFontKey(name);
      const rawLocalized = normalizeFontName(record.localizedName);
      const localizedName =
        rawLocalized !== undefined &&
        !rawLocalized.startsWith(".") &&
        normalizeFontKey(rawLocalized) !== key
          ? rawLocalized
          : undefined;
      const languages = normalizeFontLanguageTags(record.languages);
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.localizedName && localizedName) existing.localizedName = localizedName;
        if (languages.length > 0) {
          existing.languages = normalizeFontLanguageTags([...existing.languages, ...languages]);
        }
      } else {
        byKey.set(key, localizedName ? { name, localizedName, languages } : { name, languages });
      }
    }
    const fonts = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
    return {
      status: "ok",
      families: fonts.map((font) => font.name),
      fonts,
    };
  } catch {
    return { status: "error" };
  }
}

// ---- deep links -------------------------------------------------------------

/**
 * A `momo://join` link the OS handed to the shell.
 *
 * Contract: `docs/onboarding-deeplink.md`. `server` and `code` arrive
 * percent-decoded and trimmed; either may be empty (a link carrying only one of
 * them still saves typing), never both. `server` is NOT validated as a base URL
 * by the shell — the join surface re-validates it, exactly as the macOS client
 * does, so that rule keeps a single owner.
 */
export interface DeepLinkJoin {
  /** The raw link. Carries the invite code — do not log it. */
  url: string;
  server: string;
  code: string;
}

/** Listen for links that arrive while the app is running. */
export function onDeepLink(handler: (link: DeepLinkJoin) => void): Promise<() => void> {
  return listen<DeepLinkJoin>(DESKTOP_EVENT.deepLink, handler);
}

/**
 * Drain links that arrived before this webview could listen, and tell the shell
 * it is now listening.
 *
 * Clicking an invite link with the app closed launches it, and macOS delivers
 * the URL long before React mounts. The shell buffers those; this call is the
 * handshake that releases them. Call it ONCE, right after `onDeepLink` resolves
 * — earlier and the buffer is released to nobody, twice and the second call
 * returns nothing.
 */
export async function takePendingDeepLinks(): Promise<DeepLinkJoin[]> {
  if (!IS_TAURI) return [];
  return invoke<DeepLinkJoin[]>("deep_link_take_pending");
}

// ---- LAN server discovery ---------------------------------------------------

/**
 * A server advertised on the LAN as `_momo._tcp`. The advertisement carries the
 * machine's `.local` name (TXT `base`) and its LAN address (TXT `ipv4`); the
 * shell has already chosen the one this runtime can dial (MOMO-609).
 */
export interface DiscoveredServer {
  /** The address to dial, exactly as advertised — this is what gets prefilled. */
  baseUrl: string;
  /** Short label naming the machine, e.g. `MacBook-Pro-2.local:28000`. */
  displayHost: string;
  /** Bonjour instance name, e.g. `momo`. */
  instanceName: string;
}

export interface DiscoveryPayload {
  servers: DiscoveredServer[];
  /** False on the last event of a scan. */
  scanning: boolean;
}

/** Listen for discovery results. The shell emits the FULL set every time. */
export function onDiscovery(handler: (payload: DiscoveryPayload) => void): Promise<() => void> {
  return listen<DiscoveryPayload>(DESKTOP_EVENT.discovery, handler);
}

/**
 * Start a scan. Results arrive through `onDiscovery`, so subscribe first.
 *
 * Never rejects: no responder, no permission and nothing on the network are the
 * same outcome to the person looking at the screen — an empty list — and
 * discovery is an offer, not a step. The cause is logged for the console.
 */
export async function startDiscovery(timeoutMs?: number): Promise<void> {
  if (!IS_TAURI) return;
  try {
    await invoke<void>("discovery_start", { timeoutMs });
  } catch (error) {
    console.warn("[momo] server discovery unavailable", error);
  }
}

/** Stop a scan early. Idempotent. */
export async function stopDiscovery(): Promise<void> {
  if (!IS_TAURI) return;
  try {
    await invoke<void>("discovery_stop");
  } catch {
    /* nothing to stop */
  }
}

// ---- external links ---------------------------------------------------------

/**
 * Open an https link in the OS browser. Returns false when it did not open.
 *
 * `target="_blank"` is enough in a browser tab and does NOTHING in this shell:
 * wry leaves WKWebView's new-window request unimplemented, so an anchor that
 * works in Chrome is a dead control in the desktop build. Callers therefore ask
 * here first and only fall back to the anchor's own behaviour in a browser.
 *
 * A refusal is a return value, not an exception: the Rust side re-validates the
 * address and the caller has an inline failure state either way, so there is
 * nothing for a throw to add.
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    await invoke<void>("open_external_url", { url });
    return true;
  } catch (error) {
    console.warn("[momo] external link did not open", error);
    return false;
  }
}

// ---- PDF attachments (#2701) ------------------------------------------------

/**
 * Open PDF bytes in the OS default viewer. Throws when the shell refused or the
 * viewer did not launch; a browser tab has no such path and throws too.
 *
 * The bytes go as a RAW invoke body (no JSON number array for a 100 MB file),
 * and the display name rides a percent-encoded header because a raw body has
 * nowhere else to carry it. The Rust side (`pdf_viewer.rs`) re-checks the
 * `%PDF-` header and derives its own `.pdf` file name from this one.
 */
export async function openPdfInDesktopViewer(
  bytes: Uint8Array,
  name: string
): Promise<void> {
  if (!IS_TAURI) throw new Error("desktop viewer unavailable");
  const { invoke: call } = await core();
  await call<void>("open_pdf_attachment", bytes, {
    headers: { "x-oort-file-name": encodeURIComponent(name) },
  });
}

// ---- downloads folder (#4587) ------------------------------------------------

/**
 * Why a native download call did not complete. The panel maps each to a sentence and a
 * next step; none of them carries a path (the shell never shows one).
 *
 *   too-large    the bytes were over the shell's ceiling (the attachment contract)
 *   denied       the OS refused the write (the Downloads privacy prompt was declined)
 *   disk-full    no room left
 *   missing      the saved file is gone (moved or deleted since)
 *   not-openable a kind of file that runs or installs what it is given: revealed, not opened
 *   refused      the shell refused the request itself (a name it will not touch)
 *   failed       anything else, including "this is not the desktop shell"
 */
export type DesktopDownloadErrorCode =
  | "too-large"
  | "denied"
  | "disk-full"
  | "missing"
  | "not-openable"
  | "refused"
  | "failed";

export class DesktopDownloadError extends Error {
  readonly code: DesktopDownloadErrorCode;
  constructor(code: DesktopDownloadErrorCode) {
    super(`desktop download ${code}`);
    this.name = "DesktopDownloadError";
    this.code = code;
  }
}

/** The shell's error strings start with a code (`downloads.rs`); anything unknown is `failed`. */
export function desktopDownloadErrorCode(error: unknown): DesktopDownloadErrorCode {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  if (text.startsWith("refused: larger than")) return "too-large";
  if (text.startsWith("refused: this kind of file")) return "not-openable";
  if (text.startsWith("refused")) return "refused";
  if (text === "denied") return "denied";
  if (text === "disk_full") return "disk-full";
  if (text === "missing") return "missing";
  return "failed";
}

async function downloadCall<T>(command: string, run: () => Promise<T>): Promise<T> {
  if (!IS_TAURI) throw new DesktopDownloadError("failed");
  try {
    return await run();
  } catch (error) {
    console.warn(`[momo] ${command} did not complete`);
    throw new DesktopDownloadError(desktopDownloadErrorCode(error));
  }
}

/**
 * The download panel's native half (`downloads.rs`, capability `downloads.json`). A file is
 * always named by the bare `fileName` the shell returned from `save`: the page never holds or
 * sends a path, and the shell resolves the name inside the Downloads folder. Every call but
 * `probe` throws a `DesktopDownloadError` when it did not happen; a browser tab throws
 * `failed` (there is no panel there, so nothing calls these).
 */
export const desktopDownloads = {
  /**
   * Write the bytes into the Downloads folder. The bytes go as a RAW invoke body (no JSON
   * number array for a 100 MB file) and the display name rides a percent-encoded header; the
   * shell re-derives the file name and returns the one it used.
   */
  save(bytes: Uint8Array, name: string): Promise<{ fileName: string }> {
    return downloadCall("download_save", async () => {
      const { invoke: call } = await core();
      return call<{ fileName: string }>("download_save", bytes, {
        headers: { "x-oort-file-name": encodeURIComponent(name) },
      });
    });
  },
  /** Which of these saved files are still in the Downloads folder (same order). */
  async probe(fileNames: readonly string[]): Promise<boolean[]> {
    if (fileNames.length === 0) return [];
    if (!IS_TAURI) throw new DesktopDownloadError("failed");
    let present: unknown;
    try {
      present = await invoke<unknown>("download_probe", { request: { fileNames } });
    } catch {
      // Unknown is not "deleted": the caller keeps whatever it knew.
      throw new DesktopDownloadError("failed");
    }
    // The answer is one flag per name, in order. A short or malformed one is no answer:
    // reading the missing flags as "absent" would mark every file deleted.
    if (!Array.isArray(present) || present.length !== fileNames.length) {
      throw new DesktopDownloadError("failed");
    }
    return present.map((flag) => flag === true);
  },
  /** Show the file in Finder. */
  reveal(fileName: string): Promise<void> {
    return downloadCall("download_reveal", () =>
      invoke<void>("download_reveal", { request: { fileName } })
    );
  },
  /** Open the file with its default application (the shell refuses kinds that run or install). */
  open(fileName: string): Promise<void> {
    return downloadCall("download_open", () =>
      invoke<void>("download_open", { request: { fileName } })
    );
  },
  /** Open the Downloads folder itself. */
  openFolder(): Promise<void> {
    return downloadCall("download_folder_open", () => invoke<void>("download_folder_open"));
  },
};

// ---- local hosted-agent detection (T-5) ------------------------------------

/**
 * One allowlisted detector, observed. Product copy lives in momo-core, not here.
 *
 * A browser tab always sees `[]`. A failed native probe is the same as "nothing
 * found": the invite surface stays silent rather than drawing an error about
 * a missing optional app.
 */
export type HostedAgentProbe = HostedAgentProbeWire;

/** Passive signatures only. Never scans ports. Empty when not in the shell. */
export async function detectHostedAgents(): Promise<HostedAgentProbe[]> {
  if (!IS_TAURI) return [];
  try {
    return await invoke<HostedAgentProbe[]>("detect_hosted_agents");
  } catch {
    return [];
  }
}

// ---- local harness detection (#2813, #6494) --------------------------------

/**
 * `claude`·`codex` on this Mac and what each CLI says about its login, as
 * three values (ADR-0190 D3-a). The shell runs only `claude auth status` and
 * `codex login status`, reads the exit code only, and takes no arguments from
 * here. A browser tab and a failed call both read as "not installed".
 *
 * Returns only the two auth-checked harnesses (`claude`, `codex`) so surfaces
 * like first-run, Add Subscription, and the sign-in dialog never see login UI
 * for install-only tools (ADR-0228 로1).
 */
export async function detectLocalHarnesses(): Promise<LocalHarnessProbe[]> {
  // Loaded on call, like `@tauri-apps/api`, so the boot chunk does not grow.
  const { normalizeLocalHarnessProbes } = await import(
    "@momo/core/features/hostedAgents/detect"
  );
  if (!IS_TAURI) return normalizeLocalHarnessProbes([]);
  try {
    return normalizeLocalHarnessProbes(
      await invoke<unknown>("detect_local_harnesses")
    );
  } catch {
    return normalizeLocalHarnessProbes([]);
  }
}

/**
 * All four allowlisted local tools on this Mac (ADR-0228 D1 · 상한 · 로1, #6494):
 * - `claude` · `codex`: installed + 3-value login state (exit code only)
 * - `grok` · `antigravity` (executable `agy`): installed only (0 status commands; `auth` is always `"unknown"`)
 *
 * Calls the same zero-argument `detect_local_harnesses` shell command once.
 * A browser tab and a failed call both read as all four not installed.
 */
export async function detectLocalTools(): Promise<LocalToolProbe[]> {
  const { normalizeLocalToolProbes } = await import(
    "@momo/core/features/hostedAgents/detect"
  );
  if (!IS_TAURI) return normalizeLocalToolProbes([]);
  try {
    return normalizeLocalToolProbes(
      await invoke<unknown>("detect_local_harnesses")
    );
  } catch {
    return normalizeLocalToolProbes([]);
  }
}

export type LocalToolsProbeResult =
  | { readonly ok: true; readonly probes: LocalToolProbe[] }
  | { readonly ok: false };

/**
 * 「이 맥의 도구 보기」(`detect_local_harnesses`) 한 길로 도구 넷의 설치 상태를 읽는다.
 * 셸 호출이 실패하면 빈 목록으로 숨기지 않고 `{ ok: false }`를 돌려줘 「못 읽음」과 「넷 다 없음」을 가른다.
 */
export async function probeLocalTools(): Promise<LocalToolsProbeResult> {
  const { normalizeLocalToolProbes } = await import(
    "@momo/core/features/hostedAgents/detect"
  );
  if (!IS_TAURI) return { ok: true, probes: normalizeLocalToolProbes([]) };
  try {
    return {
      ok: true,
      probes: normalizeLocalToolProbes(
        await invoke<unknown>("detect_local_harnesses")
      ),
    };
  } catch {
    return { ok: false };
  }
}

// ---- account profiles (#2878, ADR-0191 D1, ADR-0190 D3-f) ---------------------

/**
 * oort 프로필 폴더. 웹뷰는 하네스 id와 라벨만 넘기고, 폴더는 셸이 정하고 검사한다
 * (`harness_profile.rs`). 브라우저 탭에는 프로필이 없다: 목록은 빈 배열, 나머지는
 * 거부한다.
 */
export async function harnessProfileList(): Promise<HarnessProfileRef[]> {
  const { normalizeProfileList } = await import("@momo/core/features/settings/harnessProfiles");
  if (!IS_TAURI) return [];
  try {
    return normalizeProfileList(await invoke<unknown>("harness_profile_list"));
  } catch {
    return [];
  }
}

/** 새 빈 프로필 폴더. 같은 라벨이 있으면 셸이 거부한다(「already exists」). */
export async function harnessProfileCreate(profile: HarnessProfileRef): Promise<void> {
  if (!IS_TAURI) throw new Error("not_desktop");
  await invoke<void>("harness_profile_create", { profile });
}

/** 그 프로필 폴더로 돌린 D3-a 상태 명령. 실패하면 「모름」. */
export async function harnessProfileStatus(profile: HarnessProfileRef): Promise<LocalHarnessProbe> {
  const unknown: LocalHarnessProbe = { id: profile.harness, installed: false, auth: "unknown" };
  if (!IS_TAURI) return unknown;
  try {
    const { normalizeLocalHarnessProbes } = await import(
      "@momo/core/features/hostedAgents/detect"
    );
    const raw = await invoke<unknown>("harness_profile_status", { profile });
    return normalizeLocalHarnessProbes([raw]).find((row) => row.id === profile.harness) ?? unknown;
  } catch {
    return unknown;
  }
}

/**
 * 이 맥의 「원격 작업」 계정 폴더로 돌린 상태 명령(#3157). 폴더는 셸이 workd에게
 * 묻는다(`prepare_remote_profile`). 실패하면 「모름」.
 */
export async function harnessProfileRemoteStatus(profile: HarnessProfileRef): Promise<LocalHarnessProbe> {
  const unknown: LocalHarnessProbe = { id: profile.harness, installed: false, auth: "unknown" };
  if (!IS_TAURI) return unknown;
  try {
    const { normalizeLocalHarnessProbes } = await import(
      "@momo/core/features/hostedAgents/detect"
    );
    const raw = await invoke<unknown>("harness_profile_remote_status", { profile });
    return normalizeLocalHarnessProbes([raw]).find((row) => row.id === profile.harness) ?? unknown;
  } catch {
    return unknown;
  }
}

/**
 * 폴더 삭제. 셸이 상태 명령을 다시 돌려 「로그인 안 됨」일 때만 지운다. 거부(경로
 * 검사 실패)는 reject, 지우지 않은 결말은 `still_signed_in`·`unknown`.
 */
export async function harnessProfileRemove(profile: HarnessProfileRef): Promise<ProfileRemoveOutcome> {
  if (!IS_TAURI) throw new Error("not_desktop");
  const { normalizeRemoveOutcome } = await import("@momo/core/features/settings/harnessProfiles");
  return normalizeRemoveOutcome(await invoke<unknown>("harness_profile_remove", { profile }));
}

// ---- local terminal lane (#2772 shell, #2774 panes) ---------------------------

/**
 * What a pane asks the shell to run. Never a path or an argv: `shell` is the
 * login shell, `harness` one id the shell resolves on this Mac (ADR-0190 D1·D3),
 * `login` one row of the shell's sign-in list (ADR-0190 D3-f, #2816) — only the
 * sign-in dialog builds it, never the dock.
 */
export type PtyProgram =
  | { kind: "shell" }
  | {
      kind: "harness";
      id: "claude" | "codex" | "grok";
      /**
       * 프로필 라벨(#3010, ADR-0191 D1): 기본 AI 표의 「로컬 터미널 새 세션」 선택.
       * 없으면 이 맥의 기본 위치. 셸이 폴더를 정하고, 폴더가 없으면 거부한다.
       */
      profile?: string;
    }
  | {
      kind: "login";
      id: "claude" | "codex";
      method: "browser" | "device";
      /** 프로필 라벨(#2878). 없으면 이 맥의 기본 위치. 셸이 폴더를 정한다. */
      profile?: string;
    }
  /**
   * 이 맥의 「원격 작업」 계정 폴더로 하는 로그인(#3157, ADR-0191 D1 A 레인). 라벨만
   * 넘긴다: 폴더는 셸이 workd에게 묻고 자기가 계산한 경로와 같을 때만 믿는다.
   */
  | { kind: "remoteLogin"; id: "claude" | "codex"; method: "browser" | "device"; profile: string }
  /**
   * 공식 CLI 로그아웃(ADR-0190 D3-f A2·A5). `profile`이 있으면 그 oort 프로필 폴더의 것이고,
   * 없으면 이 맥의 기본 위치다(「내 도구」 카드 연결 끊기, ADR-0198 D3).
   */
  | { kind: "logout"; id: "claude" | "codex"; profile?: string };

export interface PtyExit {
  id: number;
  code: number | null;
  signal: string | null;
}

export interface PtySpawnRequest {
  program: PtyProgram;
  /**
   * 시작 폴더(#2775). 이 맥의 홈 안의 절대 경로여야 하고, 셸이 다시 검사한다
   * (없음·파일·`..`·읽을 수 없음·홈 밖은 거부). 없으면 홈.
   */
  cwd?: string;
  cols: number;
  rows: number;
}

/**
 * The five `pty_*` commands, desktop only (README 「pty_spawn」 줄). Output
 * arrives raw on `onOutput` and must be acknowledged with `ack` (batched, see
 * `@momo/core/features/workbench/ptyFlow`). A browser tab has no PTY: every
 * method rejects there, and the dock that calls them is never mounted.
 */
export const desktopPty = {
  async spawn(
    request: PtySpawnRequest,
    onOutput: (bytes: ArrayBuffer) => void,
    onExit: (exit: PtyExit) => void,
    /**
     * A harness pane's status signal (`pane_signal.rs` `PaneSignalEvent`):
     * `{ from: "hook" | "report", signal }`. `hook` is a hook line on the
     * app-only socket (#2776); `report` is the program's own OSC 7501 report,
     * which the shell reads in `program_status.rs` and reduces to the same
     * closed `PaneSignal` (null = the program withdrew it, #5579). Unknown
     * values arrive as-is; the caller parses them with `parsePaneSignalEvent`
     * in `@momo/core` workbench `paneStatus`. The webview derives nothing
     * from output.
     */
    onSignal: (signal: unknown) => void = () => undefined
  ): Promise<number> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    const { invoke: call, Channel } = await core();
    const output = new Channel<ArrayBuffer>();
    output.onmessage = onOutput;
    const exit = new Channel<PtyExit>();
    exit.onmessage = onExit;
    const signal = new Channel<unknown>();
    signal.onmessage = onSignal;
    return call<number>("pty_spawn", { request, onOutput: output, onExit: exit, onSignal: signal });
  },

  /**
   * One raw body of at most 1 MiB. Calls reach the child in the order they
   * were made, so a caller does not await one before the next. Rejects with a
   * message starting `busy` when the child is not reading its input.
   */
  async write(id: number, bytes: Uint8Array): Promise<void> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    const { invoke: call } = await core();
    await call<void>("pty_write", bytes, { headers: { "x-oort-pty-id": String(id) } });
  },

  async resize(id: number, cols: number, rows: number): Promise<void> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    await invoke<void>("pty_resize", { id, cols, rows });
  },

  async kill(id: number): Promise<void> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    await invoke<void>("pty_kill", { id });
  },

  async ack(id: number, bytes: number): Promise<void> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    await invoke<void>("pty_ack", { id, bytes });
  },
};

// ---- local git reads (#2855) --------------------------------------------------

/**
 * One of the eight fixed git reads (ADR-0190 D3-c) in the folder pane
 * `paneId` (a `desktopPty.spawn` id) was opened in. The page names a command
 * number and a pane only; the shell parses stdout and returns fields — never
 * a commit subject, file contents, a remote URL or a full path. Nothing goes
 * to the server. A browser tab, a closed pane or a failed call read as
 * `unknown`.
 */
export async function readWorkbenchGit(
  command: GitReadCommand,
  paneId: number
): Promise<GitReadResult> {
  const { normalizeGitReadResult, GIT_READ_UNKNOWN } = await import(
    "@momo/core/features/workbench/gitRead"
  );
  if (!IS_TAURI) return GIT_READ_UNKNOWN;
  try {
    return normalizeGitReadResult(
      await invoke<unknown>("workbench_git_read", { request: { command, paneId } })
    );
  } catch {
    return GIT_READ_UNKNOWN;
  }
}

// ---- where a new session starts (#2775, ADR-0190 D3-c 증보 2026-10-01) -------

/** git 저장소인가: 아님 · 저장소지만 커밋 없음 · 커밋 있음(worktree를 만들 수 있다). */
export type FolderRepoState = "none" | "empty" | "ready";

/** 셸이 검사해 돌려준 폴더. `path`는 정규화된 절대 경로다. */
export interface FolderFacts {
  path: string;
  name: string;
  repo: FolderRepoState;
}

export interface WorktreeMade {
  path: string;
  branch: string;
}

function folderFacts(raw: unknown): FolderFacts {
  const row = (raw ?? {}) as Record<string, unknown>;
  if (typeof row.path !== "string" || typeof row.name !== "string") throw new Error("refused: bad folder");
  const repo: FolderRepoState = row.repo === "ready" || row.repo === "empty" ? row.repo : "none";
  return { path: row.path, name: row.name, repo };
}

/**
 * 새 세션의 시작 위치를 위한 세 명령. 폴더 고르기는 셸이 네이티브 대화상자를 연다
 * (웹뷰에는 `dialog` 권한이 없다). 거부는 `refused: …`, worktree 실패는
 * `worktree_failed: …`로 reject한다. 브라우저 탭에는 로컬 터미널이 없어 전부 reject.
 */
export const desktopStart = {
  /** null = 취소. */
  async pick(): Promise<FolderFacts | null> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    const raw = await invoke<unknown>("workbench_folder_pick");
    return raw === null ? null : folderFacts(raw);
  },
  async inspect(path: string): Promise<FolderFacts> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    return folderFacts(await invoke<unknown>("workbench_folder_inspect", { request: { path } }));
  },
  /** 유일한 git 쓰기: `git worktree add`(ADR-0190 D3-c 증보 2026-10-01). */
  async createWorktree(path: string): Promise<WorktreeMade> {
    if (!IS_TAURI) throw new Error("local terminal unavailable");
    const raw = (await invoke<unknown>("workbench_worktree_create", { request: { path } })) as Record<
      string,
      unknown
    >;
    if (typeof raw?.path !== "string" || typeof raw.branch !== "string") {
      throw new Error("worktree_failed: bad answer");
    }
    return { path: raw.path, branch: raw.branch };
  },
};

// ---- this Mac as a work host (#2778, ADR-0188 D2) -----------------------------

/**
 * The six `work_host_*` commands (`clients/desktop/src-tauri/src/work_host.rs`).
 * Every call rejects with the shell's error code (a short snake_case string,
 * `thisMacErrorMessage` turns it into a sentence); in a browser tab each one
 * rejects with `unsupported_platform`, and `status` resolves `null`.
 *
 * `register` hands the owner's access token to the shell, which passes it to
 * `momo-workd register` in that child's environment only.
 */
/** The account a work-host command comes from (ADR-0227 마3-23): `work_host.rs` `OwnerClaim`. */
export type WorkHostOwner = WorkHostAccount;

/** Every work-host command names its account; the shell runs it for the registering one only. */
const ownerArg = (owner: WorkHostOwner | null) => (owner ? { owner } : {});

/** Answer the shell's fresh read of the main window's non-secret account ledger. */
export async function listenForWorkHostLedger(read: () => AccountLedger | null): Promise<void> {
  if (!IS_TAURI) return;
  const { emit } = await events();
  await listen<string>("momo:read-account-ledger", nonce => {
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nonce)) {
      void emit(`momo:account-ledger-${nonce}`, read()).catch(() => {});
    }
  });
}

export const desktopWorkHost = {
  async status(): Promise<LocalWorkHostStatus | null> {
    if (!IS_TAURI) return null;
    return invoke<LocalWorkHostStatus>("work_host_status");
  },
  // The account (ADR-0227 마3-23, #6176) rides on every command: the shell
  // records which account registered this Mac and refuses another's commands.
  async register(
    request: {
      serverUrl: string;
      workspaceId: string;
      displayName: string;
      accessToken: string;
    },
    owner: WorkHostOwner | null
  ): Promise<LocalWorkHostStatus> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<LocalWorkHostStatus>("work_host_register", { request: { ...request, ...ownerArg(owner) } });
  },
  async start(owner: WorkHostOwner | null): Promise<LocalWorkHostStatus> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<LocalWorkHostStatus>("work_host_start", ownerArg(owner));
  },
  async stop(owner: WorkHostOwner | null): Promise<LocalWorkHostStatus> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<LocalWorkHostStatus>("work_host_stop", ownerArg(owner));
  },
  /** `orphan`: the registering account is not on this device; any account may clear it. */
  async forget(owner: WorkHostOwner | null, orphan = false, hostId?: string): Promise<LocalWorkHostStatus> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<LocalWorkHostStatus>("work_host_forget", { ...ownerArg(owner), ...(orphan ? { orphan: true, hostId } : {}) });
  },
  /**
   * 「채널에 공유」·「공유 끄기」(#2867): hand the shell one shared pane's S1 body.
   * `momo-workd` signs `PATCH …/work-sessions/{id}/share` as THIS host (the host
   * key never reaches the page) and sends it. The page names a session id and
   * the body; it never builds a path, a signature or a header. Rejects with a
   * closed code: workd's `share_*` labels (`share_forbidden`, `share_session_ended`…)
   * or a socket code (`not_running`, `socket_unavailable`).
   */
  async share(sessionId: string, body: Record<string, unknown>, owner: WorkHostOwner | null): Promise<void> {
    if (!IS_TAURI) throw "unsupported_platform";
    await invoke<void>("work_host_share", { sessionId, body, ...ownerArg(owner) });
  },
  /**
   * 「다시 맞추기」(#7704): re-scan the closed adapter table on PATH, rewrite
   * `workd.json`'s `tools` without changing host identity, and restart workd.
   * Invoked only on explicit user click; returns tool keys and running state only.
   */
  async syncTools(owner: WorkHostOwner | null): Promise<LocalWorkHostToolsSynced> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<LocalWorkHostToolsSynced>("work_host_sync_tools", ownerArg(owner));
  },
};

/**
 * 이 맥의 「원격 작업」 계정 선택(#3157, workd `set_remote_profile`·
 * `prepare_remote_profile`). 웹은 하네스와 라벨만 넘기고 경로는 받지 않는다. 실패는
 * throw 하지 않고 닫힌 코드(workd 거부 라벨·소켓 코드)로 돌려준다.
 */
export const desktopRemoteProfile = {
  async set(
    harness: "claude" | "codex",
    label: string | null,
    owner: WorkHostOwner | null
  ): Promise<{ ok: true; reset: boolean } | { ok: false; code: string }> {
    if (!IS_TAURI) return { ok: false, code: "unsupported_platform" };
    const { remoteProfileCodeOf } = await import("@momo/core/features/settings/remoteWorkProfile");
    try {
      const answer = await invoke<{ reset?: unknown }>("work_host_set_remote_profile", { harness, label, ...ownerArg(owner) });
      return { ok: true, reset: answer?.reset === true };
    } catch (error) {
      return { ok: false, code: remoteProfileCodeOf(error) };
    }
  },
  async prepare(
    harness: "claude" | "codex",
    label: string,
    owner: WorkHostOwner | null
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    if (!IS_TAURI) return { ok: false, code: "unsupported_platform" };
    const { remoteProfileCodeOf } = await import("@momo/core/features/settings/remoteWorkProfile");
    try {
      await invoke<void>("work_host_prepare_remote_profile", { harness, label, ...ownerArg(owner) });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: remoteProfileCodeOf(error) };
    }
  },
};

// ---- this Mac's device key (#3025, ADR-0146 개정 R2 D-3·D-6·D-7) -------------

/** `device_key_status` (`clients/desktop/src-tauri/src/device_key/mod.rs`). */
export interface DesktopDeviceKeyStatus {
  support:
    | "ready"
    | "absent"
    | "unsupported"
    | "unsigned_build"
    | "entitlement_missing"
    | "error";
  detail: string | null;
  publicKey: string | null;
  fingerprint: string | null;
  root: { keyId: string; memberId: string; publicKey: string } | null;
  reuseWindowSeconds: number;
  host: DesktopHostPin | null;
}

/** `device_key::HostPin` — this Mac's workd, as it says it. */
export interface DesktopHostPin {
  running: boolean;
  /** The host is this workspace's and this bound root's member's. */
  matches: boolean;
  pinnedRootKeyId: string | null;
  /**
   * R2 on this host (#3117): `enforced` refuses unsigned instructions,
   * `server_only` is the half state (the server requires signatures, this host
   * does not yet — no root pinned), `off` neither. Absent from a shell before
   * #3117.
   */
  signatureEnforcement?: "enforced" | "server_only" | "off";
  /** The host is this workspace's, with or without a bound root (#3129). */
  workspaceMatches?: boolean;
  /** What the server last told the host; null before its first answer. */
  serverRequiresSignatures?: boolean | null;
  /** Why the host enforces. */
  signaturesRequiredBy?: "config" | "server" | "unreadable" | null;
}

/** `device_key_sign_control`'s request (`payload::ControlRequest`). A spawn
 * with `sessionId` is a resume: the successor id the owner signs (v2). */
export interface DesktopControlRequest {
  workspaceId: string;
  instanceId: string;
  hostId: string;
  sessionId?: string | null;
  nonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
  content:
    | { kind: "input"; mode: "queue" | "interrupt"; text: string }
    | {
        kind: "spawn";
        agentMemberId: string;
        folderId: string;
        /** v2 (#3028): the harness and the session channel are signed. */
        tool: string;
        channelId: string;
        firstPrompt: string;
      }
    | {
        /** #3592 (control v4): a NEW task. The shell signs the NFC title and
         * prompt, shows both in its dialog, and refuses what the server would. */
        kind: "spawn_task";
        agentMemberId: string | null;
        folderId: string;
        tool: string;
        channelId: string;
        threadRootId: string | null;
        originMessageId: string | null;
        label: string;
        prompt: string;
      }
    | {
        kind: "permission";
        requestEventId: string;
        optionId: string;
        optionKind: string;
        scope: "once" | "session";
        /** #3128 (control v3): the host's preview as the card rendered it.
         * The shell re-hashes it, refuses a cut one and shows it in its dialog. */
        preview: unknown;
        /** The page's hash of it; must equal the shell's own. */
        previewSha256: string;
      }
    | { kind: "bundle_manifest"; manifest: unknown }
    | { kind: "host_register"; hostPublicKeyB64: string; hostId: string; label: string };
}

/** What happened on the local workd socket. */
export type DesktopHostDelivery =
  | { state: "delivered" }
  | { state: "notRunning" }
  | { state: "otherHost" }
  | { state: "refused"; reason: string };

/**
 * The eight `device_key_*` commands. The webview never passes bytes to sign:
 * each call names the statement's fields and the shell builds, shows (native
 * dialog) and signs it. Rejections are the shell's short codes
 * (`device_key_declined`, `device_key_cancelled`, `device_key_unsigned_build`…).
 */
export const desktopDeviceKey = {
  async status(workspaceId?: string): Promise<DesktopDeviceKeyStatus | null> {
    if (!IS_TAURI) return null;
    return invoke<DesktopDeviceKeyStatus>("device_key_status", {
      request: workspaceId ? { workspaceId } : null,
    });
  },
  async create(): Promise<DesktopDeviceKeyStatus> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<DesktopDeviceKeyStatus>("device_key_create");
  },
  async bindRoot(request: {
    workspaceId: string;
    memberId: string;
    keyId: string;
    publicKey: string;
  }): Promise<{ status: DesktopDeviceKeyStatus; host: DesktopHostDelivery }> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke("device_key_bind_root", { request });
  },
  /** `momo.human.control.v2` (#3028: the reply box and resume) and, for an
   * allow, `momo.human.control.v3` over the checked preview (#3128). */
  async signControl(request: DesktopControlRequest): Promise<{
    deviceKeyId: string;
    devicePublicKey: string;
    signature: string;
    payloadSha256: string;
  }> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke("device_key_sign_control", { request });
  },
  async signEndorse(request: {
    workspaceId: string;
    targetKeyId: string;
    targetAlg: "p256";
    targetPublicKey: string;
    label: string;
  }): Promise<{ targetKeyId: string; rootKeyId: string; signature: string }> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke("device_key_sign_endorse", { request });
  },
  /**
   * `device_revoke.v2`. Names the key by id only: the shell signs the public
   * key it recorded when it endorsed that id, never one from this page (#3028,
   * E7 인계 ③). An id this Mac never endorsed → `device_key_not_endorsed_here`.
   */
  async signRevoke(request: {
    workspaceId: string;
    targetKeyId: string;
    targetLabel: string;
  }): Promise<{
    rootKeyId: string;
    targetKeyId: string;
    revokedAtMs: number;
    signature: string;
    host: DesktopHostDelivery;
  }> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke("device_key_sign_revoke", { request });
  },
  /** Re-send a letter this shell signed (it keeps them; nothing else is sent). */
  async deliverRevocation(request: {
    workspaceId: string;
    targetKeyId: string;
  }): Promise<DesktopHostDelivery> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke<DesktopHostDelivery>("device_key_deliver_revocation", { request });
  },
  /**
   * `device_rebind.v1` (#3103, ADR-0146 D-7 증보 #3097): this Mac's key, left
   * live on a sign-in that ended without revoking it, signs its own move onto
   * `sessionId` (`signing-context`). The shell puts its enclave's public key in
   * the letter and shows it natively; this page posts the result as `rebind`.
   */
  async signRebind(request: {
    workspaceId: string;
    memberId: string;
    keyId: string;
    sessionId: string;
  }): Promise<{ keyId: string; publicKey: string; signedAtMs: number; signature: string }> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke("device_key_sign_rebind", { request });
  },
  /**
   * Lower this Mac's workd signature latch (#3129; `reset_signature_requirement`,
   * #3117). The shell asks in its native dialog first — this page cannot
   * lower it quietly; a "no" is `device_key_declined`. `required` is what the
   * host says right after (its own config can keep it on). A server that still
   * requires signatures latches it again on the next poll: read the status
   * again, never assume it is off.
   */
  async resetSignatureRequirement(workspaceId: string): Promise<{ required: boolean }> {
    if (!IS_TAURI) throw "unsupported_platform";
    return invoke("device_key_reset_signature_requirement", { request: { workspaceId } });
  },
};

// ---- OS terminal (#2814) ------------------------------------------------------

/**
 * Bring Terminal.app forward (ADR-0193 D2 Phase 1). Takes no arguments: the
 * page copies the command to the clipboard itself, and the shell runs no CLI
 * for the person. Resolves false in a browser tab or when the launch failed,
 * so the caller can say "copy it and open the terminal yourself".
 */
export async function openTerminalApp(): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    await invoke<void>("open_terminal_app");
    return true;
  } catch {
    return false;
  }
}

// ---- sign-in -> agent registration (#3389, ADR-0190 D3-h) -------------------

/** This install's id for the server's idempotency key (`agent_port_device`). */
export interface AgentPortDevice {
  deviceId: string;
  deviceLabel: string | null;
}

/** Why the shell left the CLI step to the person. Mirrors `agent_port.rs` `ManualReason`. */
export type AgentPortManualReason =
  | "unsupported_harness"
  | "unsupported_platform"
  | "endpoint_not_allowed"
  | "helper_path_not_allowed"
  | "cli_missing"
  | "cli_failed"
  | "store_failed";

export type AgentPortConnectOutcome =
  | { outcome: "connected" }
  | { outcome: "manual"; reason: AgentPortManualReason };

const MANUAL_REASONS: readonly AgentPortManualReason[] = [
  "unsupported_harness",
  "unsupported_platform",
  "endpoint_not_allowed",
  "helper_path_not_allowed",
  "cli_missing",
  "cli_failed",
  "store_failed",
];

/** The shell's per-install id. `null` in a browser tab or when the call failed. */
export async function agentPortDevice(): Promise<AgentPortDevice | null> {
  if (!IS_TAURI) return null;
  try {
    const raw = await invoke<{ deviceId?: unknown; deviceLabel?: unknown }>("agent_port_device");
    if (typeof raw?.deviceId !== "string") return null;
    return {
      deviceId: raw.deviceId,
      deviceLabel: typeof raw.deviceLabel === "string" ? raw.deviceLabel : null,
    };
  } catch {
    return null;
  }
}

/**
 * Hand the one-time connection value to the shell, which stores it in the app's
 * own store and runs the one allowlisted CLI command (`agent_port.rs`). The value
 * crosses this IPC call once and is never put in an argument by the shell. Any
 * failure — a browser tab, a refused request, a thrown error — reads as
 * `manual`, so the caller shows the person the manual path.
 *
 * Nothing here logs: not the value, not the error.
 */
export async function agentPortConnect(request: {
  harness: "claude";
  endpoint: string;
  agentId: string;
  credential: string;
}): Promise<AgentPortConnectOutcome> {
  if (!IS_TAURI) return { outcome: "manual", reason: "unsupported_platform" };
  try {
    const raw = await invoke<{ outcome?: unknown; reason?: unknown }>("agent_port_connect", {
      request,
    });
    if (raw?.outcome === "connected") return { outcome: "connected" };
    const reason = MANUAL_REASONS.find((known) => known === raw?.reason);
    return { outcome: "manual", reason: reason ?? "cli_failed" };
  } catch {
    return { outcome: "manual", reason: "cli_failed" };
  }
}

/**
 * ADR-0193 D16: the active value replaces the stored one after the owner's
 * `confirm`. No CLI command. `false` = there was no app-made entry for that agent.
 */
export async function agentPortReplaceCredential(request: {
  agentId: string;
  credential: string;
}): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    return (await invoke<boolean>("agent_port_replace_credential", { request })) === true;
  } catch {
    return false;
  }
}

/** Disconnect: the shell runs `mcp remove` only for a setting the app added. */
export async function agentPortDisconnect(agentId: string): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    return (await invoke<boolean>("agent_port_disconnect", { request: { agentId } })) === true;
  } catch {
    return false;
  }
}

/**
 * #3567 (ADR-0198 증보 1 D2 4): the one-time cleanup of what the old app registered —
 * `claude mcp remove --scope user oort`, only on a Mac whose store holds an entry the app
 * added, then never again (a marker file). Fire-and-forget: a browser tab, a refusal or a
 * thrown error reads as `null` and the next launch tries again.
 */
export type AgentPortRetireOutcome = {
  outcome: "already_done" | "cleaned" | "pending" | "gave_up";
  removedMcp: boolean;
};

export async function agentPortRetireLegacy(): Promise<AgentPortRetireOutcome | null> {
  if (!IS_TAURI) return null;
  try {
    const raw = await invoke<{ outcome?: unknown; removedMcp?: unknown }>("agent_port_retire_legacy");
    const known = ["already_done", "cleaned", "pending", "gave_up"] as const;
    const outcome = known.find((value) => value === raw?.outcome);
    return outcome ? { outcome, removedMcp: raw?.removedMcp === true } : null;
  } catch {
    return null;
  }
}

// ---- assisted Claude Code personal MCP install (#7459, ADR-0190 D3-j / D3-k) -

export type DevMcpInstallTool = "claude_code";

export type DevMcpInstallManualReason =
  | "assist_disabled"
  | "unsupported_tool"
  | "unsupported_platform"
  | "endpoint_not_allowed"
  | "helper_path_not_allowed"
  | "legacy_not_retired"
  | "cli_missing"
  | "preview_missing"
  | "preview_path_changed"
  | "approval_missing"
  | "user_cancelled"
  | "store_failed"
  | "cli_failed"
  | "cli_timeout";

const DEV_MCP_MANUAL_REASONS: readonly DevMcpInstallManualReason[] = [
  "assist_disabled",
  "unsupported_tool",
  "unsupported_platform",
  "endpoint_not_allowed",
  "helper_path_not_allowed",
  "legacy_not_retired",
  "cli_missing",
  "preview_missing",
  "preview_path_changed",
  "approval_missing",
  "user_cancelled",
  "store_failed",
  "cli_failed",
  "cli_timeout",
];

function parseDevMcpReason(raw: unknown): DevMcpInstallManualReason {
  return DEV_MCP_MANUAL_REASONS.find((known) => known === raw) ?? "cli_failed";
}

export type DevMcpInstallDisconnectBlockReason =
  | "assist_disabled"
  | "owner_mismatch"
  | "user_cancelled"
  | "not_installed";

const DEV_MCP_DISCONNECT_BLOCK_REASONS: readonly DevMcpInstallDisconnectBlockReason[] = [
  "assist_disabled",
  "owner_mismatch",
  "user_cancelled",
  "not_installed",
];

function parseDevMcpDisconnectBlockReason(
  raw: unknown
): DevMcpInstallDisconnectBlockReason | null {
  return DEV_MCP_DISCONNECT_BLOCK_REASONS.find((known) => known === raw) ?? null;
}

export type DevMcpInstallPreviewOutcome =
  | {
      outcome: "ready";
      tool: DevMcpInstallTool;
      executablePath: string;
      helperPath: string;
      endpoint: string;
      commandPreview: string;
    }
  | {
      outcome: "manual";
      reason: DevMcpInstallManualReason;
    };

export type DevMcpInstallPrepareOutcome =
  | { outcome: "approved" }
  | { outcome: "manual"; reason: DevMcpInstallManualReason; storeCleaned: boolean };

export type DevMcpInstallStageOutcome =
  | { outcome: "staged" }
  | { outcome: "failed"; reason: DevMcpInstallManualReason; storeCleaned: boolean };

export type DevMcpInstallExecuteOutcome =
  | { outcome: "connected"; connectionId: string }
  | { outcome: "manual"; reason: DevMcpInstallManualReason; storeCleaned: boolean };

export interface DevMcpInstallStatus {
  installed: boolean;
  connectionId: string | null;
  origin: string | null;
}

export interface DevMcpInstallDisconnectOutcome {
  removedStore: boolean;
  removedCli: boolean;
  cliRequired: boolean;
  connectionId: string | null;
  blockedReason: DevMcpInstallDisconnectBlockReason | null;
}

export interface DevMcpInstallScopedRequest {
  tool: DevMcpInstallTool;
  workspaceId: string;
  memberId: string;
}

/** Read-only preview (0 CLI runs, 0 server calls). Input is strictly `{ tool: "claude_code" }`. */
export async function devMcpInstallPreview(
  tool: DevMcpInstallTool
): Promise<DevMcpInstallPreviewOutcome> {
  if (!isMacDesktop()) return { outcome: "manual", reason: "unsupported_platform" };
  try {
    const raw = await invoke<Record<string, unknown>>("dev_mcp_install_preview", {
      request: { tool },
    });
    if (
      raw?.outcome === "ready" &&
      raw.tool === "claude_code" &&
      typeof raw.executablePath === "string" &&
      typeof raw.helperPath === "string" &&
      typeof raw.endpoint === "string" &&
      typeof raw.commandPreview === "string"
    ) {
      return {
        outcome: "ready",
        tool: "claude_code",
        executablePath: raw.executablePath,
        helperPath: raw.helperPath,
        endpoint: raw.endpoint,
        commandPreview: raw.commandPreview,
      };
    }
    return { outcome: "manual", reason: parseDevMcpReason(raw?.reason) };
  } catch {
    return { outcome: "manual", reason: "cli_failed" };
  }
}

/**
 * Pre-issuance gate (#7459, mcp-E9 §6.3): re-verifies pinned preview paths/origin and
 * obtains native OS confirmation BEFORE creating a server credential. Input is strictly `{ tool }`.
 */
export async function devMcpInstallPrepare(
  tool: DevMcpInstallTool
): Promise<DevMcpInstallPrepareOutcome> {
  if (!isMacDesktop()) {
    return { outcome: "manual", reason: "unsupported_platform", storeCleaned: true };
  }
  try {
    const raw = await invoke<Record<string, unknown>>("dev_mcp_install_prepare", {
      request: { tool },
    });
    if (raw?.outcome === "approved") {
      return { outcome: "approved" };
    }
    return {
      outcome: "manual",
      reason: parseDevMcpReason(raw?.reason),
      storeCleaned: raw?.storeCleaned === true,
    };
  } catch {
    return { outcome: "manual", reason: "cli_failed", storeCleaned: false };
  }
}

/** Separate credential store path (ADR-0190 D3-j). Runs 0 CLI commands. Never logs. */
export async function devMcpInstallStageCredential(request: {
  connectionId: string;
  credential: string;
  workspaceId: string;
  memberId: string;
}): Promise<DevMcpInstallStageOutcome> {
  if (!isMacDesktop()) {
    return { outcome: "failed", reason: "unsupported_platform", storeCleaned: true };
  }
  try {
    const raw = await invoke<Record<string, unknown>>("dev_mcp_install_stage_credential", {
      request,
    });
    if (raw?.outcome === "staged") {
      return { outcome: "staged" };
    }
    return {
      outcome: "failed",
      reason: parseDevMcpReason(raw?.reason),
      storeCleaned: raw?.storeCleaned === true,
    };
  } catch {
    return { outcome: "failed", reason: "store_failed", storeCleaned: false };
  }
}

/** Clear active preview/approval pin and remove any staged (uninstalled) credential files. */
export async function devMcpInstallClearStaged(): Promise<boolean> {
  if (!isMacDesktop()) return true;
  try {
    return (await invoke<boolean>("dev_mcp_install_clear_staged")) === true;
  } catch {
    return false;
  }
}

/**
 * Execute D3-j Row 1 (`claude mcp add-json --scope user oort <JSON>`).
 * Input is strictly `{ tool: "claude_code" }` (D3-k #2).
 */
export async function devMcpInstallExecute(
  tool: DevMcpInstallTool
): Promise<DevMcpInstallExecuteOutcome> {
  if (!isMacDesktop()) {
    return { outcome: "manual", reason: "unsupported_platform", storeCleaned: true };
  }
  try {
    const raw = await invoke<Record<string, unknown>>("dev_mcp_install_execute", {
      request: { tool },
    });
    if (raw?.outcome === "connected" && typeof raw.connectionId === "string") {
      return { outcome: "connected", connectionId: raw.connectionId };
    }
    return {
      outcome: "manual",
      reason: parseDevMcpReason(raw?.reason),
      storeCleaned: raw?.storeCleaned === true,
    };
  } catch {
    return { outcome: "manual", reason: "cli_failed", storeCleaned: false };
  }
}

/** Read-only status of the app-installed Claude Code personal MCP connection for this owner scope. */
export async function devMcpInstallStatus(
  request: DevMcpInstallScopedRequest
): Promise<DevMcpInstallStatus> {
  if (!isMacDesktop()) return { installed: false, connectionId: null, origin: null };
  try {
    const raw = await invoke<Record<string, unknown>>("dev_mcp_install_status", {
      request,
    });
    return {
      installed: raw?.installed === true,
      connectionId: typeof raw?.connectionId === "string" ? raw.connectionId : null,
      origin: typeof raw?.origin === "string" ? raw.origin : null,
    };
  } catch {
    return { installed: false, connectionId: null, origin: null };
  }
}

/** Disconnect: verifies owner scope & native approval, removes store entry, runs `claude mcp remove` only when app-added. */
export async function devMcpInstallDisconnect(
  request: DevMcpInstallScopedRequest
): Promise<DevMcpInstallDisconnectOutcome> {
  if (!isMacDesktop()) {
    return {
      removedStore: false,
      removedCli: false,
      cliRequired: false,
      connectionId: null,
      blockedReason: "assist_disabled",
    };
  }
  try {
    const raw = await invoke<Record<string, unknown>>("dev_mcp_install_disconnect", {
      request,
    });
    return {
      removedStore: raw?.removedStore === true,
      removedCli: raw?.removedCli === true,
      cliRequired: raw?.cliRequired === true,
      connectionId: typeof raw?.connectionId === "string" ? raw.connectionId : null,
      blockedReason: parseDevMcpDisconnectBlockReason(raw?.blockedReason),
    };
  } catch {
    return {
      removedStore: false,
      removedCli: false,
      cliRequired: true,
      connectionId: null,
      blockedReason: null,
    };
  }
}

// ---- native notifications ---------------------------------------------------

/** Same vocabulary as the browser Notification API, minus the prompt variants. */
export type DesktopNotificationPermission = "granted" | "denied" | "default";

/** Current permission, without prompting. */
export async function notificationPermission(): Promise<DesktopNotificationPermission> {
  if (!IS_TAURI) return "denied";
  try {
    return await invoke<DesktopNotificationPermission>("notification_permission");
  } catch {
    return "denied";
  }
}

/** The one ask of this run (#2684): set by the first ask, from a banner or from settings, and kept. */
let askPromise: Promise<DesktopNotificationPermission> | null = null;

/**
 * Ensure permission, asking at most once per app run.
 *
 * The prompt is deliberately not fired at boot: an OS permission dialog before
 * someone has any reason to want notifications is the fastest way to get a
 * permanent "no". Call this at the moment a notification is first worth showing.
 * On macOS the shell's ask is the OS permission alert itself (#2684), so the
 * banner that asked waits for the answer and is shown after 허용 instead of
 * being spent on the alert.
 *
 * Only the ask is kept for the run; the state is read every time. The shell
 * reports the OS decision, which the person can change in 시스템 설정 › 알림
 * while the app runs, and a kept answer would keep banners off after they
 * turned them back on (or keep asking the shell to show what macOS drops).
 */
export async function ensureNotificationPermission(): Promise<DesktopNotificationPermission> {
  if (!IS_TAURI) return "denied";
  const current = await notificationPermission();
  if (current !== "default") return current;
  // Concurrent first banners share the one ask; after it, an undecided state stays undecided.
  askPromise ??= requestNotificationPermission();
  return askPromise;
}

/**
 * Ask the OS now. Settings uses this for the 「알림 켜기」 control; the fire
 * path still goes through `ensureNotificationPermission` so a first banner can
 * prompt when nobody opened settings.
 *
 * An ask from settings counts as this run's ask, so a banner after it does not
 * raise the OS alert a second time.
 */
export async function requestNotificationPermission(): Promise<DesktopNotificationPermission> {
  if (!IS_TAURI) return "denied";
  let next: DesktopNotificationPermission;
  try {
    next = await invoke<DesktopNotificationPermission>(
      "notification_request_permission"
    );
  } catch {
    next = "denied";
  }
  askPromise = Promise.resolve(next);
  return next;
}

/**
 * Open 시스템 설정 › 알림 at oort (#2684) — the only way back after 허용 안 함,
 * because macOS never asks a decided app again. `false` when nothing opened:
 * a browser tab, another OS, or a shell build without the command.
 */
export async function openNotificationSettings(): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    await invoke("notification_settings_open");
    return true;
  } catch {
    return false;
  }
}

/**
 * Permission is granted (asking at most once per run); the two show paths gate on the same answer.
 * `ask: false` only reads it: a banner that must not be the reason for an OS permission dialog.
 */
async function permissionGranted(ask = true): Promise<boolean> {
  const permission = ask ? await ensureNotificationPermission() : await notificationPermission();
  return permission === "granted";
}

/**
 * Show one native notification. Returns false when it was not shown — in a
 * browser, or because permission is not granted. A refused notification is a
 * normal state, so it is a return value rather than a thrown error.
 *
 * `options.ask` (default true): whether a permission that was never decided may be asked for now. The
 * once-only 「창을 닫아도 메뉴 막대에 남아요」 notice (#5196) passes `false`: it is told right after the
 * window went away, the worst moment for a permission dialog, and it is meaningless to someone who has
 * notifications off.
 */
export async function showNotification(
  title: string,
  body?: string,
  options: { ask?: boolean } = {}
): Promise<boolean> {
  if (!IS_TAURI) return false;
  if (!(await permissionGranted(options.ask ?? true))) return false;
  try {
    return await invoke<boolean>("notification_show", { title, body });
  } catch (error) {
    console.warn("[momo] native notification failed", error);
    return false;
  }
}

/** What the shell says when a banner it reports clicks for is clicked: the page's own id and route, unchanged. */
export type NotificationClickPayload = NotificationClick;

/** `clickable`: a click on it arrives as an event. `plain`: shown, but no event will come. `refused`: not shown. */
export type ClickableNotificationOutcome = ClickableOutcome;

let clickSupportPromise: Promise<boolean> | null = null;

/**
 * Can this shell tell which banner was clicked (#5059)? Asked once per run and kept, because two callers decide on it
 * (whether a banner is shown clickable, and whether the old 「창이 앞에 왔다」 guess stays armed) and they must never
 * disagree. A browser tab, a shell on another OS, and a shell build that has no such command all answer `false` — the
 * last one is the rejected call, so an older shell keeps the guess instead of losing the landing.
 */
export function notificationClickSupported(): Promise<boolean> {
  if (!IS_TAURI) return Promise.resolve(false);
  clickSupportPromise ??= invoke<unknown>("notification_click_supported").then(
    (supported) => supported === true,
    () => false
  );
  return clickSupportPromise;
}

/**
 * Show one banner whose click the shell reports (#5059). `click.id` is the page's own token for this banner and
 * `click.target` the route a click should open; both come back unchanged in `onNotificationClick`, and only on a click.
 * Call it only where `notificationClickSupported()` is true — elsewhere the answer is `plain` at best.
 *
 * The page must have written `click.id` down BEFORE calling this (`shownBanners.ts`): the click can arrive before this
 * promise settles, and a click for an id the page does not know is ignored.
 */
export async function showClickableNotification(
  title: string,
  body: string | undefined,
  click: NotificationClickPayload
): Promise<ClickableNotificationOutcome> {
  if (!IS_TAURI) return CLICKABLE_OUTCOME.refused;
  if (!(await permissionGranted())) return CLICKABLE_OUTCOME.refused;
  try {
    return readClickableOutcome(
      await invoke<unknown>("notification_show_clickable", {
        title,
        body,
        id: click.id,
        target: click.target,
      })
    );
  } catch (error) {
    console.warn("[momo] clickable native notification failed", error);
    return CLICKABLE_OUTCOME.refused;
  }
}

/**
 * A banner this shell reports clicks for was clicked. In a browser tab it resolves at once to a no-op. The payload is
 * whatever crossed the IPC boundary: a caller must match it against what the page itself showed (`shownBanners.ts`)
 * and never use it as a route as it arrives.
 */
export function onNotificationClick(handler: (click: NotificationClickPayload) => void): Promise<() => void> {
  return listen<NotificationClickPayload>(DESKTOP_EVENT.notificationClick, handler);
}

/**
 * Draw the Dock badge (#3339). The count is the web bundle's 「나에게 필요한 일」
 * total (`useNeedsMeCount`); 0 removes the badge. Fire-and-forget: a browser, or
 * a shell without the command, simply has no badge, which is not an error.
 */
export async function setDockBadge(count: number): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    await invoke<void>("dock_badge_set", {
      count: Math.max(0, Math.min(Math.trunc(count), 0xffffffff)),
    });
    return true;
  } catch (error) {
    console.warn("[momo] dock badge failed", error);
    return false;
  }
}

/**
 * The state the menu-bar icon draws (#5193). Every push carries all of it: the Dock badge's number, the
 * running work, and the menu's words already in the person's language (the shell holds no copy). The
 * shape and its limits are `clients/desktop/src-tauri/src/tray.rs`; `trayModel.ts` builds it.
 */
export interface TrayStatusWire {
  unread: number;
  compose: boolean;
  /** 「모두 읽음 처리」가 할 일이 있다(안 읽은 멘션·DM이 있다, #5195). 켜짐 여부만 말한다. */
  readAll: boolean;
  labels: { running: string; none: string; newMessage: string; readAll: string; open: string; quit: string };
  running: { id: string; title: string; state: string }[];
  more: string | null;
  /** 「모두 읽음 처리」를 눌러도 남는 일(승인·응답 필요 칸)을 말하는 한 줄. 남는 게 없으면 null. */
  remaining: string | null;
}

/**
 * Draw the menu-bar icon and its menu. Fire-and-forget like `setDockBadge`: a browser, an older shell
 * without the command, or another OS than macOS simply has no menu-bar icon, which is not an error.
 * `true` only when the shell took the status.
 */
export async function setTrayStatus(status: TrayStatusWire): Promise<boolean> {
  if (!IS_TAURI) return false;
  try {
    // A count that is not a finite number would serialize to `null`, which the shell's `u32` refuses.
    const unread = Number.isFinite(status.unread)
      ? Math.max(0, Math.min(Math.trunc(status.unread), 0xffffffff))
      : 0;
    await invoke<void>("tray_status_set", { status: { ...status, unread } });
    return true;
  } catch (error) {
    console.warn("[momo] tray status failed", error);
    return false;
  }
}

/**
 * A menu-bar menu entry that needs the page was picked. In a browser tab it resolves at once to a no-op.
 * The payload is whatever crossed the IPC boundary: a caller must read its shape (`readTrayAction`) and
 * match a row id against the rows the page itself sent, and never act on it as it arrives.
 */
export function onTrayAction(handler: (payload: unknown) => void): Promise<() => void> {
  return listen<unknown>(DESKTOP_EVENT.trayAction, handler);
}

// ---- OS credential store ----------------------------------------------------

/**
 * The refresh token at rest, in the OS keychain instead of localStorage.
 *
 * Consumed by `./session.ts`, which is the only caller that should exist: the
 * point of moving the token out of web storage is that fewer places can reach
 * it, and a second caller would undo that.
 *
 * Reads and writes can block on an OS prompt, so every method is async and none
 * of them throws — a keychain that will not answer degrades the session to web
 * storage rather than blocking sign-in (see `session.ts`).
 */
export const desktopKeychain = {
  /** True when this platform has a credential store this build can use. */
  async available(): Promise<boolean> {
    if (!IS_TAURI) return false;
    try {
      return await invoke<boolean>("keychain_available");
    } catch {
      return false;
    }
  },

  /**
   * A handle for the stored refresh token (`shell:` + 32 hex of its SHA-256),
   * or null when there is no session to resume (#3106). The token itself
   * never comes back from the shell: the shell rotates it
   * (`desktopSession.refreshAttempt`), so the webview only needs to tell one
   * stored token from another.
   */
  async handle(slot?: number): Promise<string | null> {
    if (!IS_TAURI) return null;
    try {
      return await invoke<string | null>("keychain_refresh_token_handle", slotArg(slot));
    } catch (error) {
      console.warn("[momo] keychain read failed", error);
      return null;
    }
  },

  /**
   * Store (replacing) the refresh token, pinned to the server `origin` it
   * belongs to — the shell presents it nowhere else (#3106). Returns false
   * if it did not land.
   */
  async store(token: string, origin?: string, slot?: number): Promise<boolean> {
    if (!IS_TAURI) return false;
    try {
      await invoke<void>("keychain_store_refresh_token", { token, origin: origin || null, ...slotArg(slot) });
      return true;
    } catch (error) {
      console.warn("[momo] keychain write failed", error);
      return false;
    }
  },

  /** Delete the stored refresh token. Succeeds when there was nothing to delete. */
  async clear(slot?: number, expectedHandle?: string): Promise<boolean> {
    if (!IS_TAURI) return false;
    try {
      await invoke<void>("keychain_clear_refresh_token", { ...slotArg(slot), ...(expectedHandle ? { expectedHandle } : {}) });
      return true;
    } catch (error) {
      console.warn("[momo] keychain clear failed", error);
      return false;
    }
  },

  /**
   * Which account slots hold a token (ADR-0227 D3, #6176): `present`, `absent`
   * or `unreadable` — a locked keychain or a refused prompt is not absence.
   * Every slot `unreadable` when the shell could not answer. Slot 1's item is
   * read only with `includeFirst`.
   */
  async slotStates(includeFirst: boolean): Promise<Map<number, KeychainSlotState>> {
    const unreadable = () =>
      new Map<number, KeychainSlotState>(ACCOUNT_SLOTS.map((slot) => [slot, "unreadable"]));
    if (!IS_TAURI) return unreadable();
    try {
      const answer = await invoke<Array<{ slot: number; state: KeychainSlotState }>>("keychain_slot_states", {
        includeFirst,
      });
      const states = unreadable();
      // Slot 1 is read only when there is a session to resume (MOMO-606);
      // otherwise nothing is stored for it, by the webview's own record.
      if (!includeFirst) states.set(FIRST_SLOT, "absent");
      for (const { slot, state } of answer) {
        if (states.has(slot) && (state === "present" || state === "absent")) states.set(slot, state);
      }
      return states;
    } catch (error) {
      console.warn("[momo] keychain slot read failed", error);
      return unreadable();
    }
  },
};

export type KeychainSlotState = "present" | "absent" | "unreadable";

/**
 * The `slot` argument of a keychain or session command (ADR-0227 D2, #6176).
 * Slot 1 sends none: the single-login build's sign-in is slot 1, and its IPC
 * stays exactly what it was. The shell accepts only 1..9.
 */
function slotArg(slot: number | undefined): { slot?: number } {
  return slot === undefined || slot === FIRST_SLOT ? {} : { slot };
}

/**
 * Tells the shell a refresh rotation is open (#3098), so closing the window
 * waits — bounded, in Rust — until the rotated token is in the keychain
 * instead of destroying the webview with the response or the write in flight.
 * `begin` answers whether the shell took it; only then is `end` owed.
 */
export const desktopRotationHold = {
  async begin(): Promise<boolean> {
    if (!IS_TAURI) return false;
    try {
      await invoke<void>("session_rotation_begin");
      return true;
    } catch {
      return false;
    }
  },

  async end(): Promise<void> {
    if (!IS_TAURI) return;
    try {
      await invoke<void>("session_rotation_end");
    } catch {
      // The shell's cap (CLOSE_WAIT_CAP) bounds a hold nobody released.
    }
  },
};

/** The shell's `AttemptAnswer` (session_refresh/mod.rs). */
export interface DesktopRefreshAnswer {
  status: number;
  code?: string;
  date?: string;
  accessToken?: string;
  /** A handle, never the token. */
  refreshToken?: string;
  proved: boolean;
}

/**
 * The refresh rotation, carried by the shell (#3106, ADR-0146 D-7 증보 #3079):
 * it reads the token it keeps, signs `momo.human.refresh_proof.v1` with this
 * Mac's refresh key, POSTs, stores the successor, and answers with the access
 * token and a handle. `refreshAttempt` rejects when nothing answered (the core
 * reads that as `unreachable` and keeps the session).
 */
export const desktopSession = {
  async refreshAttempt(
    request: {
      apiBase: string;
      workspaceId: string;
      memberId: string;
      skewMs: number;
    },
    slot?: number
  ): Promise<DesktopRefreshAnswer> {
    return invoke<DesktopRefreshAnswer>("session_refresh_attempt", { request: { ...request, ...slotArg(slot) } });
  },

  /** Logout's server half, with the token only the shell holds. */
  async revoke(
    request: {
      apiBase: string;
      accessToken: string;
      workspaceId: string;
      memberId: string;
      expectedHandle?: string;
    },
    slot?: number
  ): Promise<boolean> {
    return invoke<boolean>("session_revoke", { request: { ...request, ...slotArg(slot) } });
  },
};

// ---- self-update ------------------------------------------------------------

/** The build this shell is running, e.g. `0.1.0-next.1`. Null in a browser. */
export async function appVersion(): Promise<string | null> {
  if (!IS_TAURI) return null;
  try {
    return await invoke<string>("app_version");
  } catch {
    return null;
  }
}

/** A newer build announced by the update manifest. */
export interface AvailableUpdate {
  /** The version on offer. */
  version: string;
  /** The version running now, so the offer can be shown as a transition. */
  currentVersion: string;
  /** Release notes from the manifest. May be absent. */
  notes: string | null;
  /** The manifest's publish timestamp (RFC 3339), verbatim. May be absent. */
  publishedAt: string | null;
  /** Optional untrusted JSON from the offered version's manifest. */
  oortNotes?: unknown;
}

export interface UpdateProgress {
  downloaded: number;
  /** Null when the server sent no Content-Length. */
  total: number | null;
}

/**
 * Self-update, in three separate acts (ADR-0133 P2, MOMO-606).
 *
 * Unlike the rest of this file, `check` and `install` REJECT on failure instead
 * of degrading quietly. "I could not reach the update server" and "you are on
 * the latest build" must never look the same to a tester, or a stalled release
 * channel stays invisible until someone reports a bug that was fixed a week
 * ago. A build that cannot check at all rejects too, with the closed code
 * `UPDATER_DISABLED` (`features/updates/model.ts`, #5661). `relaunch` resolves
 * at once and the app ends shortly after, through its normal exit.
 */
export const desktopUpdater = {
  /** Ask the manifest. Resolves to null when this build is current. */
  async check(): Promise<AvailableUpdate | null> {
    if (!IS_TAURI) return null;
    return invoke<AvailableUpdate | null>("updater_check");
  },

  /**
   * Download, verify (minisign) and swap the app bundle on disk. Does NOT
   * restart: on macOS the running process keeps executing the old image until
   * it exits, so when to restart is the person's call, not ours.
   */
  async install(): Promise<void> {
    if (!IS_TAURI) return;
    return invoke<void>("updater_install");
  },

  /**
   * Restart into the installed build. Resolves once the shell has asked its
   * event loop to exit; the app then ends the way ⌘Q ends it (work host and
   * terminals stopped) and starts the new build.
   */
  async relaunch(): Promise<void> {
    if (!IS_TAURI) return;
    return invoke<void>("updater_relaunch");
  },

  /** Download progress while `install` runs. */
  onProgress(handler: (progress: UpdateProgress) => void): Promise<() => void> {
    return listen<UpdateProgress>(DESKTOP_EVENT.updateProgress, handler);
  },
};

// ---- how often the app is used and goes down (#8174, ADR-0238) ---------------

/** One day of one version, as the shell counts it. It is always this Mac, so the line does not say so. */
export type DesktopAppRunLine = Omit<AppRunLine, "surface">;

/** What one server has not been told yet. */
export interface DesktopAppRuns {
  lines: DesktopAppRunLine[];
  /** The batch on its way: sent under the same id until it is answered. */
  pending: { batch: string; lines: DesktopAppRunLine[]; notBefore: number | null } | null;
}

/**
 * The shell counts (`app_runs.rs`): a use has to be counted before this bundle runs. A server is a random key made
 * here, never its address. Every call but `read` is made only after `read` said that this build counts.
 */
export const desktopAppRuns = {
  /** Does this build count, and is it on? Neither in a browser, in a development build, or off a Mac (no grant). */
  async read(): Promise<{ counts: boolean; on: boolean }> {
    if (!IS_TAURI) return { counts: false, on: false };
    try {
      // The conversation reads this while it draws. An answer of another shape is a shell that does not count, not a
      // reason for the whole app to go blank.
      const said = await invoke<{ counts?: unknown; on?: unknown } | null>("app_runs_switch");
      return { counts: said?.counts === true, on: said?.on === true };
    } catch {
      return { counts: false, on: false };
    }
  },
  /** Off also removes what was not sent. Rejects when the shell could not write it down. */
  setOn(on: boolean): Promise<void> {
    return invoke<void>("app_runs_set_on", { on });
  },
  /** Which server is open. `null`: the sign-in screen. */
  openServer(server: string | null): Promise<void> {
    return invoke<void>("app_runs_open_server", { server });
  },
  /**
   * The person signed out of it: its share goes, the use in progress included. False: not written down (another copy of
   * the app counts, or the folder cannot be written), so the share is still there and has to be forgotten again.
   */
  forgetServer(server: string): Promise<boolean> {
    return invoke<boolean>("app_runs_forget_server", { server });
  },
  /** It does not take these: what waits goes. */
  dropUnsent(server: string): Promise<void> {
    return invoke<void>("app_runs_drop_unsent", { server });
  },
  /** Null when counting is off, or when another copy of the app is the one that counts. */
  unsent(server: string): Promise<DesktopAppRuns | null> {
    return invoke<DesktopAppRuns | null>("app_runs_unsent", { server });
  },
  /** Move these out of the day lines into a batch. False: not written down, so it must not be sent. */
  seal(server: string, batch: string, lines: readonly DesktopAppRunLine[]): Promise<boolean> {
    return invoke<boolean>("app_runs_seal", { server, batch, lines });
  },
  /** What stays of a batch and when it may go again. No lines: the batch goes. */
  keepPending(batch: string, lines: readonly DesktopAppRunLine[], notBefore: number | null): Promise<void> {
    return invoke<void>("app_runs_keep_pending", { batch, lines, notBefore });
  },
};
