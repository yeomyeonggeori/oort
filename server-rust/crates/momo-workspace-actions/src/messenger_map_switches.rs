//! What this server says of itself to the Messenger Map (ADR-0230 증보 2026-12-30, #8097): is the map on, which of the
//! switches a guide may lean on are open, and which version is it.
//!
//! `momo-server` (Agent Port) and `momo-agent-worker` (Cometto, the team's agents) both read it here, so a name, a default or
//! the reading of a value cannot differ between them. **Both processes must be given the same variables**: a switch the worker
//! is not told about is off to it, and what leans on it is not in its map.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use momo_agent::memory_switches::{parse_default_off_switch, MemoryOperatorSwitchError};

/// The map's own switch. Off until an operator writes `true`; a value nobody can read stops the process, as the memory
/// switches' do.
pub const MESSENGER_MAP_ENV: &str = "MESSENGER_MAP_ENABLED";
/// Which release this is, when the operator says so (`0.1.55`, `v0.1.55`).
pub const VERSION_ENV: &str = "MOMO_VERSION";

/// The switch of the agent invites is given to the api and to nobody else. An operator who opened them tells the worker with
/// this one, which opens nothing: Cometto then knows of them. Unset, its guide leaves them out.
pub const AGENT_INVITES_SAID_ENV: &str = "MESSENGER_MAP_AGENT_INVITES";

type Look<'a> = &'a dyn Fn(&str) -> Option<String>;
type IsOn = fn(Look<'_>) -> bool;

/// The switches of `packages/momo-core/src/features/messengerMap/switches.ts`, each read as the code that owns it reads it.
const SWITCHES: [(&str, IsOn); 4] = [
    ("agentInvites", |look| {
        let invites = exactly_true(look("MOMO_AGENT_INVITES_ENABLED"))
            && exactly_true(look("MOMO_HOSTED_DELIVERY_ENABLED"));
        invites || exactly_true(look(AGENT_INVITES_SAID_ENV))
    }),
    ("dmListen", |look| {
        momo_agent::dm_listen::switched_on(look(momo_agent::dm_listen::SWITCH_ENV).as_deref())
    }),
    ("projects", |look| {
        exactly_true(look("MOMO_PROJECTS_ENABLED"))
    }),
    // The one that starts on.
    ("scheduler", |look| {
        match look("MOMO_SCHEDULER_ENABLED").as_deref().map(str::trim) {
            None | Some("") => true,
            Some(value) => ["1", "true", "on", "yes"]
                .iter()
                .any(|on| value.eq_ignore_ascii_case(on)),
        }
    }),
];

fn exactly_true(raw: Option<String>) -> bool {
    raw.as_deref().map(str::trim) == Some("true")
}

/// A release number. A pre-release is older than the release it leads to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    core: [u64; 3],
    pre: bool,
}

impl Version {
    pub fn parse(raw: &str) -> Option<Version> {
        let raw = raw.trim();
        let raw = raw.strip_prefix('v').unwrap_or(raw);
        let raw = raw.split('+').next()?;
        let (core, pre) = match raw.split_once('-') {
            Some((_, "")) => return None,
            Some((core, _)) => (core, true),
            None => (raw, false),
        };
        let mut parts = core.split('.').map(|part| part.parse::<u64>().ok());
        let core = [parts.next()??, parts.next()??, parts.next()??];
        // `0.0.0` is the workspace's own placeholder, not a release.
        (parts.next().is_none() && core != [0, 0, 0]).then_some(Version { core, pre })
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        self.core.cmp(&other.core).then(other.pre.cmp(&self.pre))
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// `Default` is a server without the map.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MapSettings {
    pub enabled: bool,
    open: BTreeSet<&'static str>,
    /// `None`: nobody said. Then what was built into this server is what it has come to: the news of a version is written
    /// in the change that becomes it, so an older server was never built with it.
    version: Option<Version>,
}

impl MapSettings {
    pub fn from_env() -> Result<Self, MemoryOperatorSwitchError> {
        let enabled =
            parse_default_off_switch(MESSENGER_MAP_ENV, std::env::var_os(MESSENGER_MAP_ENV))?;
        Ok(Self {
            enabled,
            ..Self::read(&|name| std::env::var(name).ok())
        })
    }

    /// Everything but the map's own switch, which stays off.
    pub fn read(look: Look<'_>) -> Self {
        Self {
            enabled: false,
            open: SWITCHES
                .iter()
                .filter(|(_, on)| on(look))
                .map(|(name, _)| *name)
                .collect(),
            version: look(VERSION_ENV).as_deref().and_then(Version::parse),
        }
    }

    /// The map on, with these variables: what a test puts its server up with.
    pub fn on_with(env: &[(&str, &str)]) -> Self {
        let look = |name: &str| {
            let set = env.iter().find(|(known, _)| *known == name);
            set.map(|(_, value)| (*value).to_owned())
        };
        Self {
            enabled: true,
            ..Self::read(&look)
        }
    }

    /// Are all of these open? A name this server does not know is closed.
    pub fn opens(&self, requires: &[String]) -> bool {
        requires
            .iter()
            .all(|name| self.open.contains(name.as_str()))
    }

    /// Has this server come to that version?
    pub fn has_come_to(&self, version: &Version) -> bool {
        self.version.as_ref().is_none_or(|own| version <= own)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_switch_the_map_leans_on_is_one_this_server_reads() {
        let map: serde_json::Value =
            serde_json::from_str(crate::messenger_map::GENERATED_MAP_JSON).unwrap();
        let mut leaned_on = BTreeSet::new();
        for entry in map["entries"].as_array().unwrap() {
            let details = &entry["details"];
            let items = details["items"].as_array().into_iter().flatten();
            for thing in items.chain([details]) {
                for name in thing["requires"].as_array().into_iter().flatten() {
                    leaned_on.insert(name.as_str().unwrap());
                }
            }
        }
        assert!(!leaned_on.is_empty());
        for name in leaned_on {
            assert!(SWITCHES.iter().any(|(known, _)| *known == name), "{name}");
        }
    }

    #[test]
    fn a_switch_nobody_set_is_closed_and_only_the_scheduler_starts_open() {
        let names = |list: &[&str]| {
            list.iter()
                .map(|name| (*name).to_owned())
                .collect::<Vec<_>>()
        };
        let bare = MapSettings::on_with(&[]);
        assert!(bare.opens(&[]) && bare.opens(&names(&["scheduler"])));
        for name in ["agentInvites", "dmListen", "projects", "nobody.knows"] {
            assert!(!bare.opens(&names(&[name])), "{name}");
        }
        let half = MapSettings::on_with(&[("MOMO_AGENT_INVITES_ENABLED", "true")]);
        assert!(
            !half.opens(&names(&["agentInvites"])),
            "an invite nobody delivers"
        );
        let told = MapSettings::on_with(&[(AGENT_INVITES_SAID_ENV, "true")]);
        assert!(told.opens(&names(&["agentInvites"])));
        let all = MapSettings::on_with(&[
            ("MOMO_AGENT_INVITES_ENABLED", "true"),
            ("MOMO_HOSTED_DELIVERY_ENABLED", "true"),
            ("DM_LISTEN_ENABLED", "true"),
            ("MOMO_PROJECTS_ENABLED", "true"),
            ("MOMO_SCHEDULER_ENABLED", "0"),
        ]);
        assert!(all.opens(&names(&["agentInvites", "dmListen", "projects"])));
        assert!(!all.opens(&names(&["scheduler"])));
        assert!(!MapSettings::default().enabled);
    }

    #[test]
    fn versions_are_numbers_and_what_is_not_one_is_nobody_said() {
        let v = |raw: &str| Version::parse(raw).unwrap();
        assert!(v("0.1.9") < v("0.1.10") && v("v0.1.55") == v("0.1.55"));
        assert!(v("0.1.56-rc.1") < v("0.1.56") && v("0.1.55") < v("0.1.56-rc.1"));
        for raw in [
            "",
            "unknown",
            "0.0.0",
            "1a37635d55",
            "0.1",
            "0.1.5.5",
            "0.1.55-",
        ] {
            assert_eq!(Version::parse(raw), None, "{raw}");
        }
        let at = |version: &str| MapSettings::on_with(&[(VERSION_ENV, version)]);
        assert!(at("0.1.53").has_come_to(&v("0.1.53")) && !at("0.1.53").has_come_to(&v("0.1.55")));
        assert!(at("not a version").has_come_to(&v("0.1.55")));
    }
}
