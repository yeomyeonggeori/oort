# oort desktop — Tauri 2 shell (ADR-0133)

Tauri 2 shell that wraps the **exact `clients/web` bundle** — no forked UI.
Proves web/desktop run one codebase (plan §1). Originated as the MOMO-595 P0
spike; the wrapped bundle was promoted to `clients/web` by MOMO-596.

The shell's job is the part a webview cannot do. MOMO-603 landed the four native
integrations of plan §2 B-group — **deep link, mDNS discovery, notification,
keychain** — as plain app commands and two events. MOMO-606 added the fifth,
the **updater**, and with it the bundle identity this app ships under. Everything
else stays in the web bundle: what to prefill, when to notify and how a
discovered server is offered are product decisions, and none of them live in
Rust.

## Identity (MOMO-606)

| | |
| --- | --- |
| bundle identifier | `app.momo.desktop` (was the spike's `app.momo.spike`) |
| product / app name | `momo` → `momo.app` (the SwiftUI client is `MomoMac.app`, so both can sit in /Applications) |
| version | `0.1.0-next.N`, the pre-release train to the `0.1.0` open beta |
| keychain service | `app.momo.desktop`, account `refresh-token` |
| updater manifest | `https://yeomyeonggeori.github.io/momo-alpha/update-next.json` |

`oort://` is registered by this bundle **and** by the SwiftUI client. macOS
LaunchServices picks one handler for the scheme, so on a machine with both
installed an invite link may open either. Test deep links against a specific
build with `open -a <path> "oort://join?..."` (below) rather than trusting the
default handler.

## Layout

```
src-tauri/
  Cargo.toml          # momo-desktop (tauri 2, release: LTO + strip + opt-level=s)
  tauri.conf.json     # devUrl → clients/web dev; frontendDist → ../../web/dist
                      # plugins.deep-link.desktop.schemes = ["momo"]
                      # main window dragDropEnabled: false — drags go to the
                      # page as HTML5 events (composer drop, sidebar reorder),
                      # not to tauri://drag-drop (#2671)
  Info.plist          # macOS keys the bundler does NOT generate (mDNS, ATS)
  src/main.rs         # thin entry → lib.rs run()
  src/lib.rs          # plugin registration, command table, deep-link wiring
  src/deeplink.rs     # oort://join parsing + pre-webview buffer
  src/discovery.rs    # _momo._tcp browse
  src/notification.rs # permission + show (+ show_clickable, #5059)
  src/notification_click.rs # macOS: keep each banner's handle, report its click (#5059)
  src/tray.rs         # macOS: the menu-bar icon + its menu, drawn from one command, `tray_status_set` (#5193, #5195)
  src/main_window.rs  # what the red button does (put the window away; the app stays in the menu bar) and every way the window comes back (#5196)
  src/app_icon.rs     # macOS: the app icon chosen on this Mac, and the Dock's picture after an update (#8158). Keeps two
                      # files in the app-data folder: `app-icon.json` {"icon","before"} and `last-launch.json` {"version"} (written by an installed app only)
  src/app_icon_made.rs # macOS: the icons made here of a picture an agent drew (#8158, ADR-0240 D5): judged, drawn anew on a Mac icon's
                      # tile, kept as `app-icons/<picture id>.png` in the app-data folder, six at most
  src/dictation/      # macOS: writing by voice (#8098, ADR-0232 증보 2): the microphone, the engine, the files it needs. The page gets text only
  crates/tinyasr/     # the speech engine, vendored without a dependency (ORIGIN.md says where from and what changed)
  lproj/              # the microphone prompt in seven languages, copied into the bundle by tauri.conf.json > bundle.macOS.files
  src/opener.rs       # hand one https URL to the OS browser
  src/downloads.rs    # save an attachment into Downloads; probe / reveal / open it by file name (#4587)
  src/detect.rs       # passive local hosted-agent signatures (T-5)
  src/keychain.rs     # refresh token in the OS credential store
  src/updater.rs      # check / install / relaunch over the minisign manifest
  src/app_runs.rs     # macOS: how often the app is used and goes down, counts of a day in one file (#8174, ADR-0238)
  src/repo_attach/    # macOS: a repository attached to a project: four fixed commands on a press, one read (#8080, ADR-0190 D3-l)
  src/pty.rs          # local terminal lane: PTY spawn/write/resize/kill (#2772)
  src/git_read.rs     # eight fixed read-only git commands in a pane's folder (#2855)
  src/shell_contract.rs # tests: what capabilities/ + tauri.conf.json owe the web
                      # bundle's drag regions and file drops (#2671) and the
                      # notification plugin's boot probe (#2676)
  capabilities/       # core:default + core:window:allow-start-dragging for the
                      # web's data-tauri-drag-region top bars (#2671) +
                      # notification:allow-is-permission-granted for the
                      # notification plugin's page script (#2676) + core:tray:deny-* for
                      # every command of tauri's own JS tray API, which `core:default`
                      # would open once the `tray-icon` feature is on (#5193) + one
                      # allow-<command> per app command. build.rs declares an
                      # app ACL manifest (#2772), so an app command without a
                      # grant is refused.
                      # pty.json: the six pty_* commands, main webview,
                      # local origin only, no remote URLs (ADR-0190 D1)
                      # git-read.json: workbench_git_read, same fence (D3-c)
                      # workbench-start.json: folder pick/inspect + worktree add, same fence (#2775)
                      # harness-profile.json: the four harness_profile_*
                      # commands, same fence (D3-f, #2878)
                      # downloads.json: the five download_* commands, same fence (#4587)
                      # app-icon.json: the five app_icon_* commands, same fence, macOS only (#8158)
                      # dictation.json: the four dictation_* commands, same fence, macOS only (#8098)
                      # app-runs.json: the eight app_runs_* commands, same fence, macOS only (#8174)
                      # repo-attach.json: the ten repo_attach_* commands, same fence, macOS only (#8080)
  icons/              # desktop app icons (icns, ico, size PNGs, Windows logos) and `app-icon.png`,
                      # generated from the one Cometto picture (`docs/brand/cometto/app-icon/cometto.png`)
                      # by `scripts/desktop/render_app_icons.sh` (`--check` verifies parity, #8158).
  icons/choices/      # the icons to choose from in 설정 › 모양 (512, same tile as `app-icon.png`), from the same script.
                      # `src/app_icon.rs` embeds them; 밤하늘 is the bundle's own icon and has no file here (#8158).
  icons/tray/         # the menu-bar icon's eight PNGs (18pt: @1x 18x18, @2x 36x36), made from the same face by
                      # `scripts/desktop/render_tray_icons.sh` (`--check` verifies all eight against a fresh render).
                      # Templates (black + alpha): `oort-tray` (nothing unread) and `oort-tray-unread` (monochrome fallback).
                      # `oort-tray-unread-on-light` / `-on-dark` show a red dot at bottom right. The fallback keeps the same dot and gap.
                      # `src/tray.rs` embeds the @2x files and picks one by unread x the bar's look (`icon_kind`).
```

# Bridge contract

**This section is the contract `clients/web` codes against.** The web half lives
in `clients/web/src/lib/tauri.ts` (typed wrappers, browser-safe fallbacks; the
`app_icon_*` part is `tauriAppIcon.ts`, the `dictation_*` part `tauriDictation.ts` and the `repo_attach_*` part
`tauriRepoAttach.ts` next to it, loaded with the screens that need them) and `clients/web/src/lib/session.ts` (keychain consumer). A renamed command or event
fails at runtime, not at compile time — change all three together.

All payloads are camelCase. Commands are invoked by the exact names below.

## Events

| Event | Payload | When |
| --- | --- | --- |
| `momo:deep-link` | `{ url: string, server: string, code: string }` | A `oort://join` link arrived while the app was running. |
| `momo:discovery` | `{ servers: DiscoveredServer[], scanning: boolean }` | The known server set changed, and once more when a scan ends (`scanning: false`). |
| `momo:update-progress` | `{ downloaded: number, total: number \| null }` | Bytes moved while `updater_install` runs. `total` is null when the server sent no Content-Length. |
| `momo:notification-click` | `{ id: string, target: string }` | A banner shown through `notification_show_clickable` (`clickable`) was clicked — and only a click (#5059). Both fields are the request's, unchanged. The page must match them against its own record of shown banners (`features/notifications/bannerClicks.ts`) and never use the payload as a route as it arrives. macOS only. |
| `momo:tray-action` | `{ action: "new-message" }` \| `{ action: "run", id: string }` \| `{ action: "read-all" }` \| `{ action: "window-hidden" }` | The menu-bar side tells the page something (#5193). A menu entry that needs the page was picked: 「새 메시지」 (`new-message`), a running job's row (`run`, with the row `id` the page sent in `tray_status_set`), or 「모두 읽음 처리」 (`read-all`, #5195: the page marks the unread mentions and DMs read — the one pick that does **not** bring the window forward). Not a pick: the red button put the window away into the menu bar and the app stays (`window-hidden`, #5196, `main_window.rs`: the page says so once, as an OS notification). 「oort 열기」 sends nothing: the shell brings the window forward by itself, and so does every other pick except `read-all`. The page must read the shape (`@momo/core/features/notifications/trayAction`), match `id` against the rows it last sent (`features/notifications/TrayStatus.tsx`) and never use the payload as a route as it arrives. macOS only. |

```ts
interface DiscoveredServer {
  baseUrl: string      // the address to dial, as advertised, e.g. "http://192.168.35.57:28000"
  displayHost: string  // the machine's name, e.g. "MacBook-Pro-2.local:28000"
  instanceName: string // "momo"
}

interface HostedAgentProbe {
  id: string              // allowlisted detector id: "muse", "dots" (the ChatGPT app) or "grok"
  bundlePresent: boolean  // app bundle path or bundle id matched; muse and dots by the app's own bundle id only
  processRunning: boolean // process name matched (muse and dots: that same app's executable), never argv
}
```

## Commands

| Command | Args | Returns | Notes |
| --- | --- | --- | --- |
| `deep_link_take_pending` | — | `DeepLinkJoin[]` | Drains links buffered before the webview subscribed **and** marks it ready. Call once. |
| `deep_link_take_open` | — | `{ workspaceId, channelId \| null } \| null` | The conversation an `oort://open` link asked for, once. The newest link wins. |
| `discovery_start` | `{ timeoutMs?: number }` | `void` \| error | Default 4000 ms, capped at 30000. Results arrive as events. |
| `discovery_stop` | — | `void` | Idempotent. |
| `notification_permission` | — | `"granted" \| "denied" \| "default"` | No prompt. macOS inside an app bundle: the OS decision read through `UNUserNotificationCenter` (`notification_auth.rs`, #2684) — NotDetermined → `default`, Denied → `denied`, Authorized/Provisional → `granted`, and a read that took over 2 s stays `default` instead of falling back to the plugin (#7992). Elsewhere (another OS or a binary outside a `.app`) the plugin's answer, which on desktop is always `"granted"` (#2676). |
| `notification_request_permission` | — | same | macOS inside an app bundle: the OS permission alert itself (alert, sound, badge), then the state read after it; an alert nobody answers within 120 s or a post-request read over 2 s leaves `default` rather than falling back to the plugin (#2684, #7992), and a decided app is not asked again. Elsewhere: the plugin's answer (desktop: `"granted"`, no prompt). |
| `notification_show` | `{ title: string, body?: string }` | `boolean` | `false` = not shown because permission is not granted — on macOS inside an app bundle that is the OS decision (#2684), re-read once if the first read timed out (#7992), so a denial or persistent timeout is `false` instead of a banner macOS drops. Where the shell cannot ask the OS at all (another OS or outside a `.app`), the plugin's `granted` stands (#2676). |
| `notification_settings_open` | — | `void` \| error | Opens 시스템 설정 › 알림 at this app (`x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=<bundle identifier>`, through `/usr/bin/open`): the way back after 허용 안 함, which macOS never asks again (#2684). No arguments; the address is fixed and the identifier is the shell's own. macOS only, an error elsewhere. Granted to the `main` window only. The `?id=` landing is `runtime-unverified`. |
| `notification_click_supported` | — | `boolean` | `true` only on macOS, where the shell keeps each banner's handle and reports its click (#5059). The web bundle asks once per run; a shell build without this command is refused, which the bundle reads as `false` and keeps the old focus guess. Granted to the `main` window only. |
| `notification_show_clickable` | `{ title: string, body?: string, id: string, target: string }` | `"clickable" \| "plain" \| "refused"` | Shows one banner and, where it can, reports its click as `momo:notification-click` carrying `{ id, target }` unchanged (#5059). `clickable` = a click will arrive as an event; `plain` = shown through the plugin as before and **no event will come** (another OS, more than 8 banners already waiting, a thread that could not start, a malformed `id` — `[A-Za-z0-9_-]`, ≤ 64 bytes — or `target` — an absolute app path starting with one `/`, ≤ 512 bytes, no scheme/backslash/control characters); `refused` = permission is not granted. A dismissed banner, or one cleared from Notification Center, emits nothing. Granted to the `main` window only. |
| `dock_badge_set` | `{ count: number }` | `void` \| error | Dock badge = the web bundle's 「나에게 필요한 일」 count (`useNeedsMeCount`); `0` clears it, capped at 999. Granted to the `main` window only (#3339). |
| `tray_status_set` | `{ status: { unread: number, compose: boolean, readAll: boolean, labels: { running, none, newMessage, readAll, open, quit }, running: { id, title, state }[], more: string \| null, remaining: string \| null } }` | `void` \| error | Draws the menu-bar icon and its menu (#5193). `unread` is the very number `dock_badge_set` gets (`useDockBadgeCount`): above 0 the icon is the face with its ball in the signal color (a dot instead when the bar's look cannot be read), otherwise the plain face, a macOS **template** image (the OS tints it for a light or a dark bar). `labels` and `state` are already in the person's language (the shell holds no copy); `compose` enables 「새 메시지」 and says someone is signed in (see below); `readAll` enables 「모두 읽음 처리」 (the page derives it from the very list its pick will mark, #5195); `remaining` is the dimmed line right under that item that says what it leaves — approvals and answers still waiting close only by a decision (`null`: no line); `running` is at most 6 rows (`MAX_RUN_ROWS`), most urgent first, each `id` `[A-Za-z0-9_-]` ≤ 64 bytes and unique, `title` cleaned of control/bidi characters and cut at 24 characters (the state after it is never cut), every label non-blank, ≤ 256 bytes, no control/bidi characters (`more` and `remaining` too); `more` is the dimmed 「외 N개」 line. Anything else is an error and the menu keeps what it had. Quit is macOS's own Quit item (the app menu's Cmd+Q path). The first valid call creates the icon; it lives until the app exits. **The red button (#5196):** while the icon is up and `compose` is true (someone is signed in) the red button / Cmd+W only puts the window away — the webview keeps running, so realtime banners, the Dock badge and the menu-bar dot keep following — and the app ends only by 「oort 종료」 or Cmd+Q. A fullscreen window first leaves fullscreen (the next press puts it away). With no icon yet, no one signed in, or on another OS than macOS, the red button ends the app as it always did (`main_window.rs` is the one place that decides; `rotation_hold.rs` still holds a close that ends the app for an open refresh rotation). The window comes back by 「oort 열기」 (and every pick but 「모두 읽음 처리」), a Dock icon click, a clicked banner or an invite link. Left and right click open the same menu. A pick that needs the page arrives as `momo:tray-action`. Other desktops answer `Ok(())` after the same validation. Granted to the `main` window only; tauri's own JS tray API (`plugin:tray\|*`) is **denied** in `capabilities/default.json` (`core:default` would otherwise open it once the `tray-icon` feature is on), which `shell_contract.rs` and `desktopShellContract.test.ts` pin. The wire shape is pinned by `tests/fixtures/tray_status.json`, read by the shell's test and by `trayModel.test.ts`. |
| `window_vibrancy_set` | `{ enabled: boolean, material?: "sidebar" \| "under-window-background" \| "hud-window" }` | `void` \| error | 「유리 배경」의 창 쪽(ADR-0189 증보 3 D6, #4190). macOS: `enabled` 면 이전 블러 층을 지우고 `NSVisualEffectView`(기본 `sidebar`, 모르는 이름도 `sidebar`)를 웹뷰 뒤에 깐 **다음** 웹뷰 캔버스만 투명으로 만든다(wry `drawsBackground`, 비공개 API). 끄면 층만 지운다. 창은 처음부터 불투명이고 런타임에 투명으로 만들지 않는다. macOS가 아니면 `Ok(())`. 웹은 이 호출이 성공한 **뒤에** `data-glass`를 찍고, 끌 때는 `data-glass`를 **먼저** 걷는다. Granted to the `main` window only. |
| `app_theme_set` | `{ scheme: "light" \| "dark" \| "system" }` | `void` | 앱 네이티브 appearance를 웹이 보여 주는 스킴에 맞춘다(`Sidebar` 재질은 페이지가 아니라 창의 effective appearance로 밝게·어둡게 흐려진다). 모르는 값은 `system`. 이 호출은 페이지의 `prefers-color-scheme`도 바꾸므로 웹은 유리가 켜져 있고 스킴이 고정일 때만 `light`·`dark`를 보내고 그 밖에는 `system`으로 돌려준다. Granted to the `main` window only (#4190). |
| `installed_fonts_list` | — | `InstalledFont[]` \| error | Returns the sorted, deduplicated list of font families installed on this Mac via CoreText (`CTFontCollectionCreateFromAvailableFonts` + `kCTFontFamilyNameAttribute` + `kCTFontLanguagesAttribute`, #6603, #6703). Takes zero arguments; each record carries only the sanitized family `name`, optional sanitized `localizedName`, and closed CJK `languages` tags (`ja` · `ko` · `zh-Hans` · `zh-Hant`) — never file paths, URLs, or font bytes. Other desktops answer `unsupported_platform`. Granted only by `capabilities/fonts.json` (`webviews: ["main"]`, `platforms: ["macOS"]`, local origin only). |
| `app_icon_read` | — | `AppIcon` | The icon the app wears now: one it carries, `"night"` (the bundle's own) \| `"light"` \| `"dark"` \| `"ring"` \| `"ring2"` \| `"clear"`, or the id (a UUID) of one made here (#8158, ADR-0240 D5, `src/app_icon.rs`). A missing or broken choice file, or a picture that is gone or does not decode, reads as `"night"`. All five commands are granted only by `capabilities/app-icon.json` (`webviews: ["main"]`, `platforms: ["macOS"]`, local origin only). |
| `app_icon_set` | `{ icon: AppIcon }` | `AppIcon` \| error | Saves the choice in `app-icon.json` (app-data folder, this Mac only) and wears it at once through `NSApplication.applicationIconImage`, so only while the app runs: a closed app shows the bundle's icon in the Dock and Finder. Anything but a name of the list or a UUID is refused, and so is a UUID nothing was made of. On an error the icon and the file are what they were. The next launch puts the choice on before any window is made. |
| `app_icon_undo` | — | `AppIcon` \| error | Back to the icon worn before this one (kept in the same file). |
| `app_icon_add` | `{ id: string, picture: string }` | `AppIcon` \| error | Makes an icon of a picture an agent drew, keeps it and wears it (`src/app_icon_made.rs`). `picture` is a PNG in base64 and `id` its attachment's id. Refused with `app-icon-not-a-picture`: over 2 MiB, not square, a side outside 128 to 1,024, moving, or not a PNG that decodes to its end. The size is judged before anything is given room for it. What is kept is drawn anew from the pixels: a 824 tile in the middle of 1,024, corners 22.5%. Six are kept; the oldest go first, never the worn one or the one undo goes back to. |
| `app_icon_made` | — | `{ id: string, picture: string }[]` | The icons made here, oldest first, each with a 256 px `data:` PNG of the tile. One whose file does not decode is left out. |
| `dictation_start` | `{ lang: string, settings: boolean, onTold: Channel }` | `{ kind: "listening", id }` \| `{ kind: "getting", total }` \| `{ kind: "noLanguage" \| "denied" \| "noMicrophone" \| "cancelled" }` | One press of the composer's microphone (#8098, ADR-0232 증보 2, `src/dictation/`). In order: a language the app has a model for (`ko`), the person's permission (macOS's prompt once; `settings: true` opens System Settings when it was refused), the files, and only then the microphone. Missing files are fetched from this repository's `dictation-ko-1` release, resumed when cut, checked against the sha256 in `model.rs`, and nothing listens when they are here. `onTold` is this press's own channel: `{ kind: "getting", got, total }`, `{ kind: "got" }`, `{ kind: "halted" }`, `{ kind: "heard", fixed, open, sec, level }` and last `{ kind: "ended", why: "done" \| "limit" \| "away" \| "device", text }`. Text, seconds, bytes and a loudness of ten steps: never sound. It ends by itself after 60 seconds by the clock, on the lock screen, when the Mac sleeps, when the window goes away or the input device changes, and a page load throws it away. All four commands are granted only by `capabilities/dictation.json` (`webviews: ["main"]`, `platforms: ["macOS"]`, local origin only). |
| `dictation_finish` | `{ id: number }` | — \| error | 「끝」. The microphone is off when it answers; the words come as `ended`. An error: macOS did not let go of the microphone, and the page asks again with `dictation_cancel`. |
| `dictation_cancel` | `{ what: "talk" \| "download" \| "kept" }` | — \| error | Throws one thing away: what is being said (no `ended` comes; an error when the microphone did not close), the download (what came stays for the next time), or the files kept on this Mac (설정 › 기기; a page that waits for a download hears `halted`). |
| `dictation_status` | — | `{ kept: number }` | Bytes kept in `dictation/` of the app-data folder. |
| `keychain_available` | — | `boolean` | Probes the credential store. |
| `keychain_refresh_token_handle` | — | `string \| null` | `shell:` + 32 hex of the stored token's SHA-256, or `null` (#3106). The token itself never comes back to the webview (`keychain_load_refresh_token` was removed). |
| `keychain_store_refresh_token` | `{ token: string, origin: string }` | `void` \| error | Rejects an empty token, a `shell:` handle, or a missing/non-http(s) origin. `origin` pins the token to its server: the shell presents it nowhere else (#3106). |
| `keychain_clear_refresh_token` | — | `void` \| error | Succeeds when there was nothing to delete. Keeps the token in memory only for `session_revoke` (#3106). |
| `session_refresh_attempt` | `{ request: { apiBase, workspaceId, memberId, skewMs } }` | `{ status, code?, date?, accessToken?, refreshToken?, proved }` \| error | One `/v1/auth/refresh` POST made by the shell (#3106, ADR-0146 D-7 증보 #3079): the keychain's token, this Mac's Secure Enclave **refresh key** proof (`momo.human.refresh_proof.v1`; PrivateKeyUsage only, no Touch ID), the successor written to the keychain before it answers. `refreshToken` is a handle. Only to the pinned origin; no redirects. Error = nothing answered (the token is kept; the next attempt recovers with a proof). The retry policy is the core's. |
| `session_revoke` | `{ request: { apiBase, accessToken, workspaceId, memberId } }` | `boolean` \| error | Logout's server half with the token only the shell holds; wipes the keychain item either way. |
| `session_rotation_begin` | — | `void` | A refresh rotation's POST is about to leave; closing the main window now hides it and waits (≤ 20 s) for `_end` before destroying it (#3098). |
| `session_rotation_end` | — | `void` | That rotation is over and its token written. An `_end` without a `_begin` is a no-op. |
| `open_external_url` | `{ url: string }` | `void` \| error | Opens one **https** URL in the OS browser. Rejects anything else. Desktop only. |
| `open_pdf_attachment` | raw bytes (invoke body) + header `x-oort-file-name` (percent-encoded) | `void` \| error | Writes one PDF to `<app cache>/pdf-preview/<unique>/<name>.pdf` and opens it in the OS default viewer (#2701). Rejects a body without a `%PDF-` header in its first 1 KiB or over 100 MiB; the name is re-derived (always `.pdf`, no separators). Each copy (dir 0700, file 0600) is removed 10 minutes after launch; copies older than an hour are swept at app start and on every call. The raw body only survives the custom-protocol IPC transport, so the shell CSP must keep `connect-src ipc: http://ipc.localhost` (pinned by `shell_contract.rs` and `desktopShellContract.test.ts`; without it every invoke silently falls back to postMessage JSON). Desktop only. |
| `download_save` | raw bytes (invoke body) + header `x-oort-file-name` (percent-encoded) | `{ fileName: string }` \| error | Writes one downloaded attachment into the OS Downloads folder (`app.path().download_dir()`) and returns the name it got there (#4587). The name is re-derived here: extension kept; separators, control and bidi characters stripped; a leading dot removed; Windows device names defused; ≤ 200 bytes. `create_new` (never overwrites; a collision becomes `name (1).ext`, a symlink at the name is not written through). A failed write leaves no partial file. Rejects a body over 100 MiB. macOS: the file gets `com.apple.quarantine` (`0081;<time>;oort;`, best effort) so Gatekeeper judges what is double-clicked in Finder, as for a browser download. Errors start with a code: `refused: …`, `denied`, `disk_full`, `failed`. Needs the `ipc:` transport (same CSP note as `open_pdf_attachment`). Desktop only. |
| `download_probe` | `{ request: { fileNames: string[] } }` (≤ 200) | `boolean[]` (same order) \| error | Which saved files are still in the Downloads folder (the panel's 「지워진 파일」 marker). A name that is not plain, or is not a regular file directly in the folder, reads as `false`, so the page learns nothing about the rest of the disk. |
| `download_reveal` | `{ request: { fileName: string } }` | `void` \| error | Shows one saved file in Finder (`open -R`; Windows/Linux open the folder). The name is a bare file name resolved inside the Downloads folder; both are canonicalised and the file must be a regular file (not a symlink, wherever it points) that is a direct child. Errors: `refused: …`, `missing`, `failed`. |
| `download_open` | `{ request: { fileName: string } }` | `void` \| error | Opens one saved file with its default application, by the same resolution as `download_reveal`. Refused (`refused: this kind of file is not opened from here`) for extensions whose handler runs or installs what it is given (`.command`, `.terminal`, `.pkg`, `.mobileconfig`, `.jar`, scripts, `.exe`, local `.html`/`.svg`, …; closed list `NOT_OPENED_EXTENSIONS` in `downloads.rs`): those can still be revealed. |
| `download_folder_open` | — | `void` \| error | Opens the Downloads folder itself. No argument. |
| `detect_hosted_agents` | — | `HostedAgentProbe[]` | Passive allowlist only (app bundle path, bundle id, process name): Muse (`com.meta.endo`), dots (`com.openai.codex`, not the older `com.openai.chat`) and Grok Bot (#8092). What it finds stays on this Mac: no request, log or error report carries it. Never scans ports. Empty-flags, not an error, when nothing matches. Desktop only. |
| `detect_local_harnesses` | — | `{ id: "claude" \| "codex" \| "grok" \| "antigravity", installed: boolean, auth: "logged_in" \| "needs_login" \| "unknown" }[]` | Finds four allowlisted CLIs on the inherited PATH plus fixed install folders (no login-shell probe): `claude` and `codex` run only `claude auth status` / `codex login status` by absolute path, no shell, fixed arguments, 6 s limit each (in parallel), exit code only (0 = logged in, CLI ran and exited non-zero = needs login, missing/failed to start/permission denied/126·127/signal/timed out = unknown); `grok` (Grok Build) and `antigravity` (Antigravity, executable `agy`) check PATH presence only with zero status commands executed (`auth` is always `unknown`). stdout/stderr are discarded, credential files and auth env values are never opened (ADR-0190 D3-a·D3-b, ADR-0191 D2, ADR-0228 D1·로1 and its 2026-12-10 amendment, #2813, #6494, #7187). Desktop only. |
| `app_version` | — | `string` | The running build, e.g. `0.1.0-next.1`. |
| `updater_check` | — | `AvailableUpdate \| null` \| error | `null` = already newest. **Rejects** on a failed check; see below. A build without the channel flag (local, dev, debug, `--public` DMG) never asks the feed and rejects with the closed code `updater_disabled` — not `null`, so it is never shown as up to date (#5661). |
| `updater_install` | — | `void` \| error | Downloads, verifies minisign, swaps the bundle. Does not restart. |
| `updater_relaunch` | — | `void` | Asks the event loop to restart (`request_restart`): the app ends through `RunEvent::Exit` like ⌘Q — work host and terminals stopped — then starts the installed build (#5661). |
| `app_runs_switch` | — | `{ counts: boolean, on: boolean }` | How often this Mac app is used and goes down (#8174, ADR-0238 D2 · D4). `counts: false`: a development build, or a version that is not digits and dots — the page then shows neither the card nor the setting. The shell counts by itself from before the window exists: one use lasts from coming to the front (≥ 2 s) until the app has been away from it for over 30 minutes, and a use that never ended is counted at the next launch (`crashed` when the panic hook left its mark, `ended_unknown` otherwise; `screen_lost` when only the page died). A page that dies is loaded again, at most three times a minute and then once each time the window comes to the front. Everything is in `<app data>/app-runs/`; only one copy of the app counts at a time (`lock`). The eight `app_runs_*` commands are granted only by `capabilities/app-runs.json` (`webviews: ["main"]`, `platforms: ["macOS"]`, local origin only). |
| `app_runs_set_on` | `{ on: boolean }` | `void` \| error | Off stops counting and removes the counts; only two empty files stay (`off`, `lock`). On counts from now. An error leaves the switch as it was. |
| `app_runs_open_server` | `{ server: string \| null }` | `void` | Which server is open, as a UUID the page made up for it (never an address); `null` is the sign-in screen. A use belongs to the server that was open when it began, and what was counted before anyone signed in goes to the first one. |
| `app_runs_forget_server` | `{ server: string }` | `boolean` | The last account of that server signed out: its counts go, the use in progress included. `false`: not written (another copy of the app counts, or the folder cannot be written), so they are still there; the page keeps the key and asks again at the next launch. |
| `app_runs_drop_unsent` | `{ server: string }` | `void` | That server does not take them: what waits goes. |
| `app_runs_unsent` | `{ server: string }` | `{ lines: AppRunLine[], pending: { batch, lines, notBefore } \| null } \| null` | What that server has not been told. `AppRunLine` is `{ day, appVersion, build, sessions, crashed, endedUnknown, screenLost }`, days in UTC, kept 14 days. `null`: off, or another copy of the app counts. |
| `app_runs_seal` | `{ server: string, batch: string, lines: AppRunLine[] }` | `boolean` | Moves those lines from the days into one batch, in one write, before it is sent. `false`: nothing changed, so nothing may be sent. |
| `app_runs_keep_pending` | `{ batch: string, lines: AppRunLine[], notBefore: number \| null }` | `void` | What stays of a batch and when it may go again (epoch ms). The page can only take lines out; no lines: the batch goes. |
| `pty_spawn` | `{ request: { program: {kind:"shell"} \| {kind:"harness", id:"claude"\|"codex"\|"grok"} \| {kind:"login", id:"claude"\|"codex", method:"browser"\|"device", profile?: string} \| {kind:"logout", id:"claude"\|"codex", profile: string}, cwd?: string, cols, rows }, onOutput: Channel<ArrayBuffer>, onExit: Channel<PtyExit>, onSignal: Channel<PaneSignal> }` | `number` (session id) \| error | Local terminal lane (ADR-0190 D1·D2, #2772). `shell` = `$SHELL -l` (must be in /etc/shells); `login` = one row of `pty.rs` `LOGIN_COMMANDS` (ADR-0190 D3-f, #2816): `claude auth login --claudeai`, `codex login`, `codex login --device-auth` — no other method, no `cwd` (home only); `logout` = one row of `harness_profile.rs` `LOGOUT_COMMANDS` (D3-f A2·A5, #2878): `claude auth logout`, `codex logout`, always with a profile label; `profile` (login and logout) is a label the shell turns into the checked profile folder and passes as `CLAUDE_CONFIG_DIR`/`CODEX_HOME` (never a path from the page, never the CLI's default folder); the page renders the output only when the person opens 「터미널로 보기」 and never parses, stores or logs it; `harness` = that CLI resolved by `harness_path.rs` (inherited PATH + fixed install folders; nothing is run to find it, #2813) — the same lookup `detect_local_harnesses` uses. No path or argv from the webview (unknown fields are refused). `cwd` must be an absolute, readable directory inside home with no `..` component (default home; one rule, `start_folder.rs` `check_folder`, shared with the picker). `cols` 2–1000, `rows` 1–500, at most 32 sessions. The environment drops the account/endpoint variables in `harness_path.rs` `STRIPPED_ENV` (ADR-0191 D2's four plus the #2824 review's additions; since #2878 also `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `ANTHROPIC_CONFIG_DIR`, `ANTHROPIC_PROFILE`, which redirect Claude Code's keychain item — note this applies to every pane: a harness pane no longer inherits them, a shell pane gets them back from the user's rc files), sets `TERM=xterm-256color`, and `LANG=en_US.UTF-8` only when no locale is set. Output bytes arrive raw on `onOutput` and **must be acknowledged** with `pty_ack`: after 1 MiB unacknowledged the shell stops reading the PTY and the child blocks. `onExit` fires once with `{ id, code: number\|null, signal: string\|null }`. `onSignal` carries a harness pane's status signal (#2776, `pane_signal.rs`): one of `ready`·`working`·`waiting-permission`·`waiting-input`·`turn-done`. A harness pane (only) gets `OORT_PANE_HOOK_SOCK`·`OORT_PANE_ID`·`OORT_PANE_TOKEN` and fixed hook wiring as its only argv: Claude Code `--settings '{"hooks":{…}}'` (SessionStart, UserPromptSubmit, PostToolUse, Notification, Stop → this binary with `--oort-pane-hook claude`), Codex `-c notify=[<this binary>,"--oort-pane-hook","codex"]`. The hook client forwards only the event name and Claude's `notification_type` to an app-only Unix socket (`$TMPDIR/oort-pane-<pid>/hook.sock`, folder 0700, peer uid checked, no TCP), always exits 0 with no output; the listener accepts a line only with the pane's own token and maps it through a closed table. PTY output is never an input. When the shell exits, whatever it left in its session is ended too — unlike Terminal.app, `nohup cmd & exit` does not survive; a process that starts its own session (`setsid`, a tmux server) does. Every `pty_*` command except `pty_write` is async (never on the main thread); `pty_write` is sync on purpose so input keeps its order (it only enqueues) and granted only by `capabilities/pty.json`. A (re)load of the main page ends every session. Desktop only. |
| `workbench_git_read` | `{ request: { command: "g1".."g8", paneId: number } }` | `{ outcome: "ok", value } \| { outcome: "noUpstream" } \| { outcome: "unknown", reason?: "filter" }` | Local git reads for the work tab (ADR-0190 D3-c, #2855). Runs one of eight fixed read-only git commands (`git_read.rs` `GIT_COMMANDS`, verbatim from the ADR table) behind the fixed prefix `--no-pager --no-optional-locks -c core.fsmonitor=false -c core.pager=cat -c color.ui=false -c log.showSignature=false` (G5 adds `--no-show-signature`, G6/G8 `--ignore-submodules=all`), by the absolute path of `git` found once on the app's search PATH, no shell, in the folder the shell recorded when it opened pane `paneId` (no folder, argument or command string from the page; unknown fields are refused). Every inherited `GIT_*` is removed, then `GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_PAGER=cat GIT_NO_LAZY_FETCH=1`; a timeout kills git's whole process group. The full table of config keys that can start a program, and what blocks each, is in ADR-0190 D3-c. stderr is discarded; stdout is parsed in the shell and only fields return: `repo {name}` (last path element), `branch {name\|null}`, `worktrees [{folder, branch, detached, locked, prunable}]`, `aheadBehind {behind, ahead}`, `commits [{hash, time, coAuthors}]` (names only), `diff {files [{path, added, deleted, binary}], totals}`, `status {modified, added, deleted, untracked}` (counts, no paths). Never a commit subject/body, file contents, remote URL or e-mail. G4/G5/G7 exiting non-zero = `noUpstream`; closed pane, missing folder, no git, failure, 5 s timeout or > 4 MiB stdout = `unknown`. No server call. Granted only by `capabilities/git-read.json` (main webview, local origin). G6/G8 first read `config --get-regexp ^filter\..*\.(clean|process)$` (same prefix; a config read, no program) and run only if every configured clean/process filter is git-lfs's standard value verbatim (`git-lfs clean -- %f`, `git-lfs filter-process`); otherwise `unknown` with `reason: "filter"` (ADR-0190 D3-c 증보). Desktop only. |
| `workbench_folder_pick` · `workbench_folder_inspect` · `workbench_worktree_create` | `pick`: none; `inspect`/`create`: `{ request: { path: string } }` | `pick`: `{ path, name, repo: "none"\|"empty"\|"ready" } \| null` (null = cancelled); `inspect`: the same fields; `create`: `{ path, branch }`; errors are `refused: …` (folder rule) or `worktree_failed: …` | Where a new session starts (ADR-0190 D3-c 증보 2026-10-01, #2775). `pick` opens the OS folder dialog from Rust (`tauri-plugin-dialog`; the webview has no `dialog:*` permission), folder-only, starting in home, and returns the checked canonical folder. `inspect` re-checks a remembered folder (still a readable folder inside home; is it a git repository with a commit). `create` is the **one git write**: `git worktree add -b oort/wt-<8 hex> ~/.oort/worktrees/<repo>/wt-<8 hex> HEAD` in the repository containing `path` — names and location are generated in the shell, argv array by the absolute `git` path, hooks off (`core.hooksPath=/dev/null`), every inherited `GIT_*` removed, 60 s limit, refused when a non-git-lfs clean/smudge/process filter is configured, never in home itself, never overwriting a folder. The new folder is inside home, so the page passes it to `pty_spawn` as `cwd`. Granted only by `capabilities/workbench-start.json` (main webview, local origin). Desktop only. |
| `agent_port_device` | — | `{ deviceId: string, deviceLabel: string \| null }` | This install's id for the server's registration key (ADR-0193 D15, #3389): `oort-<32 hex>` kept in `~/Library/Application Support/oort/agent-port/device-id`, not in web storage. `deviceLabel` is this Mac's host name reduced to `[A-Za-z0-9-]`, 32 characters. Granted only by `capabilities/agent-port.json` (main webview, local origin). Desktop only. |
| `agent_port_connect` | `{ request: { harness: "claude", endpoint, agentId, credential } }` | `{ outcome: "connected" }` \| `{ outcome: "manual", reason }` \| error | Sign-in to agent registration, the app's step (ADR-0190 D3-h / D3-i, #3389). Stores the one-time connection value in the app's own store (folder 0700, file 0600; no keychain: the helper is a separate process) and runs exactly one allowlisted command: `claude mcp add-json --scope user oort <JSON>`, the JSON `{"type":"http","url":<endpoint>,"headersHelper":"<this executable> <agentId>"}` built here. The value is never in argv, an environment variable or a log; the CLI's stdout/stderr are `Stdio::null()`, only the exit code is read. Refused (`manual`) without running anything: Codex (`unsupported_harness`), an endpoint that is not `https` or loopback `http` with exactly the path `/v1/mcp/agent-port` (`endpoint_not_allowed`), a helper path outside the rules (`helper_path_not_allowed`: characters `[A-Za-z0-9/._-]`, inside a `.app` bundle with no world-writable folder, or in a folder this account owns with mode 0700). Non-zero exit, timeout, existing `oort` entry: `cli_failed`, the entry is removed and the page shows the manual path. `agentId` must be a lowercase UUID, `credential` 16-512 characters of `[A-Za-z0-9._~+/=-]`; anything else is an error. The CLI later runs this binary with that single UUID as its only argument (`headersHelper`); it prints one JSON line `{"Authorization":"Bearer ..."}` (or `{}`) and exits before anything of the app starts. |
| `agent_port_replace_credential` | `{ request: { agentId, credential } }` | `boolean` | ADR-0193 D16: after the owner's `confirm`, the active credential replaces the stored one. No CLI command. `false` when the app made no entry for that agent. |
| `agent_port_retire_legacy` | — | `{ outcome: "already_done"\|"cleaned"\|"pending"\|"gave_up", removedMcp: boolean }` | #3567 (ADR-0198 증보 1 D2 4): the one-time cleanup of what the old app registered. Runs `claude mcp remove --scope user oort` **only** when a store entry carries the `added` mark and that agent owns the `oort` slot (a hand-made `oort` entry is left alone), then deletes every store entry and writes the marker `legacy-retired-v1` so it never runs again. A failing `remove` keeps the entries and retries on the next launch, three launches at most. Granted by `capabilities/agent-port.json`. Desktop only. |
| `agent_port_disconnect` | `{ request: { agentId } }` | `boolean` | Deletes the app's entry and runs `claude mcp remove --scope user oort` **only** when the app added the setting itself (the entry's `added` mark); a hand-made `oort` entry is left alone. |
| `repo_attach_list` | — | `Listed` | What is attached on this Mac (#8080, ADR-0190 D3-l to D3-q; the section below). Runs `oort attached --json` once. The shapes and every closed word are in `src-tauri/tests/fixtures/repo_attach.json`, which both sides' tests read. Granted only by `capabilities/repo-attach.json` (main webview, local origin, macOS). |
| `repo_attach_prepare` | `{ request: { tool: "claude_code"\|"codex", folder, projectId } }` | `{ outcome: "ready", prepared, reach, rows }` \| `{ outcome: "blocked", reason }` | Everything that can stand in the way, before the page asks the server for a connection. Runs the read and none of the four. |
| `repo_attach_hold` | `{ request: { prepared, connectionId, workspaceId, memberId, value } }` | `boolean` | The value of the connection that was just made, once. Kept in memory. `false`: not taken, and the page ends the connection. |
| `repo_attach_run` | `{ request: { prepared }, onStep: Channel<{ step, state, line }> }` | `Answer` | 「붙이기」 and 「다시」. |
| `repo_attach_detach` | `{ request: { connectionId } }` | `Answer` | 「떼기」. |
| `repo_attach_stop` | — | `void` | The pane was closed: what runs is ended and nothing more is started. The value stays for 「다시」. |
| `repo_attach_forget` | — | `void` | Signed out, or another account: the values go. |
| `repo_attach_codex_placed` | — | `boolean` | The lines for Codex were copied and their window closed. |
| `repo_attach_leftovers` | — | `{ workspaceId, memberId, connectionId }[]` | Asked at sign-in: connections to end with this person's session. Runs the read only when one is written down. |
| `repo_attach_ended` | `{ request: { connectionId } }` | `boolean` | That one is over on the server. |
| `harness_profile_list` | — | `{ harness: "claude"\|"codex", label: string }[]` | Account profile folders (ADR-0191 D1, ADR-0190 D3-f, #2878) under `~/Library/Application Support/oort/profiles/<harness>/<label>/`: folder names only (real directories, valid labels), nothing inside is opened. Granted only by `capabilities/harness-profile.json` (main webview, local origin). Desktop only. |
| `harness_profile_create` | `{ profile: { harness, label } }` | `void` \| error | Makes a new empty profile folder (0700), one step at a time from `oort` down, refusing a symlink at any step and an existing label. Label: 1–32 characters, no `/` `\` `:`, control or invisible character, no leading dot or edge space. |
| `harness_profile_status` | `{ profile: { harness, label } }` | `LocalHarnessProbe` \| error | `detect_local_harnesses`' status command for that one profile folder (its variable set, the rest of the environment as for the probe). |
| `harness_profile_remove` | `{ profile: { harness, label } }` | `"removed"` \| `"still_signed_in"` \| `"unknown"` \| error | Deletes a profile folder only if: every step from `oort` down is a real directory (no symlink), the folder's name on disk is byte-for-byte the label, it resolves strictly under the profile root and is not a CLI's default folder, **and** the official CLI says so in its structured output (`profile_signout.rs`, ADR-0190 D3-d): `claude auth status --json` exits 1 with `"loggedIn": false`, or `codex app-server` (`initialize`, `account/read` only) answers `"account": null`. Only that boolean / null-ness is read; stderr is discarded. An exit code alone is not enough (both CLIs also exit 1 on a crash). Signed in keeps it (`still_signed_in`); no JSON, a crash, a timeout or a missing CLI keeps it (`unknown`). Checked again right before deleting. The page calls it after the official sign-out (`pty_spawn` `logout`) exited 0. |
| `pty_write` | raw bytes (invoke body) + header `x-oort-pty-id` | `void` \| error | Keystrokes/pastes, ≤ 1 MiB per call. Calls reach the child in the order they were invoked (no need to await one before the next). Queued for the session's writer thread, never written inline. When 4 MiB are already waiting (the child is not reading its input) the write is refused whole with an error starting `busy` and nothing of it is sent. Rejects a JSON body. Needs the `ipc:` transport (same CSP note as `open_pdf_attachment`). |
| `pty_resize` | `{ id, cols, rows }` | `void` \| error | Same bounds as spawn. |
| `pty_kill` | `{ id }` | `void` \| error | SIGHUP to every process in the session (each job's group included), SIGKILL 0.5 s later to what is left. The exit arrives on `onExit`. App exit (`RunEvent::Exit`) does this for every session. |
| `pty_ack` | `{ id, bytes }` | `void` \| error | The page drew `bytes` more output of session `id` (flow control, see `pty_spawn`). Batch it (e.g. every 64 KiB or 16 ms): one ack per output chunk costs an IPC round trip per ~1 KiB (#2824 R1 smoke: per-chunk acks took the app to ~700 MB RSS on 200 MB of output; batched acks held it at ~110 MB). |
| `pty_in_front` | `{ id }` | `bool` \| error | Is a program running in front of session `id`'s shell (#8126)? One `tcgetpgrp`; it does not say which program, and there is no write next to it. The page asks before ending a session: an idle shell closes at once. An error means the terminal did not say, and the page then asks the person. |
| `work_host_status` | — | `LocalWorkHostStatus` \| error | This Mac as a work host (ADR-0188 D2 · R1, #2778). `{ sidecar, registered: {hostId, workspaceId, ownerMemberId, serverUrl} \| null, running, heartbeat: {lastOkAtMs, failing} \| null, adapters: [{key, executable, found}], workFolder, displayNameSuggestion }`. `sidecar` is true only for a Mach-O `momo-workd` next to the app executable. `heartbeat` comes from workd over the control socket and only when the socket's peer pid is the child this app started. macOS only (`capabilities/work-host.json`); other desktops answer `unsupported_platform`. |
| `work_host_register` | `{ request: { serverUrl, workspaceId, displayName, accessToken } }` | `LocalWorkHostStatus` \| error code | Writes `<app data>/work-host/workd.json` (0600, folder 0700): the server origin, workspace, name, `~/oort-work` as the one allowed folder, and the ACP adapters found on the search PATH (`claude-agent-acp`, `codex-acp`; none found = `no_acp_adapter`). Runs `momo-workd register --token-stdin --sign-stdin` with the token as **one line on that child's stdin** (never argv, env, a file or a log; another same-user process can read a running child's environment but not its stdin). **Root-key signature (#3120, ADR-0146 D-8):** once the child has made its host key it prints one JSON line asking for the workspace root key's `host_register` signature; the shell answers on the same pipe after a native dialog that shows the host key (fingerprint plus every character), the whole host id and the label, then Touch ID. The workspace and the label are the shell's own; the child supplies only its public key, and a page never reaches this path (`device_key_sign_control` still refuses `host_register`). With no root key bound for the workspace the registration goes unsigned and the server's `MOMO_HOST_REGISTER_SIGNATURE_REQUIRED` decides (403 `device_signature_required` when on). Then `work_host_start`. `http://` is accepted for a loopback server in debug builds only. One registration at a time. Error codes: `sidecar_missing`, `already_registered`, `server_url_invalid`, `workspace_id_invalid`, `display_name_invalid`, `not_signed_in`, `timeout` (90 s), `register_failed: <workd's last stderr line>`. |
| `work_host_start` | — | `LocalWorkHostStatus` \| error | `momo-workd run --config … --control-socket <app data>/work-host/workd.sock` as the app's child (env cleared to HOME/USER/LOGNAME/SHELL/TMPDIR/LANG/PATH), with a new control secret as the one line on its stdin (#5619). Debug builds add `--dev-key-file` and `--dev-unsigned-peer`; release builds never do. Also run at app start when registered; the child is stopped at app exit. |
| `work_host_stop` | — | `LocalWorkHostStatus` | `{"op":"shutdown"}` on the control socket, SIGTERM after 8 s. |
| `work_host_forget` | — | `LocalWorkHostStatus` \| error | Stop, `momo-workd forget` (host key + registration state), remove the config. The page revokes the server row (`DELETE …/work-hosts/{id}`) **before** calling this. |

```ts
interface AvailableUpdate {
  version: string         // "0.1.0-next.2"
  currentVersion: string  // "0.1.0-next.1"
  notes: string | null    // manifest `notes`
  publishedAt: string | null  // manifest `pub_date`, verbatim RFC 3339
}
```

## Deep link (`oort://join`)

> goal B13 (momo → oort 리브랜딩): 링크는 `oort://`로만 **발급**하고, `oort://`와
> `momo://` 둘 다 **수용**한다. 이미 보낸 초대 링크는 며칠씩 살아 있고 보낼 때는
> 올바른 링크였으므로, 구 스킴은 무시가 아니라 흡수한다. OS 등록(`tauri.conf.json`
> `schemes`)도 두 개를 유지한다. 리포·크레이트·바이너리 이름은 계속 `momo`다.


Format is owned by [`docs/onboarding-deeplink.md`](../../docs/onboarding-deeplink.md);
this is a port of the macOS parser (`clients/macOS/Sources/MomoMac/MomoDeepLink.swift`)
so both shells prefill identically from the same link.

- `oort://join?server=<percent-encoded base URL>&code=<invite code>`
- Order-independent, unknown parameters ignored, names case-insensitive, first
  occurrence of a name wins.
- RFC 3986 percent-decoding — **not** form-urlencoded, so a literal `+` stays a
  `+` rather than becoming a space.
- `server` or `code` may be empty (a partial link still saves typing), never both
  — a link with nothing usable is dropped rather than delivered.
- `server` is **not** validated as a base URL here. The join surface re-validates
  it, exactly as macOS does, so that rule keeps one owner.
- `url` carries the invite code. Do not log it.

### `oort://open` (#8092)

`oort://open?ws=<workspace id>&channel=<channel id>` shows a conversation the person was reading in the browser. Two
UUIDs and nothing else; anything that is not a UUID drops the link. The shell brings the window forward, keeps the
newest link, and emits `momo:open-link` (no payload). The signed-in page takes the link with `deep_link_take_open` when
it mounts and on every event, so a cold start and a signed-out app both work. A bare `oort://open` only brings the app
forward.

### The one-shot handshake

Clicking an invite link with the app closed launches it, and the OS delivers the
URL long before React mounts. Links that arrive before the webview says it is
listening are **buffered**, not emitted; `deep_link_take_pending` releases them
and flips the shell to event-only delivery. So the consumer does:

```ts
const stop = await onDeepLink(handle)   // 1. subscribe
for (const link of await takePendingDeepLinks()) handle(link)  // 2. drain, once
```

Subscribe first, drain second, drain once — a link is then never both replayed
and emitted, and never dropped.

Registration is per-platform: macOS reads `CFBundleURLTypes` from the bundle
(generated by the bundler from `tauri.conf.json`), Windows/Linux register at
runtime and deliver the launch URL as an argv entry instead.

## Discovery (`_momo._tcp`)

The internal-alpha stack advertises the API over Bonjour
(`scripts/internal_alpha_stack.sh`, MOMO-586). Ported from
`clients/macOS/Sources/MomoMac/MomoServerDiscovery.swift` (MOMO-587).

**TXT contract, two keys** (advertiser and consumer changed together, MOMO-609):

| key | holds | example |
| --- | --- | --- |
| `base` | the machine's Bonjour **name** | `http://MacBook-Pro-2.local:28000` |
| `ipv4` | the same API as a LAN **address** | `http://192.168.35.57:28000` |

- **Dial priority: `ipv4`, then `base`.** The webview was measured resolving the
  advertised `.local` name to a link-local IPv6 address it could not dial, so a
  login against the name produced no request at all: 70 s of "로그인 중…" with
  zero entries in the server's access log (parity gate G-1, 2026-07-25). Whether
  that name resolves depends on the responder cache and the local-network grant,
  so it is not something a client can rely on. The name stays advertised because
  it survives a DHCP lease change and consumers that can resolve it (the SwiftUI
  client, `curl`) still use it.
- Each key is validated on its own, so a malformed `ipv4` falls back to `base`
  instead of taking the sighting down with it, and an advertiser that predates
  `ipv4` behaves exactly as it did before.
- Only an advertisement that is `http(s)` **with a host** is offered. Deduped by
  the dialed URL, discovery order preserved.
- `baseUrl` is the raw advertised string of the **winning** key — never
  normalised, because it is what gets prefilled. `displayHost` names the machine
  (from `base` when present, advertised casing kept), so the card shows the name
  above the address it will actually connect to.
- **Silence is the contract.** Nothing found, permission denied, no responder on
  the host: all three end as an empty list. Discovery is an offer, not a step,
  and someone who already knows their address must never see a failed search.
  `discovery_start` still rejects on a dead responder so the cause reaches the
  console; `startDiscovery()` on the web side swallows it after logging.
- Each event carries the **full** current set, so the consumer is a pure render
  with no accumulation to get wrong.

macOS gates browsing behind the local-network permission prompt. `src-tauri/Info.plist`
supplies `NSLocalNetworkUsageDescription` and `NSBonjourServices`, plus
`NSAppTransportSecurity.NSAllowsLocalNetworking` — without the last one the
webview would be handed a `http://…local:28000` address it is then forbidden to
dial. Check the merged result:

```sh
plutil -p src-tauri/target/release/bundle/macos/momo-spike.app/Contents/Info.plist
```

## Keychain

One secret, one name, no free-form key: `keychain_get(key)` would let any script
in the webview enumerate whatever else the shell ever stores, which throws away
most of what the credential store was for.

- Service `app.momo.desktop`, account `refresh-token`. **Stable across builds** —
  changing either silently orphans every stored session.
- macOS binds an item's ACL to the **signature** of the binary that wrote it, so
  an item left by the unsigned spike (or an ad-hoc dev build) is one this signed
  build may not read. macOS does not answer that with an error: it puts up a
  **login keychain password dialog**. Measured 2026-07-25 against the signed
  `0.1.0-next.2` bundle: a modal appeared over the window on launch, before the
  person had signed in. `keyring`'s `delete_credential` prompted a second time
  for the same item, so an automatic delete-and-retry doubles the dialogs rather
  than recovering.
- The fix is therefore a rule at the call site, not a recovery in Rust: the
  credential store is touched **only when there is a session to resume or a token
  to move**. A first launch never asks, because the answer is not used until
  sign-in. If a write is then refused, the run demotes to web storage with the
  session intact and `getSessionStorageMode()` reports `web`.
- Developer machine with an orphaned item, once:
  `security delete-generic-password -s app.momo.desktop -a refresh-token`
  (that path deletes without a prompt).
- `clients/web/src/lib/session.ts` decides at runtime: keychain when the shell
  has one, the pre-existing `momo.web.session.v1` localStorage record otherwise.
  In keychain mode the token is in the credential store and only the non-secret
  metadata (member + `realtimeWebSocketUrl`) is in `momo.desktop.session.v1`.
  A session created before this build is migrated on first launch, and the web
  copy is deleted only after the keychain write lands.
- `getSessionStorageMode()` reports which path is in force, so a degraded run
  (Linux with no Secret Service) can be honest rather than imply a guarantee it
  is not delivering.

## Updater

Tauri updater, not Sparkle (#736 closed by ADR-0133). It is the difference
between "download a zip, drag it over the old app, relaunch" and one button, and
three manual steps is three chances to end up running a build nobody can
identify from the bug report that follows.

Trust chain, both halves needed:

- **minisign** — the manifest names a `.app.tar.gz` and its detached signature.
  The public key is in `tauri.conf.json` and compiled into the binary; the
  private key lives in `~/.momo-secrets/momo-updater.key` (0600) and is not in
  this repo. A tampered payload fails verification before anything is unpacked,
  so a compromised Pages host still cannot ship code to a tester.
- **Developer ID** — the `.app` inside that tarball is the same signed, notarized
  and **stapled** bundle the download page serves. `scripts/publish_next_build.sh`
  re-creates the tarball *after* stapling and proves it with a tar round trip
  (`codesign --verify` + `stapler validate` on the extracted copy), because the
  bundler's own updater artifact is written before notarization runs.

The plugin's `zip` feature is off (`Cargo.toml`, #4748): macOS unpacks the tarball without it.
Before shipping a Windows or a Linux (AppImage) artifact, turn it back on.

Three commands rather than one "update now", because each is a different
decision for the person at the keyboard: is there one, download it, restart into
it. The last one is separate on purpose — `download_and_install` replaces the
bundle under the running process, which keeps executing the old image until it
exits, so restarting is user-timed. Yanking the app out from under someone
mid-sentence is the one thing an auto-updater must never do.

When the web store asks (`clients/web/src/features/updates/schedule.ts`, #5661):
at launch, then by the **wall clock** every hour (30 minutes after a failed check,
doubling up to 4 hours while checks keep failing), and once when the Mac wakes,
the window is shown again, the realtime connection reconnects or the device comes
back online (when the last answer is more than 10 minutes old). A failed check is written
to the on-device connection log (설정 > 업데이트 > 연결 기록) as a time and a
kind, never the error text.

`updater_check` **rejects** on failure instead of degrading quietly, which is the
opposite of `discovery_start`. Discovery finding nothing and discovery being
broken look the same to the person and both mean "type the address". An update
check is not like that: "I could not reach the update server" and "you are on
the latest build" must never render identically, or a stalled channel stays
invisible until someone reports a bug that was fixed a week ago.

Web half: `clients/web/src/features/updates/`. Three surfaces, one store:

- the connect screen, **before any login** — the internal alpha guide says the
  server is unreachable whenever the operator is away from their desk, so being
  stuck there is a normal state, and announcing the fix only to people who got
  in makes the channel useless exactly when it matters;
- a pill in the sidebar footer (on the rail when the list is folded, at the bottom
  of the list in Settings), shown only when there is something to act on. Pressing
  it downloads; when the install finishes its card asks 「나중에 · 지금 다시 시작」 and
  names the work on this Mac a restart would stop. The app never restarts by itself
  (#8115);
- the full state in 설정 > 업데이트, deep-linked as `/settings?section=updates`.

Publishing: `scripts/publish_next_build.sh --version 0.1.0-next.N`
(sets `MOMO_CHANNEL_BUILD=1`; paste-ready steps in `docs/NEXT_CHANNEL.md` §8).
A local `cargo tauri build` does **not** check the channel — see Known gaps.

## Notification

Wrapped as app commands rather than the plugin's own JS bindings, so the web side
needs exactly one npm dependency (`@tauri-apps/api`) for the whole bridge.

`ensureNotificationPermission()` asks at most once per run, and is meant to be
called at the moment a notification is first worth showing — an OS permission
dialog at boot, before anyone has a reason to want notifications, is the fastest
way to earn a permanent "no".

**The capability and the plugin's page script (#2676).** App commands are not
gated by `capabilities/` (there is no app ACL manifest), so the banners never
needed a `notification:*` grant. The plugin itself still injects a script into
every page: it replaces `window.Notification` and, everywhere but Windows, asks
`plugin:notification|is_permission_granted` once at document start without a
`.catch`. Before #2676 that probe was refused and every launch logged
`notification.is_permission_granted not allowed …` as an unhandled rejection
(a release build words it `Command plugin:notification|is_permission_granted
not allowed by ACL` — tauri 2.11.5 source, not measured). The capability now
grants that one read-only permission and nothing else: `notify` and
`request_permission` stay refused, so no page script can post a banner or raise
a prompt. Nothing in the web bundle reads `window.Notification`.

**What macOS actually does (measured 2026-09-24, macOS 27.0, see Measured).**
The plugin's desktop half answers `Granted` to every permission question; the
OS decides on the first banner instead.

- The first `notification_show` from a bundle macOS has not seen raises the
  system alert 「'<app>' 알림 — 경고, 사운드, 아이콘 배지가 알림에 포함될 수
  있습니다」 with 옵션 → 허용 / 허용 안 함. That first notification is not shown
  as a banner (`usernoted`: `authorizationStatus: Denied` → `not visible`);
  after 허용 it appears in Notification Center's list.
- After 허용, banners show while oort is in the background. While oort is the
  front app macOS files the notification in the list without a banner — the
  web rail's `focused` skip means it is never sent then anyway.
- After 허용 안 함, every banner is dropped. Until #2684 `notification_permission`
  still said `granted` and `notification_show` still returned `true` here. Since
  #2684 the shell reads the decision through `UNUserNotificationCenter` (the same
  per-identifier record `usernoted` held the legacy banners to above), so these
  answer `denied` and `false`, and the web layer asks through
  `notification_request_permission` before its first banner instead of spending
  that banner on the alert (`runtime-unverified` on a built bundle: see Known gaps).
- The answer is kept per bundle identifier and signing requirement: a rebuild
  with the same identifier and signing identity kept it, a new identifier was
  asked again.

**Which events notify is the web layer's decision, and it now has an owner:**
`clients/web/src/features/notifications/` (MOMO-607). The shell is told to show a
banner for exactly two things — a mention the server recorded, and an approval
request still waiting on a human — and only while this window does not have
focus. Every other rule (mute, de-duplication, replay suppression, copy
redaction) lives in that module's pure half and is unit-tested there. Nothing
about that policy belongs in Rust.

**The click (#5059).** `notification_show` is fire-and-forget —
`tauri-plugin-notification`'s desktop path spawns the notification and drops the
handle, so it can never say which banner was clicked. On macOS the shell has a
second path: `notification_show_clickable` keeps the handle
(`mac-notification-sys` `wait_for_click(true)`: one named thread per banner waits
until the banner is clicked, closed, or leaves Notification Center) and emits
`momo:notification-click` with the `{ id, target }` the web layer gave — on a
click only. The web layer (`features/notifications/bannerClicks.ts`) records
`id → route` before it shows the banner and goes to the **recorded** route when
a matching click arrives; it never uses the payload as a route. In that mode
"the window came to the front within 20 s" is no longer read as a click: someone
who ignores the banner and comes back is not moved.

The old guess (arm the channel at show time, consume it on the next window focus,
expire after 20 s — `notifications/model.ts`) remains only where no click can be
reported: another OS, a shell build without the command, and a single banner the
shell shows plain because more than 8 are already waiting (it arms that banner's
destination alone).

Costs of the click path, none of them measured yet (`runtime-unverified`): a wait
cannot be cancelled from outside, so a banner nobody touches keeps its thread and
the library's 0.5 s timer on the main run loop (a read of Notification Center's
delivered list) until it is clicked or cleared — hence the limit of 8
(`MAX_PENDING_CLICKS`), to be adjusted from a measurement. A banner whose app
restarted is clicked into an app that has forgotten it: the app comes forward and
nothing navigates.

## External links (MOMO-620)

`<a target="_blank">` is correct in a browser tab and does **nothing** here: wry
leaves WKWebView's `createWebViewWith` unimplemented, so a new-window request is
dropped and a labelled action becomes a dead control in the desktop build only.
That is how `브라우저에서 열기` on a commit/PR artifact card shipped broken on
desktop while working everywhere else.

`open_external_url` is the fix, and it is an app command rather than
`tauri-plugin-opener` on purpose: the plugin's surface is "open a path, a file or
a URL with any handler", and the only thing this product needs is "hand one https
URL to the default browser". A command that can do exactly that cannot be talked
into doing anything else by a compromised webview.

The URL is re-validated in Rust (https only, no whitespace, no control
characters, none of `" ' & | < > ^`, 2048 byte ceiling) even though `clients/web`
already refuses anything else. A native command must not inherit its caller's
discipline: this is where webview-supplied data becomes an OS process argument.
Every refused character has to be percent-encoded in a valid URL anyway, so the
filter costs no real link, and `%` is deliberately allowed because percent
encoding is the shape most real links arrive in.

The launcher is `/usr/bin/open` on macOS, `xdg-open` on other unixes, and
`rundll32.exe url.dll,FileProtocolHandler` on Windows. Windows does **not** go
through `cmd /C start`: a command interpreter parses the URL a second time, where
`%…%` pairs expand as environment variables and quietly corrupt percent-encoded
links. The wait for the launcher runs on `spawn_blocking`, so a slow handler
parks neither the main thread nor an async runtime worker.

Web half: `openExternalUrl()` in `clients/web/src/lib/tauri.ts`, called from
`ArtifactCard`'s link row, which falls back to the plain anchor in a browser and
shows an inline failure with the address when the shell could not open it.

## Downloads (#4587)

The web bundle's old download was a blob + `<a download>`. In this shell that path
**does** write a file: wry 0.55.1's `WebViewAttributes` default is a
`download_started_handler` that accepts every download (`lib.rs`), so WKWebView saves
the page's suggested name into `dirs::download_dir()` (` (1)` on a clash, a WebKit
`com.apple.quarantine` `0083`, a leading dot dropped, `../../x` folded to `_.._x`),
with no `on_download` handler registered by this app. Measured on a real debug build
(#4587, 2026-10-27; an earlier comment here read wry's source as "cancelled" and was
wrong). What that path cannot do is answer afterwards: progress, the final name,
where the file went, whether it is still there, show it, open it. So the web bundle
fetches the bytes through the authorised attachment proxy as before (ADR-0151 D2) and
hands them to `download_save`, and the title bar's download panel
(`clients/web/src/features/downloads/`) lists what was saved.

The commands are **app commands, not `tauri-plugin-fs` / `tauri-plugin-opener`**,
for the reason `open_external_url` is: the plugins' surface is "any path, any
handler". The webview names a file only by its bare name; the shell resolves it
inside the Downloads folder, and refuses anything else (`downloads.rs`
`is_plain_name`, `resolve_in`). `capabilities/downloads.json` grants the five
commands to the `main` webview on the bundled origin only, and `shell_contract.rs`
pins that set, that fence, and that no capability carries an `fs:` or `opener:`
permission. The decision record is **ADR-0133 「증보 2026-10-27 — 다운로드 폴더」**
(Accepted, owner 2026-10-27): the folder fence, no overwriting, no "open" for kinds
that run or install, the quarantine mark, and what it does not open.

Measured on a real build (macOS 27.0, unsigned debug, sandboxed `HOME`; the table is in
the PR):

- `xattr -l` on a saved file: `com.apple.quarantine: 0081;<hex time>;oort;`; a saved
  `.command` has no execute bit and `spctl --assess --type open` rejects it. The
  Gatekeeper dialog on a Finder double-click was not exercised.
- Sixteen negative probes (`../.zshrc`, `/etc/hosts`, `.command` / `.terminal` / `.pkg`
  / `.HTML` / `a.pdf.command` open, an unknown `path` field, an empty or NUL name, a
  hidden file, a missing file, a probe of names outside the folder, 201 names) come
  back as code strings or `false` before anything is launched (14 refusals, one
  `missing`, one probe answer); ten hostile names saved land inside the folder.
- Transient memory for one 64 MiB file (RSS of the four processes, a fresh app):
  +569 MiB through `download_save` (shell +256, WebContent +200, Networking +112)
  against +242 MiB through the old anchor path. One IPC message holds the whole body
  (up to 100 MiB) until #4585 raises the attachment ceiling and the transfer moves to
  chunks; `downloadsContract.test.ts` goes red when the shell's ceiling and the
  attachment contract's ceiling differ.

`runtime-unverified`: the macOS privacy prompt for the Downloads folder (an unsigned
bundle launched through LaunchServices wrote to the real `~/Downloads` with no prompt,
also after `tccutil reset SystemPolicyDownloadsFolder`, so the sentence in
`NSDownloadsFolderUsageDescription` has not been seen), Gatekeeper's dialog, and
Windows / Linux (the `cfg` branches were not built or run; no quarantine there).

## Work host sidecar (#2778, helper bundle #3084)

workd ships as a helper bundle, `oort.app/Contents/Helpers/momo-workd.app`
(`CFBundleIdentifier` `app.momo.desktop.workd`, `LSUIElement`), through
`tauri.conf.json > bundle > macOS > files`. `cargo tauri build` runs
`scripts/desktop/build_workd_sidecar.sh` first (`beforeBuildCommand`), which
builds `momo-workd` from `server-rust` for the Tauri target triple (debug
profile when Tauri builds debug), wraps it in `src-tauri/binaries/momo-workd.app`
and seals that bundle ad-hoc (the bundler does not sign `files`, and an outer
app signed over an unsealed nested bundle fails `codesign --verify --deep`).
`cargo test`/`clippy` need nothing. `cargo tauri dev` runs outside a bundle: a
debug build then takes a built binary from `MOMO_WORKD_BIN` (release builds
never read it).

Why a bundle: workd keeps the host key in the data-protection keychain
(ADR-0188 D2), which needs `keychain-access-groups`, a restricted entitlement
that needs a provisioning profile, which only a bundle can carry. The helper
has its own App ID `YWQQFQM38J.app.momo.desktop.workd` and Developer ID
profile, and `Entitlements.workd.plist` declares only
`YWQQFQM38J.app.momo.desktop.workd`. The app declares only the device-key
group (`Entitlements.app.plist`). Both profiles allow `YWQQFQM38J.*`, so that
split (ADR-0146 D-3) is held by `check_provisioning_profile.sh` and the
desktop Rust tests, not by Apple.

App ↔ workd is a user-only Unix socket, nothing else (no TCP; `momo-workd`
`tests/control_socket.rs` `cs_6` measures it with `lsof`). workd checks every
peer: same uid, and the peer's audit token satisfies `anchor apple generic and
identifier "app.momo.desktop" and certificate leaf[subject.OU] = "<workd's own
team>"`. An unsigned workd answers nobody unless started with
`--dev-unsigned-peer`, which a team-signed workd refuses. On top of those
connection checks, every request carries the run's control secret (#5619):
the app makes 32 random bytes per `run`, hands them over on the child's stdin
only, and adds them to a request only after the peer check. workd acts on no
request without them and does not start without the stdin line.

Signing and notarization (owner approval per build, M7): `publish_next_build.sh`
signs inside out — the helper with the workd profile embedded and
`Entitlements.workd.plist`, the `oort` tool (below), then the outer app with its
profile and `Entitlements.app.plist` (no `--deep`) — and checks workd and the app with
`check_provisioning_profile.sh --verify-app … --workd-profile …` and
`build_workd_sidecar.sh --verify-bundle … --require-signed`. Notarization covers
the whole app. Checks, read only:

```sh
scripts/desktop/build_workd_sidecar.sh --verify-bundle <oort.app> [--require-signed]
scripts/desktop/build_workd_sidecar.sh --dry-run-sign <oort.app>   # prints the plan, runs nothing
```

**runtime-unverified** until an owner-approved signed build: AMFI accepting the
helper's embedded profile (workd launches), the helper creating and reading the
ThisDeviceOnly host key without `errSecMissingEntitlement` (-34018), and workd
accepting the signed app on the control socket.

## The `oort` command-line tool (#8080, ADR-0190 D3-o, ADR-0216 D11)

The app carries `oort` (`server-rust/bins/oort-cli`) as a second helper bundle,
`oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort`. `cargo tauri build`
builds it with `scripts/desktop/build_oort_cli_helper.sh`, right after workd.

**The path and the identifier `app.momo.desktop.cli` do not change.** The path is
written into people's coding-tool settings, and a keychain item is bound to the
signature of the program that wrote it. The identifier is not the app's: workd
knows the app by its identifier.

- No entitlements and no provisioning profile (it uses the login keychain).
  Hardened runtime from the first ad-hoc seal on.
- `src-tauri/src/bundled_oort.rs` works the path out from the app's own
  executable. PATH, environment variables, settings and the webview have no say,
  and there is no debug override. It refuses the tool when the app was moved while
  running, when macOS runs the app from its read-only temporary place or it was
  opened inside a disk image, and when the path breaks the D3-h rule.
- 「명령줄 도구 설치」 in the app menu links that file as `~/.local/bin/oort`. It
  asks for no password, replaces nothing that has the name, and edits no shell file.
  There is no command for it: the webview cannot reach it.
- `cargo tauri dev` runs outside a bundle, so there is no tool and no menu item.

`publish_next_build.sh` signs it between workd and the outer app. Checks, read only
(all but the team are held on an ad-hoc bundle too: identifier, seal, hardened
runtime, no entitlements, the app's architectures, `--version`):

```sh
scripts/desktop/build_oort_cli_helper.sh --verify-bundle <oort.app> [--require-signed]
bash scripts/tests/test_oort_cli_helper.sh   # what the check refuses, and the publish script's signing order
```

**runtime-unverified** until an owner-approved signed build: the Developer ID
signature and notarization with this helper inside, and whether macOS asks before
the tool reads its keychain items after an update.

## Attaching a repository (#8080, ADR-0190 D3-l to D3-q)

`src-tauri/src/repo_attach/` runs, for the person who pressed the button, what they
would have typed. It is no terminal: no PTY, no shell, nothing typed reaches a
program, and of what a program prints only the fields of one JSON document are read.

- **Four commands and one read**, spelled out in `COMMANDS` and `LIST`. Only the
  button of the attaching window, 「다시」 and 「떼기」 lead to them. The page names a
  tool, a folder, a project and numbers; a request with anything else is refused.
- **The value** comes in once and leaves once, on the standard input of `oort login`.
  It is in memory only, and goes when the folder is attached or detached, at
  sign-out, on another account, when the page loads again and when the app ends.
- **`~/Library/Application Support/oort/repo-attach/notes.json`** (0600) has no
  secret: the connections still to be ended on the server, and which `oort` was put
  into Claude Code and Codex. The page ends the connections, because only it has the
  person's session (`clients/web/src/features/projects/repoAttach/`).
- An `oort` entry of Claude Code that has no note here is the person's own and is not removed.
- `momo-desktop me …` (the header helper of D3-j, never shipped) prints `{}` and ends.

`cargo test` uses a made-up `oort` and `claude`. Once through with the real tool and a
server that stands in for ours (never with a tool built without `test-places`: that
one uses the account's home and keychain):

```sh
(cd server-rust && cargo build -p oort-cli --features test-places)
OORT_ATTACH_TEST_TOOL=<target>/debug/oort cargo test --lib the_real_oort -- --ignored
```

## Device key, the R2 root (#3025)

ADR-0146 개정 2026-09-28 D-1·D-3·D-5·D-6·D-7. Code: `src-tauri/src/device_key/`
(`payload.rs` builds the three signed statements, `enclave.rs` is the Secure
Enclave, `confirm.rs` the native dialog). Granted only by
`capabilities/device-key.json` (main webview, bundled origin, macOS). Web half:
`desktopDeviceKey` in `clients/web/src/lib/tauri.ts`, UI in
`clients/web/src/features/settings/DeviceKeysBlock.tsx` (설정 › 기기 › 지시 서명).

| command | does |
|---|---|
| `device_key_status { workspaceId? }` | `support` (`ready`/`absent`/`unsupported`/`unsigned_build`/`entitlement_missing`/`error`), public key + fingerprint, this workspace's root binding, the running workd's pinned root |
| `device_key_create` | make the enclave key; an existing one is returned |
| `device_key_bind_root { workspaceId, memberId, keyId, publicKey }` | after `POST …/device-keys` (password): native confirm, remember key id ↔ workspace (`<app data>/device-key/roots.json`, 0600), `pin_root` on workd |
| `device_key_sign_control { … content }` | `momo.human.control.v1`: `input`, `spawn`, `permission` (`bundle_manifest` exists as bytes, the command refuses it until its dialog can show every bundle item; `host_register` is refused here for good and signed only by `work_host_register` from its child's request, #3120) |
| `device_key_sign_endorse { workspaceId, targetKeyId, targetAlg, targetPublicKey, label }` | `device_endorse.v1` |
| `device_key_sign_revoke { workspaceId, targetKeyId, targetPublicKey, targetLabel }` | `device_revoke.v1`, then `revoke_device` on workd right away |
| `device_key_deliver_revocation { workspaceId, targetKeyId }` | hand a letter this shell signed (kept in `<app data>/device-key/revocations.json`, 0600) to workd again |
| `device_key_sign_rebind { workspaceId, memberId, keyId, sessionId }` | `device_rebind.v1` (#3103, ADR-0146 D-7 증보 #3097): this enclave's own public key, the page's key id (must equal this workspace's binding when there is one) and `signing-context.sessionId`; native confirm + Touch ID. The page posts it as `rebind` on `POST …/device-keys` and treats a 200 whose `current` is not true as a failure |

Rules the code holds:

- **The webview never passes bytes to sign.** Each command takes typed fields;
  the shell builds the statement (a port of `momo-wire` `human_control.rs`,
  checked byte for byte against the shared E1 vectors), fills the signer's
  identity from its own binding, and checks the result against an allow-list of
  the three schemas and their line counts.
- **A native `NSAlert` before every signature** shows what is signed (target
  host and session, kind, the whole instruction or first prompt in a scrolling
  view, agent and folder, permission request and option; fingerprint first for
  an approval, key id for a revocation). 취소 is first and answers Escape; the
  confirm button has no key equivalent; a confirm within 0.7 s of the dialog
  appearing shows it again; after a decline no dialog is raised for 3 s.
- **Nothing invisible is signed.** Format characters (ZWJ excepted), line and
  paragraph separators, private use and tag characters are refused in every
  signed text and label, stricter than E1's control-character rule.
- **No software key.** Token `SecureEnclave`, `PrivateKeyUsage | UserPresence`,
  `WhenUnlockedThisDeviceOnly`, data-protection keychain, access group
  `<TEAM>.app.momo.desktop.devicekey` (team read from this binary's own
  signature). An unsigned build answers `unsigned_build`, a signed build without
  the entitlement `entitlement_missing` (-34018); neither ever holds a key.
- **Reuse window ≤300 s** (default 300): one evaluated `LAContext` kept on the
  signing thread and invalidated after the window.
  `touchIDAuthenticationAllowableReuseDuration` is 0: Apple's header limits it to
  lock-screen unlocks, and unlocking the Mac must not stand in for a signature.
- One worker thread runs every enclave call, one at a time.

**Signed builds and the provisioning profile** (#3025; `runtime-unverified`
until an owner-approved signed build): `keychain-access-groups` is a restricted
entitlement for a Developer ID app, so the bundle must carry a provisioning
profile that allows it, or the signed app does not launch.

- Profile: `momo desktop Developer ID` (App ID `YWQQFQM38J.app.momo.desktop`,
  UUID pinned in `scripts/desktop/check_provisioning_profile.sh`), kept outside
  the repo at `~/.momo-secrets/momo-desktop-developer-id.provisionprofile`
  (`MOMO_PROVISIONING_PROFILE` overrides). The profile expires 2044; the
  Developer ID certificate it names expires 2027-02-01, which is the date that
  counts.
- `Entitlements.plist` is what the bundler signs the app **and the workd
  sidecar** with (one plist for every target), so it holds no restricted key.
- `Entitlements.app.plist` adds `com.apple.application-identifier`,
  `com.apple.developer.team-identifier` and the device-key group.
  `scripts/publish_next_build.sh` copies the profile to
  `Contents/embedded.provisionprofile` after the bundler and re-signs only the
  outer `.app` with it (no `--deep`), so the sidecar keeps its own signature.
- The profile is not in `tauri.conf.json > bundle > macOS > files`: the bundler
  fails when that file is missing, which would break every build on a machine
  without the profile, and it would copy the file's 0600 mode.
- `check_provisioning_profile.sh` runs before the build (UUID, team, App ID,
  allowed groups, the signing certificate, expiry; warns 30 days ahead) and
  again on the signed app (embedded profile, app entitlements, none on the
  sidecar). Unsigned builds (`cargo tauri dev`, `cargo tauri build` without
  `APPLE_SIGNING_IDENTITY`) never read either file.

## Run

Normal dev (spawns the `clients/web` Vite dev server on 5173, then opens the window):

```sh
cd clients/desktop
cargo tauri dev
```

For the spike round-trip we pointed the shell at the already-running preview so the
desktop app got the same-origin proxy + whitelisted WS origin (5173 was held by a
sibling worktree on IPv6, so preview bound IPv4 `127.0.0.1:5173`):

```sh
# clients/web preview already up on http://127.0.0.1:5173
cargo tauri dev --config '{"build":{"beforeDevCommand":"","devUrl":"http://127.0.0.1:5173"}}'
```

Release app (self-contained, loads bundled dist):

```sh
cargo tauri build --bundles app
open src-tauri/target/release/bundle/macos/momo-spike.app
```

Deep links can be driven at a specific build without touching the system's
default `oort://` handler (which the macOS client also registers):

```sh
open -a src-tauri/target/release/bundle/macos/momo-spike.app \
  "oort://join?server=http%3A%2F%2FMacBook-Pro-2.local%3A28000&code=<code>"
```

`cargo tauri dev` produces a bare binary, not a bundle, so on macOS it has no
`CFBundleURLTypes` and cannot receive `oort://` at all — deep links must be
tested against the **release bundle**.

## Measured

### 2026-07-25, mac, release build (MOMO-595 spike)

- **Same code proof**: the Tauri window (title "momo — spike (Tauri)") renders the
  identical login/chat UI as the browser from the same bundle.
- **Cold start**: 537 ms from launch to WebKit content process (< 2 s gate).
- **Idle memory**: ~196 MB total (main 98.8 + WebContent 48.7 + GPU 33.0 +
  Networking 15.4 MB) — under the 400 MB gate. Debug build ~230 MB.
- Compile: debug 34 s, release (LTO) 53 s.

### 2026-07-25, mac, release bundle (MOMO-603 native integrations)

All four verified against the real `momo-spike.app`, not a unit-test double:

- **Deep link, cold start**: app not running, `open -a … "oort://join?server=…&code=COLDSTART-1"`
  → launched, parsed, buffered (`ready=false`) for the webview to drain.
- **Deep link, running app**: `oort://join?code=WARM-2&server=…&utm=mail` → parsed
  with the parameters reversed and the unknown one ignored. `oort://not-join?…`
  dropped silently.
- **Discovery**: found the live stack — `{"baseUrl":"http://MacBook-Pro-2.local:28000",
  "displayHost":"MacBook-Pro-2.local:28000","instanceName":"momo"}`, one
  `scanning: true` event then the terminal `scanning: false`. Cross-checked
  against `dns-sd -B _momo._tcp`.
- **Keychain**: `available → true`, store → load returns the same token → clear →
  load returns null. No residue (`security find-generic-password -s app.momo.desktop`).
- **Notification**: permission `Granted`, `show → true`, banner displayed.

### 2026-07-25, mac aarch64, published bundles (MOMO-606 updater)

Four real publishes (`0.1.0-next.1` .. `.4`) and two self-updates, starting from
the **release-page zip** installed into `/Applications`, not a local build:

- Install: `spctl -a -t exec` → `accepted, source=Notarized Developer ID`.
- `0.1.0-next.2` offered `0.1.0-next.3` on the connect screen; **one Tab** from
  window entry focuses `지금 업데이트` with a visible ring, Space installs.
- ~4 s later the row read `재시작하면 적용` and the bundle on disk was already
  `0.1.0-next.3` while the running window still reported `next.2` — the macOS
  "old image until exit" behaviour, visible on screen.
- `지금 재시작` relaunched as `0.1.0-next.3`, which immediately offered `.4`.
  Second hop landed on `0.1.0-next.4`, and the row disappeared (silent when current).
- The **self-updated** `/Applications/momo.app`: `spctl` → `accepted, source=
  Notarized Developer ID`, `xcrun stapler validate` → `The validate action worked!`
  Same Gatekeeper answer as a manual install, which is the whole point of
  re-creating the tarball after stapling.
- mDNS discovery worked in the packaged build (`MacBook-Pro-2.local:28000`).

### 2026-09-24, macOS 27.0 arm64, dev-signed debug bundles (#2676)

`cargo tauri build --debug --bundles app` with `--config` giving each run its
own bundle identifier, product name and deep-link scheme (the installed
`app.momo.desktop` and its keychain item untouched — no sign-in), signed
`Apple Development`. A page probe called the commands directly; the OS side
was read from `log stream` (`usernoted`, `NotificationCenter`) and the
`usernoted` database.

- Before (capability without `notification:*`): at load
  `notification.is_permission_granted not allowed. Permissions associated with
  this command: notification:allow-is-permission-granted, notification:default`
  as an unhandled rejection; `window.Notification.permission` stays `default`.
  `notification_permission` → `granted`, `notification_show` → `true`.
- First banner of a new bundle → the OS permission alert, that notification
  not visible; 허용 → next banner `Presenting … as banner` and on screen.
- After (`notification:allow-is-permission-granted`): no rejection,
  `Notification.permission` → `granted`, `is_permission_granted` → `true`;
  `notify` and `request_permission` still refused; banner shown with the
  identifier's earlier 허용 carried over.
- 허용 안 함 → `Authorization set … allow: NO`; later banners `not visible`,
  while `notification_permission` → `granted` and `notification_show` → `true`.
- Focus: switching to another app fires `blur` (`document.hasFocus()` false),
  clicking the window fires `focus` — the signals the rail's `focused` rule
  reads.

### 2026-10-22, macOS 27.0 (26A428) arm64, debug build (#4190 glass spike)

`window_vibrancy_set` + `app_theme_set` (ADR-0189 증보 3 D6) against the **real shell**:
`cargo build` (dev profile, unoptimized) of this crate loading a local spike page (a
268px sidebar tinted like `design/appearance/glass.css` and an opaque pane), built with its own
bundle identifier (`app.momo.desktop.spike4190`) so the app-data folder and the work-host
registration of the installed app were not touched. The identifier does **not** isolate the OS
keychain (see "Full-bundle runs" below): the spike page simply never called a keychain command.
tauri 2.11.5, tauri-runtime-wry 2.11.4,
wry 0.55.1, tao 0.35.3, window-vibrancy 0.6.0 (the same lock as Buzz). Retina built-in display,
macOS appearance Dark. Numbers are from `performance.now()` in the page (1 ms resolution) and
`top` 1 s samples.

- **Works.** `apply_vibrancy(Sidebar)` + `Webview::set_background_color(0,0,0,0)` succeeded on
  the first call and on all 24 later calls (10 off/on pairs, the three materials, an unknown
  material that fell back to `sidebar`). The docs say `set_background_color` is not implemented on
  macOS; wry 0.55.1 implements it (behind `transparent`) and it did what Buzz relies on. With the
  window active the sidebar showed the blurred desktop and the pane stayed opaque.
- **Latency.** IPC round trip of `window_vibrancy_set`: 2 ms the first time, median 1 ms after (max
  2 ms, n = 10 enables and 10 disables). Next painted frame after the call resolved: 9 ms the first
  time, median 1 ms, max 17 ms after (inside one 60 Hz frame); two frames: 26 ms first, median
  16 ms. The native step is not what makes the first frame late: until the page has loaded and
  stamped `data-glass` the window paints the opaque shell, so the first frame after launch is
  opaque by the length of the web bundle's boot. Measured for the real bundle (six reloads of the
  full web bundle against a stub backend, glass on, debug build): `data-glass` was stamped 57 to
  68 ms after navigation start (DOMContentLoaded at 51 to 62 ms) and the first contentful paint
  came at 1.27 to 1.30 s, so the stamp lands well before the first content paint. A paint of the
  blank shell before the stamp cannot be observed from the page (WKWebView has no `first-paint`
  entry), so a possible one-frame opaque flash on a cold launch stays `runtime-unverified`.
- **CPU.** Glass off vs on, two runs each, 4 s idle and 5 s of a scripted resize (~30 steps/s):
  idle main 0.3 to 0.4 %, GPU helper 0.0 to 0.1 %, WebContent 0.1 to 0.2 %, no difference. While
  resizing: main 10.9 and 11.8 % off, 11.4 and 14.1 % on; GPU 4.9 and 4.5 vs 4.2 and 6.0;
  WebContent 3.0 and 3.1 vs 3.3 and 4.0. WindowServer sat near 42 % in every run because this Mac
  drives three displays (resizing: 37.9 and 36.8 % off, 35.6 and 40.0 % on). The glass cost is
  inside the run-to-run noise except possibly 2 to 3 points of main-process CPU in one pair.
- **Resize.** A 6 fps contact sheet (36 frames) of a 4 s scripted resize with glass on shows no
  white or black flash and no torn edge; the blur layer follows the window. Not measured: ProMotion
  frame pacing and how it feels in a hand.
- **Inactive window.** `NSVisualEffectView` follows the window's active state (`apply_vibrancy`'s
  default, Buzz and Finder do the same): an inactive window draws the material flat. Captures are
  taken with the window active.
- **`app_theme_set` does follow.** On a dark macOS: `light` made the page's
  `prefers-color-scheme: dark` false, `dark` made it true, `system` gave the system's value back, and
  a garbage string was read as `system`. Why it matters, captured at a 30 % tint (spike only, below
  the product's floor): a page pinned to light on the dark system appearance blurs dark and muddy
  and its muted sidebar labels are barely readable; after `app_theme_set("light")` the blur is
  light. The call also moves the page's own color-scheme media query, so the web layer asks for
  `light`/`dark` only while glass is on and the scheme is pinned.
- **Full-bundle runs share the real keychain item.** `keychain.rs` files its one secret under the
  constant service `app.momo.desktop`, whatever the bundle identifier says. A run of the real web
  bundle with a legacy web-storage session (a seeded capture session is one) makes `session.ts`
  `hydrate()` probe the credential store and move the token into it, i.e. the installed app's item.
  Patching `window.__TAURI_INTERNALS__.invoke` from the page does nothing (the property is
  `writable: false`, `configurable: false`, measured), so the capture rig answers `ipc://localhost/keychain_*`
  and `session_*` in a `window.fetch` wrapper before the request reaches Rust. Check the guard with
  made-up names: a `keychain_...` command that does not exist must come back with the guard's own
  error, one outside the prefix must come back from Rust as `Command not found`. The item's
  modification time (`security find-generic-password -s app.momo.desktop -a refresh-token`, metadata only)
  was read again after the capture runs and predates the whole session, so nothing wrote to it.
- **Backdrop range of the materials (macOS 27, 11 solid stand-in desktops).** `Sidebar` and
  `UnderWindowBackground` gave the same colours: light 198 to 222 (pure black and pure white behind),
  dark 34 to 78. `HudWindow` passes far more of the desktop: light 113 to 233, dark 22 to 162 (a pure
  yellow desktop reads (162,162,21)). The glass floor arithmetic assumes pure black and pure white
  behind the tint, so it does not depend on the material; the product uses `Sidebar` like Buzz.
- **System "Reduce transparency" is invisible to the page.** WKWebView (macOS 27) does not
  implement `prefers-reduced-transparency` (a `no-preference` query is false), so only
  `prefers-contrast: more` reaches the web layer. With the OS toggle on, AppKit flattens the
  material and the tint (never below the floor) keeps text legible, but the row still reads "on" and
  does not say why the blur went flat. Closing this needs a native read of
  `NSWorkspace.accessibilityDisplayShouldReduceTransparency`, i.e. a third command (ACL, ADR), so it
  is left as a follow-up.
- **Not covered.** Release build (LTO, `opt-level = s`), macOS 14 to 26, Windows/Linux (the
  commands are no-ops there), the Mac App Store (this build carries the private `drawsBackground`
  key and cannot go there).

## Known gaps

- **Local release builds do not follow the updater channel (ITO-0 T-D / #1281).**
  `tauri.conf.json` keeps `version: 0.1.0-next.1` on purpose — the publish
  script injects the real `0.1.0-next.N` via `--config` and does not commit
  that file each time. A local `cargo tauri build` (release) therefore still
  reports `next.1`, which the live manifest (`next.10` as of 2026-07-27)
  outranks. W-B2-5 (#1280) skipped `tauri dev` and `--debug` only. The hole
  is closed by a compile-time flag: `updater_check` talks to the network only
  when `MOMO_CHANNEL_BUILD=1` (set solely by `scripts/publish_next_build.sh`).
  Local release testers see the baseline version on the badge and no update
  row. Published zip installs still self-update. Do not bump the committed
  version to "match" the last publish — that hole reopens at `next.N+1`.
- **Release-app CORS against a self-host stack (ITO-0 T-A / #1607).** The
  packaged webview origin is `tauri://localhost` (Windows/Android:
  `http://tauri.localhost`); the Vite `/v1` dev proxy does not exist, so REST
  is genuinely cross-origin. Server CORS (MOMO-605 / DESK-1,
  `server-rust/bins/momo-server/src/cors.rs`) **is** on the current engine
  base. `infra/rust/docker-compose.rust.yml` still defaults
  `MOMO_CORS_ALLOWED_ORIGINS` empty (same-origin web and NCP /
  `caddy.override.yml` are not widened). `scripts/self_host_env.sh` now writes
  the two Tauri origins into a **new** `infra/rust/local.secrets.env`, and
  appends that one line to an existing file when the key is absent — it never
  overwrites a value somebody set, including empty. New env files also add
  the same two origins to `CENTRIFUGO_ALLOWED_ORIGINS` (space-separated; a
  different knob). A pre-#1607 env that still lists only the loopback web
  ports is left byte-for-byte; the generator warns on stderr that desktop
  realtime will 403 until the operator appends the two origins and restarts
  centrifugo.
  **runtime-unverified in this worktree (headless):** release-bundle login +
  message round-trip (including realtime receive) was not driven here. Wiring
  and `scripts/tests/test_self_host_env_modes.sh` landed; live evidence is the
  orchestrator procedure on GitHub #1607, transferred to ITO-1 until a
  headed machine runs it. Until that run, the contract (from
  `scripts/verify_cors_allowlist.sh` / `cors.rs`, not re-measured against a
  compose stack in this worktree) is: empty CORS ⇒ `OPTIONS /v1/auth/login`
  is not 204 and carries no `Access-Control-*`; allowlisted
  `Origin: tauri://localhost` ⇒ `204` + exact-echo
  `Access-Control-Allow-Origin: tauri://localhost`, no
  `Access-Control-Allow-Credentials`. Published `0.1.0-next.*` sign-in
  against momowebqa is a **deploy-env** question (not this generator) and
  stays unverified here.
- `oort://` is registered by this bundle and by the SwiftUI client, and macOS
  picks one handler. Drive a specific build with `open -a <path> "oort://…"`.
- Unsigned or differently-signed builds: macOS ties keychain ACLs to the binary's
  signature, so an item left by one identity makes another put up a login-keychain
  password dialog. The shell no longer touches the credential store when there is
  nothing to resume (see Keychain above), which removes it from a first launch;
  a developer machine carrying an old item clears it once with
  `security delete-generic-password -s app.momo.desktop -a refresh-token`.
- Notification click routing: see the Notification section. On macOS the shell
  reports a banner's click (#5059); on other OSes, in an older shell, and for a
  banner shown plain past the limit of 8 waiting banners, "click the banner, land
  on the channel" is still the web side's approximation. Not exercised on a real
  banner click in this tree (`runtime-unverified`).
- **macOS notification denial (#2676 → #2684).** The shell now reads and requests
  the OS decision through `UNUserNotificationCenter` inside an app bundle
  (`notification_auth.rs`), the settings panel shows 막힘 with 「시스템 설정 열기」,
  and the web layer asks before its first banner. Not yet driven on a built
  bundle (`runtime-unverified`): that the `UNUserNotificationCenter` status
  follows 허용 안 함 / 허용 and a switch-off in 시스템 설정 › 알림 for banners the
  plugin and `mac-notification-sys` still post, that the ask raises the alert
  before the first mention, and that `?id=` lands on oort's row. A dev binary run
  outside a `.app` keeps the plugin's `granted` (the notification centre
  aborts a process that is not an app bundle).
