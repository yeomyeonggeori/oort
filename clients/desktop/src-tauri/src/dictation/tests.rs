use super::*;
use tauri::ipc::InvokeResponseBody;
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

fn app() -> tauri::App<MockRuntime> {
    mock_builder()
        .manage(Dictation::default())
        .build(mock_context(noop_assets()))
        .unwrap()
}

type Page = Arc<Mutex<Vec<serde_json::Value>>>;

fn channel() -> (Channel<Told>, Page) {
    let page = Page::default();
    let heard = page.clone();
    let channel = Channel::new(move |body| {
        let InvokeResponseBody::Json(json) = body else {
            panic!("only text goes to the page");
        };
        heard
            .lock()
            .unwrap()
            .push(serde_json::from_str(&json).unwrap());
        Ok(())
    });
    (channel, page)
}

fn until(what: &str, mut done: impl FnMut() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(
            started.elapsed() < Duration::from_secs(90),
            "waited for {what}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn another_language_opens_nothing_and_asks_nothing() {
    let app = app();
    let (told, page) = channel();
    for lang in ["en", "ja", "", "ko-KR"] {
        let started = tauri::async_runtime::block_on(dictation_start(
            app.handle().clone(),
            lang.into(),
            true,
            told.clone(),
        ));
        assert_eq!(started, Ok(Started::NoLanguage), "{lang}");
    }
    assert!(page.lock().unwrap().is_empty());
    let state = app.state::<Dictation>();
    assert!(state.talk.lock().unwrap().is_none() && state.getting.lock().unwrap().is_none());
}

#[test]
fn what_the_page_can_hear_is_text_numbers_and_a_reason() {
    let told = [
        Told::Getting { got: 1, total: 2 },
        Told::Got,
        Told::Halted,
        Told::Heard {
            fixed: "내일".into(),
            open: "아침".into(),
            sec: 1,
            level: 3,
        },
        Told::Ended {
            why: Why::Done,
            text: "내일 아침".into(),
        },
    ];
    assert_eq!(
        serde_json::to_value(told).unwrap(),
        serde_json::json!([
            {"kind": "getting", "got": 1, "total": 2},
            {"kind": "got"},
            {"kind": "halted"},
            {"kind": "heard", "fixed": "내일", "open": "아침", "sec": 1, "level": 3},
            {"kind": "ended", "why": "done", "text": "내일 아침"},
        ])
    );
}

/// The path of the sound has no way out of the process: none of its three files can open a connection, and none writes
/// a file or a log line.
#[test]
fn the_path_of_the_sound_has_no_network_no_file_and_no_log() {
    for (name, source) in [
        ("ear.rs", include_str!("ear.rs")),
        ("feed.rs", include_str!("feed.rs")),
        ("mic.rs", include_str!("mic.rs")),
    ] {
        let shipped = source
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .split("// ---- a recorded sentence")
            .next()
            .unwrap();
        for word in [
            "reqwest",
            "TcpStream",
            "UdpSocket",
            "UnixStream",
            "http",
            "std::fs",
            "File::",
            "println",
            "eprintln",
            "log::",
        ] {
            assert!(!shipped.contains(word), "{name} has {word}");
        }
    }
    // The engine is a crate without dependencies; its own sources have no socket either.
    let manifest = include_str!("../../crates/tinyasr/Cargo.toml");
    assert!(
        manifest.trim_end().ends_with("[dependencies]"),
        "tinyasr gained a dependency"
    );
}

// ---- with the real model (not in the repository) --------------------------------------------------------------------

struct Real {
    root: PathBuf,
    wav: PathBuf,
}

impl std::ops::Drop for Real {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// `DICTATION_MODEL`: a folder with the two unpacked files. `DICTATION_WAV`: one recorded sentence of several words.
fn real(name: &str) -> Real {
    let folder = |name: &str| PathBuf::from(std::env::var_os(name).expect(name));
    let root =
        std::env::temp_dir().join(format!("oort-dictation-real-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("ko-1")).unwrap();
    for file in ["ko.tzf", "silero_vad.onnx"] {
        std::os::unix::fs::symlink(
            folder("DICTATION_MODEL").join(file),
            root.join("ko-1").join(file),
        )
        .unwrap();
    }
    Real {
        root,
        wav: folder("DICTATION_WAV"),
    }
}

fn press(
    app: &tauri::App<MockRuntime>,
    real: &Real,
    releases: &str,
    told: Channel<Told>,
) -> Started {
    tauri::async_runtime::block_on(begin(
        app.handle().clone(),
        model::of("ko").unwrap(),
        real.root.clone(),
        releases.into(),
        Some(real.wav.clone()),
        told,
    ))
    .unwrap()
}

fn kinds(page: &Page, kind: &str) -> Vec<serde_json::Value> {
    let page = page.lock().unwrap();
    page.iter()
        .filter(|told| told["kind"] == kind)
        .cloned()
        .collect()
}

#[test]
#[ignore = "needs the downloaded model and a recorded sentence"]
fn a_press_hears_the_sentence_ends_once_and_asks_the_network_nothing() {
    let real = real("once");
    // Anything that asks for the files again would come here.
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let releases = format!("http://{}/dictation-", server.local_addr().unwrap());
    let app = app();
    let (told, page) = channel();
    let Started::Listening { id } = press(&app, &real, &releases, told) else {
        panic!("not listening");
    };
    until("words", || {
        kinds(&page, "heard")
            .iter()
            .any(|told| told["open"] != "" || told["fixed"] != "")
    });
    // The whole sentence, then 「끝」 twice: two presses are one.
    std::thread::sleep(Duration::from_secs(5));
    app.state::<Dictation>().finish(id);
    app.state::<Dictation>().finish(id);
    until("the end", || !kinds(&page, "ended").is_empty());
    std::thread::sleep(Duration::from_millis(500));
    let ended = kinds(&page, "ended");
    assert_eq!(ended.len(), 1, "{ended:?}");
    assert_eq!(ended[0]["why"], "done");
    let text = ended[0]["text"].as_str().unwrap();
    println!("{text}");
    assert!(text.split(' ').count() >= 3, "{text}");
    assert_eq!(
        page.lock().unwrap().last().unwrap()["kind"],
        "ended",
        "nothing comes after the end"
    );
    assert!(app.state::<Dictation>().talk.lock().unwrap().is_none());
    assert!(
        server.accept().is_err(),
        "a request went out while listening"
    );
}

#[test]
#[ignore = "needs the downloaded model and a recorded sentence"]
fn a_cancelled_press_says_nothing_more() {
    let real = real("cancel");
    let app = app();
    let (told, page) = channel();
    assert!(matches!(
        press(&app, &real, "http://127.0.0.1:9/", told),
        Started::Listening { .. }
    ));
    until("words", || {
        kinds(&page, "heard")
            .iter()
            .any(|told| told["open"] != "" || told["fixed"] != "")
    });
    app.state::<Dictation>().hush();
    // One more may have been on its way.
    std::thread::sleep(Duration::from_millis(400));
    let after = page.lock().unwrap().len();
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(page.lock().unwrap().len(), after);
    assert!(kinds(&page, "ended").is_empty());
}
