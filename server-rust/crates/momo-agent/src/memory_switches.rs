//! Operator switches for team memory read tools and off-server delivery (#7377).
//!
//! Grounded in:
//! * `docs/adr/0196-team-memory-v2.md` 증보 2026-12-02 「끄기와 복구」
//! * `docs/adr/0229-who-can-do-what.md` D2 · D3 — 「처음 값은 꺼짐」
//!
//! ## Single reader contract
//!
//! Three switches. The first two open something new and start **off**; the third
//! ([`AGENT_MEMORY_DEFAULT_ENV`], #8222) can only close something and starts **on**.
//!
//! Both `momo-server` (API) and `momo-agent-worker` call [`MemoryOperatorSwitches::from_env`]
//! so the two processes never drift on switch names, defaults, or invalid-value boot refusal.
//!
//! ## Values
//!
//! For the two that start off:
//!
//! * Unset or empty (`""`, e.g. compose `${VAR:-}`) → `Ok(false)` (**default off**).
//! * `"true"` (after trimming surrounding whitespace) → `Ok(true)`.
//! * `"false"` (after trimming surrounding whitespace) → `Ok(false)`.
//! * Anything else (including `"1"`, `"0"`, `"yes"`, `"no"`, `"on"`, `"off"`, `"TRUE"`,
//!   `"True"`, `"FALSE"`, whitespace-only `"   "`, typos, control characters like `\0`, or
//!   non-UTF-8 bytes) → `Err(MemoryOperatorSwitchError::InvalidValue { var_name })`, which
//!   refuses startup instead of silently defaulting. The error names only the environment
//!   variable, never the raw value.
//!
//! For [`AGENT_MEMORY_DEFAULT_ENV`] a value nobody can read must not open anything, and must not take
//! the server down either (ADR-0196 증보 2026-12-23 MG10): unset, empty or `true` is on; `false` and
//! everything else is off.

use std::ffi::OsString;

/// Operator switch for memory read tools (ADR-0196 증보 2026-12-02 「끄기와 복구」).
/// Default off (`false`).
pub const MEMORY_READ_TOOLS_ENV: &str = "MEMORY_READ_TOOLS_ENABLED";

/// Operator switch for off-server team memory delivery — external connections and personal
/// local machines (ADR-0196 증보 2026-12-02 불변식 4 · 「끄기와 복구」). Default off (`false`).
pub const MEMORY_OFF_SERVER_DELIVERY_ENV: &str = "MEMORY_OFF_SERVER_DELIVERY_ENABLED";

/// Operator switch for the workspace default for agent team memory (#8222, ADR-0196 증보 2026-12-23
/// MG10). Starts on: it only decides whether a default an administrator set may count. Closing it stops
/// every agent that reads by default from the next read on and leaves one-by-one grants alone. The api
/// and the worker must carry the same value.
pub const AGENT_MEMORY_DEFAULT_ENV: &str = "MOMO_AGENT_MEMORY_DEFAULT";

/// Boot-time error when a team memory operator switch carries an invalid value.
/// Names only the environment variable, never its raw value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum MemoryOperatorSwitchError {
    #[error("{var_name} must be `true`, `false`, or unset/empty")]
    InvalidValue { var_name: &'static str },
}

impl MemoryOperatorSwitchError {
    /// Environment variable name that failed validation.
    pub const fn var_name(&self) -> &'static str {
        match self {
            Self::InvalidValue { var_name } => var_name,
        }
    }
}

/// Process-level team memory operator switches shared by `momo-server` and `momo-agent-worker`.
///
/// `Default` closes all three: a caller that does not say so never opens the default (ADR-0196 MG9).
/// The first two also ship **off (`false`)** from the environment. Rollout order (ADR-0196 증보 · ADR-0229 D3):
/// topic screen (`MEMORY_TOPIC_READ_ENABLED`) → messenger map → memory read tools
/// (`MEMORY_READ_TOOLS_ENABLED`) → off-server delivery (`MEMORY_OFF_SERVER_DELIVERY_ENABLED`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MemoryOperatorSwitches {
    /// `MEMORY_READ_TOOLS_ENABLED` — default off (`false`).
    pub read_tools_enabled: bool,
    /// `MEMORY_OFF_SERVER_DELIVERY_ENABLED` — default off (`false`).
    pub off_server_delivery_enabled: bool,
    /// `MOMO_AGENT_MEMORY_DEFAULT` — on unless the operator closed it. What the SQL entries take as
    /// "may the workspace default count" (`p_default_ok`).
    pub agent_default_enabled: bool,
}

/// The reading of a switch that starts off (module docs, 「Values」). The Messenger Map's own switch is read by it too
/// (ADR-0230 증보 2026-12-30).
pub fn parse_default_off_switch(
    var_name: &'static str,
    raw: Option<OsString>,
) -> Result<bool, MemoryOperatorSwitchError> {
    let Some(os) = raw else {
        return Ok(false);
    };
    let raw = os
        .into_string()
        .map_err(|_| MemoryOperatorSwitchError::InvalidValue { var_name })?;
    if raw.is_empty() {
        return Ok(false);
    }
    match raw.trim() {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(MemoryOperatorSwitchError::InvalidValue { var_name }),
    }
}

/// Anything but unset, empty or `true` closes the switch (see the module docs).
fn parse_agent_memory_default(raw: Option<OsString>) -> bool {
    let Some(os) = raw else {
        return true;
    };
    os.to_str()
        .is_some_and(|value| value.is_empty() || value.trim() == "true")
}

impl MemoryOperatorSwitches {
    /// Read the memory operator switches from the process environment.
    ///
    /// This is the **single** environment reader called by both `momo-server` and
    /// `momo-agent-worker`. Invalid values return an error so either binary refuses to boot.
    pub fn from_env() -> Result<Self, MemoryOperatorSwitchError> {
        Self::from_lookup_os(|name| std::env::var_os(name))
    }

    /// Pure lookup form of [`Self::from_env`] for deterministic tests.
    pub fn from_lookup_os(
        lookup: impl Fn(&str) -> Option<OsString>,
    ) -> Result<Self, MemoryOperatorSwitchError> {
        let read_tools_enabled =
            parse_default_off_switch(MEMORY_READ_TOOLS_ENV, lookup(MEMORY_READ_TOOLS_ENV))?;
        let off_server_delivery_enabled = parse_default_off_switch(
            MEMORY_OFF_SERVER_DELIVERY_ENV,
            lookup(MEMORY_OFF_SERVER_DELIVERY_ENV),
        )?;
        Ok(Self {
            read_tools_enabled,
            off_server_delivery_enabled,
            agent_default_enabled: parse_agent_memory_default(lookup(AGENT_MEMORY_DEFAULT_ENV)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_switches_are_all_closed() {
        assert_eq!(
            MemoryOperatorSwitches::default(),
            MemoryOperatorSwitches {
                read_tools_enabled: false,
                off_server_delivery_enabled: false,
                agent_default_enabled: false,
            }
        );
    }

    #[test]
    fn the_agent_default_switch_starts_on_and_closes_on_false_or_anything_unreadable() {
        let read = |raw: Option<OsString>| {
            MemoryOperatorSwitches::from_lookup_os(|name| {
                (name == AGENT_MEMORY_DEFAULT_ENV)
                    .then(|| raw.clone())
                    .flatten()
            })
            .expect("this switch never refuses boot")
        };
        for on in [None, Some(""), Some("true"), Some(" true\n")] {
            assert!(
                read(on.map(OsString::from)).agent_default_enabled,
                "{on:?} must be on"
            );
        }
        for off in [
            "false", " false ", "0", "1", "no", "off", "on", "yes", "TRUE", "False", "ture", "   ",
            "\t", "true\0",
        ] {
            assert!(
                !read(Some(OsString::from(off))).agent_default_enabled,
                "{off:?} must close the switch"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            assert!(!read(Some(OsString::from_vec(vec![0xff, 0xfe]))).agent_default_enabled);
        }
        // It moves alone: closing it never touches the other two.
        assert_eq!(
            read(Some(OsString::from("false"))),
            MemoryOperatorSwitches::default()
        );
    }

    #[test]
    fn unset_and_empty_values_default_off() {
        let unset = MemoryOperatorSwitches::from_lookup_os(|_| None).expect("unset defaults off");
        assert!(!unset.read_tools_enabled);
        assert!(!unset.off_server_delivery_enabled);

        let empty = MemoryOperatorSwitches::from_lookup_os(|_| Some(OsString::from("")))
            .expect("empty defaults off");
        assert!(!empty.read_tools_enabled);
        assert!(!empty.off_server_delivery_enabled);
    }

    #[test]
    fn all_four_valid_combinations_and_trimmed_values_parse() {
        for (tools_raw, tools_expected) in [
            (None, false),
            (Some(""), false),
            (Some("false"), false),
            (Some(" false \n"), false),
            (Some("true"), true),
            (Some(" true\n"), true),
        ] {
            for (delivery_raw, delivery_expected) in [
                (None, false),
                (Some(""), false),
                (Some("false"), false),
                (Some(" false "), false),
                (Some("true"), true),
                (Some(" true\r\n"), true),
            ] {
                let parsed = MemoryOperatorSwitches::from_lookup_os(|name| match name {
                    MEMORY_READ_TOOLS_ENV => tools_raw.map(OsString::from),
                    MEMORY_OFF_SERVER_DELIVERY_ENV => delivery_raw.map(OsString::from),
                    _ => None,
                })
                .expect("valid combination must parse");
                assert_eq!(parsed.read_tools_enabled, tools_expected);
                assert_eq!(parsed.off_server_delivery_enabled, delivery_expected);
            }
        }
    }

    #[test]
    fn invalid_values_refuse_boot_and_never_echo_raw_value() {
        let bad_values = [
            "1",
            "0",
            "yes",
            "no",
            "on",
            "off",
            "TRUE",
            "True",
            "FALSE",
            "False",
            "   ",
            "\t",
            "tru",
            "flase",
            "maybe",
            "true\0",
            "sk-secret-value-must-never-appear-in-error",
        ];

        for target in [MEMORY_READ_TOOLS_ENV, MEMORY_OFF_SERVER_DELIVERY_ENV] {
            for bad in bad_values {
                let err = MemoryOperatorSwitches::from_lookup_os(|name| {
                    (name == target).then(|| OsString::from(bad))
                })
                .expect_err("invalid switch value must fail");
                assert_eq!(err.var_name(), target);
                let rendered = err.to_string();
                assert_eq!(
                    rendered,
                    format!("{target} must be `true`, `false`, or unset/empty"),
                    "error must be a fixed message naming only {target}, never echoing {bad:?}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn non_utf8_values_refuse_boot_for_both_switches() {
        use std::os::unix::ffi::OsStringExt;

        for target in [MEMORY_READ_TOOLS_ENV, MEMORY_OFF_SERVER_DELIVERY_ENV] {
            let err = MemoryOperatorSwitches::from_lookup_os(|name| {
                (name == target).then(|| OsString::from_vec(vec![0xff, 0xfe]))
            })
            .expect_err("non-UTF-8 value must fail");
            assert_eq!(err.var_name(), target);
        }
    }

    #[test]
    fn tool_definitions_are_byte_identical_across_all_switch_states() {
        let enabled_names: Vec<String> = crate::tools::CATALOG
            .iter()
            .map(|name| (*name).to_string())
            .collect();
        let baseline = serde_json::to_vec(
            &crate::tools::enabled_tool_definitions(&enabled_names)
                .into_iter()
                .map(|def| (def.name, def.description, def.parameters))
                .collect::<Vec<_>>(),
        )
        .expect("serialize baseline tool catalog");

        for read_tools_enabled in [false, true] {
            for off_server_delivery_enabled in [false, true] {
                let switches = MemoryOperatorSwitches {
                    read_tools_enabled,
                    off_server_delivery_enabled,
                    ..MemoryOperatorSwitches::default()
                };
                let _ = switches;
                let observed = serde_json::to_vec(
                    &crate::tools::enabled_tool_definitions(&enabled_names)
                        .into_iter()
                        .map(|def| (def.name, def.description, def.parameters))
                        .collect::<Vec<_>>(),
                )
                .expect("serialize observed tool catalog");
                assert_eq!(
                    observed, baseline,
                    "tool catalog bytes must not change for {switches:?}"
                );
            }
        }
    }
}
