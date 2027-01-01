//! Personal terminals (ADR-0250 D2, D3, D9). The session number stays on
//! this Mac. A run has exactly one capability: hang up that session.
mod journal;
mod relay;
mod stop;
#[cfg(test)]
mod tests;

use super::{OwnerClaim, WorkHostState};
use crate::pane_signal::PaneSignal;
use journal::{Entry, Journal};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use stop::{Stop, Trust};
use tauri::Manager;
use uuid::Uuid;

// Darwin's Instant excludes system sleep. Both the socket budget and the
// last check under the registry lock must include time asleep.
fn continuous() -> Duration {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the output points to a writable timespec for this call.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC_RAW, &mut ts) } != 0 {
        return Duration::MAX;
    }
    let now = Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32);
    #[cfg(test)]
    let now = now + tests::ELAPSED.get();
    now
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Default)]
struct Observed {
    draining: bool,
    report: bool,
    activity: Option<&'static str>,
    exit: Option<bool>,
}

#[derive(Default)]
pub(crate) struct Life {
    observed: Mutex<Observed>,
    changed: Condvar,
    registry: OnceLock<std::sync::Weak<Registry>>,
}

impl Life {
    pub(crate) fn signal(&self, signal: Option<PaneSignal>, report: bool) {
        let mut seen = self.observed.lock().unwrap();
        if seen.report && !report {
            return;
        }
        seen.report = report;
        seen.activity = match signal {
            Some(PaneSignal::Working) => Some("working"),
            Some(PaneSignal::WaitingPermission | PaneSignal::WaitingInput) => Some("needs_input"),
            Some(PaneSignal::TurnDone) => Some("done"),
            Some(PaneSignal::TurnFailed) => Some("failed"),
            _ => None,
        };
    }

    // Match afterPersonInput. OSC reports are authoritative until the
    // program changes them. No input content reaches this observer.
    pub(crate) fn input(&self) {
        let mut seen = self.observed.lock().unwrap();
        if !seen.report && seen.activity == Some("needs_input") {
            seen.activity = Some("working");
        }
    }

    pub(crate) fn draining(&self) {
        self.observed.lock().unwrap().draining = true;
    }

    fn live(&self) -> bool {
        let seen = self.observed.lock().unwrap();
        !seen.draining && seen.exit.is_none()
    }

    pub(crate) fn exit(&self, confirmed: bool) {
        self.observed.lock().unwrap().exit = Some(confirmed);
        self.changed.notify_all();
        // Record the PTY notification even while the relay is disconnected
        // or waiting on a socket. Never acquire the book under observed.
        if let Some(registry) = self.registry.get().and_then(|r| r.upgrade()) {
            registry.book.lock().unwrap().reap();
            registry.wake.notify_all();
        }
    }

    fn exit_seen(&self) -> Option<bool> {
        self.observed.lock().unwrap().exit
    }

    fn outcome(&self, wait: Duration) -> Option<&'static str> {
        let (seen, _) = self
            .changed
            .wait_timeout_while(self.observed.lock().unwrap(), wait, |s| s.exit.is_none())
            .unwrap();
        match seen.exit {
            Some(true) => Some("ended"),
            Some(false) => None, // wait() failed. No evidence for either answer.
            None if seen.draining => None,
            None => Some("running"),
        }
    }
}

struct Placement {
    project: Option<Uuid>,
}

struct Run {
    id: Uuid,
    generation: Uuid,
    project: Option<Uuid>,
    tool: &'static str,
    label: String,
    started: i64,
    owner: Option<OwnerClaim>,
    visible: bool,
    life: Arc<Life>,
    hang_up: Box<dyn Fn() -> bool + Send + Sync>,
    stopping: Option<Instant>,
    // Keep the old id and project until every earlier registration
    // has been withdrawn. Visibility and stop eligibility change at once.
    retiring: Option<Placement>,
    registered: bool,
    // Survives transport resets until this pane ID is retired.
    confirmed: bool,
    sent: Option<(Instant, Option<&'static str>)>,
}

impl Run {
    fn eligible(&self, owner: &OwnerClaim) -> bool {
        self.visible
            && self.retiring.is_none()
            && self.owner.as_ref() == Some(owner)
            && self.life.live()
    }

    fn retire(&mut self, project: Option<Uuid>) {
        if self.retiring.is_none() {
            self.retiring = Some(Placement { project });
            self.reset();
        }
    }

    fn activity(&self) -> Option<&'static str> {
        if self.tool == "shell" {
            return None;
        }
        self.life.observed.lock().unwrap().activity
    }

    fn register(&self, alias: &str) -> Value {
        json!({"op":"register_pane", "body":{
            "paneId":self.id, "generation":self.generation, "projectId":self.project,
            "label":self.label, "tool":self.tool, "hostAlias":alias
        }})
    }

    fn state(&self, activity: Option<&str>) -> Value {
        let mut request = state(self.id, self.generation, "running");
        if let Some(activity) = activity {
            request["body"]["activity"] = json!(activity);
        }
        request
    }

    fn stop(&mut self) -> Arc<Life> {
        if self.stopping.is_none() && (self.hang_up)() {
            self.stopping = Some(Instant::now());
        }
        self.life.clone()
    }

    fn reset(&mut self) {
        self.registered = false;
        self.sent = None;
    }
}

fn state(id: Uuid, generation: Uuid, state: &str) -> Value {
    json!({"op":"pane_state","paneId":id,"body":{"generation":generation,"state":state}})
}

struct Receipt {
    stop: Stop,
    deadline: Duration,
    outcome: Option<&'static str>,
    pending: bool,
    withdrawn: bool,
}

impl Receipt {
    fn ack(&self) -> Option<Value> {
        let s = &self.stop;
        let outcome = self.outcome?;
        Some(json!({"op":"ack_pane_stop","nonce":s.nonce,"body":{
            "paneId":s.pane_id,"generation":s.generation,"outcome":outcome
        }}))
    }
}

#[derive(Default)]
struct Book {
    owner: Option<OwnerClaim>,
    host: Option<Uuid>,
    runs: BTreeMap<u32, Run>,
    used: HashMap<Uuid, Receipt>,
    journal: Journal,
    alias: String,
    revision: u64,
    closing: bool,
    // Only the previous owner's withdrawals can use this brief window.
    departing: Option<(OwnerClaim, Uuid, Duration)>,
    retry: relay::Retry,
}

impl Book {
    fn sync(
        &mut self,
        owner: Option<OwnerClaim>,
        sessions: &[u32],
        withdraw: &[u32],
        revision: u64,
    ) {
        if revision <= self.revision {
            return;
        }
        self.revision = revision;
        if self.owner != owner {
            if let (Some(previous), Some(host)) = (self.owner.take(), self.host.take()) {
                if self
                    .journal
                    .rows
                    .iter()
                    .any(|row| row.belongs_to(&previous, host))
                {
                    self.departing = Some((
                        previous,
                        host,
                        continuous().saturating_add(Duration::from_secs(2)),
                    ));
                }
            }
            self.retry = relay::Retry::default();
            self.owner = owner;
        }
        for (session, run) in &mut self.runs {
            let visible = self.owner.is_some() && sessions.contains(session);
            // A sign-in generation is a fence for requests, not the identity
            // of a person. Rebind only this origin, workspace and member.
            if (visible || withdraw.contains(session))
                && run.owner != self.owner
                && run.owner.as_ref().is_none_or(|old| {
                    self.owner.as_ref().is_some_and(|new| {
                        old.origin == new.origin
                            && old.workspace_id == new.workspace_id
                            && old.member_id == new.member_id
                    })
                })
            {
                // A rapid account change may coalesce the empty sync. Fence
                // the previous login before the same person takes over.
                if run.owner.is_some() && (run.visible || run.confirmed) {
                    run.retire(run.project);
                }
                run.owner.clone_from(&self.owner);
            }
            let show = visible && run.owner == self.owner;
            // Closing a slot drops it from sessions before wait() finishes.
            // Fence stops at once but preserve its eventual ended report.
            if !show
                && (withdraw.contains(session) || run.owner != self.owner)
                && run.life.live()
                && (run.visible || self.journal.rows.iter().any(|row| row.matches(run)))
            {
                run.retire(run.project);
            }
            run.visible = show;
        }
        self.settle();
    }

    fn settle(&mut self) {
        self.used
            .retain(|_, r| continuous() < r.deadline.saturating_add(Duration::from_secs(30)));
        for run in self.runs.values_mut().filter(|r| r.retiring.is_some()) {
            for receipt in self.used.values_mut().filter(|r| r.stop.pane_id == run.id) {
                receipt.withdrawn = true;
                receipt.pending = false;
            }
            if !self.journal.rows.iter().any(|entry| entry.matches(run)) {
                run.project = run.retiring.take().unwrap().project;
                run.id = Uuid::new_v4();
                run.confirmed = false;
            }
        }
    }

    fn share_ready(&self, owner: &OwnerClaim, session: u32) -> bool {
        self.owner.as_ref() == Some(owner)
            && !self.closing
            && self.runs.get(&session).is_some_and(|r| {
                !r.visible
                    && ((r.retiring.is_none()
                        && !self.journal.rows.iter().any(|row| row.matches(r)))
                        || (self.retry.disabled && !r.confirmed))
                    && r.life.live()
                    && r.stopping.is_none()
                    && r.owner.as_ref().is_none_or(|o| o == owner)
            })
    }

    fn reap(&mut self) {
        self.runs.retain(|_, run| {
            let Some(confirmed) = run.life.exit_seen() else {
                return true;
            };
            if confirmed && run.retiring.is_none() {
                self.journal.confirm_exit(run);
            }
            false
        });
    }

    fn live(&self) -> bool {
        self.owner
            .as_ref()
            .is_some_and(|owner| self.runs.values().any(|r| r.eligible(owner)))
    }

    fn replay(&mut self, s: &Stop, deadline: Duration) -> bool {
        let Some(receipt) = self.used.get_mut(&s.nonce) else {
            return false;
        };
        if !receipt.withdrawn && &receipt.stop == s {
            receipt.deadline = receipt.deadline.min(deadline);
            receipt.pending = continuous() < receipt.deadline;
        }
        true
    }

    fn accept(
        &mut self,
        owner: &OwnerClaim,
        s: &Stop,
        trust: Option<&Trust>,
        deadline: Duration,
    ) -> Option<Arc<Life>> {
        if self.closing
            || self.owner.as_ref() != Some(owner)
            || self.host != Some(s.host_id)
            || owner.workspace_id.parse() != Ok(s.workspace_id)
            || owner.member_id.parse() != Ok(s.owner_id)
            || !s.verified(trust)
        {
            return None;
        }
        if self.replay(s, deadline) {
            return None;
        }
        let run = self.runs.values_mut().find(|r| r.id == s.pane_id)?;
        if !run.eligible(owner)
            || !run.registered
            || run.generation != s.generation
            || run.project != s.project_id
            || continuous() >= deadline
        {
            return None;
        }
        // Claim the nonce under the same lock as the final target check,
        // before the first signal. No I/O retry can enter stop() again.
        self.used.insert(
            s.nonce,
            Receipt {
                stop: s.clone(),
                deadline,
                outcome: None,
                pending: true,
                withdrawn: false,
            },
        );
        Some(run.stop())
    }

    fn snapshot(&self) -> Vec<Value> {
        let Some(owner) = self.owner.as_ref() else {
            return vec![];
        };
        self.runs.iter().filter(|(_,r)| r.eligible(owner)).map(|(session, r)| {
            let state = match r.stopping {
                None => "running",
                Some(t) if t.elapsed() < Duration::from_secs(30) => "stopping",
                _ => "checking",
            };
            json!({"session":session,"id":r.id,"generation":r.generation,
                "tool":r.tool,"label":r.label,"projectId":r.project,"hostId":self.host,
                "hostAlias":self.alias,"here":true,"state":state,"activity":r.activity(),"startedAtMs":r.started})
        }).collect()
    }
}

#[derive(Default)]
pub(crate) struct Registry {
    book: Mutex<Book>,
    worker: OnceLock<()>,
    wake: Condvar,
}

impl Registry {
    pub(crate) fn attach(
        self: &Arc<Self>,
        session: u32,
        tool: &'static str,
        life: Arc<Life>,
        hang_up: impl Fn() -> bool + Send + Sync + 'static,
    ) {
        let mut b = self.book.lock().unwrap();
        let _ = life.registry.set(Arc::downgrade(self));
        let base = match tool {
            "claude_code" => "Claude Code",
            "codex" => "Codex",
            _ => "셸",
        };
        let mut label = base.to_owned();
        let mut n = 1;
        while b
            .runs
            .values()
            .any(|r| r.label == label && r.life.exit_seen().is_none())
        {
            n += 1;
            label = format!("{base} {n}");
        }
        let owner = b.owner.clone();
        b.runs.insert(
            session,
            Run {
                id: Uuid::new_v4(),
                generation: Uuid::new_v4(),
                project: None,
                tool,
                label,
                started: now_ms(),
                owner,
                visible: false,
                life,
                hang_up: Box::new(hang_up),
                stopping: None,
                retiring: None,
                registered: false,
                confirmed: false,
                sent: None,
            },
        );
    }
}

fn default_alias() -> &'static str {
    let mut model = [0u8; 128];
    let mut size = model.len();
    // SAFETY: fixed sysctl name, writable buffer and its actual length.
    let ok = unsafe {
        libc::sysctlbyname(
            c"hw.model".as_ptr(),
            model.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if ok == 0 && model.starts_with(b"MacBook") {
        "맥북"
    } else {
        "맥"
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Action {
    Sync {
        sessions: Vec<u32>,
        withdraw: Vec<u32>,
        revision: u64,
    },
    Place {
        id: Uuid,
        project_id: Option<Uuid>,
    },
    PrepareShare {
        session: u32,
    },
    End {
        id: Uuid,
    },
}

#[tauri::command]
pub async fn work_host_panes(
    app: tauri::AppHandle,
    owner: Option<OwnerClaim>,
    action: Action,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<WorkHostState>().panes.clone();
        registry.start(&app);
        let mut b = registry.book.lock().unwrap();
        if let Action::Sync {
            sessions,
            withdraw,
            revision,
        } = action
        {
            b.sync(owner, &sessions, &withdraw, revision);
            registry.wake.notify_all();
            return Ok(json!(b.snapshot()));
        }
        let owner = owner
            .filter(|o| Some(o) == b.owner.as_ref())
            .ok_or("no_owner")?;
        if let Action::PrepareShare { session } = action {
            // "starting" in the dock excludes this PTY from sync. Never
            // let channel publication race an in-flight registration.
            let (b, _) = registry
                .wake
                .wait_timeout_while(b, Duration::from_secs(5), |b| {
                    !b.share_ready(&owner, session)
                        && !b.closing
                        && b.owner.as_ref() == Some(&owner)
                        && b.runs.contains_key(&session)
                })
                .unwrap();
            return b
                .share_ready(&owner, session)
                .then_some(Value::Null)
                .ok_or_else(|| "pane_unavailable".into());
        }
        let run = b
            .runs
            .values_mut()
            .find(|r| {
                r.eligible(&owner)
                    && match &action {
                        Action::End { id } | Action::Place { id, .. } => *id == r.id,
                        _ => false,
                    }
            })
            .ok_or("no_pane")?;
        match action {
            Action::End { .. } => {
                let life = run.stop();
                drop(b);
                let outcome = life.outcome(Duration::from_secs(2));
                if outcome == Some("running") {
                    if let Some(r) = registry
                        .book
                        .lock()
                        .unwrap()
                        .runs
                        .values_mut()
                        .find(|r| Arc::ptr_eq(&r.life, &life))
                    {
                        r.stopping = None;
                    }
                }
                return outcome
                    .map(|v| json!(v))
                    .ok_or_else(|| "unconfirmed".into());
            }
            Action::Place { project_id, .. }
                if project_id != run.project && run.stopping.is_none() =>
            {
                run.retire(project_id);
                b.settle();
            }
            _ => {}
        }
        registry.wake.notify_all();
        Ok(json!(b.snapshot()))
    })
    .await
    .map_err(|_| "pane_unavailable".to_string())?
}
