//! What the shell owes the web bundle for two desktop gestures (#2671) and
//! for the notification plugin's page script (#2676). Tests only: the
//! settings themselves live in `capabilities/default.json` and
//! `tauri.conf.json`.
//!
//! * **Dragging the window by its top bar.** The bundle marks its top bars
//!   with `data-tauri-drag-region` (`clients/web/src/app/sidebarPane.ts`).
//!   Pressing one makes Tauri's drag script invoke
//!   `plugin:window|start_dragging`. That command is not in `core:default`
//!   (→ `core:window:default`), so without an explicit
//!   `core:window:allow-start-dragging` the invoke is refused
//!   ("window.start_dragging not allowed") and the window stays put.
//! * **Dropping files on the composer.** The composer
//!   (`useComposerDropZone.ts`) and the sidebar reorder (`sidebarDnd.ts`) read
//!   HTML5 `dragover`/`drop`. With Tauri's default `dragDropEnabled: true`, the
//!   native handler takes every drag first (tauri-runtime-wry's handler
//!   returns `true`, so wry never calls WKWebView's own `performDragOperation`)
//!   and the page receives only `tauri://drag-drop` with paths — no HTML5
//!   events, no `File` objects. `dragDropEnabled: false` hands drags back to
//!   WebKit, which is the same path the browser build already uses. The
//!   price is WebKit's default for a drop nobody claims: the window navigates
//!   to the dropped file or link. The web bundle's `desktopDropGuard.ts`,
//!   installed only in this shell, swallows those.
//! * **The notification plugin's boot probe.** `tauri-plugin-notification`
//!   (2.3.3, `src/init-iife.js`) installs a page script in every webview. It
//!   replaces `window.Notification` and, on every platform but Windows,
//!   invokes `plugin:notification|is_permission_granted` once at document
//!   start, with no `.catch`. Without a grant the ACL refuses it
//!   ("notification.is_permission_granted not allowed") and every launch
//!   logs an unhandled rejection (#2676, measured). The banners themselves
//!   do not depend on it: mentions and approvals go through the app commands
//!   in `notification.rs`, which the capability does not gate (no app ACL
//!   manifest). So the grant is exactly the read-only probe — nothing that
//!   can post a notification or prompt.
//!
//! `clients/web/src/app/desktopShellContract.test.ts` pins the same two
//! settings from the web side, where CI runs it; this crate's tests run
//! locally (the CI cargo lane builds `server-rust` only).

use serde_json::Value;

const CAPABILITY: &str = include_str!("../capabilities/default.json");
const CONF: &str = include_str!("../tauri.conf.json");

fn permission_ids(capability: &Value) -> Vec<&str> {
    capability["permissions"]
        .as_array()
        .expect("capability permissions")
        .iter()
        .map(|p| {
            p.as_str()
                .or_else(|| p["identifier"].as_str())
                .expect("permission identifier")
        })
        .collect()
}

#[test]
fn the_main_window_capability_grants_start_dragging() {
    let capability: Value = serde_json::from_str(CAPABILITY).unwrap();
    let windows: Vec<&str> = capability["windows"]
        .as_array()
        .expect("capability windows")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(windows.contains(&"main"), "windows = {windows:?}");
    let permissions = permission_ids(&capability);
    assert!(
        permissions.contains(&"core:window:allow-start-dragging"),
        "permissions = {permissions:?}"
    );
}

#[test]
fn the_main_window_hands_file_drops_to_the_page() {
    let conf: Value = serde_json::from_str(CONF).unwrap();
    let main = conf["app"]["windows"]
        .as_array()
        .expect("app.windows")
        .iter()
        .find(|w| w["label"].as_str().unwrap_or("main") == "main")
        .expect("main window");
    // Absent means Tauri's default, `true`.
    assert_eq!(
        main.get("dragDropEnabled"),
        Some(&Value::Bool(false)),
        "main window = {main}"
    );
}

/// The main window's web view keeps running while the window is put away, minimized or covered (#5660).
///
/// WebKit's default `inactiveSchedulingPolicy` is `suspend`: measured on macOS 27 with a bare WKWebView
/// (#5660, numbers in its PR body), a window put away with `orderOut` (what the red button does, #5196) had its page
/// suspended about 4 minutes later and woke for a few seconds every ~8.6 minutes; a message pushed in between reached
/// the page up to 514 s late. The realtime socket, the notification banners and the menu-bar dot all live in that
/// page, so they went quiet with it until the window came back. `disabled` maps to `WKInactiveSchedulingPolicy.none`
/// (tauri-runtime 2.11 `From<&WindowConfig>` → tauri-runtime-wry `with_background_throttling` → wry 0.55 sets it on
/// `WKPreferences`, macOS 14+, the bundle's minimum): the same probe answered every push within 0.32 s for as long as
/// the Mac was awake.
///
/// Read through Tauri's own config parser, not the JSON: a misspelt key or value would be dropped or refused there,
/// and that is the reading the shell acts on.
#[test]
fn the_main_window_keeps_its_page_running_in_the_background() {
    let context = crate::context();
    let main = context
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .expect("main window");
    assert_eq!(
        main.background_throttling,
        Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled),
        "main window background_throttling"
    );
}

/// Why the explicit permission is needed at all, read from the ACL that
/// `tauri_build::build()` generated for this build: the default set does not
/// carry `start_dragging`, and the permission we grant is the one that does.
#[test]
fn start_dragging_is_outside_the_core_default_set() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/gen/schemas/acl-manifests.json"
    );
    let acl: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let window = &acl["core:window"];
    let defaults: Vec<&str> = window["default_permission"]["permissions"]
        .as_array()
        .expect("core:window default set")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(!defaults.contains(&"allow-start-dragging"), "{defaults:?}");
    assert_eq!(
        window["permissions"]["allow-start-dragging"]["commands"]["allow"],
        serde_json::json!(["start_dragging"])
    );
}

/// Tauri's own resolver — the code that answered "not allowed" at runtime —
/// run over the compiled capability set.
#[test]
fn tauri_resolves_start_dragging_for_the_main_window_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    assert!(authority
        .resolve_access("plugin:window|start_dragging", "main", "main", &local)
        .is_some());
    // Controls, so the line above cannot pass by resolving everything: a
    // window command nobody granted, and the granted one on another window.
    assert!(authority
        .resolve_access("plugin:window|close", "main", "main", &local)
        .is_none());
    assert!(authority
        .resolve_access("plugin:window|start_dragging", "other", "other", &local)
        .is_none());
}

/// The plugin's page script asks one read-only question at every launch;
/// the main window may answer it, and that is the only notification
/// permission it holds (#2676).
#[test]
fn the_main_window_capability_grants_only_the_notification_probe() {
    let capability: Value = serde_json::from_str(CAPABILITY).unwrap();
    let permissions = permission_ids(&capability);
    let notification: Vec<&str> = permissions
        .iter()
        .copied()
        .filter(|p| p.starts_with("notification:"))
        .collect();
    assert_eq!(
        notification,
        ["notification:allow-is-permission-granted"],
        "permissions = {permissions:?}"
    );
}

/// Tauri's own resolver — the code that answered "not allowed" at launch —
/// run over the compiled capability set.
#[test]
fn tauri_resolves_the_notification_probe_and_nothing_that_posts() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    assert!(authority
        .resolve_access(
            "plugin:notification|is_permission_granted",
            "main",
            "main",
            &local
        )
        .is_some());
    // Controls: the plugin commands that post a banner or prompt stay closed
    // (a `notification:default` grant would open all of them), and the probe
    // is not granted to a window this capability does not name.
    for command in [
        "plugin:notification|notify",
        "plugin:notification|request_permission",
    ] {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_none(),
            "{command} must stay refused"
        );
    }
    assert!(authority
        .resolve_access(
            "plugin:notification|is_permission_granted",
            "other",
            "other",
            &local
        )
        .is_none());
}

/// The build declares an app ACL manifest (#2772), so app commands are gated
/// like plugin commands: the banners (`notification_show` and friends) run
/// because `default.json` grants them, not because nothing checks. The
/// notification permission granted above still maps to the probe only.
#[test]
fn app_commands_are_gated_by_the_capability() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/gen/schemas/acl-manifests.json"
    );
    let acl: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let keys: Vec<&String> = acl.as_object().expect("acl manifests").keys().collect();
    assert!(keys.iter().any(|k| *k == "__app-acl__"), "keys = {keys:?}");
    assert_eq!(
        acl["notification"]["permissions"]["allow-is-permission-granted"]["commands"]["allow"],
        serde_json::json!(["is_permission_granted"])
    );
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    assert!(authority
        .resolve_access("notification_show", "main", "main", &local)
        .is_some());
    // The Dock badge (#3339) is the main window's alone.
    assert!(authority
        .resolve_access("dock_badge_set", "main", "main", &local)
        .is_some());
    assert!(authority
        .resolve_access("dock_badge_set", "other", "other", &local)
        .is_none());
    // The banner pair that reports a click (#5059) is the main window's alone too. The click
    // itself is an event the window listens to, which `core:default` already allows. So is the
    // way to 시스템 설정 › 알림 (#2684).
    for command in [
        "notification_click_supported",
        "notification_show_clickable",
        "notification_settings_open",
    ] {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} must be granted to the main window"
        );
        assert!(
            authority
                .resolve_access(command, "other", "other", &local)
                .is_none(),
            "{command} must not be granted to another window"
        );
    }
    // Control: a command no capability grants is refused, which is only true
    // once the app manifest exists.
    assert!(authority
        .resolve_access("not_a_command", "main", "main", &local)
        .is_none());
}

/// The traffic lights, the sidebar toggle and the middle of the top band share one centre
/// line (#2700, #4591).
///
/// The lights are native (`trafficLightPosition`), the toggle sits in the middle of the web
/// bundle's `app-titlebar` row, and since #4591 that row is the window's grab band:
/// `--spacing-control-lg` tall, no border, the content panel starts right under it. Neither side
/// knows the other, so a change to either alone drifts them apart while both sides' own tests
/// stay green. Measured 2026-09-25 (macOS 27.0 26A428, tauri-runtime-wry 2.11.4 / tao 0.35.3,
/// Retina window capture) and again 2026-10-26 on a debug build of this tree: the light's visible
/// centre is `y - 2` pt (y 14 → 12.0, y 21.5 → 19.5, y 22 → 20.0). The row has no border, so the
/// toggle's centre and the band's middle are both `control-lg / 2` = 20.0. Until #4591 the row
/// kept a transparent 1px bottom border (toggle centre 19.5, y 21.5): lights and toggle agreed
/// with each other and sat 0.5pt (one device pixel) above the band's middle.
/// `clients/web/src/app/desktopShellContract.test.ts` pins the same relation from the web side,
/// where CI runs it.
#[test]
fn the_traffic_lights_share_the_titlebar_toggles_centre_line() {
    const TOKENS: &str = include_str!("../../../web/src/design/tokens.css");
    const LIGHT_CENTRE_MINUS_Y: f64 = -2.0;

    let conf: Value = serde_json::from_str(CONF).unwrap();
    let main = conf["app"]["windows"]
        .as_array()
        .expect("app.windows")
        .iter()
        .find(|w| w["label"].as_str().unwrap_or("main") == "main")
        .expect("main window");
    // The relation only holds with the lights floating over the web content.
    assert_eq!(main["titleBarStyle"], "Overlay", "main window = {main}");
    assert_eq!(main["hiddenTitle"], true, "main window = {main}");

    let control_lg: f64 = TOKENS
        .lines()
        .find_map(|l| l.trim().strip_prefix("--spacing-control-lg:"))
        .and_then(|v| v.trim().strip_suffix("px;"))
        .expect("--spacing-control-lg in tokens.css")
        .trim()
        .parse()
        .unwrap();
    // No bottom border on the row: the content box is the whole band.
    let titlebar = TOKENS
        .split("@utility app-titlebar {")
        .nth(1)
        .and_then(|rest| rest.split("\n}").next())
        .expect("@utility app-titlebar in tokens.css");
    assert!(
        !titlebar.contains("border-block-end"),
        "a bottom border would move the toggle centre off the band middle:\n{titlebar}"
    );
    let band_middle = control_lg / 2.0;
    let y = main["trafficLightPosition"]["y"]
        .as_f64()
        .expect("trafficLightPosition.y");
    let light_centre = y + LIGHT_CENTRE_MINUS_Y;
    assert!(
        (light_centre - band_middle).abs() <= 0.25,
        "lights centre {light_centre}pt vs band middle {band_middle}pt"
    );
}

/// The page reads the window's fullscreen state (#4591): in native fullscreen macOS hides the
/// traffic lights, so the 80px the top row keeps for them is folded away. The probe
/// (`is_fullscreen`) and the resize event it re-reads on come with `core:default`; the page must
/// not be able to *set* fullscreen, and another window must not get either.
#[test]
fn tauri_resolves_the_fullscreen_probe_for_the_main_window_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    assert!(authority
        .resolve_access("plugin:window|is_fullscreen", "main", "main", &local)
        .is_some());
    assert!(authority
        .resolve_access("plugin:event|listen", "main", "main", &local)
        .is_some());
    // Controls: reading is not setting, and the grant is the main window's.
    assert!(authority
        .resolve_access("plugin:window|set_fullscreen", "main", "main", &local)
        .is_none());
    assert!(authority
        .resolve_access("plugin:window|is_fullscreen", "other", "other", &local)
        .is_none());
}

fn csp_directive<'a>(csp: &'a str, name: &str) -> Vec<&'a str> {
    csp.split(';')
        .map(|part| part.split_whitespace().collect::<Vec<_>>())
        .find(|tokens| tokens.first() == Some(&name))
        .map(|tokens| tokens[1..].to_vec())
        .unwrap_or_default()
}

/// Tauri 2's invoke first tries `fetch(ipc://localhost/<cmd>)`
/// (`http://ipc.localhost` on Windows/Android). A `connect-src` that refuses
/// it makes every command fall back to the postMessage JSON path, which cannot
/// carry a raw body: `open_pdf_attachment` then answers "expected raw bytes"
/// in the shipped bundle (#2701 R1, security review H-1).
#[test]
fn the_shipped_csp_lets_the_ipc_protocol_through() {
    let conf: Value = serde_json::from_str(CONF).unwrap();
    let csp = conf["app"]["security"]["csp"]
        .as_str()
        .expect("app.security.csp");
    let connect = csp_directive(csp, "connect-src");
    assert!(connect.contains(&"ipc:"), "connect-src = {connect:?}");
    assert!(
        connect.contains(&"http://ipc.localhost"),
        "connect-src = {connect:?}"
    );
    // Control: opening the IPC transport did not open an embed or worker path.
    assert_eq!(csp_directive(csp, "frame-src"), ["'none'"]);
    assert_eq!(csp_directive(csp, "object-src"), ["'none'"]);
}

/// The shipped CSP runs only the bundle's own scripts: no remote script, no
/// inline script, no eval — the webview that holds the PTY commands never
/// executes code a server sent (#2772, #2794 review M4).
#[test]
fn the_shipped_csp_runs_only_bundled_scripts() {
    let conf: Value = serde_json::from_str(CONF).unwrap();
    let csp = conf["app"]["security"]["csp"]
        .as_str()
        .expect("app.security.csp");
    assert_eq!(csp_directive(csp, "default-src"), ["'self'"]);
    assert_eq!(csp_directive(csp, "script-src"), ["'self'"]);
    assert_eq!(csp_directive(csp, "frame-src"), ["'none'"]);
    assert_eq!(csp_directive(csp, "worker-src"), ["'none'"]);
    // `dangerousDisableAssetCspModification` or a null CSP would undo the above.
    assert!(conf["app"]["security"]
        .get("dangerousDisableAssetCspModification")
        .is_none());
}

// ---------------------------------------------------------------------------
// Window glass (ADR-0189 증보 3 D6, AP-3 #4190)
// ---------------------------------------------------------------------------

const GLASS_COMMANDS: [&str; 2] = ["window_vibrancy_set", "app_theme_set"];
const CARGO_TOML: &str = include_str!("../Cargo.toml");

/// The two glass commands are in the ACL manifest, in the handler table, and
/// the main window's bundled origin is the only caller Tauri's resolver lets through:
/// not a remote page loaded into the main window, not another window. A page that could
/// call them could stack blur views or pin the app's appearance.
#[test]
fn tauri_grants_the_window_glass_commands_to_the_local_main_window_only() {
    let manifest = quoted_list(BUILD_RS, "const APP_COMMANDS");
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .expect("desktop handler table");
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    let remotes = [
        "https://evil.example/",
        "https://oort-team.up.railway.app/",
        "http://127.0.0.1:8080/",
    ];
    for command in GLASS_COMMANDS {
        assert!(
            manifest.iter().any(|c| c == command),
            "{command} not in build.rs APP_COMMANDS"
        );
        assert!(desktop.iter().any(|c| c == command), "{command} desktop");
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in remotes {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        // Granted per window, like every command in `default.json`: another window is refused.
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
    }
}

/// The menu-bar icon's one command (#5193) is in the ACL manifest, in the handler table,
/// and answers the main window's bundled origin alone: not a remote page loaded into the main
/// window, not another window. A page that could call it from elsewhere could draw its own text
/// into the menu bar.
#[test]
fn tauri_grants_the_tray_status_command_to_the_local_main_window_only() {
    let manifest = quoted_list(BUILD_RS, "const APP_COMMANDS");
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .expect("desktop handler table");
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    let command = "tray_status_set";
    // The command takes `State<TrayState>`: a build that registers the command and forgets to manage the
    // state compiles, passes every other test, and fails on the first call in the running app.
    assert!(
        LIB_RS.contains(".manage(tray::TrayState::default())"),
        "tray::TrayState is not managed in lib.rs"
    );
    assert!(
        manifest.iter().any(|c| c == command),
        "{command} not in build.rs APP_COMMANDS"
    );
    assert!(desktop.iter().any(|c| c == command), "{command} desktop");
    assert!(authority
        .resolve_access(command, "main", "main", &local)
        .is_some());
    for url in [
        "https://evil.example/",
        "https://oort-team.up.railway.app/",
        "http://127.0.0.1:8080/",
    ] {
        let remote = tauri::ipc::Origin::Remote {
            url: url.parse().unwrap(),
        };
        assert!(
            authority
                .resolve_access(command, "main", "main", &remote)
                .is_none(),
            "{command} from {url}"
        );
    }
    assert!(authority
        .resolve_access(command, "other", "other", &local)
        .is_none());
}

/// The page does not get tauri's own tray API (#5193). `core:default` carries `core:tray:default`
/// ("enables all commands"), and the commands behind it exist only while tauri's `tray-icon` feature
/// is on — which this crate turns on for the menu-bar icon. Without a refusal the page could create
/// its own status items, swap the icon and replace the menu, none of it through the one command that
/// validates and bounds what the menu shows. The tray is built in Rust and the page's whole part is
/// `tray_status_set`, so every `plugin:tray|*` command must stay refused for the main window.
///
/// The command list is read from the ACL manifest the build generated, not typed here: a command a
/// later tauri adds to `core:tray` is checked without anyone remembering to list it.
#[test]
fn the_page_cannot_call_tauris_own_tray_api() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/gen/schemas/acl-manifests.json"
    );
    let acl: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut commands: Vec<String> = Vec::new();
    for (name, permission) in acl["core:tray"]["permissions"]
        .as_object()
        .expect("core:tray permissions")
    {
        if name.starts_with("allow-") {
            for command in permission["commands"]["allow"]
                .as_array()
                .expect("allow list")
            {
                commands.push(command.as_str().expect("command name").to_owned());
            }
        }
    }
    // The loop below must not be able to pass by finding nothing.
    for expected in ["new", "set_menu", "set_icon", "remove_by_id", "set_visible"] {
        assert!(
            commands.iter().any(|c| c == expected),
            "core:tray no longer lists {expected}: {commands:?}"
        );
    }
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in &commands {
        let key = format!("plugin:tray|{command}");
        assert!(
            authority
                .resolve_access(&key, "main", "main", &local)
                .is_none(),
            "{key} is reachable from the page; deny it in capabilities/default.json"
        );
    }
    // Controls: the resolver answers for the window's other core commands (so it is not refusing
    // everything), and the page's one tray command is the granted one.
    assert!(authority
        .resolve_access("plugin:window|is_fullscreen", "main", "main", &local)
        .is_some());
    assert!(authority
        .resolve_access("tray_status_set", "main", "main", &local)
        .is_some());
}

/// What a close means is decided in ONE place (#5196). `main_window.rs` is the only module that answers a
/// `CloseRequested`, and the only one that may call `prevent_close` apart from the single branch it hands
/// to `rotation_hold.rs` ("a close that ends the app while a rotation is open"). A second handler — the
/// state `rotation_hold.rs` used to have of its own — would answer the same request twice, one hiding the
/// window while the other lets it die. `lib.rs` hands both entrances to that file: the window event and the
/// Dock icon's Reopen.
#[test]
fn only_main_window_decides_what_a_close_means() {
    let sources = crate_sources();
    assert!(sources.iter().any(|(n, _)| n == "main_window.rs"));
    for (name, src) in &sources {
        let code = code_only(src);
        match name.as_str() {
            "main_window.rs" | "shell_contract.rs" => {}
            "rotation_hold.rs" => {
                assert!(
                    !code.contains("CloseRequested"),
                    "rotation_hold.rs answers a close request again"
                );
                assert_eq!(
                    code.matches("prevent_close").count(),
                    1,
                    "rotation_hold.rs: exactly the one branch main_window hands it"
                );
            }
            other => {
                assert!(
                    !code.contains("CloseRequested") && !code.contains("prevent_close"),
                    "{other} handles a close request; what a close means is main_window.rs's alone"
                );
            }
        }
    }
    let lib = code_only(LIB_RS);
    assert!(
        lib.contains(".on_window_event(main_window::on_window_event)"),
        "lib.rs does not hand window events to main_window"
    );
    assert!(
        !lib.contains("rotation_hold::on_close_requested"),
        "lib.rs still answers a close through rotation_hold"
    );
    assert!(
        lib.contains("main_window::on_reopen(_app, has_visible_windows);"),
        "lib.rs does not hand the Dock icon's Reopen to main_window"
    );
}

/// The window opens where the person left it (#8126). No test can run AppKit's half, so this pins ours: `setup`
/// hands the window its name before it does anything else (later, the window is seen jumping from the first-start
/// size to theirs), and the name stays the same (another one forgets everyone's window).
#[test]
fn setup_first_gives_the_window_the_frame_it_was_left_with() {
    let lib = code_only(LIB_RS);
    let setup = lib.split_once(".setup(|app| {").expect("lib.rs `setup`").1;
    let first = setup
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("#["));
    assert_eq!(first, Some("main_window::remember_frame(app.handle());"));
    // Read whole: `code_only` blanks what a string says, and the name is a string.
    let main_window = include_str!("main_window.rs");
    assert!(main_window.contains("window.setFrameAutosaveName(&NSString::from_str(FRAME_NAME));"));
    assert!(main_window.contains("const FRAME_NAME: &str = \"main\";"));
}

/// The close decision's answer to "can the app stay without its window" is written where the menu model it
/// follows is stored: `apply`, in `tray.rs`. `apply` needs a real status item, so no test can run it; this
/// pins the one line that feeds `TrayState::keeps_app_running` — a build that loses it still passes every
/// other test and has a red button that always ends the app (the feature silently dead), and one that
/// writes it from anything but the page's `compose` keeps an app with nobody signed in running.
#[test]
fn the_tray_tells_the_close_decision_whether_someone_is_signed_in() {
    const TRAY_RS: &str = include_str!("tray.rs");
    let code = code_only(TRAY_RS);
    let apply = &code[code
        .find("fn apply(app: &AppHandle")
        .expect("tray.rs `apply`")..];
    let apply = &apply[..apply.find("#[cfg(test)]").unwrap_or(apply.len())];
    assert_eq!(
        apply
            .matches("state.staying.store(model.compose, Ordering::SeqCst);")
            .count(),
        1,
        "`apply` does not write the staying answer from the model's `compose`"
    );
    // Written after the model is known to have been drawn, and before the model is moved into `last`.
    let store = apply.find("state.staying.store(").unwrap();
    let last = apply
        .find("applied.last = Some(model);")
        .expect("`apply` stores the model");
    assert!(
        store < last,
        "the staying answer is written after the model was moved"
    );
}

/// Restarting into an update ends the app the way ⌘Q does (#5661, #5619 follow-up). The work host
/// (`momo-workd`) and the terminals are stopped in `lib.rs`'s `RunEvent::Exit` arm, and nothing else stops
/// them. `updater_relaunch` is a sync command, so it runs on the main thread, where tauri's `restart()`
/// skips `RunEvent::Exit` and exits directly: the old workd outlived the update. A real restart cannot run
/// inside a test (it replaces the test process), so this pins both halves of the path instead: the command
/// asks the event loop (`request_restart`), and the loop's `Exit` arm stops the work host.
#[test]
fn an_update_restart_goes_through_the_exit_that_stops_the_work_host() {
    const UPDATER_RS: &str = include_str!("updater.rs");
    let code = code_only(UPDATER_RS);
    let code = &code[..code.find("#[cfg(test)]").unwrap_or(code.len())];
    let relaunch = &code[code
        .find("pub fn updater_relaunch(")
        .expect("updater.rs `updater_relaunch`")..];
    let relaunch = &relaunch[..relaunch.find("\n}").expect("end of `updater_relaunch`")];
    assert_eq!(
        relaunch.matches("app.request_restart();").count(),
        1,
        "`updater_relaunch` must restart through the event loop: {relaunch}"
    );
    assert!(
        !relaunch.contains(".restart()"),
        "`restart()` from the main thread skips `RunEvent::Exit` (the work host survives): {relaunch}"
    );

    let lib = code_only(LIB_RS);
    let exit = &lib[lib
        .find("if let tauri::RunEvent::Exit = _event {")
        .expect("lib.rs handles `RunEvent::Exit`")..];
    let exit = &exit[..exit
        .find("\n            }\n")
        .expect("end of the `Exit` arm")];
    assert!(
        exit.contains("host.stop_now();"),
        "the `Exit` arm no longer stops the work host: {exit}"
    );
    assert!(
        exit.contains("state.0.kill_all();"),
        "the `Exit` arm no longer ends the terminals: {exit}"
    );
}

/// A build that never asks the feed rejects `updater_check` with a closed code, and the web branches on
/// that exact string (#5661). If the two drift apart, the page reads the code as a failed check
/// (「확인 실패」 every six hours) instead of 「이 앱은 확인하지 않아요」.
#[test]
fn the_disabled_update_check_code_is_the_one_the_web_branches_on() {
    const MODEL_TS: &str = include_str!("../../../web/src/features/updates/model.ts");
    let quoted = format!(
        "export const UPDATER_DISABLED = \"{}\";",
        crate::updater::UPDATER_DISABLED
    );
    assert_eq!(
        MODEL_TS.matches(quoted.as_str()).count(),
        1,
        "clients/web/src/features/updates/model.ts must declare `{quoted}`"
    );
}

/// The glass invariants (the doc comment of `window_vibrancy.rs`): the window is created
/// opaque, and the private-API switch is a pair. tauri-build refuses a pair that disagrees,
/// but only when the build runs; this fails earlier and says why.
#[test]
fn the_window_is_created_opaque_and_the_private_api_switch_is_a_pair() {
    let conf: Value = serde_json::from_str(CONF).unwrap();
    for window in conf["app"]["windows"].as_array().expect("app.windows") {
        // Absent means Tauri's default, `false`. A window created transparent makes tao call
        // `setOpaque(false)`, and tauri has no runtime way back.
        assert!(
            window
                .get("transparent")
                .is_none_or(|t| t == &Value::Bool(false)),
            "a window is created transparent: {window}"
        );
    }
    assert_eq!(
        conf["app"]["macOSPrivateApi"],
        Value::Bool(true),
        "app.macOSPrivateApi"
    );
    let feature_on = CARGO_TOML
        .lines()
        .map(str::trim)
        .any(|l| l.starts_with("tauri = ") && l.contains("\"macos-private-api\""));
    assert!(
        feature_on,
        "Cargo.toml `tauri` lacks the macos-private-api feature"
    );
}

// ---------------------------------------------------------------------------
// Local terminal lane (ADR-0190 D1, #2772)
// ---------------------------------------------------------------------------

const PTY_CAPABILITY: &str = include_str!("../capabilities/pty.json");
const BUILD_RS: &str = include_str!("../build.rs");
const LIB_RS: &str = include_str!("lib.rs");
const PTY_COMMANDS: [&str; 6] = [
    "pty_spawn",
    "pty_write",
    "pty_resize",
    "pty_kill",
    "pty_ack",
    "pty_in_front",
];

/// Commands inside one `generate_handler![...]` block, `module::` stripped.
fn handler_blocks(src: &str) -> Vec<Vec<String>> {
    src.split("generate_handler![")
        .skip(1)
        .map(|rest| {
            rest[..rest.find(']').expect("handler block end")]
                .split(',')
                .map(|c| c.trim().rsplit("::").next().unwrap().to_string())
                .filter(|c| !c.is_empty())
                .collect()
        })
        .collect()
}

fn quoted_list(src: &str, start: &str) -> Vec<String> {
    let rest = &src[src.find(start).expect(start)..];
    let body = &rest[..rest.find("];").expect("list end")];
    body.lines()
        .map(str::trim)
        .filter(|l| l.starts_with('"'))
        .map(|l| l.trim_end_matches(',').trim_matches('"').to_string())
        .collect()
}

fn all_capabilities() -> Vec<(String, Value)> {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
    let mut out: Vec<(String, Value)> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "json" || x == "toml"))
        .map(|p| {
            let text = std::fs::read_to_string(&p).unwrap();
            let name = p.file_name().unwrap().to_string_lossy().into_owned();
            let value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"));
            (name, value)
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Every registered command is in the app manifest and granted to the main
/// window. With the manifest on, a command missing from either list is
/// refused at runtime, which a user sees as a dead button.
#[test]
fn every_registered_command_is_declared_and_granted() {
    let manifest = quoted_list(BUILD_RS, "const APP_COMMANDS");
    let blocks = handler_blocks(LIB_RS);
    assert_eq!(blocks.len(), 1, "desktop handler table");
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in blocks.iter().flatten() {
        assert!(
            manifest.contains(command),
            "{command} not in build.rs APP_COMMANDS"
        );
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} is not granted to the main window"
        );
    }
    for command in &manifest {
        assert!(
            blocks.iter().flatten().any(|c| c == command),
            "{command} is declared but not registered"
        );
    }
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    for command in PTY_COMMANDS {
        assert!(desktop.iter().any(|c| c == command), "{command}");
    }
}

/// Tauri's resolver: the PTY commands answer the main window's bundled
/// origin, and nobody else — not a remote page loaded into the same window,
/// not another window, not another webview.
#[test]
fn tauri_grants_the_pty_commands_to_the_local_main_window_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    // A hostile page, the team server's own origin (what a navigation to a
    // server-sent link would load), and a plain http origin.
    let remotes = [
        "https://evil.example/",
        "https://oort-team.up.railway.app/",
        "http://127.0.0.1:8080/",
    ];
    for command in PTY_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in remotes {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }
}

/// Tauri's resolver: the local git read (ADR-0190 D3-c, #2855) answers the
/// main webview's bundled origin only — same fence as the PTY commands.
#[test]
fn tauri_grants_the_git_read_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    let command = "workbench_git_read";
    assert!(authority
        .resolve_access(command, "main", "main", &local)
        .is_some());
    for url in [
        "https://evil.example/",
        "https://oort-team.up.railway.app/",
        "http://127.0.0.1:8080/",
    ] {
        let remote = tauri::ipc::Origin::Remote {
            url: url.parse().unwrap(),
        };
        assert!(
            authority
                .resolve_access(command, "main", "main", &remote)
                .is_none(),
            "{command} from {url}"
        );
    }
    assert!(authority
        .resolve_access(command, "other", "other", &local)
        .is_none());
    assert!(authority
        .resolve_access(command, "main", "embedded", &local)
        .is_none());
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    assert!(desktop.iter().any(|c| c == command));
}

const WORKBENCH_START_COMMANDS: [&str; 3] = [
    "workbench_folder_pick",
    "workbench_folder_inspect",
    "workbench_worktree_create",
];
const WORKBENCH_START_PERMISSIONS: [&str; 3] = [
    "allow-workbench-folder-pick",
    "allow-workbench-folder-inspect",
    "allow-workbench-worktree-create",
];

/// Tauri's resolver: the start-location commands (#2775) — the folder picker
/// and the one git write — answer the main webview's bundled origin only.
#[test]
fn tauri_grants_the_start_location_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    // The dialog plugin's own commands are not granted to anyone.
    for command in [
        "plugin:dialog|open",
        "plugin:dialog|save",
        "plugin:dialog|message",
    ] {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_none(),
            "{command} is granted"
        );
    }
    for command in WORKBENCH_START_COMMANDS {
        assert!(authority
            .resolve_access(command, "main", "main", &local)
            .is_some());
        for url in ["https://evil.example/", "http://127.0.0.1:8080/"] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
        assert!(desktop.iter().any(|c| c == command));
    }
}

/// Does this capability hand the webview the general file or opener plugin
/// (`tauri-plugin-fs`, `tauri-plugin-opener`: "any path, any handler")? The
/// download panel's commands exist so that it never needs to (#4587).
fn grants_file_or_opener_plugin(capability: &Value) -> bool {
    permission_ids(capability)
        .iter()
        .any(|p| p.starts_with("fs:") || p.starts_with("opener:"))
}

/// The check above reads both spellings of a permission (a bare string and an
/// object with an `identifier`) and is not blind to either plugin. Without this the
/// assertion in the capability loop could never fail: the build refuses a
/// permission of a plugin it does not link, so a real capability cannot be made to
/// carry one.
#[test]
fn a_capability_that_grants_the_file_or_opener_plugin_is_noticed() {
    let cap = |permissions: Value| serde_json::json!({ "permissions": permissions });
    assert!(grants_file_or_opener_plugin(&cap(serde_json::json!([
        "fs:default"
    ]))));
    assert!(grants_file_or_opener_plugin(&cap(serde_json::json!([
        "core:default",
        "opener:allow-open-path"
    ]))));
    assert!(grants_file_or_opener_plugin(&cap(serde_json::json!([
        { "identifier": "fs:allow-write-file", "allow": [{ "path": "$DOWNLOAD/*" }] }
    ]))));
    assert!(grants_file_or_opener_plugin(&cap(serde_json::json!([
        { "identifier": "opener:allow-reveal-item-in-dir" }
    ]))));
    assert!(!grants_file_or_opener_plugin(&cap(serde_json::json!([
        "core:default",
        "allow-download-save",
        { "identifier": "allow-download-open" }
    ]))));
}

const DOWNLOAD_COMMANDS: [&str; 5] = [
    "download_save",
    "download_probe",
    "download_reveal",
    "download_open",
    "download_folder_open",
];
const DOWNLOAD_PERMISSIONS: [&str; 5] = [
    "allow-download-save",
    "allow-download-probe",
    "allow-download-reveal",
    "allow-download-open",
    "allow-download-folder-open",
];

/// Tauri's resolver: the download commands (#4587) — write into the Downloads
/// folder, probe, reveal, open, open the folder — answer the main webview's
/// bundled origin only, and exist in the desktop table only.
#[test]
fn tauri_grants_the_download_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    // The general file plugins are not granted to anyone: the webview has no
    // path-taking file access, only these five name-taking commands.
    for command in [
        "plugin:fs|write_file",
        "plugin:fs|read_file",
        "plugin:fs|remove",
        "plugin:opener|open_path",
        "plugin:opener|reveal_item_in_dir",
        "plugin:opener|open_url",
    ] {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_none(),
            "{command} is granted"
        );
    }
    for command in DOWNLOAD_COMMANDS {
        assert!(authority
            .resolve_access(command, "main", "main", &local)
            .is_some());
        for url in [
            "https://evil.example/",
            "https://oort-team.up.railway.app/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
        assert!(desktop.iter().any(|c| c == command));
    }
}

/// ADR-0190 D3-c 증보 2026-10-01: the one git write lives in `start_folder.rs`
/// alone. No other source names `worktree`, and in that file the only git
/// subcommands are the reads and `worktree add` — not one of the others.
#[test]
fn the_only_git_write_is_worktree_add_in_start_folder() {
    for (name, src) in crate_sources() {
        if name == "start_folder.rs" || name == "shell_contract.rs" || name == "git_read.rs" {
            continue;
        }
        let production = src.split("#[cfg(test)]\nmod tests").next().unwrap_or("");
        let hit = production
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .any(|l| l.contains("\"worktree\"") && l.contains("\"add\""));
        assert!(!hit, "{name} names a worktree write");
    }
    let src = crate_sources()
        .into_iter()
        .find(|(n, _)| n == "start_folder.rs")
        .unwrap()
        .1;
    let production = src.split("#[cfg(test)]\nmod tests").next().unwrap();
    for banned in [
        "\"fetch\"",
        "\"checkout\"",
        "\"commit\"",
        "\"reset\"",
        "\"gc\"",
        "\"push\"",
        "\"pull\"",
        "\"clone\"",
        "\"branch\"",
        "\"remove\"",
        "\"prune\"",
        "\"clean\"",
        "\"stash\"",
        "\"rebase\"",
        "\"merge\"",
        "\"restore\"",
        "\"switch\"",
    ] {
        assert!(
            !production.contains(banned),
            "start_folder.rs mentions {banned}"
        );
    }
    // Never a shell string.
    // The one program started is the absolute git path (`-c` here is git's own
    // config flag in `GIT_PREFIX`, not a shell's).
    let spawns: Vec<&str> = production.matches("Command::new(").collect();
    assert_eq!(spawns.len(), 1, "start_folder.rs starts one program");
    assert!(production.contains("Command::new(git)"));
    for banned in ["\"sh\"", "\"bash\"", "\"zsh\""] {
        let hits = production
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .filter(|l| l.contains(banned))
            .count();
        assert_eq!(hits, 0, "start_folder.rs runs a shell: {banned}");
    }
}

const WORK_HOST_COMMANDS: [&str; 10] = [
    "work_host_status",
    "work_host_register",
    "work_host_start",
    "work_host_stop",
    "work_host_forget",
    "work_host_set_remote_profile",
    "work_host_prepare_remote_profile",
    "work_host_share",
    "work_host_sync_tools",
    "work_host_panes",
];
const WORK_HOST_PERMISSIONS: [&str; 10] = [
    "allow-work-host-status",
    "allow-work-host-register",
    "allow-work-host-start",
    "allow-work-host-stop",
    "allow-work-host-forget",
    "allow-work-host-set-remote-profile",
    "allow-work-host-prepare-remote-profile",
    "allow-work-host-share",
    "allow-work-host-sync-tools",
    "allow-work-host-panes",
];

/// Tauri's resolver: the work host commands (ADR-0188 D2, #2778) answer the
/// main webview's bundled origin only. A page loaded from the network — the
/// team server's own origin included — must never register this Mac as a
/// host or read its registration.
#[test]
fn tauri_grants_the_work_host_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in WORK_HOST_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in [
            "https://evil.example/",
            "https://oort-team.up.railway.app/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    for command in WORK_HOST_COMMANDS {
        assert!(desktop.iter().any(|c| c == command), "{command}");
    }
}

const DEVICE_KEY_COMMANDS: [&str; 9] = [
    "device_key_status",
    "device_key_create",
    "device_key_bind_root",
    "device_key_sign_control",
    "device_key_sign_endorse",
    "device_key_sign_revoke",
    "device_key_deliver_revocation",
    "device_key_sign_rebind",
    "device_key_reset_signature_requirement",
];
const DEVICE_KEY_PERMISSIONS: [&str; 9] = [
    "allow-device-key-status",
    "allow-device-key-create",
    "allow-device-key-bind-root",
    "allow-device-key-sign-control",
    "allow-device-key-sign-endorse",
    "allow-device-key-sign-revoke",
    "allow-device-key-deliver-revocation",
    "allow-device-key-sign-rebind",
    "allow-device-key-reset-signature-requirement",
];

/// Tauri's resolver: the device key (ADR-0146 개정 R2-E5, #3025) answers the
/// main webview's bundled origin only. A page from the network — the team
/// server's origin included — must never reach the signing key, and a child
/// webview must not either.
#[test]
fn tauri_grants_the_device_key_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in DEVICE_KEY_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in [
            "https://evil.example/",
            "https://oort-team.up.railway.app/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    for command in DEVICE_KEY_COMMANDS {
        assert!(desktop.iter().any(|c| c == command), "{command}");
    }
}

const AGENT_PORT_COMMANDS: [&str; 5] = [
    "agent_port_device",
    "agent_port_connect",
    "agent_port_replace_credential",
    "agent_port_disconnect",
    "agent_port_retire_legacy",
];
const AGENT_PORT_PERMISSIONS: [&str; 5] = [
    "allow-agent-port-device",
    "allow-agent-port-connect",
    "allow-agent-port-replace-credential",
    "allow-agent-port-disconnect",
    "allow-agent-port-retire-legacy",
];

/// Tauri's resolver: the sign-in -> agent registration commands (#3389)
/// answer the main webview's bundled origin only. A page from the network —
/// the team server's origin included — must never reach the hand-off of the
/// connection value to the CLI, and a child webview must not either.
#[test]
fn tauri_grants_the_agent_port_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in AGENT_PORT_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in [
            "https://evil.example/",
            "https://oort-team.up.railway.app/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    for command in AGENT_PORT_COMMANDS {
        assert!(desktop.iter().any(|c| c == command), "{command}");
    }
}

const HARNESS_PROFILE_COMMANDS: [&str; 5] = [
    "harness_profile_list",
    "harness_profile_create",
    "harness_profile_status",
    "harness_profile_remote_status",
    "harness_profile_remove",
];
const HARNESS_PROFILE_PERMISSIONS: [&str; 5] = [
    "allow-harness-profile-list",
    "allow-harness-profile-create",
    "allow-harness-profile-status",
    "allow-harness-profile-remote-status",
    "allow-harness-profile-remove",
];

/// Tauri's resolver: the profile commands (#2878) answer the main webview's
/// bundled origin only. A page from the network — the team server's origin
/// included — must never create, probe or remove a profile folder.
#[test]
fn tauri_grants_the_profile_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in HARNESS_PROFILE_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in [
            "https://evil.example/",
            "https://oort-team.up.railway.app/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    for command in HARNESS_PROFILE_COMMANDS {
        assert!(desktop.iter().any(|c| c == command), "{command}");
    }
}

/// `tauri.conf.json` bundles the workd helper where `work_host.rs` looks for
/// it, and `cargo tauri build` builds the real one first.
#[test]
fn the_bundle_carries_the_workd_sidecar() {
    let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    // A helper bundle, not a bare `externalBin` (#3084): only a bundle can
    // carry the provisioning profile workd's keychain group needs.
    assert!(conf["bundle"].get("externalBin").is_none(), "{conf}");
    assert_eq!(
        conf["bundle"]["macOS"]["files"],
        serde_json::json!({
            "Helpers/momo-workd.app": "binaries/momo-workd.app",
            "Helpers/oort-cli.app": "binaries/oort-cli.app",
            // Texts only (#8098): the microphone prompt in seven languages and the notices of the speech engine.
            "Resources/THIRD_PARTY_DICTATION.txt": "notices/dictation.txt",
            "Resources/en.lproj/InfoPlist.strings": "lproj/en.lproj/InfoPlist.strings",
            "Resources/es-419.lproj/InfoPlist.strings": "lproj/es-419.lproj/InfoPlist.strings",
            "Resources/fr.lproj/InfoPlist.strings": "lproj/fr.lproj/InfoPlist.strings",
            "Resources/ja.lproj/InfoPlist.strings": "lproj/ja.lproj/InfoPlist.strings",
            "Resources/ko.lproj/InfoPlist.strings": "lproj/ko.lproj/InfoPlist.strings",
            "Resources/zh-Hans.lproj/InfoPlist.strings": "lproj/zh-Hans.lproj/InfoPlist.strings",
            "Resources/zh-Hant.lproj/InfoPlist.strings": "lproj/zh-Hant.lproj/InfoPlist.strings"
        })
    );
    assert_eq!(crate::work_host::SIDECAR_NAME, "momo-workd");
    assert_eq!(
        crate::work_host::helper_executable(std::path::Path::new(
            "/Applications/oort.app/Contents/MacOS/oort"
        )),
        Some(std::path::PathBuf::from(
            "/Applications/oort.app/Contents/Helpers/momo-workd.app/Contents/MacOS/momo-workd"
        ))
    );
    let before = conf["build"]["beforeBuildCommand"].as_str().unwrap();
    assert!(
        before.starts_with("sh ../../scripts/desktop/build_workd_sidecar.sh && "),
        "{before}"
    );
    assert!(std::path::Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../scripts/desktop/build_workd_sidecar.sh"
    ))
    .is_file());
}

/// `tauri.conf.json` bundles the `oort` tool where `bundled_oort.rs` looks for it, and `cargo tauri build` builds it
/// before the bundle (#8080, ADR-0190 D3-o). The path is written into people's coding-tool settings, so it is spelled
/// out here: changing it breaks every folder already attached.
#[cfg(target_os = "macos")]
#[test]
fn the_bundle_carries_the_oort_tool_at_its_promised_path() {
    use crate::bundled_oort::{path_for, EXECUTABLE, HELPER_BUNDLE};
    assert_eq!(
        path_for(std::path::Path::new(
            "/Applications/oort.app/Contents/MacOS/momo-desktop"
        )),
        Some(std::path::PathBuf::from(
            "/Applications/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort"
        ))
    );
    assert_eq!(EXECUTABLE, "oort");
    let conf: Value = serde_json::from_str(CONF).unwrap();
    assert_eq!(
        conf["bundle"]["macOS"]["files"][HELPER_BUNDLE],
        "binaries/oort-cli.app"
    );
    let before = conf["build"]["beforeBuildCommand"].as_str().unwrap();
    assert!(
        before.contains(" && sh ../../scripts/desktop/build_oort_cli_helper.sh && "),
        "{before}"
    );
    // The shell's own menu id is not one the tray acts on: the two share one event stream.
    assert!(crate::tray::parse_menu_id(crate::bundled_oort::MENU_ID).is_none());
}

/// The capability files themselves: only `pty.json` grants a PTY command, it
/// names the main window only, and no capability opens anything to remote
/// URLs. Widening any of these is RED here before it is a hole.
#[test]
fn only_the_local_terminal_capability_grants_pty_and_none_is_remote() {
    let caps = all_capabilities();
    let names: Vec<&str> = caps.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(
        names,
        [
            "agent-port.json",
            "app-icon.json",
            "app-runs.json",
            "default.json",
            "device-key.json",
            "dictation.json",
            "downloads.json",
            "fonts.json",
            "git-read.json",
            "harness-profile.json",
            "pty.json",
            "repo-attach.json",
            "work-host.json",
            "workbench-start.json"
        ],
        "new capability file: review it here"
    );
    for (name, cap) in &caps {
        assert!(cap.get("remote").is_none(), "{name} has a remote entry");
        assert_ne!(cap.get("local"), Some(&Value::Bool(false)), "{name}");
        let pty: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("pty"))
            .collect();
        let git: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("git"))
            .collect();
        if name == "git-read.json" {
            assert_eq!(git, ["allow-workbench-git-read"]);
            assert_eq!(
                permission_ids(cap).len(),
                1,
                "git-read.json grants one command"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(git.is_empty(), "{name} grants {git:?}");
        }
        let agent_port: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("agent-port"))
            .collect();
        if name == "agent-port.json" {
            assert_eq!(agent_port, AGENT_PORT_PERMISSIONS);
            assert_eq!(
                permission_ids(cap).len(),
                AGENT_PORT_PERMISSIONS.len(),
                "agent-port.json grants only the agent port commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(agent_port.is_empty(), "{name} grants {agent_port:?}");
        }
        let icon: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("app-icon"))
            .collect();
        if name == "app-icon.json" {
            assert_eq!(
                icon,
                [
                    "allow-app-icon-read",
                    "allow-app-icon-set",
                    "allow-app-icon-undo",
                    "allow-app-icon-add",
                    "allow-app-icon-made"
                ]
            );
            assert_eq!(
                permission_ids(cap).len(),
                5,
                "app-icon.json grants five commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert_eq!(cap["platforms"], serde_json::json!(["macOS"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(icon.is_empty(), "{name} grants {icon:?}");
        }
        let profile: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("harness-profile"))
            .collect();
        if name == "harness-profile.json" {
            assert_eq!(profile, HARNESS_PROFILE_PERMISSIONS);
            assert_eq!(
                permission_ids(cap).len(),
                5,
                "harness-profile.json grants five commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(profile.is_empty(), "{name} grants {profile:?}");
        }
        let host: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("work-host"))
            .collect();
        if name == "work-host.json" {
            assert_eq!(host, WORK_HOST_PERMISSIONS);
            assert_eq!(
                permission_ids(cap).len(),
                WORK_HOST_PERMISSIONS.len(),
                "work-host.json grants only the work host commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert_eq!(cap["platforms"], serde_json::json!(["macOS"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(host.is_empty(), "{name} grants {host:?}");
        }
        let device_key: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("device-key"))
            .collect();
        if name == "device-key.json" {
            assert_eq!(device_key, DEVICE_KEY_PERMISSIONS);
            assert_eq!(
                permission_ids(cap).len(),
                DEVICE_KEY_PERMISSIONS.len(),
                "device-key.json grants only the device key commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert_eq!(cap["platforms"], serde_json::json!(["macOS"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(device_key.is_empty(), "{name} grants {device_key:?}");
        }
        // The new-session start location (#2775): three commands, the main
        // webview only, and no `dialog:*` anywhere — the webview cannot open
        // the dialog plugin, only ask `workbench_folder_pick` to.
        assert!(
            !permission_ids(cap).iter().any(|p| p.starts_with("dialog:")),
            "{name} grants a dialog permission"
        );
        let start: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| WORKBENCH_START_PERMISSIONS.contains(p))
            .collect();
        if name == "workbench-start.json" {
            assert_eq!(start, WORKBENCH_START_PERMISSIONS);
            assert_eq!(
                permission_ids(cap).len(),
                WORKBENCH_START_PERMISSIONS.len(),
                "workbench-start.json grants only the three start commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(start.is_empty(), "{name} grants {start:?}");
        }
        // The download panel's commands (#4587): five, the main webview only,
        // and no general file or opener plugin permission anywhere.
        assert!(
            !grants_file_or_opener_plugin(cap),
            "{name} grants a file or opener plugin permission"
        );
        let download: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("download"))
            .collect();
        if name == "downloads.json" {
            assert_eq!(download, DOWNLOAD_PERMISSIONS);
            assert_eq!(
                permission_ids(cap).len(),
                DOWNLOAD_PERMISSIONS.len(),
                "downloads.json grants only the download commands"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(download.is_empty(), "{name} grants {download:?}");
        }
        let fonts: Vec<&str> = permission_ids(cap)
            .into_iter()
            .filter(|p| p.contains("installed-fonts"))
            .collect();
        if name == "fonts.json" {
            assert_eq!(fonts, ["allow-installed-fonts-list"]);
            assert_eq!(
                permission_ids(cap).len(),
                1,
                "fonts.json grants one command"
            );
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert_eq!(cap["platforms"], serde_json::json!(["macOS"]));
            assert!(
                cap.get("windows").is_none(),
                "a window grant covers child webviews"
            );
        } else {
            assert!(fonts.is_empty(), "{name} grants {fonts:?}");
        }
        if name == "pty.json" {
            assert_eq!(
                pty,
                [
                    "allow-pty-spawn",
                    "allow-pty-write",
                    "allow-pty-resize",
                    "allow-pty-kill",
                    "allow-pty-ack",
                    "allow-pty-in-front"
                ]
            );
        } else {
            assert!(pty.is_empty(), "{name} grants {pty:?}");
        }
    }
    let pty: Value = serde_json::from_str(PTY_CAPABILITY).unwrap();
    // The main window's own webview, not "any webview in the main window".
    assert_eq!(pty["webviews"], serde_json::json!(["main"]));
    assert!(
        pty.get("windows").is_none(),
        "a window grant covers child webviews"
    );
    assert_eq!(
        permission_ids(&pty).len(),
        PTY_COMMANDS.len(),
        "pty.json grants only the PTY"
    );
}

/// Rust source with comments removed and string/char literal contents blanked,
/// so prose and messages cannot trip the checks below and code cannot hide in
/// them. Line structure is kept.
fn code_only(src: &str) -> String {
    let b: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let blank = |c: char| if c == '\n' { '\n' } else { ' ' };
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        if c == '/' && next == Some('/') {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && next == Some('*') {
            i += 2;
            while i + 1 < b.len() && !(b[i] == '*' && b[i + 1] == '/') {
                out.push(blank(b[i]));
                i += 1;
            }
            i += 2;
        } else if (c == 'r' || (c == 'b' && next == Some('r')))
            && !b
                .get(i.wrapping_sub(1))
                .is_some_and(|p| p.is_alphanumeric() || *p == '_')
            && {
                let mut j = i + if c == 'b' { 2 } else { 1 };
                while b.get(j) == Some(&'#') {
                    j += 1;
                }
                b.get(j) == Some(&'"')
            }
        {
            // Raw string: r"..", r#".."#, br#".."#
            i += if c == 'b' { 2 } else { 1 };
            let mut hashes = 0;
            while b[i] == '#' {
                hashes += 1;
                i += 1;
            }
            i += 1; // opening quote
            out.push('"');
            loop {
                if i >= b.len() {
                    break;
                }
                if b[i] == '"' && (0..hashes).all(|k| b.get(i + 1 + k) == Some(&'#')) {
                    i += 1 + hashes;
                    break;
                }
                out.push(blank(b[i]));
                i += 1;
            }
            out.push('"');
        } else if c == '"' {
            out.push('"');
            i += 1;
            while i < b.len() && b[i] != '"' {
                if b[i] == '\\' {
                    out.push(' ');
                    i += 1;
                }
                if i < b.len() {
                    out.push(blank(b[i]));
                    i += 1;
                }
            }
            out.push('"');
            i += 1;
        } else if c == '\'' && next == Some('\\') {
            // '\n', '\'', '\\', '\u{..}'
            i += 2;
            while i < b.len() && b[i] != '\'' {
                i += 1;
            }
            i += 1;
            out.push_str("' '");
        } else if c == '\'' && b.get(i + 2) == Some(&'\'') {
            i += 3;
            out.push_str("' '");
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

/// The contents of every string literal (plain and raw), comments skipped,
/// one per line.
fn string_contents(src: &str) -> String {
    let b: Vec<char> = src.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        if c == '/' && next == Some('/') {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && next == Some('*') {
            i += 2;
            while i + 1 < b.len() && !(b[i] == '*' && b[i + 1] == '/') {
                i += 1;
            }
            i += 2;
        } else if (c == 'r' || (c == 'b' && next == Some('r')))
            && !b
                .get(i.wrapping_sub(1))
                .is_some_and(|p| p.is_alphanumeric() || *p == '_')
            && {
                let mut j = i + if c == 'b' { 2 } else { 1 };
                while b.get(j) == Some(&'#') {
                    j += 1;
                }
                b.get(j) == Some(&'"')
            }
        {
            i += if c == 'b' { 2 } else { 1 };
            let mut hashes = 0;
            while b[i] == '#' {
                hashes += 1;
                i += 1;
            }
            i += 1;
            while i < b.len() {
                if b[i] == '"' && (0..hashes).all(|k| b.get(i + 1 + k) == Some(&'#')) {
                    i += 1 + hashes;
                    break;
                }
                out.push(b[i]);
                i += 1;
            }
            out.push('\n');
        } else if c == '"' {
            i += 1;
            while i < b.len() && b[i] != '"' {
                if b[i] == '\\' {
                    out.push(b[i]);
                    i += 1;
                }
                if i < b.len() {
                    out.push(b[i]);
                    i += 1;
                }
            }
            out.push('\n');
            i += 1;
        } else if c == '\'' && next == Some('\\') {
            i += 2;
            while i < b.len() && b[i] != '\'' {
                i += 1;
            }
            i += 1;
        } else if c == '\'' && b.get(i + 2) == Some(&'\'') {
            i += 3;
        } else {
            i += 1;
        }
    }
    out
}

fn idents(code: &str) -> Vec<&str> {
    code.split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|t| !t.is_empty())
        .collect()
}

/// Every `.rs` under `src/`, recursively, relative path → source.
fn crate_sources() -> Vec<(String, String)> {
    fn walk(dir: &std::path::Path, root: &std::path::Path, out: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, root, out);
            } else if path.extension().is_some_and(|x| x == "rs") {
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                out.push((rel, std::fs::read_to_string(&path).unwrap()));
            }
        }
    }
    let root = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out.sort();
    out
}

/// An identifier that names the PTY module or anything it exports.
/// Every API that registers script to run in a webview at page load (tauri
/// 2.11 webview/window builders and plugin builder, wry 0.55). Such script
/// runs with the bundled (local) origin, so it would pass the PTY capability
/// just like `eval` (#2824 re-review Medium).
const INIT_SCRIPT_APIS: &[&str] = &[
    "initialization_script",
    "initialization_script_for_all_frames",
    "append_invoke_initialization_script",
    "with_initialization_script",
    "with_initialization_script_for_main_only",
    "js_init_script",
    "js_init_script_on_all_frames",
];

fn is_pty_ident(token: &str) -> bool {
    token == "pty"
        || token.starts_with("pty_")
        || token.starts_with("Pty")
        || token == "portable_pty"
        || [
            "SpawnRequest",
            "SpawnPlan",
            "HostFacts",
            "Program",
            "plan_spawn",
            "build_command",
            "native_pty_system",
            "CommandBuilder",
        ]
        .contains(&token)
}

/// ADR-0190 D1: only commands open, write or resize a PTY. ADR-0250 D9 also
/// gives personal panes a closure bound to ending just their own session.
/// No other module gets the manager or a choice of process.
///
/// * Across the whole crate (`src/**`, recursively), identifiers that name the
///   module or its items — `pty`, `pty_*`, `Pty*`, `portable_pty`, the spawn
///   types — appear only in `pty.rs`, in this test file, and in `lib.rs` on
///   the exact lines below. An alias (`use crate::pty as term`), a new
///   submodule, or a deep-link/discovery handler that reached the PTY would
///   have to name it somewhere else — RED.
/// * `pty.rs` itself uses no event, listener, emitter, socket or network API
///   (by identifier, so UFCS and `emit_to` count), and each of its commands is
///   `async` (a sync command runs on the main thread — #2824 review H1).
#[test]
fn nothing_but_the_command_table_reaches_the_pty() {
    const LIB_ALLOWED: &[&str] = &[
        "mod pty;",
        "pty::pty_spawn,",
        "pty::pty_write,",
        "pty::pty_resize,",
        "pty::pty_kill,",
        "pty::pty_ack,",
        "pty::pty_in_front,",
        ".manage(pty::PtyState::default())",
        "if let Some(state) = _app.try_state::<pty::PtyState>() {",
        "if let Some(state) = webview.try_state::<pty::PtyState>() {",
        // The pane-signal listener (#2776) gets the session table to hand a
        // hook's signal to its pane; `pane_signal.rs` below pins what it does.
        "let manager = app.state::<pty::PtyState>().0.clone();",
    ];
    // The pane-signal listener (#2776) may name the session table and call
    // exactly one method on it: `deliver_signal`.
    const PANE_SIGNAL_ALLOWED: &[&str] = &[
        "use crate::pty::PtyManager;",
        "fn serve_one(stream: UnixStream, manager: &PtyManager) {",
        "pub fn serve(listener: UnixListener, manager: Arc<PtyManager>) {",
    ];
    const GIT_READ_ALLOWED: &[&str] = &["state: tauri::State<'_, crate::pty::PtyState>,"];
    let sources = crate_sources();
    assert!(sources.iter().any(|(n, _)| n == "pty.rs"));
    for (name, src) in &sources {
        let code = code_only(src);
        match name.as_str() {
            "pty.rs" | "shell_contract.rs" => {}
            // The local git reads (#2855) may ask the session table for a
            // pane's folder and nothing else: exactly these lines.
            "git_read.rs" => {
                for line in code.lines() {
                    if idents(line).into_iter().any(is_pty_ident) {
                        assert!(
                            GIT_READ_ALLOWED.contains(&line.trim()),
                            "git_read.rs reaches the PTY: {}",
                            line.trim()
                        );
                    }
                }
                assert_eq!(
                    code.matches("state.0.").count(),
                    1,
                    "git_read.rs uses the session table beyond folder_of"
                );
                assert!(code.contains("state.0.folder_of(request.pane_id)"));
            }
            "pane_signal.rs" => {
                for line in code.lines() {
                    if idents(line).into_iter().any(is_pty_ident) {
                        assert!(
                            PANE_SIGNAL_ALLOWED.contains(&line.trim()),
                            "pane_signal.rs reaches the PTY: {}",
                            line.trim()
                        );
                    }
                }
                let calls: Vec<&str> = code
                    .match_indices("manager.")
                    .map(|(at, _)| code[at..].split('(').next().unwrap_or(""))
                    .collect();
                assert!(
                    calls.iter().all(|c| *c == "manager.deliver_signal"),
                    "pane_signal.rs uses the session table beyond deliver_signal: {calls:?}"
                );
            }
            "lib.rs" => {
                for line in code.lines() {
                    if idents(line).into_iter().any(is_pty_ident) {
                        assert!(
                            LIB_ALLOWED.contains(&line.trim()),
                            "lib.rs reaches the PTY: {}",
                            line.trim()
                        );
                    }
                }
            }
            _ => {
                let hits: Vec<&str> = idents(&code)
                    .into_iter()
                    .filter(|t| is_pty_ident(t))
                    .collect();
                assert!(hits.is_empty(), "{name} reaches the PTY: {hits:?}");
            }
        }
    }

    // No other module may inject script into a webview or carry a PTY
    // command name in a string: local-origin JS injected by, say, the deep
    // link handler would pass the capability (#2824 R2 N-M1).
    for (name, src) in &sources {
        if name == "pty.rs" || name == "shell_contract.rs" {
            continue;
        }
        let code = code_only(src);
        let injected: Vec<&str> = idents(&code)
            .into_iter()
            .filter(|t| {
                [
                    "eval",
                    "eval_with_callback",
                    "evaluate_script",
                    "with_webview",
                ]
                .contains(t)
                    || INIT_SCRIPT_APIS.contains(t)
            })
            .collect();
        assert!(injected.is_empty(), "{name} injects script: {injected:?}");
        let strings = string_contents(src);
        for needle in ["pty_", "__TAURI_INTERNALS__", "__TAURI_INVOKE__", "invoke("] {
            assert!(
                !strings.contains(needle),
                "{name} carries {needle:?} in a string"
            );
        }
    }

    // App exit and page (re)load end every session.
    let lib = code_only(LIB_RS);
    for arm in [
        "if let tauri::RunEvent::Exit = _event {",
        "payload.event() == tauri::webview::PageLoadEvent::Started",
    ] {
        let at = lib
            .find(arm)
            .unwrap_or_else(|| panic!("lib.rs lacks {arm}"));
        assert!(
            lib[at..]
                .lines()
                .take(5)
                .any(|l| l.trim() == "state.0.kill_all();"),
            "{arm} must kill every PTY session"
        );
    }

    let pty_src = &sources.iter().find(|(n, _)| n == "pty.rs").unwrap().1;
    let pty = code_only(
        &pty_src[..pty_src
            .find("#[cfg(test)]\nmod tests")
            .unwrap_or(pty_src.len())],
    );
    let banned = [
        "listen",
        "listen_any",
        "once",
        "once_any",
        "unlisten",
        "Listener",
        "emit",
        "emit_to",
        "emit_filter",
        "emit_str",
        "Emitter",
        "eval",
        "net",
        "TcpListener",
        "TcpStream",
        "UdpSocket",
        "UnixListener",
        "UnixStream",
        "UnixDatagram",
        "reqwest",
        "hyper",
        "on_open_url",
        "deep_link",
        "deeplink",
        "discovery",
    ];
    let used: Vec<&str> = idents(&pty)
        .into_iter()
        .filter(|t| banned.contains(t) || INIT_SCRIPT_APIS.contains(t))
        .collect();
    assert!(used.is_empty(), "pty.rs uses {used:?}");

    // Exactly the six commands leave the module. `pty_write` must be sync:
    // only sync commands run in IPC arrival order, and keystroke order is
    // the contract (#2824 R2 — async measured ~42% adjacent swaps). Every
    // other command must be async: they may block, and a sync command runs
    // on the main thread (#2824 H1).
    let lines: Vec<&str> = pty.lines().map(str::trim).collect();
    let mut commands = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if *line == "#[tauri::command]" || line.starts_with("#[tauri::command(") {
            let decl = lines[i + 1..]
                .iter()
                .find(|l| !l.starts_with("#[") && !l.is_empty())
                .unwrap();
            let (sync, rest) = match (
                decl.strip_prefix("pub async fn "),
                decl.strip_prefix("pub fn "),
            ) {
                (Some(rest), _) => (false, rest),
                (None, Some(rest)) => (true, rest),
                _ => panic!("unexpected command declaration: {decl}"),
            };
            let name = rest.split(['(', '<']).next().unwrap().to_string();
            if name == "pty_write" {
                assert!(sync, "pty_write must be sync (input order): {decl}");
                assert!(!line.contains("async"), "{line}");
            } else {
                assert!(!sync, "{name} must be async (off the main thread): {decl}");
            }
            commands.push(name);
        }
    }
    // The sync one only enqueues: no PTY I/O, no sleeping, no spawning.
    let write_body = &pty[pty.find("pub fn pty_write(").unwrap()..];
    let write_body = &write_body[..write_body.find("\n}\n").unwrap()];
    for banned in ["write_all", "sleep", "spawn", "wait", "lock()"] {
        assert!(!write_body.contains(banned), "pty_write body uses {banned}");
    }
    let enqueue = &pty[pty.find("pub fn write(&self").unwrap()..];
    let enqueue = &enqueue[..enqueue.find("\n    }\n").unwrap()];
    for banned in ["write_all", "flush", "sleep", "master", ".recv"] {
        assert!(!enqueue.contains(banned), "PtyManager::write uses {banned}");
    }
    assert_eq!(commands, PTY_COMMANDS, "pty.rs commands");
}

/// ADR-0190 D4-b 「긁지 않는다」 (#2776) and its one exception (#5579): a
/// pane's status comes from what the harness says about itself (a hook line,
/// or its own OSC 7501 report), never from what it printed.
///
/// * The hook path (`pane_signal.rs`) names no output identifier and reads
///   no PTY.
/// * In `pty.rs` the read buffer goes to `sink.output` (the page, unchanged)
///   and to `scanner.feed` (`program_status.rs`) and nowhere else. Only
///   `read_loop` calls `PtySink::report`, with `program_status::signal_for`;
///   only `deliver_signal` (the socket's path) calls `PtySink::signal`. A
///   query (#5586) is answered before `sink.output` (the order a probe
///   needs; `the_one_write_that_is_not_the_persons_is_the_fixed_7501_reply`).
/// * `program_status` is named in `pty.rs`'s production code on the exact
///   lines below and in `lib.rs` as `mod program_status;`, nowhere else.
/// * `program_status.rs` reads OSC 7501 only: its string literals are the
///   7501 introducer, the closed words it reads (`state`, `kind`, `id`,
///   `app` and their values, `app`'s being the one alias `claude-code` of the
///   harness id `claude`), the query `?` and the fixed `REPLY`, so no other
///   OSC, no `title`, no `msg`; it names no text type, decoder, I/O, socket,
///   thread, logging or hook path; and its public surface is the closed
///   enums, `REPLY`, `feed(&[u8])` and `signal_for`.
#[test]
fn pane_status_reads_output_only_through_the_7501_scanner() {
    fn production(src: &str) -> &str {
        &src[..src.find("#[cfg(test)]\nmod tests").unwrap_or(src.len())]
    }
    let sources = crate_sources();
    let source = |name: &str| {
        &sources
            .iter()
            .find(|(n, _)| n == name)
            .unwrap_or_else(|| panic!("{name}"))
            .1
    };

    let signal_code = code_only(production(source("pane_signal.rs")));
    for banned in [
        "output",
        "read_loop",
        "try_clone_reader",
        "MasterPty",
        "scrollback",
        "program_status",
    ] {
        assert!(
            !idents(&signal_code).contains(&banned),
            "pane_signal.rs names {banned}"
        );
    }

    let pty = code_only(production(source("pty.rs")));
    let read_loop = &pty[pty.find("fn read_loop(").expect("read_loop")..];
    let read_loop = &read_loop[..read_loop.find("\n}").unwrap()];
    let buf_uses = idents(read_loop)
        .into_iter()
        .filter(|t| *t == "buf")
        .count();
    assert_eq!(
        buf_uses, 4,
        "the read buffer has a use beyond page + scanner"
    );
    for line in [
        "sink.output(buf[..n].to_vec());",
        "for seen in scanner.feed(&buf[..n]) {",
        "sink.report(program_status::signal_for(report));",
    ] {
        assert!(
            read_loop.lines().any(|l| l.trim() == line),
            "read_loop lacks {line}"
        );
    }
    assert!(
        !read_loop.contains("sink.signal("),
        "read_loop makes a hook signal"
    );
    assert_eq!(
        pty.matches("sink.report(").count(),
        1,
        "one caller of PtySink::report"
    );
    let deliver = &pty[pty.find("pub fn deliver_signal(").expect("deliver_signal")..];
    let deliver = &deliver[..deliver.find("\n    }").unwrap()];
    assert_eq!(
        pty.matches("sink.signal(").count(),
        1,
        "one caller of PtySink::signal"
    );
    assert!(deliver.contains("sink.signal(signal)"));

    const PTY_STATUS_LINES: &[&str] = &[
        "use crate::program_status;",
        "(program_status::Scanner::for_harness(harness), reply)",
        "let len = program_status::REPLY.len();",
        "|| input.send(program_status::REPLY.to_vec()).is_err()",
        "mut status: Option<(program_status::Scanner, AutoReply)>,",
        "program_status::Seen::Query => reply.send(),",
        "program_status::Seen::Report(report) => reports.push(report),",
        "sink.report(program_status::signal_for(report));",
    ];
    // A shell or sign-in pane (`hooks: None`) gets no scanner and no reply; a
    // harness pane's scanner takes that harness's reports only.
    assert!(
        pty.lines()
            .any(|l| l.trim() == "let harness = plan.hooks.map(str::as_bytes);"),
        "the scanner's harness is not the plan's"
    );
    for (name, src) in &sources {
        // `pty.rs`'s own tests name `program_status::REPLY` to check bytes.
        let code = if name == "pty.rs" {
            code_only(production(src))
        } else {
            code_only(src)
        };
        let lines: Vec<&str> = code
            .lines()
            .filter(|l| idents(l).contains(&"program_status"))
            .map(str::trim)
            .collect();
        match name.as_str() {
            "program_status.rs" | "shell_contract.rs" => {}
            "pty.rs" => assert_eq!(lines, PTY_STATUS_LINES, "pty.rs names program_status"),
            "lib.rs" => assert_eq!(lines, ["mod program_status;"], "lib.rs"),
            _ => assert!(lines.is_empty(), "{name} reaches program_status: {lines:?}"),
        }
    }

    let status_src = production(source("program_status.rs"));
    let strings = string_contents(status_src);
    let mut literals: Vec<&str> = strings.lines().collect();
    literals.sort_unstable();
    let mut read_words = vec![
        "\\x1b]7501;",
        // #5586: the one query, and the fixed answer to it.
        "?",
        "\\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\\x07",
        "state",
        "kind",
        "id",
        "app",
        "claude",
        "claude-code",
        "idle",
        "working",
        "blocked",
        "done",
        "error",
        "clear",
        "permission",
        "question",
        "auth",
    ];
    read_words.sort_unstable();
    assert_eq!(
        literals, read_words,
        "program_status.rs reads beyond OSC 7501"
    );
    let status_code = code_only(status_src);
    let used: Vec<&str> = idents(&status_code)
        .into_iter()
        .filter(|t| {
            [
                "String",
                "str",
                "char",
                "from_utf8",
                "from_utf8_lossy",
                "to_string",
                "format",
                "base64",
                "decode",
                "io",
                "fs",
                "net",
                "thread",
                "process",
                "sync",
                "Mutex",
                "Arc",
                "static",
                "File",
                "Write",
                "Read",
                "UnixStream",
                "TcpStream",
                "Command",
                "Channel",
                "emit",
                "tauri",
                "serde",
                "println",
                "eprintln",
                "dbg",
                "log",
                "tracing",
                "PtyManager",
                "deliver_signal",
                "signal",
            ]
            .contains(t)
        })
        .collect();
    assert!(used.is_empty(), "program_status.rs uses {used:?}");
    let public: Vec<&str> = status_code
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with("pub "))
        .collect();
    assert_eq!(
        public,
        [
            "pub const MAX_SEQUENCE: usize = 4096;",
            "pub const REPLY: &[u8] =",
            "pub enum State {",
            "pub enum Kind {",
            "pub struct Report {",
            "pub state: State,",
            "pub kind: Option<Kind>,",
            "pub enum Seen {",
            "pub struct Scanner {",
            "pub fn for_harness(harness: &[u8]) -> Self {",
            "pub fn feed(&mut self, bytes: &[u8]) -> Vec<Seen> {",
            "pub fn signal_for(report: Report) -> Option<PaneSignal> {",
        ],
        "program_status.rs public surface"
    );
}

/// ADR-0190 증보 2026-11-09 (#5586): a PTY's input is the person's
/// (`pty_write`), with one exception, pinned here.
///
/// * Exactly two places put bytes on a session's input queue (`input.send(`):
///   `PtyManager::write` (the page's keystrokes) and `AutoReply::send`, which
///   sends `program_status::REPLY` and nothing else: no read byte, no buffer,
///   no formatting reaches it.
/// * One `AutoReply` is built, beside a harness pane's scanner, holding the
///   queue weakly; one call site sends it, the query arm of `read_loop`, and
///   it comes before the bytes are handed to the page.
/// * `REPLY` is the spec's fixed answer (`program_status.rs` tests check it
///   names exactly what the scanner reads).
#[test]
fn the_one_write_that_is_not_the_persons_is_the_fixed_7501_reply() {
    fn production(src: &str) -> &str {
        &src[..src.find("#[cfg(test)]\nmod tests").unwrap_or(src.len())]
    }
    let sources = crate_sources();
    let pty_src = &sources
        .iter()
        .find(|(n, _)| n == "pty.rs")
        .expect("pty.rs")
        .1;
    let pty = code_only(production(pty_src));

    let sends: Vec<&str> = pty
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("input.send("))
        .collect();
    assert_eq!(
        sends,
        [
            "input.send(bytes.to_vec()).map_err(|_| {",
            "|| input.send(program_status::REPLY.to_vec()).is_err()",
        ],
        "who puts bytes on a PTY's input queue"
    );
    let reply = &pty[pty.find("impl AutoReply {").expect("impl AutoReply")..];
    let reply = &reply[..reply.find("\n}").unwrap()];
    for banned in [
        "buf", "payload", "format", "concat", "extend", "push", "feed",
    ] {
        assert!(
            !idents(reply).contains(&banned),
            "AutoReply builds its bytes ({banned})"
        );
    }
    assert!(
        pty.lines()
            .any(|l| l.trim() == "input: Weak<mpsc::Sender<Vec<u8>>>,"),
        "AutoReply must hold the queue weakly"
    );
    assert_eq!(pty.matches("input: Arc::downgrade(input),").count(), 1);
    assert_eq!(
        pty.matches("AutoReply::new(").count(),
        1,
        "built once, beside the scanner"
    );
    assert!(pty
        .lines()
        .any(|l| l.trim() == "let reply = AutoReply::new(&input, &queued);"));
    assert_eq!(pty.matches("reply.send()").count(), 1, "one call site");

    let read_loop = &pty[pty.find("fn read_loop(").expect("read_loop")..];
    let read_loop = &read_loop[..read_loop.find("\n}").unwrap()];
    let at = |needle: &str| {
        read_loop
            .find(needle)
            .unwrap_or_else(|| panic!("read_loop lacks {needle}"))
    };
    assert!(
        at("program_status::Seen::Query => reply.send(),") < at("sink.output(buf[..n].to_vec());"),
        "the reply must be queued before the page sees the query"
    );
    assert_eq!(
        crate::program_status::REPLY,
        b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x07"
    );
}

#[test]
fn the_source_filter_sees_through_comments_and_strings() {
    let code = code_only(
        "let a = \"pty::x // not a comment\"; // pty in a comment\nlet b = r#\"emit_to\"#; let c = '\"'; /* TcpListener */ let d = pty;",
    );
    let ids = idents(&code);
    assert_eq!(ids.iter().filter(|t| is_pty_ident(t)).count(), 1, "{code}");
    assert!(
        !ids.contains(&"emit_to") && !ids.contains(&"TcpListener"),
        "{code}"
    );
    assert!(ids.contains(&"d"), "{code}");
    let strings = string_contents(
        "// \"pty_spawn\" in a comment\nlet a = \"x\"; let b = r#\"invoke('pty_spawn')\"#; let c = '\"';",
    );
    assert!(strings.contains("invoke('pty_spawn')"), "{strings}");
    assert_eq!(strings.matches("pty_").count(), 1, "{strings}");
}

// ---------------------------------------------------------------------------
// Installed font family names (#6603, 시안 8 C9 ④)
// ---------------------------------------------------------------------------

/// Tauri's resolver: `installed_fonts_list` answers the main webview's bundled
/// origin only — not a remote page loaded into the main window, not another
/// window, not a child/embedded webview.
#[test]
fn tauri_grants_installed_fonts_list_to_the_local_main_webview_only() {
    let manifest = quoted_list(BUILD_RS, "const APP_COMMANDS");
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .expect("desktop handler table");
    let command = "installed_fonts_list";
    assert!(
        manifest.iter().any(|c| c == command),
        "{command} not in build.rs APP_COMMANDS"
    );
    assert!(desktop.iter().any(|c| c == command), "{command} desktop");

    let fonts_cap: Value = serde_json::from_str(include_str!("../capabilities/fonts.json"))
        .expect("capabilities/fonts.json");
    assert_eq!(
        fonts_cap.get("webviews"),
        Some(&serde_json::json!(["main"]))
    );
    assert_eq!(fonts_cap.get("windows"), None);
    assert_eq!(
        fonts_cap.get("platforms"),
        Some(&serde_json::json!(["macOS"]))
    );
    assert_eq!(fonts_cap.get("remote"), None);
    assert_eq!(
        fonts_cap.get("permissions"),
        Some(&serde_json::json!(["allow-installed-fonts-list"]))
    );

    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    assert!(
        authority
            .resolve_access(command, "main", "main", &local)
            .is_some(),
        "{command} local main webview"
    );
    for url in [
        "https://evil.example/",
        "https://oort-team.up.railway.app/",
        "http://127.0.0.1:8080/",
    ] {
        let remote = tauri::ipc::Origin::Remote {
            url: url.parse().unwrap(),
        };
        assert!(
            authority
                .resolve_access(command, "main", "main", &remote)
                .is_none(),
            "{command} from {url}"
        );
    }
    assert!(authority
        .resolve_access(command, "other", "other", &local)
        .is_none());
    assert!(authority
        .resolve_access(command, "main", "embedded", &local)
        .is_none());
}

/// Zero paths outside the webview invoke handler can call `installed_fonts_list`:
/// the module is private in `lib.rs`, `main.rs` has zero references, and no other
/// shell module calls into it.
#[test]
fn installed_fonts_list_has_zero_callers_outside_the_webview_command_table() {
    let lib = code_only(LIB_RS);
    assert!(
        lib.contains("mod installed_fonts;"),
        "installed_fonts module missing in lib.rs"
    );
    assert!(
        !lib.contains("pub mod installed_fonts"),
        "installed_fonts must stay private to the crate"
    );
    assert_eq!(
        lib.matches("installed_fonts_list").count(),
        1,
        "installed_fonts_list may appear only in generate_handler!"
    );

    const MAIN_RS: &str = include_str!("main.rs");
    assert!(
        !code_only(MAIN_RS).contains("installed_fonts"),
        "main.rs must not expose a CLI path to installed_fonts"
    );

    for (name, src) in crate_sources() {
        if matches!(
            name.as_str(),
            "installed_fonts.rs" | "lib.rs" | "shell_contract.rs"
        ) {
            continue;
        }
        let code = code_only(&src);
        assert!(
            !code.contains("installed_fonts"),
            "{name} calls installed_fonts outside the webview command table"
        );
    }
}

// ---------------------------------------------------------------------------
// Writing by voice (#8098, ADR-0232 증보 2)
// ---------------------------------------------------------------------------

/// Start, finish, cancel and status, for the main webview's bundled origin only, and no fifth command.
#[test]
fn tauri_grants_four_dictation_commands_to_the_local_main_webview_only() {
    let commands = [
        "dictation_start",
        "dictation_finish",
        "dictation_cancel",
        "dictation_status",
    ];
    let named: Vec<_> = quoted_list(BUILD_RS, "const APP_COMMANDS")
        .into_iter()
        .filter(|c| c.starts_with("dictation"))
        .collect();
    assert_eq!(named, commands);
    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .expect("desktop handler table");
    let handled: Vec<_> = desktop
        .iter()
        .filter(|c| c.starts_with("dictation"))
        .collect();
    assert_eq!(handled, commands.iter().collect::<Vec<_>>());

    let cap: Value = serde_json::from_str(include_str!("../capabilities/dictation.json"))
        .expect("capabilities/dictation.json");
    assert_eq!(cap.get("webviews"), Some(&serde_json::json!(["main"])));
    assert_eq!(cap.get("platforms"), Some(&serde_json::json!(["macOS"])));
    assert_eq!((cap.get("windows"), cap.get("remote")), (None, None));
    assert!(
        !CAPABILITY.contains("dictation"),
        "default.json must not carry it"
    );

    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    let remote = tauri::ipc::Origin::Remote {
        url: "https://evil.example/".parse().unwrap(),
    };
    for command in commands {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command}"
        );
        assert!(
            authority
                .resolve_access(command, "main", "main", &remote)
                .is_none(),
            "{command}"
        );
        assert!(
            authority
                .resolve_access(command, "other", "other", &local)
                .is_none(),
            "{command}"
        );
        assert!(
            authority
                .resolve_access(command, "main", "embedded", &local)
                .is_none(),
            "{command}"
        );
    }
}

// ---------------------------------------------------------------------------
// How often the app is used and goes down (#8174, ADR-0238)
// ---------------------------------------------------------------------------

const APP_RUNS_COMMANDS: [&str; 8] = [
    "app_runs_switch",
    "app_runs_set_on",
    "app_runs_open_server",
    "app_runs_forget_server",
    "app_runs_drop_unsent",
    "app_runs_unsent",
    "app_runs_seal",
    "app_runs_keep_pending",
];

/// Tauri's resolver: the counts and their switch answer the main webview's bundled origin only. A page from the
/// network (the team server's own origin included) must neither read them nor turn them off.
#[test]
fn tauri_grants_the_app_run_commands_to_the_local_main_webview_only() {
    let cap: Value = serde_json::from_str(include_str!("../capabilities/app-runs.json"))
        .expect("capabilities/app-runs.json");
    let permissions = APP_RUNS_COMMANDS.map(|c| format!("allow-{}", c.replace('_', "-")));
    assert_eq!(cap.get("webviews"), Some(&serde_json::json!(["main"])));
    assert_eq!(cap.get("windows"), None);
    assert_eq!(cap.get("platforms"), Some(&serde_json::json!(["macOS"])));
    assert_eq!(cap.get("remote"), None);
    assert_eq!(cap["permissions"], serde_json::json!(permissions));
    for (name, other) in all_capabilities() {
        assert!(
            name == "app-runs.json"
                || !permission_ids(&other)
                    .iter()
                    .any(|p| p.contains("app-runs")),
            "{name} grants the counts as well"
        );
    }

    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in APP_RUNS_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main webview"
        );
        for url in [
            "https://evil.example/",
            "https://team.example.com/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }
}

/// The rules of a use are tested in `app_runs.rs`; no test there can see whether the app calls them. Each of these four
/// lines missing leaves every other test green and the count wrong: no mark before the window, no uses, a dead page that
/// stays dead, or every quit and update counted as going down. The end comes before the terminals and the work host are
/// stopped: that takes time, and a restart hands the count to a process that is already starting.
#[test]
fn the_count_of_uses_hears_the_start_the_window_the_page_and_the_end() {
    let lib = code_only(LIB_RS);
    let at = |line: &str| {
        assert_eq!(lib.matches(line).count(), 1, "lib.rs: `{line}`");
        lib.find(line).unwrap()
    };
    let start = at("app_runs::start(_app.handle());");
    assert!(at(".build(context())") < start && start < at(".run(|_app, _event| {"));
    at(".on_window_event(app_runs::on_window_event)");
    at("builder.on_web_content_process_terminate(app_runs::on_page_lost);");
    let finish = at("app_runs::finish(_app);");
    let exit = at("if let tauri::RunEvent::Exit = _event {");
    assert!(exit < finish);
    for slow in ["state.0.kill_all();", "host.stop_now();"] {
        let slow = exit + lib[exit..].find(slow).expect(slow);
        assert!(finish < slow, "the use ends after something slow");
    }

    // The hook client and the header helpers end inside `main.rs` and never open a window: they are not uses.
    let main = code_only(include_str!("main.rs"));
    assert!(!main.contains("app_runs"));
}

/// What a test of `app_runs.rs` cannot see, because the mock runtime loads no page and a test build does not count. Each of
/// these wrong leaves every test there green: a clock that stops while the Mac sleeps, development builds in the numbers,
/// no `crashed` at all, or a dead page that stays dead.
#[test]
fn the_count_of_uses_runs_on_the_right_clock_and_build_and_brings_a_dead_page_back() {
    let source = include_str!("app_runs.rs");
    let source = source.split("#[cfg(test)]\nmod tests {").next().unwrap();
    let code = code_only(source)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for line in [
        "unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC_RAW, &mut at) };",
        "fn is_counted_build() -> bool { !cfg!(debug_assertions) || (cfg!(feature = \" \") && std::env::var_os(\" \").is_some()) }",
        "let counts = cfg!(target_os = \" \") && is_counted_build() && is_countable(&version) && is_countable(&build);",
        "if counts { let ledger = Ledger::new(data.join(\" \"), version, build); mark_panics(&ledger); count(app, ledger); } }",
        "if *in_front && state.reloads().was_stopped() { if let Some(page) = window.app_handle().get_webview_window(\" \") { let _ = page.reload(); } } }",
        "if !state.reloads().again(ran()) { return; } } let _ = webview.reload(); }",
    ] {
        assert_eq!(code.matches(line).count(), 1, "app_runs.rs: `{line}`");
    }
}

const REPO_ATTACH_COMMANDS: [&str; 10] = [
    "repo_attach_list",
    "repo_attach_prepare",
    "repo_attach_hold",
    "repo_attach_run",
    "repo_attach_detach",
    "repo_attach_stop",
    "repo_attach_forget",
    "repo_attach_codex_placed",
    "repo_attach_leftovers",
    "repo_attach_ended",
];

/// ADR-0190 D3-q 3 (#8080): the attaching commands are open to the local main webview on macOS and to nothing else.
#[test]
fn tauri_grants_the_repo_attach_commands_to_the_local_main_webview_only() {
    let mut context = crate::context();
    let authority = context.runtime_authority_mut();
    let local = tauri::ipc::Origin::Local;
    for command in REPO_ATTACH_COMMANDS {
        assert!(
            authority
                .resolve_access(command, "main", "main", &local)
                .is_some(),
            "{command} local main"
        );
        for url in [
            "https://evil.example/",
            "https://oort-team.up.railway.app/",
            "http://127.0.0.1:8080/",
        ] {
            let remote = tauri::ipc::Origin::Remote {
                url: url.parse().unwrap(),
            };
            assert!(
                authority
                    .resolve_access(command, "main", "main", &remote)
                    .is_none(),
                "{command} from {url}"
            );
        }
        assert!(authority
            .resolve_access(command, "other", "other", &local)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "embedded", &local)
            .is_none());
    }

    let blocks = handler_blocks(LIB_RS);
    let desktop = blocks
        .iter()
        .find(|b| b.contains(&"updater_check".to_string()))
        .unwrap();
    let registered: Vec<&str> = desktop
        .iter()
        .map(String::as_str)
        .filter(|command| command.starts_with("repo_attach"))
        .collect();
    assert_eq!(registered, REPO_ATTACH_COMMANDS);
    // Nothing on this Mac compiles the other desktops' stand-in.
    let stand_in = include_str!("repo_attach_unsupported.rs");
    for command in REPO_ATTACH_COMMANDS {
        assert!(stand_in.contains(&format!("pub async fn {command}()")));
    }

    let granted =
        REPO_ATTACH_COMMANDS.map(|command| format!("allow-{}", command.replace('_', "-")));
    for (name, cap) in all_capabilities() {
        let ids = permission_ids(&cap);
        if name == "repo-attach.json" {
            assert_eq!(ids, granted);
            assert_eq!(cap["webviews"], serde_json::json!(["main"]));
            assert_eq!(cap["platforms"], serde_json::json!(["macOS"]));
            assert!(cap.get("windows").is_none());
            assert!(cap.get("remote").is_none());
        } else {
            assert!(!ids.iter().any(|id| id.contains("repo-attach")), "{name}");
        }
    }
}

/// A source without its own tests.
fn production(src: &str) -> &str {
    src.split("#[cfg(test)]\nmod tests").next().unwrap_or(src)
}

/// ADR-0190 D3-q 2 (#8080): in the shell only the page's command calls lead to the attaching module. The app's start, a
/// deep link, the menu bar, a server event and the terminal do not name it; `lib.rs` does on these lines.
#[test]
fn nothing_in_the_shell_attaches_a_repository_by_itself() {
    let mut allowed = REPO_ATTACH_COMMANDS
        .map(|command| format!("repo_attach::{command},"))
        .to_vec();
    allowed.extend(
        [
            "mod repo_attach;",
            "mod repo_attach;",
            ".manage(repo_attach::RepoAttach::default())",
            "if let Some(desk) = webview.try_state::<repo_attach::RepoAttach>() {",
            "if let Some(desk) = _app.try_state::<repo_attach::RepoAttach>() {",
            // Moves old values out of the way, and runs nothing (its test: `d3q_11`).
            "repo_attach::retire_me_values(&home);",
        ]
        .map(String::from),
    );
    allowed.sort();
    for (name, src) in crate_sources() {
        if name.starts_with("repo_attach") || name == "shell_contract.rs" {
            continue;
        }
        let code = code_only(&src);
        let mut lines: Vec<String> = code
            .lines()
            .map(str::trim)
            .filter(|line| {
                idents(line)
                    .iter()
                    .any(|word| word.starts_with("repo_attach") || *word == "RepoAttach")
            })
            .map(String::from)
            .collect();
        lines.sort();
        if name == "lib.rs" {
            assert_eq!(lines, allowed);
            // The page loads again, and the app ends: the values go.
            assert_eq!(code.matches("desk.").count(), 2);
            assert_eq!(code.matches("desk.forget();").count(), 2);
        } else {
            assert_eq!(lines, [""; 0], "{name}");
        }
    }
}

/// ADR-0190 D3-q 5 (#8080): the pane that attaches is no terminal. That nothing outside `pty.rs` names a PTY is
/// `nothing_but_the_command_table_reaches_the_pty`; this is the other half: one program is started in one place, without a
/// shell, and the only thing ever written to it is the value.
#[test]
fn the_attaching_module_is_no_terminal() {
    let src = include_str!("repo_attach/mod.rs");
    let code = code_only(src);
    assert_eq!(code.matches("Command::new(").count(), 1);
    assert_eq!(code.matches(".spawn()").count(), 1);
    assert_eq!(
        code.matches("Stdio::piped()").count(),
        2,
        "C1's input, the list's output"
    );
    assert_eq!(
        code.matches(".write_all(").count(),
        2,
        "the value, and the notes"
    );
    assert!(src.contains(r#"stdin.write_all(format!("{value}\n").as_bytes())"#));
    assert!(code.contains(".stderr(Stdio::null())"));
    assert!(code.contains("program.is_absolute()"));
    let strings = string_contents(src);
    // No shell, and no credential of a tool (D3-k 9; the other files a tool reads are looked for in every source).
    for never in ["sh -c", "/bin/sh", "/bin/zsh", "/bin/bash", "auth.json"] {
        assert!(!strings.contains(never), "{never}");
    }
    // And nothing it hears is logged.
    for log in [
        "println!",
        "eprintln!",
        "print!",
        "dbg!",
        "log::",
        "tracing",
    ] {
        assert!(!code.contains(log), "{log}");
    }
}

/// ADR-0190 D3-q 13 (D3-k 9, #7459) and 11 (#8080): the shell never touches a coding tool's settings file, the words of
/// D3-j's command are gone, and a tool that still has its entry gets an answer before the app starts.
#[test]
fn no_settings_file_of_a_coding_tool_and_no_header_helper() {
    for (name, src) in crate_sources() {
        if name == "shell_contract.rs" || name.ends_with("tests.rs") {
            continue;
        }
        let strings = string_contents(production(&src));
        for never in [
            // 13
            ".claude.json",
            ".mcp.json",
            ".claude/",
            ".codex/",
            "config.toml",
            ".grok/",
            ".gemini/",
            "mcp_config.json",
            // 11
            "mcp/me",
            "MCP_ASSIST",
            // What a connection may do is the page's and the server's to say (D3-k 10).
            "dev:identity",
            "dev:channels:",
            "dev:messages:",
            "dev:inbox:",
            "dev:search",
            "dev:reactions:",
            "dev:dms:",
            "dev:read-state:",
            "dev:members:",
            "dev:work:",
        ] {
            assert!(!strings.contains(never), "{name} names {never}");
        }
        // The one `add-json` left is the agents' own (D3-h).
        let adds = strings.lines().filter(|line| *line == "add-json").count();
        assert_eq!(adds, usize::from(name == "agent_port.rs"), "{name}");
    }

    let main = code_only(include_str!("main.rs"));
    let at = |code: &str| {
        assert_eq!(main.matches(code).count(), 1, "{code}");
        main.find(code).unwrap()
    };
    let me = at("if let Some(line) = momo_desktop_lib::agent_port::retired_me_helper(&args) {");
    let app = at("momo_desktop_lib::run()");
    let answer = &main[me..app];
    assert!(answer.contains("std::process::exit(0);"));
    let args = |args: &[&str]| args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
    let helper = |given: &[&str]| crate::agent_port::retired_me_helper(&args(given));
    assert_eq!(
        helper(&["me", "11111111-2222-4333-8444-555555555555"]),
        Some("{}")
    );
    assert_eq!(helper(&["me"]), Some("{}"));
    assert_eq!(helper(&["me", "anything", "else"]), Some("{}"));
    // The app itself is started without a word, or with an invite link.
    assert_eq!(helper(&[]), None);
    assert_eq!(helper(&["oort://join?server=x&code=me"]), None);
}
