//! Local-volume archive (ADR-0169).
//!
//! Bytes live under an operator-supplied directory (`MOMO_DRIVE_LOCAL_DIR`).
//! Disk paths are **opaque ids this process minted** — a user-supplied file
//! name is metadata only and never interpolates into a path. Upload sessions
//! reuse the stub's in-process PUT route (`accepts_stub_uploads`); the
//! capability URL is uncredentialed for the same reason Google's is.
//!
//! Objects survive a restart (unlike the stub's), so a deployed environment
//! may select this backend. A missing directory is created at open; an
//! unwritable one is a boot error, not a silent 503.
//!
//! A session file is a **single-use capability with a deadline** (#2615): the
//! upload that passes every check deletes it before its bytes become readable,
//! and it carries its own `expires_at_ms`. A session file with no deadline was
//! written before #2615 and is refused, never treated as immortal.
//!
//! **Pending sessions do not survive a restart (#2628).**
//! [`LocalDriveArchive::open`] clears `sessions/` and `incoming/`; an upload a
//! restart cut off is sent again with a new session, which is how every client
//! retries. That is also what keeps a restored volume from reopening a URL: a
//! crash-consistent snapshot taken between a session's creation and its upload
//! holds the session but not the object, so for up to an hour neither the
//! deadline nor the landed-object check would stop a replay from filling a
//! file id PostgreSQL already calls complete. An object that has landed is
//! still never overwritten through a session — the check that covers files a
//! restore brings back in the other order, or into a running process.
//!
//! **Bodies stream to disk (#2628).** The capability and the announced length
//! are checked before a byte is read; the body is then written chunk by chunk
//! into a private file under `incoming/`, outside the lock, and refused at the
//! first byte too many. Only a complete, accepted body is renamed into
//! `objects/`, and only after its session is spent.
//!
//! **One writing process per archive directory.** Spending a session is serialized
//! by this process's lock, not by the filesystem. A second writer is unsupported
//! — its `open` would clear the first's pending sessions. Other processes may use
//! [`LocalDriveArchive::open_reader`] to read landed objects without that cleanup.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use futures::StreamExt;
use ring::digest::{Context as DigestContext, SHA256};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    encode_sha256_hex, interrupted_upload, nonempty, parse_sha256_hex, refuse_before_body,
    uploaded_size_refusal, valid_drive_id, ByteRange, DriveArchive, DriveContent, DriveError,
    DriveFile, DriveRangeContent, DriveUploadSession, ReceivedLength, UploadBody,
    MAX_ATTACHMENT_BYTES, UPLOAD_SESSION_TTL,
};

const OBJECTS_DIR: &str = "objects";
const SESSIONS_DIR: &str = "sessions";
/// Bodies being received. Nothing here is reachable by a reader, and nothing
/// here outlives the process that wrote it (see [`clear_pending`]).
const INCOMING_DIR: &str = "incoming";
const WRITE_PROBE: &str = ".oort-write-ok";
const META_SUFFIX: &str = ".meta";
const PART_SUFFIX: &str = "part";
/// What an interrupted [`atomic_write`] leaves behind (and what the pre-#2628
/// object writer left in `objects/`). No id can contain a `.`, so a name with
/// this suffix is never a live object or metadata file.
const TMP_SUFFIX: &str = ".tmp";
/// How much of an object one read pulls from disk and hands on (ADR-0151 증보 5
/// D3: 64 KiB–1 MiB). A range read holds at most this much per reader, whatever
/// the object's size — the memory bound of the content route.
const READ_CHUNK_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredMeta {
    name: String,
    mime: String,
    size_bytes: i64,
    /// Lowercase 64-char hex SHA-256 of the stored bytes (#7343). `None` only in
    /// `.meta` files written by binaries predating #7343.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}

/// One `sessions/{token}` file: what the upload must look like, and until when
/// the token may deliver it.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingSession {
    file_id: String,
    name: String,
    mime: String,
    size_bytes: i64,
    /// Wall-clock deadline, Unix epoch milliseconds. `None` only in a file an
    /// older binary wrote, which is refused as expired.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at_ms: Option<i64>,
}

impl PendingSession {
    fn expired(&self, now_ms: i64) -> bool {
        self.expires_at_ms.is_none_or(|deadline| now_ms >= deadline)
    }
}

/// Filesystem archive keyed by opaque ids.
#[derive(Debug)]
pub struct LocalDriveArchive {
    root: PathBuf,
    base_url: String,
    session_ttl: Duration,
    lock: Mutex<()>,
    read_only: bool,
    /// The calls that make an upload survive a crash — see [`Disk`].
    disk: Arc<dyn Disk>,
}

impl LocalDriveArchive {
    /// A second process may read landed objects without boot cleanup, directory
    /// creation or a write probe (#4791). In particular, starting the agent worker
    /// must never cancel an API upload that is still in progress.
    pub fn open_reader(dir: Option<&str>) -> Result<LocalDriveArchive, DriveError> {
        let root = PathBuf::from(nonempty(dir).ok_or(DriveError::Unavailable)?)
            .canonicalize()
            .map_err(|_| DriveError::Unavailable)?;
        if !root.is_dir() || !root.join(OBJECTS_DIR).is_dir() {
            return Err(DriveError::Unavailable);
        }
        Ok(LocalDriveArchive {
            root,
            base_url: String::new(),
            session_ttl: UPLOAD_SESSION_TTL,
            lock: Mutex::new(()),
            read_only: true,
            disk: Arc::new(OsDisk),
        })
    }

    /// Create (if missing) and pin a writable archive directory, and clear
    /// what the previous process left pending (#2628): upload sessions, bodies
    /// it was receiving, and interrupted writes. Landed objects are untouched.
    pub fn open(dir: Option<&str>, base_url: &str) -> Result<LocalDriveArchive, DriveError> {
        let dir = nonempty(dir).ok_or(DriveError::Unavailable)?;
        let root = prepare_local_dir(dir).map_err(|_| DriveError::Unavailable)?;
        let cleared = clear_pending(&root);
        if cleared.sessions + cleared.partials > 0 {
            tracing::info!(
                sessions = cleared.sessions,
                partial_writes = cleared.partials,
                "local archive: cleared the upload sessions and partial writes a previous process left"
            );
        }
        Ok(LocalDriveArchive {
            root,
            base_url: base_url.trim_end_matches('/').to_string(),
            session_ttl: UPLOAD_SESSION_TTL,
            lock: Mutex::new(()),
            read_only: false,
            disk: Arc::new(OsDisk),
        })
    }

    /// Replace the disk calls with a test's recording stand-in (see [`Disk`]).
    #[cfg(test)]
    fn with_disk(mut self, disk: Arc<dyn Disk>) -> LocalDriveArchive {
        self.disk = disk;
        self
    }

    /// Replace [`UPLOAD_SESSION_TTL`] for sessions this instance mints.
    /// Verifiers pass `Duration::ZERO` to prove an expired capability is
    /// refused without waiting out the real lifetime.
    pub fn with_upload_session_ttl(mut self, ttl: Duration) -> LocalDriveArchive {
        self.session_ttl = ttl;
        self
    }

    /// Remove a stored object. Not on [`DriveArchive`]: v0 routes never delete.
    /// Tests (and a future janitor) call this directly.
    pub async fn delete(&self, file_id: &str) -> Result<(), DriveError> {
        if self.read_only {
            return Err(DriveError::AccessDenied);
        }
        let _guard = self.lock.lock().await;
        let object = object_path(&self.root, file_id)?;
        let meta = meta_path(&self.root, file_id)?;
        let mut missing = true;
        if object.exists() {
            fs::remove_file(&object).map_err(|_| DriveError::UpstreamFailure)?;
            missing = false;
        }
        if meta.exists() {
            fs::remove_file(&meta).map_err(|_| DriveError::UpstreamFailure)?;
            missing = false;
        }
        if missing {
            return Err(DriveError::FileNotFound);
        }
        Ok(())
    }
}

/// Create `path` (and the objects/sessions children) and prove it is writable.
///
/// Returns the canonical directory. Messages name no host path — the caller
/// (`DriveSettings::boot_error`) maps the `&'static str` onto a boot refusal.
pub fn prepare_local_dir(path: &str) -> Result<PathBuf, &'static str> {
    let path = path.trim();
    if path.is_empty() {
        return Err("MOMO_DRIVE_LOCAL_DIR is required when MOMO_DRIVE_ARCHIVE_BACKEND=local");
    }
    let root = PathBuf::from(path);
    if root.exists() && !root.is_dir() {
        return Err("MOMO_DRIVE_LOCAL_DIR could not be created or is not writable");
    }
    // #2631 review R11: opening the archive clears every file in these two
    // directories. Through a symlink that would be some other directory's
    // files, so a linked one is a boot error rather than something to follow.
    // They only ever hold this archive's own short-lived files, so there is no
    // reason to put them anywhere else.
    for dir in [SESSIONS_DIR, INCOMING_DIR] {
        if fs::symlink_metadata(root.join(dir)).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(
                "MOMO_DRIVE_LOCAL_DIR has a symlinked sessions/ or incoming/ directory; \
                 the archive clears those at start and will not do it through a link",
            );
        }
    }
    fs::create_dir_all(root.join(OBJECTS_DIR))
        .map_err(|_| "MOMO_DRIVE_LOCAL_DIR could not be created or is not writable")?;
    fs::create_dir_all(root.join(SESSIONS_DIR))
        .map_err(|_| "MOMO_DRIVE_LOCAL_DIR could not be created or is not writable")?;
    fs::create_dir_all(root.join(INCOMING_DIR))
        .map_err(|_| "MOMO_DRIVE_LOCAL_DIR could not be created or is not writable")?;
    let probe = root.join(WRITE_PROBE);
    {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&probe)
            .map_err(|_| "MOMO_DRIVE_LOCAL_DIR could not be created or is not writable")?;
        file.write_all(b"ok")
            .map_err(|_| "MOMO_DRIVE_LOCAL_DIR could not be created or is not writable")?;
    }
    let _ = fs::remove_file(&probe);
    root.canonicalize()
        .map_err(|_| "MOMO_DRIVE_LOCAL_DIR could not be created or is not writable")
}

/// Reject the three escape families the packet names: `../`, absolute paths,
/// and a symlink that would leave the archive root.
pub fn resolve_local_id(root: &Path, id: &str) -> Result<PathBuf, DriveError> {
    if !valid_local_id(id) {
        return Err(DriveError::InvalidArguments(
            "archive object id is not an opaque local id".into(),
        ));
    }
    let root_canon = root
        .canonicalize()
        .map_err(|_| DriveError::InvalidArguments("archive root is not a directory".into()))?;
    let candidate = root_canon.join(id);
    if candidate
        .parent()
        .is_none_or(|parent| parent != root_canon.as_path())
    {
        return Err(DriveError::InvalidArguments(
            "archive object id escaped the archive root".into(),
        ));
    }
    refuse_symlink(&candidate)?;
    if candidate.exists() {
        let canon = candidate
            .canonicalize()
            .map_err(|_| DriveError::AccessDenied)?;
        if !canon.starts_with(&root_canon) {
            return Err(DriveError::AccessDenied);
        }
    }
    Ok(candidate)
}

fn valid_local_id(id: &str) -> bool {
    valid_drive_id(id)
}

fn refuse_symlink(path: &Path) -> Result<(), DriveError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(DriveError::AccessDenied),
        Ok(_) | Err(_) => Ok(()),
    }
}

fn object_path(root: &Path, file_id: &str) -> Result<PathBuf, DriveError> {
    resolve_local_id(&root.join(OBJECTS_DIR), file_id)
}

fn meta_path(root: &Path, file_id: &str) -> Result<PathBuf, DriveError> {
    let object = object_path(root, file_id)?;
    Ok(object.with_file_name(format!("{file_id}{META_SUFFIX}")))
}

fn session_path(root: &Path, token: &str) -> Result<PathBuf, DriveError> {
    resolve_local_id(&root.join(SESSIONS_DIR), token)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), DriveError> {
    refuse_symlink(path)?;
    let tmp_name = format!(
        "{}.tmp",
        path.file_name()
            .ok_or(DriveError::UpstreamFailure)?
            .to_string_lossy()
    );
    let tmp = path.with_file_name(tmp_name);
    // A write that fails part-way (a full disk) still created the file: it is
    // removed on that path too, not only when the rename fails.
    if fs::write(&tmp, bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(DriveError::UpstreamFailure);
    }
    fs::rename(&tmp, path).map_err(|_| {
        let _ = fs::remove_file(&tmp);
        DriveError::UpstreamFailure
    })
}

/// What [`clear_pending`] removed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct Cleared {
    sessions: usize,
    partials: usize,
}

/// Remove every pending upload session, every body that was being received,
/// and every interrupted write under `root`. Best effort: a file that cannot
/// be removed is still refused by the deadline and landed-object checks.
fn clear_pending(root: &Path) -> Cleared {
    fn remove_files(dir: &Path, keep: impl Fn(&str) -> bool) -> usize {
        let Ok(entries) = fs::read_dir(dir) else {
            return 0;
        };
        let mut removed = 0;
        for entry in entries.flatten() {
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            let name = entry.file_name();
            if is_dir || keep(&name.to_string_lossy()) {
                continue;
            }
            if fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
        removed
    }
    Cleared {
        sessions: remove_files(&root.join(SESSIONS_DIR), |_| false),
        partials: remove_files(&root.join(INCOMING_DIR), |_| false)
            + remove_files(&root.join(OBJECTS_DIR), |name| !name.ends_with(TMP_SUFFIX)),
    }
}

/// Create `path` (which must not exist) holding `bytes`; nothing is left
/// behind when that fails.
fn write_new(path: &Path, bytes: &[u8]) -> Result<(), DriveError> {
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .and_then(|mut file| file.write_all(bytes));
    if written.is_err() {
        let _ = fs::remove_file(path);
        return Err(DriveError::UpstreamFailure);
    }
    Ok(())
}

/// Move a finished file from `incoming/` to its place in `objects/`.
fn publish(disk: &dyn Disk, from: &Path, to: &Path) -> Result<(), DriveError> {
    refuse_symlink(to)?;
    disk.rename(from, to)
        .map_err(|_| DriveError::UpstreamFailure)
}

/// The three calls that decide whether an upload survives a crash, in the order
/// the upload makes them (ADR-0151 증보 5 D2): make the finished part durable
/// ([`Disk::sync_file`]), rename it into `objects/` ([`Disk::rename`] — metadata
/// first, object last), make those renames durable ([`Disk::sync_dir`]).
///
/// They sit behind a trait for one reason: so a test can **record** that they
/// happen, and in what order, and **make one of them fail**. A stand-in cannot see
/// the kernel; it does see this archive's side of the contract. Take a call out of
/// the upload's flow and the record changes — nothing sits beside the call that a
/// test could be satisfied by while the real call is replaced. What [`OsDisk`]
/// does with each call is one line, and that line is the one thing in-process
/// tests cannot see (the Linux `strace` run in the #4671 hand-off does).
#[async_trait]
trait Disk: Send + Sync + std::fmt::Debug {
    /// `fsync` of a finished part: its bytes and its length reach the disk. Called
    /// after the last byte was written and **before** the part is renamed into
    /// `objects/`: `flush` only hands the bytes to the kernel, and a 300 MiB part
    /// is a large window of dirty pages.
    async fn sync_file(&self, file: &tokio::fs::File) -> std::io::Result<()>;

    /// Move `from` to `to`.
    fn rename(&self, from: &Path, to: &Path) -> std::io::Result<()>;

    /// `fsync` of a directory: the renames made inside it reach the disk. Called
    /// **after** the object is renamed into `objects/`; without it a crash could
    /// lose the name of an object whose bytes were already durable.
    fn sync_dir(&self, dir: &Path) -> std::io::Result<()>;
}

/// The real thing.
#[derive(Debug, Clone, Copy)]
struct OsDisk;

#[async_trait]
impl Disk for OsDisk {
    async fn sync_file(&self, file: &tokio::fs::File) -> std::io::Result<()> {
        file.sync_all().await
    }

    fn rename(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        fs::rename(from, to)
    }

    #[cfg(unix)]
    fn sync_dir(&self, dir: &Path) -> std::io::Result<()> {
        fs::File::open(dir)?.sync_all()
    }

    /// A directory cannot be opened for `fsync` outside Unix; the server runs on
    /// Unix volumes, and elsewhere this is a no-op rather than a failure.
    #[cfg(not(unix))]
    fn sync_dir(&self, _dir: &Path) -> std::io::Result<()> {
        Ok(())
    }
}

/// Removes a body file under `incoming/` when dropped, however the upload
/// ended: published (the file was renamed away and this is a no-op), refused,
/// or cut off because the future was dropped mid-stream — a cancelled request
/// (#2631 review R10). The next start clears `incoming/` as well; this keeps a
/// running process from collecting them in between.
struct PartFile(PathBuf);

impl Drop for PartFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Write `body` into `part` as it arrives, refusing at the first byte over the
/// ceiling or past a known declaration. Returns the measured length and the
/// SHA-256 digest of the stored bytes.
///
/// Hashing runs on a dedicated blocking task fed zero-copy `Bytes` chunks over a
/// bounded channel so digest calculation overlaps with disk writes and `fsync`
/// (#7343).
///
/// The file is created synchronously: a create still in flight on the blocking
/// pool when the future is dropped would land after [`PartFile`] had already
/// cleaned up. Every write after it goes to that file descriptor, so a dropped
/// future can only ever leave an unlinked inode behind.
async fn stream_into(
    disk: &dyn Disk,
    part: &Path,
    mut body: UploadBody,
    declared: i64,
) -> Result<(i64, [u8; 32]), DriveError> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(part)
        .map_err(|_| DriveError::UpstreamFailure)?;
    let mut file = tokio::fs::File::from_std(file);
    let mut length = ReceivedLength::new(declared);
    let (hash_tx, mut hash_rx) = tokio::sync::mpsc::channel::<Bytes>(4);
    let hasher_task = tokio::task::spawn_blocking(move || {
        let mut hasher = DigestContext::new(&SHA256);
        while let Some(chunk) = hash_rx.blocking_recv() {
            hasher.update(&chunk);
        }
        let digest = hasher.finish();
        let mut out = [0u8; 32];
        out.copy_from_slice(digest.as_ref());
        out
    });
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| interrupted_upload())?;
        length.add(chunk.len())?;
        // Hand a cheap refcounted handle to the hasher task before writing to disk
        // so hashing overlaps with `write_all` and `sync_file`.
        hash_tx
            .send(chunk.clone())
            .await
            .map_err(|_| DriveError::UpstreamFailure)?;
        file.write_all(&chunk)
            .await
            .map_err(|_| DriveError::UpstreamFailure)?;
    }
    drop(hash_tx);
    // A body the declaration refuses is dropped unsynced: only one that is about
    // to be published pays for the `fsync`.
    let measured = length.finish()?;
    file.flush()
        .await
        .map_err(|_| DriveError::UpstreamFailure)?;
    // ADR-0151 증보 5 D2: the part is made durable **before** it is renamed into
    // `objects/`. `flush` only hands the bytes to the kernel; a 300 MiB part is a
    // large window of dirty pages, and a host that dies inside it would leave an
    // object PostgreSQL believes is `complete` cut short on disk. This runs here,
    // outside the archive lock, so a long `fsync` never holds up another upload.
    disk.sync_file(&file)
        .await
        .map_err(|_| DriveError::UpstreamFailure)?;
    let sha256 = hasher_task.await.map_err(|_| DriveError::UpstreamFailure)?;
    Ok((measured, sha256))
}

/// `length` bytes of `file` from its current position, handed on in chunks of at
/// most [`READ_CHUNK_BYTES`]. A file that ends before `length` bytes were read
/// (truncated under the reader) is an error item, not a short success: the
/// caller has already promised that many bytes.
fn read_chunks(
    file: tokio::fs::File,
    length: u64,
) -> futures::stream::BoxStream<'static, Result<Bytes, DriveError>> {
    futures::stream::try_unfold((file, length), |(mut file, remaining)| async move {
        if remaining == 0 {
            return Ok(None);
        }
        let want = remaining.min(READ_CHUNK_BYTES as u64);
        let mut chunk = BytesMut::with_capacity(want as usize);
        // `take` is the bound: a buffer the allocator rounded up could otherwise
        // be filled past what is left of the range.
        let read = (&mut file)
            .take(want)
            .read_buf(&mut chunk)
            .await
            .map_err(|_| DriveError::UpstreamFailure)?;
        if read == 0 {
            return Err(DriveError::UpstreamFailure);
        }
        Ok(Some((chunk.freeze(), (file, remaining - read as u64))))
    })
    .boxed()
}

/// Wall clock in Unix epoch milliseconds — the unit a session file stores, so
/// a deadline outlives the process that set it.
fn epoch_ms_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis().min(i64::MAX as u128) as i64)
}

fn duration_ms(duration: Duration) -> i64 {
    duration.as_millis().min(i64::MAX as u128) as i64
}

fn read_meta(root: &Path, file_id: &str) -> Result<StoredMeta, DriveError> {
    let path = meta_path(root, file_id)?;
    refuse_symlink(&path)?;
    let raw = fs::read(&path).map_err(|_| DriveError::FileNotFound)?;
    serde_json::from_slice(&raw).map_err(|_| DriveError::FileNotFound)
}

#[async_trait]
impl DriveArchive for LocalDriveArchive {
    fn backend_kind(&self) -> &'static str {
        "local"
    }

    async fn health_check(&self) -> Result<(), DriveError> {
        let root_ok = tokio::fs::metadata(&self.root)
            .await
            .is_ok_and(|meta| meta.is_dir());
        let objects_ok = tokio::fs::metadata(self.root.join(OBJECTS_DIR))
            .await
            .is_ok_and(|meta| meta.is_dir());
        if root_ok && objects_ok {
            Ok(())
        } else {
            Err(DriveError::UpstreamFailure)
        }
    }

    fn accepts_stub_uploads(&self) -> bool {
        !self.read_only
    }

    async fn create_resumable_upload(
        &self,
        _channel_id: Uuid,
        name: &str,
        mime: &str,
        size_bytes: i64,
    ) -> Result<DriveUploadSession, DriveError> {
        if self.read_only {
            return Err(DriveError::AccessDenied);
        }
        if !(0..=MAX_ATTACHMENT_BYTES).contains(&size_bytes) {
            return Err(DriveError::ContentTooLarge);
        }
        let _guard = self.lock.lock().await;
        let token = Uuid::new_v4().to_string().to_lowercase();
        let file_id = format!("local-{}", Uuid::new_v4().to_string().to_lowercase());
        let pending = PendingSession {
            file_id: file_id.clone(),
            name: name.to_string(),
            mime: mime.to_string(),
            size_bytes,
            expires_at_ms: Some(epoch_ms_now().saturating_add(duration_ms(self.session_ttl))),
        };
        let session = session_path(&self.root, &token)?;
        let body = serde_json::to_vec(&pending).map_err(|_| DriveError::UpstreamFailure)?;
        atomic_write(&session, &body)?;
        // Boot-time assembly only. When `MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL` is
        // `same-origin`, momo-server rewrites this URL from the request's
        // Caddy-normalized Host / X-Forwarded-Proto (ADR-0167 reused by
        // ADR-0169 증보 1). An absolute env value stays verbatim here.
        Ok(DriveUploadSession {
            drive_file_id: file_id,
            upload_url: format!("{}/__momo_stub/drive/uploads/{token}", self.base_url),
        })
    }

    async fn file_metadata(&self, file_id: &str) -> Result<DriveFile, DriveError> {
        let _guard = self.lock.lock().await;
        let meta = read_meta(&self.root, file_id)?;
        let object = object_path(&self.root, file_id)?;
        if !object.is_file() {
            return Err(DriveError::FileNotFound);
        }
        let measured = fs::metadata(&object)
            .map_err(|_| DriveError::FileNotFound)?
            .len();
        if measured > i64::MAX as u64 {
            return Err(DriveError::ContentTooLarge);
        }
        Ok(DriveFile {
            drive_file_id: file_id.to_string(),
            name: meta.name,
            mime: meta.mime,
            size_bytes: measured as i64,
            sha256: meta.sha256.as_deref().and_then(parse_sha256_hex),
        })
    }

    async fn delete_file(&self, file_id: &str) -> Result<(), DriveError> {
        if self.read_only {
            return Err(DriveError::AccessDenied);
        }
        let _guard = self.lock.lock().await;
        // `object_path` rejects anything outside the id alphabet, so a stored id
        // can never name a path outside `objects/`.
        let object = object_path(&self.root, file_id)?;
        let meta = meta_path(&self.root, file_id)?;
        refuse_symlink(&object)?;
        refuse_symlink(&meta)?;
        for path in [&object, &meta] {
            match fs::remove_file(path) {
                Ok(()) => {}
                // Already gone is success.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(DriveError::UpstreamFailure),
            }
        }
        Ok(())
    }

    async fn file_content(
        &self,
        file_id: &str,
        max_bytes: i64,
    ) -> Result<DriveContent, DriveError> {
        let _guard = self.lock.lock().await;
        let meta = read_meta(&self.root, file_id)?;
        let object = object_path(&self.root, file_id)?;
        refuse_symlink(&object)?;
        let bytes = fs::read(&object).map_err(|_| DriveError::FileNotFound)?;
        if bytes.len() as i64 > max_bytes {
            return Err(DriveError::ContentTooLarge);
        }
        Ok(DriveContent {
            mime: meta.mime,
            size_bytes: bytes.len() as i64,
            body: Box::pin(futures::stream::once(async move { Ok(Bytes::from(bytes)) })),
        })
    }

    /// A range of one object, read from disk a chunk at a time (ADR-0151 증보 5
    /// D3, #4671). Unlike [`DriveArchive::file_content`] — which still reads a
    /// whole object into memory under the lock and is kept for the small-file
    /// callers — nothing here grows with the object, and the lock is gone before
    /// the first byte is read.
    async fn file_range(
        &self,
        file_id: &str,
        range: ByteRange,
        max_bytes: i64,
    ) -> Result<DriveRangeContent, DriveError> {
        // The lock covers what has to agree with a publish or a delete: both
        // halves of the object are present, and one descriptor is open. It is
        // released at the end of this block, before any byte is read. The stream
        // owns the descriptor and nothing else, so a reader that stops polling
        // stalls only itself — never an upload, a session or a metadata read.
        let (file, total) = {
            let _guard = self.lock.lock().await;
            read_meta(&self.root, file_id)?;
            let object = object_path(&self.root, file_id)?;
            refuse_symlink(&object)?;
            let file = fs::File::open(&object).map_err(|_| DriveError::FileNotFound)?;
            let measured = file.metadata().map_err(|_| DriveError::FileNotFound)?;
            if !measured.is_file() {
                return Err(DriveError::FileNotFound);
            }
            (file, measured.len())
        };
        let total_size_bytes = i64::try_from(total).map_err(|_| DriveError::ContentTooLarge)?;
        if total_size_bytes > max_bytes {
            return Err(DriveError::ContentTooLarge);
        }
        // The caller resolved the range against its own record of the size. An
        // object shorter than that record is a disagreement to refuse now, not a
        // body that runs dry after the headers have gone out.
        if range.end() >= total {
            return Err(DriveError::UpstreamFailure);
        }
        let mut file = tokio::fs::File::from_std(file);
        file.set_max_buf_size(READ_CHUNK_BYTES);
        file.seek(std::io::SeekFrom::Start(range.start()))
            .await
            .map_err(|_| DriveError::UpstreamFailure)?;
        Ok(DriveRangeContent {
            total_size_bytes,
            body: read_chunks(file, range.length()),
        })
    }

    async fn accept_stub_upload(
        &self,
        token: &str,
        mime: Option<&str>,
        content_length: Option<u64>,
        body: UploadBody,
    ) -> Result<(), DriveError> {
        if self.read_only {
            return Err(DriveError::AccessDenied);
        }
        // 1–2. The capability and the headers, before a byte is pulled.
        let first = {
            let _guard = self.lock.lock().await;
            self.live_session(token)?.1
        };
        refuse_before_body(first.size_bytes, &first.mime, mime, content_length)?;

        // 3. The body, into a private file — outside the lock, so one slow
        // upload never holds up another — and refused at the first byte too
        // many. A refusal here stores nothing and spends nothing.
        let part = PartFile(
            self.root
                .join(INCOMING_DIR)
                .join(format!("{}.{PART_SUFFIX}", Uuid::new_v4())),
        );
        let (measured, sha256) =
            stream_into(self.disk.as_ref(), &part.0, body, first.size_bytes).await?;

        // 4. Checked again, spent, published — one critical section. `part`
        // removes the body file on the way out unless the publish moved it.
        let _guard = self.lock.lock().await;
        self.spend_and_publish(token, &first, &part.0, measured, sha256)
    }
}

impl LocalDriveArchive {
    /// The session file behind `token`, if it can still accept an upload. One
    /// that cannot — expired, written before #2615, or its object (or either
    /// half of it) already landed — is forgotten with its refusal, and the
    /// refusal is the unknown-token one. Called under the lock.
    fn live_session(&self, token: &str) -> Result<(PathBuf, PendingSession), DriveError> {
        let session = session_path(&self.root, token)?;
        let raw = fs::read(&session).map_err(|_| DriveError::FileNotFound)?;
        let pending: PendingSession =
            serde_json::from_slice(&raw).map_err(|_| DriveError::FileNotFound)?;
        let object = object_path(&self.root, &pending.file_id)?;
        let meta = meta_path(&self.root, &pending.file_id)?;
        let landed = object.exists() || meta.exists();
        if pending.expired(epoch_ms_now()) || landed {
            let _ = fs::remove_file(&session);
            return Err(DriveError::FileNotFound);
        }
        Ok((session, pending))
    }

    /// Step 4, under the lock. The capability is read again — a concurrent PUT
    /// may have spent it, or it may have expired while the body arrived — and
    /// spent **before** the bytes become readable. The other order leaves a
    /// window (a failed delete, a crash) in which the bytes have landed and the
    /// URL still opens; this one fails closed: a storage failure costs the
    /// client a new session, which is how every client retries.
    fn spend_and_publish(
        &self,
        token: &str,
        first: &PendingSession,
        part: &Path,
        measured: i64,
        sha256: [u8; 32],
    ) -> Result<(), DriveError> {
        let (session, pending) = self.live_session(token)?;
        if pending.file_id != first.file_id {
            // The session file changed under the body: not the capability the
            // body was checked against.
            return Err(DriveError::FileNotFound);
        }
        if let Some(error) = uploaded_size_refusal(pending.size_bytes, measured) {
            return Err(error);
        }
        let object = object_path(&self.root, &pending.file_id)?;
        let meta = meta_path(&self.root, &pending.file_id)?;
        let stored = StoredMeta {
            name: pending.name,
            mime: pending.mime,
            size_bytes: measured,
            sha256: Some(encode_sha256_hex(&sha256)),
        };
        let meta_bytes = serde_json::to_vec(&stored).map_err(|_| DriveError::UpstreamFailure)?;
        let meta_part = part.with_extension("meta");
        write_new(&meta_part, &meta_bytes)?;
        if fs::remove_file(&session).is_err() {
            let _ = fs::remove_file(&meta_part);
            return Err(DriveError::UpstreamFailure);
        }
        // Metadata first, then the object. A reader needs both, so neither half
        // is readable alone; a failure takes back only what this call placed —
        // the landed check proved both paths empty a moment ago, under the lock.
        if let Err(error) = publish(self.disk.as_ref(), &meta_part, &meta) {
            let _ = fs::remove_file(&meta_part);
            return Err(error);
        }
        if let Err(error) = publish(self.disk.as_ref(), part, &object) {
            let _ = fs::remove_file(&meta);
            return Err(error);
        }
        // Both renames are in the page cache until their directory is synced, and
        // a crash before then could lose the *names* of an object whose bytes are
        // already durable (gone, not cut short). Fail closed like everything else
        // here: if the directory cannot be made durable, take back what this call
        // placed — the client starts a new session, as it does for any failure.
        // Both files are in `objects/`, so one call covers them.
        let made_durable = object
            .parent()
            .is_some_and(|dir| self.disk.sync_dir(dir).is_ok());
        if !made_durable {
            let _ = fs::remove_file(&object);
            let _ = fs::remove_file(&meta);
            return Err(DriveError::UpstreamFailure);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A body delivered in one chunk — what the route hands over for a small
    /// upload once the transport has it.
    fn body(bytes: &[u8]) -> UploadBody {
        let chunk = Bytes::copy_from_slice(bytes);
        futures::stream::once(async move { Ok(chunk) }).boxed()
    }
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    struct DirGuard(PathBuf);
    impl Drop for DirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp_root() -> (PathBuf, DirGuard) {
        let dir = std::env::temp_dir().join(format!(
            "oort-drive-local-{}-{}",
            std::process::id(),
            TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("temp root");
        (dir.clone(), DirGuard(dir))
    }

    async fn collect(content: DriveContent) -> Vec<u8> {
        let mut body = content.body;
        let mut out = Vec::new();
        while let Some(chunk) = body.next().await {
            out.extend_from_slice(&chunk.expect("chunk"));
        }
        out
    }

    fn token_from(session: &DriveUploadSession) -> String {
        session
            .upload_url
            .rsplit('/')
            .next()
            .expect("token")
            .to_string()
    }

    #[test]
    fn prepare_creates_a_missing_directory() {
        let (dir, _guard) = temp_root();
        let nested = dir.join("archive");
        assert!(!nested.exists());
        let created = prepare_local_dir(nested.to_str().expect("utf8")).expect("create");
        assert!(created.join(OBJECTS_DIR).is_dir());
        assert!(created.join(SESSIONS_DIR).is_dir());
    }

    #[test]
    fn prepare_refuses_a_path_that_is_not_a_directory() {
        let (dir, _guard) = temp_root();
        let file = dir.join("not-a-dir");
        fs::write(&file, b"nope").expect("file");
        assert!(prepare_local_dir(file.to_str().expect("utf8")).is_err());
    }

    #[test]
    fn path_escape_rejects_dotdot_absolute_and_symlink() {
        let (dir, _guard) = temp_root();
        let root = prepare_local_dir(dir.to_str().expect("utf8")).expect("root");
        let objects = root.join(OBJECTS_DIR);

        assert!(
            matches!(
                resolve_local_id(&objects, "../passwd"),
                Err(DriveError::InvalidArguments(_))
            ),
            "dot-dot traversal"
        );
        assert!(
            matches!(
                resolve_local_id(&objects, "/etc/passwd"),
                Err(DriveError::InvalidArguments(_))
            ),
            "absolute path"
        );

        let target = dir.join("outside.txt");
        fs::write(&target, b"secret").expect("outside");
        let link = objects.join("escaped");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
        #[cfg(not(unix))]
        {
            let _ = (target, link);
            return;
        }
        assert_eq!(
            resolve_local_id(&objects, "escaped").expect_err("symlink"),
            DriveError::AccessDenied
        );
    }

    #[tokio::test]
    async fn delete_file_removes_object_and_meta_is_idempotent_and_refuses_odd_ids() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "a.png", "image/png", 5)
            .await
            .expect("session");
        archive
            .accept_stub_upload(
                &token_from(&session),
                Some("image/png"),
                None,
                body(b"hello"),
            )
            .await
            .expect("upload");
        archive
            .file_metadata(&session.drive_file_id)
            .await
            .expect("landed");
        archive
            .delete_file(&session.drive_file_id)
            .await
            .expect("delete");
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("gone"),
            DriveError::FileNotFound
        );
        archive
            .delete_file(&session.drive_file_id)
            .await
            .expect("again");
        assert!(archive.delete_file("../../etc/passwd").await.is_err());
    }

    #[tokio::test]
    async fn store_read_delete_round_trips_and_keeps_the_filename_off_disk() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let nasty_name = "../../etc/passwd.txt";
        let session = archive
            .create_resumable_upload(Uuid::nil(), nasty_name, "text/plain", 5)
            .await
            .expect("session");
        assert!(
            session.drive_file_id.starts_with("local-"),
            "{}",
            session.drive_file_id
        );
        assert!(
            session
                .upload_url
                .starts_with("http://127.0.0.1:9/__momo_stub/drive/uploads/"),
            "{}",
            session.upload_url
        );
        archive
            .accept_stub_upload(
                &token_from(&session),
                Some("text/plain"),
                None,
                body(b"hello"),
            )
            .await
            .expect("upload");

        let metadata = archive
            .file_metadata(&session.drive_file_id)
            .await
            .expect("metadata");
        assert_eq!(metadata.name, nasty_name);
        assert_eq!(metadata.size_bytes, 5);
        let content = archive
            .file_content(&session.drive_file_id, MAX_ATTACHMENT_BYTES)
            .await
            .expect("content");
        assert_eq!(collect(content).await, b"hello");

        let mut found_user_name = false;
        let walker = walkdir_names(&archive.root);
        for name in &walker {
            if name.contains("passwd") || name.contains("etc") {
                found_user_name = true;
            }
        }
        assert!(
            !found_user_name,
            "user filename leaked onto disk: {walker:?}"
        );

        archive
            .delete(&session.drive_file_id)
            .await
            .expect("delete");
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("gone"),
            DriveError::FileNotFound
        );
    }

    fn walkdir_names(root: &Path) -> Vec<String> {
        let mut names = Vec::new();
        fn rec(path: &Path, names: &mut Vec<String>) {
            let Ok(entries) = fs::read_dir(path) else {
                return;
            };
            for entry in entries.flatten() {
                names.push(entry.file_name().to_string_lossy().into_owned());
                let child = entry.path();
                if child.is_dir() {
                    rec(&child, names);
                }
            }
        }
        rec(root, &mut names);
        names
    }

    #[tokio::test]
    async fn metadata_is_absent_until_bytes_land() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("no bytes yet"),
            DriveError::FileNotFound
        );
    }

    #[tokio::test]
    async fn a_read_over_the_ceiling_is_refused() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "big.bin", "application/octet-stream", 8)
            .await
            .expect("session");
        archive
            .accept_stub_upload(&token_from(&session), None, None, body(&[0u8; 8]))
            .await
            .expect("upload");
        assert_eq!(
            archive
                .file_content(&session.drive_file_id, 4)
                .await
                .expect_err("over the ceiling"),
            DriveError::ContentTooLarge
        );
    }

    #[tokio::test]
    async fn a_session_over_the_ceiling_is_refused_before_bytes() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        assert_eq!(
            archive
                .create_resumable_upload(
                    Uuid::nil(),
                    "huge.bin",
                    "application/octet-stream",
                    MAX_ATTACHMENT_BYTES + 1
                )
                .await
                .expect_err("over the ceiling"),
            DriveError::ContentTooLarge
        );
    }

    #[tokio::test]
    async fn a_zero_declaration_records_the_received_length() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 0)
            .await
            .expect("session");
        let token = token_from(&session);
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("unknown declaration accepts measured bytes");
        let metadata = archive
            .file_metadata(&session.drive_file_id)
            .await
            .expect("metadata");
        assert_eq!(metadata.size_bytes, 5);
    }

    #[tokio::test]
    async fn an_upload_that_contradicts_its_session_is_refused() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        assert!(matches!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"too long"))
                .await,
            Err(DriveError::InvalidArguments(_))
        ));
        assert!(matches!(
            archive
                .accept_stub_upload(&token, Some("image/png"), None, body(b"hello"))
                .await,
            Err(DriveError::InvalidArguments(_))
        ));
        assert_eq!(
            archive
                .accept_stub_upload(
                    "00000000-0000-4000-8000-000000000000",
                    None,
                    None,
                    body(b"hello")
                )
                .await
                .expect_err("unknown token"),
            DriveError::FileNotFound
        );
    }

    // ---- #2615: the capability is single-use and expires ------------------

    fn session_file(archive: &LocalDriveArchive, token: &str) -> PathBuf {
        archive.root.join(SESSIONS_DIR).join(token)
    }

    /// Rewrite one field of a session file the way an old binary, a restored
    /// backup or the passage of time would have left it.
    fn edit_session(
        archive: &LocalDriveArchive,
        token: &str,
        edit: impl FnOnce(&mut serde_json::Value),
    ) {
        let path = session_file(archive, token);
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("session file")).expect("session json");
        edit(&mut value);
        fs::write(&path, serde_json::to_vec(&value).expect("json")).expect("rewrite session");
    }

    async fn stored_bytes(archive: &LocalDriveArchive, file_id: &str) -> Vec<u8> {
        collect(
            archive
                .file_content(file_id, MAX_ATTACHMENT_BYTES)
                .await
                .expect("content"),
        )
        .await
    }

    /// **Red proof (#2615).** The first upload spends the capability. Before
    /// the fix the session file outlived the PUT, so the same URL could swap
    /// the bytes of an attachment that had already been completed and posted
    /// — same mime and same length were the only conditions.
    #[tokio::test]
    async fn an_upload_capability_is_spent_by_its_first_upload() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "contract.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("first upload");
        assert!(
            !session_file(&archive, &token).exists(),
            "the upload that landed spent the session: its file is gone"
        );

        // Same mime, same length: the only shape the old checks let through.
        let replay = archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"HACKD"))
            .await;
        let now_stored = stored_bytes(&archive, &session.drive_file_id).await;
        assert_eq!(
            (replay, String::from_utf8_lossy(&now_stored).into_owned()),
            (Err(DriveError::FileNotFound), "hello".to_string()),
            "a spent capability must answer not-found and leave the landed bytes alone"
        );
        // A fresh process over the same volume must not find it either.
        let reopened = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("reopen");
        assert_eq!(
            reopened
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"HACKD"))
                .await
                .expect_err("still spent after a restart"),
            DriveError::FileNotFound
        );
        assert_eq!(
            stored_bytes(&reopened, &session.drive_file_id).await,
            b"hello"
        );
    }

    /// An object a janitor removed must not come back through the URL that
    /// first wrote it. Separates "the session is spent" from "an existing
    /// object is never overwritten": here there is no object left to protect.
    #[tokio::test]
    async fn a_deleted_object_cannot_be_resurrected_through_its_old_capability() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("first upload");
        archive
            .delete(&session.drive_file_id)
            .await
            .expect("janitor delete");
        assert_eq!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"HACKD"))
                .await
                .expect_err("spent capability"),
            DriveError::FileNotFound
        );
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("nothing was resurrected"),
            DriveError::FileNotFound
        );
    }

    /// A session file that comes back after its upload landed — a volume
    /// restored from a backup taken mid-upload — must not be able to
    /// overwrite the object that landed. Its expiry is still in the future.
    #[tokio::test]
    async fn a_resurrected_session_cannot_overwrite_an_object_that_landed() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "contract.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let saved = fs::read(session_file(&archive, &token)).expect("session file");
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("first upload");

        fs::write(session_file(&archive, &token), &saved).expect("restore session file");
        edit_session(&archive, &token, |value| {
            value["expires_at_ms"] = serde_json::json!(epoch_ms_now() + 3_600_000);
        });
        assert_eq!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"HACKD"))
                .await
                .expect_err("an object that landed is never replaced"),
            DriveError::FileNotFound
        );
        assert_eq!(
            stored_bytes(&archive, &session.drive_file_id).await,
            b"hello"
        );
    }

    /// An expired capability is refused before its bytes are looked at, and
    /// forgotten: the session file goes with the refusal.
    #[tokio::test]
    async fn an_expired_capability_is_refused_and_forgotten() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        edit_session(&archive, &token, |value| {
            value["expires_at_ms"] = serde_json::json!(epoch_ms_now() - 1);
        });
        assert_eq!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
                .await
                .expect_err("expired"),
            DriveError::FileNotFound
        );
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("no bytes landed"),
            DriveError::FileNotFound
        );
        assert!(
            !session_file(&archive, &token).exists(),
            "an expired session is removed when it is refused"
        );
    }

    /// Session files written before #2615 carry no expiry — and every
    /// completed upload left one behind. They are refused, never treated as
    /// immortal, or every URL ever handed out would stay live after the fix.
    #[tokio::test]
    async fn a_session_file_without_an_expiry_is_refused() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        edit_session(&archive, &token, |value| {
            value
                .as_object_mut()
                .expect("session object")
                .remove("expires_at_ms");
        });
        assert_eq!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
                .await
                .expect_err("a legacy session has no lifetime left"),
            DriveError::FileNotFound
        );
        assert!(!session_file(&archive, &token).exists());
    }

    /// Every session this binary mints carries the shared deadline — without
    /// it the legacy refusal above would turn away every upload.
    #[tokio::test]
    async fn a_minted_session_carries_the_shared_deadline() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        assert_eq!(archive.session_ttl, UPLOAD_SESSION_TTL);
        let before = epoch_ms_now();
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let after = epoch_ms_now();
        let stored: PendingSession = serde_json::from_slice(
            &fs::read(session_file(&archive, &token_from(&session))).expect("session file"),
        )
        .expect("session json");
        let ttl = duration_ms(UPLOAD_SESSION_TTL);
        let deadline = stored.expires_at_ms.expect("a deadline is written");
        assert!(
            (before + ttl..=after + ttl).contains(&deadline),
            "deadline {deadline} is not mint time + {ttl} ms ({before}..={after})"
        );
    }

    #[tokio::test]
    async fn a_zero_lifetime_session_is_born_expired() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9")
            .expect("open")
            .with_upload_session_ttl(Duration::ZERO);
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        assert_eq!(
            archive
                .accept_stub_upload(
                    &token_from(&session),
                    Some("text/plain"),
                    None,
                    body(b"hello")
                )
                .await
                .expect_err("expired on arrival"),
            DriveError::FileNotFound
        );
    }

    fn incoming(archive: &LocalDriveArchive) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(archive.root.join(INCOMING_DIR))
            .expect("incoming dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// Fail closed, first half: the capability is spent before the bytes are
    /// readable, so a publish that fails outright leaves neither a live URL
    /// nor anything readable. Forced by making `objects/` unwritable after the
    /// session exists.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_publish_spends_the_capability_and_leaves_nothing_behind() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let objects = archive.root.join(OBJECTS_DIR);
        fs::set_permissions(&objects, fs::Permissions::from_mode(0o555)).expect("read-only");
        if fs::write(objects.join("probe"), b"x").is_ok() {
            // Running as root: permissions do not bind, so this proof cannot
            // be made here. Say so rather than pass vacuously.
            let _ = fs::remove_file(objects.join("probe"));
            fs::set_permissions(&objects, fs::Permissions::from_mode(0o755)).expect("restore");
            eprintln!("skipped: permissions do not bind for this user (root)");
            return;
        }
        let refused = archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await;
        fs::set_permissions(&objects, fs::Permissions::from_mode(0o755)).expect("restore");

        assert_eq!(refused, Err(DriveError::UpstreamFailure));
        assert!(
            !session_file(&archive, &token).exists(),
            "the session was spent before the bytes were published"
        );
        assert_eq!(
            fs::read_dir(&objects).expect("objects").count(),
            0,
            "nothing half-landed stays behind"
        );
        assert_eq!(
            incoming(&archive),
            Vec::<String>::new(),
            "no partial file stays behind"
        );
        assert_eq!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
                .await
                .expect_err("the client starts a new session"),
            DriveError::FileNotFound
        );
    }

    /// Fail closed, second half: metadata was published and the object then
    /// failed, so the metadata is taken back. Forced by unlinking the body's
    /// file while it is still being written, so the final rename finds nothing.
    #[tokio::test]
    async fn a_publish_that_fails_halfway_takes_back_the_first_half() {
        let (dir, _guard) = temp_root();
        let archive = std::sync::Arc::new(
            LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open"),
        );
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let (sender, receiver) =
            futures::channel::mpsc::unbounded::<Result<Bytes, std::io::Error>>();
        let upload = {
            let archive = archive.clone();
            let token = token.clone();
            tokio::spawn(async move {
                archive
                    .accept_stub_upload(&token, Some("text/plain"), None, receiver.boxed())
                    .await
            })
        };
        sender
            .unbounded_send(Ok(Bytes::from_static(b"hel")))
            .expect("send");
        let part = wait_for_part(&archive, 3).await;
        fs::remove_file(&part).expect("unlink the body mid-write");
        sender
            .unbounded_send(Ok(Bytes::from_static(b"lo")))
            .expect("send");
        drop(sender);

        assert_eq!(
            upload.await.expect("task"),
            Err(DriveError::UpstreamFailure)
        );
        let objects = archive.root.join(OBJECTS_DIR);
        assert!(
            !objects
                .join(format!("{}{META_SUFFIX}", session.drive_file_id))
                .exists(),
            "the metadata published before the failure was taken back"
        );
        assert!(!objects.join(&session.drive_file_id).exists());
        assert!(!session_file(&archive, &token).exists(), "spent");
        assert_eq!(incoming(&archive), Vec::<String>::new());
    }

    /// Wait until exactly one body file under `incoming/` holds `len` bytes.
    async fn wait_for_part(archive: &LocalDriveArchive, len: u64) -> PathBuf {
        for _ in 0..500 {
            if let Some(entry) = fs::read_dir(archive.root.join(INCOMING_DIR))
                .expect("incoming dir")
                .flatten()
                .find(|entry| entry.file_name().to_string_lossy().ends_with(PART_SUFFIX))
            {
                if entry.metadata().is_ok_and(|meta| meta.len() == len) {
                    return entry.path();
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!(
            "no body file under incoming/ reached {len} bytes while the body was still open: {:?}",
            incoming(archive)
        );
    }

    /// The retry policy: a PUT the archive refuses before storing anything
    /// (wrong length, wrong mime) leaves the capability usable, like a Google
    /// resumable session that has not received its bytes yet.
    #[tokio::test]
    async fn a_refused_upload_does_not_spend_the_capability() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        assert!(matches!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"too long"))
                .await,
            Err(DriveError::InvalidArguments(_))
        ));
        assert!(matches!(
            archive
                .accept_stub_upload(&token, Some("image/png"), None, body(b"hello"))
                .await,
            Err(DriveError::InvalidArguments(_))
        ));
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("the corrected upload lands");
        assert_eq!(
            stored_bytes(&archive, &session.drive_file_id).await,
            b"hello"
        );
    }

    // ---- #2628: nothing is read that could not be accepted -----------------

    /// A body that records whether anything ever asked it for a byte.
    fn tripwire() -> (UploadBody, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        let pulled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = pulled.clone();
        let stream = futures::stream::poll_fn(move |_| {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
            std::task::Poll::Ready(None)
        })
        .boxed();
        (stream, pulled)
    }

    fn pulled(flag: &std::sync::atomic::AtomicBool) -> bool {
        flag.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Every capability the archive refuses is refused before the body is
    /// touched: unknown, spent, expired, written before #2615, and one whose
    /// object — or either half of it — already landed. The last two also pin
    /// the landed check to "either half", not "both" (#2624 review S2).
    #[tokio::test]
    async fn an_unusable_capability_never_pulls_a_byte() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let mut cases: Vec<(&str, String, Option<PathBuf>)> = vec![(
            "unknown",
            "00000000-0000-4000-8000-000000000000".into(),
            None,
        )];

        let spent = archive
            .create_resumable_upload(Uuid::nil(), "a.txt", "text/plain", 5)
            .await
            .expect("session");
        archive
            .accept_stub_upload(
                &token_from(&spent),
                Some("text/plain"),
                None,
                body(b"hello"),
            )
            .await
            .expect("first upload");
        cases.push(("spent", token_from(&spent), None));

        let expired = archive
            .create_resumable_upload(Uuid::nil(), "b.txt", "text/plain", 5)
            .await
            .expect("session");
        edit_session(&archive, &token_from(&expired), |value| {
            value["expires_at_ms"] = serde_json::json!(epoch_ms_now() - 1);
        });
        cases.push(("expired", token_from(&expired), None));

        let legacy = archive
            .create_resumable_upload(Uuid::nil(), "c.txt", "text/plain", 5)
            .await
            .expect("session");
        edit_session(&archive, &token_from(&legacy), |value| {
            value
                .as_object_mut()
                .expect("object")
                .remove("expires_at_ms");
        });
        cases.push(("written before #2615", token_from(&legacy), None));

        let objects = archive.root.join(OBJECTS_DIR);
        let object_only = archive
            .create_resumable_upload(Uuid::nil(), "d.txt", "text/plain", 5)
            .await
            .expect("session");
        let half = objects.join(&object_only.drive_file_id);
        fs::write(&half, b"first").expect("object without metadata");
        cases.push((
            "object landed without metadata",
            token_from(&object_only),
            Some(half),
        ));

        let meta_only = archive
            .create_resumable_upload(Uuid::nil(), "e.txt", "text/plain", 5)
            .await
            .expect("session");
        let half = objects.join(format!("{}{META_SUFFIX}", meta_only.drive_file_id));
        fs::write(&half, b"first").expect("metadata without object");
        cases.push((
            "metadata landed without object",
            token_from(&meta_only),
            Some(half),
        ));

        for (label, token, landed_half) in cases {
            let (stream, flag) = tripwire();
            assert_eq!(
                archive
                    .accept_stub_upload(&token, Some("text/plain"), Some(5), stream)
                    .await,
                Err(DriveError::FileNotFound),
                "{label}"
            );
            assert!(
                !pulled(&flag),
                "{label}: the body was pulled before the refusal"
            );
            assert!(
                !session_file(&archive, &token).exists(),
                "{label}: a refused capability is forgotten"
            );
            if let Some(half) = landed_half {
                assert_eq!(
                    fs::read(&half).expect("half"),
                    b"first",
                    "{label}: untouched"
                );
            }
        }
        assert_eq!(incoming(&archive), Vec::<String>::new());
    }

    /// What the headers announce is refused before the body, and such a
    /// refusal leaves the capability usable.
    #[tokio::test]
    async fn a_header_refusal_never_pulls_a_byte_and_keeps_the_capability() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "a.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        for (label, mime, length, expected) in [
            (
                "over the ceiling",
                Some("text/plain"),
                Some(MAX_ATTACHMENT_BYTES as u64 + 1),
                "413",
            ),
            (
                "not the declared length",
                Some("text/plain"),
                Some(6),
                "400",
            ),
            ("not the declared mime", Some("image/png"), Some(5), "400"),
        ] {
            let (stream, flag) = tripwire();
            let refused = archive
                .accept_stub_upload(&token, mime, length, stream)
                .await
                .expect_err(label);
            let status = match refused {
                DriveError::ContentTooLarge => "413",
                DriveError::InvalidArguments(_) => "400",
                _ => "other",
            };
            assert_eq!(status, expected, "{label}: {refused:?}");
            assert!(
                !pulled(&flag),
                "{label}: the body was pulled before the refusal"
            );
            assert!(
                session_file(&archive, &token).exists(),
                "{label}: not spent"
            );
        }
        archive
            .accept_stub_upload(&token, Some("text/plain"), Some(5), body(b"hello"))
            .await
            .expect("the capability survived every header refusal");
        assert_eq!(
            stored_bytes(&archive, &session.drive_file_id).await,
            b"hello"
        );
    }

    /// The body reaches the disk while it is still arriving: the first chunk is
    /// in `incoming/` before the second is sent. An archive that gathered the
    /// body in memory first would never show it there and this would time out.
    #[tokio::test]
    async fn the_body_is_written_to_disk_as_it_arrives() {
        let (dir, _guard) = temp_root();
        let archive = std::sync::Arc::new(
            LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open"),
        );
        let session = archive
            .create_resumable_upload(Uuid::nil(), "a.bin", "application/octet-stream", 0)
            .await
            .expect("session");
        let token = token_from(&session);
        let (sender, receiver) =
            futures::channel::mpsc::unbounded::<Result<Bytes, std::io::Error>>();
        let upload = {
            let archive = archive.clone();
            let token = token.clone();
            tokio::spawn(async move {
                archive
                    .accept_stub_upload(&token, None, None, receiver.boxed())
                    .await
            })
        };
        let first = Bytes::from(vec![7u8; 64 * 1024]);
        sender.unbounded_send(Ok(first.clone())).expect("send");
        wait_for_part(&archive, first.len() as u64).await;
        sender
            .unbounded_send(Ok(Bytes::from_static(b"tail")))
            .expect("send");
        drop(sender);

        upload
            .await
            .expect("task")
            .expect("the streamed body lands");
        let mut expected = first.to_vec();
        expected.extend_from_slice(b"tail");
        assert_eq!(
            stored_bytes(&archive, &session.drive_file_id).await,
            expected
        );
        assert_eq!(incoming(&archive), Vec::<String>::new());
    }

    /// A body is not read past the byte that makes it unacceptable, and what
    /// was read is not kept.
    #[tokio::test]
    async fn a_body_past_its_declaration_is_refused_at_the_first_extra_byte() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "a.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let (rest, flag) = tripwire();
        let stream = futures::stream::once(async { Ok(Bytes::from_static(b"hello!")) })
            .chain(rest)
            .boxed();
        assert!(matches!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, stream)
                .await,
            Err(DriveError::InvalidArguments(_))
        ));
        assert!(
            !pulled(&flag),
            "the body was read past the first extra byte"
        );
        assert_eq!(incoming(&archive), Vec::<String>::new());
        assert!(session_file(&archive, &token).exists(), "not spent");
    }

    /// An undeclared body is cut at the ceiling: the byte after 100 MB is the
    /// last one read, and none of it is kept. Chunked transfers carry no
    /// Content-Length, so this is the only ceiling they meet.
    #[tokio::test]
    async fn a_body_over_the_ceiling_is_refused_without_reading_further() {
        static MIB: [u8; 1024 * 1024] = [0u8; 1024 * 1024];
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "big.bin", "application/octet-stream", 0)
            .await
            .expect("session");
        let token = token_from(&session);
        let chunks = (MAX_ATTACHMENT_BYTES as usize) / MIB.len();
        let (rest, flag) = tripwire();
        let stream = futures::stream::iter(
            std::iter::repeat_n(Bytes::from_static(&MIB), chunks)
                .chain(std::iter::once(Bytes::from_static(b"!")))
                .map(Ok),
        )
        .chain(rest)
        .boxed();
        assert_eq!(
            archive.accept_stub_upload(&token, None, None, stream).await,
            Err(DriveError::ContentTooLarge)
        );
        assert!(!pulled(&flag), "the body was read past the ceiling");
        assert_eq!(incoming(&archive), Vec::<String>::new());
        assert!(session_file(&archive, &token).exists(), "not spent");
    }

    /// A body the client broke off stores nothing and spends nothing.
    #[tokio::test]
    async fn an_interrupted_body_leaves_nothing_and_keeps_the_capability() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "a.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let broken = futures::stream::iter([
            Ok(Bytes::from_static(b"he")),
            Err(std::io::Error::other("connection reset")),
        ])
        .boxed();
        assert!(matches!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, broken)
                .await,
            Err(DriveError::InvalidArguments(_))
        ));
        assert_eq!(incoming(&archive), Vec::<String>::new());
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("nothing landed"),
            DriveError::FileNotFound
        );
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("the capability is still live");
    }

    /// Two PUTs racing one capability: the body that finishes first spends it;
    /// the other is refused at its commit and keeps nothing.
    #[tokio::test]
    async fn a_second_upload_racing_the_first_loses_at_commit() {
        let (dir, _guard) = temp_root();
        let archive = std::sync::Arc::new(
            LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open"),
        );
        let session = archive
            .create_resumable_upload(Uuid::nil(), "a.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let (sender, receiver) =
            futures::channel::mpsc::unbounded::<Result<Bytes, std::io::Error>>();
        let slow = {
            let archive = archive.clone();
            let token = token.clone();
            tokio::spawn(async move {
                archive
                    .accept_stub_upload(&token, Some("text/plain"), None, receiver.boxed())
                    .await
            })
        };
        sender
            .unbounded_send(Ok(Bytes::from_static(b"slow!")))
            .expect("send");
        wait_for_part(&archive, 5).await;

        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"fast!"))
            .await
            .expect("the body that finishes first lands");
        drop(sender);
        assert_eq!(
            slow.await.expect("task"),
            Err(DriveError::FileNotFound),
            "the capability was spent while this body was still arriving"
        );
        assert_eq!(
            stored_bytes(&archive, &session.drive_file_id).await,
            b"fast!"
        );
        assert_eq!(incoming(&archive), Vec::<String>::new());
    }

    /// Opening the archive clears what a previous process left pending —
    /// sessions, bodies being received, interrupted writes — and nothing that
    /// landed.
    #[tokio::test]
    async fn open_clears_pending_sessions_and_partial_writes_but_keeps_objects() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let landed = archive
            .create_resumable_upload(Uuid::nil(), "kept.txt", "text/plain", 5)
            .await
            .expect("session");
        archive
            .accept_stub_upload(
                &token_from(&landed),
                Some("text/plain"),
                None,
                body(b"hello"),
            )
            .await
            .expect("upload");
        let pending = archive
            .create_resumable_upload(Uuid::nil(), "pending.txt", "text/plain", 5)
            .await
            .expect("session");
        let root = archive.root.clone();
        let debris = [
            root.join(SESSIONS_DIR)
                .join(format!("{}{TMP_SUFFIX}", token_from(&pending))),
            root.join(INCOMING_DIR)
                .join(format!("{}.{PART_SUFFIX}", Uuid::new_v4())),
            root.join(INCOMING_DIR)
                .join(format!("{}.meta", Uuid::new_v4())),
            root.join(OBJECTS_DIR)
                .join(format!("{}{TMP_SUFFIX}", pending.drive_file_id)),
            root.join(OBJECTS_DIR).join(format!(
                "{}{META_SUFFIX}{TMP_SUFFIX}",
                pending.drive_file_id
            )),
        ];
        for path in &debris {
            fs::write(path, b"debris").expect("debris");
        }
        drop(archive);

        let reopened = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("reopen");
        assert_eq!(
            fs::read_dir(root.join(SESSIONS_DIR))
                .expect("sessions")
                .count(),
            0,
            "no pending session survives the restart"
        );
        for path in &debris {
            assert!(!path.exists(), "{} survived", path.display());
        }
        assert_eq!(
            stored_bytes(&reopened, &landed.drive_file_id).await,
            b"hello"
        );
        assert_eq!(
            reopened
                .accept_stub_upload(
                    &token_from(&pending),
                    Some("text/plain"),
                    None,
                    body(b"hello")
                )
                .await,
            Err(DriveError::FileNotFound),
            "the client restarts with a new session"
        );
    }

    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir_all(to).expect("mkdir");
        for entry in fs::read_dir(from).expect("read_dir").flatten() {
            let target = to.join(entry.file_name());
            if entry.file_type().expect("type").is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), &target).expect("copy");
            }
        }
    }

    /// **Red proof (#2628, review of #2624 R11).** A crash-consistent snapshot
    /// of the volume taken between a session's creation and its upload holds
    /// the session and no object. Restored within the hour — PostgreSQL left
    /// as it was, the attachment `complete` — the URL used to accept a second
    /// body for that file id: nothing had landed, and the deadline had not
    /// passed. Opening the restored volume clears it.
    #[tokio::test]
    async fn a_volume_restored_with_a_live_session_does_not_reopen_it() {
        let (dir, _guard) = temp_root();
        let (snapshot, _snapshot_guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let session = archive
            .create_resumable_upload(Uuid::nil(), "contract.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let root = archive.root.clone();
        copy_tree(&root, &snapshot);
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("the upload the room saw");
        drop(archive);

        fs::remove_dir_all(&root).expect("lose the volume");
        copy_tree(&snapshot, &root);
        let restored = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("reopen");
        assert_eq!(
            restored
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"EVIL!"))
                .await,
            Err(DriveError::FileNotFound),
            "a restored session must not accept a second body for a completed file id"
        );
        assert_eq!(
            restored
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("nothing landed after the restore"),
            DriveError::FileNotFound
        );
    }

    // ---- #2631 review: R10 (cancelled uploads) and R11 (linked directories) --

    /// **Red proof (#2631 review R10).** A request cancelled mid-body — its
    /// future dropped, not an error the archive sees — leaves no body file in
    /// `incoming/` and spends nothing: the same URL still takes the upload.
    #[tokio::test]
    async fn a_dropped_upload_leaves_no_part_behind_and_spends_nothing() {
        let (dir, _guard) = temp_root();
        let archive = std::sync::Arc::new(
            LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open"),
        );
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        let (sender, receiver) =
            futures::channel::mpsc::unbounded::<Result<Bytes, std::io::Error>>();
        let upload = {
            let archive = archive.clone();
            let token = token.clone();
            tokio::spawn(async move {
                archive
                    .accept_stub_upload(&token, Some("text/plain"), None, receiver.boxed())
                    .await
            })
        };
        sender
            .unbounded_send(Ok(Bytes::from_static(b"hel")))
            .expect("send");
        wait_for_part(&archive, 3).await;

        upload.abort();
        assert!(
            upload.await.expect_err("cancelled").is_cancelled(),
            "the upload future was dropped, not finished"
        );
        drop(sender);
        let mut left = incoming(&archive);
        for _ in 0..100 {
            if left.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            left = incoming(&archive);
        }
        assert_eq!(
            left,
            Vec::<String>::new(),
            "#2631: a cancelled upload left its body file behind"
        );
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("the cancelled upload spent nothing");
        assert_eq!(
            stored_bytes(&archive, &session.drive_file_id).await,
            b"hello"
        );
    }

    /// **Red proof (#2631 review R11).** Opening the archive clears every file
    /// in `sessions/` and `incoming/`. Either one being a symlink would clear
    /// another directory's files through it, so it is a boot error instead —
    /// and the files behind the link are untouched.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_sessions_or_incoming_directory_is_refused_at_boot() {
        for linked in [SESSIONS_DIR, INCOMING_DIR] {
            let (dir, _guard) = temp_root();
            let root = dir.join("archive");
            let elsewhere = dir.join("elsewhere");
            fs::create_dir_all(&root).expect("root");
            fs::create_dir_all(&elsewhere).expect("elsewhere");
            let precious = elsewhere.join("precious");
            fs::write(&precious, b"not the archive's").expect("precious");
            std::os::unix::fs::symlink(&elsewhere, root.join(linked)).expect("symlink");

            assert!(
                prepare_local_dir(root.to_str().expect("utf8")).is_err(),
                "{linked}: a linked directory must be a boot error"
            );
            assert_eq!(
                LocalDriveArchive::open(root.to_str(), "http://127.0.0.1:9").expect_err("refused"),
                DriveError::Unavailable,
                "{linked}"
            );
            assert_eq!(
                fs::read(&precious).expect("still there"),
                b"not the archive's",
                "#2631: {linked}: the start-up clearing reached through the link"
            );
        }
    }
    #[tokio::test]
    async fn a_profile_reader_keeps_live_uploads_and_cannot_mutate_the_archive_4791() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").unwrap();
        let pending = archive
            .create_resumable_upload(Uuid::nil(), "profile.png", "image/png", 5)
            .await
            .unwrap();
        let token = token_from(&pending);
        let reader = LocalDriveArchive::open_reader(dir.to_str()).unwrap();
        assert!(!reader.accepts_stub_uploads());
        assert_eq!(
            reader
                .create_resumable_upload(Uuid::nil(), "no.png", "image/png", 5)
                .await
                .unwrap_err(),
            DriveError::AccessDenied
        );
        assert_eq!(
            reader
                .accept_stub_upload(&token, Some("image/png"), None, body(b"hello"))
                .await
                .unwrap_err(),
            DriveError::AccessDenied
        );
        assert_eq!(
            reader
                .delete_file(&pending.drive_file_id)
                .await
                .unwrap_err(),
            DriveError::AccessDenied
        );
        // Opening the reader did not spend/clear the API's live upload capability.
        archive
            .accept_stub_upload(&token, Some("image/png"), None, body(b"hello"))
            .await
            .unwrap();
        assert_eq!(
            collect(
                reader
                    .file_content(&pending.drive_file_id, 5)
                    .await
                    .unwrap()
            )
            .await,
            b"hello"
        );
        assert_eq!(
            reader.delete(&pending.drive_file_id).await.unwrap_err(),
            DriveError::AccessDenied
        );
    }

    // -----------------------------------------------------------------------
    // range reads (ADR-0151 증보 5 D3, #4671)
    // -----------------------------------------------------------------------

    /// An object of `len` bytes (a repeating pattern, so offsets matter) stored
    /// through the archive's own upload path. Returns its file id.
    async fn stored_pattern(archive: &LocalDriveArchive, len: usize) -> String {
        let bytes: Vec<u8> = (0..len).map(|index| (index % 251) as u8).collect();
        let session = archive
            .create_resumable_upload(
                Uuid::nil(),
                "pattern.bin",
                "application/octet-stream",
                len as i64,
            )
            .await
            .expect("session");
        archive
            .accept_stub_upload(
                &token_from(&session),
                Some("application/octet-stream"),
                Some(len as u64),
                body(&bytes),
            )
            .await
            .expect("upload");
        session.drive_file_id
    }

    fn pattern(len: usize) -> Vec<u8> {
        (0..len).map(|index| (index % 251) as u8).collect()
    }

    fn range_of(start: u64, end: u64) -> ByteRange {
        ByteRange::new(start, end).expect("a well-formed range")
    }

    /// **Red proof (D3 메모리, the part that runs everywhere).** A range read hands
    /// the bytes on in chunks no larger than [`READ_CHUNK_BYTES`], however big the
    /// range: memory per reader is a chunk, not the object. (The RSS figure for
    /// 300 MiB objects is `tests/local_read_memory.rs`, on Linux.)
    ///
    /// Read the whole range into one buffer and a single chunk is as large as the
    /// range, which this refuses.
    #[tokio::test]
    async fn a_range_read_streams_in_bounded_chunks() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let len = 3 * READ_CHUNK_BYTES + 12_345;
        let id = stored_pattern(&archive, len).await;
        let expected = pattern(len);

        let content = archive
            .file_range(&id, range_of(10, len as u64 - 11), MAX_ATTACHMENT_BYTES)
            .await
            .expect("range");
        assert_eq!(content.total_size_bytes, len as i64);
        let mut body = content.body;
        let (mut chunks, mut largest, mut got) = (0usize, 0usize, Vec::new());
        while let Some(chunk) = body.next().await {
            let chunk = chunk.expect("chunk");
            largest = largest.max(chunk.len());
            chunks += 1;
            got.extend_from_slice(&chunk);
        }
        assert_eq!(got, &expected[10..len - 10], "exactly the asked bytes");
        assert!(
            chunks >= 3,
            "a range this long arrives in pieces ({chunks})"
        );
        assert!(
            largest <= READ_CHUNK_BYTES,
            "no chunk may exceed the bound: {largest} > {READ_CHUNK_BYTES}"
        );
    }

    /// **Red proof (D3 락).** A reader that has pulled one chunk and then stops
    /// polling holds the **stream** and nothing else: a metadata read, a new upload
    /// session, a second reader and a delete all finish while it sits there.
    ///
    /// Move the archive's lock guard into the stream and every one of them waits
    /// for the parked reader — this test then times out.
    #[tokio::test]
    async fn a_slow_reader_does_not_hold_the_archive_lock() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let len = 4 * READ_CHUNK_BYTES;
        let id = stored_pattern(&archive, len).await;
        let other = stored_pattern(&archive, 1_000).await;

        let parked = archive
            .file_range(&id, range_of(0, len as u64 - 1), MAX_ATTACHMENT_BYTES)
            .await
            .expect("range");
        let mut body = parked.body;
        let first = body.next().await.expect("a first chunk").expect("chunk");
        assert!(!first.is_empty());
        // From here the reader is parked: it is not polled again until the end.

        let budget = Duration::from_secs(2);
        tokio::time::timeout(budget, archive.file_metadata(&id))
            .await
            .expect("file_metadata waited for the parked reader")
            .expect("metadata");
        tokio::time::timeout(
            budget,
            archive.create_resumable_upload(Uuid::nil(), "new.bin", "application/octet-stream", 1),
        )
        .await
        .expect("a new session waited for the parked reader")
        .expect("session");
        let second = tokio::time::timeout(
            budget,
            archive.file_range(&other, range_of(0, 999), MAX_ATTACHMENT_BYTES),
        )
        .await
        .expect("a second reader waited for the parked one")
        .expect("range");
        assert_eq!(collect_range(second).await, pattern(1_000));
        tokio::time::timeout(budget, archive.delete_file(&other))
            .await
            .expect("a delete waited for the parked reader")
            .expect("delete");

        // The parked reader itself is fine and finishes.
        let mut rest = first.to_vec();
        while let Some(chunk) = body.next().await {
            rest.extend_from_slice(&chunk.expect("chunk"));
        }
        assert_eq!(rest, pattern(len));
    }

    async fn collect_range(content: DriveRangeContent) -> Vec<u8> {
        let mut body = content.body;
        let mut out = Vec::new();
        while let Some(chunk) = body.next().await {
            out.extend_from_slice(&chunk.expect("chunk"));
        }
        out
    }

    /// A [`Disk`] that does what the real one does, writes down what it was asked
    /// and in what order, and can be told to fail one named call (once).
    #[derive(Debug, Default)]
    struct RecordingDisk {
        events: std::sync::Mutex<Vec<&'static str>>,
        fail_once: std::sync::Mutex<Option<&'static str>>,
    }

    impl RecordingDisk {
        /// What was asked since the last call, in order.
        fn taken(&self) -> Vec<&'static str> {
            std::mem::take(&mut *self.events.lock().expect("never poisoned"))
        }

        fn fail_next(&self, call: &'static str) {
            *self.fail_once.lock().expect("never poisoned") = Some(call);
        }

        fn step(&self, call: &'static str) -> std::io::Result<()> {
            self.events.lock().expect("never poisoned").push(call);
            let injected = self
                .fail_once
                .lock()
                .expect("never poisoned")
                .take_if(|wanted| *wanted == call)
                .is_some();
            if injected {
                return Err(std::io::Error::other("injected failure"));
            }
            Ok(())
        }
    }

    #[async_trait]
    impl Disk for RecordingDisk {
        async fn sync_file(&self, file: &tokio::fs::File) -> std::io::Result<()> {
            self.step("sync_file")?;
            OsDisk.sync_file(file).await
        }

        fn rename(&self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.step("rename")?;
            OsDisk.rename(from, to)
        }

        fn sync_dir(&self, dir: &Path) -> std::io::Result<()> {
            self.step("sync_dir")?;
            OsDisk.sync_dir(dir)
        }
    }

    fn archive_with_recording_disk(dir: &Path) -> (LocalDriveArchive, Arc<RecordingDisk>) {
        let disk = Arc::new(RecordingDisk::default());
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9")
            .expect("open")
            .with_disk(disk.clone());
        (archive, disk)
    }

    /// **Red proof (D2 공개 순서, #4671; review L-1 and L-2).** An upload is made
    /// durable in this order: the finished part is `fsync`ed, **then** the metadata
    /// and the object are renamed into `objects/`, **then** that directory is
    /// `fsync`ed. The recording disk is the archive's own side of those calls: the
    /// record is what the upload asked of it, so taking a call out of the flow —
    /// `flush` where `fsync` was, no directory sync, the directory synced before the
    /// renames — changes the record and goes red. (A call left in place with the
    /// real syscall swapped out *behind* the trait is not visible here; that line is
    /// one `file.sync_all()` and the Linux `strace` run in the hand-off sees it.)
    #[tokio::test]
    async fn an_upload_is_made_durable_before_it_is_published_and_its_directory_after() {
        let (dir, _guard) = temp_root();
        let (archive, disk) = archive_with_recording_disk(&dir);
        let id = stored_pattern(&archive, 70_000).await;
        assert_eq!(
            disk.taken(),
            vec!["sync_file", "rename", "rename", "sync_dir"],
            "the part is made durable, then metadata and object are renamed, then the directory is"
        );
        // A body the declaration refuses is never made durable nor published.
        let session = archive
            .create_resumable_upload(Uuid::nil(), "short.bin", "application/octet-stream", 10)
            .await
            .expect("session");
        let refused = archive
            .accept_stub_upload(
                &token_from(&session),
                Some("application/octet-stream"),
                None,
                body(b"short"),
            )
            .await
            .expect_err("5 of 10 declared bytes");
        assert!(matches!(refused, DriveError::InvalidArguments(_)));
        assert_eq!(
            disk.taken(),
            Vec::<&str>::new(),
            "a refused body is neither synced nor renamed"
        );
        archive
            .file_metadata(&id)
            .await
            .expect("the first object landed");
    }

    /// **Red proof (review L-2).** A directory that cannot be made durable does not
    /// leave a published object behind: the call fails closed, takes back the
    /// metadata and the object it placed, and the capability is spent (the client
    /// starts a new session, as for any failed publish).
    ///
    /// Leave the published pair in place after the failed directory sync and the
    /// object is readable although the upload reported failure.
    #[tokio::test]
    async fn a_directory_that_cannot_be_synced_takes_the_publish_back() {
        let (dir, _guard) = temp_root();
        let (archive, disk) = archive_with_recording_disk(&dir);
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        disk.fail_next("sync_dir");
        let refused = archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await;
        assert_eq!(refused, Err(DriveError::UpstreamFailure));
        assert_eq!(
            disk.taken(),
            vec!["sync_file", "rename", "rename", "sync_dir"],
            "the directory sync was reached and failed"
        );
        assert_eq!(
            archive
                .file_metadata(&session.drive_file_id)
                .await
                .expect_err("nothing is published"),
            DriveError::FileNotFound
        );
        assert_eq!(
            fs::read_dir(archive.root.join(OBJECTS_DIR))
                .expect("objects")
                .count(),
            0,
            "neither the object nor its metadata stays behind"
        );
        assert_eq!(
            incoming(&archive),
            Vec::<String>::new(),
            "no partial file stays behind"
        );
        assert_eq!(
            archive
                .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
                .await
                .expect_err("the capability was spent"),
            DriveError::FileNotFound
        );
    }

    /// **Red proof (review L-1).** A part that cannot be made durable is not
    /// published and does not spend the capability — like every refusal before
    /// storage — so the same URL can be tried again, and the retry lands.
    #[tokio::test]
    async fn a_part_that_cannot_be_synced_is_not_published_and_the_url_stays_usable() {
        let (dir, _guard) = temp_root();
        let (archive, disk) = archive_with_recording_disk(&dir);
        let session = archive
            .create_resumable_upload(Uuid::nil(), "note.txt", "text/plain", 5)
            .await
            .expect("session");
        let token = token_from(&session);
        disk.fail_next("sync_file");
        let refused = archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await;
        assert_eq!(refused, Err(DriveError::UpstreamFailure));
        assert_eq!(
            disk.taken(),
            vec!["sync_file"],
            "nothing was renamed after the failed sync"
        );
        assert_eq!(
            fs::read_dir(archive.root.join(OBJECTS_DIR))
                .expect("objects")
                .count(),
            0
        );
        assert_eq!(incoming(&archive), Vec::<String>::new());
        archive
            .accept_stub_upload(&token, Some("text/plain"), None, body(b"hello"))
            .await
            .expect("the URL was not spent, so the retry lands");
        assert_eq!(
            disk.taken(),
            vec!["sync_file", "rename", "rename", "sync_dir"]
        );
        assert_eq!(
            collect(
                archive
                    .file_content(&session.drive_file_id, MAX_ATTACHMENT_BYTES)
                    .await
                    .expect("content")
            )
            .await,
            b"hello"
        );
    }

    /// What a range read refuses before a byte is read: an object that was never
    /// published (no metadata, or no bytes), one that is gone, and a path that is a
    /// symlink out of the archive.
    #[tokio::test]
    async fn a_range_read_refuses_what_is_not_a_published_object() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let id = stored_pattern(&archive, 1_000).await;
        let asked = range_of(0, 9);

        assert_eq!(
            archive
                .file_range(
                    "local-00000000-0000-0000-0000-000000000000",
                    asked,
                    MAX_ATTACHMENT_BYTES
                )
                .await
                .expect_err("never stored"),
            DriveError::FileNotFound
        );
        assert!(matches!(
            archive
                .file_range("../escape", asked, MAX_ATTACHMENT_BYTES)
                .await
                .expect_err("not an opaque id"),
            DriveError::InvalidArguments(_)
        ));

        // The bytes without their metadata (half of a publish) are not readable.
        let meta = meta_path(&archive.root, &id).expect("meta path");
        let held = fs::read(&meta).expect("meta");
        fs::remove_file(&meta).expect("remove meta");
        assert_eq!(
            archive
                .file_range(&id, asked, MAX_ATTACHMENT_BYTES)
                .await
                .expect_err("no metadata"),
            DriveError::FileNotFound
        );
        fs::write(&meta, held).expect("restore meta");
        archive
            .file_range(&id, asked, MAX_ATTACHMENT_BYTES)
            .await
            .expect("readable again");

        // A deleted object is gone.
        archive.delete_file(&id).await.expect("delete");
        assert_eq!(
            archive
                .file_range(&id, asked, MAX_ATTACHMENT_BYTES)
                .await
                .expect_err("deleted"),
            DriveError::FileNotFound
        );

        // An object path that is a symlink — to a file outside the archive — is
        // never opened.
        let outside = dir.join("outside.txt");
        fs::write(&outside, b"not the archive's").expect("outside");
        let object = object_path(&archive.root, &id).expect("object path");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &object).expect("symlink");
            fs::write(
                &meta,
                br#"{"name":"x","mime":"text/plain","size_bytes":17}"#,
            )
            .expect("meta");
            assert_eq!(
                archive
                    .file_range(&id, range_of(0, 3), MAX_ATTACHMENT_BYTES)
                    .await
                    .expect_err("a symlink"),
                DriveError::AccessDenied
            );
        }
    }

    /// **Red proof.** An object that is cut short under a reader ends the body in an
    /// error item: the route has already promised a `Content-Length`, and a stream
    /// that simply stopped would look like a finished download.
    #[tokio::test]
    async fn an_object_truncated_under_the_reader_ends_the_body_in_an_error() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        let len = 4 * READ_CHUNK_BYTES;
        let id = stored_pattern(&archive, len).await;
        let content = archive
            .file_range(&id, range_of(0, len as u64 - 1), MAX_ATTACHMENT_BYTES)
            .await
            .expect("range");
        let mut body = content.body;
        let first = body.next().await.expect("first").expect("chunk");
        // Cut the file to one chunk and a bit while the reader is parked.
        let object = object_path(&archive.root, &id).expect("path");
        fs::OpenOptions::new()
            .write(true)
            .open(&object)
            .expect("open for truncate")
            .set_len(first.len() as u64 + 1_000)
            .expect("truncate");
        let mut received = first.len();
        let mut failure = None;
        while let Some(item) = body.next().await {
            match item {
                Ok(chunk) => received += chunk.len(),
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        assert_eq!(failure, Some(DriveError::UpstreamFailure));
        assert_eq!(
            received,
            first.len() + 1_000,
            "what was still there arrived"
        );
    }

    #[tokio::test]
    async fn health_check_reflects_archive_directory_readiness_and_unavailable_stub() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");
        assert_eq!(
            archive.health_check().await,
            Ok(()),
            "fresh local archive must pass health_check"
        );

        fs::remove_dir_all(dir.join(OBJECTS_DIR)).expect("remove objects dir");
        assert_eq!(
            archive.health_check().await,
            Err(DriveError::UpstreamFailure),
            "missing objects dir must fail health_check"
        );

        let unavailable = crate::UnavailableDriveArchive;
        assert_eq!(
            unavailable.health_check().await,
            Err(DriveError::Unavailable),
            "unavailable stub must report DriveError::Unavailable"
        );
    }

    /// #7343 AC 3 & AC 9: `LocalDriveArchive` records the exact SHA-256 of the
    /// stored bytes across a 5 MiB pseudo-random multi-chunk upload (including
    /// a small trailing chunk so dropping the last chunk turns this red), a
    /// zero-byte upload, `put_object`, and remains readable on pre-#7343 `.meta`
    /// files without a `sha256` field.
    #[tokio::test]
    async fn local_sha256_matches_stored_bytes_for_5mib_multi_chunk_empty_and_put_object() {
        let (dir, _guard) = temp_root();
        let archive = LocalDriveArchive::open(dir.to_str(), "http://127.0.0.1:9").expect("open");

        // 1. 5 MiB pseudo-random payload delivered in uneven chunks, ending with a 137-byte tail.
        let total_len = 5 * 1024 * 1024usize;
        let mut raw = vec![0u8; total_len];
        let mut state: u64 = 0x7343_10ca_15ba_5e01;
        for chunk in raw.chunks_exact_mut(8) {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            chunk.copy_from_slice(&state.to_le_bytes());
        }
        let chunk_sizes = [13 * 1024, 64 * 1024, 177 * 1024, 513 * 1024, 97 * 1024];
        let mut chunks: Vec<Bytes> = Vec::new();
        let mut offset = 0usize;
        let mut idx = 0usize;
        while offset + 137 < raw.len() {
            let take = chunk_sizes[idx % chunk_sizes.len()].min(raw.len() - 137 - offset);
            chunks.push(Bytes::copy_from_slice(&raw[offset..offset + take]));
            offset += take;
            idx += 1;
        }
        chunks.push(Bytes::copy_from_slice(&raw[offset..]));
        assert!(chunks.len() > 20, "must exercise multi-chunk streaming");
        assert_eq!(chunks.last().unwrap().len(), 137);

        let session = archive
            .create_resumable_upload(
                Uuid::nil(),
                "five-mib.bin",
                "application/octet-stream",
                total_len as i64,
            )
            .await
            .expect("session");
        let token = token_from(&session);
        let stream = futures::stream::iter(chunks.into_iter().map(Ok::<_, std::io::Error>)).boxed();
        archive
            .accept_stub_upload(
                &token,
                Some("application/octet-stream"),
                Some(total_len as u64),
                stream,
            )
            .await
            .expect("multi-chunk upload");

        let meta = archive
            .file_metadata(&session.drive_file_id)
            .await
            .expect("metadata");
        let stored_bytes = collect(
            archive
                .file_content(&session.drive_file_id, MAX_ATTACHMENT_BYTES)
                .await
                .expect("read back stored bytes"),
        )
        .await;
        assert_eq!(stored_bytes.len(), total_len);
        assert_eq!(
            meta.sha256,
            Some(crate::sha256_bytes(&stored_bytes)),
            "recorded local sha256 must match sha256 of bytes read back from storage"
        );

        // 2. Empty (0-byte) upload still produces the exact SHA-256 of empty bytes.
        let empty_session = archive
            .create_resumable_upload(Uuid::nil(), "empty.txt", "text/plain", 0)
            .await
            .expect("empty session");
        archive
            .accept_stub_upload(
                &token_from(&empty_session),
                Some("text/plain"),
                Some(0),
                futures::stream::empty().boxed(),
            )
            .await
            .expect("empty upload");
        let empty_meta = archive
            .file_metadata(&empty_session.drive_file_id)
            .await
            .expect("empty meta");
        assert_eq!(empty_meta.sha256, Some(crate::sha256_bytes(b"")));

        // 3. `put_object` (server-held bytes path) matches stored bytes.
        let pic = b"\x89PNG\r\n\x1a\nfake-picture-payload-7343".to_vec();
        let put_meta = archive
            .put_object(Uuid::nil(), "picture-1.png", "image/png", pic.clone())
            .await
            .expect("put_object");
        let put_back = collect(
            archive
                .file_content(&put_meta.drive_file_id, MAX_ATTACHMENT_BYTES)
                .await
                .expect("read back put_object"),
        )
        .await;
        assert_eq!(put_back, pic);
        assert_eq!(put_meta.sha256, Some(crate::sha256_bytes(&put_back)));

        // 4. Backward compatibility: legacy `.meta` without `sha256` yields `None` cleanly.
        let legacy_id = "local-legacy-no-sha256";
        fs::write(object_path(&archive.root, legacy_id).unwrap(), b"old-bytes").unwrap();
        fs::write(
            meta_path(&archive.root, legacy_id).unwrap(),
            br#"{"name":"old.txt","mime":"text/plain","size_bytes":9}"#,
        )
        .unwrap();
        let legacy_meta = archive
            .file_metadata(legacy_id)
            .await
            .expect("legacy meta readable");
        assert_eq!(legacy_meta.sha256, None);
    }
}
