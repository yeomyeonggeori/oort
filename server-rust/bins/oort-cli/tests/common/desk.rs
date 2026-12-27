//! A computer with folders and a server with connections, for the attached-folder tests (ADR-0216 증보
//! D31 ~ D37): which connection does `oort` speak with in this folder, and what becomes of it?
//!
//! The answer is never taken from `oort`'s own words. The stand-in server writes down every request, and
//! [`Used`] is read from the credential those requests carried and from how many there were.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Output, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::{
    code, decode_pairs, json_of, stderr, stdout, Home, Mock, Request, Response, MEMBER, WS,
};

/// One connection the server knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    pub token: String,
    pub id: String,
    /// `None`: not limited to one project.
    pub project: Option<String>,
    pub tool: Option<&'static str>,
}

/// Whose connection spoke.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Used {
    /// The connection with this id, and no other.
    Card(String),
    /// Nothing was sent, and the answer was a refusal.
    Closed,
    /// Nothing was sent, and there was no error: a server without tools.
    Quiet,
}

impl Used {
    pub fn by(card: &Card) -> Used {
        Used::Card(card.id.clone())
    }
}

pub fn project(number: u32) -> String {
    format!("99999999-0000-4000-8000-{number:012}")
}

/// One connection that `oort` ended.
#[derive(Debug, Clone)]
pub struct End {
    pub id: String,
    /// The list, and what the one login keeps, as they were when the server was told.
    pub list: String,
    pub login: String,
}

/// An answer in place of the usual one, to requests of this method whose path ends so.
struct Instead {
    method: &'static str,
    path: &'static str,
    answer: Response,
}

#[derive(Default)]
struct Cards {
    issued: Vec<Card>,
    ended: HashSet<String>,
    ends: Vec<End>,
    /// The connections a person approved in a browser, and the codes that have not been exchanged.
    logins: HashSet<String>,
    codes: HashMap<String, String>,
    /// The refresh halves that have not been spent, and the connection each belongs to.
    refresh: HashMap<String, String>,
    /// The person is out of the project: a refresh is refused, and spends nothing.
    out: bool,
    rotations: usize,
    instead: Vec<Instead>,
    /// Every half there ever was.
    secrets: Vec<String>,
    /// Where an [`End`] looks: the list, and the folder of the one login's credentials.
    list: PathBuf,
    logins_folder: PathBuf,
}

/// Every file in `folder`, one after the other.
fn all_in(folder: &Path) -> String {
    let mut files: Vec<PathBuf> = fs::read_dir(folder)
        .map(|entries| entries.map(|entry| entry.expect("entry").path()).collect())
        .unwrap_or_default();
    files.sort();
    let read = |file: &PathBuf| fs::read_to_string(file).expect("read");
    files.iter().map(read).collect()
}

impl Cards {
    /// A new pair for a connection.
    fn pair(&mut self, id: &str) -> Value {
        self.rotations += 1;
        let secret = |name: &str| format!("{name}{:04}{}", self.rotations, "n".repeat(35));
        let (access, refresh) = (
            super::access(&secret("ACCS")),
            super::refresh(&secret("RFSH")),
        );
        let card = self.issued.iter_mut().find(|card| card.id == id);
        card.expect("its connection").token.clone_from(&access);
        self.refresh.insert(refresh.clone(), id.to_string());
        self.secrets.extend([access.clone(), refresh.clone()]);
        json!({"access_token": access, "refresh_token": refresh, "token_type": "Bearer",
               "expires_in": 900, "scope": "dev:identity", "workspace_id": WS})
    }

    /// A refresh half is good once. The new pair is slow to come, so whoever else is waiting is really waiting.
    fn rotate(&mut self, given: &str) -> Response {
        let id = self.refresh.get(given).cloned();
        let Some(id) = id.filter(|id| !self.out && !self.ended.contains(id)) else {
            return Response::json(400, &json!({"error": "invalid_grant"}));
        };
        self.refresh.remove(given);
        let pair = self.pair(&id);
        Response::json(200, &pair).delayed(Duration::from_millis(300))
    }

    /// `oort` ends a connection. One that is over already is not ended once more.
    fn end(&mut self, id: &str) {
        if self.ended.insert(id.to_string()) {
            self.ends.push(End {
                id: id.to_string(),
                list: fs::read_to_string(&self.list).unwrap_or_default(),
                login: all_in(&self.logins_folder),
            });
        }
    }

    /// Whose access or refresh half this is.
    fn owner_of(&self, half: &str) -> Option<String> {
        let by_access = self.issued.iter().find(|card| card.token == half);
        by_access
            .map(|card| card.id.clone())
            .or_else(|| self.refresh.get(half).cloned())
    }
}

pub struct Desk {
    pub home: Home,
    pub mock: Mock,
    cards: Arc<Mutex<Cards>>,
}

pub const MODERN: &str = "2026-07-28";
const TOKEN_PATH: &str = "/v1/oauth/token";
const REVOKE_PATH: &str = "/v1/oauth/revoke";
const METADATA_PATH: &str = "/.well-known/oauth-authorization-server";

/// What the developer door says of a connection that is over.
pub fn over() -> Response {
    Response::json(
        401,
        &json!({"error": {"message": "invalid or expired token"}}),
    )
}

/// A request of the 2026-07-28 era.
pub fn modern(id: u64, method: &str, mut params: Value) -> String {
    params["_meta"] = json!({
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientInfo": {"name": "tool", "version": "1"},
        "io.modelcontextprotocol/clientCapabilities": {},
    });
    rpc(id, method, params)
}

pub fn rpc(id: u64, method: &str, params: Value) -> String {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string()
}

pub fn initialize(id: u64, client: Value) -> String {
    rpc(
        id,
        "initialize",
        json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": client}),
    )
}

/// The human MCP door as it answers today (`momo_mcp`), both eras.
fn door(request: &Request) -> Response {
    let body = request.json();
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    if id.is_null() {
        return Response::empty(202);
    }
    let method = body["method"].as_str().unwrap_or("").to_string();
    let is_modern = body["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"].is_string();
    let capabilities = json!({"tools": {"listChanged": false}});
    let info = json!({"name": "oort-me", "title": "oort (as you)", "version": "test"});
    let mut result = match method.as_str() {
        "initialize" => {
            json!({"protocolVersion": "2025-11-25", "capabilities": capabilities, "serverInfo": info})
        }
        "server/discover" => {
            json!({"protocolVersion": MODERN, "capabilities": capabilities, "serverInfo": info})
        }
        "tools/list" => json!({"tools": [{"name": "oort_me_whoami", "description": "who am I",
                                          "inputSchema": {"type": "object", "properties": {}}}]}),
        "tools/call" => json!({"content": [{"type": "text", "text": "{}"}], "isError": false}),
        "ping" => json!({}),
        _ => {
            return Response::json(
                400,
                &json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "method not found"}}),
            )
        }
    };
    if is_modern {
        let seconds = if method == "server/discover" { 300 } else { 0 };
        result["resultType"] = json!(method);
        result["cache"] = json!({"ttlSeconds": seconds, "scope": "private"});
    }
    Response::json(200, &json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

fn answer(cards: &Mutex<Cards>, request: &Request) -> Response {
    let base = format!("/v1/workspaces/{WS}");
    let mut cards = cards.lock().expect("cards");
    if let Some(instead) = cards
        .instead
        .iter()
        .find(|instead| request.method == instead.method && request.path.ends_with(instead.path))
    {
        return instead.answer.clone();
    }
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", METADATA_PATH) => {
            let origin = format!("http://{}", request.header("host").unwrap_or(""));
            return Response::json(
                200,
                &json!({"issuer": origin,
                        "authorization_endpoint": format!("{origin}/oauth/cli"),
                        "token_endpoint": format!("{origin}{TOKEN_PATH}"),
                        "revocation_endpoint": format!("{origin}{REVOKE_PATH}"),
                        "code_challenge_methods_supported": ["S256"]}),
            );
        }
        ("POST", TOKEN_PATH) => {
            let form = request.form();
            let given = |name: &str| form.get(name).cloned().unwrap_or_default();
            if given("grant_type") == "refresh_token" {
                return cards.rotate(&given("refresh_token"));
            }
            let Some(id) = cards.codes.remove(&given("code")) else {
                return Response::json(400, &json!({"error": "invalid_grant"}));
            };
            return Response::json(200, &cards.pair(&id));
        }
        ("POST", REVOKE_PATH) => {
            let given = request.form().remove("token").unwrap_or_default();
            // A card is no login: nothing happens, and it is not said (RFC 7009).
            if let Some(id) = cards
                .owner_of(&given)
                .filter(|id| cards.logins.contains(id))
            {
                cards.end(&id);
            }
            return Response::empty(200);
        }
        _ => {}
    }
    let bearer = request
        .header("authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("");
    let Some(card) = cards
        .issued
        .iter()
        .find(|card| card.token == bearer)
        .cloned()
    else {
        return over();
    };
    if cards.ended.contains(&card.id) {
        return over();
    }
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", path) if path == format!("{base}/dev-access/self") => {
            let kind = if cards.logins.contains(&card.id) {
                "session"
            } else {
                "card"
            };
            let mut info = super::self_info(kind);
            info["id"] = json!(card.id);
            info["tool"] = json!(card.tool);
            info["memberId"] = json!(MEMBER);
            if let Some(project) = &card.project {
                info["projectId"] = json!(project);
            }
            Response::json(200, &info)
        }
        ("DELETE", path) if path == format!("{base}/dev-access/self") => {
            cards.end(&card.id);
            Response::json(
                200,
                &json!({"id": card.id, "kind": "card", "revokedNow": true}),
            )
        }
        ("POST", "/v1/mcp/me") => door(request),
        _ => super::dev_api(card.token.clone())(request),
    }
}

impl Desk {
    pub fn new() -> Desk {
        let home = Home::new();
        let cards = Arc::new(Mutex::new(Cards {
            list: home.account().join(".config/oort/attachments.json"),
            logins_folder: home.oort_dir().join("credentials"),
            ..Cards::default()
        }));
        let mock = Mock::start({
            let cards = cards.clone();
            move |request: &Request| answer(&cards, request)
        });
        Desk { home, mock, cards }
    }

    // -- folders --------------------------------------------------------------------------------

    /// `<the account's home>/w/<path>`, made if it is not there, links resolved.
    pub fn folder(&self, path: &str) -> PathBuf {
        let folder = self.home.account().join("w").join(path);
        fs::create_dir_all(&folder).expect("folder");
        fs::canonicalize(folder).expect("canonical")
    }

    /// A folder with a `.git` folder in it.
    pub fn repo(&self, path: &str) -> PathBuf {
        let folder = self.folder(path);
        fs::create_dir(folder.join(".git")).expect(".git");
        folder
    }

    /// [`Desk::repo`], left alone if it is there already.
    pub fn repo_again(&self, path: &str) -> PathBuf {
        let folder = self.folder(path);
        if !folder.join(".git").exists() {
            fs::create_dir(folder.join(".git")).expect(".git");
        }
        folder
    }

    /// Real git, away from the user's own settings.
    pub fn git(&self, folder: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(folder)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", self.home.home())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(["-c", "init.defaultBranch=main", "-c", "user.name=t"])
            .args(["-c", "user.email=t@example.test"])
            .args(["-c", "protocol.file.allow=always"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .expect("run git");
        assert!(out.status.success(), "git {args:?}: {}", stderr(&out));
        stdout(&out)
    }

    // -- the server's connections ---------------------------------------------------------------

    /// The server makes a new connection.
    pub fn issue(&self, project: Option<u32>, tool: Option<&'static str>) -> Card {
        let mut cards = self.cards.lock().expect("cards");
        let number = cards.issued.len() + 1;
        let secret = format!("CARD{number:04}{}", "s".repeat(35));
        let card = Card {
            token: super::access(&secret),
            id: format!("cccccccc-0000-4000-8000-{number:012}"),
            project: project.map(self::project),
            tool,
        };
        cards.issued.push(card.clone());
        cards.secrets.push(card.token.clone());
        card
    }

    /// Every access and refresh half the server ever gave out.
    pub fn secrets(&self) -> Vec<String> {
        self.cards.lock().expect("cards").secrets.clone()
    }

    /// The access half of `card` that is good now.
    pub fn token_of(&self, card: &Card) -> String {
        let cards = self.cards.lock().expect("cards");
        let known = cards.issued.iter().find(|known| known.id == card.id);
        known.expect("its connection").token.clone()
    }

    /// Turn an attached card into what a browser approval leaves, with its first access half already lapsed: the same
    /// connection, and in the file beside its marks a pair to refresh.
    pub fn make_session(&self, card: &Card, file: &Path) {
        let refresh = super::refresh(super::OLD_REFRESH_SECRET);
        let mut cards = self.cards.lock().expect("cards");
        cards.refresh.insert(refresh.clone(), card.id.clone());
        let mut kept: Value = serde_json::from_slice(&fs::read(file).expect("read")).expect("JSON");
        kept["form"] = json!("session");
        kept["refresh"] = json!(refresh);
        kept["accessExpiresAtMs"] = json!(super::now_ms() - 60_000);
        kept["tokenEndpoint"] = json!(format!("{}{TOKEN_PATH}", self.mock.origin()));
        fs::write(file, serde_json::to_vec(&kept).expect("JSON")).expect("write");
    }

    pub fn rotations(&self) -> usize {
        self.cards.lock().expect("cards").rotations
    }

    /// The server spends every refresh half there is.
    pub fn end_sessions(&self) {
        self.cards.lock().expect("cards").refresh.clear();
    }

    /// The person leaves the project, or is back in it.
    pub fn is_out(&self, out: bool) {
        self.cards.lock().expect("cards").out = out;
    }

    /// The person ends a connection in the app.
    pub fn end_in_the_app(&self, card: &Card) {
        let mut cards = self.cards.lock().expect("cards");
        cards.ended.insert(card.id.clone());
    }

    pub fn is_ended(&self, card: &Card) -> bool {
        self.cards.lock().expect("cards").ended.contains(&card.id)
    }

    /// The connections `oort` really ended, in order.
    pub fn ends(&self) -> Vec<End> {
        self.cards.lock().expect("cards").ends.clone()
    }

    pub fn ended_ids(&self) -> Vec<String> {
        self.ends().into_iter().map(|end| end.id).collect()
    }

    /// From now on, until [`Desk::as_usual`].
    pub fn instead(&self, method: &'static str, path: &'static str, answer: Response) {
        let mut cards = self.cards.lock().expect("cards");
        cards.instead.push(Instead {
            method,
            path,
            answer,
        });
    }

    pub fn as_usual(&self) {
        self.cards.lock().expect("cards").instead.clear();
        self.mock.away.store(false, Ordering::SeqCst);
    }

    /// The server cannot be reached.
    pub fn away(&self) {
        self.mock.away.store(true, Ordering::SeqCst);
    }

    /// The same connection under another secret: what is kept for it here is not what was sent a moment ago.
    pub fn another_secret(&self, card: &Card, file: &Path) {
        let mut cards = self.cards.lock().expect("cards");
        let token = super::access(&format!("SWAP{}", "s".repeat(39)));
        let known = cards.issued.iter_mut().find(|known| known.id == card.id);
        known.expect("its connection").token.clone_from(&token);
        let mut kept: Value = serde_json::from_slice(&fs::read(file).expect("read")).expect("JSON");
        kept["access"] = json!(token);
        fs::write(file, serde_json::to_vec(&kept).expect("JSON")).expect("write");
    }

    /// The one login of this computer, saved the way `oort login --with-token --storage file` saves it.
    pub fn one_login(&self) -> Card {
        let card = self.issue(None, Some("cli"));
        self.home.seed_card(&self.mock.origin(), &card.token);
        card
    }

    // -- oort -----------------------------------------------------------------------------------

    pub fn oort(&self, folder: &Path) -> Command {
        let mut command = self.home.command();
        command.current_dir(folder);
        command
    }

    pub fn run(&self, folder: &Path, args: &[&str]) -> Output {
        self.oort(folder).args(args).output().expect("run oort")
    }

    /// `oort login --here --with-token`, ready to run in `folder`.
    pub fn card_login(&self, folder: &Path) -> Command {
        let mut command = self.oort(folder);
        command
            .args(["login", "--server", &self.mock.origin()])
            .args(["--with-token", "--here", "--storage", "file"]);
        command
    }

    pub fn try_attach(&self, folder: &Path, card: &Card) -> Output {
        self.feed(
            &mut self.card_login(folder),
            &format!("{}\n", self.token_of(card)),
        )
    }

    /// `oort login` with the browser, ready to run in `folder`; `more` is `--here` or nothing.
    pub fn browser_login(&self, folder: &Path, more: &[&str]) -> Command {
        let mut command = self.oort(folder);
        command
            .args(["login", "--no-browser", "--server", &self.mock.origin()])
            .args(["--storage", "file"])
            .args(more);
        command
    }

    /// Attach a new connection of `project` for `tool` to `folder`.
    pub fn attach(&self, folder: &Path, project: u32, tool: &'static str) -> Card {
        let card = self.issue(Some(project), Some(tool));
        let out = self.try_attach(folder, &card);
        assert_eq!(code(&out), 0, "{}: {}", folder.display(), stderr(&out));
        card
    }

    pub fn feed(&self, command: &mut Command, input: &str) -> Output {
        let mut child = command.stdin(Stdio::piped()).spawn().expect("spawn oort");
        // A command that refuses before it reads closes its end first.
        let _ = child
            .stdin
            .take()
            .expect("stdin")
            .write_all(input.as_bytes());
        child.wait_with_output().expect("wait")
    }

    // -- the browser, and a process that is still running -----------------------------------------

    /// Run `command` and be the person at the browser it asks for: `meanwhile` happens while the page is open, and then
    /// `login` is what is approved.
    pub fn approve(&self, command: &mut Command, login: &Card, meanwhile: impl FnOnce()) -> Output {
        let _ports = the_ports();
        let mut running = Running::start(command, "");
        let _page = running.approve(self, login, meanwhile);
        running.finish()
    }

    /// The server makes a login: a connection whose secret comes with the code of an approval.
    pub fn login(&self, project: Option<u32>, tool: Option<&'static str>) -> Card {
        let card = self.issue(project, tool);
        let mut cards = self.cards.lock().expect("cards");
        cards.logins.insert(card.id.clone());
        cards
            .codes
            .insert(format!("code-{}", card.id), card.id.clone());
        card
    }

    // -- what was sent --------------------------------------------------------------------------

    /// Run `act` and give back what it returned with the requests it caused.
    pub fn watch<T>(&self, act: impl FnOnce() -> T) -> (T, Vec<Request>) {
        let before = self.mock.count();
        let made = act();
        (made, self.mock.requests().split_off(before))
    }

    /// Kill `command` — the real process, with a signal it cannot see — when it stands still at `place`
    /// (`oort_cli::account::TEST_STOP_VAR`). `login` is approved on the way there, if it asks for a browser.
    pub fn kill_at(&self, place: &str, command: &mut Command, input: &str, login: Option<&Card>) {
        command.env(oort_cli::account::TEST_STOP_VAR, place);
        let _ports = login.map(|_| the_ports());
        let mut running = Running::start(command, input);
        let _page = login.map(|login| running.approve(self, login, || {}));
        running.until(&format!("standing still at {place}"));
        running.child.kill().expect("kill it");
        let status = running.child.wait().expect("wait");
        assert_eq!(status.code(), None, "it was killed");
    }

    /// The one connection all of `requests` carried.
    pub fn sender(&self, requests: &[Request]) -> Option<String> {
        let cards = self.cards.lock().expect("cards");
        let ids: HashMap<String, String> = cards
            .issued
            .iter()
            .map(|card| (format!("Bearer {}", card.token), card.id.clone()))
            .collect();
        let senders: HashSet<Option<&String>> = requests
            .iter()
            .map(|request| {
                request
                    .header("authorization")
                    .and_then(|value| ids.get(value))
            })
            .collect();
        assert!(senders.len() <= 1, "two connections at once: {senders:?}");
        senders.into_iter().next().map(|id| {
            id.expect("every request carries a connection the server made")
                .clone()
        })
    }

    /// Which connection `oort mcp <args>` speaks with when a tool opens it in `folder`.
    pub fn mcp(&self, folder: &Path, args: &[&str]) -> Used {
        self.mcp_from(self.oort(folder).arg("mcp").args(args))
    }

    /// The same for a command made ready by the test. Both handshakes are tried, so an answer that holds in
    /// one era only is a failure.
    pub fn mcp_from(&self, command: &mut Command) -> Used {
        let lines = [
            initialize(1, json!({"name": "tool", "version": "1"})),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string(),
            rpc(2, "tools/list", json!({})),
            modern(3, "server/discover", json!({})),
            modern(4, "tools/list", json!({})),
        ];
        let (out, requests) = self.watch(|| self.feed(command, &(lines.join("\n") + "\n")));
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        let answers: Vec<Value> = stdout(&out)
            .lines()
            .map(|line| serde_json::from_str(line).expect("one JSON-RPC message a line"))
            .collect();
        assert_eq!(answers.len(), 4, "{answers:?}");
        let handshakes = [&answers[0], &answers[2]];
        let sender = self.sender(&requests);
        let doors = requests
            .iter()
            .filter(|request| request.path == "/v1/mcp/me")
            .count();
        if let (Some(id), true) = (sender, doors > 0) {
            assert_eq!(doors, 5, "every message went to the door");
            for answer in &answers {
                assert!(answer["result"].is_object(), "{answer}");
            }
            for handshake in handshakes {
                assert!(
                    handshake["result"]["capabilities"]["tools"].is_object(),
                    "{handshake}"
                );
            }
            return Used::Card(id);
        }
        // A question about the credential itself is not work.
        assert!(
            requests
                .iter()
                .all(|request| request.path.ends_with("/dev-access/self")),
            "{requests:?}"
        );
        if handshakes.iter().all(|answer| answer["error"].is_object()) {
            for answer in &answers {
                assert!(
                    answer["error"]["message"]
                        .as_str()
                        .is_some_and(|text| !text.is_empty()),
                    "closed says why, to every request: {answer}"
                );
            }
            return Used::Closed;
        }
        assert!(requests.is_empty(), "{requests:?}");
        for handshake in handshakes {
            assert_eq!(
                handshake["result"]["capabilities"],
                json!({}),
                "{handshake}"
            );
            assert!(handshake["result"].get("instructions").is_none());
        }
        for list in [&answers[1], &answers[3]] {
            assert_eq!(list["result"]["tools"], json!([]), "{list}");
        }
        assert_eq!(stderr(&out), "", "quiet");
        Used::Quiet
    }

    /// Which connection `oort work <args> list` asks with.
    pub fn work(&self, folder: &Path, args: &[&str]) -> Used {
        self.work_from(self.oort(folder).arg("work").args(args).arg("list"))
    }

    pub fn work_from(&self, command: &mut Command) -> Used {
        let (out, requests) = self.watch(|| command.output().expect("run oort"));
        let asked: Vec<_> = requests
            .iter()
            .filter(|request| request.path.ends_with("/work-items"))
            .collect();
        if asked.is_empty() {
            assert_ne!(code(&out), 0, "{}", stdout(&out));
            assert!(
                requests
                    .iter()
                    .all(|request| request.path.ends_with("/dev-access/self")),
                "{requests:?}"
            );
            return Used::Closed;
        }
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        assert_eq!(asked.len(), 1);
        Used::Card(self.sender(&requests).expect("a sender"))
    }

    /// Both, with `--tool <tool>` or without.
    pub fn both(&self, folder: &Path, tool: Option<&str>) -> (Used, Used) {
        let args: Vec<&str> = tool.iter().flat_map(|tool| ["--tool", tool]).collect();
        (self.mcp(folder, &args), self.work(folder, &args))
    }

    // -- the list -------------------------------------------------------------------------------

    pub fn list_path(&self) -> PathBuf {
        self.home.account().join(".config/oort/attachments.json")
    }

    pub fn list_bytes(&self) -> Option<Vec<u8>> {
        fs::read(self.list_path()).ok()
    }

    pub fn list(&self) -> Value {
        serde_json::from_slice(&self.list_bytes().expect("a list")).expect("JSON")
    }

    pub fn rows(&self) -> Vec<Value> {
        self.list()["attachments"]
            .as_array()
            .expect("rows")
            .to_vec()
    }

    /// The numbers `oort attached --json` says are still to be tidied up.
    pub fn changing(&self) -> Vec<String> {
        let out = self.run(&self.folder("plain"), &["attached", "--json"]);
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        let numbers = json_of(&stdout(&out))["changing"].clone();
        serde_json::from_value(numbers).expect("numbers")
    }

    /// Change the list by hand, as nothing but a test does.
    pub fn set_list(&self, list: &Value) {
        let bytes = serde_json::to_vec(list).expect("JSON");
        fs::write(self.list_path(), bytes).expect("write the list");
    }

    /// The files attached credentials are kept in.
    pub fn kept(&self) -> Vec<PathBuf> {
        let mut files: Vec<PathBuf> =
            fs::read_dir(self.home.account().join(".config/oort/attached"))
                .map(|entries| entries.map(|entry| entry.expect("entry").path()).collect())
                .unwrap_or_default();
        files.sort();
        files
    }
}

/// The five ports a browser comes back on are the whole computer's, and tests run many at a time, each in a process of
/// its own under nextest: one browser after the other.
fn the_ports() -> oort_cli::store::FileLock {
    let name = format!(
        "oort-cli-test-ports-{}.lock",
        rustix::process::getuid().as_raw()
    );
    let path = std::env::temp_dir().join(name);
    oort_cli::store::FileLock::acquire(&path, Duration::from_secs(120)).expect("the ports")
}

/// A command that has not ended yet. Never left behind: dropped, it is killed.
pub struct Running {
    pub child: Child,
    errors: BufReader<ChildStderr>,
    /// Everything it has said on standard error.
    pub said: String,
}

impl Running {
    pub fn start(command: &mut Command, input: &str) -> Running {
        let mut child = command.stdin(Stdio::piped()).spawn().expect("spawn oort");
        let mut stdin = child.stdin.take().expect("stdin");
        let _ = stdin.write_all(input.as_bytes());
        let errors = BufReader::new(child.stderr.take().expect("stderr"));
        Running {
            child,
            errors,
            said: String::new(),
        }
    }

    /// Wait for a line that starts so.
    pub fn until(&mut self, start: &str) -> String {
        loop {
            let mut line = String::new();
            let read = self.errors.read_line(&mut line).expect("standard error");
            assert_ne!(read, 0, "ended without {start:?}: {}", self.said);
            self.said.push_str(&line);
            if line.starts_with(start) {
                return line.trim_end().to_string();
            }
        }
    }

    /// Open the address it shows, and send the browser back to it with the code of `login`. The page stays open as long
    /// as what is returned.
    fn approve(&mut self, desk: &Desk, login: &Card, meanwhile: impl FnOnce()) -> TcpStream {
        let address = self.until("http");
        let asked = decode_pairs(address.split_once('?').expect("a query").1);
        meanwhile();
        let back = asked["redirect_uri"].strip_prefix("http://").expect("http");
        let (host, path) = back.split_once('/').expect("a path");
        let mut page = TcpStream::connect(host).expect("the receiver");
        let query = format!(
            "code=code-{}&state={}&iss={}",
            login.id,
            asked["state"],
            desk.mock.origin()
        );
        let request = format!("GET /{path}?{query} HTTP/1.1\r\nHost: {host}\r\n\r\n");
        page.write_all(request.as_bytes()).expect("come back");
        page
    }

    pub fn finish(mut self) -> Output {
        self.errors
            .read_to_string(&mut self.said)
            .expect("standard error");
        let mut stdout = Vec::new();
        let mut out = self.child.stdout.take().expect("stdout");
        out.read_to_end(&mut stdout).expect("standard output");
        Output {
            status: self.child.wait().expect("wait"),
            stdout,
            stderr: std::mem::take(&mut self.said).into_bytes(),
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// An `oort mcp` a tool keeps open.
pub struct Open {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Open {
    /// Start it and shake hands.
    pub fn start(command: &mut Command) -> (Open, Value) {
        let mut child = command.stdin(Stdio::piped()).spawn().expect("spawn oort");
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().expect("stdout"));
        let mut open = Open {
            child,
            input,
            output,
        };
        let answer = open.ask(&initialize(1, json!({"name": "tool", "version": "1"})));
        (open, answer)
    }

    pub fn tell(&mut self, line: &str) {
        let input = self.input.as_mut().expect("open");
        writeln!(input, "{line}").expect("it is still listening");
    }

    pub fn ask(&mut self, line: &str) -> Value {
        self.tell(line);
        let mut answer = String::new();
        self.output.read_line(&mut answer).expect("an answer");
        assert!(!answer.is_empty(), "it is still answering");
        serde_json::from_str(&answer).expect("one JSON-RPC message a line")
    }

    pub fn is_running(&mut self) -> bool {
        self.child.try_wait().expect("its state").is_none()
    }

    /// The tool closes its end: what `oort` said on standard error in all that time. It ends as if nothing was wrong.
    pub fn close(mut self) -> String {
        self.input = None;
        let mut said = String::new();
        let mut errors = self.child.stderr.take().expect("stderr");
        errors.read_to_string(&mut said).expect("standard error");
        let status = self.child.wait().expect("wait");
        assert_eq!(status.code(), Some(0), "{said}");
        said
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------------------------------------------------------------------------------------------------
// what the tests of attached folders share
// ---------------------------------------------------------------------------------------------------

pub const CLAUDE: &str = "claude_code";
pub const CODEX: &str = "codex";

/// `mcp` and `work` both speak with this one.
pub fn both(card: &Card) -> (Used, Used) {
    (Used::by(card), Used::by(card))
}

pub const CLOSED: (Used, Used) = (Used::Closed, Used::Closed);

pub fn answers(out: &std::process::Output) -> Vec<Value> {
    stdout(out)
        .lines()
        .map(|line| serde_json::from_str(line).expect("JSON"))
        .collect()
}

/// The error code `--json` prints, whatever was said before it.
pub fn refusal(out: &std::process::Output) -> String {
    assert_ne!(code(out), 0, "{}", stdout(out));
    let said = stderr(out);
    json_of(said.lines().last().expect("an error"))["code"]
        .as_str()
        .expect("a code")
        .to_string()
}

pub fn row_ids(desk: &Desk) -> Vec<String> {
    let mut ids: Vec<String> = desk
        .rows()
        .iter()
        .map(|row| row["connectionId"].as_str().expect("id").to_string())
        .collect();
    ids.sort();
    ids
}

/// Write in the list that the server ended `card`.
pub fn mark_ended(desk: &Desk, card: &Card) {
    let mut list = desk.list();
    for row in list["attachments"].as_array_mut().expect("rows") {
        if row["connectionId"] == card.id.as_str() {
            row["state"] = json!("ended");
        }
    }
    desk.set_list(&list);
}

/// A real repository with a commit, on two projects: the whole of it, and `apps/web`.
pub fn committed(desk: &Desk, path: &str) -> PathBuf {
    let main = desk.folder(path);
    desk.git(&main, &["init", "-q"]);
    for file in ["apps/web/index.txt", "docs/read.txt"] {
        let file = main.join(file);
        fs::create_dir_all(file.parent().expect("parent")).expect("folder");
        fs::write(file, "text\n").expect("write");
    }
    desk.git(&main, &["add", "."]);
    desk.git(&main, &["commit", "-q", "-m", "first"]);
    main
}

/// `git worktree add`, with the paths both ways absolute or both relative.
pub fn worktree(desk: &Desk, main: &Path, path: &str, relative: bool) -> PathBuf {
    let at = desk.home.account().join("w").join(path);
    let name = at.file_name().expect("name").to_string_lossy().into_owned();
    let to = at.to_string_lossy().into_owned();
    let flag = if relative {
        "--relative-paths"
    } else {
        "--no-relative-paths"
    };
    let help = std::process::Command::new("git")
        .args(["worktree", "add", "-h"])
        .output()
        .expect("run git");
    if (stdout(&help) + &stderr(&help)).contains("relative-paths") {
        desk.git(main, &["worktree", "add", "-q", flag, "-b", &name, &to]);
    } else {
        // A git from before the flag writes absolute ones; the relative ones are what the newer writes.
        desk.git(main, &["worktree", "add", "-q", "-b", &name, &to]);
        if relative {
            assert_eq!(
                at.parent(),
                main.parent(),
                "written for two folders side by side"
            );
            let main_name = main.file_name().expect("name").to_string_lossy();
            fs::write(
                at.join(".git"),
                format!("gitdir: ../{main_name}/.git/worktrees/{name}\n"),
            )
            .expect("write");
            fs::write(
                main.join(".git/worktrees").join(&name).join("gitdir"),
                format!("../../../../{name}/.git\n"),
            )
            .expect("write");
        }
    }
    let at = fs::canonicalize(at).expect("the worktree");
    let line = fs::read_to_string(at.join(".git")).expect("a file");
    assert_eq!(line.starts_with("gitdir: ../"), relative, "{line}");
    at
}

/// A keychain of the test's own, under a `HOME` of the test's own. The user's is never opened: `oort` built for tests opens
/// no other (`store.rs`), asks for no password window, and `security` is told the same `HOME`.
#[cfg(target_os = "macos")]
pub mod keychain {
    use super::*;

    const PASSWORD: &str = "for-this-test-only";

    pub struct Keychain {
        home: PathBuf,
        path: PathBuf,
        /// Who may read an item without being asked about: this very build of `oort`.
        reader: String,
    }

    /// `cdhash:<the code's own digest>`, the way the system names a program without a developer's signature.
    fn code_digest(program: &str) -> String {
        let out = std::process::Command::new("/usr/bin/codesign")
            .args(["-d", "-vvv", program])
            .output()
            .expect("run codesign");
        let text = stderr(&out);
        let digest = text.lines().find_map(|line| line.strip_prefix("CDHash="));
        format!("cdhash:{}", digest.expect("a digest"))
    }

    impl Keychain {
        pub fn new(desk: &Desk) -> Keychain {
            Keychain::under(desk.home.home())
        }

        /// The one an `oort` finds whose `HOME` is `home`.
        pub fn under(home: PathBuf) -> Keychain {
            let path = home.join(oort_cli::account::TEST_KEYCHAIN);
            fs::create_dir_all(path.parent().expect("parent")).expect("folder");
            fs::create_dir_all(home.join("Library/Preferences")).expect("folder");
            let reader = code_digest(env!("CARGO_BIN_EXE_oort"));
            let made = Keychain { home, path, reader };
            let path = made.path.to_string_lossy().into_owned();
            made.security(&["create-keychain", "-p", PASSWORD, &path]);
            made.security(&["set-keychain-settings", &path]);
            made.security(&["list-keychains", "-d", "user", "-s", &path]);
            made.security(&["default-keychain", "-d", "user", "-s", &path]);
            made.security(&["unlock-keychain", "-p", PASSWORD, &path]);
            made
        }

        fn security(&self, args: &[&str]) -> String {
            let out = std::process::Command::new("/usr/bin/security")
                .env_clear()
                .env("HOME", &self.home)
                .args(args)
                .stdin(Stdio::null())
                .output()
                .expect("run security");
            assert!(
                out.status.success(),
                "security {}: {}",
                args[0],
                stderr(&out)
            );
            stdout(&out)
        }

        pub fn lock(&self) {
            self.security(&["lock-keychain", &self.path.to_string_lossy()]);
        }

        pub fn items(&self) -> usize {
            self.security(&["dump-keychain", &self.path.to_string_lossy()])
                .lines()
                .filter(|line| line.starts_with("class: \"genp\""))
                .count()
        }

        /// Take the one item out.
        pub fn empty(&self) {
            let path = self.path.to_string_lossy();
            self.security(&["delete-generic-password", "-s", "oort-cli", &path]);
        }

        /// Put an item this `oort` may read, in place of the one there.
        pub fn put(&self, account: &str, text: &str) {
            let path = self.path.to_string_lossy().into_owned();
            if self.items() > 0 {
                self.empty();
            }
            let args = [
                "add-generic-password",
                "-A",
                "-s",
                "oort-cli",
                "-a",
                account,
                "-w",
                text,
                &path,
            ];
            self.security(&args);
            let args = [
                "set-generic-password-partition-list",
                "-S",
                &self.reader,
                "-k",
                PASSWORD,
            ];
            self.security(&[&args[..], &["-s", "oort-cli", &path]].concat());
        }
    }
}
