//! A fake model company that takes its time (ADR-0245 CQ-T): a real HTTP/1.1 server on a loopback port that
//! speaks the part of `POST …/chat/completions` (and, for a sentence, of `POST …/messages`) the worker's
//! shipped adapters use. What is measured through it goes through the real client, the real egress guard and
//! a real socket; nothing leaves the machine.
//!
//! A test hands it a **script**: a function from what was asked ([`Asked`]) to how long to take and what to
//! say ([`Answer`]). A request is told apart by its **mark** — `[[…]]` in the person's own words, which ride
//! every request of that person's turn — so one server plays the model for a room full of people at once.
//!
//! It keeps, per request, when it arrived, what it was answered and whether the answer could still be
//! delivered (a worker that was killed is not there to read it), and how many requests were ever open at
//! the same instant. An answer may name a **gate** ([`Answer::behind`]): while the gate is shut
//! ([`SlowModel::shut`]) the answer waits, and [`SlowModel::open`] lets it out. That is how a test arranges an
//! order between two turns without sleeping and hoping.

// a test file takes the parts of this server it needs; the others are another file's
#![allow(dead_code)]

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// Which address the request came to: the team's model or the operator's Hermes. One server plays both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Door {
    Model,
    Hermes,
}

/// What a script is told about one request.
#[derive(Clone, Debug)]
pub struct Asked {
    pub door: Door,
    /// The `[[…]]` of the person's words, without the brackets; empty when the request carries none.
    pub mark: String,
    /// How many requests with this mark came to this door before (0 for the first).
    pub nth: usize,
    /// How many requests of any mark came to this door before.
    pub total: usize,
    pub body: Value,
}

/// What the company writes beside a status that is not 200.
pub const REFUSAL: &str = "slow down";

#[derive(Clone, Debug)]
pub enum Said {
    Text(String),
    /// One function call in place of text.
    Call {
        name: String,
        arguments: Value,
    },
    /// This HTTP status with a JSON error body.
    Status(u16),
}

#[derive(Clone, Debug)]
pub struct Answer {
    pub after: Duration,
    pub said: Said,
    /// `(prompt, completion)` tokens the answer reports.
    pub usage: (i32, i32),
    /// Web searches the company says it made (only the Messages wire can say so).
    pub searches: i64,
    /// The gate the answer waits behind, if any.
    pub gate: Option<String>,
    /// The id of its function call; without one, a new one each time.
    pub call_id: Option<String>,
}

impl Answer {
    fn new(after: Duration, said: Said) -> Answer {
        Answer {
            after,
            said,
            usage: (100, 20),
            searches: 0,
            gate: None,
            call_id: None,
        }
    }

    pub fn text(after: Duration, text: impl Into<String>) -> Answer {
        Answer::new(after, Said::Text(text.into()))
    }

    pub fn call(after: Duration, name: &str, arguments: Value) -> Answer {
        Answer::new(
            after,
            Said::Call {
                name: name.to_string(),
                arguments,
            },
        )
    }

    pub fn status(after: Duration, status: u16) -> Answer {
        Answer::new(after, Said::Status(status))
    }

    /// The same answer, with this much spent on it.
    pub fn costing(self, prompt: i32, completion: i32, searches: i64) -> Answer {
        Answer {
            usage: (prompt, completion),
            searches,
            ..self
        }
    }

    /// The same call, under this id: some providers begin to count anew in every answer.
    pub fn numbered(self, call_id: &str) -> Answer {
        Answer {
            call_id: Some(call_id.to_string()),
            ..self
        }
    }

    /// The same answer, let out only while `gate` is open.
    pub fn behind(self, gate: impl Into<String>) -> Answer {
        Answer {
            gate: Some(gate.into()),
            ..self
        }
    }
}

/// One request the server received.
#[derive(Clone, Debug)]
pub struct Heard {
    pub door: Door,
    pub mark: String,
    pub arrived: Instant,
    /// The status it was answered with; `None` while it is open, or when nobody was there to read it.
    pub status: Option<u16>,
    pub body: Value,
}

type Script = dyn Fn(&Asked) -> Answer + Send + Sync;

#[derive(Default)]
struct Ledger {
    heard: Vec<Heard>,
    by_mark: HashMap<(bool, String), usize>,
    open: usize,
    most_open: usize,
    open_at_hermes: usize,
    most_open_at_hermes: usize,
}

pub struct SlowModel {
    addr: SocketAddr,
    ledger: Arc<Mutex<Ledger>>,
    shut: watch::Sender<HashSet<String>>,
    task: JoinHandle<()>,
}

impl Drop for SlowModel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl SlowModel {
    pub async fn start(script: impl Fn(&Asked) -> Answer + Send + Sync + 'static) -> SlowModel {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a loopback port for the fake model");
        let addr = listener.local_addr().expect("local addr");
        let ledger = Arc::new(Mutex::new(Ledger::default()));
        let (shut, gates) = watch::channel(HashSet::new());
        let script: Arc<Script> = Arc::new(script);
        let task = {
            let ledger = ledger.clone();
            tokio::spawn(async move {
                while let Ok((socket, _)) = listener.accept().await {
                    tokio::spawn(serve(socket, ledger.clone(), script.clone(), gates.clone()));
                }
            })
        };
        SlowModel {
            addr,
            ledger,
            shut,
            task,
        }
    }

    /// The team's model: what `provider_link.base_url` is set to.
    pub fn model_url(&self) -> String {
        format!("http://{}/v1", self.addr)
    }

    /// The operator's Hermes: what `HERMES_BASE_URL` is set to.
    pub fn hermes_url(&self) -> String {
        format!("http://{}/hermes/v1", self.addr)
    }

    /// Everything received so far, in the order it arrived.
    pub fn heard(&self) -> Vec<Heard> {
        self.ledger.lock().unwrap().heard.clone()
    }

    /// How many requests with `mark` came to `door`.
    pub fn count(&self, door: Door, mark: &str) -> usize {
        self.ledger
            .lock()
            .unwrap()
            .heard
            .iter()
            .filter(|heard| heard.door == door && heard.mark == mark)
            .count()
    }

    /// How many requests were answered with `status`.
    pub fn answered_with(&self, status: u16) -> usize {
        self.ledger
            .lock()
            .unwrap()
            .heard
            .iter()
            .filter(|heard| heard.status == Some(status))
            .count()
    }

    /// The most requests that were ever open at the same instant.
    pub fn most_open(&self) -> usize {
        self.ledger.lock().unwrap().most_open
    }

    /// The same for the requests to the operator's Hermes alone.
    pub fn most_open_at_hermes(&self) -> usize {
        self.ledger.lock().unwrap().most_open_at_hermes
    }

    /// Let no answer behind `gate` out until [`open`](Self::open).
    pub fn shut(&self, gate: &str) {
        self.shut.send_modify(|gates| {
            gates.insert(gate.to_string());
        });
    }

    pub fn open(&self, gate: &str) {
        self.shut.send_modify(|gates| {
            gates.remove(gate);
        });
    }

    /// Wait until `n` requests with `mark` have come to the team's model — or fail loudly.
    pub async fn wait_for(&self, mark: &str, n: usize) {
        let deadline = Instant::now() + Duration::from_secs(60);
        while self.count(Door::Model, mark) < n {
            assert!(
                Instant::now() < deadline,
                "request {n} with the mark {mark:?} never reached the model"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

/// The first `[[…]]` of the request's body, without the brackets.
fn mark_of(body: &str) -> String {
    body.find("[[")
        .and_then(|from| {
            let rest = &body[from + 2..];
            rest.find("]]").map(|to| rest[..to].to_string())
        })
        .unwrap_or_default()
}

async fn serve(
    mut socket: TcpStream,
    ledger: Arc<Mutex<Ledger>>,
    script: Arc<Script>,
    mut gates: watch::Receiver<HashSet<String>>,
) {
    let Some((path, body)) = read_request(&mut socket).await else {
        return;
    };
    let door = if path.starts_with("/hermes/") {
        Door::Hermes
    } else {
        Door::Model
    };
    let mark = mark_of(&body);
    let body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let (index, asked) = {
        let mut ledger = ledger.lock().unwrap();
        let total = ledger.heard.iter().filter(|h| h.door == door).count();
        let nth = {
            let seen = ledger
                .by_mark
                .entry((door == Door::Hermes, mark.clone()))
                .or_default();
            *seen += 1;
            *seen - 1
        };
        ledger.heard.push(Heard {
            door,
            mark: mark.clone(),
            arrived: Instant::now(),
            status: None,
            body: body.clone(),
        });
        ledger.open += 1;
        ledger.most_open = ledger.most_open.max(ledger.open);
        ledger.open_at_hermes += usize::from(door == Door::Hermes);
        ledger.most_open_at_hermes = ledger.most_open_at_hermes.max(ledger.open_at_hermes);
        (
            ledger.heard.len() - 1,
            Asked {
                door,
                mark,
                nth,
                total,
                body,
            },
        )
    };
    let answer = script(&asked);
    // The connection is watched while the answer is being thought up: a worker that is killed closes it, and
    // a request nobody is waiting for is not an answered one.
    let mut nothing = [0u8; 1];
    let gone = tokio::select! {
        _ = async {
            tokio::time::sleep(answer.after).await;
            if let Some(gate) = &answer.gate {
                let _ = gates.wait_for(|shut| !shut.contains(gate)).await;
            }
        } => false,
        read = socket.read(&mut nothing) => matches!(read, Ok(0) | Err(_)),
    };
    let (status, text) = match &answer.said {
        Said::Status(status) => (*status, json!({"error": {"message": REFUSAL}})),
        // the Messages wire, as one object (what the adapter reads from a gateway that does not stream)
        Said::Text(text) if path.ends_with("/messages") => (
            200,
            json!({
                "type": "message",
                "content": [{"type": "text", "text": text}],
                "stop_reason": "end_turn",
                "usage": {
                    "input_tokens": answer.usage.0,
                    "output_tokens": answer.usage.1,
                    "server_tool_use": {"web_search_requests": answer.searches},
                },
            }),
        ),
        said => {
            let call_id = answer.call_id.clone();
            let message = match said {
                Said::Call { name, arguments } => json!({
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [{
                        "id": call_id.unwrap_or_else(|| format!("call-{index}")),
                        "type": "function",
                        "function": {"name": name, "arguments": arguments.to_string()},
                    }],
                }),
                Said::Text(text) => json!({"role": "assistant", "content": text}),
                Said::Status(_) => unreachable!("answered above"),
            };
            (
                200,
                json!({
                    "choices": [{"message": message}],
                    "usage": {
                        "prompt_tokens": answer.usage.0,
                        "completion_tokens": answer.usage.1,
                    },
                }),
            )
        }
    };
    let text = text.to_string();
    let delivered = !gone
        && socket
            .write_all(
                format!(
                    "HTTP/1.1 {status} OK\r\ncontent-type: application/json\r\n\
                     content-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                )
                .as_bytes(),
            )
            .await
            .is_ok();
    let _ = socket.shutdown().await;
    let mut ledger = ledger.lock().unwrap();
    ledger.open -= 1;
    ledger.open_at_hermes -= usize::from(door == Door::Hermes);
    if delivered {
        ledger.heard[index].status = Some(status);
    }
}

/// Read one HTTP/1.1 request: the head up to the blank line, then `content-length` bytes of body.
async fn read_request(socket: &mut TcpStream) -> Option<(String, String)> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    let head_end = loop {
        let read = socket.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or_default()
        .to_string();
    let length: usize = head
        .to_lowercase()
        .lines()
        .find_map(|line| line.strip_prefix("content-length:"))
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let read = socket.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some((path, String::from_utf8_lossy(&body).into_owned()))
}
