//! A crash can lose either side of a socket exchange. Record the target
//! before the first write, and forget it only after server confirmation.
//! No labels, PTY numbers, commands, timestamps or device keys on disk.
use super::*;
use serde::Serialize;
use std::path::PathBuf;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Entry {
    workspace: Uuid,
    owner: Uuid,
    pub host: Uuid,
    pub id: Uuid,
    pub generation: Uuid,
    pub ended: bool,
}

impl Entry {
    pub fn new(owner: &OwnerClaim, host: Uuid, run: &Run) -> Option<Self> {
        Some(Self {
            workspace: owner.workspace_id.parse().ok()?,
            owner: owner.member_id.parse().ok()?,
            host,
            id: run.id,
            generation: run.generation,
            ended: false,
        })
    }

    pub fn belongs_to(&self, owner: &OwnerClaim, host: Uuid) -> bool {
        self.host == host && self.same_owner(owner)
    }

    pub fn same_owner(&self, owner: &OwnerClaim) -> bool {
        owner.workspace_id.parse() == Ok(self.workspace)
            && owner.member_id.parse() == Ok(self.owner)
    }

    pub fn matches(&self, run: &Run) -> bool {
        self.id == run.id && self.generation == run.generation
    }
}

#[derive(Default)]
pub(super) struct Journal {
    path: Option<PathBuf>,
    pub rows: Vec<Entry>,
    // On restart allow a full workd timeout for every possible late write.
    attempted: HashMap<Uuid, Duration>,
}

impl Journal {
    pub fn open(path: PathBuf) -> Option<Self> {
        let rows: Vec<Entry> = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).ok()?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return None,
        };
        Some(Self {
            path: Some(path),
            attempted: rows.iter().map(|r| (r.id, continuous())).collect(),
            rows,
        })
    }

    fn save(&self) -> Result<(), ()> {
        let path = self.path.as_ref().ok_or(())?;
        let bytes = serde_json::to_vec(&self.rows).map_err(|_| ())?;
        crate::work_host::write_private(path, &bytes).map_err(|_| ())
    }

    pub fn past_registration_window(&self, entry: Entry, checked_at: Duration) -> bool {
        self.attempted.get(&entry.id).is_some_and(|at| {
            checked_at != Duration::MAX && checked_at.saturating_sub(*at) >= Duration::from_secs(30)
        })
    }

    pub fn remember(&mut self, entry: Entry) -> Result<bool, ()> {
        self.attempted.insert(entry.id, continuous());
        if self.rows.contains(&entry) {
            return Ok(false);
        }
        self.rows.push(entry);
        if self.save().is_err() {
            self.rows.pop();
            self.attempted.remove(&entry.id);
            return Err(());
        }
        Ok(true)
    }

    pub fn confirm_exit(&mut self, run: &Run) {
        let mut changed = false;
        for row in self.rows.iter_mut().filter(|row| row.matches(run)) {
            row.ended = true;
            changed = true;
        }
        if changed {
            // On disk failure we still send ended now. A restart with only
            // the pre-registration record can safely withdraw this target.
            let _ = self.save();
        }
    }

    pub fn forget(&mut self, entry: Entry) -> Result<(), ()> {
        let Some(index) = self.rows.iter().position(|r| {
            r.id == entry.id && r.generation == entry.generation && r.host == entry.host
        }) else {
            return Ok(());
        };
        let removed = self.rows.remove(index);
        if self.save().is_err() {
            self.rows.insert(index, removed);
            return Err(());
        }
        self.attempted.remove(&entry.id);
        Ok(())
    }
}
