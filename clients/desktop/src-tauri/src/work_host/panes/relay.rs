//! One serial worker per application. Never hold the registry lock across
//! a socket request, a webview reply or an exit wait.
use super::*;
use crate::work_host::{
    ask_workd_request, owns_registration, read_registered, service, Layout, WorkdError, WorkdPeer,
};
use tauri::{AppHandle, Emitter, Listener};

const HEARTBEAT: Duration = Duration::from_secs(10);
const SAMPLE: Duration = Duration::from_secs(1);
const PERIOD: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
pub(super) struct Proof {
    pub owner: OwnerClaim,
    pub trust: Option<Trust>,
}

// Ask again immediately before acting. The main window reads its current
// session and (for signed requests) the two no-store device key endpoints.
// Neither the pending command nor a bearer token enters the event bus.
fn proof(app: &AppHandle, session: u32, signed: bool) -> Option<Proof> {
    let challenge = Uuid::new_v4();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let listener = app.once(format!("momo:pane-proof-{challenge}"), move |answer| {
        let _ = tx.send(serde_json::from_str::<Proof>(answer.payload()).ok());
    });
    let sent = app.emit_to(
        "main",
        "momo:check-pane",
        json!({"challenge":challenge,"session":session,"signed":signed}),
    );
    let answer = sent
        .ok()
        .and_then(|_| rx.recv_timeout(Duration::from_secs(5)).ok())
        .flatten();
    app.unlisten(listener);
    answer
}

pub(super) struct Link<'a> {
    pub registry: &'a Registry,
    pub owner: OwnerClaim,
    pub host: Uuid,
    pub transport: &'a dyn Transport,
}

pub(super) trait Transport {
    fn current(&self, owner: &OwnerClaim, host: Uuid) -> bool;
    fn send(&self, request: &Value) -> Result<Value, WorkdError>;
    fn proof(&self, session: u32, signed: bool) -> Option<Proof>;
}

struct Child<'a> {
    app: &'a AppHandle,
    layout: Layout,
    peer: WorkdPeer,
}

impl Transport for Child<'_> {
    fn current(&self, owner: &OwnerClaim, host: Uuid) -> bool {
        read_registered(&self.layout)
            .is_some_and(|r| owns_registration(owner, &r) && r.host_id.parse() == Ok(host))
            && self
                .app
                .state::<WorkHostState>()
                .running()
                .is_some_and(|p| p.pid == self.peer.pid && p.secret == self.peer.secret)
    }
    fn send(&self, request: &Value) -> Result<Value, WorkdError> {
        ask_workd_request(&self.layout.socket, &self.peer, request)
    }
    fn proof(&self, session: u32, signed: bool) -> Option<Proof> {
        proof(self.app, session, signed)
    }
}

impl Link<'_> {
    fn current(&self) -> bool {
        self.transport.current(&self.owner, self.host)
            && self.registry.book.lock().unwrap().owner.as_ref() == Some(&self.owner)
    }
    fn ask(&self, request: &Value) -> Result<Value, WorkdError> {
        if !self.current() {
            return Err(WorkdError::Socket("changed".into()));
        }
        self.transport.send(request)
    }

    fn publish(&self, session: u32) -> Result<(), WorkdError> {
        let (id, registration) = {
            let mut b = self.registry.book.lock().unwrap();
            let Some(r) = b
                .runs
                .get(&session)
                .filter(|r| r.eligible(&self.owner) && r.stopping.is_none())
            else {
                return Ok(());
            };
            let id = r.id;
            let registration = if !r.registered {
                let entry = Entry::new(&self.owner, self.host, r)
                    .ok_or_else(|| WorkdError::Socket("pane_owner".into()))?;
                let request = r.register(&b.alias);
                let fresh = b
                    .journal
                    .remember(entry)
                    .map_err(|_| WorkdError::Socket("pane_storage".into()))?;
                Some((request, entry, fresh))
            } else {
                None
            };
            (id, registration)
        };
        if let Some((request, entry, fresh)) = &registration {
            if let Err(error) = self.ask(request) {
                // A definitive refusal of the first registration means
                // there is no row. A lost answer is never such evidence.
                if *fresh
                    && matches!(&error, WorkdError::Refused(code) if matches!(code.as_str(),
                    "pane_refused" | "pane_not_found" | "invalid_request" | "unknown_op" | "pane_conflict"))
                {
                    self.forget(*entry)?;
                }
                return Err(error);
            }
        }
        let (request, activity) = {
            let mut b = self.registry.book.lock().unwrap();
            let alias = b.alias.clone();
            let Some(r) = b
                .runs
                .get_mut(&session)
                .filter(|r| r.id == id && r.eligible(&self.owner) && r.stopping.is_none())
            else {
                return Ok(());
            };
            if registration
                .as_ref()
                .is_some_and(|(v, ..)| v != &r.register(&alias))
            {
                return Ok(());
            }
            if registration.is_some() {
                r.registered = true;
            }
            let activity = r.activity();
            if !r.registered
                || r.sent.is_some_and(|(at, last)| {
                    let limit = if last == activity { HEARTBEAT } else { SAMPLE };
                    at.elapsed() < limit
                })
            {
                return Ok(());
            }
            (r.state(activity), activity)
        };
        let sent = Instant::now();
        self.ask(&request)?;
        let mut b = self.registry.book.lock().unwrap();
        if let Some(r) = b
            .runs
            .get_mut(&session)
            .filter(|r| r.id == id && r.registered)
        {
            r.sent = Some((sent, activity));
        }
        Ok(())
    }

    fn handle(&self, stop: Stop, deadline: Instant) {
        let session = {
            let mut b = self.registry.book.lock().unwrap();
            if Instant::now() >= deadline || b.closing {
                return;
            }
            if b.replay(&stop, deadline) {
                return;
            }
            let Some((&session, _)) = b
                .runs
                .iter()
                .find(|(_, r)| r.id == stop.pane_id && r.eligible(&self.owner))
            else {
                return;
            };
            session
        };
        let Some(proof) = self
            .transport
            .proof(session, stop.human_signature.is_some())
        else {
            return;
        };
        if proof.owner != self.owner {
            return;
        }
        let Ok(status) = self.ask(&json!({"op":"status"})) else {
            return;
        };
        if status["heartbeat"]["failing"] != false
            || status["hostId"] != self.host.to_string()
            || status["workspaceId"] != stop.workspace_id.to_string()
            || status["ownerMemberId"] != stop.owner_id.to_string()
            || !self.current()
        {
            return;
        }
        let life = self.registry.book.lock().unwrap().accept(
            &self.owner,
            &stop,
            proof.trust.as_ref(),
            deadline,
        );
        if let Some(life) = life {
            let outcome = life.outcome(PERIOD);
            let mut b = self.registry.book.lock().unwrap();
            if let Some(receipt) = b.used.get_mut(&stop.nonce) {
                receipt.outcome = outcome;
            }
            if outcome == Some("running") {
                if let Some(run) = b.runs.get_mut(&session) {
                    run.stopping = None;
                }
            }
        }
    }

    fn forget(&self, row: Entry) -> Result<(), WorkdError> {
        let mut b = self.registry.book.lock().unwrap();
        b.journal
            .forget(row)
            .map_err(|_| WorkdError::Socket("pane_storage".into()))?;
        b.settle();
        self.registry.wake.notify_all();
        Ok(())
    }

    fn flush(&self) -> Result<(), WorkdError> {
        let acks = {
            let mut b = self.registry.book.lock().unwrap();
            b.reap();
            b.used
                .values()
                .filter(|r| {
                    r.pending
                        && r.stop.host_id == self.host
                        && self.owner.workspace_id.parse() == Ok(r.stop.workspace_id)
                        && self.owner.member_id.parse() == Ok(r.stop.owner_id)
                })
                .filter_map(|r| {
                    let ack = r.ack()?;
                    let ended = b.journal.rows.iter().copied().find(|row| {
                        row.ended
                            && r.outcome == Some("ended")
                            && row.belongs_to(&self.owner, self.host)
                            && row.id == r.stop.pane_id
                            && row.generation == r.stop.generation
                    });
                    Some((r.stop.nonce, r.deadline, ack, ended))
                })
                .collect::<Vec<_>>()
        };
        for (nonce, deadline, request, ended) in acks {
            if Instant::now() >= deadline {
                continue;
            }
            match self.ask(&request) {
                // A successful ended acknowledgement also closes the row.
                // On expiry or lost ACK the ordinary state path still runs.
                Ok(_) => {
                    if let Some(row) = ended {
                        self.forget(row)?;
                    }
                }
                Err(WorkdError::Refused(s)) if s == "pane_conflict" || s == "pane_not_found" => {}
                Err(error) => return Err(error),
            }
            if let Some(r) = self.registry.book.lock().unwrap().used.get_mut(&nonce) {
                r.pending = false;
            }
        }
        // Old rows are reconciled even with zero PTYs. A reused session
        // number is never evidence of a matching execution.
        let cleanup = {
            let mut b = self.registry.book.lock().unwrap();
            b.reap();
            b.journal
                .rows
                .iter()
                .copied()
                .filter(|row| {
                    row.belongs_to(&self.owner, self.host)
                        && (row.ended
                            || !b
                                .runs
                                .values()
                                .any(|r| row.matches(r) && r.retiring.is_none()))
                })
                .collect::<Vec<_>>()
        };
        for row in cleanup {
            let state_name = if row.ended { "ended" } else { "withdrawn" };
            self.ask(&state(row.id, row.generation, state_name))?;
            self.forget(row)?;
        }
        Ok(())
    }

    pub(super) fn tick(&self, next_poll: &mut Instant) -> Result<(), WorkdError> {
        self.flush()?;
        let sessions = {
            let b = self.registry.book.lock().unwrap();
            if b.closing {
                return Ok(());
            }
            b.runs.keys().copied().collect::<Vec<_>>()
        };
        for session in sessions {
            match self.publish(session) {
                // A conflict on a single run must not starve its siblings.
                Err(WorkdError::Refused(code)) if code == "pane_conflict" => continue,
                result => result?,
            }
        }
        if Instant::now() < *next_poll || !self.registry.book.lock().unwrap().live() {
            // A hide or exit could have arrived during register_pane.
            return self.flush();
        }
        let started = Instant::now();
        *next_poll = started + PERIOD;
        let reply = self.ask(&json!({"op":"pending_pane_stops"}))?;
        if let Some(stops) = reply["stops"].as_array() {
            for value in stops {
                if let Some((stop, deadline)) = Stop::decode(value.clone(), started) {
                    self.handle(stop, deadline);
                }
            }
        }
        self.flush()
    }
}

impl Registry {
    pub(super) fn start(self: &Arc<Self>, app: &AppHandle) {
        self.worker.get_or_init(|| {
            let mut b = self.book.lock().unwrap();
            b.alias = preferred_alias(app);
            // An unreadable journal must never be replaced by an empty one.
            if let Ok(dir) = app.path().app_data_dir() {
                if std::fs::create_dir_all(&dir).is_ok() {
                    b.journal = Journal::open(dir.join("personal-panes.json")).unwrap_or_default();
                }
            }
            drop(b);
            let registry = self.clone();
            let app = app.clone();
            std::thread::spawn(move || registry.run(&app));
        });
    }

    pub(crate) fn finish(&self) {
        if self.worker.get().is_none() {
            return;
        }
        let mut b = self.book.lock().unwrap();
        b.closing = true;
        self.wake.notify_all();
        drop(
            self.wake
                .wait_timeout_while(b, PERIOD, |b| !b.journal.rows.is_empty())
                .unwrap(),
        );
    }

    fn run(&self, app: &AppHandle) {
        let state = app.state::<WorkHostState>();
        let mut next_poll = Instant::now();
        let mut child = None;
        let mut disabled = false;
        loop {
            let mut b = self.book.lock().unwrap();
            b.reap();
            b.settle();
            self.wake.notify_all();
            if b.closing && b.journal.rows.is_empty() && b.runs.is_empty() {
                return;
            }
            let active = b.live()
                || !b.journal.rows.is_empty()
                || b.used
                    .values()
                    .any(|r| r.pending && Instant::now() < r.deadline);
            let owner = b.owner.clone().filter(|_| active);
            drop(b);
            if let Some(owner) = owner {
                if let Ok(service) = service(app, &state) {
                    let host = read_registered(&service.layout)
                        .filter(|r| owns_registration(&owner, r))
                        .and_then(|r| r.host_id.parse::<Uuid>().ok());
                    let peer = state.running();
                    let pid = peer.as_ref().map(|p| p.pid);
                    {
                        let mut b = self.book.lock().unwrap();
                        if b.owner.as_ref() != Some(&owner) {
                            continue;
                        }
                        if b.host != host || child != pid {
                            b.host = host;
                            child = pid;
                            disabled = false;
                            for run in b.runs.values_mut() {
                                run.reset();
                            }
                        }
                    }
                    if let (Some(host), Some(peer), false) = (host, peer, disabled) {
                        let link = Link {
                            registry: self,
                            transport: &Child {
                                app,
                                layout: service.layout,
                                peer,
                            },
                            owner,
                            host,
                        };
                        if let Err(error) = link.tick(&mut next_poll) {
                            disabled = matches!(error, WorkdError::Refused(ref s) if matches!(s.as_str(),"pane_refused"|"pane_not_found"|"invalid_request"|"unknown_op"));
                            for run in self.book.lock().unwrap().runs.values_mut() {
                                run.reset();
                            }
                        }
                    }
                }
            }
            let b = self.book.lock().unwrap();
            let delay = if b.closing {
                Duration::from_millis(50)
            } else if b.runs.is_empty() && b.journal.rows.is_empty() && b.used.is_empty() {
                Duration::from_secs(3600)
            } else {
                let now = Instant::now();
                let poll = next_poll.checked_duration_since(now).unwrap_or(PERIOD);
                b.runs
                    .values()
                    .filter_map(|r| {
                        let (at, _) = r.sent?;
                        Some(
                            (at + HEARTBEAT)
                                .checked_duration_since(now)
                                .unwrap_or(SAMPLE),
                        )
                    })
                    .fold(poll.min(SAMPLE), Duration::min)
            };
            drop(self.wake.wait_timeout(b, delay).unwrap());
        }
    }
}
