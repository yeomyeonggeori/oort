//! The files the engine listens with (ADR-0232 증보 2, 5 · 6): fetched once, checked against what is written here, kept in
//! the app-data folder.
//!
//! Nothing but these fixed addresses is asked for, and the request says nothing about the person: no account, no
//! workspace, no text and no sound. A file whose bytes are not the ones below is thrown away, before it is unpacked and
//! again every time it is opened.

mod folder;

use folder::Folder;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub struct Part {
    /// Its name once unpacked. What is fetched is this name with `.gz`.
    name: &'static str,
    packed: u64,
    packed_sha256: &'static str,
    size: u64,
    sha256: &'static str,
}

pub struct Model {
    /// The app's language it understands, and the code inside the recogniser file.
    pub lang: &'static str,
    /// The folder it is kept in, and the release it is fetched from. Another file means another version.
    version: &'static str,
    /// Versions an earlier app fetched. Another version moves this one here, so that it is removed afterwards.
    older: &'static [&'static str],
    asr: Part,
    vad: Part,
}

/// One line a language. Korean alone for now.
const MODELS: &[Model] = &[Model {
    lang: "ko",
    version: "ko-1",
    older: &[],
    asr: Part {
        name: "ko.tzf",
        packed: 37_771_646,
        packed_sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
        size: 42_241_406,
        sha256: "e35c44fd5da9f41daed7a7a2f18ef5cf3c00946a828de698258a28dce367dc4b",
    },
    vad: Part {
        name: "silero_vad.onnx",
        packed: 1_936_861,
        packed_sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
        size: 2_204_103,
        sha256: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
    },
}];

/// The release page of this repository that carries them: `<RELEASES><version>/<name>.gz`.
const RELEASES: &str = "https://github.com/yeomyeonggeori/oort/releases/download/dictation-";
/// Where that page sends the download on to. Nothing else is followed.
const HOSTS: [&str; 3] = [
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];

pub fn of(lang: &str) -> Option<&'static Model> {
    MODELS.iter().find(|model| model.lang == lang)
}

/// The address the files come from. A test build may name its own server on this machine; a shipped build cannot.
pub fn releases() -> String {
    #[cfg(feature = "e2e")]
    if let Ok(base) = std::env::var("OORT_E2E_DICTATION_RELEASES") {
        if base.starts_with("http://127.0.0.1:") {
            return base;
        }
    }
    RELEASES.to_string()
}

/// Why the files are not here yet.
#[derive(Debug, PartialEq, Eq)]
pub enum Halt {
    /// The person stopped it.
    Stopped,
    /// The connection or the disk: what came so far stays, and the next try goes on from there.
    Cut,
    /// The bytes are not the ones written here. They are gone.
    Wrong,
}

impl From<std::io::Error> for Halt {
    fn from(_: std::io::Error) -> Halt {
        Halt::Cut
    }
}

impl From<reqwest::Error> for Halt {
    fn from(_: reqwest::Error) -> Halt {
        Halt::Cut
    }
}

/// What a download listens to and says: whether to stop, and how many bytes are here.
pub struct Watch<'a> {
    pub stop: &'a AtomicBool,
    pub got: &'a (dyn Fn(u64) + Sync),
}

/// The two files, checked, as the engine takes them.
#[derive(Debug)]
pub struct Opened {
    pub asr: Vec<u8>,
    pub vad: Vec<u8>,
}

impl Model {
    fn parts(&self) -> [&Part; 2] {
        // The small one last: it is the one that shows the end is near.
        [&self.asr, &self.vad]
    }

    /// Bytes a first download brings.
    pub fn packed(&self) -> u64 {
        self.parts().iter().map(|part| part.packed).sum()
    }

    fn partial(&self) -> String {
        format!("{}.part", self.version)
    }

    fn fresh(&self) -> String {
        format!("{}.new", self.version)
    }

    /// Whether both files are in place, by their size. What is in them is checked in [`Model::open`].
    pub fn is_here(&self, root: &Path) -> bool {
        let Ok(home) = Folder::root(root, false).and_then(|root| root.folder(self.version, false))
        else {
            return false;
        };
        self.parts()
            .iter()
            .all(|part| size(&home, part.name) == Some(part.size))
    }

    /// Reads both files and checks them. What is checked is what is handed on. Files that are not the ones written here
    /// are removed, so the next press fetches them.
    pub fn open(&self, root: &Path) -> Result<Opened, Halt> {
        let root = Folder::root(root, false)?;
        let home = root.folder(self.version, false)?;
        let read = |part: &Part| -> Result<Vec<u8>, Halt> {
            let file = home.read(part.name)?;
            checked(file, part.size, part.sha256)
        };
        let opened = read(&self.asr).and_then(|asr| {
            Ok(Opened {
                asr,
                vad: read(&self.vad)?,
            })
        });
        if matches!(opened, Err(Halt::Wrong)) {
            let _ = self.sweep(&root, self.version);
        }
        opened
    }

    /// Fetches what is missing, checks it, unpacks it and puts it in place. Older versions go only after that.
    pub async fn get(&self, root: &Path, releases: &str, watch: Watch<'_>) -> Result<(), Halt> {
        let root = Folder::root(root, true)?;
        let partial = ours(&root, &self.partial())?;
        self.sweep(&root, &self.fresh())?;
        let fresh = ours(&root, &self.fresh())?;
        let client = client(releases)?;
        let mut before = 0;
        for part in self.parts() {
            let url = format!("{releases}{}/{}.gz", self.version, part.name);
            let packed = part.fetch(&client, &url, &partial, before, &watch).await;
            if let Err(halt) = packed.and_then(|packed| part.unpack(&packed, &fresh)) {
                let _ = self.sweep(&root, &self.fresh());
                return Err(halt);
            }
            before += part.packed;
        }
        let home = ours(&root, self.version)?;
        for part in self.parts() {
            fresh.hand_over(part.name, &home)?;
        }
        // The new one is checked and in place. Only folders this app is known to have made go, by their names.
        for name in self.names().filter(|name| name != self.version) {
            let _ = self.sweep(&root, &name);
        }
        Ok(())
    }

    /// The folders this app makes: this version and the older ones, whole, half fetched and half unpacked.
    fn names(&self) -> impl Iterator<Item = String> + '_ {
        std::iter::once(&self.version)
            .chain(self.older)
            .flat_map(|version| ["", ".part", ".new"].map(|end| format!("{version}{end}")))
    }

    /// The files this app puts into them, and the one the Finder adds to a folder someone looked at.
    fn files(&self) -> impl Iterator<Item = String> + '_ {
        self.parts()
            .into_iter()
            .flat_map(|part| [part.name.into(), part.gz()])
            .chain([".DS_Store".into()])
    }

    /// Removes one of our folders and the files we put there. A link in its place goes by itself, and a file of someone
    /// else's in it stays, with the folder.
    fn sweep(&self, root: &Folder, name: &str) -> std::io::Result<()> {
        match root.folder(name, false) {
            Ok(folder) => {
                for file in self.files() {
                    folder.remove(&file)?;
                }
                root.remove_folder(name)
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => root.remove(name),
        }
    }

    fn kept(&self, root: &Folder) -> u64 {
        self.names()
            .filter_map(|name| root.folder(&name, false).ok())
            .flat_map(|folder| self.files().map(move |file| size(&folder, &file)))
            .flatten()
            .sum()
    }
}

/// One of our folders, made when it is not there. What stands in its place, a link or a file, goes first.
fn ours(root: &Folder, name: &str) -> std::io::Result<Folder> {
    root.folder(name, true).or_else(|_| {
        root.remove(name)?;
        root.folder(name, true)
    })
}

fn size(folder: &Folder, name: &str) -> Option<u64> {
    Some(folder.read(name).ok()?.metadata().ok()?.len())
}

/// The whole file, when it is the one written here. It never reads more than that.
fn checked(file: fs::File, size: u64, sha256: &str) -> Result<Vec<u8>, Halt> {
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != size || hash(&bytes) != sha256 {
        return Err(Halt::Wrong);
    }
    Ok(bytes)
}

impl Part {
    fn gz(&self) -> String {
        format!("{}.gz", self.name)
    }

    /// The packed file, checked: the very bytes that are unpacked next.
    async fn fetch(
        &self,
        client: &reqwest::Client,
        url: &str,
        partial: &Folder,
        before: u64,
        watch: &Watch<'_>,
    ) -> Result<Vec<u8>, Halt> {
        let name = self.gz();
        // A link, or another name for someone else's file, is not written into: it goes and a new file comes.
        let mut file = partial.open(&name).or_else(|_| {
            partial.remove(&name)?;
            partial.open(&name)
        })?;
        let mut have = file.metadata()?.len();
        if have > self.packed {
            file.set_len(0)?;
            have = 0;
        }
        (watch.got)(before + have);
        if have < self.packed {
            let mut request = client.get(url);
            if have > 0 {
                request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
            }
            let mut response = request.send().await?;
            match response.status().as_u16() {
                // Goes on where it stopped, when the answer says it does.
                206 if have > 0 && starts_at(&response, have) => {}
                200 => {
                    file.set_len(0)?;
                    have = 0;
                }
                // A range the server does not have, or a piece of something else: begin again next time.
                206 | 416 => {
                    partial.remove(&name)?;
                    return Err(Halt::Cut);
                }
                _ => return Err(Halt::Cut),
            }
            file.seek(SeekFrom::Start(have))?;
            while let Some(piece) = response.chunk().await? {
                if watch.stop.load(Ordering::SeqCst) {
                    return Err(Halt::Stopped);
                }
                have += piece.len() as u64;
                if have > self.packed {
                    partial.remove(&name)?;
                    return Err(Halt::Wrong);
                }
                file.write_all(&piece)?;
                (watch.got)(before + have);
            }
            file.sync_all()?;
        }
        if have < self.packed {
            return Err(Halt::Cut);
        }
        if watch.stop.load(Ordering::SeqCst) {
            return Err(Halt::Stopped);
        }
        file.seek(SeekFrom::Start(0))?;
        let packed = checked(file, self.packed, self.packed_sha256);
        if packed == Err(Halt::Wrong) {
            partial.remove(&name)?;
        }
        packed
    }

    /// Takes the bytes that were checked, not the file again. Never writes more than the size written here, whatever the
    /// archive claims.
    fn unpack(&self, packed: &[u8], fresh: &Folder) -> Result<(), Halt> {
        let mut bytes = Vec::with_capacity(self.size as usize);
        flate2::read::GzDecoder::new(packed)
            .take(self.size + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| Halt::Wrong)?;
        if bytes.len() as u64 != self.size || hash(&bytes) != self.sha256 {
            return Err(Halt::Wrong);
        }
        let mut file = fresh.create(self.name)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    }
}

/// What the kept files take on this Mac, unfinished downloads included.
pub fn kept(root: &Path) -> u64 {
    let Ok(root) = Folder::root(root, false) else {
        return 0;
    };
    MODELS.iter().map(|model| model.kept(&root)).sum()
}

/// Throws them away. The next press fetches them again.
pub fn forget(root: &Path) -> std::io::Result<()> {
    forget_of(MODELS, root)
}

fn forget_of(models: &[Model], root: &Path) -> std::io::Result<()> {
    let folder = match Folder::root(root, false) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        folder => folder?,
    };
    for model in models {
        for name in model.names() {
            model.sweep(&folder, &name)?;
        }
    }
    // Empty now, unless something of someone else's is in it. A link is not removed by this.
    let _ = fs::remove_dir(root);
    Ok(())
}

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn starts_at(response: &reqwest::Response, have: u64) -> bool {
    response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with(&format!("bytes {have}-")))
}

/// Follows GitHub's own hand-over to its file store and nothing else, over TLS only.
fn may_follow(url: &url::Url) -> bool {
    url.scheme() == "https" && url.host_str().is_some_and(|host| HOSTS.contains(&host))
}

fn client(releases: &str) -> Result<reqwest::Client, Halt> {
    // As in `session_refresh`: this reqwest brings no crypto provider of its own.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let follow = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > 4 || !may_follow(attempt.url()) {
            attempt.stop()
        } else {
            attempt.follow()
        }
    });
    Ok(reqwest::Client::builder()
        .https_only(releases.starts_with("https://"))
        .redirect(follow)
        .referer(false)
        // The same words from every Mac: no version, no system, no language.
        .user_agent("oort")
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()?)
}

#[cfg(test)]
mod tests;
