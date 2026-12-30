// Attaching a repository to a project (#8080, ADR-0190 D3-l to D3-q, ADR-0216 D31 to D37): the app runs, for the person who
// pressed the button, the commands they would have typed.
//
// **Four commands and one read, spelled out in `COMMANDS` and `LIST`.** Four places in them change and nothing else: the `oort`
// this app carries (`bundled_oort.rs`), `claude` on the search path, the server this sign-in is pinned to, a connection number.
// The page names a tool, a folder, a project and numbers. It never names a program, an argument, a variable or an address.
//
// **The value** a connection speaks with comes in once ([`hold`]), stays in memory, and leaves once: one line on the standard
// input of `oort login`. No argument, variable, file, answer or log has it.
//
// **This is no terminal.** Nothing typed or pasted reaches a program, and nothing a program prints reaches the page: exit
// codes are all that is read, and of `LIST` the fields of one document.
//
// **What is written down** ([`Notes`]) has no secret: the connections still to be ended on the server, and which `oort` was put
// into which tool. The page ends the connections with the person's own session, because only it has one.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::agent_port;
use crate::bundled_oort::Refusal;
use crate::harness_path;
use crate::start_folder;

// ---- the commands ------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Runs {
    Oort,
    Claude,
}

/// One argument: a word that never changes, or one of the places that do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arg {
    Word(&'static str),
    Oort,
    Server,
    Connection,
}

/// Which of the four, as the page hears it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    Attach,
    Add,
    Detach,
    Remove,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Row {
    pub step: Step,
    pub runs: Runs,
    pub args: &'static [Arg],
}

use Arg::Word;

/// C1 to C4 of ADR-0190 D3-l. C1 runs in the chosen folder and gets the value on standard input; the others run in the home
/// and get nothing.
pub const COMMANDS: [Row; 4] = [
    Row {
        step: Step::Attach,
        runs: Runs::Oort,
        args: &[
            Word("login"),
            Word("--server"),
            Arg::Server,
            Word("--with-token"),
            Word("--here"),
        ],
    },
    Row {
        step: Step::Add,
        runs: Runs::Claude,
        args: &[
            Word("mcp"),
            Word("add"),
            Word("--scope"),
            Word("user"),
            Word("oort"),
            Word("--"),
            Arg::Oort,
            Word("mcp"),
            Word("--tool"),
            Word("claude_code"),
        ],
    },
    Row {
        step: Step::Detach,
        runs: Runs::Oort,
        args: &[Word("logout"), Word("--connection"), Arg::Connection],
    },
    Row {
        step: Step::Remove,
        runs: Runs::Claude,
        args: &[
            Word("mcp"),
            Word("remove"),
            Word("--scope"),
            Word("user"),
            Word("oort"),
        ],
    },
];

/// The one read, counted apart: `oort` again, changing nothing, and the only one whose output is looked at.
pub const LIST: &[Arg] = &[Word("attached"), Word("--json")];
const LIST_SCHEMA: &str = "oort.cli.attached.v1";
/// `oort` keeps its own list and this document under it.
const LIST_MAX: usize = 64 * 1024;

fn command(step: Step) -> &'static Row {
    COMMANDS
        .iter()
        .find(|row| row.step == step)
        .expect("one of the four")
}

/// What goes into the places that change.
struct Blanks<'a> {
    oort: &'a Path,
    server: &'a str,
    connection: &'a str,
}

impl<'a> Blanks<'a> {
    /// The commands that name neither a server nor a connection.
    fn of(oort: &'a Path) -> Self {
        Self {
            oort,
            server: "",
            connection: "",
        }
    }

    fn argv(&self, args: &[Arg]) -> Vec<OsString> {
        let fill = |arg: &Arg| match arg {
            Word(word) => OsString::from(word),
            Arg::Oort => self.oort.into(),
            Arg::Server => self.server.into(),
            Arg::Connection => self.connection.into(),
        };
        args.iter().map(fill).collect()
    }
}

/// A command as the page shows it: the real one, with the programs' paths cut down to their names and nothing else changed.
fn shown(step: Step, server: &str) -> String {
    let row = command(step);
    let blanks = Blanks {
        server,
        ..Blanks::of(Path::new("oort"))
    };
    let program = match row.runs {
        Runs::Oort => "oort",
        Runs::Claude => "claude",
    };
    let words = blanks.argv(row.args);
    std::iter::once(program.to_string())
        .chain(words.iter().map(|word| word.to_string_lossy().into_owned()))
        .collect::<Vec<_>>()
        .join(" ")
}

// ---- what the page asks and hears --------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    ClaudeCode,
    Codex,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareRequest {
    pub tool: Tool,
    pub folder: String,
    /// Compared with the list and put into no command.
    pub project_id: String,
}

// No `Debug`: it has the value.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoldRequest {
    pub prepared: String,
    pub connection_id: String,
    pub workspace_id: String,
    pub member_id: String,
    pub value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunRequest {
    pub prepared: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionRequest {
    pub connection_id: String,
}

/// Why nothing was made or run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Blocked {
    /// This build carries no `oort`.
    NoTool,
    /// The app has to be in the Applications folder first.
    MoveApp,
    /// The app was moved while it runs.
    ReopenApp,
    NoClaude,
    /// Not signed in to a server over `https` or on this Mac.
    Server,
    FolderIsHome,
    FolderOutsideHome,
    /// A line break or a character that turns text around is in the path.
    FolderName,
    /// The disk does not say when the folder was made, so nobody could tell it from another one later.
    FolderUndated,
    FolderUnusable,
    ListUnreadable,
    OtherProject,
    /// Attached to this very project, by another account.
    OtherAccount,
    /// What an older app put into Claude Code has not been cleaned up yet.
    OldEntry,
    /// What has to be written down before a connection is made cannot be.
    NotesUnwritable,
}

/// Where a tool has to be opened to use a connection of the folder (ADR-0216 D33).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reach {
    /// The repository's own folder: everywhere in it.
    Repository,
    /// A folder of a repository: there and below.
    Below,
    /// No repository: this very folder.
    Plain,
    /// A linked worktree: only it, not the repository.
    Worktree,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum PrepareAnswer {
    #[serde(rename_all = "camelCase")]
    Ready {
        prepared: String,
        reach: Reach,
        /// What is attached to this very folder now. Where the person's own row of this tool stands, no value is needed.
        rows: Vec<Attached>,
    },
    Blocked {
        reason: Blocked,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The folder is attached, and Claude Code has its entry.
    Attached,
    /// The folder is attached and Claude Code did not take the entry.
    ToolFailed,
    NotAttached,
    Detached,
    NotDetached,
    /// There is nothing to attach with: a connection has to be made first.
    NeedsValue,
    Blocked,
    /// Another one runs.
    Busy,
    /// No such preparation or number.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Blocked>,
    /// The exit code of the command it ended at. None: it was cut off, or none ran.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
    /// What the person can type when Claude Code did not take the entry: it may have one of that name, and only the person
    /// takes that out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by_hand: Option<String>,
    /// How things stand afterwards.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list: Option<Listed>,
}

impl Answer {
    fn bare(outcome: Outcome) -> Self {
        Self {
            outcome,
            reason: None,
            exit: None,
            by_hand: None,
            list: None,
        }
    }

    fn blocked(reason: Blocked) -> Self {
        Self {
            reason: Some(reason),
            ..Self::bare(Outcome::Blocked)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Going {
    Running,
    Done,
    Failed,
}

/// One step of a run, while it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Said {
    pub step: Step,
    pub state: Going,
    /// The command, as [`shown`].
    pub line: String,
}

/// Whether a tool has the entry that starts this app's `oort`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Entry {
    None,
    Here,
    /// It was put in from where the app used to be.
    Elsewhere,
}

/// An attaching that failed and still has its value: 「다시」 needs no password.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Waiting {
    pub prepared: String,
    pub tool: Tool,
    pub folder: String,
    pub project_id: String,
    pub workspace_id: String,
    pub member_id: String,
    pub connection_id: String,
}

/// A connection the page may end now, with the session of the person it belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Leftover {
    pub workspace_id: String,
    pub member_id: String,
    pub connection_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    /// Where the `oort` of this app is, for the lines a person puts into Codex. None: `blocked` says why.
    pub oort: Option<String>,
    pub blocked: Option<Blocked>,
    /// False: what is attached on this Mac is not known, which is not the same as nothing.
    pub readable: bool,
    pub rows: Vec<Attached>,
    /// Numbers `oort` could not finish with.
    pub changing: Vec<String>,
    pub claude: Entry,
    pub codex: Entry,
    pub waiting: Vec<Waiting>,
    pub leftovers: Vec<Leftover>,
}

// ---- the list ----------------------------------------------------------------------------------

/// The six labels of `oort`: a row of another tool is a row all the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RowTool {
    ClaudeCode,
    Codex,
    Cli,
    Other,
    GrokBuild,
    Antigravity,
}

impl From<Tool> for RowTool {
    fn from(tool: Tool) -> Self {
        match tool {
            Tool::ClaudeCode => RowTool::ClaudeCode,
            Tool::Codex => RowTool::Codex,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Standing {
    On,
    Ended,
    Changed,
    Missing,
}

/// One attached folder. Fields this does not name are left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub folder: String,
    pub tool: RowTool,
    pub server: String,
    pub workspace_id: String,
    pub member_id: String,
    pub project_id: String,
    pub connection_id: String,
    pub attached_at_ms: i64,
    pub state: Standing,
}

impl Attached {
    fn is_sound(&self) -> bool {
        [
            &self.workspace_id,
            &self.member_id,
            &self.project_id,
            &self.connection_id,
        ]
        .into_iter()
        .all(|text| agent_port::is_agent_id(text))
            && self.folder.starts_with('/')
            && is_plain(&self.folder)
            && allowed_server(&self.server).as_deref() == Some(self.server.as_str())
    }

    fn is_in(&self, folder: FolderId) -> bool {
        FolderId::of(Path::new(&self.folder)) == Some(folder)
    }

    fn is_of(&self, one: &Connection) -> bool {
        self.workspace_id == one.workspace_id && self.member_id == one.member_id
    }

    fn connection(&self) -> Connection {
        Connection {
            server: self.server.clone(),
            workspace_id: self.workspace_id.clone(),
            member_id: self.member_id.clone(),
            connection_id: self.connection_id.clone(),
        }
    }
}

#[derive(Deserialize)]
struct Document {
    schema: String,
    attached: Vec<Attached>,
    changing: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct List {
    rows: Vec<Attached>,
    changing: Vec<String>,
}

impl List {
    /// All of it or nothing. With one row left out the last Claude Code row could look gone (C4), or a connection that
    /// is in use could be ended.
    fn parse(bytes: &[u8]) -> Option<List> {
        let read: Document = serde_json::from_slice(bytes).ok()?;
        let sound = read.schema == LIST_SCHEMA
            && read.attached.iter().all(Attached::is_sound)
            && read
                .changing
                .iter()
                .all(|number| agent_port::is_agent_id(number));
        sound.then_some(List {
            rows: read.attached,
            changing: read.changing,
        })
    }

    fn row(&self, connection_id: &str) -> Option<&Attached> {
        self.rows
            .iter()
            .find(|row| row.connection_id == connection_id)
    }
}

// ---- small rules -------------------------------------------------------------------------------

/// A server `oort` may be pointed at, as its origin: `https`, or `http` on this Mac.
fn allowed_server(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw.trim()).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.query().is_some() || url.fragment().is_some() || !matches!(url.path(), "" | "/") {
        return None;
    }
    let loopback = match url.host()? {
        url::Host::Domain(name) => name == "localhost",
        url::Host::Ipv4(address) => address.is_loopback(),
        url::Host::Ipv6(address) => address.is_loopback(),
    };
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => return None,
    }
    Some(url.origin().ascii_serialization())
}

/// An id as every command and note has it: a lowercase UUID.
fn id(raw: &str) -> Option<String> {
    let id = raw.to_ascii_lowercase();
    agent_port::is_agent_id(&id).then_some(id)
}

/// No control character and nothing that turns the text around it (ADR-0216 D32, `oort`'s `is_plain`).
fn is_plain(text: &str) -> bool {
    !text.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}' | '\u{2029}'
                    | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
            )
    })
}

/// A folder as the file system knows it: `oort` may spell it another way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FolderId(u64, u64);

impl FolderId {
    fn of(path: &Path) -> Option<FolderId> {
        let found = std::fs::metadata(path).ok()?;
        found.is_dir().then(|| FolderId(found.dev(), found.ino()))
    }
}

#[derive(Debug, Clone)]
struct Chosen {
    path: PathBuf,
    id: FolderId,
    reach: Reach,
}

/// The folder rule of the app (`start_folder.rs`), and on top of it the folders `oort` never attaches (ADR-0216 D32).
fn choose(raw: &str, home: &Path) -> Result<Chosen, Blocked> {
    let path = start_folder::check_folder(raw, home).map_err(|why| {
        if why.contains("outside the home") {
            Blocked::FolderOutsideHome
        } else {
            Blocked::FolderUnusable
        }
    })?;
    if path == home {
        return Err(Blocked::FolderIsHome);
    }
    if !path.to_str().is_some_and(is_plain) {
        return Err(Blocked::FolderName);
    }
    let id = FolderId::of(&path).ok_or(Blocked::FolderUnusable)?;
    let (reach, stands) = reach_of(&path, home)?;
    let made = std::fs::symlink_metadata(stands)
        .and_then(|found| found.created())
        .ok()
        .and_then(|made| made.duration_since(std::time::UNIX_EPOCH).ok());
    if made.is_none_or(|made| made.is_zero()) {
        return Err(Blocked::FolderUndated);
    }
    Ok(Chosen { path, id, reach })
}

/// Up to the first `.git`, and never the home's: the border `oort` stops at. The second is what it knows the place by.
fn reach_of(folder: &Path, home: &Path) -> Result<(Reach, PathBuf), Blocked> {
    for dir in folder.ancestors().take_while(|dir| *dir != home) {
        let dot_git = dir.join(".git");
        let found = match std::fs::symlink_metadata(&dot_git) {
            Ok(found) => found,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(Blocked::FolderUnusable),
        };
        let reach = if dir != folder {
            Reach::Below
        } else if is_worktree_file(&dot_git, &found) {
            Reach::Worktree
        } else {
            Reach::Repository
        };
        let stands = if found.is_dir() {
            dot_git
        } else {
            dir.to_path_buf()
        };
        return Ok((reach, stands));
    }
    Ok((Reach::Plain, folder.to_path_buf()))
}

/// `gitdir: <main>/.git/worktrees/<name>`; a submodule's leads to `modules`. Only the window's words depend on it.
fn is_worktree_file(dot_git: &Path, found: &std::fs::Metadata) -> bool {
    if !found.is_file() {
        return false;
    }
    let mut line = String::new();
    let read =
        std::fs::File::open(dot_git).and_then(|file| file.take(8 * 1024).read_to_string(&mut line));
    read.is_ok()
        && line
            .strip_prefix("gitdir: ")
            .and_then(|path| Path::new(path.trim_end()).parent())
            .is_some_and(|above| above.ends_with("worktrees"))
}

// ---- what is written down ----------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    server: String,
    workspace_id: String,
    member_id: String,
    connection_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Notes {
    /// 「끊을 것」. Written before the command that makes them so.
    to_end: Vec<Connection>,
    /// The `oort` C2 put into Claude Code. An entry without this note is the person's own and is never removed.
    claude: Option<String>,
    /// The `oort` in the lines the person copied for Codex.
    codex: Option<String>,
    /// A test build's header helper is in Claude Code (D3-j).
    me: bool,
}

impl Notes {
    fn add(&mut self, connection: Connection) {
        self.drop_number(&connection.connection_id);
        self.to_end.push(connection);
    }

    fn drop_number(&mut self, connection_id: &str) {
        self.to_end.retain(|one| one.connection_id != connection_id);
    }
}

struct NotesFile(PathBuf);

/// Every change reads, changes and writes the whole file.
static NOTES: Mutex<()> = Mutex::new(());

impl NotesFile {
    fn under(home: &Path) -> Self {
        Self(home.join("Library/Application Support/oort/repo-attach"))
    }

    fn path(&self) -> PathBuf {
        self.0.join("notes.json")
    }

    /// None: there is one and it cannot be read.
    fn read(&self) -> Option<Notes> {
        match std::fs::read(self.path()) {
            Ok(bytes) => serde_json::from_slice(&bytes).ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Notes::default()),
            Err(_) => None,
        }
    }

    /// False: nothing was changed.
    fn update(&self, change: impl FnOnce(&mut Notes)) -> bool {
        let _one = NOTES.lock().unwrap_or_else(|e| e.into_inner());
        let Some(mut notes) = self.read() else {
            return false;
        };
        change(&mut notes);
        self.write(&notes).is_ok()
    }

    fn write(&self, notes: &Notes) -> std::io::Result<()> {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.0)?;
        std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700))?;
        let temp = self.0.join("notes.json.tmp");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp)?;
        file.write_all(&serde_json::to_vec(notes)?)?;
        file.sync_all()?;
        std::fs::rename(&temp, self.path())
    }
}

// ---- what is kept in memory --------------------------------------------------------------------

/// Nothing prints it: no `Debug`, no `Serialize`.
struct Held {
    value: String,
    connection: Connection,
}

struct Attempt {
    prepared: String,
    tool: Tool,
    folder: Chosen,
    server: String,
    project_id: String,
    held: Option<Held>,
}

/// The one command that may run, and how it is ended from outside.
#[derive(Default)]
struct Slot {
    taken: bool,
    stopped: bool,
    /// Set while the child is not reaped yet: the number cannot be another program's.
    group: Option<i32>,
    /// How many turns there have been.
    turns: u64,
}

#[derive(Default)]
struct Inner {
    attempts: Mutex<Vec<Attempt>>,
    slot: Mutex<Slot>,
}

#[derive(Clone, Default)]
pub struct RepoAttach(Arc<Inner>);

/// One press of a button. Held by whoever runs commands: one at a time.
struct Turn<'a> {
    desk: &'a RepoAttach,
    machine: &'a Machine<'a>,
    say: &'a dyn Fn(Said),
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut slot = self.desk.slot();
        *slot = Slot {
            turns: slot.turns,
            ..Slot::default()
        };
    }
}

impl RepoAttach {
    fn attempts(&self) -> MutexGuard<'_, Vec<Attempt>> {
        self.0.attempts.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn slot(&self) -> MutexGuard<'_, Slot> {
        self.0.slot.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn turn<'a>(&'a self, machine: &'a Machine<'a>, say: &'a dyn Fn(Said)) -> Option<Turn<'a>> {
        let mut slot = self.slot();
        if slot.taken {
            return None;
        }
        slot.taken = true;
        slot.turns += 1;
        Some(Turn {
            desk: self,
            machine,
            say,
        })
    }

    /// None while a turn is on. The same answer before and after: nothing ran in between.
    fn quiet(&self) -> Option<u64> {
        let slot = self.slot();
        (!slot.taken).then_some(slot.turns)
    }

    /// End what runs, and start nothing more in its turn. The value stays for 「다시」.
    pub fn stop(&self) {
        let mut slot = self.slot();
        slot.stopped = slot.taken;
        if let Some(group) = slot.group {
            kill_group(group);
        }
    }

    /// Sign-out, another account, a page that loads again, the app's end: no value outlives them. Their numbers are written
    /// down, so they are ended when the same person is back.
    pub fn forget(&self) {
        self.stop();
        self.attempts().clear();
    }

    fn drop_value(&self, prepared: &str) {
        for attempt in self.attempts().iter_mut() {
            if attempt.prepared == prepared {
                attempt.held = None;
            }
        }
    }

    fn is_held(&self, connection_id: &str) -> bool {
        self.attempts().iter().any(|attempt| {
            attempt
                .held
                .as_ref()
                .is_some_and(|held| held.connection.connection_id == connection_id)
        })
    }

    fn waiting(&self) -> Vec<Waiting> {
        let attempts = self.attempts();
        let held = attempts.iter().filter_map(|attempt| {
            let Connection {
                workspace_id,
                member_id,
                connection_id,
                ..
            } = attempt.held.as_ref()?.connection.clone();
            Some(Waiting {
                prepared: attempt.prepared.clone(),
                tool: attempt.tool,
                folder: attempt.folder.path.to_string_lossy().into_owned(),
                project_id: attempt.project_id.clone(),
                workspace_id,
                member_id,
                connection_id,
            })
        });
        held.collect()
    }
}

// ---- running -----------------------------------------------------------------------------------

/// `oort` gives one request 30 seconds and its lock another 30, and macOS may ask the person about the keychain.
const OORT_LIMIT: Duration = Duration::from_secs(120);
const CLAUDE_LIMIT: Duration = agent_port::COMMAND_TIMEOUT;
const LIST_LIMIT: Duration = Duration::from_secs(10);
const POLL_EVERY: Duration = Duration::from_millis(25);

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub oort: Duration,
    pub claude: Duration,
    pub list: Duration,
}

/// What this needs from the Mac. Tests hand in their own.
pub struct Machine<'a> {
    pub home: &'a Path,
    /// The app's environment, before [`child_env`].
    pub env: &'a [(OsString, OsString)],
    pub search_path: &'a OsString,
    pub oort: Result<PathBuf, Refusal>,
    /// The server this sign-in is pinned to. Asked only when it is needed: it is in the keychain.
    pub server: &'a dyn Fn() -> Option<String>,
    pub limits: Limits,
}

impl Machine<'_> {
    fn oort(&self) -> Result<&Path, Blocked> {
        match &self.oort {
            Ok(path) => Ok(path),
            Err(Refusal::Missing) => Err(Blocked::NoTool),
            Err(Refusal::AppMoved) => Err(Blocked::ReopenApp),
            Err(Refusal::TemporaryPlace | Refusal::PathNotAllowed) => Err(Blocked::MoveApp),
        }
    }

    fn server(&self) -> Option<String> {
        (self.server)().as_deref().and_then(allowed_server)
    }

    fn notes(&self) -> NotesFile {
        NotesFile::under(self.home)
    }
}

/// ADR-0191 D2's list, and what would point `oort` or the tool at something the person did not choose here. With the two
/// profile folders gone C2 and C4 always reach the tool's own settings.
fn child_env(machine: &Machine<'_>) -> Vec<(OsString, OsString)> {
    let kept = |key: &str| {
        !key.starts_with("OORT_")
            && !key.starts_with("GIT_")
            && !["PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].contains(&key)
            && !harness_path::STRIPPED_ENV.contains(&key)
    };
    machine
        .env
        .iter()
        .filter(|(key, _)| key.to_str().is_some_and(kept))
        .cloned()
        .chain([("PATH".into(), machine.search_path.clone())])
        .collect()
}

/// The one place a program is started: by its absolute path, without a shell, its errors thrown away.
fn start(
    program: &Path,
    args: Vec<OsString>,
    folder: &Path,
    machine: &Machine<'_>,
    stdin: Stdio,
    stdout: Stdio,
) -> Option<Child> {
    if !program.is_absolute() {
        return None;
    }
    Command::new(program)
        .args(args)
        .env_clear()
        .envs(child_env(machine))
        .current_dir(folder)
        .stdin(stdin)
        .stdout(stdout)
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .ok()
}

fn group_of(child: &Child) -> i32 {
    i32::try_from(child.id()).unwrap_or(0)
}

fn kill_group(group: i32) {
    if group > 1 {
        // SAFETY: a plain call on the group of a child this process started and has not reaped.
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ended {
    Exit(i32),
    /// It ran and was ended: too long, or stopped.
    Cut,
    NotStarted,
}

impl Ended {
    fn code(self) -> Option<i32> {
        match self {
            Ended::Exit(code) => Some(code),
            _ => None,
        }
    }
}

impl Turn<'_> {
    fn say(&self, step: Step, state: Going, server: &str) {
        let line = shown(step, server);
        (self.say)(Said { step, state, line });
    }

    /// Run one of the four and look at its exit code.
    fn run(
        &self,
        step: Step,
        blanks: &Blanks<'_>,
        claude: Option<&Path>,
        folder: &Path,
        value: Option<&str>,
    ) -> Ended {
        let machine = self.machine;
        let row = command(step);
        let (program, limit) = match (row.runs, claude) {
            (Runs::Oort, _) => (blanks.oort, machine.limits.oort),
            (Runs::Claude, Some(claude)) => (claude, machine.limits.claude),
            (Runs::Claude, None) => return Ended::NotStarted,
        };
        let stdin = if value.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        };
        let mut child = {
            let mut slot = self.desk.slot();
            if slot.stopped {
                return Ended::NotStarted;
            }
            let args = blanks.argv(row.args);
            let Some(child) = start(program, args, folder, machine, stdin, Stdio::null()) else {
                return Ended::NotStarted;
            };
            slot.group = Some(group_of(&child));
            child
        };
        if let (Some(value), Some(mut stdin)) = (value, child.stdin.take()) {
            // One line, then closed. A program that is gone already is an exit code below.
            let _ = stdin.write_all(format!("{value}\n").as_bytes());
        }
        let deadline = Instant::now() + limit;
        loop {
            {
                let mut slot = self.desk.slot();
                match child.try_wait() {
                    Ok(Some(status)) => {
                        slot.group = None;
                        return status.code().map_or(Ended::Cut, Ended::Exit);
                    }
                    Ok(None) if Instant::now() < deadline => {}
                    _ => {
                        kill_group(group_of(&child));
                        let _ = child.wait();
                        slot.group = None;
                        return Ended::Cut;
                    }
                }
            }
            std::thread::sleep(POLL_EVERY);
        }
    }
}

/// Ask `oort` what is attached on this Mac. None is "not known" and never "nothing".
fn read_list(oort: &Path, machine: &Machine<'_>) -> Option<List> {
    let (args, home) = (Blanks::of(oort).argv(LIST), machine.home);
    let mut child = start(oort, args, home, machine, Stdio::null(), Stdio::piped())?;
    let mut stdout = child.stdout.take()?;
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let mut most = stdout.by_ref().take(LIST_MAX as u64 + 1);
        let all = most.read_to_end(&mut bytes).is_ok() && bytes.len() <= LIST_MAX;
        // The rest is thrown away, so that the program can end.
        let _ = std::io::copy(&mut stdout, &mut std::io::sink());
        let _ = send.send(all.then_some(bytes));
    });
    let deadline = Instant::now() + machine.limits.list;
    let ended = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(POLL_EVERY),
            _ => {
                kill_group(group_of(&child));
                let _ = child.wait();
                break false;
            }
        }
    };
    let bytes = receive
        .recv_timeout(Duration::from_secs(1))
        .ok()
        .flatten()?;
    if ended {
        List::parse(&bytes)
    } else {
        None
    }
}

// ---- looking before anything is made -----------------------------------------------------------

/// What an attaching is for.
struct Wanted {
    tool: Tool,
    /// Compared with the list. It is in no command.
    project_id: String,
}

/// What `oort` ends with when the server does not know the connection any more: it was ended in the settings, or by a new
/// password, while its value waited here. 「다시」 with that value would end like this for ever.
const CONNECTION_IS_OVER: i32 = 3;

/// Everything that can stand in the way, looked at before a connection is made on the server, and once more right before the
/// commands run.
struct Look {
    oort: PathBuf,
    claude: Option<PathBuf>,
    server: String,
    folder: Chosen,
    list: List,
}

impl Look {
    fn at(wanted: &Wanted, folder: &str, machine: &Machine<'_>) -> Result<Look, Blocked> {
        let oort = machine.oort()?.to_path_buf();
        let claude = match wanted.tool {
            Tool::ClaudeCode => Some(
                harness_path::find_on_path("claude", machine.search_path)
                    .ok_or(Blocked::NoClaude)?,
            ),
            Tool::Codex => None,
        };
        let server = machine.server().ok_or(Blocked::Server)?;
        let folder = choose(folder, machine.home)?;
        // Written, not only opened: once the connection exists its number has to go somewhere.
        if !machine.notes().update(|_| {}) {
            return Err(Blocked::NotesUnwritable);
        }
        if !agent_port::Store::under_home(machine.home).is_legacy_retired() {
            return Err(Blocked::OldEntry);
        }
        let list = read_list(&oort, machine).ok_or(Blocked::ListUnreadable)?;
        let look = Look {
            oort,
            claude,
            server,
            folder,
            list,
        };
        let elsewhere = |row: &Attached| row.state == Standing::On && !look.is_ours(row, wanted);
        if look.here().any(elsewhere) {
            return Err(Blocked::OtherProject);
        }
        Ok(look)
    }

    fn here(&self) -> impl Iterator<Item = &Attached> {
        let folder = self.folder.id;
        self.list.rows.iter().filter(move |row| row.is_in(folder))
    }

    fn is_ours(&self, row: &Attached, wanted: &Wanted) -> bool {
        row.server == self.server && row.project_id == wanted.project_id
    }

    /// Is this tool attached here already? Asked of the list, so the answer is the same after the app was closed.
    fn stands(&self, wanted: &Wanted) -> bool {
        self.here().any(|row| {
            row.tool == wanted.tool.into() && row.state == Standing::On && self.is_ours(row, wanted)
        })
    }

    /// `oort` attaches nothing where another account's row stands (ADR-0216 D32). A preparation does not say who asks, so
    /// before the connection is made it is the page that tells, from `rows`.
    fn is_anothers(&self, connection: &Connection) -> bool {
        self.here()
            .any(|row| row.state == Standing::On && !row.is_of(connection))
    }

    /// The rows an attaching may put out, by `oort`'s own rule: this tool's, and another tool's that is of no use and not
    /// of the same account and project. `oort` knows a moved repository by its mark, and the list does not say which row
    /// that is: every row of no use is counted, and one that still stands afterwards is struck off again.
    fn replaced(&self, wanted: &Wanted, connection: &Connection) -> Vec<Connection> {
        let is_out = |row: &&Attached| {
            let is_this_tools = row.tool == wanted.tool.into();
            match row.state {
                Standing::On => is_this_tools && row.is_in(self.folder.id),
                _ => is_this_tools || !(self.is_ours(row, wanted) && row.is_of(connection)),
            }
        };
        self.list
            .rows
            .iter()
            .filter(is_out)
            .map(Attached::connection)
            .collect()
    }

    fn blanks(&self) -> Blanks<'_> {
        Blanks {
            server: &self.server,
            ..Blanks::of(&self.oort)
        }
    }
}

pub fn prepare(
    request: &PrepareRequest,
    machine: &Machine<'_>,
    desk: &RepoAttach,
) -> PrepareAnswer {
    let blocked = |reason| PrepareAnswer::Blocked { reason };
    let Some(project_id) = id(&request.project_id) else {
        return blocked(Blocked::OtherProject);
    };
    let wanted = Wanted {
        tool: request.tool,
        project_id,
    };
    let look = match Look::at(&wanted, &request.folder, machine) {
        Ok(look) => look,
        Err(reason) => return blocked(reason),
    };
    let prepared = uuid::Uuid::new_v4().to_string();
    let answer = PrepareAnswer::Ready {
        prepared: prepared.clone(),
        reach: look.folder.reach,
        rows: look.here().cloned().collect(),
    };
    let mut attempts = desk.attempts();
    // One window prepares one attaching. What has a value waits for 「다시」 and stays.
    attempts.retain(|attempt| attempt.held.is_some());
    attempts.push(Attempt {
        prepared,
        tool: wanted.tool,
        folder: look.folder,
        server: look.server,
        project_id: wanted.project_id,
        held: None,
    });
    answer
}

/// Take the value of a connection that was just made. False: it was not taken, and the page ends the connection. Its number is
/// written down either way, before anything else.
pub fn hold(request: HoldRequest, machine: &Machine<'_>, desk: &RepoAttach) -> bool {
    let (Some(connection_id), Some(workspace_id), Some(member_id), Some(server)) = (
        id(&request.connection_id),
        id(&request.workspace_id),
        id(&request.member_id),
        machine.server(),
    ) else {
        return false;
    };
    let connection = Connection {
        server,
        workspace_id,
        member_id,
        connection_id,
    };
    // First: whoever looks for leftovers sees the number together with its value, or neither.
    let mut attempts = desk.attempts();
    if !machine
        .notes()
        .update(|notes| notes.add(connection.clone()))
    {
        return false;
    }
    let Some(at) = attempts
        .iter()
        .position(|attempt| attempt.prepared == request.prepared && attempt.held.is_none())
    else {
        return false;
    };
    if attempts[at].server != connection.server || !agent_port::is_connection_value(&request.value)
    {
        return false;
    }
    let (tool, folder) = (attempts[at].tool, attempts[at].folder.id);
    attempts[at].held = Some(Held {
        value: request.value,
        connection,
    });
    // An older value for the same folder and tool has nothing left to do.
    attempts.retain(|attempt| {
        attempt.prepared == request.prepared || attempt.tool != tool || attempt.folder.id != folder
    });
    true
}

/// 「붙이기」 and 「다시」.
pub fn run(
    request: &RunRequest,
    machine: &Machine<'_>,
    desk: &RepoAttach,
    say: &dyn Fn(Said),
) -> Answer {
    let Some(turn) = desk.turn(machine, say) else {
        return Answer::bare(Outcome::Busy);
    };
    let found = desk
        .attempts()
        .iter()
        .find(|attempt| attempt.prepared == request.prepared)
        .map(|attempt| {
            let held = attempt.held.as_ref();
            let held = held.map(|held| (held.value.clone(), held.connection.clone()));
            let wanted = Wanted {
                tool: attempt.tool,
                project_id: attempt.project_id.clone(),
            };
            (wanted, attempt.folder.clone(), attempt.server.clone(), held)
        });
    let Some((wanted, folder, server, held)) = found else {
        return Answer::bare(Outcome::Unknown);
    };
    let look = match Look::at(&wanted, &folder.path.to_string_lossy(), machine) {
        Ok(look) if look.server != server => return Answer::blocked(Blocked::Server),
        Ok(look) if look.folder.id != folder.id => return Answer::blocked(Blocked::FolderUnusable),
        Ok(look) => look,
        Err(reason) => return Answer::blocked(reason),
    };
    let mut list = Some(look.list.clone());
    if let Some((value, connection)) = held {
        if look.is_anothers(&connection) {
            return Answer::blocked(Blocked::OtherAccount);
        }
        match turn.attach(&look, &wanted, value, &connection) {
            Ok(after) => list = after,
            Err(NotAttached::NotesUnwritable) => {
                return Answer::blocked(Blocked::NotesUnwritable);
            }
            Err(NotAttached::Ended(ended, after)) => {
                // Without its value the next 「다시」 asks for the password and gets a new one.
                if ended == Ended::Exit(CONNECTION_IS_OVER) {
                    desk.drop_value(&request.prepared);
                }
                return Answer {
                    exit: ended.code(),
                    list: Some(listed(after, machine, desk)),
                    ..Answer::bare(Outcome::NotAttached)
                };
            }
        }
        // It is attached: the value has nothing left to do. The preparation stays, so that 「다시」 can finish the rest.
        desk.drop_value(&request.prepared);
    } else if !look.stands(&wanted) {
        return Answer::bare(Outcome::NeedsValue);
    }
    let added = match wanted.tool {
        Tool::ClaudeCode => turn.add_to_claude(&look),
        Tool::Codex => Ok(()),
    };
    if added.is_ok() {
        desk.attempts()
            .retain(|attempt| attempt.prepared != request.prepared);
    }
    let list = Some(listed(list, machine, desk));
    match added {
        Ok(()) => Answer {
            list,
            ..Answer::bare(Outcome::Attached)
        },
        Err(ended) => Answer {
            exit: ended.code(),
            by_hand: Some(shown(Step::Remove, "")),
            list,
            ..Answer::bare(Outcome::ToolFailed)
        },
    }
}

enum NotAttached {
    NotesUnwritable,
    /// How C1 ended, and the list after it.
    Ended(Ended, Option<List>),
}

impl Turn<'_> {
    /// C1, and the look at the list that alone says it worked.
    fn attach(
        &self,
        look: &Look,
        wanted: &Wanted,
        value: String,
        connection: &Connection,
    ) -> Result<Option<List>, NotAttached> {
        let step = Step::Attach;
        let notes = self.machine.notes();
        let mut old = look.replaced(wanted, connection);
        old.retain(|one| one.connection_id != connection.connection_id);
        if !notes.update(|notes| old.iter().cloned().for_each(|one| notes.add(one))) {
            return Err(NotAttached::NotesUnwritable);
        }
        self.say(step, Going::Running, &look.server);
        let folder = &look.folder.path;
        let ended = self.run(step, &look.blanks(), None, folder, Some(&value));
        drop(value);
        let list = read_list(&look.oort, self.machine);
        let is_new = |row: &Attached| {
            row.connection() == *connection
                && row.tool == wanted.tool.into()
                && row.project_id == wanted.project_id
                && row.state == Standing::On
                && row.is_in(look.folder.id)
        };
        let is_there = list
            .as_ref()
            .is_some_and(|list| list.rows.iter().any(is_new));
        let worked = ended == Ended::Exit(0) && is_there;
        notes.update(|notes| {
            if worked {
                notes.drop_number(&connection.connection_id);
            }
            // What still stands was not replaced: there is nothing to end.
            let still = |one: &&Connection| {
                let list = list.as_ref();
                list.is_some_and(|list| list.row(&one.connection_id).is_some())
            };
            old.iter()
                .filter(still)
                .for_each(|one| notes.drop_number(&one.connection_id));
        });
        if worked {
            self.say(step, Going::Done, &look.server);
            Ok(list)
        } else {
            self.say(step, Going::Failed, &look.server);
            Err(NotAttached::Ended(ended, list))
        }
    }

    /// C2, once for every folder, and before it C4 for an entry this app put in and that no longer leads anywhere.
    fn add_to_claude(&self, look: &Look) -> Result<(), Ended> {
        let file = self.machine.notes();
        let notes = file.read().ok_or(Ended::NotStarted)?;
        let ours = look.oort.to_string_lossy().into_owned();
        if !notes.me && notes.claude.as_ref() == Some(&ours) {
            return Ok(());
        }
        let claude = look.claude.as_deref();
        if notes.me || notes.claude.is_some() {
            self.remove_from_claude(claude, &look.oort);
        }
        let step = Step::Add;
        self.say(step, Going::Running, "");
        let ended = self.run(step, &look.blanks(), claude, self.machine.home, None);
        if ended == Ended::Exit(0) && file.update(|notes| notes.claude = Some(ours)) {
            self.say(step, Going::Done, "");
            Ok(())
        } else {
            self.say(step, Going::Failed, "");
            Err(ended)
        }
    }

    /// C4. Once it ran the note goes, whatever it ended with: the person may have removed the entry first, and a note that
    /// stayed would keep C2 from ever putting it back.
    fn remove_from_claude(&self, claude: Option<&Path>, oort: &Path) {
        let step = Step::Remove;
        self.say(step, Going::Running, "");
        let ended = self.run(step, &Blanks::of(oort), claude, self.machine.home, None);
        if ended != Ended::NotStarted {
            self.machine.notes().update(|notes| {
                notes.claude = None;
                notes.me = false;
            });
        }
        let done = ended == Ended::Exit(0);
        self.say(step, if done { Going::Done } else { Going::Failed }, "");
    }
}

/// 「떼기」: C3, and C4 when that was the last Claude Code row of anybody on this Mac.
pub fn detach(request: &ConnectionRequest, machine: &Machine<'_>, desk: &RepoAttach) -> Answer {
    let Some(connection_id) = id(&request.connection_id) else {
        return Answer::bare(Outcome::Unknown);
    };
    let Some(turn) = desk.turn(machine, &|_| {}) else {
        return Answer::bare(Outcome::Busy);
    };
    let was_held = desk.is_held(&connection_id);
    desk.attempts().retain(|attempt| {
        let held = attempt.held.as_ref();
        held.is_none_or(|held| held.connection.connection_id != connection_id)
    });
    let oort = match machine.oort() {
        Ok(oort) => oort,
        Err(reason) => return Answer::blocked(reason),
    };
    let Some(before) = read_list(oort, machine) else {
        return Answer::blocked(Blocked::ListUnreadable);
    };
    let row = before.row(&connection_id);
    if row.is_none() && !before.changing.contains(&connection_id) {
        // It never became a row: the value was all there was here.
        let outcome = if was_held {
            Outcome::Detached
        } else {
            Outcome::Unknown
        };
        return Answer {
            list: Some(listed(Some(before), machine, desk)),
            ..Answer::bare(outcome)
        };
    }
    let notes = machine.notes();
    // `oort` takes the row out whether or not the server answered, and with it goes whose it was.
    if row.is_some_and(|row| !notes.update(|notes| notes.add(row.connection()))) {
        return Answer::blocked(Blocked::NotesUnwritable);
    }
    let blanks = Blanks {
        connection: &connection_id,
        ..Blanks::of(oort)
    };
    let ended = turn.run(Step::Detach, &blanks, None, machine.home, None);
    let after = read_list(oort, machine);
    let stands = after
        .as_ref()
        .map(|list| list.row(&connection_id).is_some());
    let gone = stands == Some(false);
    if stands == Some(true) || (gone && ended == Ended::Exit(0)) {
        notes.update(|notes| notes.drop_number(&connection_id));
    }
    let is_claude = |row: &Attached| row.tool == RowTool::ClaudeCode;
    let none_left = after
        .as_ref()
        .is_some_and(|list| !list.rows.iter().any(is_claude));
    if none_left && notes.read().is_some_and(|notes| notes.claude.is_some()) {
        let claude = harness_path::find_on_path("claude", machine.search_path);
        turn.remove_from_claude(claude.as_deref(), oort);
    }
    Answer {
        exit: ended.code(),
        list: Some(listed(after, machine, desk)),
        ..Answer::bare(if gone {
            Outcome::Detached
        } else {
            Outcome::NotDetached
        })
    }
}

pub fn list(machine: &Machine<'_>, desk: &RepoAttach) -> Listed {
    let quiet = desk.quiet();
    let oort = machine.oort().ok();
    let read = oort.and_then(|oort| read_list(oort, machine));
    let mut listed = listed(read, machine, desk);
    // With a command on in between, the list and the notes are of two moments: a number in use could look left over.
    if quiet.is_none() || desk.quiet() != quiet {
        listed.leftovers.clear();
    }
    listed
}

fn listed(list: Option<List>, machine: &Machine<'_>, desk: &RepoAttach) -> Listed {
    let oort = machine.oort();
    let path = oort.ok().map(|path| path.to_string_lossy().into_owned());
    let notes = machine.notes().read().unwrap_or_default();
    let entry = |noted: &Option<String>| match noted {
        None => Entry::None,
        Some(_) if *noted == path => Entry::Here,
        Some(_) => Entry::Elsewhere,
    };
    let leftovers = leftovers_of(list.as_ref(), &notes, machine, desk);
    let readable = list.is_some();
    let list = list.unwrap_or_default();
    Listed {
        blocked: oort.err(),
        readable,
        rows: list.rows,
        changing: list.changing,
        claude: entry(&notes.claude),
        codex: entry(&notes.codex),
        waiting: desk.waiting(),
        leftovers,
        oort: path,
    }
}

/// What may be ended now. A number that stands in the list is in use, one that has its value waits for 「다시」, and when the
/// list is not known nobody can tell.
fn leftovers_of(
    list: Option<&List>,
    notes: &Notes,
    machine: &Machine<'_>,
    desk: &RepoAttach,
) -> Vec<Leftover> {
    let (Some(list), false) = (list, notes.to_end.is_empty()) else {
        return Vec::new();
    };
    let server = machine.server();
    let over = |one: &&Connection| {
        server.as_ref() == Some(&one.server)
            && list.row(&one.connection_id).is_none()
            && !desk.is_held(&one.connection_id)
    };
    let leftover = |one: &Connection| Leftover {
        workspace_id: one.workspace_id.clone(),
        member_id: one.member_id.clone(),
        connection_id: one.connection_id.clone(),
    };
    notes.to_end.iter().filter(over).map(leftover).collect()
}

/// For the sign-in, when no window asks for the list. Runs nothing where nothing is written down.
pub fn leftovers(machine: &Machine<'_>, desk: &RepoAttach) -> Vec<Leftover> {
    let notes = machine.notes().read().unwrap_or_default();
    if notes.to_end.is_empty() || desk.quiet().is_none() {
        return Vec::new();
    }
    list(machine, desk).leftovers
}

/// The page ended this one on the server.
pub fn ended(request: &ConnectionRequest, home: &Path) -> bool {
    id(&request.connection_id)
        .is_some_and(|number| NotesFile::under(home).update(|notes| notes.drop_number(&number)))
}

/// The person copied the lines for Codex and closed the window. No command puts them in, so this is all there is to go by.
pub fn codex_placed(machine: &Machine<'_>) -> bool {
    machine.oort().is_ok_and(|oort| {
        let oort = oort.to_string_lossy().into_owned();
        machine.notes().update(|notes| notes.codex = Some(oort))
    })
}

// ---- what a test build of D3-j left ------------------------------------------------------------

/// `<connection id>.entry` and `staged-<id>.entry`: everything but the value.
#[derive(Deserialize)]
struct MeEntry {
    #[serde(default)]
    connection_id: Option<String>,
    origin: String,
    workspace_id: String,
    member_id: String,
    #[serde(default)]
    added_by_app: bool,
}

/// When the app starts, and running nothing: the numbers go to 「끊을 것」, a note without a value says that the tool has the old
/// entry, and only then the folder with the values goes. If the notes cannot be written it stays for the next start.
pub fn retire_me_values(home: &Path) {
    let folder = home.join("Library/Application Support/oort/dev-mcp-me");
    let Ok(files) = std::fs::read_dir(&folder) else {
        return;
    };
    let mut connections = Vec::new();
    let mut in_tool = false;
    for path in files.flatten().map(|file| file.path()) {
        if path.extension().is_none_or(|kind| kind != "entry") {
            continue;
        }
        let name = path.file_stem().and_then(|name| name.to_str());
        let read = std::fs::read(&path).unwrap_or_default();
        let Ok(entry) = serde_json::from_slice::<MeEntry>(&read) else {
            continue;
        };
        in_tool |= entry.added_by_app;
        let number = entry.connection_id.as_deref().or(name).and_then(id);
        if let (Some(connection_id), Some(workspace_id), Some(member_id), Some(server)) = (
            number,
            id(&entry.workspace_id),
            id(&entry.member_id),
            allowed_server(&entry.origin),
        ) {
            connections.push(Connection {
                server,
                workspace_id,
                member_id,
                connection_id,
            });
        }
    }
    let written = NotesFile::under(home).update(|notes| {
        connections.into_iter().for_each(|one| notes.add(one));
        notes.me |= in_tool;
    });
    if written {
        let _ = std::fs::remove_dir_all(&folder);
    }
}

// ---- the page's commands -----------------------------------------------------------------------

/// The Mac as it is now, for one request.
async fn on_this_mac<T: Send + 'static>(
    work: impl FnOnce(&Machine<'_>) -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = crate::harness_profile::current_home()?;
        let env: Vec<_> = std::env::vars_os().collect();
        let search_path = harness_path::current_search_path();
        Ok(work(&Machine {
            home: &home,
            env: &env,
            search_path: &search_path,
            oort: crate::bundled_oort::locate(),
            server: &|| crate::keychain::active_pinned_origin().ok().flatten(),
            limits: Limits {
                oort: OORT_LIMIT,
                claude: CLAUDE_LIMIT,
                list: LIST_LIMIT,
            },
        }))
    })
    .await
    .map_err(|_| "repo attach task failed".to_string())?
}

#[tauri::command]
pub async fn repo_attach_list(desk: tauri::State<'_, RepoAttach>) -> Result<Listed, String> {
    let desk = desk.inner().clone();
    on_this_mac(move |machine| list(machine, &desk)).await
}

#[tauri::command]
pub async fn repo_attach_prepare(
    desk: tauri::State<'_, RepoAttach>,
    request: PrepareRequest,
) -> Result<PrepareAnswer, String> {
    let desk = desk.inner().clone();
    on_this_mac(move |machine| prepare(&request, machine, &desk)).await
}

#[tauri::command]
pub async fn repo_attach_hold(
    desk: tauri::State<'_, RepoAttach>,
    request: HoldRequest,
) -> Result<bool, String> {
    let desk = desk.inner().clone();
    on_this_mac(move |machine| hold(request, machine, &desk)).await
}

#[tauri::command]
pub async fn repo_attach_run(
    desk: tauri::State<'_, RepoAttach>,
    request: RunRequest,
    on_step: tauri::ipc::Channel<Said>,
) -> Result<Answer, String> {
    let desk = desk.inner().clone();
    on_this_mac(move |machine| {
        run(&request, machine, &desk, &|said| {
            let _ = on_step.send(said);
        })
    })
    .await
}

#[tauri::command]
pub async fn repo_attach_detach(
    desk: tauri::State<'_, RepoAttach>,
    request: ConnectionRequest,
) -> Result<Answer, String> {
    let desk = desk.inner().clone();
    on_this_mac(move |machine| detach(&request, machine, &desk)).await
}

/// The pane was closed.
#[tauri::command]
pub async fn repo_attach_stop(desk: tauri::State<'_, RepoAttach>) -> Result<(), String> {
    desk.stop();
    Ok(())
}

/// Signed out, or another account.
#[tauri::command]
pub async fn repo_attach_forget(desk: tauri::State<'_, RepoAttach>) -> Result<(), String> {
    desk.forget();
    Ok(())
}

#[tauri::command]
pub async fn repo_attach_codex_placed() -> Result<bool, String> {
    on_this_mac(codex_placed).await
}

#[tauri::command]
pub async fn repo_attach_leftovers(
    desk: tauri::State<'_, RepoAttach>,
) -> Result<Vec<Leftover>, String> {
    let desk = desk.inner().clone();
    on_this_mac(move |machine| leftovers(machine, &desk)).await
}

#[tauri::command]
pub async fn repo_attach_ended(request: ConnectionRequest) -> Result<bool, String> {
    on_this_mac(move |machine| ended(&request, machine.home)).await
}

#[cfg(test)]
mod tests;
