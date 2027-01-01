//! The folder the kept files live in, by its handle (ADR-0232 증보 2, 6).
//!
//! Everything is opened from the folder's own handle and never through a link: a link standing where a folder or a file
//! of ours belongs is not read, not written and not followed. Only the link itself may be removed.

use std::ffi::CString;
use std::fs::File;
use std::io::{Error, ErrorKind, Result};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub struct Folder(OwnedFd);

const FOLDER: i32 = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
/// `O_NONBLOCK`: a pipe in a file's place answers instead of waiting. It means nothing for a file.
const FILE: i32 = libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;

fn text(name: &[u8]) -> Result<CString> {
    CString::new(name).map_err(|_| ErrorKind::InvalidInput.into())
}

fn done(answer: i32) -> Result<i32> {
    if answer < 0 {
        Err(Error::last_os_error())
    } else {
        Ok(answer)
    }
}

fn unless_there(made: Result<i32>) -> Result<()> {
    match made {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => Err(error),
        _ => Ok(()),
    }
}

impl Folder {
    /// The folder at `path`, which must be a folder itself and not a link to one.
    pub fn root(path: &Path, make: bool) -> Result<Folder> {
        let name = text(path.as_os_str().as_bytes())?;
        if make {
            if let Some(above) = path.parent() {
                std::fs::create_dir_all(above)?;
            }
            // SAFETY: a C string that outlives the call.
            unless_there(done(unsafe { libc::mkdir(name.as_ptr(), 0o700) }))?;
        }
        // SAFETY: as above; the descriptor is new and ours.
        unsafe {
            Ok(Folder(OwnedFd::from_raw_fd(done(libc::open(
                name.as_ptr(),
                FOLDER,
            ))?)))
        }
    }

    pub fn folder(&self, name: &str, make: bool) -> Result<Folder> {
        let name = text(name.as_bytes())?;
        let here = self.0.as_raw_fd();
        // SAFETY: an open folder and a C string that outlive the calls; the descriptor is new and ours.
        unsafe {
            if make {
                unless_there(done(libc::mkdirat(here, name.as_ptr(), 0o700)))?;
            }
            Ok(Folder(OwnedFd::from_raw_fd(done(libc::openat(
                here,
                name.as_ptr(),
                FOLDER,
            ))?)))
        }
    }

    fn file(&self, name: &str, flags: i32) -> Result<File> {
        let name = text(name.as_bytes())?;
        // SAFETY: as in `folder`; the mode is read only when the file is made.
        let file = unsafe {
            File::from_raw_fd(done(libc::openat(
                self.0.as_raw_fd(),
                name.as_ptr(),
                flags | FILE,
                0o600 as libc::c_uint,
            ))?)
        };
        let what = file.metadata()?;
        // A second name for the same bytes is a file of someone else's as well.
        if !what.is_file() || what.nlink() != 1 {
            return Err(ErrorKind::InvalidInput.into());
        }
        Ok(file)
    }

    pub fn read(&self, name: &str) -> Result<File> {
        self.file(name, libc::O_RDONLY)
    }

    /// The file as it is, or a new empty one, to read and to write.
    pub fn open(&self, name: &str) -> Result<File> {
        self.file(name, libc::O_RDWR | libc::O_CREAT)
    }

    /// A file that was not there before.
    pub fn create(&self, name: &str) -> Result<File> {
        self.file(name, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)
    }

    /// Removes a file, or a link itself. Nothing there is fine too.
    pub fn remove(&self, name: &str) -> Result<()> {
        self.unlink(name, 0)
    }

    /// Removes an empty folder.
    pub fn remove_folder(&self, name: &str) -> Result<()> {
        self.unlink(name, libc::AT_REMOVEDIR)
    }

    fn unlink(&self, name: &str, flags: i32) -> Result<()> {
        let name = text(name.as_bytes())?;
        // SAFETY: an open folder and a C string that outlive the call. `unlinkat` does not follow a link.
        match done(unsafe { libc::unlinkat(self.0.as_raw_fd(), name.as_ptr(), flags) }) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    /// Moves a file to the same name in another folder, in place of what is there.
    pub fn hand_over(&self, name: &str, to: &Folder) -> Result<()> {
        let name = text(name.as_bytes())?;
        // SAFETY: two open folders and a C string that outlive the call.
        done(unsafe {
            libc::renameat(
                self.0.as_raw_fd(),
                name.as_ptr(),
                to.0.as_raw_fd(),
                name.as_ptr(),
            )
        })
        .map(|_| ())
    }
}
