use super::*;
use crate::work_host::WorkdError;
use base64::{engine::general_purpose::STANDARD, Engine};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use sha2::Digest;
use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Fixture {
    registry: Arc<Registry>,
    path: std::path::PathBuf,
    owner: OwnerClaim,
    host: Uuid,
    calls: Arc<AtomicUsize>,
    requests: RefCell<Vec<Value>>,
    stops: RefCell<Vec<Value>>,
    connected: Cell<bool>,
    hide_during_registration: Cell<bool>,
    lose_reply: Cell<bool>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

impl Fixture {
    fn new() -> Self {
        let f = Self {
            registry: Arc::default(),
            path: std::env::temp_dir().join(format!("panes-{}.json", Uuid::new_v4())),
            owner: OwnerClaim {
                workspace_id: Uuid::new_v4().to_string(),
                member_id: Uuid::new_v4().to_string(),
                slot: 1,
                generation: Uuid::new_v4().to_string(),
                origin: "https://example.org".into(),
                host_id: None,
            },
            host: Uuid::new_v4(),
            calls: Arc::default(),
            requests: RefCell::default(),
            stops: RefCell::default(),
            connected: Cell::new(true),
            hide_during_registration: Cell::new(false),
            lose_reply: Cell::new(false),
        };
        let calls = f.calls.clone();
        f.registry.attach(7, "codex", Arc::default(), move || {
            calls.fetch_add(1, Ordering::SeqCst);
            true
        });
        f.registry
            .attach(8, "codex", Arc::default(), || panic!("wrong terminal"));
        {
            let mut b = f.registry.book.lock().unwrap();
            b.journal = Journal::open(f.path.clone()).unwrap();
            b.sync(Some(f.owner.clone()), &[7, 8], &[], 1);
            b.host = Some(f.host);
            b.alias = "맥북".into();
        }
        f
    }

    fn command(&self) -> Value {
        let b = self.registry.book.lock().unwrap();
        let r = &b.runs[&7];
        json!({"ownerId":self.owner.member_id,"hostId":self.host,"workspaceId":self.owner.workspace_id,
            "projectId":null,"paneId":r.id,"generation":r.generation,"nonce":Uuid::new_v4(),
            "clientRequestId":Uuid::new_v4(),"expiresAtMs":1234567890000_i64,"expiresInMs":29000})
    }

    fn apply(&self, value: Value, trust: Option<&Trust>) -> Option<Arc<Life>> {
        let (s, deadline) = Stop::decode(value, Instant::now())?;
        self.registry
            .book
            .lock()
            .unwrap()
            .accept(&self.owner, &s, trust, deadline)
    }

    fn tick(&self) {
        self.try_tick().unwrap();
    }

    fn try_tick(&self) -> Result<(), WorkdError> {
        let link = relay::Link {
            owner: self.owner.clone(),
            registry: &self.registry,
            host: self.host,
            transport: self,
        };
        link.tick(&mut Instant::now())
    }

    fn count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl relay::Transport for Fixture {
    fn current(&self, owner: &OwnerClaim, host: Uuid) -> bool {
        self.connected.get() && *owner == self.owner && host == self.host
    }
    fn send(&self, request: &Value) -> Result<Value, WorkdError> {
        self.requests.borrow_mut().push(request.clone());
        if request["op"] == "register_pane" {
            let disk = Journal::open(self.path.clone()).unwrap();
            assert!(disk
                .rows
                .iter()
                .any(|r| r.belongs_to(&self.owner, self.host)
                    && json!(r.id) == request["body"]["paneId"]
                    && json!(r.generation) == request["body"]["generation"]));
            if self.hide_during_registration.replace(false) {
                self.registry
                    .book
                    .lock()
                    .unwrap()
                    .sync(Some(self.owner.clone()), &[], &[7, 8], 2);
            }
        }
        if self.lose_reply.replace(false) {
            return Err(WorkdError::Socket("lost_reply".into()));
        }
        Ok(match request["op"].as_str().unwrap() {
            "pending_pane_stops" => json!({"ok":true,"stops":self.stops.borrow().clone()}),
            "status" => {
                json!({"hostId":self.host,"workspaceId":self.owner.workspace_id,"ownerMemberId":self.owner.member_id,"heartbeat":{"failing":false}})
            }
            _ => json!({"ok":true}),
        })
    }
    fn proof(&self, session: u32, signed: bool) -> Option<relay::Proof> {
        assert_eq!(session, 7);
        assert!(!signed);
        Some(relay::Proof {
            owner: self.owner.clone(),
            trust: None,
        })
    }
}

#[test]
fn generation_and_target_must_match_before_a_single_stop() {
    let f = Fixture::new();
    f.tick();
    let valid = f.command();
    for key in [
        "generation",
        "workspaceId",
        "ownerId",
        "hostId",
        "paneId",
        "projectId",
    ] {
        let mut wrong = valid.clone();
        wrong[key] = json!(Uuid::new_v4());
        assert!(f.apply(wrong, None).is_none(), "{key}");
    }
    for expiry in [-1, 0, 30_001] {
        let mut wrong = valid.clone();
        wrong["expiresInMs"] = json!(expiry);
        assert!(f.apply(wrong, None).is_none());
    }
    assert_eq!(f.count(), 0);
    assert!(f.apply(valid, None).is_some());
    assert_eq!(f.count(), 1);
}

#[test]
fn nonce_once_even_if_result_was_lost_or_target_changes() {
    let f = Fixture::new();
    f.tick();
    let valid = f.command();
    let life = f.apply(valid.clone(), None).unwrap();
    let nonce = serde_json::from_value::<Uuid>(valid["nonce"].clone()).unwrap();
    {
        let mut b = f.registry.book.lock().unwrap();
        let receipt = b.used.get_mut(&nonce).unwrap();
        assert!(receipt.ack().is_none());
        receipt.outcome = life.outcome(Duration::ZERO);
        receipt.pending = false;
        b.runs.get_mut(&7).unwrap().stopping = None;
    }
    let mut other = valid.clone();
    other["clientRequestId"] = json!(Uuid::new_v4());
    assert!(f.apply(other, None).is_none());
    assert!(!f.registry.book.lock().unwrap().used[&nonce].pending);
    let mut retry = valid;
    retry["expiresInMs"] = json!(18000);
    assert!(f.apply(retry, None).is_none());
    f.tick();
    assert_eq!(f.count(), 1);
    assert!(f
        .requests
        .borrow()
        .iter()
        .any(|r| r["nonce"] == json!(nonce) && r["body"]["outcome"] == "running"));
}

#[test]
fn ended_only_after_exit_notification() {
    let f = Fixture::new();
    f.tick();
    let valid = f.command();
    let life = f.apply(valid, None).unwrap();
    assert_eq!(life.outcome(Duration::ZERO), Some("running"));
    f.tick();
    assert!(!f
        .requests
        .borrow()
        .iter()
        .any(|r| r["body"]["state"] == "ended" || r["body"]["outcome"] == "ended"));
    life.exit(true);
    assert_eq!(life.outcome(Duration::ZERO), Some("ended"));
    f.tick();
    assert_eq!(
        f.requests
            .borrow()
            .iter()
            .filter(|r| r["body"]["state"] == "ended")
            .count(),
        1
    );
    let draining = Life::default();
    draining.draining();
    assert_eq!(draining.outcome(Duration::ZERO), None);
    let unknown = Life::default();
    unknown.exit(false);
    assert_eq!(unknown.outcome(Duration::ZERO), None);
}

#[test]
fn duplicate_poll_hangs_up_one_session_and_acks_after_exit() {
    let f = Fixture::new();
    let valid = f.command();
    let life = f.registry.book.lock().unwrap().runs[&7].life.clone();
    let calls = f.calls.clone();
    let waiter = std::thread::spawn(move || {
        for _ in 0..200 {
            if calls.load(Ordering::SeqCst) > 0 {
                life.exit(true);
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    *f.stops.borrow_mut() = vec![valid.clone(), valid.clone()];
    f.tick();
    waiter.join().unwrap();
    f.tick();
    assert_eq!(f.count(), 1);
    let requests = f.requests.borrow();
    let acks: Vec<_> = requests
        .iter()
        .filter(|r| r["op"] == "ack_pane_stop")
        .collect();
    assert_eq!(acks.len(), 2);
    assert_eq!(acks[0], acks[1]);
    assert_eq!(acks[0]["body"]["outcome"], "ended");
    assert_eq!(acks[0]["body"]["paneId"], valid["paneId"]);
}

#[test]
fn signed_stop_needs_live_owner_key_and_the_exact_seventeen_lines() {
    let f = Fixture::new();
    f.tick();
    let mut value = f.command();
    let id = Uuid::new_v4();
    let key = SigningKey::from_slice(&[17u8; 32]).unwrap();
    let public = STANDARD.encode(key.verifying_key().to_encoded_point(true).as_bytes());
    let expires = value["expiresAtMs"].as_i64().unwrap();
    let issued = expires - 30_000;
    let hash = hex::encode(sha2::Sha256::digest(
        json!({"clientRequestId":value["clientRequestId"]}).to_string(),
    ));
    let message = [
        "momo.human.pane.v1",
        "installation",
        &f.owner.workspace_id,
        "-",
        &f.owner.member_id,
        &f.owner.member_id,
        &id.to_string(),
        &f.host.to_string(),
        value["paneId"].as_str().unwrap(),
        value["generation"].as_str().unwrap(),
        "stop",
        "-",
        "-",
        value["nonce"].as_str().unwrap(),
        &issued.to_string(),
        &expires.to_string(),
        &hash,
    ]
    .join("\n");
    let sig: Signature = key.sign(message.as_bytes());
    value["humanSignature"] = Value::Null;
    assert!(f.apply(value.clone(), None).is_none());
    value["instanceId"] = json!("installation");
    value["devicePublicKey"] = json!(public);
    value["humanSignature"] = json!({"deviceKeyId":id,"nonce":value["nonce"],"issuedAtMs":issued,
        "expiresAtMs":expires,"signature":STANDARD.encode(sig.to_bytes())});
    let keys = json!({"instanceId":"installation","keys":[{"id":id,"memberId":f.owner.member_id,
        "workspaceId":f.owner.workspace_id,"alg":"p256","state":"endorsed","canInstruct":true,"lineageLive":true,"publicKey":public}]});
    let trust: Trust = serde_json::from_value(keys.clone()).unwrap();
    for (field, wrong) in [
        ("revokedAtMs", json!(issued)),
        ("state", json!("revoked")),
        ("memberId", json!(Uuid::new_v4())),
        ("lineageLive", json!(false)),
        ("publicKey", json!("")),
    ] {
        let mut invalid = keys.clone();
        invalid["keys"][0][field] = wrong;
        assert!(f
            .apply(
                value.clone(),
                Some(&serde_json::from_value(invalid).unwrap())
            )
            .is_none());
    }
    let mut forged = value.clone();
    forged["clientRequestId"] = json!(Uuid::new_v4());
    assert!(f.apply(forged, Some(&trust)).is_none());
    assert!(f.apply(value.clone(), None).is_none());
    assert_eq!(f.count(), 0);
    assert!(f.apply(value, Some(&trust)).is_some());
    assert_eq!(f.count(), 1);
}

#[test]
fn hidden_sessions_are_not_registered_or_polled_and_logout_fences_late_replies() {
    let f = Fixture::new();
    f.registry
        .book
        .lock()
        .unwrap()
        .sync(Some(f.owner.clone()), &[], &[7, 8], 2);
    f.tick();
    assert!(f.requests.borrow().is_empty());
    f.registry
        .book
        .lock()
        .unwrap()
        .sync(Some(f.owner.clone()), &[7], &[], 3);
    f.tick();
    let cmd = f.command();
    let mut b = f.registry.book.lock().unwrap();
    b.sync(None, &[], &[], 5);
    b.sync(Some(f.owner.clone()), &[7], &[], 4);
    drop(b);
    assert!(f.apply(cmd, None).is_none());
    assert_eq!(f.count(), 0);
}

#[test]
fn restart_reuses_neither_identifier_even_for_same_session_number() {
    let old = Fixture::new();
    let mut command = old.command();
    let new = Fixture::new();
    new.tick();
    let current = new.command();
    assert_ne!(command["paneId"], current["paneId"]);
    assert_ne!(command["generation"], current["generation"]);
    for k in ["workspaceId", "ownerId", "hostId"] {
        command[k] = current[k].clone();
    }
    assert!(new.apply(command, None).is_none());
    assert_eq!(new.count(), 0);
}

#[test]
fn wire_is_allowlisted_and_reconnect_registers_only_live_runs() {
    let f = Fixture::new();
    let life = f.registry.book.lock().unwrap().runs[&7].life.clone();
    life.signal(Some(PaneSignal::Working), false);
    f.tick();
    let cmd = f.command();
    let req = f.requests.take();
    assert_eq!(
        req[0],
        json!({"op":"register_pane","body":{"paneId":cmd["paneId"],"generation":cmd["generation"],
        "tool":"codex","label":"Codex","hostAlias":"맥북","projectId":null}})
    );
    assert_eq!(
        req[1],
        json!({"op":"pane_state","paneId":cmd["paneId"],"body":{"generation":cmd["generation"],"state":"running","activity":"working"}})
    );
    assert_eq!(req[2]["body"]["label"], "Codex 2");
    assert!(req[3]["body"].get("activity").is_none());
    for (signal, expected) in [
        (PaneSignal::WaitingPermission, "needs_input"),
        (PaneSignal::TurnDone, "done"),
        (PaneSignal::TurnFailed, "failed"),
    ] {
        f.registry
            .book
            .lock()
            .unwrap()
            .runs
            .get_mut(&7)
            .unwrap()
            .sent
            .as_mut()
            .unwrap()
            .0 -= Duration::from_secs(1);
        life.signal(Some(signal), true);
        life.signal(Some(PaneSignal::Working), false);
        f.tick();
        assert_eq!(f.requests.take()[0]["body"]["activity"], expected);
    }
    life.exit(true);
    for r in f.registry.book.lock().unwrap().runs.values_mut() {
        r.reset();
    }
    f.tick();
    let req = f.requests.take();
    assert_eq!(req[0]["body"]["state"], "ended");
    assert_eq!(req.iter().filter(|v| v["op"] == "register_pane").count(), 1);
    assert_eq!(req[1]["body"]["label"], "Codex 2");
    assert_eq!(display("작업 1", 80).as_deref(), Some("작업 1"));
    for invalid in [
        "/tmp/folder",
        "me@example.org",
        "a\u{200b}b",
        "run;command",
        "\n",
    ] {
        assert!(display(invalid, 80).is_none());
    }
    assert_eq!(display("Authorization", 40).as_deref(), Some("••••"));
}

#[test]
fn stop_budget_starts_before_socket_and_is_rechecked_after_proof() {
    let f = Fixture::new();
    f.tick();
    let mut wire = f.command();
    wire["expiresInMs"] = json!(500);
    let started = Instant::now() - Duration::from_secs(1);
    assert!(Stop::decode(wire.clone(), started).is_none());
    let (s, _) = Stop::decode(wire.clone(), Instant::now()).unwrap();
    assert!(f
        .registry
        .book
        .lock()
        .unwrap()
        .accept(&f.owner, &s, None, started)
        .is_none());
    wire.as_object_mut().unwrap().remove("expiresInMs");
    assert!(f.apply(wire.clone(), None).is_none());
    assert_eq!(f.count(), 0);
    // The Mac's wall clock can be years off the server's.
    wire["expiresInMs"] = json!(30000);
    wire["expiresAtMs"] = json!(i64::MAX);
    assert!(f.apply(wire, None).is_some());
    assert_eq!(f.count(), 1);
}

#[test]
fn move_retries_lost_withdrawal_before_project_change_and_blocks_old_stop() {
    let f = Fixture::new();
    f.tick();
    let old = f.command();
    f.requests.take();
    let project = Uuid::new_v4();
    {
        let mut b = f.registry.book.lock().unwrap();
        b.runs.get_mut(&7).unwrap().retire(Some(project));
        b.settle();
    }
    f.lose_reply.set(true);
    assert!(f.try_tick().is_err());
    assert!(f.apply(old.clone(), None).is_none());
    assert_eq!(f.registry.book.lock().unwrap().runs[&7].project, None);
    let lost = f.requests.take();
    assert_eq!(
        lost,
        vec![json!({"op":"pane_state","paneId":old["paneId"],
        "body":{"generation":old["generation"],"state":"withdrawn"}})]
    );
    assert_eq!(Journal::open(f.path.clone()).unwrap().rows.len(), 2);
    f.tick();
    let requests = f.requests.take();
    assert_eq!(requests[0], lost[0]);
    assert_eq!(requests[1]["op"], "register_pane");
    assert_eq!(requests[1]["body"]["projectId"], json!(project));
    assert_ne!(requests[1]["body"]["paneId"], old["paneId"]);
    assert_eq!(requests[1]["body"]["generation"], old["generation"]);
    assert!(f.apply(old, None).is_none());
    assert_eq!(f.count(), 0);
}

#[test]
fn hiding_during_registration_does_not_publish_running_or_reuse_the_old_id() {
    let f = Fixture::new();
    let old = f.command();
    f.hide_during_registration.set(true);
    f.tick();
    f.tick();
    let requests = f.requests.take();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["op"], "register_pane");
    assert_eq!(requests[1]["body"]["state"], "withdrawn");
    assert_eq!(requests[1]["paneId"], old["paneId"]);
    assert!(f.registry.book.lock().unwrap().snapshot().is_empty());
    f.registry
        .book
        .lock()
        .unwrap()
        .sync(Some(f.owner.clone()), &[7], &[], 3);
    f.tick();
    assert_ne!(f.command()["paneId"], old["paneId"]);
    assert!(f.apply(old, None).is_none());
    assert_eq!(f.count(), 0);
}

#[test]
fn restart_recovers_confirmed_exit_and_withdraws_unknown_without_a_live_pty() {
    let mut f = Fixture::new();
    f.tick();
    let old = f.command();
    let (life, unknown) = {
        let b = f.registry.book.lock().unwrap();
        (b.runs[&7].life.clone(), b.runs[&8].id)
    };
    f.requests.take();
    f.connected.set(false);
    life.exit(true);
    // Force quit before the next tick. No finish(), no in-memory queue.
    drop(life);
    f.registry = Arc::default();
    {
        let mut b = f.registry.book.lock().unwrap();
        b.journal = Journal::open(f.path.clone()).unwrap();
        b.sync(Some(f.owner.clone()), &[], &[], 1);
        b.host = Some(f.host);
    }
    assert!(f.try_tick().is_err());
    assert_eq!(Journal::open(f.path.clone()).unwrap().rows.len(), 2);
    f.connected.set(true);
    let host = f.host;
    f.host = Uuid::new_v4();
    f.tick();
    assert!(f.requests.borrow().is_empty());
    f.host = host;
    f.lose_reply.set(true);
    assert!(f.try_tick().is_err());
    assert_eq!(Journal::open(f.path.clone()).unwrap().rows.len(), 2);
    f.tick();
    f.tick();
    let requests = f.requests.take();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0], requests[1]);
    assert_eq!(
        requests[1],
        json!({"op":"pane_state","paneId":old["paneId"],
        "body":{"generation":old["generation"],"state":"ended"}})
    );
    assert_eq!(requests[2]["paneId"], json!(unknown));
    assert_eq!(requests[2]["body"]["state"], "withdrawn");
    assert!(Journal::open(f.path.clone()).unwrap().rows.is_empty());
    assert_eq!(f.count(), 0);
}

#[test]
fn missing_storage_blocks_registration_and_lost_registration_survives_restart() {
    let f = Fixture::new();
    f.registry.book.lock().unwrap().journal = Journal::default();
    assert!(f.try_tick().is_err());
    assert!(f.requests.borrow().is_empty());
    f.registry.book.lock().unwrap().journal = Journal::open(f.path.clone()).unwrap();
    f.lose_reply.set(true);
    assert!(f.try_tick().is_err());
    let registration = f.requests.take();
    let disk = std::fs::read_to_string(&f.path).unwrap();
    assert!(!disk.contains("Codex") && !disk.contains("맥북"));
    {
        let mut b = f.registry.book.lock().unwrap();
        b.journal = Journal::open(f.path.clone()).unwrap();
        b.runs.clear();
    }
    f.tick();
    let cleaned = f.requests.take();
    assert_eq!(cleaned.len(), 1);
    assert_eq!(cleaned[0]["paneId"], registration[0]["body"]["paneId"]);
    assert_eq!(cleaned[0]["body"]["state"], "withdrawn");
}

#[test]
fn ten_second_heartbeat_and_one_second_activity_coalescing() {
    let f = Fixture::new();
    let life = f.registry.book.lock().unwrap().runs[&7].life.clone();
    let age = |seconds| {
        let mut b = f.registry.book.lock().unwrap();
        b.runs.get_mut(&7).unwrap().sent.as_mut().unwrap().0 =
            Instant::now() - Duration::from_secs(seconds);
    };
    let reports = || {
        f.tick();
        f.requests
            .take()
            .into_iter()
            .filter(|r| r["op"] == "pane_state")
            .collect::<Vec<_>>()
    };
    assert_eq!(reports().len(), 2);
    life.signal(Some(PaneSignal::Working), true);
    life.signal(Some(PaneSignal::TurnDone), true);
    assert!(reports().is_empty());
    age(1);
    let latest = reports();
    assert_eq!(latest.len(), 1);
    assert_eq!(latest[0]["body"]["activity"], "done");
    life.signal(Some(PaneSignal::TurnDone), true);
    age(9);
    assert!(reports().is_empty());
    age(10);
    let beat = reports();
    assert_eq!(beat, latest);
    life.signal(None, true);
    age(1);
    let clear = reports();
    assert_eq!(clear.len(), 1);
    assert!(clear[0]["body"].get("activity").is_none());
    assert!(reports().is_empty());
}

#[test]
fn channel_share_waits_for_withdrawal_even_when_the_reply_is_lost() {
    let f = Fixture::new();
    f.tick();
    let old = f.command();
    f.registry
        .book
        .lock()
        .unwrap()
        .sync(Some(f.owner.clone()), &[8], &[7], 2);
    let ready = || f.registry.book.lock().unwrap().share_ready(&f.owner, 7);
    assert!(!ready());
    f.lose_reply.set(true);
    assert!(f.try_tick().is_err());
    assert!(!ready());
    assert!(f.apply(old.clone(), None).is_none());
    f.tick();
    assert!(ready());
    assert_eq!(f.count(), 0);
    f.registry
        .book
        .lock()
        .unwrap()
        .sync(Some(f.owner.clone()), &[7, 8], &[], 3);
    f.tick();
    assert!(!ready());
    assert_ne!(old["paneId"], f.command()["paneId"]);
}

#[test]
fn closing_a_dock_slot_fences_stops_but_waits_for_the_actual_exit() {
    let f = Fixture::new();
    f.tick();
    f.requests.take();
    let old = f.command();
    let life = {
        let mut b = f.registry.book.lock().unwrap();
        b.sync(Some(f.owner.clone()), &[8], &[], 2);
        b.runs[&7].life.clone()
    };
    f.tick();
    assert!(f.apply(old.clone(), None).is_none());
    assert!(f.requests.take().iter().all(|r| r["op"] != "pane_state"));
    life.exit(true);
    f.tick();
    let sent = f.requests.take();
    assert_eq!(sent[0]["paneId"], old["paneId"]);
    assert_eq!(sent[0]["body"]["state"], "ended");
}
