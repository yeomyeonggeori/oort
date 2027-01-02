# Third-party notices

This file is an **index**. It is not the complete attribution record and it
is not legal advice.

| Role | Path |
|---|---|
| Current generated bundle (Cargo + `clients/web` npm) | [`legal/generated/GHCR_THIRD_PARTY_NOTICES.txt`](generated/GHCR_THIRD_PARTY_NOTICES.txt) |
| Input hashes / per-package SPDX | [`legal/generated/GHCR_NOTICE_MANIFEST.json`](generated/GHCR_NOTICE_MANIFEST.json) |
| Image `sha256sum` of the four bundled files | [`legal/generated/GHCR_NOTICE_BUNDLE.sha256`](generated/GHCR_NOTICE_BUNDLE.sha256) |
| Project license | [`LICENSE`](../LICENSE) |
| Project notice | [`NOTICE`](../NOTICE) |

Two gates, two jobs (do not collapse them):

- **Policy (allow/deny):** `deny.toml` + `scripts/check_cargo_licenses.sh` and
  `scripts/check_npm_licenses.mjs`.
- **Attribution freshness:** `scripts/check_ghcr_notice_bundle.sh` (lockfile
  hashes, committed bundle bytes, Docker COPY of the four files).

Regenerate the current bundle:

```sh
python3 scripts/generate_ghcr_notice_bundle.py generate
scripts/check_ghcr_notice_bundle.sh
```

`generate` needs `cargo metadata --offline` and `npm ci --prefix clients/web`.
The stale check hashes lockfiles and does not need those trees.

## Current (GHCR images)

The two images published by `.github/workflows/publish-images.yml` are the
Rust multi-command app (`server-rust/Dockerfile`) and PostgreSQL 18 +
pgBackRest (`infra/rust/postgres-pgbackrest/Dockerfile`). Both copy:

1. `LICENSE`
2. `NOTICE`
3. this index
4. `legal/generated/GHCR_THIRD_PARTY_NOTICES.txt`

App image paths:

- `/usr/share/licenses/momo-rust/`
- `/opt/momo/web/legal/` (staged onto the web-assets volume, so Caddy can
  serve the same bytes at `/legal/…`)

Postgres image path: `/usr/share/licenses/oort-postgres/` (in addition to
the pgBackRest/libssh2 copyright copies from #1330).

Debian OS-layer packages are **not** in the Cargo/npm bundle. Each image
build runs `scripts/check_debian_copyrights.sh` and writes
`DEBIAN_COPYRIGHT_INVENTORY.txt` next to the four files. GPL/LGPL/AGPL in
that inventory are classified `copyleft`, never `permissive`. The inventory
is file-existence evidence, not a legal-sufficiency declaration.

**Not in the current bundle** (out of this goal / other trees):

- `clients/desktop/src-tauri` Cargo graph (Tauri shell, not the GHCR app image)
- `clients/mobile` npm graph (license-gated in full by
  `scripts/check_npm_licenses.mjs --root clients/mobile`; not bundled)
- `clients/web-legacy` (not the SPA the Rust image copies)
- in-app “Open Source Licenses” UI (#35)

### Server direct additions

Direct `server-rust` dependencies an ADR introduced. Their full license texts
are already in the generated bundle above (they are in `server-rust/Cargo.lock`);
this table only records why they are there.

| Component | Version | License | Where | Introduced by |
|---|---|---|---|---|
| rlimit | 0.10.2 | MIT | `server-rust/crates/momo-expressions` (isolated codec subprocess resource limits) | ADR-0218 D3, #4676 |
| image GIF feature; gif, color_quant, weezl | 0.25.10; 0.14.2, 1.1.0, 0.1.12 | MIT OR Apache-2.0 (color_quant: MIT) | `server-rust/crates/momo-expressions` (sequential GIF compositing and fresh PNG/GIF encoding) | ADR-0218 D3, #4676 |
| multer (Axum multipart), encoding_rs, simdutf8 | 3.1.0; 0.8.42, 0.1.5 | MIT; (Apache-2.0 OR MIT) AND BSD-3-Clause, MIT | `server-rust/bins/momo-server` (bounded authenticated direct uploads) | ADR-0218 appendix A, #4676 |
| encoding_rs (already in the graph via multer; now also a direct dependency) | 0.8.42 | (Apache-2.0 OR MIT) AND BSD-3-Clause | `server-rust/crates/momo-unfurl` (decode a fetched link-preview page in the charset it declares, e.g. EUC-KR; the crate is also linked into the webhook-sender binary) | ADR-0170 amendment 2026-10-31 D8, #4881 |
| p256 (RustCrypto; brings ecdsa, elliptic-curve, primeorder, sec1 and their RustCrypto deps) | 0.14.0 | Apache-2.0 OR MIT | `server-rust/crates/momo-wire` (human device-key P-256 verification) | ADR-0146 개정 2026-09-28 D-1, #3021 |
| unicode-normalization | 0.1.25 | MIT OR Apache-2.0 | `server-rust/crates/momo-wire` (NFC of signed human text; was already transitive via sqlx) | ADR-0146 개정 2026-09-28 D-5, #3021 |
| tauri-plugin-dialog | 2.7.3 | Apache-2.0 OR MIT | `clients/desktop/src-tauri` (native folder picker for the new-session menu, opened from Rust only; no `dialog:*` permission is granted to the webview) | ADR-0190 증보 2026-10-01, #2775 |
| tauri-plugin-fs | 2.5.2 | Apache-2.0 OR MIT | `clients/desktop/src-tauri` (transitive of tauri-plugin-dialog; not registered as a plugin, no command exposed) | ADR-0190 증보 2026-10-01, #2775 |
| rfd | 0.16.0 | MIT | `clients/desktop/src-tauri` (transitive of tauri-plugin-dialog: the OS file dialog) | ADR-0190 증보 2026-10-01, #2775 |
| fastembed (fastembed-rs; `default-features = false`, no hf-hub / image models) | 7.1.0 | Apache-2.0 | `server-rust/crates/momo-embed` (loads the int8 ONNX sentence model and runs it) | ADR-0196 D8 증보 2026-09-30, #3173 |
| ort / ort-sys (pykeio/ort, ONNX Runtime bindings; `load-dynamic`: no ONNX Runtime binary is downloaded or linked at cargo build time) | 2.0.0-rc.13 | MIT OR Apache-2.0 | via fastembed, `momo-embed` | same |
| libloading (nagisa/rust_libloading; already in the graph via ort, now also a direct dependency that checks `ORT_DYLIB_PATH` before ort sees it) | 0.9.0 | ISC | `server-rust/crates/momo-embed` | same |
| tokenizers (Hugging Face) | 0.23.2 | Apache-2.0 | via fastembed, `momo-embed` | same |
| clap (clap-rs; `default-features = false`, derive only: no colour, env or suggestion features; brings clap_builder, clap_derive, clap_lex and anstyle) | 4.6.7 | MIT OR Apache-2.0 | `server-rust/bins/oort-cli` (command-line parsing of the `oort` binary) | ADR-0216 D10, #4662 |
| lopdf (J-F-Liu/lopdf; `default-features = false`: no rayon, chrono, jiff, time or font embedding, so no font crate; brings brotli-decompressor with alloc-no-stdlib and alloc-stdlib, cbc, ecb, block-padding, cipher, inout, nom 8 and rangemap, newer majors of aes, md-5 and weezl beside the ones already in the graph, and uses flate2, sha2 and encoding_rs that were already there. 0.46 bounds how deep PDF objects may nest — RUSTSEC-2026-0187, fixed in 0.42) | 0.46.0 | MIT; brotli-decompressor BSD-3-Clause OR MIT; alloc-no-stdlib, alloc-stdlib BSD-3-Clause | `server-rust/bins/momo-agent-worker` (pulls the letters out of a PDF for the team helper's `read_attachment`; parsed only in a supervised child process of the worker binary with an empty environment, never in the worker's own address space) | ADR-0201 증보 v3 B6-1, ADR-0151 증보 4, #4970 |
| encoding_rs, image, base64 (already in the graph; now also direct dependencies of the worker) | 0.8.42; 0.25.10; 0.22.1 | (Apache-2.0 OR MIT) AND BSD-3-Clause; MIT OR Apache-2.0; MIT OR Apache-2.0 | `server-rust/bins/momo-agent-worker` (a text file in the Korean legacy encoding, a picture re-encoded before the team's model sees it, and its base64 on the wire) | same |
| seccompiler (rust-vmm/seccompiler, Firecracker's; no default features: no serde, no JSON frontend; brings nothing beyond libc, which was already in the graph) | 0.5.0 | Apache-2.0 OR BSD-3-Clause | `server-rust/bins/momo-agent-worker` (Linux only: the PDF child's system-call filter, which refuses it a file by name, a socket, another program and another process; built and installed through a safe API, so the workspace's `unsafe_code = "forbid"` stands) | ADR-0151 증보 6 B, #5072 |
| rustix, libc (already in the graph; now also direct dependencies of the worker, Linux only) | 1.1.6; 0.2.189 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT; MIT OR Apache-2.0 | `server-rust/bins/momo-agent-worker` (rustix: `set_dumpable_behavior`, the PDF child marks itself not dumpable so no core-dump handler and no process of the same user can read it; libc: the system-call numbers the filter names) | same |
| unicode-properties (already in the graph via sqlx-postgres and stringprep; now also a direct dependency, `default-features = false` with only `general-category`) | 0.1.4 | MIT OR Apache-2.0 | `server-rust/crates/momo-messaging` (Unicode General_Category of channel name characters: letters, numbers and marks of every script; control, format and private-use refused) | ADR-0225 D1/D4/D11, #5827 |

### Embedded model and ONNX Runtime (worker image; not Cargo crates)

The agent-worker embeds team-memory items locally (ADR-0196 D8 증보, #3173). Two artifacts ride in
the app image that the generated Cargo bundle cannot list, because they are not crates. Neither is
committed to git: the model is downloaded at image build from a pinned Hugging Face revision and
verified by sha256 (`server-rust/model/e5-small-int8.sha256`, `server-rust/Dockerfile` stage
`model-payload`); the ONNX Runtime shared library is Microsoft's own release
(`onnxruntime-linux-<arch>-1.28.2.tgz` from github.com/microsoft/onnxruntime, sha256-pinned per
architecture). Each build takes it from the single source chosen by the `ORT_SOURCE` build argument
(`upstream` downloads that release archive and does not pull `ORT_OWN_IMAGE`; `own-image`, the
current default, copies the same library and licence files from an earlier oort app image pinned by
digest and does not call github.com; there is no automatic fallback between the two). Either way,
the Dockerfile stage `ort-payload` checks the library and both licence files against their own
pinned sha256 before exporting them, and `momo-agent-worker` loads the library at run time through
`ORT_DYLIB_PATH`.

| Component | Version / revision | License | Where it lives | Attribution |
|---|---|---|---|---|
| `intfloat/multilingual-e5-small` model weights (int8 ONNX file `onnx/model_qint8_avx512_vnni.onnx` and tokenizer files) | Hugging Face revision `614241f622f53c4eeff9890bdc4f31cfecc418b3` | MIT (Hugging Face model-card metadata `license: mit`; the repository ships no separate LICENSE file) | `/opt/momo/models/e5-small-int8/` in the app image | Wang, Yang, Huang, Yang, Majumder, Wei: “Multilingual E5 Text Embeddings: A Technical Report” (arXiv:2402.05672, 2024); model card https://huggingface.co/intfloat/multilingual-e5-small. The training-data licences were not audited (only the model's declared licence was checked). |
| ONNX Runtime (shared library `libonnxruntime.so`, unmodified Microsoft release) | 1.28.2 | MIT | `/opt/momo/lib/libonnxruntime.so` in the app image; its LICENSE and ThirdPartyNotices.txt (the notices of what ONNX Runtime itself bundles) are copied to `/usr/share/licenses/momo-rust/onnxruntime/` | Copyright (c) Microsoft Corporation, https://github.com/microsoft/onnxruntime (LICENSE text below) |

ONNX Runtime licence text (MIT), reproduced because a binary redistribution must carry it:

```
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The model weights are MIT as declared by their authors; the same permission notice applies to them.
Weights are used unmodified apart from the int8 quantisation the upstream repository publishes.

### Adapted designs and prompts (no code copied)

Team memory v2 (ADR-0196 D2) adapts ideas and wording from Apache-2.0 and MIT projects. Nothing below is a
dependency and no upstream source file is redistributed; the prompts are rewritten in Korean for
oort. They are listed because ADR-0196 D2 requires attribution for translated or reworked prompts.

| Upstream | License | What was adapted | Where in oort | Introduced by |
|---|---|---|---|---|
| company-brain (Supermemory Inc., https://github.com/supermemoryai/company-brain, commit ef8a45e) | Apache-2.0 | Collection policy: what to keep permanently vs let decay, never store the state of a system a connected tool owns, no chit-chat or secrets (`src/brain/memory/profile-config.ts`, `BRAIN_CAPTURE_POLICY`); curation prompt: agent and bot statements are not facts, keep the original wording and dates, at most six items per batch (`src/brain/slack/channel-observe.ts`, `DISTILL_SYSTEM`) | `server-rust/bins/momo-agent-worker/src/extract.rs` (`SYSTEM_WINDOW_ITEMS`); topic split rule (`src/brain/memory/split.ts`: node ≥ 125 → 160 samples → 2–4 sub-topics, per-node lock): `server/Migrations/108_mem_topics.sql`, `server-rust/bins/momo-agent-worker/src/topics.rs` | ADR-0196 D2, #3168 |
| mem0 (Mem0, Inc., https://github.com/mem0ai/mem0, v3) | Apache-2.0 | Add-only, single-pass extraction: one model call returns new memories and never edits existing ones (`mem0/configs/prompts.py`, `ADDITIVE_EXTRACTION_PROMPT`) | same prompt; the add-only write path `mem_add_item` (`server/Migrations/104_mem_item.sql`) | ADR-0196 D2/D4, #3168 |
| Hindsight (Vectorize AI, Inc., https://github.com/vectorize-io/hindsight, commit eb021da, MIT, Copyright (c) 2025 Vectorize AI, Inc.) | MIT | Consolidation flow: candidate observations → judge whether they say the same thing → fold the losing one into the winner keeping time bounds and evidence, every step logged (`hindsight-api-slim/hindsight_api/engine/consolidation/consolidator.py`, `prompts.py`; the code lived under `hindsight_api/engine/consolidation/` when ADR-0196 was written). Re-implemented over PostgreSQL functions; the Korean judging prompt is written for oort and is not a translation | `server/Migrations/107_mem_consolidate.sql` (`mem_cons_pairs`, `mem_cons_apply`, `mem_cons_merge_items`), `server-rust/bins/momo-agent-worker/src/consolidate.rs`, `server-rust/crates/momo-agent/src/memory_cons.rs` | ADR-0196 D2/D4, #3172 |
| Graphiti (Zep Software, Inc., https://github.com/getzep/graphiti, commit 852ca40, Apache-2.0; no NOTICE file upstream) | Apache-2.0 | Contradiction resolution over a bi-temporal fact: when a newer fact contradicts an older one whose validity is still open, the older one's validity ends where the newer begins (`invalid_at = new valid_at`) instead of being deleted (`graphiti_core/utils/maintenance/edge_operations.py`, `resolve_edge_contradictions`). Only the interval rule is adapted; the graph database is not used | `server/Migrations/107_mem_consolidate.sql` (`mem_cons_close_item`, `mem_item.valid_to` / `closed_by_id`), `server-rust/bins/momo-agent-worker/src/consolidate.rs` (`SYSTEM_JUDGE_DECISION`) | ADR-0196 D2/D3, #3172 |
| Hermes Agent (Nous Research, https://github.com/NousResearch/hermes-agent, tag v0.22.2, MIT, Copyright (c) 2025 Nous Research) | MIT | **Code adapted** (#4950): the line boundaries and assignment reading of Hermes' own line-by-line `.env` reader (`agent/secret_scope.py`, about 40 lines of behaviour) are ported so the lock gate judges the volume `.env` the way both Hermes readers do, and the test oracle compares the gate with the real reader. Nothing is redistributed from the image; the ported lines carry the upstream name in their comments | `infra/hermes/lockgate.py`, `infra/hermes/env_loader_oracle.py` | ADR-0203 증보, #4950 |
| python-dotenv (https://github.com/theskumar/python-dotenv, 1.2.2, BSD-3-Clause, Copyright (c) 2014, Saurabh Kumar (python-dotenv), 2013, Ted Tieken (django-dotenv-rw), 2013, Jacob Kaplan-Moss (django-dotenv)) | BSD-3-Clause | **Code adapted** (#4886): the statement grammar of `dotenv/parser.py` is reproduced as the gate's fallback parser so the gate reads the volume `.env` exactly as Hermes' loader does when the library is absent; the real library is used when present and the two are compared by the oracle tests | `infra/hermes/lockgate.py` | ADR-0203 증보, #4886 |
| Buzz desktop (https://github.com/block/buzz, commit af5bb0a, Apache-2.0, Copyright 2026 Block, Inc.; no NOTICE file upstream) | Apache-2.0 | (1) Design: settings information architecture and appearance-page composition (grouped settings navigation with icons, grouped option cards with label/control rows, color mode / theme style / accent / font size / conversation density controls with a live conversation preview, a profile hero with an edit affordance, and a desktop glass-background toggle with opacity: `desktop/src/features/settings/ui/SettingsView.tsx`, `SettingsOptionGroup.tsx`, `SettingsPanels.tsx`, `AppearanceSettingsControls.tsx`, `ProfileSettingsCard.tsx`). The controls, theme tiles and copy are re-implemented on oort's tokens; no CSS or markup is copied. (2) **Code adapted** (ADR-0189 증보 3 D9, #4188): the theme derivation arithmetic of `desktop/src/shared/theme/adaptive-theme.ts` (light or dark by background luminance, the sidebar luminance drop `0.035*ln(1+(L+0.0135)*10)` with its bisection, `elevate`, the border mix, sRGB mixing) and, from `desktop/src/shared/theme/theme-loader.ts`, the theme list, the light/dark pairs, and the key order for the git decoration colors and the comment color. oort changes: the output is oort's own semantic tokens instead of shadcn HSL variables; contrast is enforced by fitting OKLCH lightness; the comment color is read from `tokenColors` as well as `settings`; accent and agent seeds are new. Every adapted file carries an Apache-2.0 section 4(b) change notice in its header. (3) **Code adapted** (ADR-0204 증보 5, #4316): from `mobile/ios/BuzzPushKit/Sources/BuzzPushKit/`, the communication-notification flow of `BuzzCommunicationNotification.swift` (an `INPerson` sender whose image is the picture; for a named conversation the group name as `speakableGroupName` with the same picture set as that parameter's image and a recipient count in the donation metadata; donate the `INInteraction`, then `content.updating(from:)`; ask the privacy fence again after the donation and delete what was donated when it broke), the retry rule of `BuzzInteractionCleanupRetry.swift` (a marker written before the deletion and removed after the system answered, retried at the next start) with the deadline of `BuzzInteractionDeletionDeadline.swift`, and the 64 KB PNG ceiling of `BuzzPushPresentationCache.swift`. oort changes: the descriptor is built from the roster and a REST read, not from a signed relay event; the conversation identifier is `workspace/channel`; no cross-process file lock (one marker, one acknowledgement); no snapshot document (a file per avatar, one small JSON per workspace); the face is cut to a centred square of at most 288 px and drawn from the phone's own avatar rule when there is no photo; every failure ends in the ordinary notification. Both adapted files carry an Apache-2.0 section 4(b) change notice in their headers. The vibrancy command of `desktop/src-tauri/src/commands/window_vibrancy.rs` landed with AP-3 (#4190) and has its own row in the table below. | Design: `clients/web/src/features/settings/shell/`, `clients/web/src/design/ui/`. Code: `packages/momo-core/src/design/derive.ts`, `packages/momo-core/src/design/themeSeed.ts`, `clients/web/scripts/lib/catalogBuild.ts` (the theme list and pairs also appear in the generated `packages/momo-core/src/design/themeCatalog.generated.ts`); iOS notifications: `clients/mobile/ios/MomoPushKit/PushCommunication.swift`, `clients/mobile/modules/momo-push-native/ios/MomoPushPresentationStore.swift` | ADR-0189 증보 1·3 D9, #3578, #4188; ADR-0204 증보 5, #4316 |

### Theme palette seeds (theme catalog)

The theme gallery (ADR-0189 증보 3 D1, #4188) bundles a handful of colors (background, foreground, comment color,
git decoration colors, accent, terminal colors) read from 57 third-party VS Code color themes, in
`packages/momo-core/src/design/themeCatalog.generated.ts`. The themes come from the npm packages
`@shikijs/themes@4.1.0` (MIT) and `tm-themes@1.12.12` (MIT), whose `NOTICE` file records each theme's upstream
license. Only MIT and Apache-2.0 themes are included: the generator fails on any other SPDX identifier, and by name on the
one GPL-3.0 theme that `tm-themes` also ships. No theme file is redistributed; oort derives its own interface tokens
from the colors.
The full upstream license texts are in [`legal/generated/THEME_PALETTE_NOTICES.txt`](generated/THEME_PALETTE_NOTICES.txt)
(generated by `npm --prefix clients/web run gen:theme-catalog -- --from <dir>`; a test fails if a catalog upstream is
missing from this table or from that file).

| Upstream (https://github.com/...) | License | Copyright | Themes used |
|---|---|---|---|
| akamud/vscode-theme-onelight | MIT | Copyright (c) 2015 Mahmoud Ali | one-light |
| antfu/vsc-material-theme | Apache-2.0 | Copyright 2017 Mattia Astorino | material-theme, material-theme-darker, material-theme-lighter, material-theme-ocean, material-theme-palenight |
| antfu/vscode-theme-vitesse | MIT | Copyright (c) 2020 Primer / Copyright (c) 2021 Anthony Fu | vitesse-black, vitesse-dark, vitesse-light |
| ayu-theme/vscode-ayu | MIT | Copyright (c) 2016 Ike Kurghinyan | ayu-dark |
| Binaryify/OneDark-Pro | MIT | Copyright (c) 2013-2022 Binaryify | one-dark-pro |
| catppuccin/vscode | MIT | Copyright (c) 2021 Catppuccin | catppuccin-frappe, catppuccin-latte, catppuccin-macchiato, catppuccin-mocha |
| dracula/visual-studio-code | MIT | Copyright (c) 2016 Dracula Theme | dracula, dracula-soft |
| drcmda/poimandres-theme | MIT | Copyright (c) 2023 drcmda | poimandres |
| EliverLara/Andromeda | MIT | Copyright (c) 2017 eliverlara | andromeeda |
| Jaredk3nt/laserwave | MIT | Copyright (c) 2019 Jared Jones | laserwave |
| jdinhify/vscode-theme-gruvbox | MIT | Copyright (c) 2017 JD | gruvbox-dark-hard, gruvbox-dark-medium, gruvbox-dark-soft, gruvbox-light-hard, gruvbox-light-medium, gruvbox-light-soft |
| loilo/vscode-snazzy-light | MIT | Copyright (c) 2020 Florian Reuschel | snazzy-light |
| microsoft/vscode | MIT | Copyright (c) 2015 - present Microsoft Corporation | dark-plus, light-plus, monokai, red, solarized-dark, solarized-light |
| miguelsolorio/min-theme | MIT | Copyright (c) 2018-2021 Miguel Solorio | min-dark, min-light |
| nordtheme/visual-studio-code | MIT | Copyright (c) 2016-present Sven Greb | nord |
| paccodes/kanagawa-vscode-theme | MIT | Copyright (c) 2025 Pierre-Alain Castella | kanagawa-dragon, kanagawa-lotus, kanagawa-wave |
| primer/github-vscode-theme | MIT | Copyright (c) 2020 Primer | github-dark, github-dark-default, github-dark-dimmed, github-dark-high-contrast, github-light, github-light-default, github-light-high-contrast |
| raunofreiberg/vesper | MIT | Copyright (c) 2023 Rauno Freiberg | vesper |
| robb0wen/synthwave-vscode | MIT | Copyright (c) 2019 Robb Owen | synthwave-84 |
| rose-pine/vscode | MIT | Copyright (c) 2021 Rose Pine | rose-pine, rose-pine-dawn, rose-pine-moon |
| sainnhe/everforest-vscode | MIT | Copyright (c) 2020 sainnhe | everforest-dark, everforest-light |
| sdras/night-owl-vscode-theme | MIT | Copyright (c) 2018 Sarah Drasner | night-owl |
| tokyo-night/tokyo-night-vscode-theme | MIT | Copyright (c) 2018-present Enkia | tokyo-night |
| will-stone/plastic | MIT | Copyright (c) 2017-present, Will Stone | plastic |
| withastro/houston-vscode | MIT | Copyright (c) 2022 The Astro Technology Company | houston |


### Phone client direct additions

The ADR-0213 / #4833 Intl addition has a separate attribution bundle:
[`generated/MOBILE_INTL_NOTICES.txt`](generated/MOBILE_INTL_NOTICES.txt), including
the shared core's exact FormatJS versions and the phone's complete polyfill
dependency closure, with unmodified MIT/BSD license texts. Regenerate with
`node clients/mobile/scripts/generate-intl-notices.mjs`; append `--check` to check
freshness. Ship this addition alongside the phone's other notices. It does not
claim to inventory the full React Native/CocoaPods graph or change the GHCR bundle.

Pinned phone polyfills are `@formatjs/intl-locale@5.3.12`,
`@formatjs/intl-pluralrules@6.3.16`, and
`@formatjs/intl-relativetimeformat@12.3.16` (MIT). Only ko/en per-language data is
imported; Locale's built-in canonicalization/likely-subtag tables remain upstream.

The phone also declares the core's one runtime dependency, `@formatjs/intl@6.1.4`
(MIT), at the same exact version, so the copy that ships and its transitive closure
(`@formatjs/fast-memoize`, `@formatjs/icu-messageformat-parser`,
`@formatjs/icu-skeleton-parser`, `intl-messageformat` under BSD-3-Clause) come from
`clients/mobile/package-lock.json`, never from a repo-root install. Their attribution
stays `packages/momo-core/NOTICE`; the generator above checks it against those locked
versions.

Direct phone dependencies or copied assets that an ADR or design issue introduced. The
full transitive graph is still only license-gated, not bundled.

| Component | Version | License | Where | Introduced by |
|---|---|---|---|---|
| expo-blur | 57.0.3 | MIT | `clients/mobile` (npm + CocoaPods `ExpoBlur`) | ADR-0189 D6, #2714 (tab bar glass) |
| expo-haptics | 57.0.3 | MIT | `clients/mobile` (npm + CocoaPods `ExpoHaptics`) | #3580 (tab·profile·filter haptics; 1st-party Expo SDK 57 module) |
| expo-glass-effect | 57.0.4 | MIT | `clients/mobile` (npm + CocoaPods `ExpoGlassEffect`) | #3580 (iOS 26 Liquid Glass tab bar; falls back to expo-blur below iOS 26) |
| expo-image-manipulator | 57.0.21 | MIT | `clients/mobile` (npm + CocoaPods `ExpoImageManipulator`) | ADR-0189 증보 2, #3907 (내 사진 배경: 긴 변 1600px 축소·JPEG 재인코딩). CocoaPods 전이 의존: SDWebImage·SDWebImageWebPCoder(MIT), libwebp(BSD-3-Clause) |
| expo-media-library | 57.0.5 | MIT | `clients/mobile` (npm + CocoaPods `ExpoMediaLibrary`; 시스템 프레임워크 Photos·PhotosUI) | ADR-0168 증보 1, #4181 (첨부 메뉴의 최근 사진 그리드: 사진 보관함을 읽어 썸네일·목록·자산별 로컬 파일을 얻는다. 쓰기·앨범·삭제 API는 부르지 않는다). 전이 의존 없음(peer `expo`·`react-native`) |
| expo-video | 57.0.5 | MIT | `clients/mobile` (npm + CocoaPods `ExpoVideo`; 시스템 프레임워크 AVFoundation·AVKit) | ADR-0168 증보 2, #5208 (영상 첨부를 앱 안에서 재생: 포스터 카드·전체 화면 플레이어, 구간 읽기). 전이 의존 없음(peer `expo`·`react`·`react-native`). 캐시·AirPlay·백그라운드 재생은 쓰지 않는다 |
| Lucide icon paths `home`·`inbox`·`search`·`plus` | via design mockup A | ISC | `clients/mobile/src/design/icons/*.png` (rasterized) | #2714 (shell icons; same set the web uses as `lucide-react`) |
| Lucide icon paths `globe`·`folder`·`download`·`copy`·`check` | from `lucide-react`, the set the web bundles | ISC | `server-rust/bins/momo-server/src/routes/join_page/view.rs` (inline SVG) | ADR-0243, #4253 (the invite page the server draws) |

### Desktop client direct additions

Direct desktop (Tauri shell) dependencies an ADR introduced. The full
`clients/desktop/src-tauri` Cargo graph is license-gated by
`scripts/check_cargo_licenses.sh`, not bundled.

| Component | Version | License | Where | Introduced by |
|---|---|---|---|---|
| portable-pty | 0.9.0 | MIT | `clients/desktop/src-tauri` (local terminal PTY) | ADR-0190 D1, #2772 |
| libc | 0.2 | MIT OR Apache-2.0 | `clients/desktop/src-tauri` (process-group signals for PTY sessions) | ADR-0190 D1, #2772 |
| p256 | 0.13.2 | Apache-2.0 OR MIT | `clients/desktop/src-tauri` (device key: compressed SEC1, DER→raw low-s, self-verify) | ADR-0146 개정 2026-09-28 D-1, #3025 |
| unicode-normalization | 0.1.25 | MIT OR Apache-2.0 | `clients/desktop/src-tauri` (NFC for signed human text, same as `momo-wire`) | ADR-0146 개정 2026-09-28 D-5, #3025 |
| security-framework / -sys, core-foundation, objc2, objc2-foundation, objc2-app-kit | 3 / 2, 0.10, 0.6, 0.3, 0.3 | MIT OR Apache-2.0 (objc2*: also Zlib) | `clients/desktop/src-tauri` (Secure Enclave key, LAContext, NSAlert); already in the graph via keyring/tauri, now direct | ADR-0146 개정 2026-09-28 D-3, #3025 |
| reqwest | 0.13.4 | MIT OR Apache-2.0 | `clients/desktop/src-tauri` (the shell's own `/v1/auth/refresh` rotation with the refresh-key proof); already in the graph via tauri-plugin-updater, now direct, no crate added | ADR-0146 D-7 증보 #3079, #3106 |
| mac-notification-sys | 0.6.15 | MIT OR Apache-2.0 | `clients/desktop/src-tauri` (macOS only: `Notification::wait_for_click(true)` keeps each banner's handle so its click can be reported to the web layer, `src/notification_click.rs`); already in the graph at 0.6.15 as notify-rust's macOS backend under tauri-plugin-notification, now direct on macOS, no crate added (`Cargo.lock` gains one dependency edge). Its crate manifest states the licence as `MIT/Apache-2.0` | #5059 (follow-up to #4667) |
| objc2-user-notifications, block2 | 0.3.2, 0.6.2 | Zlib OR Apache-2.0 OR MIT (objc2-user-notifications), MIT (block2) | `clients/desktop/src-tauri` (macOS only: `UNUserNotificationCenter`'s settings read and authorization request, so a notification denial is no longer reported as granted, `src/notification_auth.rs`); both already in the graph (objc2-user-notifications under objc2-ui-kit, block2 under objc2-foundation and others), now direct on macOS, no crate added (`Cargo.lock` gains two dependency edges, and objc2-user-notifications its own `bitflags` and `block2` edges for the two features it now uses) | #2684 (follow-up to #2676) |
| tauri-plugin-wdio-webdriver | 1.5.1 | MIT | `clients/desktop/src-tauri` (test builds only, behind the cargo feature `e2e`: the embedded WebDriver server WebdriverIO drives; not in a default or release build, and a release build with the feature does not compile) | #6285 |
| window-vibrancy | 0.6.0 | Apache-2.0 OR MIT | `clients/desktop/src-tauri` (`NSVisualEffectView` blur behind the webview for the glass background, `src/window_vibrancy.rs`); already in the graph as tauri's own dependency, now direct on macOS, no crate added. Enabled together with tauri's `macos-private-api` feature and `app.macOSPrivateApi`, which write WKWebView's private `drawsBackground` key: a build that carries them cannot be submitted to the Mac App Store, and the notarized DMG is the only channel that ships it (ADR-0189 증보 3 D6) | ADR-0189 증보 3 D6, #4190 |
| png | 0.18 (locked 0.18.1) | MIT OR Apache-2.0 | `clients/desktop/src-tauri` (macOS only: decodes the two embedded menu-bar template PNGs, `src/tray.rs`); already in the graph as muda's and tray-icon's dependency, now direct on macOS, no crate added (`Cargo.lock` gains one dependency edge). Used instead of tauri's `image-png` feature, which would add the `image` crate. The same change turns on tauri's `tray-icon` feature for macOS (the `tray-icon` crate 0.24.1, MIT OR Apache-2.0, was already locked as tauri's optional dependency): a feature flag, no `Cargo.lock` change | #5193 |
| flate2 | 1 (locked 1.1.9) | MIT OR Apache-2.0 | `clients/desktop/src-tauri` (macOS only: unpacks the two downloaded dictation model files, `src/dictation/model.rs`); already in the graph through tauri-plugin-updater, now direct on macOS, no crate added (`Cargo.lock` gains one dependency edge) | #8098 |
| Buzz desktop `desktop/src-tauri/src/commands/window_vibrancy.rs` (https://github.com/block/buzz, commit af5bb0a, Apache-2.0, Copyright 2026 Block, Inc.) | af5bb0a | Apache-2.0 | `clients/desktop/src-tauri/src/window_vibrancy.rs`: the `window_vibrancy_set` command (clear any earlier blur view, install `NSVisualEffectView`, then make only the webview canvas transparent) is adapted source. Changes from the original, listed in the file header per Apache-2.0 section 4(b): command renamed, material list cut to three names, parsing split into pure functions with tests, comments and error strings rewritten; `app_theme_set` is new (Buzz never sets the native appearance). Buzz's Design-only row in the adapted-designs table above covers the settings-page composition; the web side of the glass background is re-implemented on oort's tokens | ADR-0189 증보 3 D9, #4190 |

### Coding tool marks (ADR-0193 D28, #7818)

Official coding tool mark assets bundled under `clients/web/src/assets/tools/` and rendered via `clients/web/src/features/aiHub/tools/toolCardParts.tsx` (`ToolMarkTile` / `ToolMarkGraphic`, registry in `toolLogoCatalog.ts`). Files are used as received (no redrawing, cropping, or recoloring); the two Codex files are resized only.

| Tool (`LocalToolId`) | Bundled file(s) | Source | Version · Fetched | License / Usage terms | Trademark & usage notice |
|---|---|---|---|---|---|
| Claude Code (`claude`) | `claude-mark-clay.svg` (light · dark 공용) | https://www.anthropic.com/press-kit → https://assets.claude.com/ae59ca4ca194dac9c9dc3bc78c5829468cb0e8af.zip (`Anthropic media resources/Anthropic logos/Claude logos/3 Claude Spark/SVG/Claude Spark - Clay.svg`) | sha256 `6d53db4be375e899c937c26cf16684a80d6e869b1928d72b37748bef2560e219` (zip ETag `"4db2b7eab62bbb1112e5aade1e898a40"`, file date 2025-10-07) · fetched 2026-12-21 | 묶음 안 조건 문서 없음. Anthropic Trademark Guidelines (Effective Aug 1, 2024, https://www.anthropic.com/legal/trademark-guidelines); Claude Agent SDK Branding guidelines (https://code.claude.com/docs/en/agent-sdk/overview, 페이지 날짜 확인 못 함) | 상표는 각 회사의 것이며 이 증보 D28의 자리 · 꼴 조건으로만 쓴다 |
| Codex CLI (`codex`) | 밝음 `codex-light.png` · 어두움 `codex-dark.png` (phone `clients/mobile/src/design/brand/agents/`에 같은 바이트) | ChatGPT for Mac 26.1218.102019 (build 49173), app bundle `Contents/Resources/icon-codex-light.png` (1024×1024, sha256 `de7d43f3386105ab20952958c2c25beb0d903e2aeb6e1aef57c49a648c0d1c07`) · `Contents/Resources/icon-codex-dark-color.png` (1024×1024, sha256 `69fb4384e161be8a20dcb94a9ac34aea4fbfaeb67514110a71e7b0732eccb0fc`) | Resize to 256×256 only, 2026-12-31. `codex-light.png`: sha256 `51ccb56e6dcd8c5fb048c087267206773b24794154d2592440c3909cda0cd2f9`; `codex-dark.png`: sha256 `051c1731e00275c8750fab436141b166c59cce519410681c34dfeca16fda1040` | https://openai.com/brand/ (확인일 2026-12-21) | 상표는 각 회사의 것이며 이 증보 D28의 자리 · 꼴 조건으로만 쓴다 |
| Grok Build (`grok`) | 밝음 `grok.svg` · 어두움 `grok-mono-white.png` | 밝음: https://grok.com/images/favicon.svg (docs.grok.com 배포 `93ab8b6b4a0603a0fce3672a1da994bbd3afd181` 아이콘과 sha256 동일) · 어두움: https://grok.com/images/android-chrome-monochrome-512x512.png (via https://grok.com/manifest.webmanifest) | `grok.svg`: sha256 `c3db0dfaf760b702b8490c6cbefe07fd8bfe00db43cae6a0acccf768f44d6179`, Last-Modified 2026-12-20, ETag `W/"261e-1a291b59430"`; `grok-mono-white.png`: sha256 `668792727b6783736b6f1df463c47a25d8cc2fc63dcebf4f96395d638b39cd95`, Last-Modified 2026-12-20, ETag `W/"1f43-1a291b59430"` · fetched 2026-12-21 | 사용 조건 확인 못 함(x.ai 주소 여섯 곳 자동 요청 403 응답; grok.com · docs.grok.com/build/overview 에 브랜드 · 프레스 링크 없음) | 상표는 각 회사의 것이며 이 증보 D28의 자리 · 꼴 조건으로만 쓴다 |
| Antigravity (`antigravity`) | 밝음 `antigravity-dark.svg` · 어두움 `antigravity-light.svg` | 밝음: https://antigravity.google/assets/image/brand/antigravity-icon__one-color.svg · 어두움: https://antigravity.google/assets/image/brand/antigravity-icon__white.svg (via https://antigravity.google/press/) | `antigravity-dark.svg`: sha256 `5b5d0cfd07cb79ba5d299d80b754e7c91d782dc1199811688dec67a0a11ba240`, ETag `"6b28700a-1b3"`, press kit file date 2026-10-02; `antigravity-light.svg`: sha256 `5b8121138dcb017642ccf15d9f5cda738e61d8d70a12277c9cf5aeec3e575e81`, ETag `"6b28700a-1b1"` · fetched 2026-12-21 | 프레스 페이지에 사용 조건 · 상표 문구 없음; Google Terms of Service (Effective July 30, 2026, https://policies.google.com/terms) 및 Google Brand Permissions 개요 (https://partnermarketinghub.withgoogle.com/brands/google/overview/, 세부 페이지 확인 못 함) | 상표는 각 회사의 것이며 이 증보 D28의 자리 · 꼴 조건으로만 쓴다 |

### Agent face marks (#8170, ADR-0193 D28 증보 2026-12-22)

Official marks and characters shown as an agent's face from server-confirmed execution details or a person's product selection (`agentBrandFace` in `packages/momo-core/src/features/workspace/avatar.ts`; drawn by `clients/web/src/features/common/AgentBrandFace.tsx` and `clients/mobile/src/features/conversation/Avatar.tsx`). Hermes and Claude files are used as received. The rows below identify the bundled invitation tiles and the preparation of the Muse image.

| Product | Bundled file(s) | Source | Version · Fetched | License / Usage terms | Trademark & usage notice |
|---|---|---|---|---|---|
| Hermes Agent (Nous Research) | web `clients/web/src/assets/brand/agents/hermes.png`; phone `clients/mobile/src/design/brand/agents/hermes.png` (same bytes) | https://github.com/NousResearch/hermes-agent at commit `9d3cb1c5457a64e1937f6db1ff4f3cdf6dd0c092`: `apps/bootstrap-installer/src-tauri/icons/128x128@2x.png` | 256×256 PNG, 11,953 bytes, sha256 `4b75d873f29e3f330c7f9032051555b66218cf11e5a470876f3e0754cb32bc8e` · fetched 2026-12-22 | MIT, Copyright (c) 2025 Nous Research (repository `LICENSE` at that commit, text below). That file states no separate terms for logos or trademarks | 상표는 각 회사의 것이며 ADR-0193 D28 증보의 자리 · 꼴 조건으로만 쓴다. 그림은 고치지 않고, 투명한 모서리가 비치지 않게 흰 판 위에 앉힌다 |
| Claude (Anthropic) | web: the `claude-mark-clay.svg` listed above; phone `clients/mobile/src/design/brand/agents/claude.png` | the press-kit zip listed above, `3 Claude Spark/PNG/Claude Spark - Clay.png` (the PNG export of the same mark) | sha256 `c7d8415b1edba67e5337d3684b480b563826f07be9e28e10ccc14bf92037ef6d` (zip ETag `"4db2b7eab62bbb1112e5aade1e898a40"`, file date 2025-10-07) · fetched 2026-12-22 | Same as the Claude Code row above | 상표는 각 회사의 것이며 ADR-0193 D28 증보의 자리 · 꼴 조건으로만 쓴다 |
| Muse (Meta) · Jolly, the assistant character | web `clients/web/src/assets/brand/agents/muse.png`, phone `clients/mobile/src/design/brand/agents/muse.png`, `muse@2x.png`, `muse@3x.png` | Muse for Mac 20.1 (build 1146332329), app bundle `Contents/Resources/Hatch.jpg` (640×640, 64,349 bytes, sha256 `7e1536feb9ea6d8f24698833ca5d3aad0f72f03e7a9c5b74e406a1fac10866ea`) | Square crop and resize only, 2026-12-30. Web 256×256, phone 44/88/132 px | | ADR-0193 D28 |
| Dots | web `clients/web/src/assets/brand/agents/dots.png`, phone `clients/mobile/src/design/brand/agents/dots.png`, `dots@2x.png`, `dots@3x.png` | Invitation tile in repository commit `23f1a0e0b3` (#7506) | The grey strip above the character cropped and resized back, 2027-01-02. Web 128×128, phone 44/88/132 px | | |
| Grok Bot | web `clients/web/src/assets/brand/agents/grokbot.png`, phone `clients/mobile/src/design/brand/agents/grokbot.png`, `grokbot@2x.png`, `grokbot@3x.png` | Invitation tile in repository commit `23f1a0e0b3` (#7506) | Web 128×128, phone 44/88/132 px | | |
| Pickle | web `clients/web/src/assets/brand/agents/pickle.png`, phone `clients/mobile/src/design/brand/agents/pickle.png`, `pickle@2x.png`, `pickle@3x.png` | Invitation tile in repository commit `23f1a0e0b3` (#7506) | Web 128×128, phone 44/88/132 px | | |
| Muse (Meta) · Jolly in motion (#8092) | web `clients/web/src/assets/brand/agents/motion/muse-{calling,working,making,done}.webp`; phone `clients/mobile/src/design/brand/agents/motion/` (same names, same bytes) | Muse for Mac 20.1 (build 1146332329), app bundle `Contents/Resources/`: `HatchIdle.mp4` (443,218 bytes, sha256 `06a67dc5ce8a1e5f947974112ea8b47eb5e25c5bf912f073f30718ba86fcaf3b`), `HatchWorking.mp4` (416,099 bytes, sha256 `085e00a42be37eebaf908728a29873843956d3bdff6a8d2a9e59aa4e36ff945e`), `HatchMaking.mp4` (570,860 bytes, sha256 `37d70f4e99438280f0c5b1cd51e9d9793ffb9a53eb186770c2227af2180caf02`), `HatchWave.mp4` (310,252 bytes, sha256 `c6ba7d46ab1a0a87a51ed78069ed8f29db3145f66f3c7f2c19a4f66a0cdabbf7`); each 512×512, 24 fps | Still frames at both ends trimmed, cropped and resized to 144 px frames only, 2026-12-31. Colours, background and shapes are unchanged. The videos are not in this repository | | ADR-0193 D28 |
| Dots, Grok Bot, Pickle in motion (#8092) | web `clients/web/src/assets/brand/agents/motion/{dots,grokbot,pickle}-{calling,working,making,done}.webp`; phone `clients/mobile/src/design/brand/agents/motion/` (same names, same bytes) | Generated for this project with Google Flow (images: Nano Banana 3; videos: Omni 1.2 Flash) on 2027-01-01. Character references: the Dots and Pickle images in the rows above, and for Grok Bot its Mac app icon `Contents/Resources/icon.icns` (sha256 `ec87585a25f1a57ec40c28374c96fe6c79fad95f605e4cb528d617939b460716`), the same drawing as the row above. No code from those apps is used. Videos: `dots-calling.mp4` (498,146 bytes, sha256 `850d0e81f6b8c10dfabdd1a2aac951da7189446efa2e365d2fb3bc3bf0afeef0`), `dots-working.mp4` (484,416 bytes, sha256 `4bdc3441ba92732cbf64188fbbfaadd5331b63ec5f7d87e6362964a56e05e234`), `dots-making.mp4` (1,033,699 bytes, sha256 `eef6d151a103d033461293749ac9663ff5c8d8076bf2337dbf6a0d28dd30467a`), `dots-done.mp4` (382,130 bytes, sha256 `48e3e0b75e1370291ab72cabc1b9044cff2f734e8dc078fc8748ad73f43584cb`), `grokbot-calling.mp4` (322,730 bytes, sha256 `92c4ab951300f1ac94e1f4bacafc5d3256378fc5c3ebb3b60927e00539aac7b9`), `grokbot-working.mp4` (417,385 bytes, sha256 `736e92be6258b52c2335ea0020f99137a98eba510b6f95eb8f0e8dce67484c21`), `grokbot-making.mp4` (1,254,106 bytes, sha256 `e299abca79b229e87fab53acd35a766d1d9eedfb9434c0d9ca338eeed4e05fb2`), `grokbot-done.mp4` (347,564 bytes, sha256 `c367ea1a2a661005740753f2a295643a19f88c374965d05a2ea920ca25082497`), `pickle-calling.mp4` (456,643 bytes, sha256 `416c7fb8191d321794c5c96026eb63d844d30e84144919f0218061966e9c44b1`), `pickle-working.mp4` (447,885 bytes, sha256 `25336a4a0c47625bce3db4a29aedd5c17835caf79df7c7b75394a761fee966e5`), `pickle-making.mp4` (1,017,746 bytes, sha256 `0bc6a8906422c59b0bfdbe0bf13828191fc1d1552ab1f6757ee885d1fc04098d`), `pickle-done.mp4` (352,447 bytes, sha256 `0f6fa03bd351c508d14df9eb5a1d13257a33f5f7c2d9fa7a1781dbc328ce49d8`); each 1280×720, 24 fps | Same face shape and colours as the references. The bodies, arms, laptops and glass stars were generated and are not official art of those products. `clients/web/scripts/assistant-motion/build.mjs` picks frames, crops them to 144 px and evens the background. The videos are not in this repository | Google Terms of Service (https://policies.google.com/terms) for the generated files | 상표와 캐릭터는 각 회사의 것이며 ADR-0193 D28의 자리 · 꼴 조건으로만 쓴다 |
| Hermes Agent in motion (#8092) | web `clients/web/src/assets/brand/agents/motion/hermes-{calling,working,making,done}.webp`; phone `clients/mobile/src/design/brand/agents/motion/` (same names, same bytes) | Generated for this project with Google Flow (images: Nano Banana 3; videos: Omni 1.2 Flash) on 2027-01-01, with the Hermes image in the first row as the character reference. Videos: `hermes-calling.mp4` (724,090 bytes, sha256 `b9fa9d89fd713b1b4944cc5fe74f9818504c6eb5bbf4110570b7673e75aa9c84`), `hermes-working.mp4` (817,307 bytes, sha256 `54ee4789cdac2995ec320d8bf4feb174312e6011a9371d65ded508d67b0e075a`), `hermes-making.mp4` (1,013,537 bytes, sha256 `7da5dba5620e6b352315ed14d5ee1747d99e9e5ec88a9c59f0b3ce159d37caff`), `hermes-done.mp4` (661,350 bytes, sha256 `84584035ec4489ce9929c3e8fab15405299ea77ea591ed87340d36903c2b0814`); each 1280×720, 24 fps | Same face, hair and clothes in the same black-and-white ink style. The hands, laptop and papers were generated and are not official art. `clients/web/scripts/assistant-motion/build.mjs` picks frames, crops them to 144 px and reduces them to twelve greys. The videos are not in this repository | Reference image: same as the Hermes row above (MIT). Google Terms of Service (https://policies.google.com/terms) for the generated files | 상표는 각 회사의 것이며 ADR-0193 D28의 자리 · 꼴 조건으로만 쓴다 |

MIT License (Hermes Agent), Copyright (c) 2025 Nous Research. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### Terminal font (#8091, ADR-0190 증보 2026-12-26)

The terminals of the web client and the desktop app are drawn in font files bundled under `clients/web/src/features/workbench/local/fonts/`. No other surface uses them.

| Component | Version | License | Bundled file(s) | Source · changes |
|---|---|---|---|---|
| D2Coding | 1.4.0 | OFL-1.1, Copyright (c) 2015, NAVER Corporation (https://www.navercorp.com), with Reserved Font Name D2Coding; Copyright (c) 2015, NAVER Corporation (https://www.navercorp.com), with Reserved Font Name D2Coding-Bold | `D2Coding-Regular.woff2` (sha256 `e856e578eae86551ae9a61b66f4f27b6c102086525598e21b6091ca42eba5419`), `D2Coding-Bold.woff2` (sha256 `04ea99aba419eb50a87c93417cacb732393b621c860165c1c68424f944542cc9`) | https://github.com/naver/d2-coding-font release `VER1.4.0`, `D2Coding-Ver1.4.0-20261003.zip` (sha256 `17e2da5e2879006eb725b87943f7988736ef8b6c9f8b84bc8e3bdbcb8dd46744`). Every table is byte-identical to the release; the files are only compressed to WOFF2 (`clients/web/scripts/terminal-font/woff2.mjs`), so the reserved name stays. Removing or changing a glyph would require renaming the font (OFL section 3) |

The license text ships beside the fonts: `OFL.txt` in the source tree, `assets/D2Coding-OFL.txt` in the web build and in the desktop app. `npm run gate:boot-bundle` fails when a build leaves it out. `TermBox.woff2` in the same folder is this project's own work (box drawing, block elements and four prompt separators, drawn by `clients/web/scripts/terminal-font/term_box.py`; the fontTools library that writes the file is a build-time tool and is not shipped). Icon fonts for shell prompts are not bundled: the terminal uses one only when it is installed on the device.

### Dictation engine and models (#8098, ADR-0232 증보 2)

The desktop app for macOS recognises speech on the Mac itself. The engine is compiled into the app; the two model files are not in the app or in git: the app downloads them from this repository's `dictation-ko-1` release when the microphone is first pressed, and checks them against the sha256 written in `clients/desktop/src-tauri/src/dictation/model.rs`.

| Component | Version | License | Where | Source · changes |
|---|---|---|---|---|
| tinyasr | 0.1.0, commit `c2e03f26` | Apache-2.0 | `clients/desktop/src-tauri/crates/tinyasr/` | https://github.com/dkaraush/tinyasr. `src/` and `LICENSE` unchanged, `Cargo.toml` edited (`ORIGIN.md` beside it lists how) |
| tinyasr Korean model `ko.tzf` | same commit, `models/ko.tzf.gz` (sha256 `90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0`) | Apache-2.0 | app-data folder of a Mac that uses dictation | unchanged. Trained primarily on YODAS v3 (ESPnet, https://huggingface.co/datasets/espnet/yodas3), a corpus of Creative Commons-licensed YouTube audio, CC BY 3.0 (https://creativecommons.org/licenses/by/3.0/); the dataset card carries per-source attribution |
| Silero VAD `silero_vad.onnx` | as distributed with the commit above, `models/silero_vad.onnx.gz` (sha256 `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`) | MIT, Copyright (c) 2020-present Silero Team | same folder | https://github.com/snakers4/silero-vad, unchanged |

Full licence texts ship inside the app as `Contents/Resources/THIRD_PARTY_DICTATION.txt` (`clients/desktop/src-tauri/notices/dictation.txt`). The release that carries the model files has to carry the same text.

## Historical (frozen snapshots)

The sections below are **not regenerated**. They record what earlier trees
shipped. Do not read them as the GHCR attribution record.

<!-- BEGIN GENERATED: SPM LICENSES (generator retired 2026-08-10, #1201) -->
## Swift Package Manager dependencies

> Generated from 10 Package.resolved graphs and checkout LICENSE files.
>
> **Frozen snapshot.** The generator `scripts/check_spm_licenses.sh` retired with
> the Swift client trees (#1201 — it had been red at base and was blocking every
> gate profile). Nothing regenerates or drift-checks this section any more, and
> the two rows below that came from `clients/Core`/`clients/macOS` graphs are
> kept as the historical record of what those trees shipped. If you change a
> SwiftPM dependency in a surviving Swift tree (`server`, `relay/*`,
> `workers/*`, `services/*`), edit this table by hand and say so in the PR.
> cargo and npm licenses are gated separately by `--profile license` (#1225).

| Package | Version | License | Source |
|---|---|---|---|
| async-http-client | 1.35.0 | Apache-2.0 | https://github.com/swift-server/async-http-client.git |
| centrifuge-swift | 0.9.0 | MIT | https://github.com/centrifugal/centrifuge-swift.git |
| client-sdk-swift | 2.15.2 | Apache-2.0 | https://github.com/livekit/client-sdk-swift.git |
| hummingbird | 2.25.1 | Apache-2.0 | https://github.com/hummingbird-project/hummingbird.git |
| jwt-kit | 5.2.0 | MIT | https://github.com/vapor/jwt-kit.git |
| livekit-uniffi-xcframework | 0.0.6 | Apache-2.0 | https://github.com/livekit/livekit-uniffi-xcframework.git |
| postgres-nio | 1.33.1 | MIT | https://github.com/vapor/postgres-nio.git |
| swift-algorithms | 1.2.1 | Apache-2.0 | https://github.com/apple/swift-algorithms.git |
| swift-argument-parser | 1.8.2 | Apache-2.0 | https://github.com/apple/swift-argument-parser |
| swift-asn1 | 1.7.1 | Apache-2.0 | https://github.com/apple/swift-asn1.git |
| swift-async-algorithms | 1.1.5 | Apache-2.0 | https://github.com/apple/swift-async-algorithms.git |
| swift-atomics | 1.3.1 | Apache-2.0 | https://github.com/apple/swift-atomics.git |
| swift-certificates | 1.19.3 | Apache-2.0 | https://github.com/apple/swift-certificates.git |
| swift-collections | 1.6.0 | Apache-2.0 | https://github.com/apple/swift-collections.git |
| swift-configuration | 1.2.0 | Apache-2.0 | https://github.com/apple/swift-configuration.git |
| swift-crypto | 3.15.1, 4.5.1 | Apache-2.0 | https://github.com/apple/swift-crypto.git |
| swift-custom-dump | 1.6.1 | MIT | https://github.com/pointfreeco/swift-custom-dump |
| swift-distributed-tracing | 1.4.1 | Apache-2.0 | https://github.com/apple/swift-distributed-tracing.git |
| swift-http-structured-headers | 1.7.0 | Apache-2.0 | https://github.com/apple/swift-http-structured-headers.git |
| swift-http-types | 1.6.0 | Apache-2.0 | https://github.com/apple/swift-http-types.git |
| swift-log | 1.14.0 | Apache-2.0 | https://github.com/apple/swift-log.git |
| swift-metrics | 2.11.0 | Apache-2.0 | https://github.com/apple/swift-metrics.git |
| swift-nio | 2.101.3 | Apache-2.0 | https://github.com/apple/swift-nio.git |
| swift-nio-extras | 1.34.3 | Apache-2.0 | https://github.com/apple/swift-nio-extras.git |
| swift-nio-http2 | 1.45.0 | Apache-2.0 | https://github.com/apple/swift-nio-http2.git |
| swift-nio-ssl | 2.37.2 | Apache-2.0 | https://github.com/apple/swift-nio-ssl.git |
| swift-nio-transport-services | 1.28.0 | Apache-2.0 | https://github.com/apple/swift-nio-transport-services.git |
| swift-numerics | 1.1.1 | Apache-2.0 | https://github.com/apple/swift-numerics.git |
| swift-protobuf | 1.38.1 | Apache-2.0 | https://github.com/apple/swift-protobuf.git |
| swift-service-context | 1.3.0 | Apache-2.0 | https://github.com/apple/swift-service-context.git |
| swift-service-lifecycle | 2.11.0 | Apache-2.0 | https://github.com/swift-server/swift-service-lifecycle.git |
| swift-snapshot-testing | 1.19.3 | MIT | https://github.com/pointfreeco/swift-snapshot-testing.git |
| swift-syntax | 603.0.2 | Apache-2.0 | https://github.com/swiftlang/swift-syntax |
| swift-system | 1.7.5 | Apache-2.0 | https://github.com/apple/swift-system |
| swiftterm | 1.14.0 | MIT | https://github.com/migueldeicaza/SwiftTerm.git |
| webrtc-xcframework | 144.7559.11 | MIT | https://github.com/livekit/webrtc-xcframework.git |
| xctest-dynamic-overlay | 1.11.0 | MIT | https://github.com/pointfreeco/xctest-dynamic-overlay |
<!-- END GENERATED: SPM LICENSES -->

### Hand-written npm (web-legacy / pre-#1332 partial list)

These rows described `clients/web-legacy` runtime deps and a partial npm
list. They are not the GHCR SPA graph. Current web attribution is the
generated bundle above.

| 패키지 | URL | 라이선스(lockfile 검증) | 사용처 |
|---|---|---|---|
| react / react-dom / scheduler | https://github.com/facebook/react | MIT | 웹 UI |
| centrifuge (centrifuge-js) | https://github.com/centrifugal/centrifuge-js | MIT | 웹 Centrifugo live subscription |
| motion | https://github.com/motiondivision/motion | MIT | 웹 UX-R1b AnimatePresence (⌘K·스레드 패널·390 드로어 exit). 직접 의존 1개 |
| @xterm/xterm (xterm.js) | https://github.com/xtermjs/xterm.js | MIT | 웹 Work observer 터미널 read-only 렌더러 |
| livekit-client | https://github.com/livekit/client-sdk-js | Apache-2.0 | 웹 허들 오디오 연결 |
| protobufjs + @protobufjs/* | https://github.com/protobufjs/protobuf.js | BSD-3-Clause | centrifuge-js 전이(protobuf 코덱; JSON 사용이라 번들에서 tree-shake 대상) |
| long | https://github.com/dcodeIO/long.js | Apache-2.0 | protobufjs 전이 |
| events | https://github.com/browserify/events | MIT | centrifuge-js 전이 |

### Runtime companions (not inside the two GHCR images as source trees)

Hand-written operator notes. OS-layer bytes in the two GHCR images are
covered by each image's Debian copyright inventory, not this table.

| 컴포넌트 | 라이선스(검증) | 메모 |
|---|---|---|
| Centrifugo v6 | MIT/OSS(검증) | 메시지 전송계층(셀프호스트) — companion service, not baked into the app image |
| PostgreSQL 18 | PostgreSQL License | DB (oort-postgres image) |
| pgvector 0.8.7 | PostgreSQL License | PostgreSQL 벡터 타입·HNSW 검색 확장 |
| pgBackRest 2.59.0 | MIT | PostgreSQL 연속 WAL archive·암호화 backup/PITR |
| libssh2 1.11.1 | BSD-3-Clause/ISC | pgBackRest S3-compatible transport |
| Node.js | MIT | web-build stage only; not a runtime package of the app image |
| eve | Apache-2.0 | optional custom-agent runtime, not the GHCR app image |
| LiveKit Egress | Apache-2.0 | optional transcription profile |
| faster-whisper | MIT | operator transcription harness |

### Work-host sidecar engines (WH-1 / MOMO-579, ADR-0114)

> `infra/prod/docker/workhost.Dockerfile` opt-in sidecar only (not the GHCR
> app/postgres images). **Codex is not bundled.**

| 엔진 | 라이선스 | 배포 | 사용처 |
|---|---|---|---|
| opencode | MIT | GitHub release 단일 바이너리 (`sst/opencode`) | 기본 엔진 |
| goose | Apache-2.0 | GitHub release 단일 바이너리 (`block/goose`) | ACP 엔진 |
| Codex CLI | (미동봉) | 사용자 호스트 설치 | 로컬 연결 전용 |
