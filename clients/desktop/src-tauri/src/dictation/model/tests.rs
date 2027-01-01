use super::*;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

/// A release page on this machine: answers with `files`, and keeps every request it was sent, whole.
struct Page {
    releases: String,
    asked: Arc<Mutex<Vec<String>>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Manner {
    Whole,
    /// Closes the connection after this many bytes of the first file, once.
    CutAt(usize),
    /// Ignores ranges.
    NoRanges,
}

fn page(files: Vec<(&'static str, Vec<u8>)>, manner: Manner) -> Page {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let releases = format!(
        "http://127.0.0.1:{}/dictation-",
        server.local_addr().unwrap().port()
    );
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    std::thread::spawn(move || {
        let mut manner = manner;
        for stream in server.incoming() {
            let mut stream = stream.unwrap();
            let mut head = String::new();
            let mut lines = BufReader::new(stream.try_clone().unwrap());
            while !head.ends_with("\r\n\r\n") {
                if lines.read_line(&mut head).unwrap_or(0) == 0 {
                    break;
                }
            }
            log.lock().unwrap().push(head.clone());
            let body = files
                .iter()
                .find(|(name, _)| head.starts_with(&format!("GET /dictation-t-1/{name}.gz ")))
                .map(|(_, body)| body.as_slice());
            let Some(body) = body else {
                let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
                continue;
            };
            let from = head
                .lines()
                .find_map(|line| {
                    line.to_lowercase()
                        .strip_prefix("range: bytes=")
                        .map(str::to_owned)
                })
                .and_then(|range| range.trim_end_matches('-').parse::<usize>().ok())
                .filter(|_| manner != Manner::NoRanges);
            let status = match from {
                Some(from) => format!(
                    "206 Partial Content\r\ncontent-range: bytes {from}-{}/{}",
                    body.len() - 1,
                    body.len()
                ),
                None => "200 OK".into(),
            };
            let body = &body[from.unwrap_or(0)..];
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            let end = match manner {
                Manner::CutAt(at) => {
                    manner = Manner::Whole;
                    at
                }
                _ => body.len(),
            };
            let _ = stream.write_all(&body[..end]);
        }
    });
    Page { releases, asked }
}

fn gz(bytes: &[u8]) -> Vec<u8> {
    let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    out.write_all(bytes).unwrap();
    out.finish().unwrap()
}

/// Bytes that do not compress away, so a download has a middle.
fn noise(seed: u64, len: usize) -> Vec<u8> {
    let mut x = seed;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .collect()
}

fn part(name: &'static str, bytes: &[u8]) -> (Part, Vec<u8>) {
    let packed = gz(bytes);
    let sum = |bytes: &[u8]| -> &'static str { Box::leak(hash(bytes).into_boxed_str()) };
    (
        Part {
            name,
            packed: packed.len() as u64,
            packed_sha256: sum(&packed),
            size: bytes.len() as u64,
            sha256: sum(bytes),
        },
        packed,
    )
}

struct Scene {
    model: Model,
    files: Vec<(&'static str, Vec<u8>)>,
    root: PathBuf,
}

impl Drop for Scene {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn scene(name: &str) -> Scene {
    let (asr, asr_gz) = part("ko.tzf", &noise(7, 200_000));
    let (vad, vad_gz) = part("silero_vad.onnx", &noise(9, 20_000));
    let root = std::env::temp_dir().join(format!("oort-dictation-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    Scene {
        model: Model {
            lang: "ko",
            version: "t-1",
            asr,
            vad,
        },
        files: vec![("ko.tzf", asr_gz), ("silero_vad.onnx", vad_gz)],
        root,
    }
}

fn get(scene: &Scene, page: &Page) -> Result<(), Halt> {
    get_until(scene, page, &AtomicBool::new(false))
}

fn get_until(scene: &Scene, page: &Page, stop: &AtomicBool) -> Result<(), Halt> {
    let watch = Watch { stop, got: &|_| {} };
    tauri::async_runtime::block_on(scene.model.get(&scene.root, &page.releases, watch))
}

#[test]
fn the_files_are_fetched_checked_and_put_in_place() {
    let scene = scene("whole");
    let old = scene.root.join("t-0");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("ko.tzf"), b"older").unwrap();
    let page = page(scene.files.clone(), Manner::Whole);
    assert!(!scene.model.is_here(&scene.root));
    assert_eq!(get(&scene, &page), Ok(()));
    assert!(scene.model.is_here(&scene.root));
    let opened = scene.model.open(&scene.root).unwrap();
    assert_eq!(opened.asr, noise(7, 200_000));
    assert_eq!(opened.vad, noise(9, 20_000));
    // The older version went after the new one was in place, and no half of a download is left.
    let left: Vec<_> = fs::read_dir(&scene.root)
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert_eq!(left, ["t-1"]);
    assert_eq!(kept(&scene.root), 220_000);
    forget(&scene.root).unwrap();
    assert_eq!(kept(&scene.root), 0);
    forget(&scene.root).unwrap();
}

#[test]
fn a_request_says_nothing_about_the_person() {
    let scene = scene("quiet");
    let page = page(scene.files.clone(), Manner::CutAt(50_000));
    let _ = get(&scene, &page);
    assert_eq!(get(&scene, &page), Ok(()));
    let asked = page.asked.lock().unwrap();
    assert_eq!(asked.len(), 3);
    for head in asked.iter() {
        let mut lines = head.trim_end().lines();
        let first = lines.next().unwrap();
        assert!(
            first == "GET /dictation-t-1/ko.tzf.gz HTTP/1.1"
                || first == "GET /dictation-t-1/silero_vad.onnx.gz HTTP/1.1",
            "{first}"
        );
        for line in lines {
            let name = line.split(':').next().unwrap().to_lowercase();
            assert!(
                ["host", "accept", "user-agent", "range"].contains(&name.as_str()),
                "{line}"
            );
        }
        assert!(
            head.to_lowercase().contains("user-agent: oort\r\n"),
            "{head}"
        );
    }
}

#[test]
fn a_cut_download_goes_on_where_it_stopped() {
    let scene = scene("cut");
    let page = page(scene.files.clone(), Manner::CutAt(50_000));
    assert_eq!(get(&scene, &page), Err(Halt::Cut));
    assert!(!scene.model.is_here(&scene.root));
    let part = scene.root.join("t-1.part/ko.tzf.gz");
    let have = fs::metadata(&part).unwrap().len();
    assert!(have > 0 && have <= 50_000, "{have}");
    assert_eq!(get(&scene, &page), Ok(()));
    let asked = page.asked.lock().unwrap();
    assert!(
        asked[1]
            .to_lowercase()
            .contains(&format!("range: bytes={have}-\r\n")),
        "{}",
        asked[1]
    );
    assert!(scene.model.open(&scene.root).is_ok());
}

#[test]
fn a_server_without_ranges_starts_over_and_still_ends_right() {
    let scene = scene("norange");
    let partial = scene.root.join("t-1.part");
    fs::create_dir_all(&partial).unwrap();
    fs::write(partial.join("ko.tzf.gz"), &scene.files[0].1[..1000]).unwrap();
    let page = page(scene.files.clone(), Manner::NoRanges);
    assert_eq!(get(&scene, &page), Ok(()));
    assert!(scene.model.open(&scene.root).is_ok());
}

#[test]
fn a_file_with_another_sha256_is_never_used_and_never_kept() {
    let mut scene = scene("wrong");
    // The same length, one byte apart.
    scene.files[0].1[100_000] ^= 1;
    let page = page(scene.files.clone(), Manner::Whole);
    assert_eq!(get(&scene, &page), Err(Halt::Wrong));
    assert!(!scene.model.is_here(&scene.root));
    assert!(!scene.root.join("t-1.part/ko.tzf.gz").exists());
    assert!(scene.model.open(&scene.root).is_err());
}

#[test]
fn a_file_changed_on_the_disk_is_not_opened_and_is_removed() {
    let scene = scene("disk");
    let page = page(scene.files.clone(), Manner::Whole);
    assert_eq!(get(&scene, &page), Ok(()));
    let file = scene.root.join("t-1/ko.tzf");
    let mut bytes = fs::read(&file).unwrap();
    bytes[1234] ^= 1;
    fs::write(&file, bytes).unwrap();
    assert!(
        scene.model.is_here(&scene.root),
        "the size alone still looks right"
    );
    assert_eq!(scene.model.open(&scene.root).unwrap_err(), Halt::Wrong);
    assert!(!scene.model.is_here(&scene.root));
}

#[test]
fn an_archive_that_unpacks_to_more_is_refused() {
    let mut scene = scene("bomb");
    let bomb = gz(&vec![0u8; 5_000_000]);
    scene.model.asr.packed = bomb.len() as u64;
    scene.model.asr.packed_sha256 = Box::leak(hash(&bomb).into_boxed_str());
    scene.files[0].1 = bomb;
    let page = page(scene.files.clone(), Manner::Whole);
    assert_eq!(get(&scene, &page), Err(Halt::Wrong));
    assert!(!scene.model.is_here(&scene.root));
    assert!(!scene.root.join("t-1.new").exists());
}

#[test]
fn a_longer_body_than_written_is_dropped() {
    let mut scene = scene("long");
    scene.files[0].1.extend_from_slice(&[0; 1000]);
    let page = page(scene.files.clone(), Manner::Whole);
    assert_eq!(get(&scene, &page), Err(Halt::Wrong));
    assert!(!scene.root.join("t-1.part/ko.tzf.gz").exists());
}

#[test]
fn stopping_keeps_what_came_for_the_next_time() {
    let scene = scene("stop");
    let page = page(scene.files.clone(), Manner::Whole);
    assert_eq!(
        get_until(&scene, &page, &AtomicBool::new(true)),
        Err(Halt::Stopped)
    );
    assert!(!scene.model.is_here(&scene.root));
    assert_eq!(get(&scene, &page), Ok(()));
}

#[test]
fn only_github_over_tls_is_followed() {
    let follows = |url: &str| may_follow(&url.parse().unwrap());
    assert!(follows("https://release-assets.githubusercontent.com/x"));
    assert!(follows("https://objects.githubusercontent.com/x"));
    assert!(follows("https://github.com/x"));
    assert!(!follows("http://github.com/x"));
    assert!(!follows("https://github.com.evil.example/x"));
    assert!(!follows("https://evil.example/github.com"));
    assert!(!follows("http://127.0.0.1:1/x"));
}

#[test]
fn what_ships_is_one_language_from_this_repository() {
    assert!(releases()
        .starts_with("https://github.com/yeomyeonggeori/oort/releases/download/dictation-"));
    assert_eq!(MODELS.len(), 1);
    let model = of("ko").unwrap();
    assert_eq!(model.packed(), 39_708_507);
    assert!(of("en").is_none() && of("").is_none());
    for part in model.parts() {
        assert_eq!((part.packed_sha256.len(), part.sha256.len()), (64, 64));
    }
}
