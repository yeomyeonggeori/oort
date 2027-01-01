# tinyasr (vendored)

| | |
|---|---|
| Upstream | https://github.com/dkaraush/tinyasr |
| Commit | `c2e03f26` (crate version 0.1.0) |
| Licence | Apache-2.0, `LICENSE` (upstream's file, unchanged) |
| Taken | `src/` and `LICENSE` |
| Left out | `models/`, `web/`, `include/`, the benchmark pages and the README |
| Changed | `Cargo.toml` only, listed at its top. No line of `src/` is changed; `rustfmt.toml` is ours and keeps it so |
| Dependencies | none, and it stays that way |

Check that `src/` is still upstream's:

```sh
cd src && find . -type f | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256
# 93f06fd527616805f13e85f168cea52161a5741708534da38337b421691937ed
```

The app downloads the Korean model and the Silero voice-activity model when the microphone is first pressed
(`../../src/dictation/model.rs`); neither is in this repository or in the app. Their notices are in
`legal/THIRD_PARTY_NOTICES.md` ("Dictation engine and models").
