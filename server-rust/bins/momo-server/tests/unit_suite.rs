//! #6355 — Bundled non-database integration tests for `momo-server`.
//!
//! Each submodule is an independent test suite with no external `--test` / path
//! coupling (security pack, quarantine, `claims.yaml`, scripts, workflows, or
//! doc file paths) and no conflicting process-global state. Grouping them under
//! one integration test binary cuts per-change link work and target disk usage
//! while keeping every test function's name, attributes, and body unchanged.
//!
//! #6863 — Submodules under `tests/unit_suite/` are discovered automatically by
//! `build.rs` and included below so adding a new test file requires editing no
//! shared module list.

include!(concat!(env!("OUT_DIR"), "/unit_suite_mods.rs"));

mod unit_suite_discovery_guards {
    use super::GENERATED_UNIT_SUITE_MODULES;
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::Path;

    const GENERATED_MODS_SOURCE: &str =
        include_str!(concat!(env!("OUT_DIR"), "/unit_suite_mods.rs"));

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum DiskEntry {
        File(String),
        Dir(String),
    }

    fn parse_emitted_mod_names(generated_source: &str) -> BTreeSet<String> {
        generated_source
            .lines()
            .filter_map(|line| {
                let trimmed = line.trim();
                let rest = trimmed.strip_prefix("mod ")?;
                let name = rest.strip_suffix(';')?;
                (!name.is_empty()).then(|| name.to_string())
            })
            .collect()
    }

    fn verify_entries_against_registered(
        entries: &[DiskEntry],
        registered: &BTreeSet<String>,
    ) -> Result<(), Vec<String>> {
        let mut errors = Vec::new();
        let mut on_disk = BTreeSet::new();

        for entry in entries {
            match entry {
                DiskEntry::Dir(name) => {
                    errors.push(format!(
                        "unexpected subdirectory in tests/unit_suite (not compiled into unit_suite): {name}"
                    ));
                }
                DiskEntry::File(name) => {
                    if name == ".DS_Store" {
                        continue;
                    }
                    let Some(stem) = name.strip_suffix(".rs") else {
                        errors.push(format!(
                            "non-.rs file in tests/unit_suite is not compiled into unit_suite: {name}"
                        ));
                        continue;
                    };
                    on_disk.insert(stem.to_string());
                }
            }
        }

        if on_disk.is_empty() {
            errors.push("tests/unit_suite contains no .rs modules".to_string());
        }

        for missing in on_disk.difference(registered) {
            errors.push(format!(
                "tests/unit_suite/{missing}.rs exists on disk but is missing from unit_suite"
            ));
        }

        for stale in registered.difference(&on_disk) {
            errors.push(format!(
                "module `{stale}` is registered in unit_suite but tests/unit_suite/{stale}.rs does not exist"
            ));
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors)
        }
    }

    #[test]
    fn every_file_in_unit_suite_dir_is_registered_in_generated_modules() {
        let suite_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("unit_suite");

        let mut disk_entries = Vec::new();
        for entry in fs::read_dir(&suite_dir)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", suite_dir.display()))
        {
            let entry = entry.expect("read_dir entry");
            let name = entry
                .file_name()
                .into_string()
                .expect("UTF-8 filename in tests/unit_suite");
            let metadata = fs::metadata(entry.path()).expect("metadata for tests/unit_suite entry");
            if metadata.is_dir() {
                disk_entries.push(DiskEntry::Dir(name));
            } else {
                disk_entries.push(DiskEntry::File(name));
            }
        }

        let generated_const: BTreeSet<String> = GENERATED_UNIT_SUITE_MODULES
            .iter()
            .map(|name| (*name).to_string())
            .collect();
        assert_eq!(
            generated_const.len(),
            GENERATED_UNIT_SUITE_MODULES.len(),
            "GENERATED_UNIT_SUITE_MODULES must not contain duplicates"
        );

        let emitted_mods = parse_emitted_mod_names(GENERATED_MODS_SOURCE);
        assert_eq!(
            emitted_mods, generated_const,
            "emitted `mod <name>;` items and GENERATED_UNIT_SUITE_MODULES must match exactly"
        );

        verify_entries_against_registered(&disk_entries, &emitted_mods).unwrap_or_else(|errs| {
            panic!(
                "tests/unit_suite directory and generated unit_suite modules diverged:\n{}",
                errs.join("\n")
            )
        });
    }

    #[test]
    fn unregistered_or_non_rs_file_in_directory_fails_the_guard() {
        let registered: BTreeSet<String> = ["alpha_gate", "beta_contract"]
            .into_iter()
            .map(str::to_string)
            .collect();

        // Positive control: every `.rs` file on disk is registered (`.DS_Store` ignored).
        let matching = vec![
            DiskEntry::File(".DS_Store".to_string()),
            DiskEntry::File("alpha_gate.rs".to_string()),
            DiskEntry::File("beta_contract.rs".to_string()),
        ];
        assert!(
            verify_entries_against_registered(&matching, &registered).is_ok(),
            "matching disk entries must pass the guard"
        );

        // Negative control 1: a `.rs` file sits in `tests/unit_suite/` without being compiled.
        let with_unregistered_rs = vec![
            DiskEntry::File("alpha_gate.rs".to_string()),
            DiskEntry::File("beta_contract.rs".to_string()),
            DiskEntry::File("orphan_suite.rs".to_string()),
        ];
        let err = verify_entries_against_registered(&with_unregistered_rs, &registered)
            .expect_err("unregistered .rs file must fail the guard");
        assert!(
            err.iter().any(|msg| msg.contains("orphan_suite.rs")),
            "expected error naming orphan_suite.rs, got: {err:?}"
        );

        // Negative control 2: a non-`.rs` file sits in `tests/unit_suite/`.
        let with_non_rs = vec![
            DiskEntry::File("alpha_gate.rs".to_string()),
            DiskEntry::File("beta_contract.rs".to_string()),
            DiskEntry::File("stray_notes.txt".to_string()),
        ];
        let err = verify_entries_against_registered(&with_non_rs, &registered)
            .expect_err("non-.rs file must fail the guard");
        assert!(
            err.iter().any(|msg| msg.contains("stray_notes.txt")),
            "expected error naming stray_notes.txt, got: {err:?}"
        );

        // Negative control 3: a subdirectory sits in `tests/unit_suite/`.
        let with_subdir = vec![
            DiskEntry::File("alpha_gate.rs".to_string()),
            DiskEntry::File("beta_contract.rs".to_string()),
            DiskEntry::Dir("nested".to_string()),
        ];
        let err = verify_entries_against_registered(&with_subdir, &registered)
            .expect_err("subdirectory must fail the guard");
        assert!(
            err.iter().any(|msg| msg.contains("nested")),
            "expected error naming nested subdirectory, got: {err:?}"
        );
    }
}
