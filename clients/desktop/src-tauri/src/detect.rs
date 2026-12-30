// Passive local-agent detection (T-5 / #1655, E4·E5).
//
// The desktop shell can see files and process names; the webview cannot, and
// must not be handed a generic "does this path exist" oracle. This module is
// therefore an ALLOWLIST: the signatures live here as literals, the command
// returns one observation per signature, and anything not on the list is
// invisible. Product copy (the invite sentence, the prefilled name) lives in
// `packages/momo-core/src/features/hostedAgents/detect.ts` under the same ids.
//
// Signatures are passive by contract (packet §0-2):
//   - app bundle path
//   - bundle identifier inside an Info.plist we already opened
//   - running process *name* (`ps -axc`), or for a row decided by its bundle id
//     (`by_id_only`, #8092) the path of the running executable, so that a
//     namesake does not count
// Driving the other app, or probing its debug ports, is not representable
// here. Adding either would have to pass a source test that forbids those
// strings.
//
// What is installed stays on this Mac: the webview gets an id and two booleans
// per row, and nothing here logs, stores, emits or sends.
//
// The one exception to "never drive another app" is two lines, and they do
// not live in this module (ADR-0190 D3-a, #2813): `harness_status.rs` runs
// `claude auth status` and `codex login status` by absolute path, with fixed
// arguments, output discarded, and reports the exit code as one of three
// values. The official sign-in commands (ADR-0190 D3-f, #2816) are the
// other: `pty.rs` `LOGIN_COMMANDS`, three fixed rows the person starts from
// the sign-in dialog, run in a terminal the person can open and never read by
// the app. Running any other program — an installer, another app's debug
// interface — is still not representable, here or there. The
// harness ids (`claude`, `codex`) sit next to `grok` in momo-core `detect.ts`
// under `LOCAL_HARNESS_IDS`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
use std::fs;
#[cfg(target_os = "macos")]
use std::process::Command;

use serde::Serialize;

/// Keep in lockstep with `HOSTED_AGENT_SIGNATURES` in momo-core `detect.ts`.
const SIGNATURES: &[Signature] = &[
    Signature {
        id: "muse",
        bundle_paths: &[],
        bundle_ids: &["com.meta.endo"],
        process_names: &["Muse"],
        by_id_only: true,
    },
    // dots live in the ChatGPT app. The older app (`com.openai.chat`) has none.
    Signature {
        id: "dots",
        bundle_paths: &[],
        bundle_ids: &["com.openai.codex"],
        process_names: &["ChatGPT"],
        by_id_only: true,
    },
    Signature {
        id: "grok",
        bundle_paths: &["/Applications/Grok Bot.app"],
        bundle_ids: &["com.anysphere.sand"],
        process_names: &["Grok Bot"],
        by_id_only: false,
    },
];

struct Signature {
    id: &'static str,
    bundle_paths: &'static [&'static str],
    bundle_ids: &'static [&'static str],
    process_names: &'static [&'static str],
    /// The app's own `CFBundleIdentifier` decides, for "installed" and for
    /// "running". Both ChatGPT apps are called `ChatGPT.app` and both run as
    /// `ChatGPT`, so a path or a name alone would answer for the wrong one.
    by_id_only: bool,
}

/// One allowlisted id, observed. Never carries product copy or a secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedAgentProbe {
    pub id: String,
    pub bundle_present: bool,
    pub process_running: bool,
}

#[derive(Default)]
pub struct ObservationIndex {
    pub paths: HashSet<PathBuf>,
    pub bundle_ids: HashSet<String>,
    pub process_names: HashSet<String>,
    /// Bundles whose own identifier is one of the `by_id_only` ids, with that id.
    pub identified: Vec<(String, PathBuf)>,
    /// Paths of the executables running now.
    pub executables: HashSet<PathBuf>,
}

impl ObservationIndex {
    fn identified_bundles<'a>(
        &'a self,
        signature: &'a Signature,
    ) -> impl Iterator<Item = &'a Path> + 'a {
        self.identified
            .iter()
            .filter(|(id, _)| signature.bundle_ids.contains(&id.as_str()))
            .map(|(_, bundle)| bundle.as_path())
    }

    fn bundle_present(&self, signature: &Signature) -> bool {
        if signature.by_id_only {
            return self.identified_bundles(signature).next().is_some();
        }
        signature
            .bundle_paths
            .iter()
            .any(|path| self.paths.contains(Path::new(path)))
            || signature
                .bundle_ids
                .iter()
                .any(|id| self.bundle_ids.contains(*id))
    }

    fn process_running(&self, signature: &Signature) -> bool {
        if signature.by_id_only {
            return self.identified_bundles(signature).any(|bundle| {
                let programs = bundle.join("Contents/MacOS");
                signature
                    .process_names
                    .iter()
                    .any(|name| self.executables.contains(&programs.join(name)))
            });
        }
        signature
            .process_names
            .iter()
            .any(|name| self.process_names.contains(*name))
    }
}

pub fn probes_from_index(index: &ObservationIndex) -> Vec<HostedAgentProbe> {
    SIGNATURES
        .iter()
        .map(|signature| HostedAgentProbe {
            id: signature.id.to_string(),
            bundle_present: index.bundle_present(signature),
            process_running: index.process_running(signature),
        })
        .collect()
}

fn probe_hosted_agents() -> Vec<HostedAgentProbe> {
    probes_from_index(&live_index())
}

/// Best-effort. An IO failure is "not found", never an error the UI should show.
#[tauri::command]
pub async fn detect_hosted_agents() -> Vec<HostedAgentProbe> {
    tauri::async_runtime::spawn_blocking(probe_hosted_agents)
        .await
        .unwrap_or_default()
}

fn live_index() -> ObservationIndex {
    #[cfg(target_os = "macos")]
    {
        let (bundle_ids, identified) = scan_apps(&applications_dirs());
        ObservationIndex {
            paths: live_bundle_paths(),
            bundle_ids,
            process_names: ps_column("-axc").into_iter().collect(),
            identified,
            executables: ps_column("-axww").into_iter().map(PathBuf::from).collect(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        ObservationIndex::default()
    }
}

#[cfg(target_os = "macos")]
fn live_bundle_paths() -> HashSet<PathBuf> {
    SIGNATURES
        .iter()
        .flat_map(|signature| signature.bundle_paths.iter())
        .filter_map(|path| {
            let path = PathBuf::from(path);
            path.exists().then_some(path)
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn applications_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join("Applications"));
    }
    dirs
}

/// The apps directly inside `dirs`: the allowlisted ids some plist mentions, and
/// the bundles whose own identifier is a `by_id_only` id.
#[cfg(target_os = "macos")]
fn scan_apps(dirs: &[PathBuf]) -> (HashSet<String>, Vec<(String, PathBuf)>) {
    let ids = |by_id_only: bool| -> Vec<&'static str> {
        SIGNATURES
            .iter()
            .filter(|signature| signature.by_id_only == by_id_only)
            .flat_map(|signature| signature.bundle_ids.iter().copied())
            .collect()
    };
    let (mentioned, own) = (ids(false), ids(true));
    let mut found = HashSet::new();
    let mut identified = Vec::new();
    for dir in dirs {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("app") {
                continue;
            }
            let Some(bytes) = fs::read(path.join("Contents/Info.plist")).ok() else {
                continue;
            };
            for id in &mentioned {
                if plist_contains_bundle_id(&bytes, id) {
                    found.insert((*id).to_string());
                }
            }
            if let Some(id) = own_bundle_id(&bytes) {
                if own.contains(&id.as_str()) {
                    identified.push((id, path));
                }
            }
        }
    }
    (found, identified)
}

/// The app's own `CFBundleIdentifier`, from an XML or a binary Info.plist. An id
/// that only appears elsewhere in the file (a URL name, a helper) is not it.
#[cfg(target_os = "macos")]
fn own_bundle_id(plist: &[u8]) -> Option<String> {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::propertylist::CFPropertyList;
    use core_foundation::string::CFString;
    use core_foundation_sys::base::kCFAllocatorDefault;
    use core_foundation_sys::propertylist::{
        kCFPropertyListImmutable, CFPropertyListCreateWithData,
    };
    use std::ptr::null_mut;

    let data = CFData::from_buffer(plist);
    // SAFETY: `data` outlives the call, and both out-pointers may be null. Called
    // directly because the binding's wrapper panics when there is no error object.
    let list = unsafe {
        CFPropertyListCreateWithData(
            kCFAllocatorDefault,
            data.as_concrete_TypeRef(),
            kCFPropertyListImmutable,
            null_mut(),
            null_mut(),
        )
    };
    if list.is_null() {
        return None;
    }
    // SAFETY: a non-null list from a `Create` call is ours to release.
    let list = unsafe { CFPropertyList::wrap_under_create_rule(list) };
    let entries = list.downcast_into::<CFDictionary>()?;
    let value = entries.find(CFString::from_static_string("CFBundleIdentifier").as_CFTypeRef())?;
    // SAFETY: a value held by a live property list is a CF object; this retains it.
    let value = unsafe { CFType::wrap_under_get_rule(*value) };
    Some(value.downcast::<CFString>()?.to_string())
}

/// XML Info.plist or a binary plist that still stores the id as UTF-8 bytes.
/// We only look for allowlisted ids, so a coincidental substring in some other
/// app's plist cannot enlarge the result set past the allowlist.
fn plist_contains_bundle_id(bytes: &[u8], id: &str) -> bool {
    bytes
        .windows(id.len())
        .any(|window| window == id.as_bytes())
}

/// One line per running process: with `-axc` its name, with `-axww` the full path
/// of its executable. Never its arguments.
#[cfg(target_os = "macos")]
fn ps_column(flags: &str) -> Vec<String> {
    let output = Command::new("/bin/ps")
        .args([flags, "-o", "comm="])
        .output();
    let Ok(output) = output else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_index() -> ObservationIndex {
        ObservationIndex::default()
    }

    fn probe(index: &ObservationIndex, id: &str) -> HostedAgentProbe {
        probes_from_index(index)
            .into_iter()
            .find(|probe| probe.id == id)
            .expect("a row of the allowlist")
    }

    /// (id, installed, running) of every row, in the order of the table.
    fn seen(index: &ObservationIndex) -> Vec<(String, bool, bool)> {
        probes_from_index(index)
            .into_iter()
            .map(|probe| (probe.id, probe.bundle_present, probe.process_running))
            .collect()
    }

    fn nothing() -> Vec<(String, bool, bool)> {
        ["muse", "dots", "grok"]
            .map(|id| (id.to_string(), false, false))
            .to_vec()
    }

    /// The web client's `hostedAgentProbe.contract.test.tsx` holds the core's table
    /// against the same file, so neither side can change alone.
    #[test]
    fn the_allowlist_is_muse_dots_and_grok_bot() {
        let rows: Vec<_> = SIGNATURES
            .iter()
            .map(|row| {
                serde_json::json!({
                    "id": row.id,
                    "bundlePaths": row.bundle_paths,
                    "bundleIds": row.bundle_ids,
                    "processNames": row.process_names,
                    "byIdOnly": row.by_id_only,
                })
            })
            .collect();
        let shared: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../tests/fixtures/hosted_agents.json")).unwrap();
        assert_eq!(rows, shared);
    }

    #[test]
    fn missing_everything_is_a_negative_probe_not_an_empty_list() {
        assert_eq!(seen(&empty_index()), nothing());
    }

    #[test]
    fn grok_bot_bundle_path_or_bundle_id_or_process_is_enough() {
        let mut by_path = empty_index();
        by_path
            .paths
            .insert(PathBuf::from("/Applications/Grok Bot.app"));
        assert!(probe(&by_path, "grok").bundle_present);

        let mut by_id = empty_index();
        by_id.bundle_ids.insert("com.anysphere.sand".into());
        assert!(probe(&by_id, "grok").bundle_present);

        let mut by_proc = empty_index();
        by_proc.process_names.insert("Grok Bot".into());
        assert!(probe(&by_proc, "grok").process_running);
    }

    #[test]
    fn unknown_paths_and_ids_do_not_count() {
        let mut index = empty_index();
        index
            .paths
            .insert(PathBuf::from("/Applications/Cursor.app"));
        index.bundle_ids.insert("com.todesktop.cursor".into());
        index.process_names.insert("Cursor".into());
        assert_eq!(seen(&index), nothing());
    }

    /// Paths, names and an id some plist merely mentions: enough for Grok Bot,
    /// never for a row that its own bundle id decides.
    #[test]
    fn a_name_or_a_path_alone_is_never_muse_or_dots() {
        let mut index = empty_index();
        for app in ["Muse", "ChatGPT"] {
            let bundle = PathBuf::from(format!("/Applications/{app}.app"));
            index
                .executables
                .insert(bundle.join("Contents/MacOS").join(app));
            index.paths.insert(bundle);
            index.process_names.insert(app.into());
        }
        for id in ["com.meta.endo", "com.openai.codex"] {
            index.bundle_ids.insert(id.into());
        }
        assert_eq!(seen(&index), nothing());
    }

    #[test]
    fn running_is_the_executable_of_the_identified_app() {
        let mut index = empty_index();
        index.identified = vec![
            ("com.meta.endo".into(), "/Applications/Muse.app".into()),
            (
                "com.openai.codex".into(),
                "/Applications/ChatGPT.app".into(),
            ),
        ];
        // The older ChatGPT runs under the same name, and Muse leaves a helper.
        for path in [
            "/Applications/ChatGPT Classic.app/Contents/MacOS/ChatGPT",
            "/Applications/Muse.app/Contents/MacOS/EndoCrashpadHandler",
        ] {
            index.executables.insert(path.into());
        }
        assert!(probe(&index, "dots").bundle_present);
        assert!(!probe(&index, "dots").process_running);
        assert!(!probe(&index, "muse").process_running);

        for path in [
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            "/Applications/Muse.app/Contents/MacOS/Muse",
        ] {
            index.executables.insert(path.into());
        }
        assert!(probe(&index, "dots").process_running);
        assert!(probe(&index, "muse").process_running);
        assert!(!probe(&index, "grok").process_running);
    }

    #[test]
    fn plist_match_is_the_allowlisted_id() {
        let xml = br#"<?xml version="1.0"?>
        <plist><dict>
          <key>CFBundleIdentifier</key>
          <string>com.anysphere.sand</string>
        </dict></plist>"#;
        assert!(plist_contains_bundle_id(xml, "com.anysphere.sand"));
        assert!(!plist_contains_bundle_id(xml, "com.anysphere.cursor"));
        assert!(!plist_contains_bundle_id(
            b"\0\0binary",
            "com.anysphere.sand"
        ));
    }

    /// The scan over real folders, made in a scratch place and removed after.
    #[cfg(target_os = "macos")]
    mod scan {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        struct Mac(PathBuf);

        impl Mac {
            fn new(name: &str) -> Self {
                let root =
                    std::env::temp_dir().join(format!("detect-{name}-{}", std::process::id()));
                for dir in ["Applications", "home/Applications"] {
                    fs::create_dir_all(root.join(dir)).unwrap();
                }
                Self(root)
            }

            fn dirs(&self) -> [PathBuf; 2] {
                ["Applications", "home/Applications"].map(|dir| self.0.join(dir))
            }

            /// Writes `<app>/Contents/Info.plist` and returns its path.
            fn app(&self, app: &str, plist: &[u8]) -> PathBuf {
                let contents = self.0.join(app).join("Contents");
                fs::create_dir_all(&contents).unwrap();
                let path = contents.join("Info.plist");
                fs::write(&path, plist).unwrap();
                path
            }

            fn look(&self) -> ObservationIndex {
                let (bundle_ids, identified) = scan_apps(&self.dirs());
                ObservationIndex {
                    bundle_ids,
                    identified,
                    ..Default::default()
                }
            }

            fn installed(&self) -> Vec<String> {
                probes_from_index(&self.look())
                    .into_iter()
                    .filter(|probe| probe.bundle_present)
                    .map(|probe| probe.id)
                    .collect()
            }
        }

        impl Drop for Mac {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        fn plist(id: &str) -> Vec<u8> {
            // The other keys are where a different app can carry the same letters.
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleURLTypes</key><array><dict>
<key>CFBundleURLName</key><string>com.openai.codex</string></dict></array>
<key>Companion</key><string>com.meta.endo</string>
<key>CFBundleIdentifier</key><string>{id}</string>
</dict></plist>"#
            )
            .into_bytes()
        }

        /// The same list in the binary form, which is how Muse ships its own.
        fn binary(xml: &[u8]) -> Vec<u8> {
            use core_foundation::data::CFData;
            use core_foundation::propertylist::{
                create_data, create_with_data, kCFPropertyListBinaryFormat_v1_0,
                kCFPropertyListImmutable,
            };
            let (list, _) =
                create_with_data(CFData::from_buffer(xml), kCFPropertyListImmutable).unwrap();
            let bytes = create_data(list, kCFPropertyListBinaryFormat_v1_0)
                .unwrap()
                .bytes()
                .to_vec();
            assert!(bytes.starts_with(b"bplist00"));
            bytes
        }

        #[test]
        fn both_ids_are_found_in_xml_and_in_binary() {
            let mac = Mac::new("both");
            mac.app("Applications/Muse.app", &binary(&plist("com.meta.endo")));
            mac.app("Applications/ChatGPT.app", &plist("com.openai.codex"));
            assert_eq!(mac.installed(), ["muse", "dots"]);
        }

        #[test]
        fn the_older_chatgpt_alone_is_not_dots() {
            let mac = Mac::new("older");
            mac.app("Applications/ChatGPT.app", &plist("com.openai.chat"));
            assert_eq!(mac.installed(), [""; 0]);
        }

        #[test]
        fn a_namesake_or_a_longer_id_is_not_the_app() {
            let mac = Mac::new("namesake");
            mac.app("Applications/Muse.app", &plist("com.example.muse"));
            mac.app("Applications/ChatGPT.app", &plist("com.openai.codex.beta"));
            mac.app(
                "Applications/Codex.app",
                &binary(&plist("xcom.openai.codex")),
            );
            assert_eq!(mac.installed(), [""; 0]);
        }

        #[test]
        fn the_persons_own_applications_folder_counts() {
            let mac = Mac::new("home");
            mac.app("home/Applications/Muse.app", &plist("com.meta.endo"));
            mac.app("home/Applications/Renamed.app", &plist("com.openai.codex"));
            assert_eq!(mac.installed(), ["muse", "dots"]);
            let home = PathBuf::from(std::env::var_os("HOME").unwrap());
            assert!(applications_dirs().contains(&home.join("Applications")));
        }

        /// The older app sits beside the new one and is the one running.
        #[test]
        fn running_follows_the_copy_that_passed() {
            let mac = Mac::new("running");
            mac.app(
                "Applications/ChatGPT Classic.app",
                &plist("com.openai.chat"),
            );
            mac.app("home/Applications/ChatGPT.app", &plist("com.openai.codex"));
            let mut index = mac.look();
            let program = |app: &str| mac.0.join(app).join("Contents/MacOS/ChatGPT");
            index
                .executables
                .insert(program("Applications/ChatGPT Classic.app"));
            assert!(probe(&index, "dots").bundle_present);
            assert!(!probe(&index, "dots").process_running);
            index
                .executables
                .insert(program("home/Applications/ChatGPT.app"));
            assert!(probe(&index, "dots").process_running);
        }

        #[test]
        fn what_cannot_be_read_is_absent_and_the_rest_is_still_found() {
            let mac = Mac::new("unreadable");
            let whole = binary(&plist("com.meta.endo"));
            for (app, bytes) in [
                ("Empty", &b""[..]),
                ("Noise", &b"\0\xff not a list"[..]),
                ("Cut", &whole[..whole.len() / 2]),
                ("Words", &b"com.meta.endo"[..]),
                (
                    "Number",
                    &br#"<plist><dict><key>CFBundleIdentifier</key><integer>1</integer></dict></plist>"#[..],
                ),
            ] {
                mac.app(&format!("Applications/{app}.app"), bytes);
            }
            fs::create_dir_all(mac.0.join("Applications/Bare.app")).unwrap();
            fs::create_dir_all(mac.0.join("Applications/Folder.app/Contents/Info.plist")).unwrap();
            let locked = mac.app("Applications/Muse.app", &whole);
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            assert_eq!(mac.installed(), [""; 0]);

            mac.app("home/Applications/ChatGPT.app", &plist("com.openai.codex"));
            assert_eq!(mac.installed(), ["dots"]);

            let gone = scan_apps(&[mac.0.join("no such folder")]);
            assert!(gone.0.is_empty() && gone.1.is_empty());
        }

        /// Grok Bot is still found by its id anywhere in the plist, as before.
        #[test]
        fn grok_bot_is_found_by_id_under_another_name() {
            let mac = Mac::new("grok");
            mac.app(
                "home/Applications/Renamed.app",
                &plist("com.anysphere.sand"),
            );
            assert_eq!(mac.installed(), ["grok"]);
        }
    }

    /// This Mac, for real. Prints the ids and the two booleans only. Run by hand:
    /// `cargo test live_probe_of_the_three_apps -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the apps and processes of this Mac"]
    fn live_probe_of_the_three_apps() {
        for (id, installed, running) in seen(&live_index()) {
            println!("{id}: installed={installed} running={running}");
        }
    }

    /// The webview gets an id and two booleans: no path, no bundle id, no name.
    #[test]
    fn the_wire_is_three_fields() {
        let mut index = empty_index();
        index.identified = vec![("com.meta.endo".into(), "/Users/someone/Muse.app".into())];
        let wire = serde_json::to_value(probes_from_index(&index)).unwrap();
        assert_eq!(
            wire,
            serde_json::json!([
                { "id": "muse", "bundlePresent": true, "processRunning": false },
                { "id": "dots", "bundlePresent": false, "processRunning": false },
                { "id": "grok", "bundlePresent": false, "processRunning": false },
            ])
        );
    }

    fn production() -> &'static str {
        include_str!("detect.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("production source")
    }

    #[test]
    fn source_has_no_cdp_or_port_scan() {
        let port = format!("{}{}", "92", "22");
        for needle in [
            port.as_str(),
            "chrome-debugging",
            "/json/version",
            "localhost:",
        ] {
            assert!(
                !production().contains(needle),
                "passive detector must not mention {needle}"
            );
        }
    }

    /// It only looks (one program, `ps`), takes nothing from the webview, and what
    /// it saw goes back to the caller and nowhere else (#8092).
    #[test]
    fn source_only_looks_and_tells_no_one_else() {
        let code: String = production()
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(code.matches("Command::new(").count(), 1);
        assert!(code.contains("Command::new(\"/bin/ps\")"));
        assert!(code.contains("pub async fn detect_hosted_agents() -> Vec<HostedAgentProbe> {"));
        for needle in [
            "print!",
            "println!",
            "dbg!",
            "log::",
            "tracing",
            "emit",
            "http",
            "Stream",
            "Socket",
            "write",
            "File::",
            "NSWorkspace",
            "tauri::AppHandle",
            "crate::",
        ] {
            assert!(!code.contains(needle), "detect.rs must not use {needle}");
        }

        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
        for entry in std::fs::read_dir(dir).expect("src dir") {
            let path = entry.expect("src entry").path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !name.ends_with(".rs") || name == "detect.rs" {
                continue;
            }
            let src = std::fs::read_to_string(&path).expect("read source");
            // `lib.rs` registers the command; nothing else in the shell reads it.
            let registered = usize::from(name == "lib.rs");
            assert_eq!(
                src.matches("detect_hosted_agents").count(),
                registered,
                "{name}"
            );
            assert_eq!(src.matches("detect::").count(), registered, "{name}");
        }
    }
}
