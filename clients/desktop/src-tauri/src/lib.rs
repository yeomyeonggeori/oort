// momo desktop shell (ADR-0133). Wraps the exact clients/web bundle — no forked
// UI. The shell's job is the part a webview cannot do: the four native
// integrations of ADR-0133 §2 B-group (MOMO-603).
//
//   deep link     momo://join arrives from the OS -> `momo:deep-link` event
//   discovery     _momo._tcp browse               -> `momo:discovery` event
//   notification  mentions/approvals              -> commands (+ a banner click -> `momo:notification-click`, macOS, #5059)
//   menu bar      icon + menu, built here          -> one command `tray_status_set` (+ a pick -> `momo:tray-action`, macOS, #5193)
//   main window   the red button puts it away, the app stays in the menu bar; the Dock icon, the menu,
//                 a clicked banner and an invite link bring it back (`main_window.rs`, #5196)
//   keychain      refresh token at rest           -> commands
//   session       the refresh rotation + its proof -> commands (#3106; the
//                 webview gets the access token and a handle, never the token)
//   updater       self-replace the app bundle     -> commands + progress event
//   detect        local hosted-agent signatures   -> command (T-5; passive only)
//   harnesses     claude/codex installed + login  -> command (#2813; exit code only)
//   git reads     a pane's repo/branch/diff numbers -> command (#2855; 8 fixed reads)
//   pane signals  harness hooks -> app-only Unix socket -> the pane's channel (#2776)
//   work host     this Mac as a work host (momo-workd sidecar) -> commands (#2778)
//   device key    Secure Enclave P-256 signing key, the R2 root (#3025)
//   app icon      the icon worn while the app runs, chosen on this Mac -> commands (#8158)
//   app runs      how often the app is used and goes down, counts of a day -> commands (#8174)
//   dictation     speech into text on this Mac; the page gets text only -> commands + a channel (#8098)
//   oort CLI      the tool the app carries; a menu item links it into ~/.local/bin (#8080, no command)
//   repo attach   a repository to a project: four fixed commands, on a press only -> commands (#8080)
//
// Everything above is exposed to the web bundle as plain app commands and two
// events; the contract is documented in `clients/desktop/README.md` and consumed
// through `clients/web/src/lib/tauri.ts`. No product decision lives in Rust —
// what to prefill, when to notify and how a discovered server is offered are all
// the web layer's calls.

// Sign-in -> agent registration, the app's part (#3389 AIH-5, ADR-0190 D3-h /
// D3-i): two fixed CLI commands, the connection value kept in the app's own
// store and handed to the CLI by a header helper, never in argv or a log.
// Reachable only through the four `agent_port_*` commands, which only
// `capabilities/agent-port.json` grants; `main.rs` also runs the helper.
#[cfg(desktop)]
pub mod agent_port;
// The app icon chosen on this Mac, and the Dock's picture after an update (#8158, ADR-0240 D5). Reachable only
// through the five `app_icon_*` commands, which only `capabilities/app-icon.json` grants.
#[cfg(desktop)]
mod app_icon;
#[cfg(desktop)]
mod app_icon_made;
// How often this Mac app is used and how often it goes down (#8174, ADR-0238 D2): counts of a day, in one file.
// Reachable only through the eight `app_runs_*` commands, which only `capabilities/app-runs.json` grants.
#[cfg(desktop)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod app_runs;
// The `oort` command-line tool in the app bundle (#8080, ADR-0190 D3-o): its one path, when the app refuses to use it,
// and 「명령줄 도구 설치」. No command of its own: nothing here is reachable from the webview.
#[cfg(target_os = "macos")]
mod bundled_oort;
mod deeplink;
#[cfg(desktop)]
mod detect;
// Writing by voice (#8098, ADR-0232 증보 2): the app hears and recognises, the page gets text. Reachable only through
// the four `dictation_*` commands, which only `capabilities/dictation.json` grants.
#[cfg(target_os = "macos")]
mod dictation;
#[cfg(all(desktop, not(target_os = "macos")))]
#[path = "dictation_unsupported.rs"]
mod dictation;
mod discovery;
// Eight fixed, read-only git commands in a pane's folder (ADR-0190 D3-c,
// #2855). Parsed here; only fields reach the webview.
#[cfg(desktop)]
mod git_read;
// Where harness CLIs live on this Mac (ADR-0190 D3), shared by every caller
// that resolves `claude`/`codex` to an absolute path.
#[cfg(desktop)]
mod harness_path;
// Account profile folders (#2878, ADR-0191 D1, ADR-0190 D3-f): the one
// harness+label → folder mapping, and the guarded removal after the official
// sign-out. Reachable only through the four `harness_profile_*` commands,
// which only `capabilities/harness-profile.json` grants.
#[cfg(desktop)]
mod harness_profile;
// The removal gate's structured "signed out?" check (ADR-0190 D3-d, #2878):
// `claude auth status --json` / `codex app-server` account/read, one field each.
#[cfg(desktop)]
mod profile_signout;
// `claude auth status` / `codex login status`, exit code only (#2813,
// ADR-0190 D3-a). The only harness commands the shell runs on its own.
#[cfg(desktop)]
mod harness_status;
mod keychain;
#[cfg(desktop)]
mod locale;
mod notification;
// A banner click reported to the web layer (#5059): the shell keeps the banner's handle and emits
// `momo:notification-click` on a click. macOS only; elsewhere `notification_show_clickable`
// shows a plain banner and the web layer keeps its focus approximation.
#[cfg(target_os = "macos")]
mod notification_click;
// The OS's own notification decision (#2684): read and requested through
// `UNUserNotificationCenter` inside an app bundle, so a denial is no longer reported as
// `granted`. macOS only; elsewhere the plugin's answer stands.
#[cfg(target_os = "macos")]
mod notification_auth;
// Attaching a repository to a project (#8080, ADR-0190 D3-l to D3-q): four fixed commands and one read, run when the person
// presses a button. Reachable only through the `repo_attach_*` commands, which only `capabilities/repo-attach.json` grants.
#[cfg(target_os = "macos")]
mod repo_attach;
#[cfg(all(desktop, not(target_os = "macos")))]
#[path = "repo_attach_unsupported.rs"]
mod repo_attach;
// The shell's own refresh rotation with the refresh-key proof (#3106,
// ADR-0146 D-7 증보 #3079): the webview asks for a rotation and gets the
// access token and a handle, never the refresh token.
#[cfg(desktop)]
mod session_refresh;
// A close that ENDS the app waits (bounded) for a refresh rotation in flight, so the
// rotated token reaches the keychain (#3098). Whether a close ends the app is `main_window`'s call.
#[cfg(desktop)]
mod rotation_hold;
// The main window's way back and way out (#5195 · #5196): what the red button does (put the window
// away while the menu-bar icon keeps the app, otherwise end the app as before), and every way the window
// comes back. The one place that decides a close.
#[cfg(desktop)]
mod main_window;
// Harness hook signals for pane status dots (#2776, ADR-0190 D4-b): an
// app-only Unix socket, a token per pane, a closed event table.
#[cfg(desktop)]
pub mod pane_signal;
// Handing a URL to the platform browser needs a platform browser, and the
// updater replaces an application bundle, which is not a thing that exists on
// iOS/Android — both are desktop-only and so are these modules.
#[cfg(desktop)]
mod opener;
// Scrollbars that show only while scrolling and take no room (#8119).
#[cfg(target_os = "macos")]
mod overlay_scrollbars;
// Opening a PDF attachment in the OS viewer (#2701): the same "hand it to the
// platform" shape as `opener`, for bytes the webview cannot show itself.
#[cfg(desktop)]
mod pdf_viewer;
// Saving an attachment into the Downloads folder and showing / opening / probing
// what is there (#4587): the same "hand it to the platform" shape, for the files
// the top-right download panel lists. Reachable only through the five
// `download_*` commands, which only `capabilities/downloads.json` grants.
#[cfg(desktop)]
mod downloads;
// Local terminal lane (ADR-0190 D1·D2, #2772): the app process opens the PTY,
// the webview draws it. Reachable only through the five `pty_*` commands,
// which only `capabilities/pty.json` grants.
#[cfg(desktop)]
mod pty;
// Program status reports (#5579, ADR-0190 D4-b): the one reader of PTY output,
// and it reads OSC 7501 only. Fed by `pty.rs`'s reader; nothing else calls it.
#[cfg(desktop)]
mod program_status;
// Where a new session starts (ADR-0190 D3-c 증보 2026-10-01, #2775): the
// folder rule, the native folder picker and the one git write (a new
// worktree). Reachable only through three `workbench_*` commands, which only
// `capabilities/workbench-start.json` grants.
#[cfg(desktop)]
mod start_folder;
// What the capability and window config owe the web bundle's drag regions and
// file drops (#2671). Tests only.
#[cfg(test)]
mod shell_contract;
// AI 연결 Phase 1 (#2814): brings Terminal.app forward. No arguments.
#[cfg(desktop)]
mod terminal_app;
#[cfg(desktop)]
mod updater;
// The menu-bar icon and its menu (#5193): drawn here from one narrow command, `tray_status_set`.
// macOS only; the other desktops validate the status and draw nothing. Granted to the `main`
// window by `capabilities/default.json`, which also denies tauri's own JS tray API.
#[cfg(desktop)]
mod tray;
// 「유리 배경」의 셸 쪽(AP-3 #4190, ADR-0189 증보 3 D6): 창 뒤 블러(`window_vibrancy_set`)와 앱
// 네이티브 appearance(`app_theme_set`). macOS가 아니면 둘 다 `Ok(())`다. 데스크탑 표에만 있다.
#[cfg(desktop)]
mod window_vibrancy;
// Installed font family names on this Mac (#6603, 시안 8 C9 ④): zero-argument
// CoreText family-name list (no paths, no file bytes). Private module, granted
// only by `capabilities/fonts.json` to the local `main` webview.
#[cfg(desktop)]
mod installed_fonts;
// This Mac as a work host (ADR-0188 D2 · R1, #2778): the `momo-workd` sidecar,
// its registration and its user-only control socket. Reachable only through
// the five `work_host_*` commands, which only `capabilities/work-host.json`
// grants.
#[cfg(target_os = "macos")]
mod work_host;
// Windows/Linux desktop: same command names, each answering
// `unsupported_platform` (no sidecar, no code-signature check there).
#[cfg(all(desktop, not(target_os = "macos")))]
#[path = "work_host_unsupported.rs"]
mod work_host;
// This Mac's human device key (ADR-0146 개정 2026-09-28 D-3·D-6·D-7, #3025):
// a Secure Enclave P-256 key, the three signed statements built in Rust, a
// native confirmation before each signature, and the root pin on workd.
// Reachable only through the eight `device_key_*` commands, which only
// `capabilities/device-key.json` grants.
#[cfg(target_os = "macos")]
mod device_key;
#[cfg(all(desktop, not(target_os = "macos")))]
#[path = "device_key_unsupported.rs"]
mod device_key;

use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;

/// The version this build reports, e.g. `0.1.0-next.1`.
///
/// Comes from `tauri.conf.json > version` unless the publish script overrode it
/// with `--config`. The updater compares that same string against the manifest,
/// so what a tester reads on screen and what decides "is there a new build"
/// cannot disagree — except a local release still shows the committed baseline
/// and does not check the channel (#1281). A bug report that names a version is
/// worth several that say "the latest one".
#[tauri::command]
fn app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

/// The compiled app context: config, embedded assets and the resolved
/// capability ACL. One function so the tests can ask Tauri's own resolver
/// what this build allows (`shell_contract.rs`) — the macro may only expand
/// once per crate.
fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

pub fn run() {
    // Before anything touches AppKit (#8119).
    #[cfg(target_os = "macos")]
    overlay_scrollbars::prefer_overlay_scrollbars();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init());

    // e2e spike (#6285): the WebDriver server exists only in a build made with `--features e2e`, and
    // even then only in a process started with TAURI_WEBDRIVER_PORT set to a port. The plugin's own
    // `init()` binds its default port (4445) when the variable is missing (measured, v1.5.1: its docs
    // say otherwise), so `init_with_port` is called only when the variable parses.
    // A release build never carries the driver: turning the feature on in one is a compile error.
    #[cfg(all(feature = "e2e", not(debug_assertions)))]
    compile_error!("the `e2e` feature is for debug test builds only; a release build must not carry the WebDriver server");
    #[cfg(all(feature = "e2e", desktop))]
    let builder = match std::env::var("TAURI_WEBDRIVER_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        // 0 would let the OS pick a port nobody chose.
        .filter(|&port| port > 0)
    {
        Some(port) => builder.plugin(tauri_plugin_wdio_webdriver::init_with_port(port)),
        None => builder,
    };

    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Opened only by `start_folder` on the Rust side; no capability grants
        // a `dialog:*` permission to the webview.
        .plugin(tauri_plugin_dialog::init())
        .manage(updater::UpdaterState::default())
        .manage(tray::TrayState::default())
        .manage(app_icon::AppIcon::default())
        .manage(pty::PtyState::default())
        .manage(work_host::WorkHostState::default())
        .manage(device_key::DeviceKeyState::default())
        .manage(rotation_hold::RotationHold::default())
        .manage(session_refresh::SessionShell::default())
        .manage(repo_attach::RepoAttach::default())
        .manage(app_runs::AppRuns::default())
        .manage(dictation::Dictation::default())
        .on_window_event(main_window::on_window_event)
        .on_window_event(app_runs::on_window_event)
        .invoke_handler(tauri::generate_handler![
            locale::locale_preference_read,
            locale::locale_preference_write,
            locale::locale_menu_set,
            deeplink::deep_link_take_pending,
            deeplink::deep_link_take_open,
            discovery::discovery_start,
            discovery::discovery_stop,
            notification::notification_permission,
            notification::notification_request_permission,
            notification::notification_show,
            notification::notification_click_supported,
            notification::notification_show_clickable,
            notification::notification_settings_open,
            notification::dock_badge_set,
            tray::tray_status_set,
            window_vibrancy::window_vibrancy_set,
            window_vibrancy::app_theme_set,
            installed_fonts::installed_fonts_list,
            app_icon::app_icon_read,
            app_icon::app_icon_set,
            app_icon::app_icon_undo,
            app_icon::app_icon_add,
            app_icon::app_icon_made,
            app_runs::app_runs_switch,
            app_runs::app_runs_set_on,
            app_runs::app_runs_open_server,
            app_runs::app_runs_forget_server,
            app_runs::app_runs_drop_unsent,
            app_runs::app_runs_unsent,
            app_runs::app_runs_seal,
            app_runs::app_runs_keep_pending,
            dictation::dictation_start,
            dictation::dictation_finish,
            dictation::dictation_cancel,
            dictation::dictation_status,
            keychain::keychain_available,
            keychain::keychain_refresh_token_handle,
            keychain::keychain_store_refresh_token,
            keychain::keychain_clear_refresh_token,
            keychain::keychain_slot_states,
            rotation_hold::session_rotation_begin,
            rotation_hold::session_rotation_end,
            session_refresh::session_refresh_attempt,
            session_refresh::session_revoke,
            opener::open_external_url,
            pdf_viewer::open_pdf_attachment,
            downloads::download_save,
            downloads::download_probe,
            downloads::download_reveal,
            downloads::download_open,
            downloads::download_folder_open,
            detect::detect_hosted_agents,
            harness_status::detect_local_harnesses,
            terminal_app::open_terminal_app,
            app_version,
            updater::updater_check,
            updater::updater_install,
            updater::updater_relaunch,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_ack,
            pty::pty_in_front,
            git_read::workbench_git_read,
            start_folder::workbench_folder_pick,
            start_folder::workbench_folder_inspect,
            start_folder::workbench_worktree_create,
            agent_port::agent_port_device,
            agent_port::agent_port_connect,
            agent_port::agent_port_replace_credential,
            agent_port::agent_port_disconnect,
            agent_port::agent_port_retire_legacy,
            repo_attach::repo_attach_list,
            repo_attach::repo_attach_prepare,
            repo_attach::repo_attach_hold,
            repo_attach::repo_attach_run,
            repo_attach::repo_attach_detach,
            repo_attach::repo_attach_stop,
            repo_attach::repo_attach_forget,
            repo_attach::repo_attach_codex_placed,
            repo_attach::repo_attach_leftovers,
            repo_attach::repo_attach_ended,
            harness_profile::harness_profile_list,
            harness_profile::harness_profile_create,
            harness_profile::harness_profile_status,
            harness_profile::harness_profile_remote_status,
            harness_profile::harness_profile_remove,
            work_host::work_host_status,
            work_host::work_host_register,
            work_host::work_host_start,
            work_host::work_host_stop,
            work_host::work_host_forget,
            work_host::work_host_set_remote_profile,
            work_host::work_host_prepare_remote_profile,
            work_host::work_host_share,
            work_host::work_host_sync_tools,
            work_host::panes::work_host_panes,
            device_key::device_key_status,
            device_key::device_key_create,
            device_key::device_key_bind_root,
            device_key::device_key_sign_control,
            device_key::device_key_sign_endorse,
            device_key::device_key_sign_revoke,
            device_key::device_key_deliver_revocation,
            device_key::device_key_sign_rebind,
            device_key::device_key_reset_signature_requirement,
        ]);

    // The page's web process died: count it and load the page again (#8174).
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(app_runs::on_page_lost);

    // 「명령줄 도구 설치」 (#8080).
    #[cfg(target_os = "macos")]
    let builder = builder
        .manage(bundled_oort::MenuWords::default())
        .on_menu_event(|app, event| bundled_oort::on_menu_event(app, event.id().as_ref()));

    // A (re)loaded main page cannot reach the sessions the previous page
    // opened (their channels died with it), so they end here (#2824 M3).
    #[cfg(desktop)]
    let builder = builder.on_page_load(|webview, payload| {
        if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
            if let Some(state) = webview.try_state::<pty::PtyState>() {
                state.0.kill_all();
            }
            // Rotations the previous page opened can never end now (#3098).
            if let Some(hold) = webview.try_state::<rotation_hold::RotationHold>() {
                hold.reset();
            }
            // A connection value the previous page handed over does not outlive it (#8080, ADR-0190 D3-n).
            if let Some(desk) = webview.try_state::<repo_attach::RepoAttach>() {
                desk.forget();
            }
            // The page that was hearing its person is gone: the microphone closes (#8098).
            if let Some(dictation) = webview.try_state::<dictation::Dictation>() {
                dictation.hush();
            }
        }
    });

    builder
        .manage(deeplink::DeepLinkState::default())
        .manage(discovery::DiscoveryState::default())
        .setup(|app| {
            // First: the window was made a moment ago at its first-start size and is not on the screen yet.
            #[cfg(target_os = "macos")]
            main_window::remember_frame(app.handle());
            // The window, the lock screen and the input device close the microphone as they change (#8098).
            #[cfg(target_os = "macos")]
            dictation::watch(app.handle());
            // A registered host starts with the app (ADR-0188 D2, #2778).
            #[cfg(desktop)]
            work_host::start_if_registered(app.handle());
            // Connection values a test build of D3-j kept in files (#8080, ADR-0190 D3-p). Runs no command.
            #[cfg(target_os = "macos")]
            if let Ok(home) = harness_profile::current_home() {
                repo_attach::retire_me_values(&home);
            }
            // PDF copies a previous run left behind lose their removal timers
            // with that run; sweep the stale ones now (#2701 R1, review M-3).
            #[cfg(desktop)]
            if let Ok(cache) = app.path().app_cache_dir() {
                pdf_viewer::sweep_cache(&cache);
            }
            // Pane status hooks (#2776). A failed bind only means no status
            // dots beyond the process lifecycle; the terminal still works.
            #[cfg(desktop)]
            {
                let path = pane_signal::socket_path();
                match pane_signal::bind(&path) {
                    Ok(listener) => {
                        let manager = app.state::<pty::PtyState>().0.clone();
                        manager.set_hook_socket(path);
                        pane_signal::serve(listener, manager);
                    }
                    Err(e) => eprintln!("[oort] pane signal socket unavailable: {e}"),
                }
            }
            // Windows and Linux hand a deep link to a NEW process as an argv
            // entry rather than to the running one, and the scheme has to be
            // registered with the OS at runtime there. macOS registers it from
            // the bundle's Info.plist and rejects the runtime call outright.
            #[cfg(any(windows, target_os = "linux"))]
            {
                let _ = app.deep_link().register_all();
            }

            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let Some(state) = handle.try_state::<deeplink::DeepLinkState>() else {
                    return;
                };
                for url in event.urls() {
                    state.deliver(&handle, &url);
                }
            });

            // Cold start, Windows/Linux: the launch URL arrived as an argv entry
            // and the plugin recorded it while ITS setup ran, before the listener
            // above existed — so the only way to see it is to ask. On macOS this
            // is a no-op (the launch URL arrives later, as a `RunEvent::Opened`,
            // and reaches the listener), which is why it cannot double-deliver.
            // Either way `deliver` buffers until the webview announces itself:
            // clicking an invite with the app closed has to work.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let state = app.state::<deeplink::DeepLinkState>();
                let handle = app.handle();
                for url in urls {
                    state.deliver(handle, &url);
                }
            }

            Ok(())
        })
        .build(context())
        .inspect(|_app| {
            // The chosen icon goes on before any window is made (#8158).
            #[cfg(target_os = "macos")]
            app_icon::start(_app.handle());
            // Before any window is made (#8174).
            #[cfg(desktop)]
            app_runs::start(_app.handle());
        })
        .expect("error while building momo desktop shell")
        .run(|_app, _event| {
            // A click on the Dock icon while the window is put away (or minimized) brings it back (#5196).
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = _event
            {
                main_window::on_reopen(_app, has_visible_windows);
                return;
            }
            // Closing the app ends every local terminal's process group
            // (#2772). `Exit` rather than `ExitRequested`: the latter can be
            // vetoed, the former is the last event before the process ends.
            #[cfg(desktop)]
            if let tauri::RunEvent::Exit = _event {
                // First: stopping the rest takes time, and a restart hands the count to the new process (#8174).
                app_runs::finish(_app);
                if let Some(state) = _app.try_state::<pty::PtyState>() {
                    state.0.kill_all();
                    if let Some(path) = state.0.hook_socket() {
                        pane_signal::remove(path);
                    }
                }
                if let Some(dictation) = _app.try_state::<dictation::Dictation>() {
                    dictation.hush();
                }
                // The work host is the app's child in this stage (ADR-0188
                // D2): it stops with the app.
                if let Some(host) = _app.try_state::<work_host::WorkHostState>() {
                    #[cfg(target_os = "macos")]
                    host.panes.finish();
                    host.stop_now();
                }
                // So does a command that is attaching a repository (#8080).
                if let Some(desk) = _app.try_state::<repo_attach::RepoAttach>() {
                    desk.forget();
                }
            }
        });
}
