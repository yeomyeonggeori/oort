fn main() {
    // Channel artifacts are the only builds allowed to talk to the updater
    // manifest (#1281). `cargo tauri build` locally (release, unsigned) still
    // reports `tauri.conf.json`'s baseline version (`0.1.0-next.1`), which the
    // live manifest always outranks — so a local release would otherwise offer
    // to replace newer HEAD with the last published bundle. The publish script
    // is the only path that sets this.
    println!("cargo:rerun-if-env-changed=MOMO_CHANNEL_BUILD");
    println!("cargo:rustc-check-cfg=cfg(momo_channel_build)");
    if std::env::var("MOMO_CHANNEL_BUILD").ok().as_deref() == Some("1") {
        println!("cargo:rustc-cfg=momo_channel_build");
    }
    // Assisted Claude Code personal MCP install (#7459, ADR-0190 D3-j):
    // compile-time default OFF until live tools/call 401 + /v1/mcp/me verification.
    // Mirrors `clients/web/src/lib/env.ts` (`VITE_MOMO_CLAUDE_MCP_ASSIST`).
    println!("cargo:rerun-if-env-changed=VITE_MOMO_CLAUDE_MCP_ASSIST");
    println!("cargo:rustc-check-cfg=cfg(momo_claude_mcp_assist)");
    if matches!(
        std::env::var("VITE_MOMO_CLAUDE_MCP_ASSIST")
            .ok()
            .as_deref()
            .map(str::trim),
        Some("1" | "true")
    ) {
        println!("cargo:rustc-cfg=momo_claude_mcp_assist");
    }
    // Declaring the app's commands turns on Tauri's ACL for app commands
    // (#2772): from here on a command runs only if a capability grants it to
    // the calling window and origin. Every existing command is granted to the
    // main window in `capabilities/default.json`; the PTY commands are granted
    // only in `capabilities/pty.json` (local origin, the main webview, no
    // remote URLs). `shell_contract.rs` checks this list against `lib.rs`'s
    // handler table, so a new command that is not listed here fails a test
    // instead of failing at runtime.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("failed to run tauri-build");
}

/// Every `#[tauri::command]` registered in `src/lib.rs`, desktop and mobile.
const APP_COMMANDS: &[&str] = &[
    "locale_preference_read",
    "locale_preference_write",
    "locale_menu_set",
    "deep_link_take_pending",
    "discovery_start",
    "discovery_stop",
    "notification_permission",
    "notification_request_permission",
    "notification_show",
    // A banner whose click is reported (#5059): whether this shell can, and the show that
    // answers `clickable | plain | refused`. Desktop only; granted to the main window in
    // capabilities/default.json. The click itself is the `momo:notification-click` event,
    // which needs no grant (`core:default` carries `core:event:allow-listen`).
    "notification_click_supported",
    "notification_show_clickable",
    // 시스템 설정 › 알림 at this app (#2684): the way back after 허용 안 함. Zero arguments,
    // desktop only; granted to the main window in capabilities/default.json.
    "notification_settings_open",
    // Dock badge = the web side's needs-me count (#3339). Desktop only;
    // granted to the main window in capabilities/default.json.
    "dock_badge_set",
    // The menu-bar icon and its menu (#5193): the web side's Dock number, running work and the menu's
    // words in one status. Desktop only; granted to the main window in capabilities/default.json.
    // A pick in the menu is the `momo:tray-action` event, which needs no grant.
    "tray_status_set",
    // Window glass (AP-3 #4190): blur-behind layer and the app's native appearance.
    // Desktop only; granted to the main window in capabilities/default.json.
    "window_vibrancy_set",
    "app_theme_set",
    // Installed font family names on this Mac (#6603): zero arguments, family names
    // only (no paths, no bytes). Granted only by capabilities/fonts.json.
    "installed_fonts_list",
    // The app icon on this Mac (#8158): one of the six the app carries, by name, or one made here, by id. Granted
    // only by capabilities/app-icon.json.
    "app_icon_read",
    "app_icon_set",
    "app_icon_undo",
    "app_icon_add",
    "app_icon_made",
    // How often the app is used and goes down (#8174, ADR-0238): the switch, which server is open, and the counts
    // that wait to be sent. Granted only by capabilities/app-runs.json.
    "app_runs_switch",
    "app_runs_set_on",
    "app_runs_open_server",
    "app_runs_forget_server",
    "app_runs_drop_unsent",
    "app_runs_unsent",
    "app_runs_seal",
    "app_runs_keep_pending",
    "keychain_available",
    // Desktop: the webview's handle for the stored token (#3106).
    "keychain_refresh_token_handle",
    "keychain_store_refresh_token",
    "keychain_clear_refresh_token",
    // Desktop: which account slots hold a token, for the start-up sweep (ADR-0227 D3).
    "keychain_slot_states",
    // A window close waits for a refresh rotation in flight (#3098).
    "session_rotation_begin",
    "session_rotation_end",
    // The shell's own rotation and logout revocation (#3106).
    "session_refresh_attempt",
    "session_revoke",
    "open_external_url",
    "open_pdf_attachment",
    // Downloads folder (#4587): save one attachment, probe / reveal / open what
    // was saved, open the folder. Desktop only. Granted only by
    // capabilities/downloads.json.
    "download_save",
    "download_probe",
    "download_reveal",
    "download_open",
    "download_folder_open",
    "detect_hosted_agents",
    // Local harness detection (#2813): no arguments, exit codes only.
    "detect_local_harnesses",
    // AI 연결 Phase 1 (#2814): bring Terminal.app forward. No arguments.
    "open_terminal_app",
    "app_version",
    "updater_check",
    "updater_install",
    "updater_relaunch",
    // Local terminal lane (ADR-0190 D1). Granted only by capabilities/pty.json.
    "pty_spawn",
    "pty_write",
    "pty_resize",
    "pty_kill",
    "pty_ack",
    // Local git reads (ADR-0190 D3-c, #2855). Granted only by
    // capabilities/git-read.json.
    "workbench_git_read",
    // Where a new session starts (ADR-0190 D3-c 증보 2026-10-01, #2775).
    // Granted only by capabilities/workbench-start.json.
    "workbench_folder_pick",
    "workbench_folder_inspect",
    "workbench_worktree_create",
    // Sign-in -> agent registration (#3389, ADR-0190 D3-h). Granted only by
    // capabilities/agent-port.json.
    "agent_port_device",
    "agent_port_connect",
    "agent_port_replace_credential",
    "agent_port_disconnect",
    // One-time cleanup of what the old app registered (#3567, ADR-0198 증보 1 D2 4).
    "agent_port_retire_legacy",
    // Assisted Claude Code personal MCP install (#7459, ADR-0190 D3-j / D3-k).
    // Granted only by capabilities/dev-mcp-install.json (local main, macOS only).
    "dev_mcp_install_preview",
    "dev_mcp_install_prepare",
    "dev_mcp_install_stage_credential",
    "dev_mcp_install_clear_staged",
    "dev_mcp_install_execute",
    "dev_mcp_install_status",
    "dev_mcp_install_disconnect",
    // Account profile folders (ADR-0191 D1, ADR-0190 D3-f, #2878). Granted
    // only by capabilities/harness-profile.json.
    "harness_profile_list",
    "harness_profile_create",
    "harness_profile_status",
    // The same probe against this Mac's 「원격 작업」 account folder (#3157).
    "harness_profile_remote_status",
    "harness_profile_remove",
    // This Mac as a work host (ADR-0188 D2, #2778). Granted only by
    // capabilities/work-host.json.
    "work_host_status",
    "work_host_register",
    "work_host_start",
    "work_host_stop",
    "work_host_forget",
    // This Mac's 「원격 작업」 account (#3033 workd op, #3157). Granted only by
    // capabilities/work-host.json.
    "work_host_set_remote_profile",
    "work_host_prepare_remote_profile",
    // 「채널에 공유」(#2867): the webview hands workd one S1 body; workd signs and
    // sends the share PATCH as this host. Granted only by capabilities/work-host.json.
    "work_host_share",
    // 「다시 맞추기」(#7704): re-scan the closed adapter table on PATH, rewrite
    // workd.json's tools, and restart workd. Granted only by capabilities/work-host.json.
    "work_host_sync_tools",
    // This Mac's human device key (ADR-0146 개정 R2-E5, #3025). Granted only
    // by capabilities/device-key.json.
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

// The momo-workd helper bundle (`binaries/momo-workd.app`, #3084) is read only
// by the bundler (`bundle.macOS.files`), never by tauri-build, so `cargo test`
// and `clippy` need no placeholder. `scripts/desktop/build_workd_sidecar.sh`
// builds it first on `cargo tauri build` (beforeBuildCommand).
