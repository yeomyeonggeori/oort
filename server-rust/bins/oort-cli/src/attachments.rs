//! The list of folders attached on this computer, and the credentials that belong to its rows (ADR-0216 증보 D31 · D32).
//!
//! * **One list, one place**: `<the account's home>/.config/oort/attachments.json`, with its lock and its file-stored
//!   credentials beside it. No environment variable moves it (`crate::account`). The one login (`crate::store`) keeps its
//!   own place, key and lock, byte for byte.
//! * **A list that cannot be read is not an empty list.** Only "no such file" is; anything else (damaged, too open, a
//!   link, a newer version) is an error every caller treats as closed.
//! * **A credential is used only when all eight of its marks match its row** ([`Attachments::load`]), wherever it is kept.
//! * **What an attaching is doing is written down before it does it** ([`Changing`]). One that was cut off is tidied by the
//!   next command that changes the list, and only what no row speaks with is ever touched for it ([`List::use_of`]).

use std::path::{Path, PathBuf};

use clap::ValueEnum;
use serde::{Deserialize, Serialize};

use crate::error::CliError;
use crate::output::now_ms;
use crate::secret::Secret;
use crate::store::{
    keychain_vault, private_dir_exists, read_private_file, write_private_file, Credential,
    FileLock, FileVault, Form, StorageKind, Vault, MAX_FILE_BYTES,
};

/// The version of the list this build writes and the newest it reads.
const VERSION: u32 = 1;
/// `oort attached --json`.
pub const SCHEMA: &str = "oort.cli.attached.v1";

/// The tool a connection was made for: the server's own six labels (`momo_auth::DevTool`, tied to these by
/// `tests/wire_constants.rs`), typed the same on the command line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    #[value(name = "claude_code")]
    ClaudeCode,
    #[value(name = "codex")]
    Codex,
    #[value(name = "cli")]
    Cli,
    #[value(name = "other")]
    Other,
    #[value(name = "grok_build")]
    GrokBuild,
    #[value(name = "antigravity")]
    Antigravity,
}

impl Tool {
    pub const ALL: [Tool; 6] = [
        Tool::ClaudeCode,
        Tool::Codex,
        Tool::Cli,
        Tool::Other,
        Tool::GrokBuild,
        Tool::Antigravity,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Tool::ClaudeCode => "claude_code",
            Tool::Codex => "codex",
            Tool::Cli => "cli",
            Tool::Other => "other",
            Tool::GrokBuild => "grok_build",
            Tool::Antigravity => "antigravity",
        }
    }

    pub fn from_label(label: &str) -> Option<Tool> {
        Tool::ALL.into_iter().find(|tool| tool.as_str() == label)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RowState {
    On,
    /// The server ended the connection. The row stays until it is detached or attached again.
    Ended,
}

/// One (folder, tool). No secret is in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Row {
    /// The attached folder's real path when it was attached.
    pub folder: String,
    /// The same folder seen from the repository's own: `""` for that one, `apps/web` below it.
    pub place: String,
    /// The repository's `.git` folder; the folder itself where `.git` is a file (a linked worktree, a submodule) or
    /// where there is no repository.
    pub root: String,
    /// What `root` was, by the file system's word (`crate::folder::mark`): a new repository of the same name differs.
    pub root_id: String,
    pub tool: Tool,
    pub server: String,
    pub workspace_id: String,
    pub member_id: String,
    pub project_id: String,
    pub connection_id: String,
    pub storage: StorageKind,
    pub state: RowState,
    pub attached_at_ms: i64,
}

impl Row {
    /// The key of its credential: `<server>|<workspace>|<connection>`, which the one login's key can never be.
    fn account(&self) -> String {
        format!(
            "{}|{}|{}",
            self.server, self.workspace_id, self.connection_id
        )
    }

    /// Same server, workspace, member and project.
    pub fn same_project(&self, other: &Row) -> bool {
        self.server == other.server
            && self.workspace_id == other.workspace_id
            && self.member_id == other.member_id
            && self.project_id == other.project_id
    }

    /// The folder `place` is counted from.
    pub fn root_folder(&self) -> &Path {
        let root = Path::new(&self.root);
        if self.root_id.starts_with(crate::folder::GIT_MARK) {
            root.parent().unwrap_or(root)
        } else {
            root
        }
    }

    /// Could this build have written it? What it did not write, it does not half-believe.
    fn is_sound(&self) -> bool {
        let id = |text: &str| {
            uuid::Uuid::parse_str(text).is_ok_and(|id| id.hyphenated().to_string() == text)
        };
        let place_ok = self.place.is_empty()
            || self
                .place
                .split('/')
                .all(|name| !matches!(name, "" | "." | ".."));
        let folder = if self.place.is_empty() {
            self.root_folder().to_path_buf()
        } else {
            self.root_folder().join(&self.place)
        };
        crate::api::parse_server(&self.server).is_ok_and(|server| server == self.server)
            && [
                &self.workspace_id,
                &self.member_id,
                &self.project_id,
                &self.connection_id,
            ]
            .into_iter()
            .all(|text| id(text))
            && place_ok
            && [&self.folder, &self.root]
                .into_iter()
                .all(|path| path.starts_with('/') && crate::output::is_plain(path))
            && crate::output::is_plain(&self.place)
            && folder.as_path() == Path::new(&self.folder)
            && crate::folder::is_mark(&self.root_id)
            && (!self.root_id.starts_with(crate::folder::GIT_MARK) || self.root.ends_with("/.git"))
            && self.attached_at_ms > 0
    }
}

/// An attaching that is under way (ADR-0216 증보 D36): written before the credential is saved, and gone when nothing of it
/// is left to do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Changing {
    /// What is being put in, until its row is written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new: Option<Coming>,
    /// The rows it takes the place of: once they are rows no more, their connections are ended and forgotten.
    pub old: Vec<Row>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Coming {
    /// A card is still the person's to use again. A login was made for this alone, and nobody else has it.
    pub form: Form,
    pub row: Row,
}

/// One connection of a [`Changing`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Part {
    pub row: Row,
    /// `Some`: it never became a row.
    pub coming: Option<Form>,
}

/// What the credential kept for a connection in one place is to the rows of the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Use {
    /// A row speaks with this very one.
    Row,
    /// A row speaks with the same connection and keeps it in the other place: this one is a copy.
    Copy,
    /// No row's.
    Nobodys,
}

/// What came of a connection no row speaks with, before its [`Part`] is taken out ([`Attachments::settle`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fate {
    /// Over on the server, or nothing the server has to be told.
    Over,
    /// The server could not be asked with what is kept, and never will be: the number is all there is to show.
    Unknown,
    /// Not asked, or not reached: another time.
    Later,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct List {
    v: u32,
    pub attachments: Vec<Row>,
    pub changing: Vec<Changing>,
}

impl Default for List {
    fn default() -> List {
        List {
            v: VERSION,
            attachments: Vec::new(),
            changing: Vec::new(),
        }
    }
}

/// How a row stands right now, for `oort attached` (D37).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    On,
    Ended,
    /// The repository at that place is another one, was moved, or a name on the way is a link now.
    Changed,
    /// The folder is not there.
    Missing,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachedDoc<'a> {
    schema: &'static str,
    attached: Vec<AttachedRow<'a>>,
    /// Connections a cut-off attaching left behind and no row speaks with: `oort logout --connection` ends one.
    changing: Vec<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachedRow<'a> {
    folder: &'a str,
    tool: Tool,
    server: &'a str,
    workspace_id: &'a str,
    member_id: &'a str,
    project_id: &'a str,
    connection_id: &'a str,
    attached_at_ms: i64,
    state: Standing,
}

impl Changing {
    fn parts(&self) -> impl Iterator<Item = Part> + '_ {
        let new = self.new.iter().map(|coming| Part {
            row: coming.row.clone(),
            coming: Some(coming.form),
        });
        new.chain(self.old.iter().map(|row| Part {
            row: row.clone(),
            coming: None,
        }))
    }

    fn rows(&self) -> impl Iterator<Item = &Row> {
        self.new
            .iter()
            .map(|coming| &coming.row)
            .chain(self.old.iter())
    }

    fn rows_mut(&mut self) -> impl Iterator<Item = &mut Row> {
        self.new
            .iter_mut()
            .map(|coming| &mut coming.row)
            .chain(self.old.iter_mut())
    }
}

impl List {
    /// Everything there is a note about, each once. One that was to be ended stays that, whatever was tried with it since.
    pub fn parts(&self) -> Vec<Part> {
        let mut parts: Vec<Part> = Vec::new();
        for part in self.changing.iter().flat_map(Changing::parts) {
            let same = |other: &&mut Part| {
                other.row.connection_id == part.row.connection_id
                    && other.row.storage == part.row.storage
            };
            match parts.iter_mut().find(same) {
                Some(known) if part.coming.is_none() => known.coming = None,
                Some(_) => {}
                None => parts.push(part),
            }
        }
        parts
    }

    /// Who the credential kept as `row`'s belongs to now. Asked before one is ended or forgotten: what a row speaks with is
    /// never touched, whatever a note says.
    pub fn use_of(&self, row: &Row) -> Use {
        let speaking = self
            .attachments
            .iter()
            .find(|other| other.connection_id == row.connection_id);
        match speaking {
            None => Use::Nobodys,
            Some(other) if other.storage == row.storage => Use::Row,
            Some(_) => Use::Copy,
        }
    }

    /// The numbers no row speaks with, each once.
    pub fn left_behind(&self) -> Vec<&Row> {
        let mut left: Vec<&Row> = Vec::new();
        for row in self.changing.iter().flat_map(Changing::rows) {
            if self.use_of(row) == Use::Nobodys
                && !left
                    .iter()
                    .any(|other| other.connection_id == row.connection_id)
            {
                left.push(row);
            }
        }
        left
    }

    /// Take the notes out that `which` picks.
    fn strike(&mut self, which: impl Fn(&Row) -> bool) {
        for step in &mut self.changing {
            if step.new.as_ref().is_some_and(|coming| which(&coming.row)) {
                step.new = None;
            }
            step.old.retain(|row| !which(row));
        }
        self.changing
            .retain(|step| step.new.is_some() || !step.old.is_empty());
    }

    /// The document `oort attached --json` prints. `standing` says how each row stands.
    pub fn document(&self, mut standing: impl FnMut(&Row) -> Standing) -> Result<String, CliError> {
        let doc = AttachedDoc {
            schema: SCHEMA,
            attached: self
                .attachments
                .iter()
                .map(|row| AttachedRow {
                    folder: &row.folder,
                    tool: row.tool,
                    server: &row.server,
                    workspace_id: &row.workspace_id,
                    member_id: &row.member_id,
                    project_id: &row.project_id,
                    connection_id: &row.connection_id,
                    attached_at_ms: row.attached_at_ms,
                    state: standing(row),
                })
                .collect(),
            changing: self
                .left_behind()
                .into_iter()
                .map(|row| row.connection_id.as_str())
                .collect(),
        };
        serde_json::to_string(&doc).map_err(|_| cannot_encode())
    }

    /// Would this list, and the document printed from it, still fit when every row has its longest state and one more
    /// attaching is under way? Asked **before** an attaching writes anything, so that a list can always be read again and
    /// everything that comes after — a row that ends, a note taken out — always has room.
    fn fits(&self) -> bool {
        let mut widest = self.clone();
        for row in &mut widest.attachments {
            row.state = RowState::Ended;
        }
        for row in widest.changing.iter_mut().flat_map(Changing::rows_mut) {
            row.state = RowState::Ended;
        }
        let longest = widest.attachments.iter().max_by_key(|row| row.folder.len());
        if let (true, Some(row)) = (widest.changing.is_empty(), longest.cloned()) {
            widest.changing.push(Changing {
                new: Some(Coming {
                    form: Form::Session,
                    row: row.clone(),
                }),
                old: vec![row.clone(), row],
            });
        }
        // Every number a note holds, shown, and the line's end.
        let numbers = widest.changing.iter().flat_map(Changing::rows).count() * 40;
        let limit = MAX_FILE_BYTES as usize;
        serde_json::to_vec(&widest).is_ok_and(|bytes| bytes.len() <= limit)
            && widest
                .document(|_| Standing::Missing)
                .is_ok_and(|text| text.len() + numbers < limit)
    }

    fn is_sound(&self) -> bool {
        let rows = &self.attachments;
        let once = |same: &dyn Fn(&Row, &Row) -> bool| {
            rows.iter()
                .enumerate()
                .all(|(index, row)| !rows[..index].iter().any(|other| same(row, other)))
        };
        rows.iter().all(Row::is_sound)
            && self
                .changing
                .iter()
                .flat_map(Changing::rows)
                .all(Row::is_sound)
            && once(&|a, b| a.folder == b.folder && a.tool == b.tool)
            && once(&|a, b| a.connection_id == b.connection_id)
    }
}

fn cannot_encode() -> CliError {
    CliError::failure("storage_io", "목록을 직렬화하지 못했어요.")
}

/// What this build could not read back is never written.
fn unsound() -> CliError {
    CliError::failure(
        "attachments_unsound",
        "목록에 적을 내용이 올바르지 않아서 아무것도 바꾸지 않았어요.",
    )
}

fn full() -> CliError {
    CliError::failure(
        "attachments_full",
        "이 컴퓨터에 붙인 폴더가 너무 많아서 더 붙이지 않았어요. 안 쓰는 폴더를 먼저 떼 주세요(`oort attached`로 볼 수 있어요).",
    )
}

/// The codes of a list that was not read: [`unreadable`], [`newer`].
pub const LIST_UNREADABLE: &str = "attachments_unreadable";
pub const LIST_NEWER: &str = "attachments_newer";

/// The file cannot be read. Never "no folder is attached".
fn unreadable(why: &str) -> CliError {
    CliError::failure(
        LIST_UNREADABLE,
        format!(
            "이 컴퓨터의 붙인 폴더 목록을 읽지 못해서 아무 연결도 쓰지 않아요({why}). 목록이 망가졌으면 \
             `oort attached --start-over`로 새로 시작할 수 있어요."
        ),
    )
}

fn newer() -> CliError {
    CliError::failure(
        LIST_NEWER,
        "이 컴퓨터의 붙인 폴더 목록이 더 새로운 oort의 것이에요. 읽지도 고치지도 않았어요. oort를 업데이트해 주세요.",
    )
}

/// What `oort attached --start-over` did.
pub enum StartedOver {
    /// The list was fine: nothing changed.
    NotNeeded,
    /// The damaged one is kept under this name.
    KeptAs(PathBuf),
}

/// `<the account's home>/.config/oort`: the list, its lock, and the credentials kept in files.
pub struct Attachments {
    home: PathBuf,
    root: PathBuf,
}

impl Attachments {
    pub fn of(account_home: Option<&Path>) -> Result<Attachments, CliError> {
        let home =
            account_home.ok_or_else(|| unreadable("계정 정보에서 홈 폴더를 찾지 못했어요"))?;
        Ok(Attachments {
            home: home.to_path_buf(),
            root: home.join(".config").join("oort"),
        })
    }

    /// The account's home: no folder at or above it is ever attached.
    pub fn home(&self) -> &Path {
        &self.home
    }

    fn list_path(&self) -> PathBuf {
        self.root.join("attachments.json")
    }

    /// The list as it is now. Makes nothing on the way.
    pub fn read(&self) -> Result<List, CliError> {
        self.read_with_bytes().map(|(list, _)| list)
    }

    /// The list, and the very bytes it was read from (`None`: there is no file) for [`Attachments::put_back`].
    pub fn read_with_bytes(&self) -> Result<(List, Option<Vec<u8>>), CliError> {
        if !private_dir_exists(&self.root).map_err(|error| unreadable(&error.message))? {
            // "Nothing there" is also the answer of a link that leads nowhere: to a disk that is out, say. Then the list
            // was not looked for.
            let above = self.home.join(".config");
            if std::fs::symlink_metadata(&above).is_ok() && std::fs::metadata(&above).is_err() {
                return Err(unreadable("~/.config가 가리키는 곳을 열지 못했어요"));
            }
            return Ok((List::default(), None));
        }
        let bytes =
            read_private_file(&self.list_path()).map_err(|error| unreadable(&error.message))?;
        let list = match &bytes {
            Some(bytes) => parse(bytes)?,
            None => List::default(),
        };
        Ok((list, bytes))
    }

    /// The lock every change of the list and every refresh of an attached credential runs under. One lock for both: two
    /// would let one credential be refreshed twice, which the server reads as theft (D2).
    pub fn lock(&self) -> Result<FileLock, CliError> {
        crate::store::ensure_private_dir(&self.root)?;
        FileLock::acquire(
            &self.root.join("attachments.lock"),
            crate::store::LOCK_TIMEOUT,
        )
    }

    /// May an attaching write `list`, and will there be room for whatever becomes of it? Asked before anything is changed.
    pub fn check(&self, list: &List) -> Result<(), CliError> {
        if !list.is_sound() {
            Err(unsound())
        } else if !list.fits() {
            Err(full())
        } else {
            Ok(())
        }
    }

    /// Put the list down whole, by renaming. The caller holds [`Attachments::lock`]. One that could not be read again is
    /// refused before the file is touched.
    pub fn write(&self, _held: &FileLock, list: &List) -> Result<(), CliError> {
        if !list.is_sound() {
            return Err(unsound());
        }
        let bytes = serde_json::to_vec(list).map_err(|_| cannot_encode())?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(full());
        }
        write_private_file(&self.list_path(), &bytes)
    }

    /// Make the file what it was, byte for byte: an attaching that failed has changed nothing.
    pub fn put_back(&self, _held: &FileLock, bytes: Option<&[u8]>) -> Result<(), CliError> {
        match bytes {
            Some(bytes) => write_private_file(&self.list_path(), bytes),
            None => std::fs::remove_file(self.list_path())
                .map_err(|error| unreadable(&error.kind().to_string())),
        }
    }

    /// Write down what came of `part` and forget its credential, unless a row speaks with it by now. The note goes last:
    /// until then the next command finds it and does the rest. `false`: the note stays.
    pub fn settle(&self, part: &Part, fate: Fate) -> Result<bool, CliError> {
        let held = self.lock()?;
        let mut list = self.read()?;
        let row = &part.row;
        let this =
            |other: &Row| other.connection_id == row.connection_id && other.storage == row.storage;
        if !list.changing.iter().flat_map(Changing::rows).any(this) {
            // Another command has seen to it in the meantime.
            return Ok(true);
        }
        match (list.use_of(row), fate) {
            (Use::Row, _) => {}
            (Use::Copy, _) => {
                self.forget(row)?;
            }
            (Use::Nobodys, Fate::Later) => return Ok(false),
            // Nothing here can end it any more. The number stays, for whoever can.
            (Use::Nobodys, Fate::Unknown) => return self.forget(row).map(|_| false),
            (Use::Nobodys, Fate::Over) => {
                // Said before the credential goes: without it nobody could tell an ended one from one that was lost.
                for noted in list.changing.iter_mut().flat_map(Changing::rows_mut) {
                    if this(noted) {
                        noted.state = RowState::Ended;
                    }
                }
                self.write(&held, &list)?;
                self.forget(row)?;
            }
        }
        list.strike(this);
        self.write(&held, &list).map(|()| true)
    }

    /// The server has ended `row`'s connection, and said so about `refused`: the row stays and says so, and the credential
    /// goes. Only if what is kept for that row now is still that very one — someone may have attached the folder again.
    pub fn close(&self, row: &Row, refused: &Secret) -> Result<(), CliError> {
        let held = self.lock()?;
        let mut list = self.read()?;
        for mine in &mut list.attachments {
            if mine.connection_id == row.connection_id
                && mine.storage == row.storage
                && self.load(mine).is_ok_and(|kept| kept.access == *refused)
            {
                // The row first: whatever becomes of the credential, the folder is closed from here on.
                mine.state = RowState::Ended;
                self.write(&held, &list)?;
                return self.forget(row).map(|_| ());
            }
        }
        Ok(())
    }

    /// Take a connection out of the list with everything kept for it. `true` when there was a credential. If one cannot be
    /// removed nothing is taken out: the list is how it is found again.
    pub fn remove(&self, row: &Row) -> Result<(bool, List), CliError> {
        let held = self.lock()?;
        let mut list = self.read()?;
        let mut had = self.forget(row)?;
        for part in list.parts() {
            if part.row.connection_id == row.connection_id {
                had |= self.forget(&part.row)?;
            }
        }
        list.attachments
            .retain(|other| other.connection_id != row.connection_id);
        list.strike(|other| other.connection_id == row.connection_id);
        self.write(&held, &list)?;
        Ok((had, list))
    }

    /// Keep the damaged list under another name and begin with an empty one. Only a person asks for this, and a list of a
    /// newer `oort` has no such road.
    pub fn start_over(&self) -> Result<StartedOver, CliError> {
        let held = self.lock()?;
        match self.read() {
            Ok(_) => return Ok(StartedOver::NotNeeded),
            Err(error) if error.code == LIST_NEWER => return Err(error),
            Err(_) => {}
        }
        // A file too open to be trusted may still be a newer one.
        if std::fs::symlink_metadata(self.list_path()).is_ok_and(|metadata| {
            metadata.is_file()
                && metadata.len() <= MAX_FILE_BYTES
                && std::fs::read(self.list_path()).is_ok_and(|bytes| is_newer(&bytes))
        }) {
            return Err(newer());
        }
        let mut kept = self
            .root
            .join(format!("attachments.damaged-{}.json", now_ms()));
        while std::fs::symlink_metadata(&kept).is_ok() {
            kept.set_extension("again.json");
        }
        std::fs::rename(self.list_path(), &kept)
            .map_err(|error| unreadable(&error.kind().to_string()))?;
        self.write(&held, &List::default())?;
        Ok(StartedOver::KeptAs(kept))
    }

    fn files(&self) -> FileVault {
        FileVault::new(self.root.join("attached"))
    }

    fn vault(&self, storage: StorageKind) -> Box<dyn Vault> {
        match storage {
            StorageKind::Keychain => keychain_vault(),
            StorageKind::File => Box::new(self.files()),
        }
    }

    /// Is there a credential whose writing was cut off — or is still going on?
    pub fn has_half_written(&self) -> bool {
        !self.files().half_written().is_empty()
    }

    /// Remove what a killed attaching or refresh left of a credential. All of those write under [`Attachments::lock`], so
    /// none is still at it. (The list beside them is no secret, and the one login writes there under a lock of its own.)
    pub fn sweep(&self, _held: &FileLock) {
        for file in self.files().half_written() {
            let _ = std::fs::remove_file(file);
        }
    }

    /// Is `row`'s credential missing because this process looks in another keychain? The system finds the keychain through
    /// `HOME`, and the list is the account's whatever `HOME` says.
    pub fn is_in_another_keychain(&self, row: &Row, home: Option<&Path>) -> bool {
        let real = |path: &Path| std::fs::canonicalize(path).ok();
        row.storage == StorageKind::Keychain
            && row.state == RowState::On
            && home.is_some_and(|home| real(home) != real(&self.home))
            && matches!(self.vault(row.storage).read(&row.account()), Ok(None))
    }

    /// The credential of `row`, if every one of its eight marks is the row's. Anything else is an error: a row without its
    /// own credential is closed, not unattached.
    pub fn load(&self, row: &Row) -> Result<Credential, CliError> {
        let bytes = self
            .vault(row.storage)
            .read(&row.account())?
            .ok_or_else(|| no_credential("자격이 없어요"))?;
        let kept: Kept =
            serde_json::from_slice(&bytes).map_err(|_| no_credential("자격을 읽을 수 없어요"))?;
        if !kept.belongs_to(row) {
            return Err(no_credential("저장된 자격이 이 폴더의 것이 아니에요"));
        }
        Ok(kept.credential)
    }

    /// Save `credential` as `row`'s, with the row's own eight marks: a refresh carries them over unchanged.
    pub fn save(&self, row: &Row, credential: &Credential) -> Result<(), CliError> {
        let bytes = serde_json::to_vec(&Kept::of(row, credential.clone()))
            .map_err(|_| CliError::failure("storage_io", "자격을 직렬화하지 못했어요."))?;
        self.vault(row.storage).write(&row.account(), &bytes)
    }

    /// `true` when there was one.
    pub fn forget(&self, row: &Row) -> Result<bool, CliError> {
        self.vault(row.storage).remove(&row.account())
    }
}

/// The code of [`no_credential`].
pub const NO_CREDENTIAL: &str = "attachment_credential";

/// A row whose credential cannot be used.
pub fn no_credential(why: &str) -> CliError {
    CliError::new(
        crate::error::Kind::LoginRequired,
        NO_CREDENTIAL,
        format!(
            "이 폴더에 붙인 연결을 쓸 수 없어요({why}). `oort login --here`로 다시 붙여 주세요."
        ),
    )
}

fn is_newer(bytes: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Head {
        v: u64,
    }
    serde_json::from_slice::<Head>(bytes).is_ok_and(|head| head.v > u64::from(VERSION))
}

fn parse(bytes: &[u8]) -> Result<List, CliError> {
    if is_newer(bytes) {
        return Err(newer());
    }
    serde_json::from_slice::<List>(bytes)
        .ok()
        .filter(|list| list.v == VERSION && list.is_sound())
        .ok_or_else(|| unreadable("내용이 올바르지 않아요"))
}

/// An attached credential as it is kept: the login's own fields, and beside them the marks that tie it to one row. The
/// eight are the server and workspace (already the login's) and the six here.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    #[serde(flatten)]
    credential: Credential,
    connection_id: String,
    member_id: String,
    project_id: String,
    tool: Tool,
    root_id: String,
    place: String,
}

impl Kept {
    fn of(row: &Row, credential: Credential) -> Kept {
        Kept {
            credential,
            connection_id: row.connection_id.clone(),
            member_id: row.member_id.clone(),
            project_id: row.project_id.clone(),
            tool: row.tool,
            root_id: row.root_id.clone(),
            place: row.place.clone(),
        }
    }

    fn belongs_to(&self, row: &Row) -> bool {
        self.credential.v == Credential::VERSION
            && self.credential.server == row.server
            && self.credential.workspace_id == row.workspace_id
            && self.connection_id == row.connection_id
            && self.member_id == row.member_id
            && self.project_id == row.project_id
            && self.tool == row.tool
            && self.root_id == row.root_id
            && self.place == row.place
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(number: usize) -> Row {
        let folder = format!("/people/one/w/repository-{number:05}");
        Row {
            root: format!("{folder}/.git"),
            folder,
            place: String::new(),
            root_id: format!("git:{number}:1.000000002"),
            tool: Tool::Antigravity,
            server: "https://oort.example".to_string(),
            workspace_id: "6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b".to_string(),
            member_id: "22222222-2222-4222-8222-222222222222".to_string(),
            project_id: "33333333-3333-4333-8333-333333333333".to_string(),
            connection_id: format!("cccccccc-0000-4000-8000-{number:012}"),
            storage: StorageKind::Keychain,
            state: RowState::On,
            attached_at_ms: 1_793_179_800_000,
        }
    }

    #[test]
    fn the_fullest_list_can_still_be_read_and_shown_whatever_becomes_of_its_rows() {
        let mut list = List::default();
        while list.fits() {
            list.attachments.push(row(list.attachments.len()));
        }
        list.attachments.pop();
        assert!(list.attachments.len() > 100, "{}", list.attachments.len());
        for row in &mut list.attachments {
            row.state = RowState::Ended;
        }
        // And one more attaching under way, whose three connections no row speaks with.
        let mut others = [1, 2, 3].map(|number| Row {
            connection_id: format!("dddddddd-0000-4000-8000-{number:012}"),
            state: RowState::Ended,
            ..row(0)
        });
        others[0].folder.clone_from(&list.attachments[0].folder);
        let [new, a, b] = others;
        list.changing.push(Changing {
            new: Some(Coming {
                form: Form::Session,
                row: new,
            }),
            old: vec![a, b],
        });
        let limit = MAX_FILE_BYTES as usize;
        let bytes = serde_json::to_vec(&list).expect("JSON");
        assert!(bytes.len() <= limit, "{}", bytes.len());
        assert_eq!(parse(&bytes).expect("readable"), list);
        let shown = list.document(|_| Standing::Missing).expect("a document");
        assert_eq!(shown.matches("dddddddd").count(), 3, "{shown}");
        assert!(shown.len() < limit, "{}", shown.len());
    }

    #[test]
    fn a_list_nothing_here_wrote_is_not_believed_in_part() {
        let good = List {
            attachments: vec![row(1), row(2)],
            ..List::default()
        };
        let parsed = |list: &List| parse(&serde_json::to_vec(list).expect("JSON"));
        assert_eq!(parsed(&good).expect("good"), good);
        type Spoil = fn(&mut Row);
        let ways: [(&str, Spoil); 14] = [
            ("a server that is not an origin", |row| row.server += "/"),
            ("another spelling of an id", |row| {
                row.connection_id = row.connection_id.to_uppercase();
            }),
            ("not an id", |row| row.project_id = "payments".to_string()),
            ("a folder that is not whole", |row| {
                row.folder = "w/repository-00002".to_string();
                row.root = "w/repository-00002/.git".to_string();
            }),
            ("a folder that is not its place", |row| {
                row.folder += "/apps"
            }),
            ("a place that climbs", |row| {
                row.place = "../repository-00001".to_string()
            }),
            ("a place that stands still", |row| {
                row.place = ".".to_string()
            }),
            ("a place from the top", |row| row.place = "/etc".to_string()),
            ("a line break", |row| {
                row.folder += "\n";
                row.root = format!("{}/.git", row.folder);
            }),
            ("a repository by another name", |row| {
                row.root = format!("{}/git", row.folder)
            }),
            ("a mark of no kind", |row| {
                row.root_id = "tag:2:1.000000002".to_string()
            }),
            ("half a mark", |row| row.root_id = "git:2:1".to_string()),
            ("no time", |row| row.attached_at_ms = 0),
            ("the first row again", |row| {
                let tool = row.tool;
                *row = super::tests::row(1);
                row.tool = tool;
                row.connection_id = "cccccccc-0000-4000-8000-000000000009".to_string();
            }),
        ];
        for (what, spoil) in ways {
            let mut list = good.clone();
            spoil(&mut list.attachments[1]);
            assert_ne!(list, good, "{what}");
            let error = parsed(&list).expect_err(what);
            assert_eq!(error.code, "attachments_unreadable", "{what}");
            // And what is being changed is held to the same.
            let mut list = good.clone();
            let mut new = row(3);
            spoil(&mut new);
            if what != "the first row again" {
                let mut under_way = |new: Option<Coming>, old: Vec<Row>| {
                    list.changing = vec![Changing { new, old }];
                    assert!(parsed(&list).is_err(), "{what}");
                };
                under_way(None, vec![new.clone()]);
                let form = Form::Card;
                under_way(Some(Coming { form, row: new }), Vec::new());
            }
        }
        let mut list = good.clone();
        list.v = 0;
        assert_eq!(
            parsed(&list).expect_err("old").code,
            "attachments_unreadable"
        );
        list.v = VERSION + 1;
        assert_eq!(parsed(&list).expect_err("new").code, "attachments_newer");
        assert_eq!(
            parse(br#"{"v":2,"folders":{}}"#).expect_err("new").code,
            "attachments_newer",
            "whatever else a newer one holds"
        );
    }
}
