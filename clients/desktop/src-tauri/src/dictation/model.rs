//! The files the engine listens with (ADR-0232 증보 2, 5 · 6): fetched once, checked against what is written here, kept in
//! the app-data folder.
//!
//! Nothing but these fixed addresses is asked for, and the request says nothing about the person: no account, no
//! workspace, no text and no sound. A file whose bytes are not the ones below is thrown away, before it is unpacked and
//! again every time it is opened.

use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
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
    asr: Part,
    vad: Part,
}

/// One line a language. Korean alone for now.
const MODELS: &[Model] = &[Model {
    lang: "ko",
    version: "ko-1",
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

    fn home(&self, root: &Path) -> PathBuf {
        root.join(self.version)
    }

    fn partial(&self, root: &Path) -> PathBuf {
        root.join(format!("{}.part", self.version))
    }

    /// Whether both files are in place, by their size. What is in them is checked in [`Model::open`].
    pub fn is_here(&self, root: &Path) -> bool {
        self.parts().iter().all(|part| {
            fs::metadata(self.home(root).join(part.name))
                .is_ok_and(|file| file.is_file() && file.len() == part.size)
        })
    }

    /// Reads both files and checks them. What is checked is what is handed on. Files that are not the ones written here
    /// are removed, so the next press fetches them.
    pub fn open(&self, root: &Path) -> Result<Opened, Halt> {
        let read = |part: &Part| -> Result<Vec<u8>, Halt> {
            let mut bytes = Vec::with_capacity(part.size as usize);
            fs::File::open(self.home(root).join(part.name))?
                .take(part.size + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 != part.size || hash(&bytes) != part.sha256 {
                return Err(Halt::Wrong);
            }
            Ok(bytes)
        };
        let opened = read(&self.asr).and_then(|asr| {
            Ok(Opened {
                asr,
                vad: read(&self.vad)?,
            })
        });
        if matches!(opened, Err(Halt::Wrong)) {
            let _ = fs::remove_dir_all(self.home(root));
        }
        opened
    }

    /// Fetches what is missing, checks it, unpacks it and puts it in place. Older versions go only after that.
    pub async fn get(&self, root: &Path, releases: &str, watch: Watch<'_>) -> Result<(), Halt> {
        let partial = self.partial(root);
        fs::create_dir_all(&partial)?;
        let client = client(releases)?;
        let mut before = 0;
        for part in self.parts() {
            let url = format!("{releases}{}/{}.gz", self.version, part.name);
            part.fetch(&client, &url, &partial, before, &watch).await?;
            before += part.packed;
        }
        let fresh = root.join(format!("{}.new", self.version));
        let _ = fs::remove_dir_all(&fresh);
        fs::create_dir_all(&fresh)?;
        for part in self.parts() {
            if let Err(halt) = part.unpack(&partial, &fresh) {
                let _ = fs::remove_dir_all(&fresh);
                return Err(halt);
            }
        }
        let home = self.home(root);
        let _ = fs::remove_dir_all(&home);
        fs::rename(&fresh, &home)?;
        // The new one is checked and in place: everything else in this folder is an older version or a leftover.
        for entry in fs::read_dir(root)?.flatten() {
            if entry.path() != home {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
        Ok(())
    }
}

impl Part {
    async fn fetch(
        &self,
        client: &reqwest::Client,
        url: &str,
        partial: &Path,
        before: u64,
        watch: &Watch<'_>,
    ) -> Result<(), Halt> {
        let path = partial.join(format!("{}.gz", self.name));
        let mut have = fs::metadata(&path).map_or(0, |file| file.len());
        if have > self.packed {
            fs::remove_file(&path)?;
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
                200 => have = 0,
                // A range the server does not have, or a piece of something else: begin again next time.
                206 | 416 => {
                    let _ = fs::remove_file(&path);
                    return Err(Halt::Cut);
                }
                _ => return Err(Halt::Cut),
            }
            let mut file = fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(have > 0)
                .truncate(have == 0)
                .open(&path)?;
            while let Some(piece) = response.chunk().await? {
                if watch.stop.load(Ordering::SeqCst) {
                    return Err(Halt::Stopped);
                }
                have += piece.len() as u64;
                if have > self.packed {
                    drop(file);
                    fs::remove_file(&path)?;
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
        if hash(&fs::read(&path)?) != self.packed_sha256 {
            fs::remove_file(&path)?;
            return Err(Halt::Wrong);
        }
        Ok(())
    }

    /// Never writes more than the size written here, whatever the archive claims.
    fn unpack(&self, partial: &Path, fresh: &Path) -> Result<(), Halt> {
        let packed = fs::File::open(partial.join(format!("{}.gz", self.name)))?;
        let mut bytes = Vec::with_capacity(self.size as usize);
        flate2::read::GzDecoder::new(packed)
            .take(self.size + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| Halt::Wrong)?;
        if bytes.len() as u64 != self.size || hash(&bytes) != self.sha256 {
            return Err(Halt::Wrong);
        }
        let mut file = fs::File::create(fresh.join(self.name))?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    }
}

/// What the kept files take on this Mac, unfinished downloads included.
pub fn kept(root: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|entry| fs::read_dir(entry.path()).ok())
        .flat_map(|files| files.flatten())
        .filter_map(|file| file.metadata().ok())
        .map(|file| file.len())
        .sum()
}

/// Throws everything away. The next press fetches it again.
pub fn forget(root: &Path) -> std::io::Result<()> {
    match fs::remove_dir_all(root) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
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
