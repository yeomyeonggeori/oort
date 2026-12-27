//! Which folder this is, and which attached rows it meets (ADR-0216 증보 D33).
//!
//! * **Folders are compared by what the file system says they are**, never by how a path is spelled: `Apps/Web` may be
//!   `apps/web`, and one Korean name has two spellings.
//! * **The walk up stops at the first `.git`.** A repository cloned inside an attached one, or a submodule, is its own.
//!   The home and everything above it are no repository, whatever `.git` they hold.
//! * **`place` is opened one name at a time and never through a link.** A branch that puts a link where the attached
//!   folder was gets nothing chosen, and the folders the link reaches are closed to every tool.
//! * **A linked worktree is believed only when both sides name each other.** Its `.git` file is a hint; the repository's
//!   own `.git/worktrees/<name>/gitdir` has to lead back to it. No `git` is started and no repository setting is read.
//! * **What could not be looked at is an error and never "nothing is there"**: neither a folder on the way up, nor the
//!   repository a worktree names.
//!
//! What a repository's files can do here is close a folder or make it look unattached. They cannot make another attached
//! connection be chosen.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::Read as _;
use std::os::fd::OwnedFd;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rustix::fs::{fstat, open, openat, statat, AtFlags, FileType, Mode, OFlags, CWD};

use crate::attachments::{Row, RowState};
use crate::error::CliError;

/// One file or folder, as the file system knows it while the computer is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Id {
    device: u64,
    number: u64,
}

impl Id {
    fn of(metadata: &fs::Metadata) -> Id {
        Id {
            device: metadata.dev(),
            number: metadata.ino(),
        }
    }

    // The widths differ by platform (`st_dev` is signed on macOS).
    #[allow(clippy::unnecessary_cast)]
    fn of_stat(stat: &rustix::fs::Stat) -> Id {
        Id {
            device: stat.st_dev as u64,
            number: stat.st_ino as u64,
        }
    }

    /// The folder a path leads to, links followed.
    fn of_folder(path: &Path) -> Option<Id> {
        fs::metadata(path)
            .ok()
            .filter(fs::Metadata::is_dir)
            .map(|metadata| Id::of(&metadata))
    }
}

/// What a folder's repository is known by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// A `.git` folder: that folder.
    Git,
    /// Any other `.git` (a linked worktree's or a submodule's file, a link): the folder it is in.
    Tree,
    /// No repository: the folder itself.
    Folder,
}

/// The first word of a repository's mark ([`mark`]).
pub const GIT_MARK: &str = "git:";

/// `<kind>:<number>:<made, in seconds>.<nanoseconds>`. The kind is in it so that a plain folder that gains a `.git` is
/// not what it was; the device is not, because it can change each time the computer starts. `None` where the file system
/// does not know when a thing was made.
fn mark(kind: Kind, metadata: &fs::Metadata) -> Option<String> {
    let made = metadata.created().ok()?.duration_since(UNIX_EPOCH).ok()?;
    if made.is_zero() {
        return None;
    }
    let kind = match kind {
        Kind::Git => GIT_MARK,
        Kind::Tree => "tree:",
        Kind::Folder => "folder:",
    };
    Some(format!(
        "{kind}{}:{}.{:09}",
        metadata.ino(),
        made.as_secs(),
        made.subsec_nanos()
    ))
}

/// Is this a mark [`mark`] could have written?
pub fn is_mark(text: &str) -> bool {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let rest = [GIT_MARK, "tree:", "folder:"]
        .into_iter()
        .find_map(|kind| text.strip_prefix(kind));
    rest.and_then(|rest| rest.split_once(':'))
        .is_some_and(|(number, made)| {
            digits(number)
                && made.split_once('.').is_some_and(|(seconds, rest)| {
                    digits(seconds) && digits(rest) && rest.len() == 9
                })
        })
}

fn kind_of(root_id: &str) -> Kind {
    if root_id.starts_with(GIT_MARK) {
        Kind::Git
    } else if root_id.starts_with("tree:") {
        Kind::Tree
    } else {
        Kind::Folder
    }
}

/// A folder on the way up from here.
#[derive(Debug, Clone)]
struct Step {
    id: Id,
    path: PathBuf,
}

/// What stands for the repository of the folder we are in.
#[derive(Debug, Clone)]
struct Root {
    kind: Kind,
    id: Id,
    mark: Option<String>,
    path: PathBuf,
}

/// The folder a command was started in, and the way up from it.
#[derive(Debug, Clone)]
pub struct Here {
    /// This folder first. In a repository the last is the repository's own; outside one, the last below the home.
    up: Vec<Step>,
    root: Root,
    /// The home or a folder above it.
    home_or_above: bool,
}

/// The code of a folder that could not be looked at.
pub const FOLDER_UNREADABLE: &str = "folder_unreadable";

/// Why a folder could not be looked at. Never "not attached".
fn cannot_tell(what: &str, path: &Path, error: &std::io::Error) -> CliError {
    CliError::failure(
        FOLDER_UNREADABLE,
        format!(
            "{what}: {} ({}). 어느 연결을 쓸지 확인하지 못해서 쓰지 않아요.",
            crate::output::one_line(&path.to_string_lossy(), 400),
            error.kind()
        ),
    )
}

/// The folder this process was really started in, links resolved. `PWD` is not looked at.
pub fn started_in() -> Result<PathBuf, CliError> {
    let here = Path::new(".");
    std::env::current_dir()
        .and_then(fs::canonicalize)
        .and_then(|path| {
            // The path is only the folder's name; it has to lead back to the folder itself.
            let same = Id::of(&fs::metadata(&path)?) == Id::of(&fs::metadata(here)?);
            if same && path.is_absolute() {
                Ok(path)
            } else {
                Err(std::io::Error::from(std::io::ErrorKind::NotFound))
            }
        })
        .map_err(|error| cannot_tell("지금 폴더를 알 수 없어요", here, &error))
}

impl Here {
    /// Look at `folder` as if a command had been started in it.
    pub fn at(folder: &Path, account_home: &Path) -> Result<Here, CliError> {
        let folder = fs::canonicalize(folder)
            .map_err(|error| cannot_tell("폴더를 열지 못했어요", folder, &error))?;
        let home = fs::canonicalize(account_home)
            .map_err(|error| cannot_tell("홈 폴더를 열지 못했어요", account_home, &error))?;
        let mut above_home = Vec::new();
        for path in home.ancestors() {
            let metadata = fs::metadata(path)
                .map_err(|error| cannot_tell("홈 폴더를 열지 못했어요", path, &error))?;
            above_home.push(Id::of(&metadata));
        }

        let mut up: Vec<Step> = Vec::new();
        let mut home_or_above = false;
        let mut root = None;
        for path in folder.ancestors() {
            let metadata = fs::symlink_metadata(path)
                .map_err(|error| cannot_tell("폴더를 열지 못했어요", path, &error))?;
            let id = Id::of(&metadata);
            let outside = above_home.contains(&id);
            if outside && !up.is_empty() {
                break;
            }
            up.push(Step {
                id,
                path: path.to_path_buf(),
            });
            if outside {
                home_or_above = true;
                break;
            }
            let dot_git = path.join(".git");
            match fs::symlink_metadata(&dot_git) {
                // Anything called `.git` is the border. Only a real folder stands for its repository.
                Ok(found) => {
                    let (kind, stands, path) = if found.is_dir() {
                        (Kind::Git, found, dot_git)
                    } else {
                        (Kind::Tree, metadata, path.to_path_buf())
                    };
                    root = Some(Root {
                        kind,
                        id: Id::of(&stands),
                        mark: mark(kind, &stands),
                        path,
                    });
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(cannot_tell(
                        "저장소인지 확인하지 못했어요",
                        &dot_git,
                        &error,
                    ))
                }
            }
        }
        let root = match root {
            Some(root) => root,
            None => {
                let metadata = fs::symlink_metadata(&folder)
                    .map_err(|error| cannot_tell("폴더를 열지 못했어요", &folder, &error))?;
                Root {
                    kind: Kind::Folder,
                    id: Id::of(&metadata),
                    mark: mark(Kind::Folder, &metadata),
                    path: folder,
                }
            }
        };
        Ok(Here {
            up,
            root,
            home_or_above,
        })
    }

    pub fn folder(&self) -> &Path {
        self.up.first().map_or(Path::new("/"), |step| &step.path)
    }

    fn root_step(&self) -> Option<&Step> {
        match self.root.kind {
            Kind::Folder => self.up.first(),
            _ => self.up.last(),
        }
    }

    /// The repository's own folder; the folder itself where there is none.
    pub fn root_folder(&self) -> &Path {
        self.root_step().map_or(Path::new("/"), |step| &step.path)
    }

    /// The name a person knows it by: the repository's folder (a worktree's own), or this folder.
    pub fn name(&self) -> String {
        let folder = self.root_folder();
        let name = folder.file_name().unwrap_or(folder.as_os_str());
        crate::output::one_line(&name.to_string_lossy(), 80)
    }

    pub fn is_home_or_above(&self) -> bool {
        self.home_or_above
    }

    pub fn in_repository(&self) -> bool {
        self.root.kind != Kind::Folder
    }

    /// Where the root's own row would stand: its path and mark. `None` where nothing says when the folder was made.
    pub fn root_and_mark(&self) -> (&Path, Option<&str>) {
        (&self.root.path, self.root.mark.as_deref())
    }

    /// This folder seen from the repository's own, as text (`""` for that one). `None` when the name is not UTF-8.
    pub fn place(&self) -> Option<String> {
        self.folder()
            .strip_prefix(self.root_folder())
            .ok()?
            .to_str()
            .map(str::to_string)
    }

    /// Does `place`, spelled so, open to this very folder?
    pub fn is_spelled(&self, place: &str) -> bool {
        matches!(self.stand(place), Stands::At(id) if self.depth_of(id) == Some(0))
    }

    /// What is at `place` in this repository.
    fn stand(&self, place: &str) -> Stands {
        self.root_step()
            .map_or(Stands::Nowhere, |root| stand(root, place))
    }

    /// How far up from here a folder is; `None` for one that is not on the way.
    fn depth_of(&self, id: Id) -> Option<usize> {
        self.up.iter().position(|step| step.id == id)
    }

    /// The rows attached to this very folder, usable or not. An error is a folder that is closed to every tool.
    pub fn own<'a>(&self, rows: &'a [Row]) -> Result<Vec<(&'a Row, Option<Trouble>)>, CliError> {
        let found = self.find_own(rows);
        found.closed_to_all(self)?;
        Ok(found
            .levels()
            .into_iter()
            .find(|level| level.depth == 0)
            .map(|level| level.rows)
            .unwrap_or_default())
    }

    fn find_own<'a>(&self, rows: &'a [Row]) -> Found<'a> {
        let mut found = Found::default();
        for row in rows {
            let (same_place, same_mark) = self.compare(row);
            self.place_row(row, same_place, same_mark, true, &mut found);
        }
        found
    }

    /// Every row that belongs somewhere between here and the repository's own folder, nearest first, and then — in a
    /// linked worktree — the rows of the main working folder that this one inherits. An error is a folder that is closed
    /// to every tool.
    pub fn meet<'a>(&self, rows: &'a [Row]) -> Result<Met<'a>, CliError> {
        let found = self.find_own(rows);
        let mut inherited = Found::default();
        let mut stranger = false;
        let mut unseen = None;
        match self.main_folder(rows) {
            Main::None => {}
            Main::Stranger => stranger = true,
            Main::Unseen(error) => unseen = Some(error),
            Main::Of(main) => {
                for (row, same_place, same_mark) in main {
                    self.place_row(row, same_place, same_mark, false, &mut inherited);
                }
            }
        }
        // Whatever row it came from and whichever tool asks: before anything is chosen.
        for found in [&found, &inherited] {
            found.closed_to_all(self)?;
        }
        let mut levels = found.levels();
        if stranger && levels.is_empty() {
            return Err(CliError::failure(
                "attachment_worktree",
                "이 폴더의 .git이 붙인 저장소의 워크트리라고 하는데, 그 저장소는 이 폴더를 몰라요. 붙인 연결을 쓰지 않아요.",
            ));
        }
        levels.extend(inherited.levels());
        Ok(Met { levels, unseen })
    }

    /// ① Does the row's root, opened now, lead to the one we see? ② Is that one what the row wrote down?
    fn compare(&self, row: &Row) -> (bool, bool) {
        let root = Path::new(&row.root);
        let now = match kind_of(&row.root_id) {
            // The `.git` itself is never followed.
            Kind::Git => fs::symlink_metadata(root),
            _ => fs::metadata(root),
        };
        let same_place = now
            .ok()
            .filter(fs::Metadata::is_dir)
            .is_some_and(|metadata| Id::of(&metadata) == self.root.id);
        let same_mark = self.root.mark.as_deref() == Some(row.root_id.as_str());
        (same_place, same_mark)
    }

    /// Put `row` at the folder it belongs to, if that is on the way up from here. `own`: the row was attached in this
    /// very working folder and not inherited from another.
    fn place_row<'a>(
        &self,
        row: &'a Row,
        same_place: bool,
        same_mark: bool,
        own: bool,
        found: &mut Found<'a>,
    ) {
        let trouble = match (same_place, same_mark) {
            (true, true) if row.state == RowState::Ended => Some(Trouble::Ended),
            (true, true) => None,
            (false, true) => Some(Trouble::Moved),
            (_, false) => Some(Trouble::Changed),
        };
        let elsewhere = !same_place && !same_mark;
        let mut depth = None;
        if !elsewhere {
            match self.stand(&row.place) {
                Stands::At(id) => {
                    found.opened.push((row, id));
                    depth = self.depth_of(id);
                }
                Stands::ThroughLink(ids) => found.linked.push((row, ids)),
                Stands::Nowhere => {}
                // It is there and cannot be opened: closed, if it is over us.
                Stands::Unknown(id) => {
                    if let Some(depth) = self.depth_of(id) {
                        found.rows.push((depth, row, Some(Trouble::Changed)));
                    }
                    return;
                }
            }
        }
        // A row that cannot be confirmed is still a row of the folder it was attached to, and of the repository that
        // used to be there: a `.git` that was deleted, or one that was added, must not open the way to a row further out.
        if trouble.is_some() && own && depth.is_none() {
            depth = self.used_to_be(row, elsewhere);
        }
        // A plain folder's row never reached the folders below it, whatever has become of the folder.
        if kind_of(&row.root_id) == Kind::Folder {
            depth = depth.filter(|depth| *depth == 0);
        }
        if let Some(depth) = depth {
            found.rows.push((depth, row, trouble));
        }
    }

    /// Where on the way up the folder `row` was attached to is, by its path. `elsewhere`: neither its repository's place
    /// nor its repository is the one we are in.
    fn used_to_be(&self, row: &Row, elsewhere: bool) -> Option<usize> {
        let at = |path: &Path| {
            let id = Id::of_folder(path)?;
            self.up.iter().position(|step| step.id == id)
        };
        let folder = at(Path::new(&row.folder));
        // Only where the way up goes on past it, into a repository around it.
        let was_repository = kind_of(&row.root_id) != Kind::Folder;
        let repository = (elsewhere && was_repository && self.in_repository())
            .then(|| at(row.root_folder()))
            .flatten()
            .filter(|depth| depth + 1 < self.up.len());
        match (folder, repository) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    /// The main working folder's rows, when this is a linked worktree of an attached repository.
    fn main_folder<'a>(&self, rows: &'a [Row]) -> Main<'a> {
        if !rows.iter().any(|row| kind_of(&row.root_id) == Kind::Git) {
            return Main::None;
        }
        let hint = match self.worktree_hint() {
            Ok(Some(hint)) => hint,
            Ok(None) => return Main::None,
            Err(error) => {
                // Which repository it is nobody can say, and one of them is attached.
                return Main::Unseen(cannot_tell(
                    "이 폴더의 .git이 가리키는 저장소를 열어 보지 못했어요",
                    &self.root_folder().join(".git"),
                    &error,
                ));
            }
        };
        let main: Vec<(&Row, bool, bool)> = rows
            .iter()
            .filter(|row| kind_of(&row.root_id) == Kind::Git)
            .filter_map(|row| {
                let same_place = fs::symlink_metadata(&row.root)
                    .is_ok_and(|now| now.is_dir() && Id::of(&now) == hint.main);
                let same_mark = hint.mark.as_deref() == Some(row.root_id.as_str());
                (same_place || same_mark).then_some((row, same_place, same_mark))
            })
            .collect();
        if main.is_empty() {
            Main::None
        } else if hint.answered {
            Main::Of(main)
        } else {
            Main::Stranger
        }
    }

    /// Follow this folder's `.git` file to `<main>/.git/worktrees/<name>` and look whether that leads back here. `None`
    /// is what was looked at and is no linked worktree. What could not be looked at, or is not there any more — a folder
    /// that is shut, a disk that is out, a repository that was moved — is an error.
    fn worktree_hint(&self) -> std::io::Result<Option<Hint>> {
        if self.root.kind != Kind::Tree {
            return Ok(None);
        }
        let dot_git = self.root_folder().join(".git");
        let ours = fs::symlink_metadata(&dot_git)?;
        if !ours.is_file() {
            return Ok(None);
        }
        let line = read_line_file(open_file(CWD, &dot_git)?)?.unwrap_or_default();
        let Some(path) = line.as_bytes().strip_prefix(b"gitdir: ") else {
            return Ok(None);
        };
        let pointed = self.root_folder().join(OsStr::from_bytes(path));
        let (Some(above), Some(name)) = (pointed.parent(), pointed.file_name()) else {
            return Ok(None);
        };
        let worktrees = open_folder(above)?;
        let worktrees_id = Id::of_stat(&fstat(&worktrees)?);
        // The folder above, by the file system's word and not by the text: `<main>/.git`.
        let main = openat(&worktrees, "..", FOLDER, Mode::empty())?;
        let named = match statat(&main, "worktrees", AtFlags::SYMLINK_NOFOLLOW) {
            Ok(named) => named,
            // A submodule's.
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if FileType::from_raw_mode(named.st_mode) != FileType::Directory
            || Id::of_stat(&named) != worktrees_id
        {
            return Ok(None);
        }
        let main_metadata = fs::File::from(main).metadata()?;
        let answered = openat(&worktrees, name, FOLDER | OFlags::NOFOLLOW, Mode::empty())
            .ok()
            .and_then(|entry| {
                let back = read_line_file(open_file(&entry, Path::new("gitdir")).ok()?).ok()??;
                // Git writes it absolute, or from the entry's own folder when it writes relative paths.
                let back = pointed.join(back);
                let file = Id::of(&fs::symlink_metadata(&back).ok()?);
                // The folder too: a second name (a hard link) of the file is in a folder nobody named.
                Some((file, Id::of_folder(back.parent()?)?))
            })
            .is_some_and(|back| Some(back) == self.up.last().map(|root| (Id::of(&ours), root.id)));
        Ok(Some(Hint {
            main: Id::of(&main_metadata),
            mark: mark(Kind::Git, &main_metadata),
            answered,
        }))
    }
}

/// A worktree's `.git` file led under this `.git` folder; `answered` when that folder names the worktree too.
struct Hint {
    main: Id,
    mark: Option<String>,
    answered: bool,
}

enum Main<'a> {
    None,
    /// The rows, each with ① and ② as in [`Here::compare`].
    Of(Vec<(&'a Row, bool, bool)>),
    /// It says it is a worktree of an attached repository and the repository does not say so.
    Stranger,
    /// Whose worktree it is could not be looked at.
    Unseen(CliError),
}

/// Why a row that belongs here cannot be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trouble {
    Ended,
    /// Another repository, or none, stands where the attached one did.
    Changed,
    /// The attached repository is here and used to be elsewhere.
    Moved,
}

/// The rows of one folder.
#[derive(Debug, Clone)]
pub struct Level<'a> {
    /// 0 is the folder the command was started in.
    pub depth: usize,
    /// Each with what keeps it from being used, if anything does.
    pub rows: Vec<(&'a Row, Option<Trouble>)>,
}

/// What a folder meets ([`Here::meet`]).
pub struct Met<'a> {
    /// Nearest first.
    pub levels: Vec<Level<'a>>,
    /// There may be more rows after these, and they could not be looked at: "nothing here is this tool's" is not known.
    pub unseen: Option<CliError>,
}

#[derive(Default)]
struct Found<'a> {
    rows: Vec<(usize, &'a Row, Option<Trouble>)>,
    /// Each row's folder in this repository, wherever that is.
    opened: Vec<(&'a Row, Id)>,
    /// Each row whose place goes through a link, with every folder the links reach.
    linked: Vec<(&'a Row, Vec<Id>)>,
}

impl<'a> Found<'a> {
    fn closed_to_all(&self, here: &Here) -> Result<(), CliError> {
        for (row, reached) in &self.linked {
            if reached.iter().any(|id| here.depth_of(*id).is_some()) {
                return Err(CliError::failure(
                    "attachment_linked",
                    format!(
                        "붙인 폴더로 가는 길에 링크가 있어서 이 폴더에서는 붙인 연결을 쓰지 않아요. 링크를 되돌리거나 그 줄을 떼 주세요(`oort logout --connection {}`).",
                        row.connection_id
                    ),
                ));
            }
        }
        for (index, (row, id)) in self.opened.iter().enumerate() {
            let twice = self.opened[..index]
                .iter()
                .any(|(other, same)| same == id && other.place != row.place);
            if twice && here.depth_of(*id).is_some() {
                return Err(CliError::failure(
                    "attachment_twice",
                    format!(
                        "서로 다른 이름으로 붙인 두 줄이 같은 폴더를 가리켜서 붙인 연결을 쓰지 않아요. 하나를 떼 주세요(`oort logout --connection {}`).",
                        row.connection_id
                    ),
                ));
            }
        }
        Ok(())
    }

    fn levels(mut self) -> Vec<Level<'a>> {
        self.rows.sort_by_key(|(depth, _, _)| *depth);
        let mut levels: Vec<Level<'a>> = Vec::new();
        for (depth, row, trouble) in self.rows {
            match levels.last_mut() {
                Some(level) if level.depth == depth => level.rows.push((row, trouble)),
                _ => levels.push(Level {
                    depth,
                    rows: vec![(row, trouble)],
                }),
            }
        }
        levels
    }
}

const FOLDER: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::CLOEXEC);

fn open_folder(path: &Path) -> std::io::Result<OwnedFd> {
    Ok(open(path, FOLDER, Mode::empty())?)
}

fn open_file(from: impl std::os::fd::AsFd, name: &Path) -> std::io::Result<fs::File> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let file = fs::File::from(openat(from, name, flags, Mode::empty())?);
    if file.metadata()?.is_file() {
        Ok(file)
    } else {
        Err(std::io::ErrorKind::InvalidInput.into())
    }
}

/// The one line of a small file of git's, without its line end. `None` for a file that holds something else. A path need
/// not be UTF-8, so neither does the line.
fn read_line_file(file: fs::File) -> std::io::Result<Option<OsString>> {
    const MAX: usize = 8 * 1024;
    let mut line = Vec::new();
    file.take(MAX as u64 + 1).read_to_end(&mut line)?;
    let is_small = line.len() <= MAX;
    while line.last().is_some_and(|byte| b"\n\r".contains(byte)) {
        line.pop();
    }
    let is_one = !line.is_empty() && !line.iter().any(|byte| b"\n\r\0".contains(byte));
    Ok((is_small && is_one).then(|| OsString::from_vec(line)))
}

/// What is at `place` under a repository's folder.
enum Stands {
    At(Id),
    /// A name on the way is a link: every folder the way leads to from there on.
    ThroughLink(Vec<Id>),
    Nowhere,
    /// It is there and cannot be opened. Which folder it is; where not even that could be looked at, the last one before it
    /// that was. (That one is not over us: in every folder over us a `.git` was just looked for.)
    Unknown(Id),
}

/// Open `place` one name at a time, never through a link.
fn stand(root: &Step, place: &str) -> Stands {
    let mut last = root.id;
    let mut way = root.path.clone();
    // `None` from the first folder on that can be entered and not opened. Nothing is chosen for `place` any more, and what
    // is there is still told by the file system and not by how it is spelled.
    let mut folder = open_folder(&way).ok();
    let names: Vec<&str> = place.split('/').filter(|name| !name.is_empty()).collect();
    for (index, name) in names.iter().enumerate() {
        let next = match &folder {
            Some(folder) => statat(folder, *name, AtFlags::SYMLINK_NOFOLLOW),
            None => statat(CWD, way.join(name), AtFlags::SYMLINK_NOFOLLOW),
        };
        let next = match next {
            Ok(next) => next,
            Err(rustix::io::Errno::NOENT) => return Stands::Nowhere,
            Err(_) => return Stands::Unknown(last),
        };
        match FileType::from_raw_mode(next.st_mode) {
            FileType::Directory => {}
            FileType::Symlink => {
                let reached = names[index..]
                    .iter()
                    .filter_map(|name| {
                        way.push(name);
                        Id::of_folder(&way)
                    })
                    .collect();
                return Stands::ThroughLink(reached);
            }
            // A file where the folder was: the folder is not there.
            _ => return Stands::Nowhere,
        }
        last = Id::of_stat(&next);
        way.push(name);
        folder = folder.and_then(|folder| {
            openat(&folder, *name, FOLDER | OFlags::NOFOLLOW, Mode::empty()).ok()
        });
    }
    match folder.map(|folder| fstat(&folder)) {
        Some(Ok(stat)) => Stands::At(Id::of_stat(&stat)),
        _ => Stands::Unknown(last),
    }
}
